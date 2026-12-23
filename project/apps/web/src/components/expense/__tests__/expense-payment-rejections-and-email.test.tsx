import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExpensePaymentAction } from '../ExpensePaymentAction';
import { api } from '@/lib/api';

/**
 * F07 R03 PR-6 (§3.10, K13) — ödeme ret nedenleri ve e-posta sonucunun ödeme kaydından AYRI gösterimi.
 *
 * KUSUR (bu testler düzeltmeden önce kırmızıdır): ekran yalnız sunucunun ham metnini basıyordu (hesap yok / para birimi uyumsuz
 * ayrımı okunmuyordu) ve başarıda yalnız "Ödeme kaydı tamamlandı" diyordu; TRY dışı ödemede müvekkile e-posta gitmediği görünmüyordu.
 *
 * Katman: bileşen (vitest + jsdom). `api` sentetik ikamedir; hata gövdeleri sunucunun `{ code, message }` sözleşmesini taklit eder.
 */
const identity = vi.hoisted(() => ({ user: { id: 'actor', tenantId: 'tenant', role: 'ADMIN' }, tenant: { id: 'tenant' } }));
const keys = vi.hoisted(() => ({ issued: 0 }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => identity }));
vi.mock('@/lib/api', () => ({ api: { getExpenseRequest: vi.fn(), getExpenseThreeView: vi.fn(), recordExpensePayment: vi.fn() } }));
vi.mock('@/lib/idempotency-key', () => ({ createIdempotencyKey: vi.fn(() => `synthetic-key-${++keys.issued}`) }));

const conflict = (code: string, message: string) => Object.assign(new Error(message), { status: 409, body: { code, message } });
const source = (currency: string) => {
  vi.mocked(api.getExpenseRequest).mockResolvedValue({ id: 'expense', caseId: 'case-a', currency });
  vi.mocked(api.getExpenseThreeView).mockResolvedValue({ task: {}, clientRequest: {}, finance: { id: 'expense', totalAmount: 1000, paidAmount: 0, remainingAmount: 1000, payments: [] } });
};
const submit = async () => {
  render(<ExpensePaymentAction expenseId="expense" caseId="case-a" status="SENT" />);
  fireEvent.click(screen.getByRole('button', { name: 'Ödeme kaydet' }));
  fireEvent.change(await screen.findByLabelText('Masraf ödeme tutarı'), { target: { value: '150.00' } });
  fireEvent.change(screen.getByLabelText('Masraf ödeme tarihi'), { target: { value: '2031-03-09' } });
  fireEvent.click(screen.getByRole('button', { name: 'Ödeme kaydını onayla' }));
};

beforeEach(() => { sessionStorage.clear(); keys.issued = 0; });
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('Ödeme ekranı — 409 nedenleri', () => {
  it.each([
    ['EXPENSE_PAYMENT_ADVANCE_MISSING', /masraf avansı hesabı yok/],
    ['EXPENSE_PAYMENT_CURRENCY_MISMATCH', /avansı hesabı ile talebin para birimi farklı/],
    ['EXPENSE_PAYMENT_LAWYER_PAID_BLOCKED', /avukat karşılamış/],
    ['EXPENSE_PAYMENT_TASK_SCOPE_MISMATCH', /bağlı görev aynı büro ve dosyada bulunamadı/],
    ['EXPENSE_REMAINING_LOCK_TARGET_CHANGED', /müvekkili ya da para birimi işlem sırasında değişti/],
  ])('%s anlaşılır metinle gösterilir ve ödeme başarı sayılmaz', async (code, text) => {
    source('TRY');
    vi.mocked(api.recordExpensePayment).mockRejectedValue(conflict(code, 'sunucu ham metni'));
    await submit();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(text);
    expect(alert.textContent).toMatch(/Ödeme kaydedilmedi/);
    expect(alert.textContent).not.toContain('sunucu ham metni');
    expect(screen.queryByText(/Ödeme kaydı tamamlandı/)).toBeNull();
    expect(screen.queryByTestId('expense-payment-email')).toBeNull();
    expect(Object.keys(sessionStorage)).toEqual([]);
  });

  it('hesap yok ile para birimi uyumsuz AYRI metinlerdir', async () => {
    source('TRY');
    vi.mocked(api.recordExpensePayment).mockRejectedValue(conflict('EXPENSE_PAYMENT_ADVANCE_MISSING', 'x'));
    await submit();
    const missing = (await screen.findByRole('alert')).textContent;
    cleanup();
    vi.mocked(api.recordExpensePayment).mockRejectedValue(conflict('EXPENSE_PAYMENT_CURRENCY_MISMATCH', 'x'));
    await submit();
    const mismatch = (await screen.findByRole('alert')).textContent;
    expect(missing).not.toBe(mismatch);
  });

  it('tanınmayan kodda sunucunun kendi metni korunur', async () => {
    source('TRY');
    vi.mocked(api.recordExpensePayment).mockRejectedValue(conflict('SENTETIK_BILINMEYEN_KOD', 'Sunucunun açıklaması'));
    await submit();
    expect((await screen.findByRole('alert')).textContent).toContain('Sunucunun açıklaması');
  });
});

