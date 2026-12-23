import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '@/lib/api';
import { apiClient } from '@/lib/api/client';
import { readExpensePaymentHistory, type ExpensePaymentHistory } from '@/lib/api/expense-payment';
import { ExpensePaymentAction } from '../ExpensePaymentAction';
import { ExpenseRequestRow, type ExpenseRequestRowItem } from '../ExpenseRequestRow';
import { ReimbursableExpenseSelect, type ReimbursableExpenseCandidate } from '../ReimbursableExpenseSelect';
import { expenseReservationNote } from '../expense-reservation-note';

/**
 * FINAL R03 B02-EK-1 — kalanın yanında dağıtıma ayrılan tutar ve kesinleştirilemeyen dağıtım uyarısı.
 *
 * Önce: kesinleşmemiş bir tahsilat dağıtımı talebin kalanını ayırmış olsa da ekranlar yalnız "Kalan" yazıyordu; ödeme girilince
 * dağıtımın takıldığı hiçbir yerde görünmüyordu.
 * Şimdi: iki sayı yan yana yazılır; ödeme serbest kalır; ayrılan kalanı aşınca neden ve ne yapılacağı söylenir.
 *
 * Katman: bileşen (vitest + jsdom). `api`, `apiClient` ve ödeme geçmişi okuması sentetik ikamedir; gerçek ağ / veritabanı yoktur.
 */
const identity = vi.hoisted(() => ({ user: { id: 'actor', tenantId: 'tenant', role: 'ADMIN' }, tenant: { id: 'tenant' } }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => identity }));
vi.mock('@/lib/api', () => ({ api: { getExpenseRequest: vi.fn(), getExpenseThreeView: vi.fn(), recordExpensePayment: vi.fn() } }));
vi.mock('@/lib/api/client', () => ({ apiClient: { get: vi.fn() } }));
vi.mock('@/lib/api/expense-payment', async (original) => ({ ...(await original<typeof import('@/lib/api/expense-payment')>()), readExpensePaymentHistory: vi.fn() }));
vi.mock('@/lib/idempotency-key', () => ({ createIdempotencyKey: vi.fn(() => 'synthetic-key-new') }));

const norm = (value: string | null | undefined) => (value ?? '').replace(/\s+/g, ' ').trim();
const lira = (value: number) => `${value} TL`;
const EXCEEDS = 'Ayrılan tutar kalandan fazla: kalanı aşan dağıtım kesinleştirilemez. Onay bekliyorsa dağıtımı reddedin ya da geri çekin; onaylandıysa fazla ödemeyi ya da mahsubu ters çevirin veya tahsilatı iptal edin.';
const CANCELLED = 'Talep iptal edilmiş: ayrılan tutarı taşıyan dağıtım kesinleştirilemez. Onay bekliyorsa dağıtımı reddedin ya da geri çekin; onaylandıysa tahsilatı iptal edin.';

beforeEach(() => { sessionStorage.clear(); });
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('ayrılan tutar bilgisi — tek kural', () => {
  it('ayrılan varsa tutarı yazılır; takılma yoksa uyarı yoktur', () => {
    expect(expenseReservationNote({ status: 'SENT', reservedForDistribution: '300.00', distributionBlocked: false }, lira))
      .toEqual({ reserved: 'Dağıtıma ayrılan: 300 TL', warning: null });
  });

  it('sunucu takılma bildirdiyse neden ve ne yapılacağı yazılır; iptal edilmiş talepte ters çevirme önerilmez', () => {
    expect(expenseReservationNote({ status: 'PAID', reservedForDistribution: '300.00', distributionBlocked: true }, lira)?.warning).toBe(EXCEEDS);
    expect(expenseReservationNote({ status: 'CANCELLED', reservedForDistribution: '300.00', distributionBlocked: true }, lira)?.warning).toBe(CANCELLED);
  });

  it.each([undefined, '', '0.00', 'bozuk'])('ayrılan %s: bilgi verilmez', (reservedForDistribution) => {
    expect(expenseReservationNote({ status: 'SENT', reservedForDistribution, distributionBlocked: true }, lira)).toBeNull();
  });
});

