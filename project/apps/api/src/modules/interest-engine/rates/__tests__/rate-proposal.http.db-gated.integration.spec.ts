import { INestApplication, ValidationPipe } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { appointFinanceManager } from '../../../../../test/finance-access';
import { buildScopeApp } from '../../../../../test/p3-scope-world';
import { onayliOranSil, sentetikOranYaz } from '../../../../../test/sentetik-oran-satirlari';
import { resolveTestDatabaseUrl } from '../../../../../test/test-db-env';
import { InterestEngineModule } from '../../interest-engine.module';
import { InterestTypeCode } from '../../types/domain.types';
import { MINIMUM_RECOVERY_KIND, minimumRecoveryCandidates } from '../rate-candidates';
import { RateProviderService } from '../rate-provider.service';
import { verifiedRateCatalog } from '../verified-rate-catalog';

/** S3-B, S29: resmî oran adayı, belge, onay, ret ve yeni sürüm — gerçek HTTP + tek kullanımlık PostgreSQL. */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('RATE-PROPOSAL DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
const describeDb = TEST_DB_URL ? describe : describe.skip;

const { LEGAL_3095: LEGAL, COMMERCIAL_AVANS_3095_2_2: AVANS, TTK_1530: TTK } = InterestTypeCode;
const PDF = Buffer.from('%PDF-1.4 sentetik resmî belge');
const TCMB = 'https://www.tcmb.gov.tr/sentetik-oran';
const RG = 'https://www.resmigazete.gov.tr/sentetik';
const REAL_TIMERS = ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] as const;