describe('Ödeme ekranı — avans hesabı (FINAL R03 K-EK-02)', () => {
  it.each(['TRY', 'USD'])('%s: hesabın ilk ödemeyle bu para biriminde açılacağını ve şartını söyler; var olan hesabı ön koşul göstermez', async (currency) => {
    source(currency);
    render(<ExpensePaymentAction expenseId="expense" caseId="case-a" status="SENT" />);
    fireEvent.click(screen.getByRole('button', { name: 'Ödeme kaydet' }));
    const note = (await screen.findByText(new RegExp(`Talep para birimi: ${currency}`))).textContent;
    expect(note).toMatch(/avans hesabı yoksa ilk ödemeyle bu para biriminde açılır/);
    expect(note).toMatch(/tek alacaklı/);
    expect(note).toMatch(/para birimi farklıysa ödeme kaydedilmez/);
    expect(note).not.toMatch(/hesabı gerekir/);
  });
});

describe('Ödeme ekranı — e-posta sonucu ödeme kaydından ayrıdır', () => {
  it('TRY dışı ödemede e-postanın atlandığı görünür; ödeme kaydı yine tamamlanmıştır', async () => {
    source('USD');
    vi.mocked(api.recordExpensePayment).mockResolvedValue({ id: 'expense', caseId: 'case-a', currency: 'USD', status: 'PARTIAL', idempotentReplay: false });
    await submit();
    const payment = await screen.findByText(/Ödeme kaydı tamamlandı/);
    const email = screen.getByTestId('expense-payment-email');
    expect(email).not.toBe(payment);
    expect(email.textContent).toMatch(/gönderilmedi/);
    expect(email.textContent).toContain('USD');
    expect(email.textContent).toMatch(/atlanır/);
    expect(payment.textContent).not.toMatch(/e-posta/i);
  });

  it('tam ödemeden sonra liste yenilenip talep PAID olunca ödeme ve e-posta sonucu ekranda kalır; eylem sunulmaz', async () => {
    source('USD');
    vi.mocked(api.recordExpensePayment).mockResolvedValue({ id: 'expense', caseId: 'case-a', currency: 'USD', status: 'PAID', idempotentReplay: false });
    const view = render(<ExpensePaymentAction expenseId="expense" caseId="case-a" status="SENT" />);
    fireEvent.click(screen.getByRole('button', { name: 'Ödeme kaydet' }));
    fireEvent.change(await screen.findByLabelText('Masraf ödeme tutarı'), { target: { value: '1000.00' } });
    fireEvent.change(screen.getByLabelText('Masraf ödeme tarihi'), { target: { value: '2031-03-09' } });
    fireEvent.click(screen.getByRole('button', { name: 'Ödeme kaydını onayla' }));
    await screen.findByText(/Ödeme kaydı tamamlandı/);
    view.rerender(<ExpensePaymentAction expenseId="expense" caseId="case-a" status="PAID" />);
    expect(screen.getByText(/Ödeme kaydı tamamlandı/)).toBeTruthy();
    expect(screen.getByTestId('expense-payment-email').textContent).toMatch(/atlanır/);
    expect(screen.queryByRole('button')).toBeNull();
    // Başka talebe geçilince eski sonuç taşınmaz.
    view.rerender(<ExpensePaymentAction expenseId="expense-b" caseId="case-a" status="PAID" />);
    expect(view.container.textContent).toBe('');
  });

  it('TRY ödemede e-posta gönderildi DENMEZ: sonuç bu ekrana bildirilmez', async () => {
    source('TRY');
    vi.mocked(api.recordExpensePayment).mockResolvedValue({ id: 'expense', caseId: 'case-a', currency: 'TRY', status: 'PARTIAL', idempotentReplay: false });
    await submit();
    await screen.findByText(/Ödeme kaydı tamamlandı/);
    const email = screen.getByTestId('expense-payment-email').textContent ?? '';
    expect(email).toMatch(/bildirilmez/);
    expect(email).not.toMatch(/atlanır/);
    expect(email).not.toMatch(/gönderildi\b/);
  });

  it('tekrar yanıtında yeni e-posta gönderilmediği yazılır', async () => {
    source('TRY');
    vi.mocked(api.recordExpensePayment).mockResolvedValue({ id: 'expense', caseId: 'case-a', currency: 'TRY', status: 'PARTIAL', idempotentReplay: true });
    await submit();
    await screen.findByText(/daha önce kaydedilmişti/);
    expect(screen.getByTestId('expense-payment-email').textContent).toMatch(/yeni e-posta gönderilmedi/);
  });
});
