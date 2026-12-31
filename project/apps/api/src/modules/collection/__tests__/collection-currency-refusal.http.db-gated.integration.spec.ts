// CaseModule grafiği `pdf-poppler`'ı yükler; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { INestApplication } from '@nestjs/common';
import { Currency, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { INTEREST_FREE, seedClaimItem } from '../../../../test/interest-claim-seeds';
import { buildScopeApp, createScopeWorld, scopeHttp, type ScopeWorld } from '../../../../test/p3-scope-world';
import { grantClientFinance } from '../../../../test/finance-access';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CaseModule } from '../../case/case.module';
import { CollectionModule } from '../collection.module';

/**
 * Tarayıcı bulgusu B-1 / B-2: para birimi uymayan ödeme kaydedilmez. Önizleme aynı nedeni kayıttan ÖNCE, aynı Türkçe
 * metinle söyler; ret hiçbir mali kayıt bırakmaz. Gerçek HTTP + tek kullanımlık PostgreSQL; bütün kayıtlar sentetiktir.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Para birimi reddi testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');
const describeDb = url ? describe : describe.skip;

describeDb('Para birimi uymayan ödeme: önizleme ve kayıt aynı nedeni söyler', () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const http = scopeHttp(() => app);

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [CaseModule, CollectionModule]);
  });
  afterAll(async () => {
    await app?.close();
    await db.$disconnect();
  });
  beforeEach(async () => {
    w = await createScopeWorld(db, 'curref');
    const client = await db.client.create({ data: { tenantId: w.tA, displayName: 'Sentetik Alacaklı', type: 'COMPANY' } as never });
    await db.case.update({ where: { id: w.c.c1 }, data: { clientId: client.id, caseStatus: 'DERDEST', caseDate: new Date('2026-09-01T00:00:00Z') } });
    await grantClientFinance(db, w.tA, w.u.resp, client.id);
    await db.caseLawyer.create({ data: { caseId: w.c.c1, lawyerId: w.lawyer.resp } });
  });

  const setCase = (currency: Currency, fxClaimForm: string | null = null) =>
    db.case.update({ where: { id: w.c.c1 }, data: { currency, fxClaimForm: fxClaimForm as never } });
  const item = (currency: string, amount = 1000) =>
    seedClaimItem(db, { tenantId: w.tA, caseId: w.c.c1 }, 'PRINCIPAL', amount, { currency, ...INTEREST_FREE });
  const preview = (currency?: string) =>
    http.post(w.u.resp, `/cases/${w.c.c1}/payment-preview`, { amount: 777.43, paymentDate: '2026-10-01', channel: 'BANKA', ...(currency ? { currency } : {}) });
  const collect = (currency?: string, idempotencyKey = `curref-${randomUUID()}`) =>
    http.post(w.u.resp, `/cases/${w.c.c1}/collections`, {
      idempotencyKey, amount: 777.43, type: 'TAHSILAT', channel: 'BANKA', date: '2026-10-01', ...(currency ? { currency } : {}),
    });
  const records = async () => [
    await db.collection.count({ where: { tenantId: w.tA } }),
    await db.collectionAllocationHold.count({ where: { tenantId: w.tA } }),
    await db.ledgerEntry.count({ where: { tenantId: w.tA } }),
    await db.accountingJournalEntry.count({ where: { tenantId: w.tA } }),
    await db.icrabotTimelineEntry.count({ where: { tenantId: w.tA, type: 'PAYMENT_RECEIVED' } }),
  ];

  it.each<[string, Currency, string | null, string | undefined, string, RegExp]>([
    ['talep biçimi seçilmemiş USD dosyada TL ödeme', 'USD', null, 'TRY', 'USD', /USD.*TRY.*kaydedilmedi.*dövize çevirip/s],
    ['aynen ödeme istenen USD dosyada TL ödeme', 'USD', 'AYNEN_ODEME', 'TRY', 'USD', /USD.*TRY.*kaydedilmedi.*Fiilî ödeme günündeki kur/s],
    ['takip kuru seçili USD dosyada EUR ödeme', 'USD', 'TAKIP_TARIHI_KURU', 'EUR', 'USD', /USD.*EUR.*kaydedilmedi/s],
    ['USD dosyada EUR ödeme', 'USD', 'FIILI_ODEME_KURU', 'EUR', 'USD', /USD.*EUR.*kaydedilmedi/s],
    ['TL dosyada USD ödeme', 'TRY', null, 'USD', 'TRY', /TRY.*USD.*kaydedilmedi/s],
    ['para birimi yazılmayan ödeme TL sayılır', 'USD', 'FIILI_ODEME_KURU', undefined, 'USD', /USD.*TRY.*kaydedilmedi/s],
    ['kalemi başka para biriminde olan dosyada ödeme', 'USD', 'FIILI_ODEME_KURU', 'USD', 'EUR', /USD.*alacak kalem.*EUR.*kaydedilmedi/s],
  ])('%s: iki uç aynı kod ve metinle reddeder, kayıt oluşmaz', async (_label, caseCurrency, form, payment, itemCurrency, text) => {
    await setCase(caseCurrency, form);
    await item(itemCurrency);
    const before = await records();

    const seen = await preview(payment);
    expect(seen.status).toBe(201);
    expect(seen.body.acceptance).toMatchObject({ wouldAccept: false, blockingReasons: ['COLLECTION_CURRENCY_MISMATCH'] });
    // Uymayan ödeme borçla karşılaştırılmaz, dağıtılmış gibi de gösterilmez
    expect(seen.body.balanceImpact).toMatchObject({ currentOutstandingAmount: null, appliedAmount: 0, overpaymentAmount: 0, projectedOutstandingAmount: null });
    expect(seen.body.distributionPreview).toMatchObject({ status: 'BLOCKED', lines: [] });

    const refused = await collect(payment);
    expect([refused.status, refused.body.code]).toEqual([400, 'COLLECTION_CURRENCY_MISMATCH']);
    expect(refused.body.message).toMatch(text);
    expect(seen.body.acceptance.blockingDetails).toEqual([{ code: refused.body.code, message: refused.body.message }]);
    expect(await records()).toEqual(before);
  });

  // S52-A: çevrilmiş alacağa TL ödeme kabul edilir; alacağın kendi kuru yazılmamışsa TL borç bilinmediği için iki uç da durur
  it.each(['TAKIP_TARIHI_KURU', 'VADE_KURU'])('%s seçili, alacağın kuru yazılmamış USD dosyada TL ödeme: iki uç aynı kod ve metinle reddeder, kayıt oluşmaz; kur yazılınca kabul edilir', async (form) => {
    await setCase('USD', form);
    await item('USD');
    const before = await records();
    const seen = await preview('TRY');
    expect(seen.body.acceptance).toMatchObject({ wouldAccept: false, blockingReasons: ['FX_CLAIM_RATE_MISSING'] });
    expect(seen.body.balanceImpact).toMatchObject({ currentOutstandingAmount: null, appliedAmount: 0, projectedOutstandingAmount: null });
    const refused = await collect('TRY');
    expect([refused.status, refused.body.code]).toEqual([400, 'FX_CLAIM_RATE_MISSING']);
    expect(refused.body.message).toMatch(/alacağın kuru ya da kur günü yazılmamış.*kaydedilmedi/s);
    expect(seen.body.acceptance.blockingDetails).toEqual([{ code: refused.body.code, message: refused.body.message }]);
    expect(await records()).toEqual(before);

    await db.case.update({ where: { id: w.c.c1 }, data: { fxRate: 40, exchangeDate: new Date('2026-09-01T00:00:00Z'), fxRateType: 'DOVIZ_SATIS' as never, fxRateSource: 'Sentetik kur tablosu' } });
    expect((await preview('TRY')).body.acceptance).toMatchObject({ wouldAccept: true, blockingReasons: [] });
    expect((await collect('TRY')).status).toBe(201);
  });

  it('para birimi uyan ödeme önizlemede de kayıtta da kabul edilir', async () => {
    await setCase('USD', 'FIILI_ODEME_KURU');
    await item('USD');
    const seen = await preview('USD');
    expect(seen.body.acceptance).toMatchObject({ wouldAccept: true, blockingReasons: [] });
    expect((await collect('USD')).status).toBe(201);
  });

  it('aynı istek iki kez aynı anda gelirse ikisi de reddedilir, yarım kayıt kalmaz', async () => {
    await setCase('USD', 'AYNEN_ODEME');
    await item('USD');
    const before = await records();
    const key = `curref-${randomUUID()}`;
    const both = await Promise.all([collect('TRY', key), collect('TRY', key)]);
    expect(both.map((r) => [r.status, r.body.code])).toEqual([[400, 'COLLECTION_CURRENCY_MISMATCH'], [400, 'COLLECTION_CURRENCY_MISMATCH']]);
    expect(await records()).toEqual(before);
  });
});
