import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatMoneyString } from '@/lib/api/client-accounting';
import { clientOffsetApi } from '@/lib/api/client-offset';
import { OffsetStatusBadge } from '../ClientCariView';
import { OffsetDrawer } from '../OffsetDrawer';

/**
 * F07 R03 K8 / K-EK-22 — mahsup seçicisi yalnız mahsuba açık masrafı listeler. Listelenmeyen ödenmemiş masraf "yok" gibi
 * gösterilmez: sayısı, dosyası, tutarı ve sunucunun bildirdiği nedeni yazar. Kural sunucudadır; arayüz neden üretmez.
 */
vi.mock('@/lib/api/client-offset', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/client-offset')>();
  return { ...actual, clientOffsetApi: { getEligibility: vi.fn(), preview: vi.fn(), create: vi.fn(), reverse: vi.fn(), list: vi.fn(), detail: vi.fn() } };
});
const api = clientOffsetApi as unknown as Record<string, ReturnType<typeof vi.fn>>;

// Sunucu metinleri: apps/api/src/modules/client-settlement/client-offset.service.ts (offsetExpenseBlock).
const WAITING = 'Bu masrafın dağıtım kararı henüz verilmedi; mahsup yalnız dağıtım onayı verilmiş masrafa uygulanır. Önce masraf talebinin dağıtım kararını onaylatın.';
const REJECTED = 'Bu masraf için dağıtım onayı reddedildi; mahsup yalnız dağıtım onayı verilmiş masrafa uygulanır. Dağıtım onayı verilmiş başka bir masraf seçin.';
const LAWYER_PAID = 'Avukatın karşıladığı masraf talebine mahsup uygulanamaz. Mahsup için başka bir masraf seçin.';
const RECEIVED = 'Bu masraf talebinde eski "alındı" kaydı var; mahsup uygulanamaz. Mahsup için başka bir masraf seçin.';
const BUCKET = { payableCaseId: 'case-P', payableCaseClientId: 'cc-A', clientId: 'cl-1', currency: 'TRY', availableOutstanding: '10000', caseNumber: '2026/1', role: 'ALACAKLI' };
const EXPENSE = { expenseCaseId: 'case-E', expenseRequestId: 'er-ok', clientId: 'cl-1', currency: 'TRY', unpaidAmount: '2000', caseNumber: '2026/2', requestStatus: 'SENT' };
const blocked = (over: Record<string, unknown> = {}) => ({
  ...EXPENSE, expenseRequestId: 'er-kapali', caseNumber: '2026/3', unpaidAmount: '750', blockedCode: 'OFFSET_EXPENSE_NOT_APPROVED', blockedReason: WAITING, ...over,
});
const elig = (over: Record<string, unknown> = {}) =>
  ({ clientId: 'cl-1', currency: 'TRY', canApply: true, eligiblePayableBuckets: [BUCKET], eligibleExpenseRequests: [], ...over }) as never;

