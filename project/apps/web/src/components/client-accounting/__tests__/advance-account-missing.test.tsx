import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BalanceWidget } from '@/components/expense/BalanceWidget';
import { api } from '@/lib/api';
import { clientAccountingApi, formatMoneyString } from '@/lib/api/client-accounting';
import { clientOffsetApi } from '@/lib/api/client-offset';
import { ClientCariNativeSummary } from '../ClientCariNativeSummary';
import { ClientCariView } from '../ClientCariView';

/**
 * B02-EK-4 — "avans hesabı yok" ile "bakiye sıfır" ayırt edilir. Hesap varlığını sunucu bildirir (`advanceAccountExists`);
 * ekran bunu tutardan çıkarmaz. Hesap yoksa "—" ve açıklama yazar; hesabı olanlarda ve alanı bildirmeyen (eski) sunucuda
 * gösterim değişmez.
 */
vi.mock('@/lib/api', () => ({ api: { getCaseBalance: vi.fn() } }));
vi.mock('../ClientMovementsTable', () => ({ ClientMovementsTable: () => <div /> }));
vi.mock('../ClientLevelStatementSection', () => ({ ClientLevelStatementSection: () => <div /> }));
vi.mock('../OffsetDrawer', () => ({ OffsetDrawer: () => null }));

const NO_ACCOUNT = 'TRY avans hesabı yok';
const zero = formatMoneyString('0', 'TRY');

const row = (caseNumber: string, advanceBalance: string, advanceAccountExists?: boolean) => ({
  caseId: caseNumber, caseNumber, executionFileNumber: null, role: 'ALACAKLI', currency: 'TRY',
  payableNet: '900', paidToClient: '10', expenseRequested: '20', expensePaid: '30', expenseUnpaid: '40', offsetPayableApplied: '0',
  offsetExpenseApplied: '0', debtorCollection: '50', pendingDistribution: '60', allocationHeld: '0', pendingDistributionExcludingHeld: '60',
  advanceBalance, needsReview: false, ...(advanceAccountExists === undefined ? {} : { advanceAccountExists }),
});
const group = (rows: ReturnType<typeof row>[], advanceBalance: string, advanceAccountExists?: boolean) => ({
  clientId: 'c1', currency: 'TRY',
  clientScoped: { payableNet: '900', paidToClient: '10', expenseRequested: '20', expensePaid: '30', expenseUnpaid: '40', offsetApplied: '0', offsettableNetPosition: '860' },
  caseScopedContext: {
    debtorCollection: '50', pendingDistribution: '60', allocationHeld: '0', pendingDistributionExcludingHeld: '60', advanceBalance,
    ...(advanceAccountExists === undefined ? {} : { advanceAccountExists }),
  },
  needsReview: false, caseBreakdown: rows,
});
const MIXED = () => group([row('2026/yok', '0', false), row('2026/sifir', '0', true), row('2026/dolu', '5000', true)], '5000', true);

beforeEach(() => {
  vi.spyOn(clientOffsetApi, 'getEligibility').mockResolvedValue(null as never);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function show(node: JSX.Element) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);
}

/** Sütun başlığına göre dosya satırındaki hücre. */
async function cellOf(caseNumber: string, header: string): Promise<HTMLElement> {
  const tr = (await screen.findByText(caseNumber)).closest('tr') as HTMLElement;
  const headers = within(tr.closest('table') as HTMLElement).getAllByRole('columnheader').map((th) => th.textContent);
  return within(tr).getAllByRole('cell')[headers.indexOf(header)];
}

const SCREENS = [
  ['Genel Cari (tek para birimi)', async (g: ReturnType<typeof group>) => {
    vi.spyOn(clientAccountingApi, 'getClientSummary').mockResolvedValue(g as never);
    show(<ClientCariView clientId="c1" currency="TRY" />);
    return (await screen.findByText('Masraf/Avans Bakiyesi')).closest('div.rounded-lg') as HTMLElement;
  }],
  ['Para birimine göre Genel Cari', async (g: ReturnType<typeof group>) => {
    vi.spyOn(clientAccountingApi, 'getClientSummaryByCurrency').mockResolvedValue({
      clientId: 'c1', asOf: '2026-12-23T10:00:00Z', source: 'LEGACY_PROJECTION', primarySwitchUnchanged: true, groups: [g],
    } as never);
    show(<ClientCariNativeSummary clientId="c1" />);
    return (await screen.findByText('Masraf/Avans Bakiyesi')).closest('div') as HTMLElement;
  }],
] as const;

