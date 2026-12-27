import { clientOffsetLockKey } from '../../client-settlement/expense-remaining-lock';
import { ExpenseRequestService } from '../expense-request.service';
import { withFakeFinance } from '../../../../test/finance-access-tx';

/**
 * F07 R03 PR-1 — ödeme, iptal ve (FINAL R03 K-EK-05) ödeme ters kaydının kilit sırası (saf; veritabanı yok).
 *
 * Mahsup (ClientOffsetService), masraf iadesi (DispositionPostingService) ve iade ters kaydı (CollectionReversalService)
 * aynı masraf talebinin "kalan" değerini `pg_advisory_xact_lock(hashtext(clientOffsetLockKey(büro, müvekkil, para birimi)))`
 * altında okuyup yazar. Ödeme, iptal ve ödeme ters kaydı aynı kilidi BİREBİR tüketmelidir: aynı yardımcı, aynı `hashtext` çağrısı
 * (`hashtextextended` başka bir kilit üretir). Sıra: mali izin kilidi (soru 17-B) → ödeme anahtarı → ortak kilit → talep satırı.
 * Gerçek PostgreSQL'deki bekleme / yarış kanıtı: expense-payment-remaining-race.db-gated.integration.spec.ts.
 */
describe('F07 R03 PR-1 — ödeme, iptal ve ödeme ters kaydı ortak kalan kilidini talep satırından önce alır (saf)', () => {
  const TENANT = 'tenant-synthetic';
  const REQUEST = 'expense-synthetic';
  // Soru 17 (B): talebin müvekkili okunur, mali izin kilidi alınır, izin yeniden okunur; öteki kilitler bundan sonra gelir.
  const FINANCE_FIRST = ['probe-read', 'advisory'];
  const FINANCE_LOCK = { sql: 'SELECT pg_advisory_xact_lock_shared(hashtextextended(?, 0))', values: [`finance-authority:${TENANT}`] };
  const SHARED_LOCK_SQL = 'SELECT pg_advisory_xact_lock(hashtext(?))';
  const sql = (strings: TemplateStringsArray) => Array.from(strings).join('?').replace(/\s+/g, ' ').trim();

  function build(rows: { probe: Record<string, unknown> | null; locked: Record<string, unknown> | null }) {
    const calls: Array<{ kind: string; sql?: string; values?: unknown[] }> = [];
    let rowLocked = false;
    const tx = {
      $executeRaw: jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
        calls.push({ kind: 'advisory', sql: sql(strings), values }); return 1;
      }),
      $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const text = sql(strings);
        if (/"ExpenseRequest".*FOR UPDATE/.test(text)) { rowLocked = true; calls.push({ kind: 'row-lock', sql: text, values }); }
        return [{ id: REQUEST }];
      }),
      expenseRequest: {
        findFirst: jest.fn(async () => {
          calls.push({ kind: rowLocked ? 'locked-read' : 'probe-read' });
          return rowLocked ? rows.locked : rows.probe;
        }),
      },
      user: { findFirst: jest.fn(async () => null) },
      balanceLedger: { findUnique: jest.fn(async () => null) },
      expensePayment: { findFirst: jest.fn(async () => ({ id: 'payment-synthetic', expenseRequestId: REQUEST, expenseRequest: rows.probe })) },
      expensePaymentReversal: { findFirst: jest.fn(async () => null) },
    };
    withFakeFinance(tx, { tenantId: TENANT, views: { 'actor-synthetic': ['client-synthetic'] } });
    // İşlemden önceki giriş kapısı aynı talebi ve aynı izni okur; kilit sırasına sayılmaz.
    const prisma = { permissionGrant: (tx as any).permissionGrant, expenseRequest: { findFirst: jest.fn(async () => rows.probe) }, $transaction: jest.fn(async (fn: (inner: typeof tx) => unknown) => fn(tx)) };
    const service = new ExpenseRequestService(prisma as never, {} as never, {} as never, {} as never, {} as never, {} as never,
      {} as never, {} as never);
    return { service, calls, tx };
  }
  const row = (overrides: Record<string, unknown> = {}) => ({
    id: REQUEST, tenantId: TENANT, caseId: 'case-synthetic', clientId: 'client-synthetic', currency: 'TRY',
    status: 'CANCELLED', totalAmount: 100, paidTotal: 0, ...overrides,
  });
  const payment = { idempotencyKey: 'synthetic-key', amount: 10, method: 'CASH', paymentDate: new Date('2026-01-05T10:00:00Z') };
  /** Ters kaydı yazan tek gövde; onay bilgisi olmadan çalışmaz (owner kararı 27.12.2026, soru 80). */
  const approvedReversal = ({ service, tx }: ReturnType<typeof build>) => (service as any).reversePaymentInTransaction(tx, TENANT, 'payment-synthetic', {
    reason: 'Sentetik düzeltme gerekçesi',
    correction: { officeApprovalRequestId: 'onay-synthetic', approvedById: 'ikinci-synthetic', documentId: 'belge-synthetic' },
  }, 'actor-synthetic');
  const sharedKey = clientOffsetLockKey(TENANT, 'client-synthetic', 'TRY');

  it('ortak anahtar mahsup ve iadenin kullandığı metindir (büro, müvekkil, para birimi)', () => {
    expect(sharedKey).toBe('client-offset:tenant-synthetic:client-synthetic:TRY');
  });

  it('ödeme: mali izin kilidi → ödeme anahtarı kilidi → ortak kilit (hashtext + clientOffsetLockKey) → talep satırı kilidi → kilit altında okuma', async () => {
    const { service, calls } = build({ probe: row(), locked: row() });
    // Kilitli satır CANCELLED: komut kilitlerden hemen sonra mevcut 409 ile durur (yalnız sıra ölçülür).
    await expect(service.recordPayment(TENANT, REQUEST, payment as never, 'actor-synthetic')).rejects.toMatchObject({
      response: { code: 'EXPENSE_PAYMENT_PARENT_CANCELLED' },
    });
    expect(calls.map((c) => c.kind)).toEqual([...FINANCE_FIRST, 'advisory', 'probe-read', 'advisory', 'row-lock', 'locked-read']);
    expect(calls[1]).toMatchObject(FINANCE_LOCK);
    expect(calls[2]).toMatchObject({ sql: 'SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', values: [`expense-payment-key:${TENANT}:synthetic-key`] });
    expect(calls[4]).toMatchObject({ sql: SHARED_LOCK_SQL, values: [sharedKey] });
  });

  it('iptal: mali izin kilidi → ortak kilit (hashtext + clientOffsetLockKey) → talep satırı kilidi → kilit altında okuma', async () => {
    const { service, calls } = build({ probe: row({ status: 'SENT' }), locked: row({ status: 'SENT' }) });
    // Aktör bulunamaz: komut kilitlerden hemen sonra mevcut 403 ile durur (yalnız sıra ölçülür).
    await expect(service.cancel(TENANT, REQUEST, 'sentetik gerekçe', 'actor-synthetic')).rejects.toMatchObject({ status: 403 });
    expect(calls.map((c) => c.kind)).toEqual([...FINANCE_FIRST, 'probe-read', 'advisory', 'row-lock', 'locked-read']);
    expect(calls[1]).toMatchObject(FINANCE_LOCK);
    expect(calls[3]).toMatchObject({ sql: SHARED_LOCK_SQL, values: [sharedKey] });
  });

  it('ödeme ters kaydı (talep ve onaylanan yazım): ortak kilit (hashtext + clientOffsetLockKey) → talep satırı kilidi → kilit altında okuma (K-EK-05)', async () => {
    // HTTP girişi: aktör bulunamaz, komut kilitlerden hemen sonra mevcut 403 ile durur (yalnız sıra ölçülür).
    const http = build({ probe: row({ status: 'PARTIAL' }), locked: row({ status: 'PARTIAL' }) });
    await expect(http.service.reversePaymentForActor(TENANT, REQUEST, 'payment-synthetic', 'Sentetik düzeltme gerekçesi', 'actor-synthetic'))
      .rejects.toMatchObject({ status: 403 });
    expect(http.calls.map((c) => c.kind)).toEqual([...FINANCE_FIRST, 'probe-read', 'advisory', 'row-lock']);
    expect(http.calls[1]).toMatchObject(FINANCE_LOCK);
    expect(http.calls[3]).toMatchObject({ sql: SHARED_LOCK_SQL, values: [sharedKey] });
    // Onaylanan yazım: kilitli satır CANCELLED, komut kilitlerden hemen sonra mevcut 409 ile durur.
    const inner = build({ probe: row({ status: 'PARTIAL' }), locked: row() });
    await expect(approvedReversal(inner))
      .rejects.toMatchObject({ response: { code: 'EXPENSE_PAYMENT_PARENT_CANCELLED_BLOCKED' } });
    expect(inner.calls.map((c) => c.kind)).toEqual(['probe-read', 'advisory', 'row-lock', 'locked-read']);
    expect(inner.calls[1]).toMatchObject({ sql: SHARED_LOCK_SQL, values: [sharedKey] });
  });

  it.each([
    ['müvekkil', { clientId: 'client-other' }],
    ['para birimi', { currency: 'USD' }],
  ])('kilit öncesi okunan %s kilitli satırla uyuşmuyorsa ödeme ve iptal 409 ile durur (yanlış kilit altında karar verilmez)', async (_label, change) => {
    for (const run of [
      (s: ExpenseRequestService) => s.recordPayment(TENANT, REQUEST, payment as never, 'actor-synthetic'),
      (s: ExpenseRequestService) => s.cancel(TENANT, REQUEST, 'sentetik gerekçe', 'actor-synthetic'),
    ]) {
      const { service, tx } = build({ probe: row({ status: 'SENT' }), locked: row({ status: 'SENT', ...change }) });
      await expect(run(service)).rejects.toMatchObject({ status: 409, response: { code: 'EXPENSE_REMAINING_LOCK_TARGET_CHANGED' } });
      expect(tx.user.findFirst).not.toHaveBeenCalled();
      expect(tx.balanceLedger.findUnique).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['müvekkil', { clientId: 'client-other' }],
    ['para birimi', { currency: 'USD' }],
  ])('kilit öncesi okunan %s kilitli satırla uyuşmuyorsa ödeme ters kaydı da 409 ile durur (K-EK-05)', async (_label, change) => {
    await expect(approvedReversal(build({ probe: row({ status: 'PARTIAL' }), locked: row({ status: 'PARTIAL', ...change }) })))
      .rejects.toMatchObject({ status: 409, response: { code: 'EXPENSE_REMAINING_LOCK_TARGET_CHANGED' } });
  });

  it('talep yoksa ortak kilit alınmadan mevcut 404 döner', async () => {
    for (const run of [
      (s: ExpenseRequestService) => s.recordPayment(TENANT, REQUEST, payment as never, 'actor-synthetic'),
      (s: ExpenseRequestService) => s.cancel(TENANT, REQUEST, 'sentetik gerekçe', 'actor-synthetic'),
    ]) {
      const { service, calls } = build({ probe: null, locked: null });
      await expect(run(service)).rejects.toMatchObject({ status: 404, message: 'Masraf talebi bulunamadı' });
      expect(calls.filter((c) => c.sql === SHARED_LOCK_SQL)).toHaveLength(0);
      expect(calls.filter((c) => c.kind === 'row-lock')).toHaveLength(0);
    }
  });
});
