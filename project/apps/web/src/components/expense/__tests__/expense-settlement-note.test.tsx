import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '@/lib/api';
import { ExpensePaymentAction } from '../ExpensePaymentAction';
import { ExpenseRequestRow, type ExpenseRequestRowItem } from '../ExpenseRequestRow';
import { expenseSettlementNote } from '../expense-settlement-note';

/**
 * FINAL R03 B02-EK-3 (= K-EK-05) — kalanı mahsup ya da masraf iadesiyle biten talep.
 *
 * Önce: böyle bir talep satırda "Kısmi" / "Gönderildi" rozetiyle ve yalnız "Kalan: 0 ₺" ile duruyordu; neden kapandığı
 * hiçbir yerde yazmıyordu, ödeme ekranı da yeni ödeme yazılamayacağını söylemiyordu.
 * Şimdi: rozet (kayıtlı durum) aynı kalır; "kalan yok" bilgisi ve hangi tutarın mahsup / iade ile kapandığı ayrıca yazılır.
 * "Ödendi" yalnız doğrudan ödenen tutar için kullanılır.
 *
 * Katman: bileşen (vitest + jsdom). `api` sentetik ikamedir; gerçek ağ / veritabanı yoktur.
 */
const identity = vi.hoisted(() => ({ user: { id: 'actor', tenantId: 'tenant', role: 'ADMIN' }, tenant: { id: 'tenant' } }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => identity }));
vi.mock('@/lib/api', () => ({ api: { getExpenseRequest: vi.fn(), getExpenseThreeView: vi.fn(), recordExpensePayment: vi.fn() } }));
vi.mock('@/lib/idempotency-key', () => ({ createIdempotencyKey: vi.fn(() => 'synthetic-key-new') }));

const norm = (value: string | null | undefined) => (value ?? '').replace(/\s+/g, ' ').trim();
const lira = (value: number) => `${value} TL`;

beforeEach(() => { sessionStorage.clear(); });
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('kapanış bilgisi — tek kural', () => {
  const partial = { status: 'PARTIAL', totalAmount: 1000, paidAmount: 500, remaining: 0 };

  it('kalan 0 ve ödenen toplamdan küçük: ödenen ile mahsup / iade ile kapanan ayrı yazılır', () => {
    expect(expenseSettlementNote(partial, lira)).toBe('Kalan yok — 500 TL ödendi, 500 TL mahsup / iade ile kapandı');
  });

  it('hiç ödeme yoksa "ödendi" sözcüğü kullanılmaz', () => {
    expect(expenseSettlementNote({ ...partial, status: 'SENT', paidAmount: 0 }, lira)).toBe('Kalan yok — 1000 TL mahsup / iade ile kapandı');
  });

  it.each(['PENDING', 'SENT', 'REMINDED', 'PARTIAL', 'OVERDUE'])('açık durum %s: bilgi verilir', status => {
    expect(expenseSettlementNote({ ...partial, status }, lira)).not.toBeNull();
  });

  it.each(['PAID', 'CANCELLED', 'LAWYER_PAID', 'RECEIVED', undefined])('açık olmayan durum %s: bilgi verilmez', status => {
    expect(expenseSettlementNote({ ...partial, status }, lira)).toBeNull();
  });

  it('kalan varken, kalan bilinmiyorken ya da tamamı ödenmişken bilgi verilmez', () => {
    expect(expenseSettlementNote({ ...partial, remaining: 0.01 }, lira)).toBeNull();
    expect(expenseSettlementNote({ ...partial, remaining: null }, lira)).toBeNull();
    expect(expenseSettlementNote({ ...partial, paidAmount: 1000 }, lira)).toBeNull();
  });

  it('kuruşlu tutar ondalık artığı taşımaz', () => {
    expect(expenseSettlementNote({ status: 'PARTIAL', totalAmount: 0.3, paidAmount: 0.1, remaining: 0 }, lira)).toBe('Kalan yok — 0.1 TL ödendi, 0.2 TL mahsup / iade ile kapandı');
  });
});

