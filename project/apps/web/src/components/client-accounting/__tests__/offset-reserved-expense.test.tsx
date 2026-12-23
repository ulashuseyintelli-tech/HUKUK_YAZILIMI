import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatMoneyString } from '@/lib/api/client-accounting';
import { clientOffsetApi } from '@/lib/api/client-offset';
import { OffsetDrawer } from '../OffsetDrawer';

/**
 * FINAL R03 B02-EK-1 — mahsup seçicisi kalanın yanında, kesinleşmemiş dağıtıma ayrılan tutarı da yazar (dosya satırı ve ödeme
 * ekranındaki iki sayının aynısı). Ayrılan tutar mahsubu sınırlamaz; dağıtımın kesinleştirilemeyeceği seçimden sonra söylenir.
 */
vi.mock('@/lib/api/client-offset', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/client-offset')>();
  return { ...actual, clientOffsetApi: { getEligibility: vi.fn(), preview: vi.fn(), create: vi.fn(), reverse: vi.fn(), list: vi.fn(), detail: vi.fn() } };
});
const api = clientOffsetApi as unknown as Record<string, ReturnType<typeof vi.fn>>;
const BUCKET = { payableCaseId: 'case-P', payableCaseClientId: 'cc-A', clientId: 'cl-1', currency: 'TRY', availableOutstanding: '10000', caseNumber: '2026/1', role: 'ALACAKLI' };
const expense = (id: string, over: Record<string, unknown> = {}) => ({
  expenseCaseId: 'case-E', expenseRequestId: id, clientId: 'cl-1', currency: 'TRY', unpaidAmount: '1000', caseNumber: `2026/${id}`, requestStatus: 'SENT', ...over,
});

async function openDrawer(...rows: object[]) {
  api.getEligibility.mockResolvedValue({ clientId: 'cl-1', currency: 'TRY', canApply: true, eligiblePayableBuckets: [BUCKET], eligibleExpenseRequests: rows });
  api.list.mockResolvedValue([]);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>
      <OffsetDrawer clientId="cl-1" currency="TRY" isOpen onClose={vi.fn()} />
    </QueryClientProvider>,
  );
  await screen.findByText('Masraf Borcu (ödenmemiş)');
  return screen.getAllByRole('combobox')[1] as HTMLSelectElement;
}
const label = (select: HTMLSelectElement, id: string) => Array.from(select.options).find((option) => option.value === id)!.textContent;

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe('OffsetDrawer — dağıtıma ayrılan tutar', () => {
  it('seçenekte kalan ve ayrılan ayrı yazılır; ayrılan yoksa ya da alan yoksa satır eski biçimindedir', async () => {
    const select = await openDrawer(expense('1', { reservedForDistribution: '300.00' }), expense('2', { reservedForDistribution: '0.00' }), expense('3'));
    const plain = (id: string) => `2026/${id} · ${formatMoneyString('1000', 'TRY')} (SENT)`;
    expect(label(select, '1')).toBe(`2026/1 · ${formatMoneyString('1000', 'TRY')}, dağıtıma ayrılan ${formatMoneyString('300', 'TRY')} (SENT)`);
    expect([label(select, '2'), label(select, '3')]).toEqual([plain('2'), plain('3')]);
  });

  it('ayrılanı olan masraf seçilince dağıtımın takılacağı söylenir; mahsup engellenmez', async () => {
    const select = await openDrawer(expense('1', { reservedForDistribution: '300.00' }), expense('2', { reservedForDistribution: '0.00' }));
    expect(screen.queryByTestId('offset-expense-reserved')).toBeNull();
    fireEvent.change(select, { target: { value: '1' } });
    expect(screen.getByTestId('offset-expense-reserved')).toHaveTextContent(
      `Dağıtıma ayrılan: ${formatMoneyString('300', 'TRY')}. Mahsup engellenmez; kalanı bu tutarın altına düşüren mahsuptan sonra dağıtım kesinleştirilemez.`,
    );
    fireEvent.change(screen.getAllByRole('combobox')[0], { target: { value: 'cc-A' } });
    fireEvent.change(screen.getByPlaceholderText('0,00'), { target: { value: '1000' } });
    expect(screen.getByRole('button', { name: 'Önizle' })).not.toBeDisabled();
    fireEvent.change(select, { target: { value: '2' } });
    expect(screen.queryByTestId('offset-expense-reserved')).toBeNull();
  });
});
