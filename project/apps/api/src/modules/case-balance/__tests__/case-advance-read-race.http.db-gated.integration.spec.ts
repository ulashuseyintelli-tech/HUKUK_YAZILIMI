// Modül grafiği pdf-poppler'a uzanır; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import * as ownershipModule from '../../client-statement/client-statement-case-ownership';
import { describeAdvanceDb, Row, useAdvanceLimitWorld } from './client-advance-limit.fixture';

/**
 * M-1 — bakiye ile sahiplik iki ayrı sorguyla okunur; araya giren masraf ödemesi yarım görülürse müvekkilin avansı yanlış (sahibi
 * belirsiz açık varmış gibi eksik) çıkar. Ödeme avans kilidini almaz, yalnız `CaseBalance` satırını tutar. Gerçek HTTP + tek
 * kullanımlık PostgreSQL; bütün kayıtlar sentetiktir. UYAP hazırlığının aynı ölçümü `uyap-prepare-payer.http…` dosyasındadır.
 */
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describeAdvanceDb('M-1 — avans okuması araya giren ödemeyi yarım görmez', () => {
  jest.setTimeout(600_000);
  const t = useAdvanceLimitWorld('approval');
  afterEach(() => jest.restoreAllMocks());

  const waiting = async () => Number((await t.db.$queryRaw<{ n: bigint }[]>`
    SELECT count(*) AS n FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE a.datname = current_database() AND NOT l.granted`)[0].n);

  /** `read` bakiyeyi okuduktan sonra, sahipliği okumadan önce A'nın gerçek ödemesi gönderilir; ödeme ya biter ya da satır kilidinde bekler. */
  async function withPaymentBetween<T>(read: () => PromiseLike<T>): Promise<{ result: T; blocked: boolean }> {
    const original = ownershipModule.loadCaseOwnership;
    let payment: Promise<string> | undefined;
    let settled = false;
    let blocked = false;
    const spy = jest.spyOn(ownershipModule, 'loadCaseOwnership').mockImplementation(async (db, scope) => {
      if (!payment) {
        payment = t.payA(1).finally(() => { settled = true; });
        while (!settled && !blocked) {
          await sleep(5);
          blocked = !settled && (await waiting()) > 0;
        }
      }
      return original(db, scope);
    });
    try {
      const result = await read();
      expect(payment).toBeDefined();
      await payment;
      return { result, blocked };
    } finally {
      spy.mockRestore();
    }
  }

  /** A 0, B 1.000, sahibi belirsiz -200 → B'nin kullanılabilir avansı 800; A'nın ödemesi onu değiştirmez. */
  const opening = async () => {
    await t.opening(0, 1000);
    return t.legacy(-200);
  };

  it('dosya bakiyesi ekranı', async () => {
    await opening();
    const { result, blocked } = await withPaymentBetween(() => t.http.get(t.w.adminId, `/cases/${t.w.caseId}/balance?clientId=${t.b}`));
    expect([result.status, result.body.advanceShared.registered, result.body.advanceShared.available, blocked]).toEqual([200, '1000.00', '800.00', false]);
  });

  it('avans hareketleri listesi: kullanılabilir avans ve sahibi belirsiz eksik', async () => {
    await opening();
    const { result, blocked } = await withPaymentBetween(() => t.http.get(t.w.adminId, `/cases/${t.w.caseId}/balance/ownership`));
    const b = result.body.clients.find((client: Row) => client.id === t.b);
    expect([result.status, b.availableAdvance, result.body.unownedShortfall, blocked]).toEqual([200, '800.00', '200.00', false]);
  });

  it('sahip düzeltmesinin önizlemesi', async () => {
    const debt = await opening();
    const { result, blocked } = await withPaymentBetween(() => t.http.get(t.w.adminId, `/cases/${t.w.caseId}/balance/ledger/${debt}/owner/preview?clientId=${t.b}`));
    expect([result.status, result.body.clients, blocked]).toEqual([200, [expect.objectContaining({ clientId: t.b, advanceBefore: '800.00', advanceAfter: '800.00' })], false]);
  });

  it('sahip düzeltmesinin talebi: ödeme hesap satırında bekler, doğru etki saklanır ve ikinci kişi onaylayabilir', async () => {
    const debt = await opening();
    const documentRef = await t.evidence();
    const approver = await t.secondPartner();
    const { result, blocked } = await withPaymentBetween(() => t.requestOwner(debt, t.b, { documentRef }));
    expect([result.status, result.body.code]).toEqual([201, undefined]);
    const request = await t.db.officeApprovalRequest.findUniqueOrThrow({ where: { id: result.body.officeApprovalRequestId } });
    expect([(request.savedIntent as Row).impact, blocked]).toEqual([[expect.objectContaining({ clientId: t.b, advanceBefore: '800.00', advanceAfter: '800.00' })], true]);
    const { result: approved, blocked: approvalBlocked } = await withPaymentBetween(() => t.approve(request.id, approver));
    expect([approved.status, approved.body.code, approvalBlocked]).toEqual([201, undefined, true]);
    expect(await t.db.balanceLedgerOwner.count({ where: { balanceLedgerId: debt } })).toBe(1);
  });

  it('müvekkil carisi özeti', async () => {
    await opening();
    const { result, blocked } = await withPaymentBetween(() => t.http.get(t.w.adminId, `/clients/${t.b}/accounting/summary?currency=TRY`));
    const row = result.body.data.caseBreakdown.find((entry: Row) => entry.caseId === t.w.caseId);
    expect([result.status, row.advanceShared, blocked]).toEqual([200, expect.objectContaining({ registered: '1000.00', available: '800.00' }), false]);
  });

  it('müvekkil carisinin para birimi özeti: kendi tek görüntüsünde satır kilidi almaz, araya giren ödeme onu düşürmez', async () => {
    await opening();
    const { result, blocked } = await withPaymentBetween(() => t.http.get(t.w.adminId, `/clients/${t.b}/accounting/summary/by-currency`));
    expect([result.status, blocked]).toEqual([200, false]);
    const row = result.body.data.groups.find((group: Row) => group.currency === 'TRY').caseBreakdown.find((entry: Row) => entry.caseId === t.w.caseId);
    expect(row.advanceShared).toMatchObject({ registered: '1000.00', available: '800.00' });
  });

  it('yük: ödeme, sahip talebi ve onayı, gider, okuma birlikte; yanlış tutar yok, 5xx yok, ölü kilit yok', async () => {
    await t.opening(1000, 1000);
    const REQUESTS = 20;
    const expected = `${1000 - REQUESTS}.00`;
    const debts: string[] = [];
    for (let i = 0; i < REQUESTS; i += 1) debts.push(await t.legacy(-1));
    const documentRef = await t.evidence();
    const approver = await t.secondPartner();
    const deadlocks = async () => {
      await sleep(1200); // istatistik görünümü gecikmeli yazılır
      return Number((await t.db.$queryRaw<{ n: bigint }[]>`SELECT deadlocks AS n FROM pg_stat_database WHERE datname = current_database()`)[0].n);
    };
    const before = await deadlocks();
    let done = false;
    const seen = { payments: 0, spends: 0, reads: 0 };
    const until = async (step: () => Promise<void>) => { while (!done) await step(); };
    const available = new Set<string>();
    const wrong: unknown[] = [];
    const load = [
      until(async () => { await t.payA(1); seen.payments += 1; }),
      until(async () => { const res = await t.write(seen.spends % 2 ? 'debit' : 'expense-actual', t.a, 0.01); expect(res.status).toBe(201); seen.spends += 1; }),
      ...['balance', 'summary'].map((kind) => until(async () => {
        const res = await t.http.get(t.w.adminId, kind === 'balance' ? `/cases/${t.w.caseId}/balance?clientId=${t.b}` : `/clients/${t.b}/accounting/summary?currency=TRY`);
        expect(res.status).toBe(200);
        const advance = kind === 'balance' ? res.body.advanceShared : res.body.data.caseBreakdown.find((entry: Row) => entry.caseId === t.w.caseId).advanceShared;
        available.add(advance.available);
        seen.reads += 1;
      })),
    ];
    const run = async () => {
      for (const debt of debts) {
        const requested = await t.requestOwner(debt, t.b, { documentRef });
        expect([requested.status, requested.body.code]).toEqual([201, undefined]);
        const intent = (await t.db.officeApprovalRequest.findUniqueOrThrow({ where: { id: requested.body.officeApprovalRequestId } })).savedIntent as Row;
        if (intent.impact.at(-1).advanceBefore !== expected) wrong.push(intent.impact.at(-1).advanceBefore);
        const approved = await t.approve(requested.body.officeApprovalRequestId, approver);
        if (approved.status !== 201) wrong.push([approved.status, approved.body.code]);
      }
    };
    await Promise.all([run().finally(() => { done = true; }), ...load]);
    // Belirsiz borçlar B'ye yazıldıkça B'nin sınırı değişmez: açık önce herkesten, sonra yalnız B'den düşülür.
    expect({ wrong, available: [...available] }).toEqual({ wrong: [], available: [expected] });
    expect(Math.min(seen.payments, seen.spends, seen.reads)).toBeGreaterThan(5);
    expect((await deadlocks()) - before).toBe(0);
  });
});
