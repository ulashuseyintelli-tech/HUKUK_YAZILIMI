// Modül grafiği pdf-poppler'a uzanır; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { randomUUID } from 'node:crypto';
import { AccountingJournalWriterService } from '../../accounting-journal';
import { describeAdvanceDb, Row, useAdvanceLimitWorld } from '../../case-balance/__tests__/client-advance-limit.fixture';
import { createWorldPartner, D, numberTrace, seedHeldReimbursement, seedPostedDisposition } from '../../expense-request/__tests__/expense-remaining-world.fixture';
import { clientFinanceKey, CLIENT_FINANCE_TEST_SWITCH } from '../../work-scope-permission/client-finance-scope';

/**
 * Owner kararı 27.12.2026 — "Bir müvekkilin parası diğer müvekkil için kullanılamayacak." Ortak dosyada avans, masraf, tahsilat payı,
 * mahsup, bakiye ve ekstre müvekkil müvekkil ayrıdır. Bir müvekkilin parası dosyada dursa da ötekinin ödemesine, masrafına, avansına
 * yetmez; ayrılan müvekkil, eşzamanlı ödeme, yinelenen istek ve yarıda kalan işlem bunu değiştirmez.
 * Avans sınırının kendi senaryoları case-balance/client-advance-* dosyalarındadır; burada bütün para kalemleri BİRLİKTE ölçülür.
 * Gerçek HTTP + tek kullanımlık PostgreSQL; müvekkil bazında mali izin kuralı AÇIK, kayıtlar sentetiktir.
 */
