import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdvanceMovementsSection } from '@/components/client-accounting/AdvanceMovementsSection';
import { OffsetDrawer } from '@/components/client-accounting/OffsetDrawer';
import { PayoutCreateModal } from '@/components/client-accounting/PayoutCreateModal';
import { ExpensePaymentAction } from '@/components/expense/ExpensePaymentAction';
import { ExpenseRequestModal } from '@/components/expense/ExpenseRequestModal';
import { api } from '@/lib/api';
import { apiClient } from '@/lib/api/client';
import { clientAccountingApi } from '@/lib/api/client-accounting';
import { clientOffsetApi } from '@/lib/api/client-offset';

/**
 * R06b Kontrol örneği — beş form aynı tutar kuralını kullanır: "100,00" ile "100.00" aynı tutarı gönderir; "1.234" tahmin
 * edilmez, neden yazılır ve istek gitmez; geçersiz giriş 0 sayılmaz. Yalnız ağ katmanı taklit edilir; veriler sentetiktir.
 */
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: { id: 'u1', tenantId: 't1', role: 'ADMIN' }, tenant: { id: 't1' } }) }));
vi.mock('@/lib/api', () => ({ api: {
  getExpenseRequest: vi.fn(), getExpenseThreeView: vi.fn(), recordExpensePayment: vi.fn(),
  getCostPackages: vi.fn(), getExpenseCatalog: vi.fn(), computeExpenseRequest: vi.fn(),
  createExpenseRequestFromPackage: vi.fn(), createExpenseRequest: vi.fn(), sendExpenseEmail: vi.fn(),
} }));

const mocked = api as unknown as Record<string, ReturnType<typeof vi.fn>>;
const AMBIGUOUS = /Binlik ayraç kullanmadan/;
const wrap = (ui: ReactNode) => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>{ui}</QueryClientProvider>,
);
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const type = (element: HTMLElement, value: string) => fireEvent.change(element, { target: { value } });

interface FormCase {
  label: string;
  open: () => Promise<void>;
  field: () => HTMLElement;
  /** Kapalı düğmeye basmak da istek göndermemelidir. */
  submit: () => Promise<void> | void;
  sent: () => unknown[];
}

let offsetPreview: ReturnType<typeof vi.spyOn>;
let payout: ReturnType<typeof vi.spyOn>;
let request: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  sessionStorage.clear();
  for (const fn of Object.values(mocked)) fn.mockReset();
  mocked.getExpenseRequest.mockResolvedValue({ id: 'expense', caseId: 'case-1', currency: 'TRY' });
  mocked.getExpenseThreeView.mockResolvedValue({ task: {}, clientRequest: {}, finance: { id: 'expense', totalAmount: 5000, paidAmount: 0, remainingAmount: 5000, payments: [] } });
  mocked.recordExpensePayment.mockResolvedValue({ id: 'expense', caseId: 'case-1', currency: 'TRY', status: 'PARTIAL', idempotentReplay: false });
  mocked.getCostPackages.mockResolvedValue([{ code: 'P1', name: 'Sentetik paket', items: [] }]);
  mocked.getExpenseCatalog.mockResolvedValue([]);
  mocked.computeExpenseRequest.mockResolvedValue({ items: [
    { itemCode: 'SABIT', label: 'Sabit Kalem', suggestedAmount: 600, finalAmount: 600, isEditable: false },
    { itemCode: 'ESNEK', label: 'Esnek Kalem', suggestedAmount: 15, finalAmount: 15, isEditable: true },
  ] });
  mocked.createExpenseRequest.mockResolvedValue({ id: 'talep-1' });
  mocked.createExpenseRequestFromPackage.mockResolvedValue({ id: 'talep-2' });
  vi.spyOn(window, 'alert').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  payout = vi.spyOn(clientAccountingApi, 'requestPayout').mockResolvedValue({ requested: true, approvalRequestId: 'o1', status: 'PENDING_APPROVAL' } as never);
  vi.spyOn(clientOffsetApi, 'getEligibility').mockResolvedValue({
    clientId: 'cl-1', currency: 'TRY', canApply: true,
    eligiblePayableBuckets: [{ payableCaseId: 'case-P', payableCaseClientId: 'cc-A', clientId: 'cl-1', currency: 'TRY', availableOutstanding: '10000', caseNumber: '2026/1', role: 'ALACAKLI' }],
    eligibleExpenseRequests: [{ expenseCaseId: 'case-E', expenseRequestId: 'er-1', clientId: 'cl-1', currency: 'TRY', unpaidAmount: '2000', caseNumber: '2026/2', requestStatus: 'PENDING' }],
  } as never);
  vi.spyOn(clientOffsetApi, 'list').mockResolvedValue([]);
  offsetPreview = vi.spyOn(clientOffsetApi, 'preview').mockResolvedValue({ payableBefore: '1', payableAfter: '1', expenseBefore: '1', expenseAfter: '1', netBefore: '1', netAfter: '1', maxAmount: '1', netUnchanged: true } as never);
  request = vi.spyOn(apiClient, 'request').mockImplementation(async (_path: string, options?: RequestInit) => (options?.method === 'POST' ? { ledgerId: 'yeni' } : {
    caseId: 'case-1', selectionRequired: false, canWrite: true, canPostActualExpense: true, clients: [{ id: 'a', name: 'Müvekkil A', linked: true }], rows: [],
  }) as never);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const openExpenseRequest = async (initialPackageCode?: string) => {
  render(<ExpenseRequestModal isOpen onClose={() => undefined} caseId="case-1" clientId="c1" targetClients={[{ clientId: 'c1', name: 'Müvekkil' }]}
    clientName="Müvekkil" caseFileNumber="2026/1" initialPackageCode={initialPackageCode} />);
  await waitFor(() => expect(mocked.getExpenseCatalog).toHaveBeenCalled());
};

