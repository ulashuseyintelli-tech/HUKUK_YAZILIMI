import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { parseArgs, runRateTool } from '../../../../../scripts/seed-interest-rates';
import { onayliAday, onayliOranSil } from '../../../../../test/sentetik-oran-satirlari';
import { resolveTestDatabaseUrl } from '../../../../../test/test-db-env';
import { RateScheduleService, type VerifiedRateInput } from '../../rate-schedule.service';
import { InterestTypeCode } from '../../types/domain.types';
import { minimumRecoveryCandidates } from '../rate-candidates';
import { RateProviderService } from '../rate-provider.service';
import { verifiedRateCatalog } from '../verified-rate-catalog';

/** Oran tablosunun tek yazma yolu + yükleme betiği: gerçek PostgreSQL. */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('RATE-SCHEDULE-WRITE DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
const describeDb = TEST_DB_URL ? describe : describe.skip;

const { LEGAL_3095: LEGAL, COMMERCIAL_AVANS_3095_2_2: AVANS } = InterestTypeCode;

describeDb('rate_schedule yazma yolu ve yükleme betiği (tek kullanımlık PostgreSQL)', () => {
  jest.setTimeout(180_000);
  let db: PrismaClient;
  let service: RateScheduleService;
  let tenantId: string;
  let officeId: string;
  const tenants: string[] = [];
  const catalog = verifiedRateCatalog(LEGAL);
  const last = catalog[catalog.length - 1];
  const input = (p: Partial<VerifiedRateInput> = {}): VerifiedRateInput => ({ ...last, ...p });
  let ctx: { actor: string; approvedById: string };
  /** Oranın onaylı adayıyla birlikte yazılacak hâli. */
  const approved = (rate: VerifiedRateInput) => onayliAday(db, officeId, rate, ctx.approvedById);
  const day = (iso: string) => new Date(`${iso}T00:00:00Z`);

  const newOffice = async () => {
    tenantId = `test-oranyaz-${randomUUID().slice(0, 8)}`;
    tenants.push(tenantId);
    await db.tenant.create({ data: { id: tenantId, name: tenantId, slug: tenantId } });
    officeId = (await db.office.create({ data: { tenantId, name: 'Sentetik büro' } })).id;
    ctx = { actor: 'test', approvedById: (await db.user.create({ data: { tenantId, email: `${tenantId}@example.test`, name: 'Sentetik', surname: 'Sahip', passwordHash: 'x' } as never })).id };
    return { tenantId, officeId };
  };
  /** Eski betiğin bıraktığı satır: açık uçlu, doğrulaması yok. */
  const legacy = (interestType: InterestTypeCode, from: string, annualRate: number) =>
    db.rateSchedule.create({ data: { tenantId: officeId, interestType, validFrom: day(from), validTo: null, annualRate, source: 'TCMB', versionHash: 'eski' } });
  const rows = (id = officeId) => db.rateSchedule.findMany({ where: { tenantId: id }, orderBy: [{ interestType: 'asc' }, { validFrom: 'asc' }] });
  const history = (id = officeId) => db.rateScheduleHistory.findMany({ where: { tenantId: id }, orderBy: { createdAt: 'asc' } });
  const tool = async (...argv: string[]) => {
    const lines: string[] = [];
    const writes = argv.includes('--aday-hazirla');
    const extra = writes ? [...(argv.some((arg) => arg.startsWith('--gerekce')) ? [] : ['--gerekce=Sentetik yükleme']), '--yapan=Sentetik Kişi'] : [];
    const total = await runRateTool(db, parseArgs([...argv, ...extra]), (line) => lines.push(line));
    return { ...total, text: lines.join('\n') };
  };
  const pending = (id = officeId) => db.rateProposal.findMany({ where: { tenantId: id, status: 'BEKLIYOR' }, orderBy: [{ kind: 'asc' }, { validFrom: 'asc' }] });
  const rateOn = (date: string, interestType = LEGAL) =>
    new RateProviderService(db as never).requireRateOnDate({ tenantId, interestType, date }).then((r) => r.annualRate, (e) => e.reason);

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    service = new RateScheduleService(db as never);
    await db.$connect();
  });
  beforeEach(newOffice);
  afterAll(async () => {
    // Geçmiş satırı silinemez (yalnız eklenir); yabancı anahtar taşımadığı için büro silinebilir
    await onayliOranSil(db, tenants);
    await db.tenant.deleteMany({ where: { id: { in: tenants } } });
    await db.$disconnect();
  });

  it('eklenen satır kaynağı ve doğrulamasıyla saklanır, geçmişe yazılır, hesaba girer', async () => {
    await service.addRate(await approved(input()), officeId, ctx);
    expect(await rows()).toMatchObject([{ status: 'DOGRULANDI', sourceUrl: last.sourceUrl, gazetteNumber: last.gazetteNumber, verifiedAt: day('2026-12-27'), createdBy: 'test', approvedById: ctx.approvedById, approvedAt: expect.any(Date), calculationMethod: 'REESKONT_YUZDE_80' }]);
    expect(await history()).toMatchObject([{ action: 'EKLENDI', actor: 'test', relatedRateId: null, validFrom: day('2026-07-31'), validTo: day('2026-12-31') }]);
    expect(await rateOn('2026-12-31')).toBe(0.31);
    expect(await rateOn('2027-01-01')).toBe('RATE_NOT_FOUND');
  });

  it.each<[string, Partial<VerifiedRateInput>]>([
    ['açık uçlu', { validTo: undefined as never }],
    ['bitişi başından önce', { validTo: '2026-01-01' }],
    ['yüzde olarak girilmiş', { annualRate: 31 }],
    ['sıfır', { annualRate: 0 }],
    ['doğrulama tarihi yok', { verifiedAt: '' }],
    ['hesaplama yöntemi yok', { calculationMethod: '' }],
    ['kaynağı resmî değil', { sourceUrl: 'https://tcmb.gov.tr.example.test/oran' }],
  ])('%s satır yazılmaz', async (_name, change) => {
    await expect(service.addRate(input(change), officeId, ctx)).rejects.toMatchObject({ reason: 'RATE_INVALID' });
    expect(await rows()).toEqual([]);
  });

  it('onaylayanı olmayan satır yazılmaz', async () => {
    await expect(service.addRate(input(), officeId, { actor: 'test', approvedById: '' })).rejects.toMatchObject({ reason: 'RATE_INVALID' });
    expect(await rows()).toEqual([]);
  });

  it('onaylanmış adayı olmayan satır yazılmaz (S3-B, S29)', async () => {
    await expect(service.addRate(input(), officeId, ctx)).rejects.toMatchObject({ reason: 'RATE_INVALID', message: expect.stringContaining('onaylanmış adaydan') });
    expect(await rows()).toEqual([]);
  });

  it('kayıtlı dönemle tek gün çakışma reddedilir; reddedilen toplu düzeltmenin hiçbir adımı kalmaz', async () => {
    await service.addRate(await approved(input()), officeId, ctx);
    const old = await legacy(LEGAL, '2006-01-01', 0.2);
    await expect(service.addRate(await approved(input({ validFrom: '2026-12-31', validTo: '2027-06-30' })), officeId, ctx)).rejects.toMatchObject({ reason: 'RATE_OVERLAP' });
    await expect(service.replaceRates([await approved(catalog[2]), await approved(input())], [old.id], officeId, { ...ctx, reason: 'deneme' })).rejects.toMatchObject({ reason: 'RATE_OVERLAP' });
    expect(await rows()).toHaveLength(2);
    expect((await rows())[0]).toMatchObject({ id: old.id, status: null });
    expect(await history()).toHaveLength(1);
  });

  it('eşzamanlı iki aynı ekleme: biri yazılır, öteki çakışmayla reddedilir', async () => {
    const rates = [await approved(input()), await approved(input()), await approved(input())];
    const results = await Promise.allSettled(rates.map((rate) => service.addRate(rate, officeId, ctx)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected').map((r: any) => r.reason.reason)).toEqual(['RATE_OVERLAP', 'RATE_OVERLAP']);
    expect(await rows()).toHaveLength(1);
    expect(await history()).toHaveLength(1);
  });

  it('başka büronun satırı düzeltilemez', async () => {
    const other = await legacy(LEGAL, '2024-06-01', 0.2);
    await newOffice();
    await expect(service.replaceRates([await approved(input())], [other.id], officeId, { ...ctx, reason: 'deneme' })).rejects.toMatchObject({ reason: 'RATE_CHANGED' });
    expect(await rows()).toEqual([]);
  });

  it('geçmiş satırı veritabanında da değiştirilemez ve silinemez', async () => {
    await service.addRate(await approved(input()), officeId, ctx);
    const [entry] = await history();
    await expect(db.rateScheduleHistory.update({ where: { id: entry.id }, data: { reason: 'x' } })).rejects.toThrow();
    await expect(db.rateScheduleHistory.delete({ where: { id: entry.id } })).rejects.toThrow();
    await expect(db.$executeRawUnsafe('TRUNCATE "rate_schedule_history"')).rejects.toThrow(/cannot be truncated/);
    expect(await history()).toEqual([entry]);
  });

  describe('scripts/seed-interest-rates.ts', () => {
    it('seçenek verilmezse bütün büroları okur, hiçbir şey yazmaz; yanlış eski satırı adıyla bildirir', async () => {
      await legacy(AVANS, '2025-09-17', 0.4225);
      const before = await rows();
      const total = await db.rateSchedule.count();
      const report = await tool();
      expect(report).toMatchObject({ prepared: 0 });
      expect(await pending()).toEqual([]);
      expect(report.text).toContain('Yalnız fark raporu; hiçbir şey yazılmaz.');
      expect(report.text).toMatch(/17\.09\.2025 – bitiş yok {2}%42,25 {2}oranı doğrulanmış orandan farklı \(%44,25, %39,75\)/);
      expect(await rows()).toEqual(before);
      expect(await db.rateSchedule.count()).toBe(total);
      expect(await history()).toEqual([]);
    });

    it('--aday-hazirla yalnız seçilen büroya, eksik ve yanlış dönemler için ADAY yazar; oran tablosu değişmez, yinelenince eklemez', async () => {
      const other = await newOffice();
      await newOffice();
      const old = await legacy(AVANS, '2025-09-17', 0.4225);
      const args = ['--aday-hazirla', '--gerekce=Resmî tabloyla karşılaştırma', `--tenant-slug=${tenantId}`, '--only=COMMERCIAL_AVANS_3095_2_2'];
      expect((await tool(...args)).prepared).toBe(verifiedRateCatalog(AVANS).length);
      expect(await rows()).toEqual([old]);
      expect(await history()).toEqual([]);
      expect(await rateOn('2025-03-01', AVANS)).toBe('RATE_NOT_FOUND'); // onaysız aday hesaba girmez
      expect((await pending()).slice(-2)).toMatchObject([
        { validFrom: day('2025-07-01'), previousVersionId: old.id, origin: 'KAYITLI_TARIHCE', preparedReason: 'Resmî tabloyla karşılaştırma', preparedBy: 'seed-interest-rates: Sentetik Kişi' },
        { validFrom: day('2026-01-01'), previousVersionId: old.id },
      ]);
      expect(await pending(other.officeId)).toEqual([]);
      expect((await tool(...args)).prepared).toBe(0);
    });

    it('dört tür birlikte hazırlanınca bütün katalog aday olur; oran satırı yazılmaz', async () => {
      const size = [LEGAL, AVANS, InterestTypeCode.TTK_1530 as const].reduce((n, type) => n + verifiedRateCatalog(type as never).length, 0) + minimumRecoveryCandidates().length;
      expect((await tool('--aday-hazirla', `--tenant-slug=${tenantId}`)).prepared).toBe(size);
      expect(await rows()).toEqual([]);
    });

    it('elle doğrulanmış gözlem dosyasıyla yeni dönemin adayı hazırlanır; 31 Aralık yeter', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'oran-gozlem-'));
      jest.useFakeTimers({ now: new Date('2027-01-11T09:00:00Z'), doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
      try {
        await tool('--aday-hazirla', `--tenant-slug=${tenantId}`, '--only=LEGAL_3095');
        const file = join(dir, 'gozlem.json');
        const seen = (day: string) => writeFileSync(file, JSON.stringify({ sayfa: { adres: 'https://www.tcmb.gov.tr/oran', sha256: 'a'.repeat(64), gorulmeTarihi: day }, gorulenSonGun: day }));
        seen('2026-12-30');
        const args = ['--aday-hazirla', `--tenant-slug=${tenantId}`, '--only=LEGAL_3095', `--gozlem-dosyasi=${file}`];
        expect((await tool(...args)).prepared).toBe(0);
        seen('2026-12-31');
        expect((await tool(...args)).prepared).toBe(1);
        expect((await pending()).pop()).toMatchObject({ validFrom: day('2027-01-01'), validTo: day('2027-06-30'), sourceDocumentId: null });
        expect(Number((await pending()).pop()!.annualRate)).toBe(0.294);
        expect(await rateOn('2027-01-05')).toBe('RATE_NOT_FOUND');
      } finally {
        jest.useRealTimers();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it.each([
      [['--aday-hazirla'], 'büro açıkça seçilmelidir'],
      [['--aday-hazirla', '--tenant-slug=a', '--butun-burolar'], 'birlikte verilemez'],
      [['--aday-hazirla', '--tenant-slug=a', '--yapan=x'], '--gerekce'],
      [['--aday-hazirla', '--tenant-slug=a', '--gerekce=x'], '--yapan'],
      // Eski yazma seçenekleri kalktı: oran yalnız onayla yazılır
      [['--yaz', '--tenant-slug=a', '--gerekce=x', '--yapan=x'], 'Bilinmeyen seçenek'],
      [['--duzelt', '--tenant-slug=a', '--gerekce=x', '--yapan=x'], 'Bilinmeyen seçenek'],
      [['--onyl=LEGAL_3095'], 'Bilinmeyen seçenek'],
      [['--only=YOK'], 'Bilinmeyen oran türü'],
    ])('%j reddedilir', (argv, message) => {
      expect(() => parseArgs(argv)).toThrow(message);
    });

    it('ayırıcı ve seçeneksiz çağrı yazma açmaz', () => {
      expect(parseArgs(['--'])).toMatchObject({ prepare: false, allOffices: false });
    });

    it('askıdaki büroya aday yazılmaz, atlandığı söylenir', async () => {
      await db.tenant.update({ where: { id: tenantId }, data: { lifecycle: 'SUSPENDED' } });
      const report = await tool('--aday-hazirla', `--tenant-slug=${tenantId}`, '--only=LEGAL_3095');
      expect(report.prepared).toBe(0);
      expect(report.text).toContain('büro etkin değil; aday hazırlanmadı');
      expect(await pending()).toEqual([]);
    });

    it('olmayan kiracı hatadır', async () => {
      await expect(tool('--aday-hazirla', '--tenant-slug=yok-boyle-kiraci')).rejects.toThrow('Kiracı bulunamadı');
    });
  });
});
