import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExpensePaymentAction } from '../ExpensePaymentAction';
import { api } from '@/lib/api';

/**
 * F07 R03 PR-6 (§3.10) — ödeme ekranı: kalan, önceki ödemeler ve ikinci meşru kısmi ödeme.
 *
 * KUSUR (bu testler düzeltmeden önce kırmızıdır): ekran kalanı ve önceki ödemeleri göstermiyordu; başarılı kısmi kayıt "Ödeme
 * kaydet" düğmesini ve formu kapatıyordu; aynı tutar / tarihle ikinci ödeme birincinin işlem anahtarını yeniden gönderiyordu
 * (sunucu bunu tekrar sayar, yeni kayıt yazmaz).
 *
 * Katman: bileşen (vitest + jsdom). `api` bellek içi sentetik sunucu ikamesidir; gerçek ağ, veritabanı ya da e-posta yoktur.
 */
const identity = vi.hoisted(() => ({ user: { id: 'actor', tenantId: 'tenant', role: 'ADMIN' }, tenant: { id: 'tenant' } }));
const keys = vi.hoisted(() => ({ issued: 0 }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => identity }));
vi.mock('@/lib/api', () => ({ api: { getExpenseRequest: vi.fn(), getExpenseThreeView: vi.fn(), recordExpensePayment: vi.fn() } }));
vi.mock('@/lib/idempotency-key', () => ({ createIdempotencyKey: vi.fn(() => `synthetic-key-${++keys.issued}`) }));

type Row = { id: string; amount: number; date: string; method: string; reference?: string };

function fakeServer(total: number, seed: Row[] = []) {
  const payments: Row[] = [...seed];
  const byKey = new Map<string, Row>();
  const paid = () => payments.reduce((sum, row) => sum + row.amount, 0);
  vi.mocked(api.getExpenseRequest).mockImplementation(async () => ({ id: 'expense', caseId: 'case-a', currency: 'TRY' }));
  vi.mocked(api.getExpenseThreeView).mockImplementation(async () => ({
    task: {}, clientRequest: {},
    finance: { id: 'expense', totalAmount: total, paidAmount: paid(), remainingAmount: total - paid(), payments: payments.map((row) => ({ ...row })) },
  }));
  vi.mocked(api.recordExpensePayment).mockImplementation(async (_id, command) => {
    const replay = byKey.has(command.idempotencyKey);
    if (!replay) {
      const row = { id: `pay-${payments.length + 1}`, amount: command.amount, date: command.paymentDate, method: command.method, reference: command.reference || undefined };
      payments.push(row); byKey.set(command.idempotencyKey, row);
    }
    return { id: 'expense', caseId: 'case-a', currency: 'TRY', status: paid() >= total ? 'PAID' : 'PARTIAL', idempotentReplay: replay };
  });
  return { payments };
}

const open = async () => { fireEvent.click(screen.getByRole('button', { name: 'Ödeme kaydet' })); await screen.findByLabelText('Masraf ödeme tutarı'); };
const fill = (amount: string, date = '2031-03-09', reference = '') => {
  fireEvent.change(screen.getByLabelText('Masraf ödeme tutarı'), { target: { value: amount } });
  fireEvent.change(screen.getByLabelText('Masraf ödeme tarihi'), { target: { value: date } });
  fireEvent.change(screen.getByLabelText('Masraf ödeme referansı'), { target: { value: reference } });
};
const confirm = () => fireEvent.click(screen.getByRole('button', { name: 'Ödeme kaydını onayla' }));
const postedKeys = () => vi.mocked(api.recordExpensePayment).mock.calls.map(([, command]) => command.idempotencyKey);

