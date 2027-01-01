import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { metinOnayla } from '../../../../test/belge-metni-onayi';
import { INTEREST_FREE, seedClaimItem } from '../../../../test/interest-claim-seeds';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CancelFile, CollectionCancelWorld } from '../../collection/__tests__/collection-cancel-world.fixture';
import { extractPdfText } from '../../template-engine/__tests__/pdf-text-extract';

jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('stub'); } }));

/**
 * Hatlar arası mali tutarlılık: aynı dosyada tahsilat, teminat, dağıtım, ödeme, gider aktarımı, büro zararı, elle fiş, iptal ve yeniden
 * kayıt art arda yapılır. Her adımdan sonra dosya özeti, borç raporu, kapak, finans özeti, kapanış denetimi, özet motoru ve haciz
 * müzekkeresi AYNI borcu; mizan, müvekkil ekstresi ve müvekkil cari özeti AYNI müvekkil alacağını verir; kasa bir kez borçlanır.
 * Bütün işlemler ürünün kendi uçlarından geçer; kayıtlar sentetiktir.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Hatlar arası mali tutarlılık testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');

(url ? describe : describe.skip)('hatlar arası mali tutarlılık (HTTP + PostgreSQL)', () => {
  jest.setTimeout(600_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new CollectionCancelWorld(db, url!);
  const PAID = '2026-11-10';
  const day = (value: string) => new Date(`${value}T00:00:00Z`);
  const today = new Date().toISOString().slice(0, 10);
  beforeAll(async () => {
    await w.start();
    await metinOnayla(db, w.tenantId, w.admin.userId, 'HACIZ_BANKA'); // müzekkere onaysız metinle çıkmaz (S5-A, S44-A)
  });
  afterAll(async () => { await w.stop(); await db.$disconnect(); });

  const read = async (path: string) => {
    const res = await w.get(w.admin, path);
    expect([path, res.status, res.status === 200 ? undefined : res.body]).toEqual([path, 200, undefined]);
    return res.body?.data ?? res.body;
  };
  const send = async (who: { token: string }, path: string, body: object) => {
    const res = await w.post(who as never, path, body);
    expect([path, res.status, res.status < 300 ? undefined : res.body]).toEqual([path, 201, undefined]);
    return res.body?.data ?? res.body;
  };
  const approved = async (path: string, body: object) => {
    const { officeApprovalRequestId } = await send(w.admin, path, body);
    await send(w.second, `/office-approvals/${officeApprovalRequestId}/approve`, {});
  };
  const collect = async (file: CancelFile, amount: number, currency = 'TRY'): Promise<string> => {
    const { id } = await send(w.admin, `/cases/${file.caseId}/collections`, { idempotencyKey: randomUUID(), amount, currency, type: 'TAHSILAT', channel: 'BANKA', date: PAID });
    await w.drain();
    return id;
  };
  const distribute = async (collectionId: string, lines: object[]) => {
    const { id } = await db.collectionDisposition.findFirstOrThrow({ where: { collectionId } });
    await send(w.admin, `/collection-dispositions/${id}/recommend`, { lines });
    await send(w.second, `/collection-dispositions/${id}/approve`, {});
    await send(w.admin, `/collection-dispositions/${id}/post`, {});
  };
  const pay = async (file: CancelFile, amount: string, currency = 'TRY') => {
    const dto = { caseId: file.caseId, caseClientId: file.links[0], amount, currency, idempotencyKey: randomUUID() };
    const { approvalRequestId } = await send(w.admin, '/client-payouts/request', dto);
    expect((await w.approve(approvalRequestId)).status).toBe(201);
    await send(w.admin, `/client-payouts/${approvalRequestId}/finalize`, dto);
  };

  /**
   * Dosyanın kalan borcu: gösteren her yer. Müzekkere, metninde geçen tutarla ölçülür. Borç dosyanın kendi parasında değilse (TL'ye
   * çevrilmiş alacak) ana alan boş ve nedeni yazılı olmalı, tutar öteki para birimleri satırında durmalıdır.
   */
  const debt = async (file: CancelFile, currency = 'TRY') => {
    const id = file.caseId;
    const summary = await read(`/cases/${id}/calculation-summary?date=${today}`);
    const engine = summary.motorHesabi.paraBirimleri.find((row: { paraBirimi: string }) => row.paraBirimi === currency);
    const report = await read(`/reports/case-debt/${id}?calculationDate=${today}`);
    const cover = await read(`/collections/cover/${id}`);
    const finance = await read(`/cases/${id}/finance-summary`);
    const composed = await read(`/summary-engine/case/${id}`);
    const other = (body: { otherCurrencies: { currency: string; remainingDebt: number }[]; unavailableReason?: string }, main: number | null, reason = body.unavailableReason) => {
      if (finance.currency === currency) return main;
      expect([main, Boolean(reason)]).toEqual([null, true]);
      return body.otherCurrencies.find((row) => row.currency === currency)?.remainingDebt;
    };
    const notice = await w.post(w.admin, `/documents/case/${id}/seizure-notice`, { targetType: 'BANK', targetDetails: { bankName: 'Sentetik Banka' } }).responseType('blob');
    const text = notice.status === 201 ? extractPdfText(notice.body).text : String(notice.body);
    const shown = Number(engine.kalanBorc).toLocaleString('tr-TR', { minimumFractionDigits: 2 });
    return {
      kalan: Object.entries({
        'hesap özeti': engine.kalanBorc, 'borç raporu': other(report, report.balance.remainingDebt, report.claimDetails.interestUnavailableReason), kapak: other(cover, cover.remainingDebt),
        'finans özeti': other(finance, finance.balance),
        'kapanış denetimi': (await read(`/collections/check-completion/${id}`)).remainingDebt, 'özet motoru': other(composed, composed.totals.sonBorc),
        'haciz müzekkeresi': text.includes(shown) ? engine.kalanBorc : text.slice(0, 200),
      }),
      tahsilat: finance.currency === currency ? [report.collectionDetails.totalCollected, cover.totalCollected]
        : [report.otherCurrencies.find((row: { currency: string }) => row.currency === currency).totalCollected, cover.collectionDetails.principal],
    };
  };
  const expectDebt = async (file: CancelFile, remaining: number, collected: number, currency = 'TRY') => {
    const seen = await debt(file, currency);
    expect(seen.kalan).toEqual(seen.kalan.map(([place]) => [place, remaining]));
    expect(seen.tahsilat).toEqual([collected, collected]);
  };
  /** Mizanın hesap netleri (borç − alacak); sıfır hesaplar düşer. */
  const net = async (file: CancelFile, currency = 'TRY'): Promise<Record<string, number>> => {
    const body = await read(`/accounting-journal/trial-balance?caseId=${file.caseId}&currency=${currency}`);
    for (const total of body.totals) expect([total.balanced, total.debit]).toEqual([true, total.credit]);
    return Object.fromEntries(body.rows.map((row: { accountCode: string; netDebit: string; netCredit: string }) => [row.accountCode, Number(row.netDebit) - Number(row.netCredit)]).filter(([, value]: [string, number]) => value !== 0));
  };
  /** Dosya ekstresinin kapanışı; her çağrı güncel ekstre üretir (öncekini yeniler). */
  const statement = async (file: CancelFile) => {
    const period = { periodStart: '2026-01-01', periodEnd: `${today.slice(0, 4)}-12-31T23:59:59.999Z` }; // deftere bugün yazılır: dönem içinde bulunulan yılı da kapsar
    const active = await db.clientStatement.findFirst({ where: { caseId: file.caseId, clientId: file.clients[0], status: 'ACTIVE' } });
    const body = active ? await send(w.admin, `/client-statements/${active.id}/supersede`, period) : await send(w.admin, `/client-statements/case/${file.caseId}`, { clientId: file.clients[0], ...period });
    return body.statement ?? body.newStatement ?? body;
  };

  /**
   * Müvekkil alacağı: mizanın müvekkil borcu + avans hesabı, dosya ekstresinin kapanışı ve müvekkil cari özetinin net alacağı.
   * `advance`, dağıtımda avansa ayrılan paydır; cari özet onu belgeyle ayrılmadan serbest avans saymaz.
   */
  const expectClient = async (file: CancelFile, payable: number, advance = 0) => {
    const accounts = await net(file);
    expect([accounts.CLIENT_PAYABLE ?? 0, accounts.CLIENT_ADVANCE_BALANCE ?? 0]).toEqual([0 - payable, 0 - advance]);
    expect(Number((await statement(file)).closingBalance)).toBeCloseTo(payable + advance, 2);
    expect(Number((await read(`/clients/${file.clients[0]}/accounting/summary`)).clientScoped.payableNet)).toBeCloseTo(payable, 2);
  };

  it('TL dosyada bütün işlemler: her adımda borç bütün yüzeylerde, müvekkil alacağı mizan ve ekstrede aynıdır', async () => {
    const file = await w.file();
    const first = await collect(file, 777.43);
    await expectDebt(file, 89_222.57, 777.43);
    expect(await net(file)).toEqual({ CASH_CLEARING: 777.43, CASE_COLLECTION_CLEARING: -777.43 });
    await expectClient(file, 0);

    // Teminat ödeme değildir: borç, kasa ve müvekkil alacağı aynı kalır
    const before = await net(file);
    await send(w.admin, `/cases/${file.caseId}/security-deposits`, { basis: 'STAY_OF_EXECUTION', form: 'CASH', amount: 40_124, currency: 'TRY', depositedAt: PAID, depositorName: 'Sentetik Yatıran', heldBy: 'Sentetik İcra Dairesi' });
    await expectDebt(file, 89_222.57, 777.43);
    expect(await net(file)).toEqual(before);

    // Dağıtım kasayı ikinci kez borçlandırmaz, borcu değiştirmez
    await distribute(first, [
      { type: 'CLIENT_PAYABLE', amount: '500.13', caseClientId: file.links[0] }, { type: 'CONTRACTUAL_FEE_WITHHELD', amount: '177.19' },
      { type: 'OFFSET_CLIENT_ADVANCE', amount: '100.11', caseClientId: file.links[0] },
    ]);
    await expectDebt(file, 89_222.57, 777.43);
    expect(await net(file)).toEqual({ CASH_CLEARING: 777.43, CLIENT_PAYABLE: -500.13, ATTORNEY_FEE_REVENUE: -177.19, CLIENT_ADVANCE_BALANCE: -100.11 });
    await expectClient(file, 500.13, 100.11);

    await pay(file, '500.13');
    expect(await net(file)).toEqual({ CASH_CLEARING: 277.3, ATTORNEY_FEE_REVENUE: -177.19, CLIENT_ADVANCE_BALANCE: -100.11 });
    await expectClient(file, 0, 100.11);

    // Elle fiş yalnız muhasebeyi değiştirir; ters kaydı ilk hâle döndürür
    const settled = await net(file);
    const line = { amount: '333.33', caseId: file.caseId, clientId: file.clients[0], caseClientId: file.links[0] };
    const key = randomUUID();
    await approved('/accounting-journal/entries/manual-adjustments', {
      idempotencyKey: key, sourceName: 'sentetik', reason: 'Sentetik fiş', caseId: file.caseId, evidenceRef: await w.evidence(file.caseId), amount: '333.33', currency: 'TRY',
      lines: [{ accountCode: 'CASH_CLEARING', direction: 'DEBIT', ...line }, { accountCode: 'CLIENT_PAYABLE', direction: 'CREDIT', ...line }],
    });
    expect((await net(file)).CASH_CLEARING).toBeCloseTo(610.63, 2);
    await expectDebt(file, 89_222.57, 777.43);
    const entry = await db.accountingJournalEntry.findFirstOrThrow({ where: { tenantId: w.tenantId, sourceId: key } });
    await approved(`/accounting-journal/entries/${entry.id}/reverse`, { reason: 'Sentetik ters kayıt', caseId: file.caseId, evidenceRef: await w.evidence(file.caseId) });
    expect(await net(file)).toEqual(settled);
    await expectClient(file, 0, 100.11);

    // İptal: borç geri gelir, dağıtımın BÜTÜN satırları mizandan ve ekstreden çıkar; yalnız müvekkile gerçekten ödenen para kalır
    await w.cancel(first);
    for (const settledQueue of [false, true]) {
      if (settledQueue) await w.drain();
      await expectDebt(file, 90_000, 0);
      expect(await net(file)).toEqual({ CASH_CLEARING: -500.13, CLIENT_PAYABLE: 500.13 });
      await expectClient(file, -500.13);
    }

    // Yeniden kayıt: aynı tutar bir kez sayılır
    const second = await collect(file, 300.07);
    await w.cancel(second);
    await expectDebt(file, 90_000, 0);
    const again = await send(w.admin, `/cases/${file.caseId}/collections/${second}/reentry`, { reason: 'Sentetik yeniden kayıt' });
    await w.drain();
    await expectDebt(file, 89_699.93, 300.07);
    expect((await net(file)).CASH_CLEARING).toBeCloseTo(-200.06, 2);
    expect((await w.post(w.admin, `/cases/${file.caseId}/collections/${second}/reentry`, { reason: 'Sentetik ikinci deneme' })).body.code).toBe('COLLECTION_ALREADY_REENTERED');
    await distribute(again.id, [{ type: 'CLIENT_PAYABLE', amount: '300.07', caseClientId: file.links[0] }]);
    await expectClient(file, -200.06);
    await expectDebt(file, 89_699.93, 300.07);
  });

  it('gider aktarımı ve büro zararı: borcu, kasayı ve müvekkilin alacağını değiştirmez; aktarılan gider yalnız masraf olarak görünür', async () => {
    const file = await w.file();
    for (const who of [w.admin, w.second]) for (const client of [w.a, w.b]) await w.allow(who, client); // gider büronun bütün müvekkillerini ilgilendirir
    await db.caseClient.deleteMany({ where: { caseId: file.caseId } });
    await db.case.update({ where: { id: file.caseId }, data: { clientId: null } });
    await approved(`/cases/${file.caseId}/unowned-expenses`, {
      amount: '123.45', currency: 'TRY', expenseDate: '2026-02-20', description: 'Posta makbuzu', reason: 'Sonradan bulundu', documentRef: await w.evidence(file.caseId),
    });
    await db.caseClient.create({ data: { id: file.links[0], caseId: file.caseId, clientId: file.clients[0], role: 'ALACAKLI' } });
    await db.case.update({ where: { id: file.caseId }, data: { clientId: file.clients[0] } });
    const collectionId = await collect(file, 777.43);
    await distribute(collectionId, [{ type: 'CLIENT_PAYABLE', amount: '777.43', caseClientId: file.links[0] }]);
    const check = async () => {
      await expectDebt(file, 89_222.57, 777.43);
      const accounts = await net(file);
      expect([accounts.CASH_CLEARING, accounts.CLIENT_PAYABLE]).toEqual([777.43, -777.43]);
      expect(Number((await statement(file)).closingBalance)).toBe(777.43);
      return (await read(`/clients/${file.clients[0]}/accounting/summary`)).clientScoped;
    };
    expect(await check()).toMatchObject({ payableNet: '777.43', expenseRequested: '0' });

    const expense = await db.unownedExpense.findFirstOrThrow({ where: { caseId: file.caseId } });
    await approved(`/cases/${file.caseId}/unowned-expenses/${expense.id}/transfer`, { target: 'CLIENT', clientId: file.clients[0], reason: 'Sahibi belli oldu', documentRef: await w.evidence(file.caseId) });
    expect(await check()).toMatchObject({ payableNet: '777.43', paidToClient: '0' });
    expect((await db.expenseRequest.findMany({ where: { caseId: file.caseId } })).map((row) => Number(row.totalAmount))).toEqual([123.45]);

    // Hareketlerle açıklanamayan 50,05 TL eksik: büro üstlenir, müvekkile hareket yazılmaz
    const balance = await db.caseBalance.upsert({ where: { caseId: file.caseId }, create: { tenantId: w.tenantId, caseId: file.caseId, balance: -50.05 }, update: { balance: { decrement: 50.05 } } });
    await approved(`/cases/${file.caseId}/balance/office-loss`, { amount: '50.05', reason: 'Sentetik zarar', documentRef: await w.evidence(file.caseId) });
    expect(Number((await db.caseBalance.findUniqueOrThrow({ where: { id: balance.id } })).balance)).toBe(0);
    await check();
    expect((await read(`/cases/${file.caseId}/balance/ownership`)).balanceDifference).toBeUndefined();
  });

  /** Kurla sayılan ödemenin iki yönü: [ad, borcun parası, talep biçimi, ödemenin parası, ödeme, kur, borç önce, borç sonra] */
  const FX = [
    ['döviz borcuna TL ödeme', { fxClaimForm: 'FIILI_ODEME_KURU' }, 'USD', 'TRY', 20_000, 40, 1000, 500, 500],
    ["TL'ye çevrilmiş alacağa döviz ödeme", { fxClaimForm: 'TAKIP_TARIHI_KURU', exchangeDate: day('2026-09-01'), fxRate: 40, fxRateType: 'EFEKTIF_SATIS', fxRateSource: 'Sentetik takip kuru' }, 'TRY', 'USD', 100, 42, 40_000, 35_800, 4200],
  ] as const;
  it.each(FX)('%s: ödeme kendi parasında kasaya ve müvekkile, kurla karşılığı borca bir kez yazılır; iptal ve yeniden kayıt aynı sonucu verir', async (_name, form, debtCurrency, paidIn, amount, rate, before, after, counted) => {
    const file = await w.file();
    await db.claimItem.deleteMany({ where: { caseId: file.caseId } });
    await db.case.update({ where: { id: file.caseId }, data: { currency: 'USD', caseStatus: 'DERDEST', principalAmount: 1000, caseDate: day('2026-09-01'), ...form } as never });
    await seedClaimItem(db, { tenantId: w.tenantId, caseId: file.caseId, currency: 'USD' }, 'PRINCIPAL', 1000, INTEREST_FREE);
    const withRate = (id: string) => send(w.admin, `/cases/${file.caseId}/collections/${id}/allocation/complete`, {
      paymentRate: { rate, rateDate: PAID, rateType: 'DOVIZ_SATIS', source: 'Sentetik kur listesi', noRateOnPaymentDay: false, basis: 'Sentetik sözleşme maddesi: ödeme günü kuru' },
    });
    const payable = async () => Number((await read(`/clients/${file.clients[0]}/accounting/summary?currency=${paidIn}`)).clientScoped.payableNet);
    await expectDebt(file, before, 0, debtCurrency);

    const id = await collect(file, amount, paidIn);
    expect(await net(file, paidIn)).toEqual({ CASH_CLEARING: amount, CASE_COLLECTION_CLEARING: -amount }); // para girdi, borca henüz sayılmadı
    await withRate(id);
    await w.drain();
    await expectDebt(file, after, counted, debtCurrency);
    await distribute(id, [{ type: 'CLIENT_PAYABLE', amount: String(amount), caseClientId: file.links[0] }]);
    expect(await net(file, paidIn)).toEqual({ CASH_CLEARING: amount, CLIENT_PAYABLE: -amount });
    expect(await net(file, debtCurrency)).toEqual({}); // borcun parasında kasa hareketi doğmaz
    expect(await payable()).toBe(amount);
    await expectDebt(file, after, counted, debtCurrency);

    await w.cancel(id);
    await w.drain();
    await expectDebt(file, before, 0, debtCurrency);
    expect([await net(file, paidIn), await payable()]).toEqual([{}, 0]);

    const second = await collect(file, amount, paidIn);
    await withRate(second);
    await w.cancel(second);
    const again = await send(w.admin, `/cases/${file.caseId}/collections/${second}/reentry`, { reason: 'Sentetik yeniden kayıt' });
    await w.drain();
    await withRate(again.id);
    await w.drain();
    await expectDebt(file, after, counted, debtCurrency);
    expect(await net(file, paidIn)).toEqual({ CASH_CLEARING: amount, CASE_COLLECTION_CLEARING: -amount });
  });
});
