import { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { INTEREST_FREE, seedClaimItem } from '../../../../test/interest-claim-seeds';
import { SENTETIK_DOGRULAMA, sentetikOranYaz } from '../../../../test/sentetik-oran-satirlari';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { assertCollectedStatusIsBacked } from '../../claim-item/claim-item-lifecycle-contract';
import { ClaimItemService } from '../../claim-item/claim-item.service';
import { ClientStatementService } from '../../client-statement/client-statement.service';
import { CancelFile, CollectionCancelWorld } from './collection-cancel-world.fixture';

jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('stub'); } }));

/**
 * S52-A: Türk Lirasına çevrilmiş (takip ya da vade kuru) döviz alacağına dövizle ödeme. Borç TL'dir: ödeme, ödeme gününün kuruyla TL
 * olarak borçtan düşer; kalemde alacağın kuruyla karşılığı kadar kapanır. Kur ve dayanağı yazılana kadar hesap, belge ve dağıtım durur.
 * Gerçek HTTP + tek kullanımlık PostgreSQL; bütün kayıtlar ve kurlar sentetiktir.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Çevrilmiş alacağa dövizle ödeme testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');

(url ? describe : describe.skip)("S52-A — TL'ye çevrilmiş alacağa dövizle ödeme (HTTP + PostgreSQL)", () => {
  jest.setTimeout(300_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new CollectionCancelWorld(db, url!);
  const FILED = '2026-09-01';
  const PAID = '2026-11-10';
  const day = (value: string) => new Date(`${value}T00:00:00Z`);
  const RATE = { rate: 42, rateDate: PAID, rateType: 'DOVIZ_SATIS', source: 'Sentetik kur listesi 2026/1', noRateOnPaymentDay: false, basis: 'Sentetik sözleşme maddesi 7: ödeme günü kuru' };
  /** Takipten sonra TL alacağa yasal faiz (yüzde 36,5: 400.000 TL'de günde 400,00). */
  const LEGAL = { interestAccrualStatus: 'ACCRUES', interestTypeCode: 'LEGAL_3095', interestStartDate: day(FILED), interestStartDateProvenance: 'MANUAL_LAWYER_CONFIRMED' };
  const today = new Date().toISOString().slice(0, 10);
  beforeAll(async () => {
    await w.start();
    const office = await db.office.findFirst({ where: { tenantId: w.tenantId } }) ?? await db.office.create({ data: { tenantId: w.tenantId, name: 'Sentetik Büro' } as never });
    await sentetikOranYaz(db, { data: { ...SENTETIK_DOGRULAMA, tenantId: office.id, interestType: 'LEGAL_3095', annualRate: 0.365, validFrom: day('2026-01-01'), validTo: day('2099-12-31'), source: 'TCMB', sourceRef: 'sentetik', versionHash: randomUUID() } as never });
  });
  afterAll(async () => { await w.stop(); await db.$disconnect(); });

  /** Takip günü 40'tan TL'ye çevrilen USD alacaklı dosya. */
  const converted = async (principal = 1000, { clients = 1, item = INTEREST_FREE as Record<string, unknown>, fx = {} as Record<string, unknown> } = {}): Promise<CancelFile> => {
    const file = await w.file(clients);
    await db.claimItem.deleteMany({ where: { caseId: file.caseId } });
    await db.case.update({ where: { id: file.caseId }, data: {
      currency: 'USD', caseStatus: 'DERDEST', principalAmount: principal, caseDate: day(FILED),
      fxClaimForm: 'TAKIP_TARIHI_KURU', exchangeDate: day(FILED), fxRate: 40, fxRateType: 'EFEKTIF_SATIS', fxRateSource: 'Sentetik takip kuru', ...fx,
    } as never });
    await seedClaimItem(db, { tenantId: w.tenantId, caseId: file.caseId, currency: 'USD' }, 'PRINCIPAL', principal, item);
    return file;
  };
  const pay = (file: CancelFile, amount: number, extra: Record<string, unknown> = {}) => w.post(w.admin, `/cases/${file.caseId}/collections`, {
    idempotencyKey: randomUUID(), amount, currency: 'USD', type: 'TAHSILAT', channel: 'BANKA', date: PAID, ...extra,
  });
  const paid = async (file: CancelFile, amount: number, extra: Record<string, unknown> = {}): Promise<string> => {
    const res = await pay(file, amount, extra);
    expect([res.status, res.body.message]).toEqual([201, undefined]);
    return res.body.id;
  };
  const complete = (file: CancelFile, id: string, body: Record<string, unknown> = { paymentRate: RATE }) => w.post(w.admin, `/cases/${file.caseId}/collections/${id}/allocation/complete`, body);
  const rated = async (file: CancelFile, id: string, rate: Record<string, unknown> = {}) => {
    const res = await complete(file, id, { paymentRate: { ...RATE, ...rate } });
    expect([res.status, res.body.message]).toEqual([201, undefined]);
    return res.body;
  };
  const read = async (path: string) => {
    const res = await w.get(w.admin, path);
    expect([path, res.status]).toEqual([path, 200]);
    return res.body?.data ?? res.body;
  };
  const tl = async (file: CancelFile, at = today) =>
    (await read(`/cases/${file.caseId}/calculation-summary?date=${at}`)).motorHesabi.paraBirimleri.find((row: any) => row.paraBirimi === 'TRY');
  const state = async (id: string) => {
    const collection = await db.collection.findUniqueOrThrow({ where: { id } });
    const [hold, ledger, fx, over, journals, items] = await Promise.all([
      db.collectionAllocationHold.findUnique({ where: { collectionId: id } }),
      db.ledgerEntry.findMany({ where: { collectionId: id }, include: { allocations: true }, orderBy: { createdAt: 'asc' } }),
      db.collectionFxConversion.findMany({ where: { collectionId: id } }),
      db.collectionOverpayment.findMany({ where: { collectionId: id } }),
      db.accountingJournalLine.findMany({ where: { journalEntry: { tenantId: w.tenantId, sourceId: id } }, select: { currency: true, amount: true } }),
      db.claimItem.findMany({ where: { caseId: collection.caseId } }),
    ]);
    return {
      collection: [collection.status, Number(collection.amount), collection.currency],
      hold: hold && [hold.status, Number(hold.amount), hold.currency, (hold.metadata as any)?.details?.reasonCode],
      // Kalem kendi para biriminde (USD), borç TL'de düşer; ikisi ayrı saklanır
      ledger: ledger.map((row) => [row.entryType, Number(row.amount), row.currency, row.allocations.map((a: any) => [Number(a.amount), Number(a.debtAmount)])]),
      fx: fx.map((row) => [Number(row.paymentAmount), row.paymentCurrency, Number(row.debtAmount), row.debtCurrency, Number(row.allocatedAmount), Number(row.remainderAmount), row.reversedAt !== null]),
      over: over.map((row) => [row.status, Number(row.amount), row.currency]),
      journal: [...new Set(journals.map((line) => `${Number(line.amount)} ${line.currency}`))],
      collected: items.reduce((sum, item) => sum + Number(item.collectedAmount ?? 0), 0),
    };
  };
  const PENDING = (amount: number) => ({
    collection: ['CONFIRMED', amount, 'USD'], hold: ['HELD', amount, 'USD', 'PAYMENT_RATE_PENDING'], ledger: [], fx: [], over: [], journal: [`${amount} USD`], collected: 0,
  });

  it('kur yazılmadan: önizleme söyler, ödeme dövizle kaydedilir; hesap, kapak, kapanış ve belge durur', async () => {
    const file = await converted();
    const seen = await w.post(w.admin, `/cases/${file.caseId}/payment-preview`, { amount: 100, currency: 'USD', paymentDate: PAID, channel: 'BANKA' });
    expect(seen.body.acceptance).toMatchObject({ wouldAccept: true, blockingReasons: [], warnings: ['ALLOCATION_HELD_PAYMENT_RATE_PENDING', 'DISTRIBUTION_DEFERRED_UNTIL_ALLOCATION_COMPLETED'] });
    expect(seen.body.balanceImpact).toMatchObject({ currentOutstandingAmount: null, appliedAmount: 0, projectedOutstandingAmount: null });
    expect(await tl(file)).toMatchObject({ durum: 'HESAPLANDI', kalanBorc: 40_000 });

    const id = await paid(file, 100);
    expect(await state(id)).toEqual(PENDING(100));
    const stopped = await tl(file);
    expect(stopped).toMatchObject({ durum: 'HESAPLANMADI', kalanBorc: null });
    expect(stopped.nedenler).toContainEqual({ kod: 'COLLECTION_RATE_PENDING', metin: expect.stringMatching(/ödeme günü kuru yazılmamış tahsilat var/) });
    const report = await read(`/reports/case-debt/${file.caseId}`);
    expect(report.otherCurrencies.map((row: any) => [row.currency, row.remainingDebt])).toEqual([['TRY', null]]);
    expect((await read(`/collections/check-completion/${file.caseId}`)).canClose).toBe(false);
    const notice = await w.post(w.admin, `/documents/case/${file.caseId}/ihbarname-89-1`, { name: 'Sentetik Banka', type: 'BANKA', address: 'Sentetik adres' });
    expect(notice.status).toBe(400);
    const [row] = await read(`/cases/${file.caseId}/collections`);
    expect(row).toMatchObject({ currency: 'USD', allocationHold: { status: 'HELD', ratePending: true }, fxConversion: null });
  });

  it.each([[42, 4200, 105], [35, 3500, 87.5]])('kur %d yazılınca TL borç %d düşer; tutar, kur, dayanak ve mahsup ayrı saklanır', async (rate, debt, units) => {
    const file = await converted();
    const id = await paid(file, 100);
    expect(await rated(file, id, { rate })).toMatchObject({ allocatedAmount: debt, allocatedCurrency: 'TRY' });
    expect(await state(id)).toEqual({
      collection: ['CONFIRMED', 100, 'USD'], hold: ['RELEASED', 100, 'USD', 'PAYMENT_RATE_PENDING'], ledger: [['PAYMENT', debt, 'TRY', [[units, debt]]]],
      fx: [[100, 'USD', debt, 'TRY', debt, 0, false]], over: [], journal: ['100 USD'], collected: units,
    });
    const account = await tl(file);
    expect(account).toMatchObject({ durum: 'HESAPLANDI', toplamBorc: 40_000, kalanBorc: 40_000 - debt, borcaSayilanTahsilat: debt });
    expect(account.cevrilenOdemeler).toMatchObject([{ gun: PAID, tutar: 100, paraBirimi: 'USD', kur: rate, kurGunu: PAID, kaynak: RATE.source, karsilik: debt }]);
    const report = await read(`/reports/case-debt/${file.caseId}`);
    expect(report.otherCurrencies).toMatchObject([{ currency: 'TRY', totalCollected: debt, remainingDebt: 40_000 - debt }]);
    expect(report.collectionDetails).toMatchObject({ allocationVerified: true, byType: { PRINCIPAL: debt }, byTypeCurrency: 'TRY' });
    expect(await read(`/collections/cover/${file.caseId}`)).toMatchObject({ collectionDetails: { principal: debt }, collectionDetailsCurrency: 'TRY' });
    expect((await read(`/cases/${file.caseId}/finance-summary`)).otherCurrencies).toMatchObject([{ currency: 'TRY', remainingDebt: 40_000 - debt }]);
    const balances = await read(`/cases/${file.caseId}/debtor-balances`);
    expect(balances.borclular[0].kalemler).toMatchObject([{ paraBirimi: 'TRY', tutar: 40_000, tahsilEdilen: debt, kalan: 40_000 - debt }]);
    expect(balances.dosyaKalani).toEqual([{ paraBirimi: 'TRY', kalan: 40_000 - debt }]);
    const [row] = await read(`/cases/${file.caseId}/collections`);
    expect(row.fxConversion).toMatchObject({ debtCurrency: 'TRY', rateSource: RATE.source, rateBasis: RATE.basis });
  });

  it('vade kurunda da aynı kural işler', async () => {
    const file = await converted(1000, { item: { ...INTEREST_FREE, dueDate: day('2026-08-03') }, fx: { fxClaimForm: 'VADE_KURU', exchangeDate: day('2026-08-03'), fxRate: 38.5 } });
    const id = await paid(file, 100);
    await rated(file, id);
    expect((await state(id)).ledger).toEqual([['PAYMENT', 4200, 'TRY', [[109.09, 4200]]]]);
    expect(await tl(file)).toMatchObject({ durum: 'HESAPLANDI', kalanBorc: 34_300 });
  });

  it('faizli alacakta dövizle ödeme, aynı gün kur karşılığı TL ile yapılan ödemeyle aynı hesabı verir', async () => {
    const [dollar, lira] = [await converted(10_000, { item: LEGAL }), await converted(10_000, { item: LEGAL })];
    for (const file of [dollar, lira]) await seedClaimItem(db, { tenantId: w.tenantId, caseId: file.caseId }, 'POST_INTEREST', 28_000, { sortOrder: 1 });
    await rated(dollar, await paid(dollar, 1000));
    const direct = await paid(lira, 42_000, { currency: 'TRY' });
    expect((await state(direct)).fx).toEqual([]);
    const [a, b] = [await tl(dollar), await tl(lira)];
    expect(a.durum).toBe('HESAPLANDI');
    const totals = ({ toplamBorc, kalanBorc, kalanAnapara, kalanFaiz, takipSonrasiFaiz, borcaSayilanTahsilat }: any) => ({ toplamBorc, kalanBorc, kalanAnapara, kalanFaiz, takipSonrasiFaiz, borcaSayilanTahsilat });
    expect(totals(a)).toEqual(totals(b));
    // 1 Eylül – 10 Kasım: 70 gün × 400 = 28.000 faiz; artan 14.000 anapara
    const split = async (file: CancelFile) => (await db.ledgerAllocation.findMany({ where: { ledgerEntry: { caseId: file.caseId } }, include: { claimItem: true } }))
      .map((row: any) => [row.claimItem.itemType, Number(row.amount), Number(row.debtAmount)]).sort();
    expect(await split(dollar)).toEqual([['POST_INTEREST', 28_000, 28_000], ['PRINCIPAL', 350, 14_000]]);
    expect(await split(lira)).toEqual(await split(dollar));
    expect(await read(`/collections/cover/${dollar.caseId}`)).toMatchObject({ allocationVerified: true });
    // İkinci ödeme birincinin faizini yeniden saymaz: 386.000 TL'ye 10 günde 3.860 işler
    for (const file of [dollar, lira]) await seedClaimItem(db, { tenantId: w.tenantId, caseId: file.caseId }, 'POST_INTEREST', 3_860, { sortOrder: 2 });
    await rated(dollar, await paid(dollar, 500, { date: '2026-11-20' }), { rate: 43, rateDate: '2026-11-20' });
    await paid(lira, 21_500, { currency: 'TRY', date: '2026-11-20' });
    expect(totals(await tl(dollar))).toEqual(totals(await tl(lira)));
    expect((await tl(dollar)).durum).toBe('HESAPLANDI');
  });

  it('TL alacak kalemi (masraf) önce kapanır; iki asıl alacakta sıra motorla aynıdır', async () => {
    const file = await converted(500, { item: { ...LEGAL, dueDate: day('2026-07-01') } });
    await seedClaimItem(db, { tenantId: w.tenantId, caseId: file.caseId, currency: 'USD' }, 'PRINCIPAL', 500, { ...LEGAL, dueDate: day('2026-08-01'), sortOrder: 1 });
    await seedClaimItem(db, { tenantId: w.tenantId, caseId: file.caseId }, 'EXPENSE', 777.43, { ...INTEREST_FREE, issueDate: day(FILED), sortOrder: 2 });
    await seedClaimItem(db, { tenantId: w.tenantId, caseId: file.caseId }, 'POST_INTEREST', 9_000, { sortOrder: 3 });
    const id = await paid(file, 600);
    await rated(file, id);
    const rows = (await state(id)).ledger[0];
    expect(rows.slice(0, 3)).toEqual(['PAYMENT', 25_200, 'TRY']);
    expect((rows[3] as number[][]).reduce((sum, [, debt]) => sum + Math.round(debt * 100), 0)).toBe(2_520_000);
    const account = await tl(file);
    expect(account).toMatchObject({ durum: 'HESAPLANDI', borcaSayilanTahsilat: 25_200 });
    expect((await read(`/collections/cover/${file.caseId}`)).allocationVerified).toBe(true);
  });

  it('tahsil edilen faizin müvekkile payı alınan dövizle, kalemin "tahsil edildi" dayanağı kalemin para birimiyle ölçülür; kur kalemden yazılamaz', async () => {
    const file = await converted(1000);
    await seedClaimItem(db, { tenantId: w.tenantId, caseId: file.caseId }, 'POST_INTEREST', 10_000, { sortOrder: 1 });
    const id = await paid(file, 1000);
    const service = new ClaimItemService(db as never) as any;
    expect(await service.findCasePayment(db, w.tenantId, file.caseId, id)).toMatchObject({ currency: 'USD', rateOwnedByCollection: true });
    await rated(file, id);
    expect(await service.findCasePayment(db, w.tenantId, file.caseId, id)).toMatchObject({ currency: 'TRY', rateOwnedByCollection: true });

    // 1.000 USD x 42 = 42.000 TL: 10.000 faiz, 32.000 asıl alacak (800 USD). Müvekkile düşen faiz 10.000 / 42 = 238,10 USD
    const statement = new ClientStatementService(db as never, {} as never, {} as never) as any;
    const lines = [{ id: 'payable', type: 'CLIENT_PAYABLE', amount: new Prisma.Decimal(1000) }];
    const shares = await statement.loadCollectedInterestShares(w.tenantId, [{ collectionId: id, totalAmount: new Prisma.Decimal(1000), currency: 'USD', caseId: file.caseId, lines }], undefined, 'USD');
    expect(shares.get('payable').map((share: any) => Number(share.amount))).toEqual([238.1]);

    const items = await db.claimItem.findMany({ where: { caseId: file.caseId } });
    const collected = (type: string) => assertCollectedStatusIsBacked(db, items.find((row) => row.itemType === type) as never, { status: 'COLLECTED' });
    await expect(collected('POST_INTEREST')).resolves.toBeUndefined();
    await expect(collected('PRINCIPAL')).rejects.toThrow(/tahsil edildi/);
    await rated(file, await paid(file, 1000, { date: '2026-11-20' }), { rate: 8, rateDate: '2026-11-20' }); // kalan 200 USD = 8.000 TL
    await expect(collected('PRINCIPAL')).resolves.toBeUndefined();
  });

  it('ödemenin tamamı birkaç faiz kalemine düşerse dövize çevrilen payların toplamı ödemeyi aşmaz; ekstre durmaz', async () => {
    const file = await converted(1000);
    for (const sortOrder of [1, 2]) await seedClaimItem(db, { tenantId: w.tenantId, caseId: file.caseId }, 'POST_INTEREST', 0.63, { sortOrder });
    const id = await paid(file, 0.03); // x 42 = 1,26 TL; iki pay 0,63 / 42 = 0,015
    await rated(file, id);
    const statement = new ClientStatementService(db as never, {} as never, {} as never) as any;
    const lines = [{ id: 'payable', type: 'CLIENT_PAYABLE', amount: new Prisma.Decimal(0.03) }];
    const shares = await statement.loadCollectedInterestShares(w.tenantId, [{ collectionId: id, totalAmount: new Prisma.Decimal(0.03), currency: 'USD', caseId: file.caseId, lines }], undefined, 'USD');
    expect(shares.get('payable').reduce((sum: number, share: any) => sum + Math.round(Number(share.amount) * 100), 0)).toBe(3);
  });

  it('eksik, dayanaksız ya da geç kur ve kurla uyuşmayan istek reddedilir; hiçbir kayıt değişmez', async () => {
    const file = await converted();
    const id = await paid(file, 100);
    const refused = async (body: Record<string, unknown>) => { const res = await complete(file, id, body); return [res.status, res.body.code]; };
    expect(await refused({ caseDebtorId: file.caseDebtorId })).toEqual([400, 'PAYMENT_RATE_REQUIRED']);
    for (const [change, code] of [
      [{ rate: 0 }, 'PAYMENT_RATE_INVALID'], [{ source: ' ' }, 'PAYMENT_RATE_INVALID'], [{ rateDate: '2026-11-11' }, 'PAYMENT_RATE_INVALID'],
      [{ rateDate: '2026-11-09' }, 'PAYMENT_RATE_DAY_NOT_CONFIRMED'], [{ basis: undefined }, 'PAYMENT_RATE_BASIS_REQUIRED'], [{ basis: ' ' }, 'PAYMENT_RATE_BASIS_REQUIRED'],
    ] as const) expect([change, ...(await refused({ paymentRate: { ...RATE, ...change } }))]).toEqual([change, 400, code]);
    expect(await state(id)).toEqual(PENDING(100));
    // Alacağın kuru eksikse TL borç bilinmez: mahsup yapılmaz
    await db.case.update({ where: { id: file.caseId }, data: { fxRate: null } });
    expect(await refused({ paymentRate: RATE })).toEqual([409, 'FX_CLAIM_RATE_MISSING']);
    expect(await state(id)).toEqual(PENDING(100));
  });

  it('çevrim gününden önceki ödeme borca sayılmaz; TL ödeme baştan reddedilir', async () => {
    const file = await converted();
    const id = await paid(file, 100, { date: '2026-08-20' });
    const late = await complete(file, id, { paymentRate: { ...RATE, rateDate: '2026-08-20' } });
    expect([late.status, late.body.code]).toEqual([409, 'PAYMENT_BEFORE_CLAIM_CONVERSION']);
    expect(await state(id)).toEqual(PENDING(100));
    const lira = await pay(file, 4000, { currency: 'TRY', date: '2026-08-20' });
    expect([lira.status, lira.body.code]).toEqual([400, 'PAYMENT_BEFORE_CLAIM_CONVERSION']);
  });

  it('üçüncü para birimi ve Türk Lirası karşılığıyla istenen alacak eskisi gibi reddedilir', async () => {
    const file = await converted();
    expect((await pay(file, 100, { currency: 'EUR' })).status).toBe(400);
    const equivalent = await converted(1000, { fx: { fxClaimForm: 'TL_KARSILIGI', fxTlEquivalent: 40_000 } });
    expect((await pay(equivalent, 4000, { currency: 'TRY' })).status).toBe(400);
    const exact = await converted(1000, { fx: { fxClaimForm: 'AYNEN_ODEME' } });
    expect((await pay(exact, 4000, { currency: 'TRY' })).status).toBe(400);
  });

  it('kuru yazılmamış ödeme varken sonraki tarihli TL ödeme bekler; kur yazılınca tamamlanır', async () => {
    const file = await converted();
    const first = await paid(file, 100);
    const later = await paid(file, 777.43, { currency: 'TRY', date: '2026-11-20' });
    expect(await state(later)).toMatchObject({ hold: ['HELD', 777.43, 'TRY', 'ACCRUED_INTEREST_NOT_COVERED'], ledger: [] });
    const blocked = await complete(file, later, { caseDebtorId: file.caseDebtorId });
    expect([blocked.status, blocked.body.message]).toEqual([409, expect.stringMatching(/önceki tarihli bir ödemenin kuru yazılmamış/)]);
    await rated(file, first);
    expect((await complete(file, later, { caseDebtorId: file.caseDebtorId })).status).toBe(201);
    expect(await tl(file)).toMatchObject({ durum: 'HESAPLANDI', kalanBorc: 35_022.57 });
  });

  it('aynı istek tek tahsilat, aynı kur tek mahsup; iki farklı kurdan yalnız biri yazılır', async () => {
    const file = await converted();
    const key = randomUUID();
    const twice = await Promise.all([pay(file, 77.43, { idempotencyKey: key }), pay(file, 77.43, { idempotencyKey: key })]);
    expect(twice.map((res) => res.status)).toEqual([201, 201]);
    expect(twice[0].body.id).toBe(twice[1].body.id);
    const id = twice[0].body.id;
    const same = await Promise.all([complete(file, id), complete(file, id)]);
    expect(same.map((res) => res.status)).toEqual([201, 201]);
    expect(await state(id)).toMatchObject({ ledger: [['PAYMENT', 3252.06, 'TRY', [[81.3, 3252.06]]]], collected: 81.3 });
    for (const change of [{ rate: 41 }, { basis: 'Sentetik başka dayanak' }]) {
      const changed = await complete(file, id, { paymentRate: { ...RATE, ...change } });
      expect([changed.status, changed.body.code]).toEqual([409, 'ALLOCATION_HOLD_ALREADY_RELEASED']);
    }
    const other = await paid(file, 50);
    const race = await Promise.all([complete(file, other), complete(file, other, { paymentRate: { ...RATE, rate: 43 } })]);
    expect(race.map((res) => res.status).sort()).toEqual([201, 409]);
    expect((await state(other)).fx).toHaveLength(1);
  });

  it('küçük ödemelerde yuvarlama birikmez: borç kapanınca kalem de tam kapanır, dosya kapatılabilir', async () => {
    const file = await converted(10, { fx: { fxRate: 41.37 } });
    for (const amount of [0.1, 0.1, 100, 313.4]) await paid(file, amount, { currency: 'TRY' });
    const item = async () => Number((await db.claimItem.findFirstOrThrow({ where: { caseId: file.caseId } })).collectedAmount);
    expect(await tl(file)).toMatchObject({ kalanBorc: 0.1 });
    expect(await item()).toBeLessThan(10);
    expect((await read(`/collections/check-completion/${file.caseId}`)).canClose).toBe(false);
    await paid(file, 0.1, { currency: 'TRY' });
    expect([await item(), (await tl(file)).kalanBorc]).toEqual([10, 0]);
    expect(await read(`/collections/check-completion/${file.caseId}`)).toMatchObject({ canClose: true, remainingDebt: 0 });
  });

  it('iptal: borç eski hâline döner, kur kaydı geçersiz sayılır; yeniden kayıt kurunu yeniden bekler', async () => {
    const file = await converted();
    const waiting = await paid(file, 100);
    await w.cancel(waiting);
    expect(await tl(file)).toMatchObject({ durum: 'HESAPLANDI', kalanBorc: 40_000 });
    const id = await paid(file, 100);
    await rated(file, id, { rate: 4.2 });
    await w.cancel(id);
    const after = await state(id);
    expect(after).toMatchObject({ collection: ['CANCELLED', 100, 'USD'], fx: [[100, 'USD', 420, 'TRY', 420, 0, true]], collected: 0 });
    expect(after.ledger).toEqual([['PAYMENT', 420, 'TRY', [[10.5, 420]]], ['REVERSAL', -420, 'TRY', [[-10.5, -420]]]]);
    expect(await tl(file)).toMatchObject({ durum: 'HESAPLANDI', kalanBorc: 40_000 });
    const again = await w.post(w.admin, `/cases/${file.caseId}/collections/${id}/reentry`, { reason: 'Kur yanlış yazılmıştı (sentetik)' });
    expect(await state(again.body.id)).toEqual(PENDING(100));
    await rated(file, again.body.id);
    expect(await tl(file)).toMatchObject({ kalanBorc: 35_800 });
  });

  it('borcu aşan ödeme: aşan bölüm ödemenin para biriminde ayrılır; tam ödenen dosya kapatılabilir', async () => {
    const file = await converted();
    const id = await paid(file, 1000);
    await rated(file, id, { rate: 50 });
    expect(await state(id)).toMatchObject({ ledger: [['PAYMENT', 50_000, 'TRY', [[1000, 40_000]]]], fx: [[1000, 'USD', 50_000, 'TRY', 40_000, 200, false]], over: [['HELD', 200, 'USD']], collected: 1000 });
    expect(await tl(file)).toMatchObject({ kalanBorc: 0 });
    const full = await converted();
    const exact = await paid(full, 800);
    await rated(full, exact, { rate: 50 });
    expect((await state(exact)).over).toEqual([]);
    expect(await read(`/collections/check-completion/${full.caseId}`)).toMatchObject({ canClose: true, remainingDebt: 0 });
  });

  it('ödeme kayıtlıyken alacağın talep biçimi, kuru, kur günü ve para birimi değişmez; iptalden sonra değişir', async () => {
    const file = await converted();
    const update = (body: object) => request((w as any).server).put(`/api/cases/${file.caseId}`).set('Authorization', `Bearer ${w.admin.token}`).send(body);
    const id = await paid(file, 100);
    for (const waiting of [true, false]) {
      for (const body of [{ fxClaimForm: 'AYNEN_ODEME' }, { fxRate: 41 }]) {
        const refused = await update(body);
        expect([waiting, body, refused.status, refused.body.code]).toEqual([waiting, body, 409, 'FX_CLAIM_LOCKED_BY_PAYMENT']);
      }
      if (waiting) await rated(file, id);
    }
    expect(Number((await db.case.findUniqueOrThrow({ where: { id: file.caseId } })).fxRate)).toBe(40);
    await w.cancel(id);
    expect((await update({ fxRate: 41 })).status).toBe(200);
  });

  it('paylı ya da tutarla sınırlı borçluda ödeme alınmaz; önizleme aynı nedeni söyler', async () => {
    const file = await converted();
    const item = await db.claimItem.findFirstOrThrow({ where: { caseId: file.caseId } });
    await db.claimItemLiabilitySet.create({ data: { tenantId: w.tenantId, caseId: file.caseId, claimItemId: item.id, mode: 'CAPPED', status: 'ACTIVE', version: 1, limitScope: 'ITEM_AMOUNT', basis: 'CONTRACT', basisNote: 'Sentetik dayanak', decidedByUserId: w.admin.userId, decidedAt: new Date(), appliedVia: 'SINGLE' } as never });
    for (const [amount, currency] of [[100, 'USD'], [4000, 'TRY']] as const) {
      const seen = await w.post(w.admin, `/cases/${file.caseId}/payment-preview`, { amount, currency, paymentDate: PAID, channel: 'BANKA' });
      const refused = await pay(file, amount, { currency });
      expect([currency, refused.status, refused.body.code]).toEqual([currency, 400, 'PAYMENT_RATE_SHARED_LIABILITY']);
      expect(seen.body.acceptance).toMatchObject({ wouldAccept: false, blockingDetails: [{ code: refused.body.code, message: refused.body.message }] });
    }
    expect(await db.collection.count({ where: { caseId: file.caseId } })).toBe(0);
  });

  it('iki müvekkilli dosya: müvekkillere alınan döviz dağıtılır, toplam tahsilata eşittir', async () => {
    const file = await converted(1000, { clients: 2 });
    const id = await paid(file, 100);
    await rated(file, id);
    await w.drain();
    const held = await db.collectionDisposition.findFirstOrThrow({ where: { collectionId: id } });
    expect([Number(held.totalAmount), held.currency]).toEqual([100, 'USD']);
    const ok = async (who: typeof w.admin, path: string, body: object) => { const res = await w.post(who, path, body); expect([path, res.status, res.body.message]).toEqual([path, 201, undefined]); };
    await ok(w.admin, `/collection-dispositions/${held.id}/recommend`, { lines: [
      { type: 'CLIENT_PAYABLE', amount: '22.57', caseClientId: file.links[0] }, { type: 'CLIENT_PAYABLE', amount: '77.43', caseClientId: file.links[1] },
    ] });
    await ok(w.second, `/collection-dispositions/${held.id}/approve`, {});
    await ok(w.admin, `/collection-dispositions/${held.id}/post`, {});
    expect(JSON.stringify(await read(`/clients/${file.clients[1]}/accounting/summary?currency=USD&caseId=${file.caseId}`))).toMatch(/77\.43/);
    expect(await tl(file)).toMatchObject({ kalanBorc: 35_800 });
  });

  it('kur yazılmadan önce deftere yüz değeriyle geçmiş eski döviz ödemesi hesabı durdurur; yolu iptal ve yeniden kayıttır', async () => {
    const file = await converted(1000, { fx: { fxClaimForm: 'AYNEN_ODEME' } });
    const id = await paid(file, 100);
    await db.case.update({ where: { id: file.caseId }, data: { fxClaimForm: 'TAKIP_TARIHI_KURU' as never } });
    const stopped = await tl(file);
    expect(stopped).toMatchObject({ kalanBorc: null });
    expect(stopped.nedenler.map((row: any) => row.kod)).toContain('PAYMENT_CONVERSION_REQUIRED');
    const next = await paid(file, 777.43, { currency: 'TRY', date: '2026-11-20' });
    expect((await state(next)).ledger).toEqual([]);
    await w.cancel(id);
    expect((await complete(file, next, { caseDebtorId: file.caseDebtorId })).status).toBe(201);
    expect(await tl(file)).toMatchObject({ durum: 'HESAPLANDI', kalanBorc: 39_222.57 });
  });

  it('veritabanı da dayanaksız ya da tutarsız kaydı reddeder', async () => {
    const file = await converted();
    const id = await paid(file, 100);
    await rated(file, id);
    for (const data of [{ rateBasis: null }, { rateBasis: ' ' }, { debtCurrency: 'USD' }, { rate: 0 }]) {
      await expect(db.collectionFxConversion.update({ where: { collectionId: id }, data: data as never })).rejects.toThrow();
    }
  });
});