describeDb('resmî oran adayı ve onayı (gerçek HTTP + tek kullanımlık PostgreSQL)', () => {
  jest.setTimeout(180_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: Awaited<ReturnType<typeof world>>;
  const tenants: string[] = [];

  async function world() {
    const tenantId = `test-oranaday-${randomUUID().slice(0, 8)}`;
    tenants.push(tenantId);
    await db.tenant.create({ data: { id: tenantId, name: tenantId, slug: tenantId } });
    const officeId = (await db.office.create({ data: { tenantId, name: 'Sentetik büro' } })).id;
    const user = async (role: string, surname: string) =>
      (await db.user.create({ data: { tenantId, email: `${randomUUID()}@example.test`, name: 'Sentetik', surname, role, passwordHash: 'x' } as never })).id;
    const [owner, admin, clerk] = [await user('USER', 'Sahip'), await user('ADMIN', 'Yönetici'), await user('USER', 'Çalışan')];
    await appointFinanceManager(db, tenantId, owner);
    return { tenantId, officeId, owner, admin, clerk };
  }
  const post = (path: string, body: object, user = w.owner) => request(app.getHttpServer()).post(`/interest-rates/${path}`).set('x-test-user-id', user).send(body);
  const get = (path: string, user = w.owner) => request(app.getHttpServer()).get(`/interest-rates${path}`).set('x-test-user-id', user);
  const upload = (content = PDF, name = 'teblig.pdf', user = w.owner) =>
    request(app.getHttpServer()).post('/interest-rates/documents').set('x-test-user-id', user).attach('file', content, name);
  const pending = async (kind?: string): Promise<any[]> => (await get('/proposals')).body.pending.filter((row: any) => !kind || row.kind === kind);
  const rateOn = (date: string, interestType = LEGAL) =>
    new RateProviderService(db as never).requireRateOnDate({ tenantId: w.tenantId, interestType, date }).then((r) => r.annualRate, (e) => e.reason);
  /** Elle avans adayı: 2027 ilk yarı. */
  const avans = (documentId: string, change: object = {}) =>
    ({ kind: AVANS, year: 2027, half: 1, decemberPercent: 37.75, seenOn: '2026-12-31', sourceUrl: TCMB, reason: 'Yeni yıl oranı', documentId, ...change });
  const prepared = async (kind: string): Promise<string[]> => {
    expect((await post('proposals/catalog', { kind })).status).toBe(201);
    const documentId = (await upload()).body.id;
    const ids = (await pending(kind)).map((row) => row.id);
    expect((await post('proposals/attach-document', { ids, documentId })).status).toBe(201);
    return ids;
  };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    app = await buildScopeApp(() => db, [InterestEngineModule]);
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  });
  beforeEach(async () => {
    jest.useFakeTimers({ now: new Date('2027-01-02T09:00:00Z'), doNotFake: [...REAL_TIMERS] });
    w = await world();
  });
  afterEach(() => jest.useRealTimers());
  afterAll(async () => {
    await app?.close();
    await onayliOranSil(db, tenants);
    await db.permissionGrant.deleteMany({ where: { tenantId: { in: tenants } } });
    await db.tenant.deleteMany({ where: { id: { in: tenants } } });
    await db.$disconnect();
  });

  it('yalnız mali yetki sahibi: yönetici ve çalışan hiçbir adımı yapamaz, adayları göremez; hiçbir şey yazılmaz', async () => {
    const documentId = (await upload()).body.id;
    await post('proposals', avans(documentId));
    const [{ id }] = await pending();
    for (const user of [w.admin, w.clerk]) {
      const answers = [
        await get('/proposals', user), await post('proposals', avans(documentId), user), await post('proposals/catalog', { kind: LEGAL }, user), await upload(PDF, 'x.pdf', user),
        await post('proposals/attach-document', { ids: [id], documentId }, user), await post('proposals/approve', { ids: [id], reason: 'x' }, user), await post('proposals/reject', { ids: [id], reason: 'x' }, user),
      ];
      for (const answer of answers) {
        expect(answer.status).toBe(403);
        expect(answer.body.message).toMatch(/yalnız büronun mali yetki sahibi/);
      }
    }
    expect(await pending()).toHaveLength(1);
    expect(await db.rateSchedule.count({ where: { tenantId: w.officeId } })).toBe(0);
    // Hak devredilirse eski sahip de onaylayamaz
    await appointFinanceManager(db, w.tenantId, w.clerk);
    expect((await post('proposals/approve', { ids: [id], reason: 'x' })).status).toBe(403);
  });

  it('aday hesaba girmez; onaylanınca dokuz alanıyla yürürlüğe girer', async () => {
    const documentId = (await upload()).body.id;
    expect((await post('proposals', avans(documentId))).body).toEqual({ prepared: 1 });
    expect(await rateOn('2027-01-02', AVANS)).toBe('RATE_NOT_FOUND');
    const [candidate] = await pending();
    expect(candidate).toMatchObject({ validFrom: '2027-01-01', validTo: '2027-06-30', annualRate: 0.3775, amount: null, preparedReason: 'Yeni yıl oranı', preparedBy: 'Sentetik Sahip' });
    expect((await post('proposals/approve', { ids: [candidate.id], reason: 'Tebliğle karşılaştırıldı' })).body).toEqual({ approved: 1 });
    expect(await rateOn('2027-01-02', AVANS)).toBe(0.3775);
    const type = (await get('', w.clerk)).body.types.find((t: any) => t.interestType === AVANS);
    expect(type.rows).toEqual([expect.objectContaining({
      validFrom: '2027-01-01', validTo: '2027-06-30', annualRate: 0.3775, sourceUrl: TCMB, sourceDocumentId: documentId, calculationMethod: 'AVANS_DONEM_KURALI',
      recordedAt: expect.any(String), approvedBy: 'Sentetik Sahip', approvedAt: expect.any(String), previousRateId: null, changeReason: 'Tebliğle karşılaştırıldı', current: true,
    })]);
    // 30 Haziran'dan sonrası için oran yoktur: süresi geçen oran kullanılmaz
    expect(await rateOn('2027-07-01', AVANS)).toBe('RATE_NOT_FOUND');
  });

  it('gerekçesiz, belgesiz, karma türlü ve ikinci kez onay reddedilir; hiçbir satır yazılmaz', async () => {
    await post('proposals/catalog', { kind: TTK });
    await post('proposals/catalog', { kind: MINIMUM_RECOVERY_KIND });
    const [ttk, amounts] = [await pending(TTK), await pending(MINIMUM_RECOVERY_KIND)];
    const ids = ttk.map((row) => row.id);
    const refused = await post('proposals/approve', { ids, reason: 'x' });
    expect([refused.status, refused.body.code]).toEqual([409, 'RATE_DOCUMENT_REQUIRED']);
    const documentId = (await upload()).body.id;
    await post('proposals/attach-document', { ids: ids.slice(1), documentId });
    expect((await post('proposals/approve', { ids, reason: 'x' })).body.code).toBe('RATE_DOCUMENT_REQUIRED'); // tek eksik belge hepsini durdurur
    await post('proposals/attach-document', { ids, documentId });
    for (const reason of ['', '   ', undefined]) expect((await post('proposals/approve', { ids, reason })).status).toBe(400);
    expect((await post('proposals/approve', { ids: [ids[0], amounts[0].id], reason: 'x' })).status).toBe(400);
    expect(await db.rateSchedule.count({ where: { tenantId: w.officeId } })).toBe(0);
    expect((await post('proposals/approve', { ids, reason: 'x' })).body).toEqual({ approved: 14 });
    expect((await post('proposals/approve', { ids, reason: 'x' })).body.code).toBe('RATE_PROPOSAL_CHANGED');
    expect(await db.rateSchedule.count({ where: { tenantId: w.officeId } })).toBe(14);
  });

  it('her tür ayrı etkinleşir: kanuni faiz onaylanınca avans, TTK m.1530 ve asgari giderim beklemede kalır', async () => {
    const ids = await prepared(LEGAL);
    expect(ids).toHaveLength(verifiedRateCatalog(LEGAL).length);
    for (const kind of [AVANS, TTK, MINIMUM_RECOVERY_KIND]) await post('proposals/catalog', { kind });
    expect((await post('proposals/approve', { ids, reason: 'Kanuni faiz' })).status).toBe(201);
    expect(await rateOn('2026-12-31')).toBe(0.31);
    for (const type of [AVANS, TTK] as const) expect(await rateOn('2026-12-31', type)).toBe('RATE_NOT_FOUND');
    expect((await get('/minimum-recovery')).body).toEqual({ rows: [], warnings: [expect.stringContaining('onaylı asgari giderim tutarı yok')] });
    // Resmî metni 31.12.2026'da okunan 17.12.2026 kararı (36,75 / 37,75) yılbaşı oranı olarak kendiliğinden girmez
    expect(await rateOn('2027-01-02')).toBe('RATE_NOT_FOUND');
  });

  it('asgari giderim oran değildir: ayrı onaylanır, düzeltmesi yeni sürümdür, eskisi değişmeden kalır', async () => {
    const ids = await prepared(MINIMUM_RECOVERY_KIND);
    expect((await post('proposals/approve', { ids, reason: 'TCMB ilanı' })).body).toEqual({ approved: minimumRecoveryCandidates().length });
    expect(await db.rateSchedule.count({ where: { tenantId: w.officeId } })).toBe(0);
    const before = (await get('/minimum-recovery')).body;
    expect(before.rows[0]).toMatchObject({ validFrom: '2026-01-01', validTo: '2026-12-31', amount: 2020, active: true, current: false, changeReason: 'TCMB ilanı', approvedBy: 'Sentetik Sahip' });
    expect(before.warnings).toHaveLength(1); // 2027 tutarı ilan edilmedi; 2026 tutarı kullanılmaz
    const documentId = (await upload()).body.id;
    await post('proposals', { kind: MINIMUM_RECOVERY_KIND, year: 2026, amount: 777.43, seenOn: '2026-12-31', sourceUrl: RG, gazetteDate: '2026-01-02', gazetteNumber: '1', reason: 'Sentetik düzeltme', documentId });
    const [next] = await pending(MINIMUM_RECOVERY_KIND);
    expect(next.previousVersion).toBe('01.01.2026 – 31.12.2026, 2020,00 TL');
    await post('proposals/approve', { ids: [next.id], reason: 'Sentetik düzeltme' });
    const rows = (await get('/minimum-recovery')).body.rows.filter((row: any) => row.validFrom === '2026-01-01');
    expect(rows.map((row: any) => [row.amount, row.active, row.previousVersionId]).sort()).toEqual([[2020, false, null], [777.43, true, before.rows[0].id]].sort());
  });

  it.each<[string, string]>([[MINIMUM_RECOVERY_KIND, 'tutar'], [AVANS, 'oran']])('aynı dönemin iki adayı birlikte onaylanamaz: nedeni söylenir, ikisi de beklemede kalır; tek tek seçilebilir (%s, %s)', async (kind) => {
    const documentId = (await upload()).body.id;
    const amount = kind === MINIMUM_RECOVERY_KIND;
    // Kişinin adayı ile otomatik denetimin adayı yan yana durur (RateProposalService.prepare)
    const [official] = amount ? minimumRecoveryCandidates().filter((row) => row.validFrom === '2026-01-01') : [];
    await post('proposals', amount
      ? { kind, year: 2026, amount: 777.43, seenOn: '2026-12-31', sourceUrl: RG, gazetteDate: '2026-01-02', gazetteNumber: '1', reason: 'Sentetik', documentId } : avans(documentId));
    const [mine] = await db.rateProposal.findMany({ where: { tenantId: w.officeId, kind } });
    const { id: _id, createdAt: _createdAt, ...copy } = mine;
    await db.rateProposal.create({ data: { ...copy, origin: 'OTOMATIK_DENETIM', ...(amount ? { amount: official.amount } : { annualRate: 0.3975 }) } });
    const both = (await pending(kind)).map((row) => row.id);
    expect(both).toHaveLength(2);
    const refused = await post('proposals/approve', { ids: both, reason: 'x' });
    expect([refused.status, refused.body.code, refused.body.message]).toEqual([409, 'RATE_OVERLAP', expect.stringMatching(/01\.01\.202[67].*(yalnız birini|çakışıyor)/)]);
    expect((await pending(kind)).map((row) => row.id)).toEqual(both);
    expect((await post('proposals/approve', { ids: [mine.id], reason: 'x' })).status).toBe(201);
    expect(await db.rateProposal.count({ where: { tenantId: w.officeId, kind, status: 'ONAYLANDI' } })).toBe(1);
  });

  it('düzeltme üzerine yazmaz: eski satır aynen kalır, yeni sürüm ona bağlanır, dönem dışı günler eski oranla sürer', async () => {
    await post('proposals/approve', { ids: await prepared(TTK), reason: 'ilk' });
    const [old] = await db.rateSchedule.findMany({ where: { tenantId: w.officeId, validFrom: new Date('2026-01-01') } });
    const documentId = (await upload()).body.id;
    await post('proposals', { kind: TTK, year: 2026, percent: 44.43, seenOn: '2026-12-31', sourceUrl: RG, gazetteDate: '2026-01-02', gazetteNumber: '1', reason: 'Sentetik düzeltme tebliği', documentId });
    const [next] = await pending(TTK);
    expect(next.previousVersion).toBe('01.01.2026 – 31.12.2026, %43,00');
    await post('proposals/approve', { ids: [next.id], reason: 'Sentetik düzeltme tebliği' });
    const after = await db.rateSchedule.findUniqueOrThrow({ where: { id: old.id } });
    expect(after).toEqual({ ...old, status: 'YERINE_GECILDI', supersededById: expect.any(String) });
    const now = await db.rateSchedule.findUniqueOrThrow({ where: { id: after.supersededById! } });
    expect([Number(now.annualRate), now.previousRateId, now.changeReason]).toEqual([0.4443, old.id, 'Sentetik düzeltme tebliği']);
    expect(await rateOn('2026-05-05', TTK)).toBe(0.4443);
    expect(await rateOn('2025-05-05', TTK)).toBe(0.5325);
  });

  it('onaylanmış satır, aday ve belge veritabanında da değiştirilemez, silinemez', async () => {
    await post('proposals/approve', { ids: await prepared(TTK), reason: 'ilk' });
    const where = `WHERE "tenantId" = '${w.officeId}'`;
    for (const sql of [
      `UPDATE rate_schedule SET "annualRate" = 0.01 ${where}`, `UPDATE rate_schedule SET "validTo" = '2030-12-31' ${where}`, `UPDATE rate_schedule SET "approvedById" = 'x' ${where}`,
      `DELETE FROM rate_schedule ${where}`, `UPDATE rate_proposal SET "annualRate" = 0.01 ${where}`, `UPDATE rate_proposal SET status = 'BEKLIYOR' ${where}`,
      `DELETE FROM rate_proposal ${where}`, `UPDATE rate_source_document SET "fileName" = 'x' ${where}`, `DELETE FROM rate_source_document ${where}`,
      'TRUNCATE rate_source_document CASCADE', 'TRUNCATE rate_proposal',
    ]) await expect(db.$executeRawUnsafe(sql)).rejects.toThrow(/immutable|cannot be deleted|final|append-only/);
  });

  it('aynı dönemin bekleyen adayı yenisiyle geçersizleşir; aday hazırlandıktan sonra değişen döneme onay verilmez', async () => {
    const documentId = (await upload()).body.id;
    await post('proposals', avans(documentId));
    await post('proposals', avans(documentId, { decemberPercent: 35.75 }));
    const [only] = await pending();
    expect(only.annualRate).toBe(0.3575);
    expect((await get('/proposals')).body.decided).toEqual([expect.objectContaining({ status: 'GECERSIZ', annualRate: 0.3775 })]);
    // Eski aday beklerken aynı dönem başka yoldan yazılmış olsun (yarış)
    await sentetikOranYaz(db, { data: {
      tenantId: w.officeId, interestType: AVANS, validFrom: new Date('2027-01-01'), validTo: new Date('2027-06-30'), annualRate: 0.4, source: 'TCMB', sourceRef: 's', sourceUrl: TCMB,
      verifiedAt: new Date('2027-01-01'), verificationMethod: 's', status: 'DOGRULANDI', approvedById: w.owner, versionHash: 's',
    } });
    const late = await post('proposals/approve', { ids: [only.id], reason: 'x' });
    expect([late.status, late.body.code]).toEqual([409, 'RATE_CHANGED']);
    expect(await rateOn('2027-01-02', AVANS)).toBe(0.4);
  });

  it('eşzamanlı onay ve ret: yalnız biri sonuçlanır', async () => {
    const documentId = (await upload()).body.id;
    await post('proposals', avans(documentId));
    const [{ id }] = await pending();
    const answers = await Promise.all([post('proposals/approve', { ids: [id], reason: 'a' }), post('proposals/reject', { ids: [id], reason: 'b' }), post('proposals/approve', { ids: [id], reason: 'c' })]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([201, 409, 409]);
    const approved = (await db.rateProposal.findUniqueOrThrow({ where: { id } })).status === 'ONAYLANDI';
    expect(await db.rateSchedule.count({ where: { tenantId: w.officeId } })).toBe(approved ? 1 : 0);
  });

  it('başka büronun adayı, belgesi ve oranı kullanılamaz', async () => {
    const mine = w;
    const documentId = (await upload()).body.id;
    await post('proposals', avans(documentId));
    const [{ id }] = await pending();
    w = await world();
    expect((await post('proposals/approve', { ids: [id], reason: 'x' })).status).toBe(404);
    expect((await post('proposals', avans(documentId))).status).toBe(400);
    expect((await get(`/documents/${documentId}`)).status).toBe(404);
    expect((await get(`/documents/${documentId}`, mine.clerk)).status).toBe(200);
  });

  it('kaynak belgesi: içeriği tanınmayan dosya reddedilir, aynı içerik bir kez saklanır, indirilen dosya aynıdır', async () => {
    expect((await upload(Buffer.from('<html>sahte</html>'), 'teblig.pdf')).status).toBe(400);
    const first = (await upload()).body;
    expect(first.sha256).toBe(createHash('sha256').update(PDF).digest('hex'));
    expect((await upload(PDF, 'baska-ad.pdf')).body.id).toBe(first.id);
    const file = await get(`/documents/${first.id}`).buffer(true).parse((res, done) => { const parts: Buffer[] = []; res.on('data', (part) => parts.push(part)); res.on('end', () => done(null, Buffer.concat(parts))); });
    expect(file.headers['content-type']).toContain('application/pdf');
    expect(file.headers['content-disposition']).toMatch(/^attachment/);
    expect(file.body.equals(PDF)).toBe(true);
  });

  it.each<[string, object, RegExp]>([
    ['dayanak gününden önce görülmüş oran (beklenti)', { seenOn: '2026-12-30' }, /31\.12\.2026 gününde belli olur/],
    ['ileri tarihli görülme', { seenOn: '2027-01-03' }, /bugünden ileri olamaz/],
    ['resmî olmayan adres', { sourceUrl: 'https://example.test/oran' }, /resmî kaynağın adresi/],
    ['ikinci yarı, 30 Haziran oranı yok', { half: 2 }, /30\.06\.2027 günkü TCMB oranını/],
    ['kural yürürlükte değilken kanuni faiz', { kind: LEGAL, year: 2025 }, /TCMB oranına bağlı değildi/],
    ['Resmî Gazete bilgisi olmayan TTK m.1530 oranı', { kind: TTK, percent: 40 }, /yalnız yayımlanmış tebliğden/],
    ['yanlış yılın tebliği', { kind: TTK, percent: 40, sourceUrl: RG, gazetteDate: '2026-01-02', gazetteNumber: '1' }, /yayımlanmış olamaz/],
    ['kesir olarak yazılmış oran', { decemberPercent: 0.3775 }, /yüzde olarak yazın/],
  ])('elle aday reddi — %s', async (_name, change, message) => {
    const answer = await post('proposals', avans((await upload()).body.id, change));
    expect(answer.status).toBe(400);
    expect(String(answer.body.message)).toMatch(message);
    expect(await pending()).toEqual([]);
  });

  it('kullanıcı sonuç oranı yazamaz: kanuni faiz reeskonttan, ikinci yarı beş puan kuralıyla bulunur; 10 Ocak beklenmez', async () => {
    const documentId = (await upload()).body.id;
    expect((await post('proposals', avans(documentId, { annualRate: 0.5 }))).status).toBe(400);
    await post('proposals', avans(documentId, { kind: LEGAL, decemberPercent: 36.75 }));
    expect((await pending(LEGAL))[0]).toMatchObject({ validFrom: '2027-01-01', validTo: '2027-06-30', annualRate: 0.294, calculationMethod: 'REESKONT_YUZDE_80' });
    jest.setSystemTime(new Date('2027-07-02T09:00:00Z'));
    await post('proposals', avans(documentId, { half: 2, junePercent: 32.75, seenOn: '2027-07-01' }));
    expect((await pending(AVANS))[0]).toMatchObject({ validFrom: '2027-07-01', validTo: '2027-12-31', annualRate: 0.3275 });
  });
});