describe.each(SCREENS)('%s — avans hesabı yok / bakiye sıfır', (_name, open) => {
  it('dosya satırı: hesap yoksa "—" ve açıklama; tutar yazmaz. Sıfır ve dolu hesap tutarını gösterir', async () => {
    await open(MIXED());
    const none = await cellOf('2026/yok', 'Masraf/Avans');
    expect(none).toHaveTextContent('—');
    expect(none).toHaveTextContent(NO_ACCOUNT);
    expect(none).not.toHaveTextContent(zero);
    expect((await cellOf('2026/sifir', 'Masraf/Avans')).textContent).toBe(zero);
    expect((await cellOf('2026/dolu', 'Masraf/Avans')).textContent).toBe(formatMoneyString('5000', 'TRY'));
  });

  it('dosya satırı: hesap yokluğu diğer tutarları değiştirmez', async () => {
    await open(MIXED());
    expect((await cellOf('2026/yok', 'Müv. Borç Net')).textContent).toBe(formatMoneyString('900', 'TRY'));
    expect((await cellOf('2026/yok', 'Dağıtım Bekleyen')).textContent).toBe(formatMoneyString('60', 'TRY'));
  });

  it('üst kart: hiçbir dosyada hesap yoksa "—" ve açıklama; tutar yazmaz', async () => {
    const card = await open(group([row('2026/yok', '0', false)], '0', false));
    expect(card).toHaveTextContent('—');
    expect(card).toHaveTextContent(NO_ACCOUNT);
    expect(card).not.toHaveTextContent(zero);
  });

  it('üst kart: hesap varsa toplam aynen; gerçek sıfır bakiye sıfır olarak kalır', async () => {
    const card = await open(group([row('2026/sifir', '0', true)], '0', true));
    expect(card).toHaveTextContent(zero);
    expect(card).not.toHaveTextContent(NO_ACCOUNT);
    cleanup();
    const mixed = await open(MIXED());
    expect(mixed).toHaveTextContent(formatMoneyString('5000', 'TRY'));
    expect(mixed).not.toHaveTextContent(NO_ACCOUNT);
  });

  it('S41: ortak dosyada kayıtlı avans, kullanılabilir tutar ve neden yazılır; sayı yoksa yalnız neden', async () => {
    const shared = (caseNumber: string, advanceShared: unknown) => ({ ...row(caseNumber, '5000', true), advanceShared });
    const value = group([
      shared('2026/ortak', { registered: '1000.00', available: '900.00', reason: 'Sentetik neden.' }),
      shared('2026/sinir', { registered: '5000.00', available: null, reason: 'Tutarı yazılmadı.' }),
      shared('2026/yok', { registered: null, available: null, reason: 'Hesaplanamadı.' }),
    ], '6000', true);
    const card = await open({ ...value, caseScopedContext: { ...value.caseScopedContext, advanceNote: 'Yalnız bu müvekkilin avansı.' } } as never);
    expect(card).toHaveTextContent('Yalnız bu müvekkilin avansı.');
    const tl = (v: string) => formatMoneyString(v, 'TRY');
    expect((await cellOf('2026/ortak', 'Masraf/Avans')).textContent).toBe(`Kayıtlı: ${tl('1000.00')}Kullanılabilir: ${tl('900.00')}. Sentetik neden.`);
    expect((await cellOf('2026/sinir', 'Masraf/Avans')).textContent).toBe(`Kayıtlı: ${tl('5000.00')}Tutarı yazılmadı.`);
    expect((await cellOf('2026/yok', 'Masraf/Avans')).textContent).toBe('—Hesaplanamadı.');
  });

  it('eski sunucu (alan yok): bugünkü gösterim; "hesap yok" iddia edilmez', async () => {
    const card = await open(group([row('2026/eski', '0')], '0'));
    expect(card).toHaveTextContent(zero);
    expect((await cellOf('2026/eski', 'Masraf/Avans')).textContent).toBe(zero);
    expect(screen.queryByText(NO_ACCOUNT)).toBeNull();
  });
});

describe('BalanceWidget — dosyanın avans hesabı yok', () => {
  const getCaseBalance = api.getCaseBalance as unknown as ReturnType<typeof vi.fn>;
  // Sunucu yanıtı: apps/api/src/modules/case-balance/case-balance.service.ts getBalance (satır yok).
  const MISSING = { exists: false, caseId: 'k1', balance: null, currency: null, lowThreshold: null, isLow: null, recentLedger: [] };
  const EMPTY = { exists: true, id: 'b1', caseId: 'k1', balance: 0, lowThreshold: 500, isLow: true, recentLedger: [] };
  // Gövdeli yazım: beforeEach bir işlev döndürürse vitest onu temizlik işlevi sayıp çağırır (taklit işlevin kendisi).
  beforeEach(() => { getCaseBalance.mockReset(); });

  it.each([false, true])('hata değil: "—" ve açıklama; tutar, eşik, "bakiye düşük" ve talep çağrısı yok (compact=%s)', async (compact) => {
    getCaseBalance.mockResolvedValue(MISSING);
    const { container } = render(<BalanceWidget caseId="k1" compact={compact} onCreateExpenseRequest={vi.fn()} />);
    expect(await screen.findByText('Avans hesabı yok')).toBeInTheDocument();
    expect(container).toHaveTextContent('—');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(container).not.toHaveTextContent(/₺|Eşik|Bakiye düşük|Masraf Talebi Oluştur/);
  });

  it('hesap açılınca yenileme gerçek bakiyeyi gösterir; gerçek sıfır bakiye "hesap yok" sayılmaz', async () => {
    getCaseBalance.mockResolvedValueOnce(MISSING).mockResolvedValue(EMPTY);
    render(<BalanceWidget caseId="k1" />);
    await screen.findByText('Avans hesabı yok');
    fireEvent.click(screen.getByRole('button', { name: 'Yenile' }));
    expect(await screen.findByText('0 ₺')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText('Avans hesabı yok')).toBeNull());
    expect(screen.getByText('Bakiye düşük')).toBeInTheDocument();
  });

  it('hesap yok bilgisinden sonra okuma hata verirse eski bilgi kalmaz; hata görünür', async () => {
    getCaseBalance.mockResolvedValueOnce(MISSING).mockRejectedValue(new Error('network down'));
    render(<BalanceWidget caseId="k1" />);
    await screen.findByText('Avans hesabı yok');
    fireEvent.click(screen.getByRole('button', { name: 'Yenile' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByText('Avans hesabı yok')).toBeNull();
  });
});