const FORMS: FormCase[] = [
  {
    label: 'masraf ödemesi',
    open: async () => {
      render(<ExpensePaymentAction expenseId="expense" caseId="case-1" status="PENDING" />);
      click('Ödeme kaydet');
      type(await screen.findByLabelText('Masraf ödeme tarihi'), '2026-01-15');
    },
    field: () => screen.getByLabelText('Masraf ödeme tutarı'),
    submit: () => click('Ödeme kaydını onayla'),
    sent: () => mocked.recordExpensePayment.mock.calls.map(([, body]) => body.amount),
  },
  {
    label: 'masraf talebi (elle)',
    open: () => openExpenseRequest(),
    field: () => screen.getByLabelText('1. kalem tutarı'),
    submit: () => click('Oluştur'),
    sent: () => mocked.createExpenseRequest.mock.calls.map(([body]) => body.items[0].amount),
  },
  {
    label: 'masraf talebi (paket)',
    open: async () => { await openExpenseRequest('P1'); await screen.findByLabelText('Esnek Kalem tutarı'); },
    field: () => screen.getByLabelText('Esnek Kalem tutarı'),
    submit: () => click('Oluştur'),
    sent: () => mocked.createExpenseRequestFromPackage.mock.calls.map(([body]) => body.items[1].finalAmount),
  },
  {
    label: 'müvekkile ödeme',
    open: async () => { wrap(<PayoutCreateModal caseId="case-1" caseClientId="cc-1" currency="TRY" outstanding="5000" caseLabel="2026/1" onClose={() => undefined} onSuccess={() => undefined} />); },
    field: () => screen.getByPlaceholderText('0,00'),
    submit: () => { click('Devam'); const confirm = screen.queryByRole('button', { name: 'Onay Talebi Oluştur' }); if (confirm) fireEvent.click(confirm); },
    sent: () => payout.mock.calls.map((call: unknown[]) => (call[0] as { amount: string }).amount),
  },
  {
    label: 'mahsup',
    open: async () => {
      wrap(<OffsetDrawer clientId="cl-1" currency="TRY" isOpen onClose={() => undefined} />);
      await screen.findByRole('button', { name: 'Önizle' });
      const [payable, expense] = screen.getAllByRole('combobox');
      type(payable, 'cc-A'); type(expense, 'er-1');
    },
    field: () => screen.getByPlaceholderText('0,00'),
    submit: () => click('Önizle'),
    sent: () => offsetPreview.mock.calls.map((call: unknown[]) => (call[0] as { amount: string }).amount),
  },
  {
    label: 'gerçekleşen masraf',
    open: async () => {
      wrap(<AdvanceMovementsSection caseId="case-1" caseCurrency="TRY" account={{ exists: true, balance: '1000', currency: 'TRY' }} />);
      await waitFor(() => expect(screen.getByRole('button', { name: 'Hareket Ekle' })).not.toBeDisabled());
      click('Hareket Ekle');
      type(screen.getByLabelText('Hareket türü'), 'expense-actual');
    },
    field: () => screen.getByLabelText('Tutar (TRY)'),
    submit: () => click('Kaydet'),
    sent: () => request.mock.calls.filter((call: unknown[]) => (call[1] as RequestInit | undefined)?.method === 'POST')
      .map((call: unknown[]) => JSON.parse((call[1] as { body: string }).body).amount),
  },
];

describe.each(FORMS)('Tutar girişi — $label', (form) => {
  it.each(['100,00', '100.00'])('%s → 100', async (value) => {
    await form.open();
    type(form.field(), value);
    await form.submit();
    await waitFor(() => expect(form.sent().map(Number)).toEqual([100]));
  });

  it.each(['1.234', '1.234,56'])('ayracı belirsiz %s: neden yazılır, istek gitmez', async (value) => {
    await form.open();
    type(form.field(), value);
    await form.submit();
    expect(await screen.findByText(AMBIGUOUS)).toBeInTheDocument();
    expect(form.sent()).toEqual([]);
    expect(form.field()).toHaveValue(value); // yazılan silinmez, 0 olmaz
  });

  it('harfli giriş 0 sayılmaz: neden yazılır, istek gitmez', async () => {
    await form.open();
    type(form.field(), '12a');
    await form.submit();
    expect(await screen.findByText(/Geçerli bir tutar girin/)).toBeInTheDocument();
    expect(form.sent()).toEqual([]);
    expect(form.field()).toHaveValue('12a');
  });
});

describe('Masraf talebi toplamı', () => {
  it('geçersiz tutar toplamı 0 ya da eksik göstermez', async () => {
    await openExpenseRequest('P1');
    type(await screen.findByLabelText('Esnek Kalem tutarı'), '1.234');
    expect(screen.getByTestId('masraf-toplam-gosterilemez')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Oluştur' })).toBeDisabled();
  });

  it('paket kalemi boşaltılırsa sessizce 0 yazılmaz; açıkça yazılan 0 kabul edilir', async () => {
    await openExpenseRequest('P1');
    const field = await screen.findByLabelText('Esnek Kalem tutarı');
    type(field, '');
    expect(screen.getByText(/Tutar girin/)).toBeInTheDocument();
    click('Oluştur');
    expect(mocked.createExpenseRequestFromPackage).not.toHaveBeenCalled();
    type(field, '0');
    click('Oluştur');
    await waitFor(() => expect(mocked.createExpenseRequestFromPackage.mock.calls.map(([body]) => body.items[1])).toEqual([
      { itemCode: 'ESNEK', label: 'Esnek Kalem', suggestedAmount: 15, finalAmount: 0, wasOverridden: true },
    ]));
  });
});
