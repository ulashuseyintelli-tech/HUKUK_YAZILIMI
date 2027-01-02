// CaseModule grafiği pdf-poppler'a uzanır; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { revokeClientFinance } from '../../../../test/finance-access';
import { accruing, INTEREST_FREE, seedClaimItem } from '../../../../test/interest-claim-seeds';
import { buildScopeApp, createScopeWorld, grantClientFinanceView, grantFinanceAuthority, scopeHttp, type ScopeWorld } from '../../../../test/p3-scope-world';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CaseModule } from '../../case/case.module';
import { ClaimItemModule } from '../../claim-item/claim-item.module';
import { CollectionModule } from '../../collection/collection.module';
import { OfficeApprovalExecutorModule } from '../../office-approval/office-approval-executor.module';
import { CaseStatusModule } from '../case-status.module';
import { CaseStatusService } from '../case-status.service';
import { closeFinanceBlock } from '../case-close-finance-block';
import { caseAllocationVerified } from '../../interest-engine/orchestration/collection-split-check';
import { CaseBalanceService } from '../../interest-engine/orchestration/case-balance.service';
import { withRepeatedReads } from '../../interest-engine/orchestration/repeated-reads';

/**
 * Owner kararı 31.12.2026, soru 49-A: bekleyen ödeme iptali, mahsup ya da açıklanamayan bakiye varken dosya hiçbir yoldan kapatılmaz;
 * onay da engeli aşmaz. Gerçek HTTP + gerçek faiz motoru + tek kullanımlık PostgreSQL.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('S49 requires disposable TEST_DATABASE_URL in CI.');
const describeDb = url ? describe : describe.skip;
const CODE = 'CASE_CLOSE_FINANCE_BLOCKED';
const REVIEW = 'CASE_CLOSE_FINANCE_SCOPE_REVIEW';

describeDb('S49-A: mali engel varken dosya kapatılmaz', () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  let partner = '';
  let clientId = '';
  const http = scopeHttp(() => app);

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [CaseModule, ClaimItemModule, CollectionModule, CaseStatusModule, OfficeApprovalExecutorModule]);
  });
  afterAll(async () => {
    await app?.close();
    await db.$disconnect();
  });
  beforeEach(async () => {
    w = await createScopeWorld(db, 's49');
    clientId = (await db.client.create({ data: { tenantId: w.tA, displayName: 'Sentetik Alacaklı', type: 'COMPANY' } as never })).id;
    await db.case.update({ where: { id: w.c.c1 }, data: { clientId, currency: 'TRY', caseStatus: 'DERDEST' } });
    await db.caseLawyer.create({ data: { caseId: w.c.c1, lawyerId: w.lawyer.resp, casePermissions: { canEditCase: true, canViewFinance: true, canEditFinance: true, canChangeStatus: true } } });
    const debtor = await db.debtor.create({ data: { tenantId: w.tA, type: 'INDIVIDUAL', name: 'Sentetik Borçlu' } as never });
    await db.caseDebtor.create({ data: { caseId: w.c.c1, debtorId: debtor.id, role: 'ASIL_BORCLU' } });
    partner = (await db.user.create({ data: { tenantId: w.tA, email: `s49-${w.suffix}@example.test`, name: 'partner', surname: 'S49', role: 'USER' } })).id;
    await db.lawyer.create({ data: { tenantId: w.tA, userId: partner, name: 'Av', surname: 'Ortak', isActive: true, lawyerRank: 'PARTNER', tckn: '10000000146' } });
    await db.lawyer.update({ where: { id: w.lawyer.resp }, data: { tckn: '20000000046' } });
    await grantClientFinanceView(db, w.tA, clientId, [w.u.resp, partner]);
    await grantFinanceAuthority(db, w.tA, w.u.resp, partner);
  });

  const item = (type: string, amount: number, extra: Record<string, unknown> = {}) => seedClaimItem(db, { tenantId: w.tA, caseId: w.c.c1 }, type, amount, extra);
  const change = (status: string, actor = w.u.resp) => http.post(actor, `/case-status/${w.c.c1}/change`, { status });
  const row = () => db.case.findUniqueOrThrow({ where: { id: w.c.c1 }, select: { caseStatus: true, status: true, isArchived: true } });
  const OPEN = { caseStatus: 'DERDEST', status: 'ACTIVE', isArchived: false };
  const closeRequests = () => db.officeApprovalRequest.count({ where: { tenantId: w.tA, actionCode: 'FINANCIAL_CASE_CLOSE' } });
  const collect = async () => {
    const res = await http.post(w.u.resp, `/cases/${w.c.c1}/collections`, { idempotencyKey: `s49-${randomUUID()}`, amount: 777.43, currency: 'TRY', type: 'TAHSILAT', channel: 'BANKA', date: '2026-10-01' });
    expect([res.status, res.body.message]).toEqual([201, undefined]);
    return res.body.id as string;
  };
  const heldSurplus = async () => (await db.collectionOverpayment.findMany({ where: { caseId: w.c.c1, status: 'HELD' } })).map((line) => Number(line.remainingAmount));
  const requestVoid = async (id: string) => {
    const res = await http.post(w.u.resp, `/collections/${id}/cancel`, { cancelReason: 'Sentetik iptal gerekçesi' });
    expect(res.status).toBe(201);
    return db.officeApprovalRequest.findFirstOrThrow({ where: { tenantId: w.tA, targetRef: id, status: 'PENDING_APPROVAL' } });
  };

  /** Kalemin durumu gerçek uçtan istenir, ikinci kişi onaylar. */
  const askItem = (id: string, status: 'CANCELLED' | 'WAIVED', user = w.u.resp) => {
    const call = request(app.getHttpServer());
    return status === 'CANCELLED' ? call.delete(`/claim-items/${id}`).set('x-test-user-id', user) : call.put(`/claim-items/${id}`).set('x-test-user-id', user).send({ status });
  };
  const endItem = async (id: string, status: 'CANCELLED' | 'WAIVED') => {
    expect((await askItem(id, status)).status).toBe(200);
    const talep = await db.officeApprovalRequest.findFirstOrThrow({ where: { tenantId: w.tA, targetRef: id, status: 'PENDING_APPROVAL' } });
    expect((await http.post(partner, `/office-approvals/${talep.id}/approve`, {})).status).toBe(201);
    expect((await db.claimItem.findUniqueOrThrow({ where: { id } })).status).toBe(status);
  };
  /** Tahsilatın tamamı masraf kalemine sayılır, sonra masraf kalemi iptal ya da feragat edilir; asıl alacak durur. */
  const endedAfterCollection = async (status: 'CANCELLED' | 'WAIVED') => {
    await item('PRINCIPAL', 1_000, INTEREST_FREE);
    const expense = await item('EXPENSE', 777.43, INTEREST_FREE);
    const id = await collect();
    expect((await db.ledgerAllocation.findMany({ where: { claimItemId: expense } })).map((line) => Number(line.amount))).toEqual([777.43]);
    await endItem(expense, status);
    return id;
  };

  /** Feragat edilen kaleme sayılmış ödeme: ileti tahsilatı iptal ettirmez, önce mali yetkiliye yönlendirir. */
  const FERAGAT_NEDENI = /sonradan feragat edilmiş(?!.*iptal edip yeniden girin).*fazla ödemeye ya da mahsubu bekleyen tahsilata çevirebilir.*önce büronun mali yetkilisine başvurun/;
  const ENGELLER: Array<[string, RegExp, () => Promise<unknown>]> = [
    ['iptali onay bekleyen tahsilat', /iptali onay bekliyor/, async () => { await item('PRINCIPAL', 10_000, INTEREST_FREE); await requestVoid(await collect()); }],
    ['mahsubu bekleyen tahsilat', /mahsubu bekleyen tahsilat/, async () => { await item('PRINCIPAL', 10_000, accruing('2026-09-01')); await collect(); }],
    ['mahsup kaydı olmayan eski tahsilat', /mahsup kaydı olmayan eski tahsilat/, async () => {
      await item('PRINCIPAL', 10_000, INTEREST_FREE);
      await db.collection.create({ data: { tenantId: w.tA, caseId: w.c.c1, amount: 7_000, currency: 'TRY', type: 'TAHSILAT', channel: 'BANKA', status: 'CONFIRMED', date: new Date('2026-09-15'), idempotencyKey: `eski-${randomUUID()}` } as never });
    }],
    ['kalemde defterle açıklanamayan tahsil tutarı', /bakiye açıklanamıyor/, async () => {
      const id = await item('PRINCIPAL', 10_000, INTEREST_FREE);
      await db.claimItem.update({ where: { id }, data: { collectedAmount: 333.21 } });
    }],
    ['sonucu belli olmayan fazla ödeme', /borçtan fazla tahsil edilmiş/, async () => { await item('PRINCIPAL', 500, INTEREST_FREE); await collect(); expect(await heldSurplus()).toEqual([277.43]); }],
    ['ayrı yazılmış vergi kalemi varken girilen tahsilat', /mahsubu bekleyen tahsilat/, async () => {
      await item('PRINCIPAL', 500, INTEREST_FREE);
      await item('TAX_KDV', 300, INTEREST_FREE); // borç hesabı durur; tahsilat eksik borca sayılmaz, bekler
      await collect();
      expect(await db.ledgerAllocation.count({ where: { ledgerEntry: { caseId: w.c.c1 } } })).toBe(0);
    }],
    ['önceki sürümden kalan, hiçbir kaleme yazılmamış tahsilat artığı', /hiçbir alacak kalemine/, async () => {
      const id = await item('PRINCIPAL', 500, INTEREST_FREE);
      const tahsilat = await collect();
      // Önceki sürüm vergi kalemi varken artanı fazla ödeme kaydı açmadan bırakıyordu
      await db.collectionOverpayment.deleteMany({ where: { caseId: w.c.c1 } });
      await item('TAX_KDV', 300, INTEREST_FREE);
      expect(await heldSurplus()).toEqual([]);
      expect((await db.ledgerAllocation.findMany({ where: { ledgerEntry: { collectionId: tahsilat } } })).map((line) => [line.claimItemId, Number(line.amount)])).toEqual([[id, 500]]);
    }],
    ['sayıldığı kalem sonradan iptal edilen tahsilat', /sonradan iptal edilmiş.*iptal edip yeniden girin/, () => endedAfterCollection('CANCELLED')],
    ['sayıldığı kalemden sonradan feragat edilen tahsilat', FERAGAT_NEDENI, () => endedAfterCollection('WAIVED')],
    ['tahsilat kaydına bağlı olmayan defter ödemesinin artığı', /tahsilat kaydına bağlı olmayan/, async () => {
      const id = await item('PRINCIPAL', 500, { ...INTEREST_FREE, collectedAmount: 500 });
      await db.ledgerEntry.create({ data: { tenantId: w.tA, caseId: w.c.c1, entryType: 'PAYMENT', status: 'CONFIRMED', amount: 777.43, currency: 'TRY', entryDate: new Date('2026-10-01T00:00:00Z'), allocations: { create: { claimItemId: id, amount: 500, allocationOrder: 1 } } } });
    }],
  ];
  const YOLLAR: Array<[string, () => Promise<request.Response>]> = [
    ...['HITAM', 'INFAZ', 'MUVEKKILE_IADE', 'ACIZ', 'BATAK', 'MAHSUP', 'TEMLIK', 'SULH', 'FERAGAT', 'AZIL'].map((status): [string, () => Promise<request.Response>] => [status, () => change(status)]),
    ...['CLOSED', 'ARCHIVED'].map((status): [string, () => Promise<request.Response>] => [`eski durum alanı ${status}`, async () => request(app.getHttpServer()).put(`/cases/${w.c.c1}`).set('x-test-user-id', w.u.resp).send({ status })]),
    ['arşive kaldırma', async () => request(app.getHttpServer()).patch(`/cases/${w.c.c1}`).set('x-test-user-id', w.u.resp).send({ isArchived: true })],
  ];

  it.each(ENGELLER)('%s: bütün kapatma yolları 409 ve nedeni döner, talep açılmaz, dosya değişmez', async (_ad, neden, kur) => {
    await kur();
    const sonuc: unknown[] = [];
    for (const [yol, kapat] of YOLLAR) {
      const res = await kapat();
      sonuc.push([yol, res.status, res.body.code, neden.test(res.body.message)]);
    }
    expect(sonuc).toEqual(YOLLAR.map(([yol]) => [yol, 409, CODE, true]));
    expect(await row()).toEqual(OPEN);
    expect(await closeRequests()).toBe(0);
    // Açık statüler arasındaki geçiş kapatma değildir
    expect((await change('ISLEMDE')).body.success).toBe(true);
  });

  it('talepten sonra doğan engel onayı geri çevirir, talep beklemede kalır; engel kalkınca aynı onay uygulanır', async () => {
    await item('PRINCIPAL', 10_000, INTEREST_FREE);
    const id = await collect();
    const talep = await change('HITAM');
    expect(talep.body.outcome).toBe('APPROVAL_REQUIRED');
    const iptal = await requestVoid(id);
    const approve = () => http.post(partner, `/office-approvals/${talep.body.approval.requestId}/approve`, {});
    const red = await approve();
    expect([red.status, red.body.code]).toEqual([409, CODE]);
    expect(red.body.message).toMatch(/iptali onay bekliyor/);
    expect(await row()).toEqual(OPEN);
    expect(await db.officeApprovalRequest.findUniqueOrThrow({ where: { id: talep.body.approval.requestId }, select: { status: true, executionStatus: true } })).toEqual({ status: 'PENDING_APPROVAL', executionStatus: 'NOT_RUN' });
    expect((await http.post(partner, `/office-approvals/${iptal.id}/reject`, { note: 'sentetik' })).status).toBe(201);
    expect((await approve()).status).toBe(201);
    expect((await row()).caseStatus).toBe('HITAM');
  });

  it('fazla ödeme: talepten sonra doğarsa onay uygulanmaz; yanlış tahsilat iptal edilince aynı onay uygulanır', async () => {
    await item('PRINCIPAL', 500, INTEREST_FREE);
    const talep = await change('HITAM');
    expect(talep.body.outcome).toBe('APPROVAL_REQUIRED');
    const id = await collect();
    const approve = () => http.post(partner, `/office-approvals/${talep.body.approval.requestId}/approve`, {});
    const red = await approve();
    expect([red.status, red.body.code]).toEqual([409, CODE]);
    expect(red.body.message).toMatch(/fazla tahsil edilmiş.*iptal edip/);
    expect(await row()).toEqual(OPEN);
    expect((await http.post(partner, `/office-approvals/${(await requestVoid(id)).id}/approve`, {})).status).toBe(201);
    expect(await heldSurplus()).toEqual([]);
    expect((await approve()).status).toBe(201);
    expect((await row()).caseStatus).toBe('HITAM');
  });

  it.each(['CANCELLED', 'WAIVED'] as const)('%s kaleme sayılan tahsilat iptal edilip yeniden girilince kalan alacağa sayılır ve dosya kapanır', async (status) => {
    const id = await endedAfterCollection(status);
    expect([(await change('SULH')).status, (await row()).caseStatus]).toEqual([409, 'DERDEST']);
    expect((await http.post(partner, `/office-approvals/${(await requestVoid(id)).id}/approve`, {})).status).toBe(201);
    await collect();
    expect((await db.claimItem.findMany({ where: { caseId: w.c.c1, itemType: 'PRINCIPAL' } })).map((line) => Number(line.collectedAmount))).toEqual([777.43]);
    expect([(await change('SULH')).status, (await row()).caseStatus]).toEqual([201, 'SULH']);
  });

  it('tahsil edilmiş tek alacaktan feragat edilirse neden açıkça söylenir, gerçek tahsilat iptal ettirilmez', async () => {
    const id = await item('PRINCIPAL', 1_000, INTEREST_FREE);
    await collect();
    await endItem(id, 'WAIVED');
    const res = await change('FERAGAT');
    expect([res.status, res.body.code, res.body.message, await row()]).toEqual([409, CODE, expect.stringMatching(FERAGAT_NEDENI), OPEN]);
  });

  it('iki alacağa bölünen kısmi ödemeden sonra birinin kalanından feragat edilirse ileti gerçek tahsilatı iptal ettirmez', async () => {
    const first = await item('PRINCIPAL', 1_000, INTEREST_FREE);
    const second = await item('PRINCIPAL', 500, INTEREST_FREE);
    await collect();
    const paid = async (id: string) => Number((await db.claimItem.findUniqueOrThrow({ where: { id } })).collectedAmount);
    expect([await paid(first), await paid(second)]).toEqual([518.29, 259.14]);
    await endItem(first, 'WAIVED');
    const res = await change('SULH');
    expect([res.status, res.body.code, res.body.message, await row()]).toEqual([409, CODE, expect.stringMatching(FERAGAT_NEDENI), OPEN]);
  });

  it('aynı tahsilat hem iptal hem feragat edilen kaleme sayılıysa ileti tahsilatı iptal ettirmez', async () => {
    const first = await item('PRINCIPAL', 1_000, INTEREST_FREE);
    const second = await item('PRINCIPAL', 500, INTEREST_FREE);
    await collect();
    await endItem(second, 'CANCELLED');
    await endItem(first, 'WAIVED');
    expect((await change('SULH')).body.message).toMatch(FERAGAT_NEDENI);
  });

  it('tahsilat kaydına bağlı olmayan defter ödemesinin tamamı kaleme yazılıysa dosya kapanır', async () => {
    const id = await item('PRINCIPAL', 777.43, { ...INTEREST_FREE, collectedAmount: 777.43 });
    await db.ledgerEntry.create({ data: { tenantId: w.tA, caseId: w.c.c1, entryType: 'PAYMENT', status: 'CONFIRMED', amount: 777.43, currency: 'TRY', entryDate: new Date('2026-10-01T00:00:00Z'), allocations: { create: { claimItemId: id, amount: 777.43, allocationOrder: 1 } } } });
    expect([(await change('SULH')).status, (await row()).caseStatus]).toEqual([201, 'SULH']);
  });

  /** Önceki sürümde onay, tahsilat başına yinelenen okumalar yüzünden işlem süresini aşıyor ve dosya hiç kapanamıyordu. */
  it('120 tahsilatlı düzgün dosyanın kapanışı onaylanır', async () => {
    await item('PRINCIPAL', 100_000, INTEREST_FREE);
    for (let day = 0; day < 120; day++) {
      const date = new Date(Date.UTC(2026, 1, 1 + day)).toISOString().slice(0, 10);
      const res = await http.post(w.u.resp, `/cases/${w.c.c1}/collections`, { idempotencyKey: `s49-${randomUUID()}`, amount: 450, currency: 'TRY', type: 'TAHSILAT', channel: 'BANKA', date });
      expect(res.status).toBe(201);
    }
    const talep = await change('HITAM');
    expect(talep.body.outcome).toBe('APPROVAL_REQUIRED');
    const onay = await http.post(partner, `/office-approvals/${talep.body.approval.requestId}/approve`, {});
    expect([onay.status, onay.body.message, (await row()).caseStatus]).toEqual([201, undefined, 'HITAM']);

    // Kayıtlar tahsilat sayısından bağımsız bir kez okunur; yineleme geri gelirse süre yeniden sayıyla büyür
    const reads: string[] = [];
    const counted = new PrismaClient({ datasources: { db: { url } }, log: [{ emit: 'event', level: 'query' }] });
    counted.$on('query', (event) => reads.push(event.query));
    try {
      expect(await caseAllocationVerified(counted, app.get(CaseBalanceService, { strict: false }), { tenantId: w.tA, caseId: w.c.c1 })).toBe(true);
    } finally {
      await counted.$disconnect();
    }
    expect(reads.filter((query) => query.includes('FROM "public"."LedgerAllocation"')).length).toBeLessThanOrEqual(5);
    expect(reads.length).toBeLessThan(120 * 5);
  });

  it.each(['P2028', 'P2024'])('denetim süreye ya da bağlantı havuzuna takılırsa (%s) kayıtlarda hata varmış gibi söylenmez', async (code) => {
    await item('PRINCIPAL', 1_000, accruing('2026-10-02'));
    await collect();
    const block = (error: unknown) => closeFinanceBlock(db, { computeCaseBalance: async () => { throw error; } }, { tenantId: w.tA, caseId: w.c.c1 });
    expect(await block(Object.assign(new Error('sentetik'), { code }))).toMatch(/zamanında tamamlanamadı.*hata bulunduğu anlamına gelmez/);
    expect(await block(new Error('sentetik'))).toMatch(/bakiye açıklanamıyor/);
  });

  it('yinelenen okuma görünümü: aynı soru bir kez sorulur, farklı soru ve sonraki denetim yeniden okur', async () => {
    const id = await item('PRINCIPAL', 1_000, INTEREST_FREE);
    const read = (view: Pick<PrismaClient, 'claimItem'>, tenantId = w.tA) => view.claimItem.findFirst({ where: { id, tenantId }, select: { amount: true } });
    const view = withRepeatedReads(db);
    expect(Number((await read(view))?.amount)).toBe(1_000);
    await db.claimItem.update({ where: { id }, data: { amount: 2_000 } });
    expect(Number((await read(view))?.amount)).toBe(1_000);
    expect(await read(view, w.tB)).toBeNull();
    expect(Number((await read(withRepeatedReads(db)))?.amount)).toBe(2_000);
  });

  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  /** `table` tablosuna yazım bekletilir: `first` orada durur, sonra `second` başlar; ikincisi biter ya da kilitte bekler, kapı ondan sonra açılır. */
  const ordered = async (table: string, first: () => PromiseLike<request.Response>, second: () => PromiseLike<request.Response>) => {
    let release!: () => void;
    let ready!: () => void;
    const open = new Promise<void>((resolve) => { release = resolve; });
    const taken = new Promise<void>((resolve) => { ready = resolve; });
    const gate = db.$transaction(async (tx) => { await tx.$executeRawUnsafe(`LOCK TABLE public."${table}" IN SHARE MODE`); ready(); await open; }, { timeout: 60_000 });
    const waiting = async () => {
      const [{ c }] = await db.$queryRaw<{ c: bigint }[]>`
        SELECT count(DISTINCT l.pid) AS c FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE NOT l.granted AND a.datname = current_database()`;
      return Number(c);
    };
    try {
      await taken;
      const ilk = Promise.resolve(first());
      for (let i = 0; i < 500 && (await waiting()) < 1; i++) await pause(20);
      expect(await waiting()).toBe(1); // ilk istek denetimini yaptı, yazmak için bekliyor
      let bitti = false;
      const ikinci = Promise.resolve(second()).then((res) => { bitti = true; return res; });
      for (let i = 0; i < 500 && !bitti && (await waiting()) < 2; i++) await pause(20);
      release();
      return await Promise.all([ilk, ikinci]);
    } finally {
      release();
      await gate;
    }
  };

  describe('iptal talebi ile kapatma aynı anda', () => {
    const CLOSED_CODE = 'COLLECTION_CANCEL_CASE_CLOSED';
    const askVoid = (id: string) => http.post(w.u.resp, `/collections/${id}/cancel`, { cancelReason: 'Sentetik iptal gerekçesi' });
    const pendingVoids = (id: string) => db.officeApprovalRequest.count({ where: { tenantId: w.tA, targetRef: id, status: 'PENDING_APPROVAL' } });
    it('kapatma öndeyse iptal talebi onun sonucunu bekler ve reddedilir', async () => {
      await item('PRINCIPAL', 1_000, INTEREST_FREE);
      const id = await collect();
      const [kapat, iptal] = await ordered('CaseStatusHistory', () => change('SULH'), () => askVoid(id));
      expect([kapat.status, iptal.status, iptal.body.code, (await row()).caseStatus, await pendingVoids(id)]).toEqual([201, 409, CLOSED_CODE, 'SULH', 0]);
    });

    const HEMEN_KAPATANLAR = ['SULH', 'eski durum alanı CLOSED', 'arşive kaldırma'];
    it.each(YOLLAR.filter(([yol]) => HEMEN_KAPATANLAR.includes(yol)))('iptal talebi öndeyse kapatma (%s) onun sonucunu bekler ve reddedilir', async (_yol, kapatan) => {
      await item('PRINCIPAL', 1_000, INTEREST_FREE);
      const id = await collect();
      const [iptal, kapat] = await ordered('OfficeApprovalRequest', () => askVoid(id), kapatan);
      expect([iptal.status, kapat.status, kapat.body.code, await row(), await pendingVoids(id)]).toEqual([201, 409, CODE, OPEN, 1]);
    });
  });

  describe('kapanan dosyada ödenmiş kalem', () => {
    const CLOSED_ITEM = 'CLAIM_ITEM_CASE_CLOSED';
    const pendingItem = (id: string) => db.officeApprovalRequest.findFirst({ where: { tenantId: w.tA, targetRef: id, status: 'PENDING_APPROVAL' } });
    const approve = (id: string) => http.post(partner, `/office-approvals/${id}/approve`, {});
    const statusOf = async (id: string) => (await db.claimItem.findUniqueOrThrow({ where: { id } })).status;
    /** İki kalem, ödemenin tamamı masrafta; asıl alacağa ödeme sayılmamıştır. */
    const paidExpense = async () => {
      const principal = await item('PRINCIPAL', 1_000, INTEREST_FREE);
      const expense = await item('EXPENSE', 777.43, INTEREST_FREE);
      await collect();
      return { principal, expense };
    };

    /** Masraf kalemi olan dosyanın kapanışı avukat onayından geçer. */
    const closeFile = async () => {
      const talep = await change('HITAM');
      expect((await approve(talep.body.approval.requestId)).status).toBe(201);
      expect((await row()).caseStatus).toBe('HITAM');
    };
    const paidPrincipal = async () => { const id = await item('PRINCIPAL', 1_000, INTEREST_FREE); await collect(); return id; };

    it.each(['CANCELLED', 'WAIVED'] as const)('dosya kapalıyken %s talebi açılmaz; dosya yeniden açılınca aynı istek kabul edilir', async (status) => {
      const { expense } = await paidExpense();
      await closeFile();
      const ret = await askItem(expense, status);
      expect([ret.status, ret.body.code, await pendingItem(expense), await statusOf(expense)]).toEqual([409, CLOSED_ITEM, null, 'ACTIVE']);
      await db.case.update({ where: { id: w.c.c1 }, data: { caseStatus: 'DERDEST', status: 'ACTIVE' } });
      await endItem(expense, status);
    });

    it.each(['CANCELLED', 'WAIVED'] as const)('talep açıkken dosya kapanırsa %s onayı uygulanmaz ve talep beklemede kalır', async (status) => {
      const { expense } = await paidExpense();
      expect((await askItem(expense, status)).status).toBe(200);
      const talep = (await pendingItem(expense))!;
      await closeFile();
      const onay = await approve(talep.id);
      expect([onay.status, onay.body.code, (await pendingItem(expense))?.id, await statusOf(expense)]).toEqual([409, CLOSED_ITEM, talep.id, 'ACTIVE']);
    });

    it('ödeme sayılmamış kalem kapalı dosyada da iptal edilir', async () => {
      const { principal } = await paidExpense();
      await closeFile();
      await endItem(principal, 'CANCELLED');
    });

    it('tahsilatı göremeyen kişi ödenmiş ve ödenmemiş kalem için aynı yanıtı alır', async () => {
      const { principal, expense } = await paidExpense();
      await closeFile();
      await revokeClientFinance(db, w.tA, w.u.resp);
      const [odenmis, odenmemis] = [await askItem(expense, 'CANCELLED'), await askItem(principal, 'CANCELLED')];
      expect([odenmis.status, odenmis.body]).toEqual([odenmemis.status, odenmemis.body]);
      expect(JSON.stringify(odenmis.body)).not.toMatch(/ödeme sayılmış/);
    });

    it('kapatma ile kalem onayı aynı anda: kapatma öndeyse onay onun sonucunu bekler ve reddedilir', async () => {
      const paid = await paidPrincipal();
      expect((await askItem(paid, 'CANCELLED')).status).toBe(200);
      const talep = (await pendingItem(paid))!;
      const [kapat, onay] = await ordered('CaseStatusHistory', () => change('SULH'), () => approve(talep.id));
      expect([kapat.status, onay.status, onay.body.code, (await row()).caseStatus, await statusOf(paid)]).toEqual([201, 409, CLOSED_ITEM, 'SULH', 'ACTIVE']);
    });

    it('kapatma ile kalem onayı aynı anda: onay öndeyse kapatma onun sonucunu bekler ve reddedilir', async () => {
      const paid = await paidPrincipal();
      expect((await askItem(paid, 'CANCELLED')).status).toBe(200);
      const talep = (await pendingItem(paid))!;
      const [onay, kapat] = await ordered('ClaimItem', () => approve(talep.id), () => change('SULH'));
      expect([onay.status, kapat.status, kapat.body.code, await row(), await statusOf(paid)]).toEqual([201, 409, CODE, OPEN, 'CANCELLED']);
    });
  });

  it('onaylanmış statü talebinin yürütücüsü de engeli aşamaz', async () => {
    await item('PRINCIPAL', 10_000, INTEREST_FREE);
    await requestVoid(await collect());
    const statuses = app.get(CaseStatusService, { strict: false });
    for (const status of ['SULH', 'HITAM'] as const) {
      await expect(statuses.changeStatus(w.tA, w.c.c1, status, partner, undefined, { approvalRequestId: 'sentetik', approvalAttempt: 0 })).rejects.toMatchObject({ response: { code: CODE } });
    }
    expect(await row()).toEqual(OPEN);
  });

  it('zaten kapanmış dosyanın eski durum alanı ve arşivi engelden etkilenmez', async () => {
    await item('PRINCIPAL', 10_000, INTEREST_FREE);
    await requestVoid(await collect());
    await db.case.update({ where: { id: w.c.c1 }, data: { caseStatus: 'HITAM' } });
    expect((await request(app.getHttpServer()).patch(`/cases/${w.c.c1}`).set('x-test-user-id', w.u.resp).send({ isArchived: true })).status).toBe(200);
  });

  it('mali izni olmayan kişinin yanıtı engelden bağımsızdır', async () => {
    const goren: unknown[] = [];
    await item('PRINCIPAL', 10_000, INTEREST_FREE);
    const id = await collect();
    const dene = async (sonStatu: string) => {
      const res = await change(sonStatu, w.u.link);
      const requestId = res.body.approval.requestId as string;
      const onay = await http.post(w.u.resp, `/office-approvals/${requestId}/reject`, { note: 'sentetik' });
      goren.push([res.status, JSON.stringify(res.body).split(requestId).join('TALEP'), onay.status]);
      expect(JSON.stringify(res.body)).not.toMatch(/iptal|mahsub|tahsilat|bakiye/i);
    };
    await dene('HITAM');
    await requestVoid(id);
    await dene('HITAM');
    expect(goren[1]).toEqual(goren[0]);
    expect(await row()).toEqual(OPEN);
  });

  it('kapanışı onaylayan kişi mali bilgiyi göremiyorsa ret engelden bağımsız aynıdır', async () => {
    const other = await db.client.create({ data: { tenantId: w.tA, displayName: 'Sentetik İkinci', type: 'COMPANY' } as never });
    await item('PRINCIPAL', 10_000, INTEREST_FREE);
    const id = await collect();
    const talep = await change('HITAM');
    await db.caseClient.create({ data: { caseId: w.c.c1, clientId: other.id, role: 'ALACAKLI' } as never }); // yetkili ikinci müvekkile izinli değil
    const approve = async () => { const res = await http.post(partner, `/office-approvals/${talep.body.approval.requestId}/approve`, {}); return [res.status, res.body.code, res.body.message]; };
    const once = await approve();
    expect(once.slice(0, 2)).toEqual([409, REVIEW]);
    expect(once[2]).not.toMatch(/iptal|mahsub|tahsilat|bakiye/i);
    await grantClientFinanceView(db, w.tA, other.id, [w.u.resp]);
    await requestVoid(id);
    expect(await approve()).toEqual(once);
    expect(await row()).toEqual(OPEN);
  });
});