beforeEach(() => { sessionStorage.clear(); keys.issued = 0; });
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('Ödeme ekranı — kalan, önceki ödemeler, ikinci kısmi ödeme', () => {
  it('açılışta sunucunun kalan değerini ve önceki ödemeleri gösterir', async () => {
    fakeServer(1000, [{ id: 'pay-seed', amount: 250.5, date: '2031-02-01T12:00:00.000Z', method: 'CASH', reference: 'SENTETIK-ONCEKI' }]);
    render(<ExpensePaymentAction expenseId="expense" caseId="case-a" status="PARTIAL" />);
    await open();
    const summary = await screen.findByTestId('expense-payment-remaining');
    expect(summary.textContent).toContain('749,50 TRY');
    expect(summary.textContent).toContain('1.000,00 TRY');
    expect(summary.textContent).toContain('250,50 TRY');
    const history = within(screen.getByRole('list', { name: 'Önceki ödemeler' })).getAllByRole('listitem');
    expect(history).toHaveLength(1);
    expect(history[0].textContent).toContain('01.02.2031');
    expect(history[0].textContent).toContain('250,50 TRY');
    expect(history[0].textContent).toContain('Nakit');
    expect(history[0].textContent).toContain('SENTETIK-ONCEKI');
    expect(api.recordExpensePayment).not.toHaveBeenCalled();
  });

  it('ödeme yokken bunu açıkça yazar; geçmiş okunamazsa ödeme engellenmez ama kalan uydurulmaz', async () => {
    fakeServer(1000);
    const view = render(<ExpensePaymentAction expenseId="expense" caseId="case-a" status="PENDING" />);
    await open();
    await screen.findByText('Kayıtlı ödeme yok.');
    view.unmount();
    vi.mocked(api.getExpenseThreeView).mockRejectedValue(Object.assign(new Error('okunamadı'), { status: 500 }));
    render(<ExpensePaymentAction expenseId="expense" caseId="case-a" status="PENDING" />);
    await open();
    await screen.findByText(/Kalan ve önceki ödemeler okunamadı/);
    expect(screen.queryByTestId('expense-payment-remaining')).toBeNull();
    expect((screen.getByRole('button', { name: 'Ödeme kaydını onayla' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('başarılı kısmi kayıttan sonra kalan ve geçmiş yeniden okunur; aynı tutarla ikinci ödeme YENİ anahtarla kaydedilir', async () => {
    const server = fakeServer(1000);
    const refresh = vi.fn();
    render(<ExpensePaymentAction expenseId="expense" caseId="case-a" status="PENDING" onRecorded={refresh} />);
    await open();
    fill('300.00'); confirm();
    await screen.findByText(/Ödeme kaydı tamamlandı/);
    await waitFor(() => expect(screen.getByTestId('expense-payment-remaining').textContent).toContain('700,00 TRY'));
    expect(within(screen.getByRole('list', { name: 'Önceki ödemeler' })).getAllByRole('listitem')).toHaveLength(1);
    expect(refresh).toHaveBeenCalledTimes(1);

    // Düğme ve form yeniden kullanılabilir; alanlar temizlenmiştir.
    expect((screen.getByRole('button', { name: 'Ödeme kaydet' }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByLabelText('Masraf ödeme tutarı') as HTMLInputElement).value).toBe('');
    expect((screen.getByLabelText('Masraf ödeme tutarı') as HTMLInputElement).disabled).toBe(false);

    // Aynı tutar, tarih, yöntem ve referansla AYRI ikinci ödeme.
    fill('300.00'); confirm();
    await waitFor(() => expect(api.recordExpensePayment).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId('expense-payment-remaining').textContent).toContain('400,00 TRY'));
    const [first, second] = postedKeys();
    expect(first).toBe('synthetic-key-1');
    expect(second).toBe('synthetic-key-2');
    expect(server.payments).toHaveLength(2);
    expect(within(screen.getByRole('list', { name: 'Önceki ödemeler' })).getAllByRole('listitem')).toHaveLength(2);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(Object.keys(sessionStorage)).toEqual([]);
  });

  it('sunucu "tekrar" bildirirse yeni kayıt oluşmadığını ayrı metinle söyler', async () => {
    fakeServer(1000);
    vi.mocked(api.recordExpensePayment).mockResolvedValue({ id: 'expense', caseId: 'case-a', currency: 'TRY', status: 'PARTIAL', idempotentReplay: true });
    const refresh = vi.fn();
    render(<ExpensePaymentAction expenseId="expense" caseId="case-a" status="PENDING" onRecorded={refresh} />);
    await open(); fill('120.00'); confirm();
    await screen.findByText(/daha önce kaydedilmişti; yeni ödeme kaydı oluşmadı/);
    expect(screen.queryByText(/Ödeme kaydı tamamlandı/)).toBeNull();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('talep tamamen ödendiğinde yeni ödeme sunulmaz', async () => {
    fakeServer(500);
    render(<ExpensePaymentAction expenseId="expense" caseId="case-a" status="PENDING" />);
    await open(); fill('500.00'); confirm();
    await screen.findByText(/Ödeme kaydı tamamlandı/);
    expect((screen.getByRole('button', { name: 'Ödeme kaydet' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByLabelText('Masraf ödeme tutarı')).toBeNull();
  });
});
