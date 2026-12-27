import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, type ExpensePaymentCommand } from '@/lib/api';
import { clientAccountingApi } from '@/lib/api/client-accounting';

describe('Expense payment command transport identity', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); api.clearToken(); });

  // FINAL-R01 B18: `receive` ve `legacy-alias` satırları, çağıransız iki "alındı" sarmalayıcısıyla birlikte kaldırıldı
  // (`POST /expense-requests/:id/receive` ucu duruyor; yalnız web sarmalayıcıları silindi). `payment` satırı aynen kalır.
  it.each(['payment'] as const)('%s preserves caller key/date/payload across explicit retries', async route => {
    api.setToken('synthetic-token');
    const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data: { id: 'request', status: 'PARTIAL' } }) });
    vi.stubGlobal('fetch', fetch);
    const payment: ExpensePaymentCommand = { idempotencyKey: 'stable-command', amount: 60, paymentDate: '2026-10-01T10:30:00.000Z', method: 'BANK_TRANSFER', reference: 'bank-ref', notes: 'same notes' };
    const body = payment;
    const invoke = () => api.recordExpensePayment('request', payment);
    await invoke(); await invoke();
    expect(fetch).toHaveBeenCalledTimes(2);
    const [first, second] = fetch.mock.calls;
    expect(String(first[0])).toContain(`/api/expense-requests/request/${route}`);
    expect(first[1].method).toBe('POST');
    expect(first[1].headers.Authorization).toBe('Bearer synthetic-token');
    expect(JSON.parse(first[1].body)).toEqual(body);
    expect(second[1].body).toBe(first[1].body);
    expect(JSON.parse(second[1].body).paymentDate).toBe(payment.paymentDate);
    expect(JSON.parse(second[1].body).idempotencyKey).toBe(payment.idempotencyKey);
  });
});

// FINAL-R01 B18 — `lib/api.ts` içindeki 14 çağıransız masraf sarmalayıcısı kaldırıldı (üretim çağıranı 0; API uçları duruyor).
// Bu blok silinenlerin geri gelmediğini, korunması gerekenlerin (karara bağlı ve canlı sarmalayıcılar) yerinde olduğunu
// ve ad benzerliği taşıyan AYRI nesnenin (`clientAccountingApi.getExpenseSummary`) etkilenmediğini kilitler.
describe('FINAL-R01 B18 — çağıransız masraf sarmalayıcıları', () => {
  const client = api as unknown as Record<string, unknown>;

  it.each([
    'getExpenseRequests', 'updateExpenseRequest', 'receiveExpenseRequest', 'getExpenseRequestStats', 'markExpenseRequestAsReceived',
    'createOpeningExpenses', 'getExpenseSummary', 'getExpenseDetails', 'getGateSummary', 'getDueExpenseReminders',
    'getPendingExpenseTasks', 'getExpenseFinanceItems', 'getClientExpenseRequests', 'calculateExpensePreview',
  ])('kaldırıldı: api.%s yok', name => {
    expect(name in client).toBe(false);
    expect(client[name]).toBeUndefined();
  });

  it.each([
    // Çağıransız ama karara bağlı (F07 R03 K6; karar noktası bileşeni) — KORUNUR.
    'sendExpenseReminder', 'createExpenseOverdueTask', 'checkExpenseGate', 'canPerformUyapAction',
    // Canlı sarmalayıcılar ve işlem anahtarı yolları — KORUNUR.
    'getExpenseRequest', 'getExpenseRequestsByCase', 'createExpenseRequest', 'createExpenseRequestFromPackage', 'cancelExpenseRequest',
    'getExpensePaymentReversalOptions', 'requestExpensePaymentCorrection', 'createStageExpenses', 'recordExpensePayment', 'getActualExpenseSummary',
    'sendExpenseEmail', 'getExpenseThreeView', 'getExpenseThreeViewForCase', 'getCostPackages', 'getExpenseCatalog',
  ])('korundu: api.%s bir işlevdir', name => {
    expect(typeof client[name]).toBe('function');
  });

  it('karşı örnek: clientAccountingApi.getExpenseSummary AYRI nesnedir ve yerindedir', () => {
    expect(typeof clientAccountingApi.getExpenseSummary).toBe('function');
    expect(clientAccountingApi as unknown).not.toBe(api);
  });
});