describe('dosya ekranı satırı', () => {
  const item = (extra: Partial<ExpenseRequestRowItem> = {}): ExpenseRequestRowItem => ({
    id: 'r1', amount: 1000, date: '2031-01-05', description: 'Sentetik talep', currency: 'TRY', paidAmount: 500, remaining: '0.00', remainingNeedsReview: false, ...extra,
  });
  const note = () => screen.queryByTestId('expense-row-settlement');

  it('rozet kayıtlı durumda kalır ("Kısmi"); kapanış bilgisi ayrı satırdadır', () => {
    render(<ExpenseRequestRow item={item()} status="PARTIAL" />);
    expect(screen.getByTestId('expense-row-status-badge').textContent).toBe('Kısmi');
    expect(norm(screen.getByTestId('expense-row-remaining').textContent)).toBe('Kalan: 0 ₺');
    expect(norm(note()?.textContent)).toBe('Kalan yok — 500 ₺ ödendi, 500 ₺ mahsup / iade ile kapandı');
  });

  it('yalnız mahsup / iade ile kapanan talep hiçbir yerde "ödendi" yazmaz', () => {
    render(<ExpenseRequestRow item={item({ paidAmount: 0 })} status="SENT" />);
    expect(norm(note()?.textContent)).toBe('Kalan yok — 1.000 ₺ mahsup / iade ile kapandı');
    expect(screen.getByTestId('expense-request-row').textContent).not.toMatch(/ödendi/i);
  });

  it('dövizli talep kendi para birimiyle yazılır', () => {
    render(<ExpenseRequestRow item={item({ currency: 'USD' })} status="PARTIAL" />);
    expect(norm(note()?.textContent)).toBe('Kalan yok — 500 USD ödendi, 500 USD mahsup / iade ile kapandı');
  });

  it('kalan varken, iptal edilmişken, tamamı ödenmişken ve eski yanıtta bilgi yazılmaz', () => {
    const cases: Array<[Partial<ExpenseRequestRowItem>, string]> = [
      [{ remaining: '200.00' }, 'PARTIAL'], [{ paidAmount: 0 }, 'CANCELLED'], [{ paidAmount: 1000 }, 'PAID'], [{ remaining: undefined }, 'PARTIAL'],
    ];
    for (const [extra, status] of cases) {
      render(<ExpenseRequestRow item={item(extra)} status={status} />);
      expect(note()).toBeNull();
      cleanup();
    }
  });
});

describe('ödeme ekranı', () => {
  const serve = (finance: Record<string, unknown>) => {
    vi.mocked(api.getExpenseRequest).mockResolvedValue({ id: 'expense', caseId: 'case-a', currency: 'TRY' } as never);
    vi.mocked(api.getExpenseThreeView).mockResolvedValue({ task: {}, clientRequest: {}, finance: {
      id: 'expense', totalAmount: 1000, paidAmount: 500, remainingAmount: 0, remaining: '0.00', remainingNeedsReview: false, payments: [], ...finance } } as never);
  };
  const open = async () => { fireEvent.click(screen.getByRole('button', { name: 'Ödeme kaydet' })); await screen.findByLabelText('Masraf ödeme tutarı'); };

  it('kalan 0: nasıl kapandığı ve yeni ödeme kaydedilemeyeceği yazılır; sunucunun reddi aynen gösterilir', async () => {
    serve({});
    const message = 'Ödeme tutarı kalan tutarı aşıyor. Kalan: 0.00 TRY';
    vi.mocked(api.recordExpensePayment).mockRejectedValue(Object.assign(new Error(message), { status: 400, body: { message } }));
    render(<ExpensePaymentAction expenseId="expense" caseId="case-a" status="PARTIAL" />);
    await open();
    expect(norm(screen.getByTestId('expense-payment-settlement').textContent))
      .toBe('Kalan yok — 500,00 TRY ödendi, 500,00 TRY mahsup / iade ile kapandı. Yeni ödeme kaydedilemez.');
    fireEvent.change(screen.getByLabelText('Masraf ödeme tutarı'), { target: { value: '1' } });
    fireEvent.change(screen.getByLabelText('Masraf ödeme tarihi'), { target: { value: '2031-02-01' } });
    fireEvent.click(screen.getByRole('button', { name: 'Ödeme kaydını onayla' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Ödeme tutarı kalan tutarı aşıyor');
  });

  it('kalan varken ve sunucu ortak kalanı vermediyse bilgi yazılmaz', async () => {
    serve({ remaining: '200.00', remainingAmount: 200 });
    render(<ExpensePaymentAction expenseId="expense" caseId="case-a" status="PARTIAL" />);
    await open();
    expect(screen.queryByTestId('expense-payment-settlement')).toBeNull();
    cleanup();
    serve({ remaining: undefined });
    render(<ExpensePaymentAction expenseId="expense" caseId="case-a" status="PARTIAL" />);
    await open();
    expect(screen.queryByTestId('expense-payment-settlement')).toBeNull();
  });
});