async function openDrawer(eligibility: never) {
  api.getEligibility.mockResolvedValue(eligibility);
  api.list.mockResolvedValue([]);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <OffsetDrawer clientId="cl-1" currency="TRY" isOpen onClose={vi.fn()} />
    </QueryClientProvider>,
  );
  await screen.findByText('Masraf Borcu (ödenmemiş)');
  return screen.getAllByRole('combobox')[1] as HTMLSelectElement;
}
const optionValues = (select: HTMLSelectElement) => Array.from(select.options).map((o) => o.value);

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe('OffsetDrawer — mahsuba kapalı masraflar', () => {
  it('yalnız onaysız masraf varsa seçici boştur; "masraf yok" denmez, sayı + dosya + tutar + neden yazar', async () => {
    const select = await openDrawer(elig({ offsetBlockedExpenseRequests: [blocked()] }));
    expect(optionValues(select)).toEqual(['']);
    expect(screen.queryByText('Ödenmemiş masraf yok.')).toBeNull();
    const note = screen.getByRole('note', { name: 'Listelenmeyen masraflar' });
    expect(note).toHaveTextContent('1 ödenmemiş masraf mahsuba kapalı olduğu için listelenmedi');
    expect(note).toHaveTextContent('2026/3');
    expect(note).toHaveTextContent(formatMoneyString('750', 'TRY'));
    expect(note).toHaveTextContent(WAITING);
  });

  it('açık ve kapalı masraf birlikteyse seçici yalnız açık olanı sunar; aynı neden bir kez yazılır', async () => {
    const select = await openDrawer(
      elig({
        eligibleExpenseRequests: [EXPENSE],
        offsetBlockedExpenseRequests: [blocked(), blocked({ expenseRequestId: 'er-2', caseNumber: '2026/4' }), blocked({ expenseRequestId: 'er-3', caseNumber: '2026/5', blockedReason: REJECTED })],
      }),
    );
    expect(optionValues(select)).toEqual(['', 'er-ok']);
    const note = screen.getByRole('note', { name: 'Listelenmeyen masraflar' });
    expect(note).toHaveTextContent('3 ödenmemiş masraf mahsuba kapalı olduğu için listelenmedi');
    const items = within(note).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent('2026/3');
    expect(items[0]).toHaveTextContent('2026/4');
    expect(items[0]).toHaveTextContent(WAITING);
    expect(items[1]).toHaveTextContent('2026/5');
    expect(items[1]).toHaveTextContent(REJECTED);
  });

  it('kapalı masraf yoksa ya da sunucu alanı bildirmiyorsa not çıkmaz; boş seçici kısa metinle anlatılır', async () => {
    await openDrawer(elig({ offsetBlockedExpenseRequests: [] }));
    expect(screen.getByText('Mahsup edilebilecek ödenmemiş masraf yok.')).toBeInTheDocument();
    expect(screen.queryByRole('note', { name: 'Listelenmeyen masraflar' })).toBeNull();
    cleanup();
    await openDrawer(elig());
    expect(screen.queryByRole('note', { name: 'Listelenmeyen masraflar' })).toBeNull();
  });

  it.each([
    ['OFFSET_EXPENSE_NOT_APPROVED', WAITING],
    ['OFFSET_EXPENSE_NOT_APPROVED', REJECTED],
    ['OFFSET_EXPENSE_LAWYER_PAID_BLOCKED', LAWYER_PAID],
    ['OFFSET_EXPENSE_LEGACY_RECEIPT_BLOCKED', RECEIVED],
  ])('önizlemede sunucunun 409 nedeni aynen gösterilir; "Uygula" açılmaz ve mahsup gönderilmez (%s, %#)', async (code, message) => {
    api.preview.mockRejectedValue({ status: 409, body: { code, message } });
    const select = await openDrawer(elig({ eligibleExpenseRequests: [EXPENSE] }));
    fireEvent.change(screen.getAllByRole('combobox')[0], { target: { value: 'cc-A' } });
    fireEvent.change(select, { target: { value: 'er-ok' } });
    fireEvent.change(screen.getByPlaceholderText('0,00'), { target: { value: '100' } });
    fireEvent.click(screen.getByRole('button', { name: /^Önizle$/ }));
    await waitFor(() => expect(screen.getByText(message)).toBeInTheDocument());
    expect(screen.getByRole('button', { name: /^Uygula$/ })).toBeDisabled();
    expect(api.create).not.toHaveBeenCalled();
  });
});

describe('OffsetStatusBadge — ödenmemiş masraf mahsuba kapalıyken', () => {
  it('"Masraf Borcu Yok" demez; masrafın kapalı olduğunu ve nedenin nerede yazdığını söyler', () => {
    render(<OffsetStatusBadge loading={false} elig={elig({ offsetBlockedExpenseRequests: [blocked()] })} />);
    expect(screen.queryByText('Masraf Borcu Yok')).toBeNull();
    expect(screen.getByText('Masraf Mahsuba Kapalı').getAttribute('title')).toMatch(/Mahsup panelinde/);
  });

  it('alacak kaynağı da yoksa ipucu ödenmemiş masrafı yok saymaz', () => {
    render(<OffsetStatusBadge loading={false} elig={elig({ eligiblePayableBuckets: [], offsetBlockedExpenseRequests: [blocked()] })} />);
    const badge = screen.getByText('Uygun Kalem Yok');
    expect(badge.getAttribute('title')).toMatch(/mahsuba kapalı/);
    expect(badge.getAttribute('title')).not.toMatch(/ne de ödenmemiş masraf/);
  });

  it('kapalı masraf bildirilmediyse bugünkü etiketler aynen kalır', () => {
    render(<OffsetStatusBadge loading={false} elig={elig({ offsetBlockedExpenseRequests: [] })} />);
    expect(screen.getByText('Masraf Borcu Yok')).toBeInTheDocument();
  });
});
