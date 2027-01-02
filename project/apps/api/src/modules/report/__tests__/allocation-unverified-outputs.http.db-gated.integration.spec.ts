// CaseModule grafiği `pdf-poppler`'ı yükler; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { accruing, INTEREST_FREE, seedClaimItem } from '../../../../test/interest-claim-seeds';
import { buildScopeApp, createScopeWorld, scopeHttp, type ScopeWorld } from '../../../../test/p3-scope-world';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CaseModule } from '../../case/case.module';
import { CollectionModule } from '../../collection/collection.module';
import { ReportModule } from '../report.module';
import { grantClientFinance } from '../../../../test/finance-access';

/**
 * YR-4 (talimat tercihi 26.12.2026, kesin onay ayrıca alınacak) — kayıtlı mahsubun anapara / faiz ayrımı ölçülen faizle uyuşmuyorsa
 * bu ayrımdan türeyen tutarlar (rapor kırılımı, kalanlar, borçlu bakiyesi, eski fazla ödeme) kesin değer olarak dönmez.
 * Gerçek HTTP + gerçek faiz motoru + tek kullanımlık PostgreSQL; bütün kayıtlar sentetiktir.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('YR-4 requires disposable TEST_DATABASE_URL in CI.');
const describeDb = url ? describe : describe.skip;

describeDb('YR-4 — doğrulanamayan mahsuptan kesin çıktı üretilmez', () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  let caseDebtorId: string;
  const http = scopeHttp(() => app);

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [CaseModule, CollectionModule, ReportModule]);
  });
  afterAll(async () => {
    await app?.close();
    await db.$disconnect();
  });
  beforeEach(async () => {
    w = await createScopeWorld(db, 'yr4r');
    const client = await db.client.create({ data: { tenantId: w.tA, displayName: 'Sentetik Alacaklı', type: 'COMPANY' } as never });
    await db.case.update({ where: { id: w.c.c1 }, data: { clientId: client.id, currency: 'TRY', caseStatus: 'DERDEST', principalAmount: 10_000, caseDate: new Date('2026-09-01T00:00:00Z') } });
    // Soru 17-B, 61-A: tahsilatı giren ve raporu okuyan sorumlu avukat dosyanın müvekkilinde mali izinlidir.
    await db.caseClient.create({ data: { caseId: w.c.c1, clientId: client.id, role: 'ALACAKLI' } });
    await grantClientFinance(db, w.tA, w.u.resp, client.id);
    await db.caseLawyer.create({ data: { caseId: w.c.c1, lawyerId: w.lawyer.resp } });
    const debtor = await db.debtor.create({ data: { tenantId: w.tA, type: 'INDIVIDUAL', name: 'Sentetik Borçlu' } as never });
    caseDebtorId = (await db.caseDebtor.create({ data: { caseId: w.c.c1, debtorId: debtor.id, role: 'ASIL_BORCLU' } })).id;
  });

  const item = (itemType: string, amount: number, extra: Record<string, unknown> = {}) => seedClaimItem(db, { tenantId: w.tA, caseId: w.c.c1 }, itemType, amount, extra);
  const collect = async (date = '2026-10-01'): Promise<string> => {
    const res = await http.post(w.u.resp, `/cases/${w.c.c1}/collections`, {
      idempotencyKey: `yr4r-${randomUUID()}`, amount: 1000, currency: 'TRY', type: 'TAHSILAT', channel: 'BANKA', date,
    });
    expect([res.status, res.body.message]).toEqual([201, undefined]);
    return res.body.id;
  };
  /** Eski kusurun bıraktığı kayıt: ödemenin tamamı anaparaya yazılmış. */
  const allPrincipal = async (collectionId: string) => {
    const items = await db.claimItem.findMany({ where: { caseId: w.c.c1 } });
    const entry = await db.ledgerEntry.findFirstOrThrow({ where: { collectionId } });
    await db.ledgerAllocation.deleteMany({ where: { ledgerEntryId: entry.id } });
    for (const row of items) await db.claimItem.update({ where: { id: row.id }, data: { collectedAmount: row.itemType === 'PRINCIPAL' ? 1000 : 0 } });
    await db.ledgerAllocation.create({ data: { ledgerEntryId: entry.id, claimItemId: items.find((row) => row.itemType === 'PRINCIPAL')!.id, amount: 1000, allocationOrder: 1 } });
  };
  const read = async () => {
    const [report, cover, completion, balances] = await Promise.all([
      http.get(w.u.resp, `/reports/case-debt/${w.c.c1}?calculationDate=2026-10-01`), http.get(w.u.resp, `/collections/cover/${w.c.c1}?date=2026-10-01`),
      http.get(w.u.resp, `/collections/check-completion/${w.c.c1}`), http.get(w.u.resp, `/cases/${w.c.c1}/debtor-balances`),
    ]);
    for (const res of [report, cover, completion, balances]) expect(res.status).toBe(200);
    return { report: report.body.data, cover: cover.body, completion: completion.body, balances: balances.body };
  };

  it('ayrım doğruysa bütün tutarlar eskisi gibi döner', async () => {
    await item('PRINCIPAL', 10_000, accruing('2026-09-01'));
    await item('POST_INTEREST', 300, { sortOrder: 1 });
    await collect();
    const { report, cover, completion, balances } = await read();
    expect(report.collectionDetails).toMatchObject({ allocationVerified: true, totalCollected: 1000, byType: { INTEREST: 300, PRINCIPAL: 700 } });
    expect(report.balance).toMatchObject({ remainingDebt: 9300, remainingPrincipal: 9300 });
    expect(cover).toMatchObject({ allocationVerified: true, remainingDebt: 9300, collectionDetails: { principal: 700, interest: 300 } });
    // Kapanış denetimi bugünkü borcu okur: ödemeden sonra işleyen faiz de içindedir
    expect(completion.canClose).toBe(false);
    expect(completion.remainingDebt).toBeGreaterThan(9300);
    expect(balances.mahsupDogrulanamadi).toBeUndefined();
    expect(balances.borclular[0].kalemler.map((k: any) => k.kalan)).toEqual([9300, 0]);
  });

  it('faizi anaparaya yazılmış tahsilatta kırılım, kalanlar, borçlu bakiyesi ve eski fazla ödeme kesin değer taşımaz; tahsilat toplamı görünür', async () => {
    await item('PRINCIPAL', 10_000, accruing('2026-09-01'));
    await item('POST_INTEREST', 300, { sortOrder: 1 });
    const id = await collect();
    await allPrincipal(id);
    await db.collectionOverpayment.create({ data: { tenantId: w.tA, caseId: w.c.c1, collectionId: id, amount: 777.43, remainingAmount: 777.43, currency: 'TRY', caseDebtorId } });
    const { report, cover, completion, balances } = await read();
    expect(report.collectionDetails).toMatchObject({ allocationVerified: false, totalCollected: 1000, collectionCount: 1, byType: null });
    expect(report.balance).toEqual({
      remainingDebt: null, remainingPrincipal: null, remainingInterest: null, remainingExpense: null, remainingFee: null, remainingAttorneyFee: null, remainingOther: null,
    });
    expect(cover).toMatchObject({ allocationVerified: false, totalCollected: 1000, collectionDetails: null, remainingDebt: null });
    expect([completion.canClose, completion.remainingDebt]).toEqual([false, null]);
    expect(completion.message).toMatch(/anapara ve faiz ayrımı doğrulanamadı/);
    expect(balances).toMatchObject({ mahsupDogrulanamadi: true, mahsupNotu: expect.stringMatching(/doğrulanamadı/) });
    expect(balances.borclular).toEqual([expect.objectContaining({ caseDebtorId, toplamlar: [], toplamDurumu: 'BELIRLENEMEDI' })]);
    expect(balances.borclular[0].kalemler.map((k: any) => [k.tutar, k.tahsilEdilen, k.kalan])).toEqual([[10_000, null, null], [300, null, null]]);
    for (const hidden of ['borcluAdinaFazlaOdeme', 'fazlaOdemeNotu', 'dosyaKalani', 'kalanSorumluluk', 'ortakKalan', '777.43', '777,43']) expect(JSON.stringify(balances)).not.toContain(hidden);
  });

  it('borcu tamamen kapanmış görünen dosyada yanlış ayrım varken kapanış önerilmez', async () => {
    await db.case.update({ where: { id: w.c.c1 }, data: { principalAmount: 1000 } });
    await item('PRINCIPAL', 1000, accruing('2026-09-01'));
    await item('POST_INTEREST', 30, { sortOrder: 1 });
    await allPrincipal(await collect());
    expect((await read()).completion).toMatchObject({ canClose: false, remainingDebt: null });
  });

  it('mahsubu bekletilen tahsilat ve kayıtlı faizsiz dosya kesin değerleri kapatmaz', async () => {
    await item('PRINCIPAL', 10_000, accruing('2026-09-01'));
    await collect(); // faiz kalemi yok: bekletilir
    expect((await read()).report).toMatchObject({ collectionDetails: { allocationVerified: true, allocationHeldAmount: 1000, byType: {} }, balance: { remainingDebt: 10_300 } });
    await db.claimItem.updateMany({ where: { caseId: w.c.c1 }, data: { ...INTEREST_FREE, interestTypeCode: null, interestRate: null, interestStartDate: null, interestStartDateProvenance: null } });
    await collect();
    const { report, balances } = await read();
    expect(report.collectionDetails).toMatchObject({ allocationVerified: true, byType: { PRINCIPAL: 1000 } });
    expect(balances.borclular[0].kalemler[0].kalan).toBe(9000);
  });
});
