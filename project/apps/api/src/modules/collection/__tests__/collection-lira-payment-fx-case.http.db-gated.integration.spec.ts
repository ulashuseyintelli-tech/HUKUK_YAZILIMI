import { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { accruing, INTEREST_FREE, seedClaimItem } from '../../../../test/interest-claim-seeds';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CancelFile, CollectionCancelWorld } from './collection-cancel-world.fixture';

jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('stub'); } }));

/**
 * S7-A: döviz alacağına Türk Lirası ödeme. Tahsilat gerçek tutarıyla kaydedilir; ödeme günü kuru yazılana kadar hesap durur, hiçbir borca
 * sayılmaz, dağıtılmaz ve dosya kapanmaz. Kur yazılınca mahsup, bakiye, kapak, müvekkil dağıtımı, iptal ve kapanış aynı kaydı okur.
 * Gerçek HTTP + tek kullanımlık PostgreSQL; bütün kayıtlar ve kurlar sentetiktir.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Döviz dosyasına TL ödeme testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');

(url ? describe : describe.skip)('S7-A — döviz dosyasına Türk Lirası ödeme (HTTP + PostgreSQL)', () => {
  jest.setTimeout(300_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new CollectionCancelWorld(db, url!);
  const PAID = '2026-11-10';
  const RATE = { rate: 40, rateDate: PAID, rateType: 'DOVIZ_SATIS', source: 'Sentetik kur listesi 2026/1', noRateOnPaymentDay: false };
  /** Sözleşme faizi günde tam 10,00 USD (10.000 anaparada yüzde 36,5). */
  const CONTRACTUAL = {
    ...accruing('2026-09-01'), interestTypeCode: 'CONTRACTUAL',
    interestRateSchedule: [{ kind: 'AKDI', currency: 'USD', validFrom: '2026-01-01', validTo: '2030-12-31', annualRatePercent: 36.5, sourceReference: 'Sentetik sözleşme maddesi' }],
  };
  const today = new Date().toISOString().slice(0, 10);
  beforeAll(() => w.start());
  afterAll(async () => { await w.stop(); await db.$disconnect(); });

  /** Fiilî ödeme günü kuruyla istenen USD alacaklı dosya. */
  const fxFile = async (principal = 1000, clients = 1, extra: Record<string, unknown> = INTEREST_FREE, form = 'FIILI_ODEME_KURU'): Promise<CancelFile> => {
    const file = await w.file(clients);
    await db.claimItem.deleteMany({ where: { caseId: file.caseId } });
    await db.case.update({ where: { id: file.caseId }, data: { currency: 'USD', fxClaimForm: form as never, caseStatus: 'DERDEST', principalAmount: principal, caseDate: new Date('2026-09-01T00:00:00Z') } });
    await seedClaimItem(db, { tenantId: w.tenantId, caseId: file.caseId, currency: 'USD' }, 'PRINCIPAL', principal, extra);
    return file;
  };
  const pay = (file: CancelFile, amount: number, extra: Record<string, unknown> = {}) => w.post(w.admin, `/cases/${file.caseId}/collections`, {
    idempotencyKey: randomUUID(), amount, currency: 'TRY', type: 'TAHSILAT', channel: 'BANKA', date: PAID, ...extra,
  });
  const paid = async (file: CancelFile, amount: number, extra: Record<string, unknown> = {}): Promise<string> => {
    const res = await pay(file, amount, extra);
    expect([res.status, res.body.message]).toEqual([201, undefined]);
    return res.body.id;
  };
  const complete = (file: CancelFile, id: string, body: Record<string, unknown> = { paymentRate: RATE }) =>
    w.post(w.admin, `/cases/${file.caseId}/collections/${id}/allocation/complete`, body);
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
  const engine = async (file: CancelFile, day = today) => (await read(`/cases/${file.caseId}/calculation-summary?date=${day}`)).motorHesabi;
  const usd = async (file: CancelFile, day?: string) => (await engine(file, day)).paraBirimleri.find((row: any) => row.paraBirimi === 'USD');
  /** Tahsilatın bütün mali izleri. */
  const state = async (id: string) => {
    const [collection, hold, ledger, fx, over, journals, disposition] = await Promise.all([
      db.collection.findUniqueOrThrow({ where: { id } }),
      db.collectionAllocationHold.findUnique({ where: { collectionId: id } }),
      db.ledgerEntry.findMany({ where: { collectionId: id }, include: { allocations: true }, orderBy: { createdAt: 'asc' } }),
      db.collectionFxConversion.findMany({ where: { collectionId: id } }),
      db.collectionOverpayment.findMany({ where: { collectionId: id } }),
      db.accountingJournalLine.findMany({ where: { journalEntry: { tenantId: w.tenantId, sourceId: id } }, select: { currency: true, amount: true } }),
      db.collectionAllocation.count({ where: { collectionId: id } }),
    ]);
    const items = await db.claimItem.findMany({ where: { caseId: collection.caseId } });
    return {
      collection: [collection.status, Number(collection.amount), collection.currency],
      hold: hold && [hold.status, Number(hold.amount), hold.currency, (hold.metadata as any)?.details?.reasonCode],
      ledger: ledger.map((row) => [row.entryType, Number(row.amount), row.currency, row.allocations.map((a) => Number(a.amount))]),
      fx: fx.map((row) => [Number(row.debtAmount), row.debtCurrency, Number(row.allocatedAmount), Number(row.remainderAmount), row.reversedAt !== null]),
      over: over.map((row) => [row.status, Number(row.amount), row.currency]),
      journal: [...new Set(journals.map((line) => `${Number(line.amount)} ${line.currency}`))],
      shadow: disposition,
      collected: items.reduce((sum, item) => sum + Number(item.collectedAmount ?? 0), 0),
    };
  };
  const PENDING = (amount: number) => ({
    collection: ['CONFIRMED', amount, 'TRY'], hold: ['HELD', amount, 'TRY', 'PAYMENT_RATE_PENDING'], ledger: [], fx: [], over: [], journal: [`${amount} TRY`], shadow: 0, collected: 0,
  });

  it('kur yazılmadan: kayıttan önce söylenir, gerçek tutarla kaydedilir, hesap / kapak / dağıtım / kapanış durur', async () => {
    const file = await fxFile();
    const seen = await w.post(w.admin, `/cases/${file.caseId}/payment-preview`, { amount: 20_000, currency: 'TRY', paymentDate: PAID, channel: 'BANKA' });
    expect(seen.body.acceptance).toMatchObject({ wouldAccept: true, blockingReasons: [], warnings: ['ALLOCATION_HELD_PAYMENT_RATE_PENDING', 'DISTRIBUTION_DEFERRED_UNTIL_ALLOCATION_COMPLETED'] });
    expect(seen.body.balanceImpact).toMatchObject({ currentOutstandingAmount: null, paymentAmount: 20_000, appliedAmount: 0, projectedOutstandingAmount: null });
    expect(seen.body.input.currency).toBe('TRY');
    expect(seen.body.distributionPreview).toMatchObject({ status: 'BLOCKED', lines: [] });

    expect(await usd(file)).toMatchObject({ durum: 'HESAPLANDI', kalanBorc: 1000 });
    const id = await paid(file, 20_000);
    expect(await state(id)).toEqual(PENDING(20_000));

    const stopped = await usd(file);
    expect(stopped).toMatchObject({ durum: 'HESAPLANMADI', kalanBorc: null });
    // Tek neden yazılır: "farklı para biriminde ödeme" ya da "faizi hesaplanamadı" cümlesi kullanıcıyı kurun yazılmadığı ekrana gönderir
    expect(stopped.nedenler).toEqual([{ kod: 'COLLECTION_RATE_PENDING', metin: expect.stringMatching(/dosyada ödeme günü kuru yazılmamış Türk Lirası tahsilat var/) }]);
    // Ödeme gününden önceki hesap bu ödemeyi beklemez
    expect(await usd(file, '2026-11-09')).toMatchObject({ durum: 'HESAPLANDI', kalanBorc: 1000 });
    const summary = await read(`/cases/${file.caseId}/finance-summary`);
    expect(summary).toMatchObject({ currency: 'USD', totalCollections: 0, balance: null, mahsubuBekleyenTutarlar: [{ currency: 'TRY', amount: 20_000 }] });
    expect(summary.unavailableReason).toMatch(/ödeme günü kuru yazılmamış/);
    expect(await read(`/collections/cover/${file.caseId}`)).toMatchObject({ totalCollected: 0, remainingDebt: null, allocationHeldByCurrency: [{ currency: 'TRY', amount: 20_000 }] });
    const closing = await read(`/collections/check-completion/${file.caseId}`);
    expect(closing.canClose).toBe(false);
    const [row] = await read(`/cases/${file.caseId}/collections`);
    expect(row).toMatchObject({ currency: 'TRY', allocationHold: { status: 'HELD', ratePending: true }, fxConversion: null });

    await w.drain();
    const disposition = await db.collectionDisposition.findFirst({ where: { collectionId: id } });
    if (disposition) {
      const early = await w.post(w.admin, `/collection-dispositions/${disposition.id}/recommend`, { lines: [{ type: 'CLIENT_PAYABLE', amount: '20000', caseClientId: file.links[0] }] });
      expect(early.status).toBe(409);
      expect(early.body.message).toMatch(/kur/);
    }
  });

  it('kur yazılınca borç dövizle düşer; defter, kur kaydı, hesap, kapak ve özet aynı sonucu verir', async () => {
    const file = await fxFile();
    const id = await paid(file, 20_000);
    expect(await rated(file, id)).toMatchObject({ allocatedAmount: 500, allocatedCurrency: 'USD' });
    expect(await state(id)).toEqual({
      collection: ['CONFIRMED', 20_000, 'TRY'], hold: ['RELEASED', 20_000, 'TRY', 'PAYMENT_RATE_PENDING'], ledger: [['PAYMENT', 500, 'USD', [500]]],
      fx: [[500, 'USD', 500, 0, false]], over: [], journal: ['20000 TRY'], shadow: 0, collected: 500,
    });
    const account = await usd(file);
    expect(account).toMatchObject({ durum: 'HESAPLANDI', kalanBorc: 500, borcaSayilanTahsilat: 500 });
    expect(account.cevrilenOdemeler).toMatchObject([{ gun: PAID, tutar: 20_000, paraBirimi: 'TRY', kur: 40, kurGunu: PAID, kaynak: RATE.source, karsilik: 500 }]);
    expect(await read(`/cases/${file.caseId}/finance-summary`)).toMatchObject({ totalCollections: 500, balance: 500, otherCurrencyTotals: [] });
    expect(await read(`/collections/cover/${file.caseId}`)).toMatchObject({ totalCollected: 500, remainingDebt: 500, collectionDetails: { principal: 500 } });
    expect((await read(`/reports/case-debt/${file.caseId}`)).collectionDetails).toMatchObject({ totalCollected: 500, collectionCount: 1 });
    const listed = (await read('/cases?limit=100')).find((c: any) => c.id === file.caseId);
    expect([listed.currency, listed.totalCollected]).toEqual(['USD', 500]);
    const { clientId } = await db.caseClient.findUniqueOrThrow({ where: { id: file.links[0] } });
    const own = (await read(`/clients/${clientId}/cases`));
    expect((own.cases ?? own).find((c: any) => c.id === file.caseId)).toMatchObject({ currency: 'USD', totalCollected: 500 });
    const [row] = await read(`/cases/${file.caseId}/collections`);
    expect(row.fxConversion).toMatchObject({ debtCurrency: 'USD', rateSource: RATE.source });
  });

  it('faizli alacakta TL ödeme, aynı gün aynı tutarda dövizle yapılmış ödemeyle aynı hesabı verir', async () => {
    const lira = await fxFile(10_000, 1, CONTRACTUAL);
    const dollar = await fxFile(10_000, 1, CONTRACTUAL);
    for (const file of [lira, dollar]) await seedClaimItem(db, { tenantId: w.tenantId, caseId: file.caseId, currency: 'USD' }, 'POST_INTEREST', 700, { sortOrder: 1 });
    await rated(lira, await paid(lira, 40_000));
    await paid(dollar, 1000, { currency: 'USD' });
    const [a, b] = [await usd(lira), await usd(dollar)];
    expect(a.durum).toBe('HESAPLANDI');
    expect(a.takipSonrasiFaiz).toBeGreaterThan(0);
    const totals = ({ kalanBorc, kalanAnapara, kalanFaiz, takipSonrasiFaiz, borcaSayilanTahsilat }: any) => ({ kalanBorc, kalanAnapara, kalanFaiz, takipSonrasiFaiz, borcaSayilanTahsilat });
    expect(totals(a)).toEqual(totals(b));
    const split = async (file: CancelFile) => (await db.ledgerAllocation.findMany({ where: { ledgerEntry: { caseId: file.caseId } }, include: { claimItem: true } }))
      .map((row) => [row.claimItem.itemType, Number(row.amount)]).sort();
    expect(await split(lira)).toEqual(await split(dollar));
  });

  it('kuru yazılmamış ödeme varken sonraki tarihli döviz ödemesi borca sayılmaz; önceki tarihli sayılır', async () => {
    const file = await fxFile();
    const before = await paid(file, 100, { currency: 'USD', date: '2026-11-05' });
    const lira = await paid(file, 20_000);
    const earlier = await paid(file, 50, { currency: 'USD', date: '2026-11-06' });
    const later = await paid(file, 200, { currency: 'USD', date: '2026-11-20' });
    expect((await state(before)).ledger).toEqual([['PAYMENT', 100, 'USD', [100]]]);
    expect((await state(earlier)).ledger).toEqual([['PAYMENT', 50, 'USD', [50]]]);
    expect(await state(later)).toMatchObject({ hold: ['HELD', 200, 'USD', 'ACCRUED_INTEREST_NOT_COVERED'], ledger: [] });
    const blocked = await complete(file, later, { caseDebtorId: file.caseDebtorId });
    expect(blocked.status).toBe(409);
    expect(blocked.body.message).toMatch(/daha önceki tarihli bir Türk Lirası ödemenin kuru yazılmamış/);
    const seen = await w.post(w.admin, `/cases/${file.caseId}/payment-preview`, { amount: 10, currency: 'USD', paymentDate: '2026-11-21', channel: 'BANKA' });
    expect(seen.body.acceptance.warnings).toContain('ALLOCATION_HELD_EARLIER_PAYMENT_RATE_PENDING');

    await rated(file, lira);
    expect((await complete(file, later, { caseDebtorId: file.caseDebtorId })).status).toBe(201);
    expect(await usd(file)).toMatchObject({ durum: 'HESAPLANDI', kalanBorc: 150 });
  });

  it('eksik, geç, dayanaksız ya da dosyanınkinden farklı türde kur reddedilir; hiçbir kayıt değişmez', async () => {
    const file = await fxFile();
    await db.case.update({ where: { id: file.caseId }, data: { fxRateType: 'DOVIZ_SATIS' as never } });
    const id = await paid(file, 20_000);
    const refused = async (body: Record<string, unknown>) => { const res = await complete(file, id, body); return [res.status, res.body.code]; };
    expect(await refused({ caseDebtorId: file.caseDebtorId })).toEqual([400, 'PAYMENT_RATE_REQUIRED']);
    for (const [change, code] of [
      [{ rate: 0 }, 'PAYMENT_RATE_INVALID'], [{ rate: '40' }, 'PAYMENT_RATE_INVALID'], [{ rate: 1.1234567 }, 'PAYMENT_RATE_INVALID'], [{ source: ' ' }, 'PAYMENT_RATE_INVALID'],
      [{ rateDate: '2026-11-11' }, 'PAYMENT_RATE_INVALID'], [{ rateDate: '2026-02-30' }, 'PAYMENT_RATE_INVALID'],
      [{ rateDate: '2026-11-09' }, 'PAYMENT_RATE_DAY_NOT_CONFIRMED'], [{ rateType: 'EFEKTIF_SATIS' }, 'PAYMENT_RATE_TYPE_MISMATCH'], [{ rateType: 'ALIS' }, 'PAYMENT_RATE_INVALID'],
    ] as const) expect([change, ...(await refused({ paymentRate: { ...RATE, ...change } }))]).toEqual([change, 400, code]);
    expect(await state(id)).toEqual(PENDING(20_000));
    // Ödeme günü kur yayımlanmadıysa önceki günün kuru, bu açıkça işaretlenerek yazılır
    await rated(file, id, { rateDate: '2026-11-09', noRateOnPaymentDay: true });
    const direct = await paid(file, 10, { currency: 'USD', date: '2026-11-12' });
    expect((await state(direct)).hold).toBeNull();
    expect((await complete(file, direct)).status).toBeGreaterThanOrEqual(400);
  });

  it('aynı istek iki kez gelirse tek tahsilat; aynı kur iki kez gelirse tek mahsup; iki farklı kurdan yalnız biri yazılır', async () => {
    const file = await fxFile();
    const key = randomUUID();
    const twice = await Promise.all([pay(file, 777.43, { idempotencyKey: key }), pay(file, 777.43, { idempotencyKey: key })]);
    expect(twice.map((res) => res.status)).toEqual([201, 201]);
    expect(twice[0].body.id).toBe(twice[1].body.id);
    const id = twice[0].body.id;
    expect(await state(id)).toEqual(PENDING(777.43));

    const same = await Promise.all([complete(file, id), complete(file, id)]);
    expect(same.map((res) => res.status)).toEqual([201, 201]);
    expect(await state(id)).toMatchObject({ ledger: [['PAYMENT', 19.44, 'USD', [19.44]]], fx: [[19.44, 'USD', 19.44, 0, false]], over: [], collected: 19.44 });
    const changed = await complete(file, id, { paymentRate: { ...RATE, rate: 41 } });
    expect([changed.status, changed.body.code]).toEqual([409, 'ALLOCATION_HOLD_ALREADY_RELEASED']);
    expect(changed.body.message).toMatch(/iptal edip yeniden/);

    const other = await paid(file, 4000);
    const race = await Promise.all([complete(file, other), complete(file, other, { paymentRate: { ...RATE, rate: 50 } })]);
    expect(race.map((res) => res.status).sort()).toEqual([201, 409]);
    const after = await state(other);
    expect(after.fx).toHaveLength(1);
    expect(after.ledger).toHaveLength(1);
    expect(after.ledger[0][1]).toBe(after.fx[0][0]);
  });

  it('aynı dış kaynaktan gelen ikinci ödeme Türkçe nedenle reddedilir', async () => {
    const file = await fxFile();
    const direct = () => w.post(w.admin, '/collections', {
      caseId: file.caseId, idempotencyKey: randomUUID(), amount: 777.43, currency: 'TRY', type: 'OTHER', channel: 'ICRA_DAIRESI', date: PAID, sourceType: 'BANK_SEIZURE', sourceId: `SENTETIK-${file.caseId}`,
    });
    expect((await direct()).status).toBe(201);
    const second = await direct();
    expect([second.status, second.body.message]).toEqual([409, 'Aynı kaynaktan gelen bu ödeme dosyada zaten kayıtlı; ikinci kez kaydedilmedi.']);
  });

  it('iptal: kur beklerken de kurdan sonra da borç eski hâline döner; kur kaydı silinmez, geçersiz sayılır', async () => {
    const file = await fxFile();
    const waiting = await paid(file, 20_000);
    await w.cancel(waiting);
    expect(await usd(file)).toMatchObject({ durum: 'HESAPLANDI', kalanBorc: 1000 });

    const id = await paid(file, 30_000);
    await rated(file, id);
    expect(await usd(file)).toMatchObject({ kalanBorc: 250 });
    await w.cancel(id);
    const after = await state(id);
    expect(after).toMatchObject({ collection: ['CANCELLED', 30_000, 'TRY'], fx: [[750, 'USD', 750, 0, true]], collected: 0 });
    expect(after.ledger.map(([type, , currency]) => [type, currency])).toEqual([['PAYMENT', 'USD'], ['REVERSAL', 'USD']]);
    expect(await usd(file)).toMatchObject({ durum: 'HESAPLANDI', kalanBorc: 1000 });
    expect(await read(`/cases/${file.caseId}/finance-summary`)).toMatchObject({ totalCollections: 0, balance: 1000 });
    expect((await complete(file, id)).status).toBeGreaterThanOrEqual(400);
  });

  it('kuru yanlış yazılmış ödeme iptal edilip yeniden kaydedilince kurunu yeniden bekler', async () => {
    const file = await fxFile();
    const id = await paid(file, 20_000);
    await rated(file, id, { rate: 4 });
    await w.cancel(id);
    const again = await w.post(w.admin, `/cases/${file.caseId}/collections/${id}/reentry`, { reason: 'Kur yanlış yazılmıştı (sentetik)' });
    expect([again.status, again.body.message]).toEqual([201, undefined]);
    expect(await state(again.body.id)).toEqual(PENDING(20_000));
    await rated(file, again.body.id);
    expect(await usd(file)).toMatchObject({ kalanBorc: 500 });
  });

  it('kur yazma ile iptal aynı anda gelirse yarım kayıt kalmaz', async () => {
    const file = await fxFile();
    const id = await paid(file, 20_000);
    const approval = await w.requestCancel(id);
    await Promise.all([complete(file, id), w.approve(approval)]);
    const after = await state(id);
    if (after.collection[0] === 'CANCELLED') expect(after).toMatchObject({ collected: 0 });
    else expect(after).toMatchObject({ collected: after.fx.length ? 500 : 0 });
    expect(after.fx.every((row) => row[4] === (after.collection[0] === 'CANCELLED'))).toBe(true);
  });

  it('borcu aşan TL ödeme: aşan bölüm TL olarak ayrılır; tam ödenen dosya kapatılabilir', async () => {
    const file = await fxFile();
    const id = await paid(file, 44_000);
    await rated(file, id);
    expect(await state(id)).toMatchObject({ ledger: [['PAYMENT', 1100, 'USD', [1000]]], fx: [[1100, 'USD', 1000, 4000, false]], over: [['HELD', 4000, 'TRY']], collected: 1000 });
    expect(await usd(file)).toMatchObject({ kalanBorc: 0 });

    const full = await fxFile();
    const exact = await paid(full, 40_000);
    expect((await read(`/collections/check-completion/${full.caseId}`)).canClose).toBe(false);
    await rated(full, exact);
    expect((await state(exact)).over).toEqual([]);
    expect(await read(`/collections/check-completion/${full.caseId}`)).toMatchObject({ canClose: true, remainingDebt: 0 });
  });

  it('TL ödeme kaydedildikten sonra talep biçimi, kur türü ve para birimi değişmez; iptalden sonra değişir', async () => {
    const file = await fxFile();
    const update = (body: object) => request((w as any).server).put(`/api/cases/${file.caseId}`).set('Authorization', `Bearer ${w.admin.token}`).send(body);
    const id = await paid(file, 20_000);
    for (const waiting of [true, false]) {
      const refused = await update({ fxClaimForm: 'AYNEN_ODEME' });
      expect([waiting, refused.status, refused.body.code]).toEqual([waiting, 409, 'FX_CLAIM_LOCKED_BY_PAYMENT']);
      if (waiting) await rated(file, id);
    }
    expect((await db.case.findUniqueOrThrow({ where: { id: file.caseId } })).fxClaimForm).toBe('FIILI_ODEME_KURU');
    await w.cancel(id);
    expect((await update({ fxClaimForm: 'AYNEN_ODEME' })).status).toBe(200);
  });

  it('paylı ya da tutarla sınırlı borçlu seçili dosyada TL ödeme alınmaz; önizleme aynı nedeni söyler', async () => {
    const file = await fxFile();
    const item = await db.claimItem.findFirstOrThrow({ where: { caseId: file.caseId } });
    await db.claimItemLiabilitySet.create({ data: { tenantId: w.tenantId, caseId: file.caseId, claimItemId: item.id, mode: 'CAPPED', status: 'ACTIVE', version: 1, limitScope: 'ITEM_AMOUNT', basis: 'CONTRACT', basisNote: 'Sentetik dayanak', decidedByUserId: w.admin.userId, decidedAt: new Date(), appliedVia: 'SINGLE' } as never });
    const seen = await w.post(w.admin, `/cases/${file.caseId}/payment-preview`, { amount: 20_000, currency: 'TRY', paymentDate: PAID, channel: 'BANKA' });
    const refused = await pay(file, 20_000);
    expect([refused.status, refused.body.code]).toEqual([400, 'PAYMENT_RATE_SHARED_LIABILITY']);
    expect(seen.body.acceptance).toMatchObject({ wouldAccept: false, blockingDetails: [{ code: refused.body.code, message: refused.body.message }] });
    expect(await db.collection.count({ where: { caseId: file.caseId } })).toBe(0);
  });

  it('iki müvekkilli dosya: kurdan sonra müvekkillere TL dağıtılır, toplam TL tahsilata eşittir', async () => {
    const file = await fxFile(1000, 2);
    const id = await paid(file, 20_000);
    await rated(file, id);
    await w.drain();
    const held = await db.collectionDisposition.findFirstOrThrow({ where: { collectionId: id } });
    expect([Number(held.totalAmount), held.currency]).toEqual([20_000, 'TRY']);
    const ok = async (who: typeof w.admin, path: string, body: object) => { const res = await w.post(who, path, body); expect([path, res.status, res.body.message]).toEqual([path, 201, undefined]); };
    await ok(w.admin, `/collection-dispositions/${held.id}/recommend`, { lines: [
      { type: 'CLIENT_PAYABLE', amount: '12222.57', caseClientId: file.links[0] }, { type: 'CLIENT_PAYABLE', amount: '7777.43', caseClientId: file.links[1] },
    ] });
    await ok(w.second, `/collection-dispositions/${held.id}/approve`, {});
    await ok(w.admin, `/collection-dispositions/${held.id}/post`, {});
    const lines = await db.collectionDispositionLine.findMany({ where: { dispositionId: held.id }, orderBy: { amount: 'desc' } });
    expect(lines.map((line) => Number(line.amount))).toEqual([12_222.57, 7777.43]);
    const summary = await read(`/clients/${file.clients[1]}/accounting/summary?currency=TRY&caseId=${file.caseId}`);
    expect(JSON.stringify(summary)).toMatch(/7777\.43/);
    expect(await usd(file)).toMatchObject({ kalanBorc: 500 });
  });

  it('veritabanı da tutarsız kur kaydını reddeder', async () => {
    const file = await fxFile();
    const id = await paid(file, 20_000);
    await rated(file, id);
    for (const data of [{ rate: 0 }, { debtCurrency: 'TRY' }, { rateDate: new Date('2026-11-11') }, { rateSource: ' ' }]) {
      await expect(db.collectionFxConversion.update({ where: { collectionId: id }, data: data as Prisma.CollectionFxConversionUpdateInput })).rejects.toThrow();
    }
  });
});