describe('dosya ekranı satırı', () => {
  const item = (extra: Partial<ExpenseRequestRowItem> = {}): ExpenseRequestRowItem => ({
    id: 'r1', amount: 1000, date: '2031-01-05', description: 'Sentetik talep', currency: 'TRY', paidAmount: 0, remaining: '1000.00', remainingNeedsReview: false, ...extra,
  });
  const text = (id: string) => { const node = screen.queryByTestId(id); return node && norm(node.textContent); };

  it('kalan ile ayrılan iki ayrı sayıdır: ayrılan kalandan düşülmez', () => {
    render(<ExpenseRequestRow item={item({ reservedForDistribution: '300.00', distributionBlocked: false })} status="SENT" />);
    expect([text('expense-row-remaining'), text('expense-row-reserved'), text('expense-row-distribution-blocked')])
      .toEqual(['Kalan: 1.000 ₺', 'Dağıtıma ayrılan: 300 ₺', null]);
  });

  it('ödemeyle kalan ayrılanın altına düşünce uyarı görünür; talep tamamen ödenmiş olsa da', () => {
    render(<ExpenseRequestRow item={item({ paidAmount: 800, remaining: '200.00', reservedForDistribution: '300.00', distributionBlocked: true })} status="PARTIAL" />);
    expect([text('expense-row-remaining'), text('expense-row-reserved'), text('expense-row-distribution-blocked')]).toEqual(['Kalan: 200 ₺', 'Dağıtıma ayrılan: 300 ₺', EXCEEDS]);
    cleanup();
    render(<ExpenseRequestRow item={item({ paidAmount: 1000, remaining: '0.00', reservedForDistribution: '300.00', distributionBlocked: true })} status="PAID" />);
    expect([text('expense-row-reserved'), text('expense-row-distribution-blocked')]).toEqual(['Dağıtıma ayrılan: 300 ₺', EXCEEDS]);
  });

  it('iptal edilmiş talebe ayrılmış tutar (eski kayıt) da görünür', () => {
    render(<ExpenseRequestRow item={item({ reservedForDistribution: '300.00', distributionBlocked: true })} status="CANCELLED" />);
    expect([text('expense-row-remaining'), text('expense-row-reserved'), text('expense-row-distribution-blocked')]).toEqual([null, 'Dağıtıma ayrılan: 300 ₺', CANCELLED]);
  });

  it('dövizli talep kendi para birimiyle yazılır', () => {
    render(<ExpenseRequestRow item={item({ currency: 'USD', reservedForDistribution: '300.00', distributionBlocked: false })} status="SENT" />);
    expect(text('expense-row-reserved')).toBe('Dağıtıma ayrılan: 300 USD');
  });

  it('ayrılan yoksa ve eski yanıtta satır eskisi gibidir', () => {
    for (const extra of [{ reservedForDistribution: '0.00', distributionBlocked: false }, {}]) {
      render(<ExpenseRequestRow item={item(extra)} status="SENT" />);
      expect([text('expense-row-reserved'), text('expense-row-distribution-blocked')]).toEqual([null, null]);
      cleanup();
    }
  });
});