describeAdvanceDb('Ortak dosyada iki müvekkilin parası kesin ayrıdır (bütün para kalemleri)', () => {
  jest.setTimeout(300_000);
  // Dünyanın kendi temizliğinden ÖNCE çalışmalı (tanım sırası); ödeme kayıtları orada silinmez.
  afterEach(async () => {
    jest.restoreAllMocks();
    const where = { tenantId: t.w.tenantId };
    await t.db.clientPayoutAllocation.deleteMany({ where });
    await t.db.clientPayout.deleteMany({ where });
  });
  const t = useAdvanceLimitWorld();
  const saved = process.env[CLIENT_FINANCE_TEST_SWITCH];
  /** A: ödenecek 5.000 (dünyanın payı), masrafı 1.000, avansı 1.888,54. B: ödenecek 777,43, masrafı 666,31, avansı 555,27. */
  const B_PAYABLE = 777.43;
  let requestB: string;

  beforeEach(async () => {
    delete process.env[CLIENT_FINANCE_TEST_SWITCH];
    await t.addB();
    const approver = await t.secondPartner();
    for (const clientId of [t.a, t.b]) for (const user of [t.w.adminId, approver]) await t.grantView(user, clientFinanceKey(clientId));
    await t.appointFinanceApprovers(); // soru 51-B: mali onay, büronun atadığı ikinci mali yetkiliyle verilir
    await seedPostedDisposition(t.db, { ...t.w, caseClientId: t.linkB }, [{ type: 'CLIENT_PAYABLE', amount: B_PAYABLE }]);
    requestB = (await t.db.expenseRequest.create({
      data: {
        tenantId: t.w.tenantId, caseId: t.w.caseId, clientId: t.b, createdById: t.w.adminId, totalAmount: D(666.31), paidTotal: D(0), currency: 'TRY',
        status: 'SENT', expenseApprovalStatus: 'APPROVED',
      } as never,
    })).id;
    await t.credit(t.a, 1888.54);
    await t.credit(t.b, 555.27);
  });
  afterAll(() => {
    if (saved === undefined) delete process.env[CLIENT_FINANCE_TEST_SWITCH];
    else process.env[CLIENT_FINANCE_TEST_SWITCH] = saved;
  });

  const link = (clientId: string) => (clientId === t.a ? t.w.caseClientId : t.linkB);
  const requestOf = (clientId: string) => (clientId === t.a ? t.w.expenseRequestId : requestB);
  const admin = (path: string, body: Row) => t.http.post(t.w.adminId, path, body);
  const outstanding = async (clientId: string): Promise<string> => {
    const res = await t.http.get(t.w.adminId, `/collection-dispositions/case/${t.w.caseId}/outstanding?caseClientId=${link(clientId)}`);
    expect(res.status).toBe(200);
    return Number(typeof res.body.data === 'object' ? res.body.data.outstanding : res.body.data).toFixed(2);
  };
  const remaining = async (clientId: string) => {
    const res = await t.http.get(t.w.adminId, `/client-offsets/client/${clientId}/eligibility`);
    expect(res.status).toBe(200);
    return res.body as Row;
  };
  /** Müvekkilin bütün para kalemleri: ödenecek pay, masrafın kalanı, kullanılabilir avans. */
  const money = async (clientId: string) => ({
    payable: await outstanding(clientId),
    expense: Number((await remaining(clientId)).eligibleExpenseRequests.find((row: Row) => row.expenseRequestId === requestOf(clientId))?.unpaidAmount ?? 0).toFixed(2),
    advance: Number((await t.shownAdvances())[clientId]).toFixed(2),
  });
  const A = { payable: '5000.00', expense: '1000.00', advance: '1888.54' };
  const B = { payable: '777.43', expense: '666.31', advance: '555.27' };
  const both = async () => ({ a: await money(t.a), b: await money(t.b) });
  /** Reddin değiştirmemesi gereken her şey. */
  const trace = async () => ({
    ...(await t.snapshot()),
    payouts: await t.db.clientPayout.count({ where: { tenantId: t.w.tenantId } }),
    offsets: await t.db.clientOffset.count({ where: { tenantId: t.w.tenantId } }),
    payments: await t.db.expensePayment.count({ where: { expenseRequest: { tenantId: t.w.tenantId } } }),
    money: await both(),
  });
  const payoutDto = (clientId: string, amount: number, key = randomUUID() as string) =>
    ({ caseId: t.w.caseId, caseClientId: link(clientId), amount: amount.toFixed(2), currency: 'TRY', idempotencyKey: key });
  const approvedPayout = async (dto: Row): Promise<string> => {
    const asked = await admin('/client-payouts/request', dto);
    expect([asked.status, asked.body.data?.status]).toEqual([201, 'PENDING_APPROVAL']);
    const id = asked.body.data.approvalRequestId;
    expect((await t.approve(id)).status).toBe(201);
    return id;
  };
  const finalize = (id: string, dto: Row) => admin(`/client-payouts/${id}/finalize`, dto);
  const offset = (payer: string, expenseOf: string, amount: number, over: Row = {}) => ({
    clientId: payer, currency: 'TRY', payableCaseId: t.w.caseId, payableCaseClientId: link(payer), expenseCaseId: t.w.caseId, expenseRequestId: requestOf(expenseOf), amount: amount.toFixed(2), ...over,
  });
  const pay = (clientId: string, amount: number, key = randomUUID() as string) => admin(`/expense-requests/${requestOf(clientId)}/payment`, {
    amount, paymentDate: '2026-02-01T10:00:00.000Z', method: 'BANK_TRANSFER', idempotencyKey: key,
  });
  const statement = async (clientId: string): Promise<Row> => {
    const res = await admin(`/client-statements/case/${t.w.caseId}`, {
      periodStart: new Date(Date.now() - 365 * 86_400_000).toISOString(), periodEnd: new Date(Date.now() + 86_400_000).toISOString(), clientId,
    });
    expect([res.status, res.body.code]).toEqual([201, undefined]);
    return res.body;
  };

  describe('tahsilat payı', () => {
    it("B'ye payından bir kuruş fazla ödenemez: dosyada A'nın 5.000'i dursa da ret; A'nın tutarı iletide yazmaz", async () => {
      const dto = payoutDto(t.b, B_PAYABLE + 0.01);
      const id = await approvedPayout(dto);
      const before = await trace();
      const refused = await finalize(id, dto);
      expect(refused.status).toBe(400);
      for (const amount of ['5000', '5.000', '5777.43']) expect(JSON.stringify(refused.body)).not.toMatch(numberTrace(amount));
      expect(await trace()).toEqual(before);
    });

    it("B payının tamamını alır; A'nın payı, masrafı ve avansı kuruşu kuruşuna aynı kalır", async () => {
      const dto = payoutDto(t.b, B_PAYABLE);
      expect((await finalize(await approvedPayout(dto), dto)).status).toBe(201);
      expect(await both()).toEqual({ a: A, b: { ...B, payable: '0.00' } });
    });

    it("B için onaylanan ödeme A'nın payından kesinleştirilemez; aynı anahtar öteki müvekkil için kullanılamaz", async () => {
      const dto = payoutDto(t.b, 500);
      const id = await approvedPayout(dto);
      const before = await trace();
      const forA = { ...dto, caseClientId: link(t.a) };
      expect((await finalize(id, forA)).status).toBe(409);
      expect((await admin('/client-payouts/request', forA)).body.code).toBe('PAYOUT_APPROVAL_RENEWAL_CONFLICT');
      expect(await trace()).toEqual(before);
      expect((await finalize(id, dto)).status).toBe(201);
      expect((await finalize(id, forA)).status).toBe(409);
      expect(await both()).toEqual({ a: A, b: { ...B, payable: '277.43' } });
    });
  });

  describe('mahsup ve masraf', () => {
    it("bir müvekkilin payı ötekinin masrafına mahsup edilemez: hangi alan değiştirilirse değiştirilsin önizleme ve uygulama ret", async () => {
      const before = await trace();
      const crossed = [
        offset(t.a, t.b, 100), offset(t.b, t.a, 100),
        offset(t.b, t.b, 100, { payableCaseClientId: link(t.a) }), offset(t.a, t.a, 100, { payableCaseClientId: link(t.b) }),
        offset(t.a, t.b, 100, { clientId: t.b }), offset(t.b, t.a, 100, { clientId: t.a }),
      ];
      for (const dto of crossed) {
        expect((await admin('/client-offsets/preview', dto)).status).toBe(400);
        expect((await admin('/client-offsets', { ...dto, idempotencyKey: randomUUID() })).status).toBe(400);
      }
      expect(await trace()).toEqual(before);
      for (const [clientId, own] of [[t.a, t.w.expenseRequestId], [t.b, requestB]]) {
        const listed = await remaining(clientId);
        expect(listed.eligibleExpenseRequests.map((row: Row) => row.expenseRequestId)).toEqual([own]);
        expect(listed.eligiblePayableBuckets.map((row: Row) => row.payableCaseClientId)).toEqual([link(clientId)]);
      }
    });

    it("B'nin mahsubu yalnız kendi payını ve masrafını düşürür; A'nın her kalemi aynı kalır", async () => {
      const res = await admin('/client-offsets', { ...offset(t.b, t.b, 666.31), idempotencyKey: randomUUID() });
      expect([res.status, res.body.created]).toEqual([201, true]);
      expect(await both()).toEqual({ a: A, b: { ...B, payable: '111.12', expense: '0.00' } });
    });

    it("dağıtımda A'nın payından B'nin masrafı karşılanamaz", async () => {
      const { dispositionId } = await seedHeldReimbursement(t.db, t.w, 333.29);
      const before = await trace();
      for (const line of [
        { type: 'CLIENT_EXPENSE_REIMBURSEMENT', amount: '333.29', expenseRequestId: requestB, caseClientId: link(t.a) },
        { type: 'CLIENT_EXPENSE_REIMBURSEMENT', amount: '333.29', expenseRequestId: requestB, caseClientId: link(t.b) },
      ]) expect((await admin(`/collection-dispositions/${dispositionId}/recommend`, { lines: [line] })).status).toBe(400);
      expect(await trace()).toEqual(before);
    });

    it("B'nin masraf ödemesi yalnız B'nin masrafını ve avansını değiştirir", async () => {
      expect((await pay(t.b, 222.23)).status).toBe(201);
      expect(await both()).toEqual({ a: A, b: { ...B, expense: '444.08', advance: '777.50' } });
    });
  });

  it('ekstre: iki belge ayrı ayrı doğru kapanır; birinin tutarı ötekinin belgesinde geçmez', async () => {
    expect((await pay(t.b, 222.23)).status).toBe(201);
    const [ofA, ofB] = [await statement(t.a), await statement(t.b)];
    expect([Number(ofA.closingBalance).toFixed(2), Number(ofB.closingBalance).toFixed(2)]).toEqual(['6888.54', '1554.93']);
    const amounts = (doc: Row) => doc.lines.flatMap((line: Row) => [line.debit, line.credit]).map(Number).filter(Boolean).sort((x: number, y: number) => x - y);
    expect([amounts(ofA), amounts(ofB)]).toEqual([[1888.54, 5000], [222.23, 555.27, 777.43]]);
    for (const trace of ['777.43', '555.27', '222.23', '666.31', t.b]) expect(JSON.stringify(ofA)).not.toMatch(numberTrace(trace));
    for (const trace of ['1888.54', '5000', t.a]) expect(JSON.stringify(ofB)).not.toMatch(numberTrace(trace));
  });

  describe('ayrılan müvekkil', () => {
    it.each([
      ['alacaklı rolü kalkan', () => t.db.caseClient.update({ where: { id: t.linkB }, data: { role: 'BORCLU' } })],
      ['dosya bağı silinen', () => t.db.caseClient.delete({ where: { id: t.linkB } })],
    ] as [string, () => PromiseLike<unknown>][])("%s müvekkilin payı A'ya geçmez ve kimseye ödenmez", async (_name, leave) => {
      const dto = payoutDto(t.b, 100);
      const id = await approvedPayout(dto);
      await leave();
      const before = await t.snapshot();
      expect((await finalize(id, dto)).status).toBe(400);
      const tooMuch = payoutDto(t.a, 5000.01);
      expect((await finalize(await approvedPayout(tooMuch), tooMuch)).status).toBe(400);
      expect(await t.snapshot()).toEqual(before);
      expect([await outstanding(t.a), await t.db.clientPayout.count({ where: { tenantId: t.w.tenantId } })]).toEqual(['5000.00', 0]);
    });

    it("payı olmayan, avansı duran ayrılmış müvekkil: A onun avansını harcayamaz, ayrılana gider yazılamaz", async () => {
      const c = await t.addClient('Ayrilan');
      await t.grantView(t.w.adminId, clientFinanceKey(c.id));
      await t.credit(c.id, 4321.09);
      await t.db.caseClient.delete({ where: { id: c.link } });
      await t.expectClientRefused('expense-actual', t.a, 1888.55);
      await t.expectClientRefused('debit', t.b, 555.28);
      const gone = await t.write('debit', c.id, 1);
      expect([gone.status, gone.body.code]).toEqual([400, 'ADVANCE_CLIENT_INVALID']);
      expect(await both()).toEqual({ a: A, b: B });
    });
  });

  describe('eşzamanlı ödeme', () => {
    it("aynı anda iki müvekkile ödeme: ikisi de yalnız kendi payından düşer; B'nin iki ödemesinden payı aşan yazılmaz", async () => {
      const [forA, first, second] = [payoutDto(t.a, 5000), payoutDto(t.b, 500), payoutDto(t.b, 400)];
      const [idA, id1, id2] = [await approvedPayout(forA), await approvedPayout(first), await approvedPayout(second)];
      const [resA, res1, res2] = await Promise.all([finalize(idA, forA), finalize(id1, first), finalize(id2, second)]);
      expect(resA.status).toBe(201);
      expect([res1.status, res2.status].sort()).toEqual([201, 400]);
      expect(await outstanding(t.a)).toBe('0.00');
      expect(await outstanding(t.b)).toBe(res1.status === 201 ? '277.43' : '377.43');
    });

    it("aynı pay hem ödemeye hem mahsuba aynı anda giderse biri yazılır; A'nın payı açığı kapatmaz", async () => {
      const dto = payoutDto(t.b, 700);
      const id = await approvedPayout(dto);
      const [payout, applied] = await Promise.all([finalize(id, dto), admin('/client-offsets', { ...offset(t.b, t.b, 600), idempotencyKey: randomUUID() })]);
      expect([payout.status, applied.status].sort()).toEqual([201, 400]);
      expect(await outstanding(t.b)).toBe(payout.status === 201 ? '77.43' : '177.43');
      expect(await money(t.a)).toEqual(A);
    });

    it('iki müvekkilin masraf ödemesi ve gideri aynı anda: her kalem yalnız sahibinde değişir', async () => {
      const results = await Promise.all([pay(t.a, 111.17), pay(t.b, 222.23), t.write('debit', t.a, 1888.54), t.write('debit', t.b, 555.27)]);
      expect(results.map((res) => res.status)).toEqual([201, 201, 201, 201]);
      expect(await both()).toEqual({ a: { ...A, expense: '888.83', advance: '111.17' }, b: { ...B, expense: '444.08', advance: '222.23' } });
    });
  });

  describe('yinelenen istek', () => {
    it('aynı anahtarla eşzamanlı ödeme, mahsup ve gider bir kez yazılır', async () => {
      const [key, dto] = [randomUUID() as string, payoutDto(t.b, 111.11)];
      const id = await approvedPayout(dto);
      const applied = { ...offset(t.b, t.b, 100), idempotencyKey: randomUUID() };
      const twice = async (run: () => PromiseLike<{ status: number }>) => (await Promise.all([run(), run(), run()])).map((res) => res.status);
      expect(await twice(() => finalize(id, dto))).toEqual([201, 201, 201]);
      expect(await twice(() => admin('/client-offsets', applied))).toEqual([201, 201, 201]);
      expect(await twice(() => pay(t.b, 50, key))).toEqual([201, 201, 201]);
      expect(await both()).toEqual({ a: A, b: { payable: '566.32', expense: '516.31', advance: '605.27' } });
    });

    it.each(['credit', 'debit', 'expense-actual'] as const)("A için kullanılmış anahtar B'nin %s isteğinde A'nın kaydını döndürmez ve B'ye yazmaz", async (path) => {
      const key = randomUUID();
      const first = await t.write(path, t.a, 123.45, { key });
      expect(first.status).toBe(201);
      const before = await trace();
      const reused = await t.write(path, t.b, 123.45, { key });
      expect(reused.status).toBe(409);
      expect(JSON.stringify(reused.body)).not.toContain(first.body.ledgerId);
      expect(await trace()).toEqual(before);
    });
  });

  describe('yarıda kalan işlem', () => {
    /** Mali yazım tamamlandıktan sonra, aynı işlemdeki muhasebe fişi yazılamaz. */
    const breakJournal = () => jest.spyOn(AccountingJournalWriterService.prototype, 'write').mockRejectedValueOnce(new Error('sentetik fiş arızası'));

    it.each<[string, () => Promise<() => PromiseLike<{ status: number }>>, Partial<typeof B>, number?]>([
      ['tahsilat payı ödemesi', async () => { const dto = payoutDto(t.b, 700); const id = await approvedPayout(dto); return () => finalize(id, dto); }, { payable: '77.43' }],
      ['mahsup', async () => { const dto = { ...offset(t.b, t.b, 600), idempotencyKey: randomUUID() }; return () => admin('/client-offsets', dto); }, { payable: '177.43', expense: '66.31' }],
      ['masraf ödemesi', async () => { const key = randomUUID(); return () => pay(t.b, 222.23, key); }, { expense: '444.08', advance: '777.50' }, 409],
      ['gerçekleşen gider', async () => { const key = randomUUID(); return () => t.write('expense-actual', t.b, 555.27, { key }); }, { advance: '0.00' }],
    ])('%s: arızada hiçbir iz kalmaz; aynı istek yinelenince bir kez yazılır, A değişmez', async (_name, prepare, after, failure = 500) => {
      const run = await prepare();
      const before = await trace();
      const broken = breakJournal();
      expect((await run()).status).toBe(failure);
      expect(broken).toHaveBeenCalledTimes(1);
      expect(await trace()).toEqual(before);
      expect((await run()).status).toBe(201);
      expect((await run()).status).toBe(201);
      expect(await both()).toEqual({ a: A, b: { ...B, ...after } });
    });
  });

  it("yalnız A'nın mali izni olan kişi: ortak dosyada para işlemi yapamaz; B'nin parası değişince aldığı hiçbir yanıt değişmez", async () => {
    const other = await createWorldPartner(t.db, t.w, 'ucuncu');
    const lawyer = await t.db.lawyer.findFirstOrThrow({ where: { userId: other } });
    await t.db.caseLawyer.create({ data: { caseId: t.w.caseId, lawyerId: lawyer.id } });
    await t.grantView(other, clientFinanceKey(t.a));
    const answers = async () => {
      const result: Row[] = [];
      for (const path of [
        `/cases/${t.w.caseId}/balance/ownership`, `/cases/${t.w.caseId}/balance/ownership?clientId=${t.a}`, `/cases/${t.w.caseId}/balance/ownership?clientId=${t.b}`,
        `/collection-dispositions/case/${t.w.caseId}`, `/collection-dispositions/case/${t.w.caseId}/outstanding?caseClientId=${link(t.b)}`,
        `/client-offsets/client/${t.b}/eligibility`, `/client-offsets/client/${t.a}/eligibility`, `/clients/${t.b}/accounting/summary`, `/client-payouts?caseId=${t.w.caseId}`,
      ]) { const res = await t.http.get(other, path); result.push({ path, status: res.status, body: res.body }); }
      for (const [path, body] of [
        ['/client-payouts/request', payoutDto(t.b, 1, 'sabit')], ['/client-offsets/preview', offset(t.b, t.b, 1)], [`/expense-requests/${requestB}/payment`, { amount: 1, paymentDate: '2026-02-01T10:00:00.000Z', method: 'BANK_TRANSFER', idempotencyKey: 'sabit' }],
      ] as [string, Row][]) { const res = await t.http.post(other, path, body); result.push({ path, status: res.status, body: res.body }); }
      return result;
    };
    const before = await answers();
    for (const row of before) {
      expect(JSON.stringify(row)).not.toMatch(/777[.,]43|666[.,]31|555[.,]27/);
      if (row.path !== `/client-offsets/client/${t.a}/eligibility` && row.path !== `/cases/${t.w.caseId}/balance/ownership?clientId=${t.a}` && row.path !== `/cases/${t.w.caseId}/balance/ownership`) expect([row.path, row.status >= 400 || (row.body.data?.length ?? row.body.data?.items?.length) === 0]).toEqual([row.path, true]);
    }
    const dto = payoutDto(t.b, 700);
    expect((await finalize(await approvedPayout(dto), dto)).status).toBe(201);
    expect((await pay(t.b, 222.23)).status).toBe(201);
    expect((await t.write('debit', t.b, 777.5)).status).toBe(201);
    expect(await answers()).toEqual(before);
  });
});