describe('ödeme ekranı', () => {
  const serve = (extra: Record<string, unknown>) => {
    vi.mocked(api.getExpenseRequest).mockResolvedValue({ id: 'expense', caseId: 'case-a', currency: 'TRY' } as never);
    vi.mocked(readExpensePaymentHistory).mockResolvedValue({
      totalAmount: 1000, paidAmount: 0, remainingAmount: 1000, commonRemaining: 1000, remainingNeedsReview: false, payments: [], listExceedsPaid: false, ...extra,
    } as ExpensePaymentHistory);
  };
  const open = async () => { fireEvent.click(screen.getByRole('button', { name: 'Ödeme kaydet' })); await screen.findByLabelText('Masraf ödeme tutarı'); };
  const text = (id: string) => { const node = screen.queryByTestId(id); return node && norm(node.textContent); };

  it('iki sayı birlikte yazılır, ödemenin dağıtıma etkisi önceden söylenir ve ödeme serbest kalır', async () => {
    serve({ reservedForDistribution: '300.00', distributionBlocked: false });
    vi.mocked(api.recordExpensePayment).mockResolvedValue({ id: 'expense', caseId: 'case-a', currency: 'TRY', status: 'PAID', idempotentReplay: false } as never);
    render(<ExpensePaymentAction expenseId="expense" caseId="case-a" status="SENT" />);
    await open();
    expect(text('expense-payment-remaining')).toContain('Kalan: 1.000,00 TRY');
    expect(text('expense-payment-reserved'))
      .toBe('Dağıtıma ayrılan: 300,00 TRY. Ödeme engellenmez; kalanı bu tutarın altına düşüren ödemeden sonra dağıtım kesinleştirilemez.');
    expect(text('expense-payment-distribution-blocked')).toBeNull();

    fireEvent.change(screen.getByLabelText('Masraf ödeme tutarı'), { target: { value: '1000' } });
    fireEvent.change(screen.getByLabelText('Masraf ödeme tarihi'), { target: { value: '2031-02-01' } });
    fireEvent.click(screen.getByRole('button', { name: 'Ödeme kaydını onayla' }));
    expect((await screen.findByRole('status')).textContent).toContain('Ödeme kaydı tamamlandı');
    expect(api.recordExpensePayment).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.recordExpensePayment).mock.calls[0][1]).toMatchObject({ amount: 1000 });
  });

  it('dağıtım takılmışsa neden ve ne yapılacağı yazılır', async () => {
    serve({ paidAmount: 800, remainingAmount: 200, commonRemaining: 200, reservedForDistribution: '300.00', distributionBlocked: true });
    render(<ExpensePaymentAction expenseId="expense" caseId="case-a" status="PARTIAL" />);
    await open();
    expect([text('expense-payment-reserved'), text('expense-payment-distribution-blocked')]).toEqual(['Dağıtıma ayrılan: 300,00 TRY.', EXCEEDS]);
  });

  it('ayrılan yoksa ve sunucu alanı vermediyse ekran eskisi gibidir', async () => {
    for (const extra of [{ reservedForDistribution: '0.00', distributionBlocked: false }, {}]) {
      serve(extra);
      render(<ExpensePaymentAction expenseId="expense" caseId="case-a" status="SENT" />);
      await open();
      expect([text('expense-payment-reserved'), text('expense-payment-distribution-blocked')]).toEqual([null, null]);
      cleanup();
    }
  });
});

describe('masraf iadesi seçicisi', () => {
  const candidate = (extra: Partial<ReimbursableExpenseCandidate> = {}): ReimbursableExpenseCandidate => ({
    expenseRequestId: 'e1', description: 'Sentetik talep', stageCode: null, clientId: 'cl1', clientName: 'Sentetik Müvekkil', currency: 'TRY', totalAmount: '1000', remaining: '700', createdAt: '2031-01-05T00:00:00.000Z', ...extra,
  });
  const option = async (row: ReimbursableExpenseCandidate) => {
    vi.mocked(apiClient.get).mockResolvedValue({ data: [row] } as never);
    render(<ReimbursableExpenseSelect caseId="case-a" currency="TRY" value="" onChange={vi.fn()} />);
    return norm((await screen.findByRole('option', { name: /Sentetik talep/ })).textContent);
  };

  it('ayrılan varsa kalan, ayrılan ve bağlanabilir tutar ayrı yazılır', async () => {
    expect(await option(candidate({ commonRemaining: '1000.00', reservedForDistribution: '300.00' })))
      .toBe('Sentetik talep · Sentetik Müvekkil — kalan 1.000 ₺, dağıtıma ayrılan 300 ₺, bağlanabilir 700 ₺');
  });

  it('ayrılan yoksa ve eski yanıtta metin eskisi gibidir', async () => {
    expect(await option(candidate({ remaining: '1000', commonRemaining: '1000.00', reservedForDistribution: '0.00' }))).toBe('Sentetik talep · Sentetik Müvekkil — kalan 1000 TRY');
    cleanup();
    expect(await option(candidate())).toBe('Sentetik talep · Sentetik Müvekkil — kalan 700 TRY');
  });
});
