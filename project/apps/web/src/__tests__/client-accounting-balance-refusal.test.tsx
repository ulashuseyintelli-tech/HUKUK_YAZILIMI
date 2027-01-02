/**
 * Y-76: dosyanın masraflarını göremeyen kullanıcıda avans bakiyesi kartı sunucunun yazdığı NEDENİ gösterir; tutar ya da "hesap yok"
 * göstermez ve öteki kartlar çalışır. Neden gelmeyen hatada kartın kendi metni kalır.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import ClientAccountingPage from '@/app/(dashboard)/clients/[clientId]/accounting/page';
import { clientAccountingApi, formatMoneyString } from '@/lib/api/client-accounting';

vi.mock('next/navigation', () => ({ useParams: () => ({ clientId: 'c1' }), useSearchParams: () => new URLSearchParams({ caseId: 'case-1' }), usePathname: () => '/clients/c1/accounting', useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock('@/components/client-accounting/PayoutCreateModal', () => ({ PayoutCreateModal: () => 'ödeme penceresi' }));
vi.mock('@/components/client-accounting/PendingPayoutRequests', () => ({ PendingPayoutRequests: () => null }));
vi.mock('@/components/client-accounting/AdvanceMovementsSection', () => ({ AdvanceMovementsSection: () => null })); // kendi ret metni kendi testinde
vi.mock('@/components/client-accounting/HeldClientMessagesSection', () => ({ HeldClientMessagesSection: () => null })); // kendi testinde
vi.mock('@/components/client-accounting/CaseReceiptsSection', () => ({ CaseReceiptsSection: () => null })); // kendi testinde
vi.mock('@/components/client-accounting/StatementSection', () => ({ StatementSection: () => null }));
vi.mock('@/components/client-accounting/ClientCariView', () => ({ ClientCariView: () => null }));
vi.mock('@/components/client-accounting/AccountingTable', () => ({ AccountingTable: () => null }));
vi.mock('@/components/client-accounting/FinancialStatementPanel', () => ({ FinancialStatementPanel: () => null }));

const REASON = 'Bu dosyadaki tüm masrafları görme yetkiniz olmadığı için masraf avansı bakiyesi ve hareketleri gösterilemiyor. Gerekiyorsa büro yöneticinizden masraf görüntüleme izni isteyin.';
const body = { statusCode: 403, code: 'EXPENSE_VIEW_SCOPE_CASE_BALANCE', message: REASON };
const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });

const show = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ClientAccountingPage />
    </QueryClientProvider>,
  );

describe('Y-76 — avans bakiyesi kartında ret nedeni', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    vi.spyOn(clientAccountingApi, 'getCases').mockResolvedValue([{ caseId: 'case-1', caseClientId: 'cc-1', role: 'ALACAKLI', caseNumber: 'case-1', executionFileNumber: null, currency: 'TRY', caseOpenedAt: null }]);
    vi.spyOn(clientAccountingApi, 'getOutstanding').mockResolvedValue({ currency: 'TRY', outstanding: '300' } as never);
    vi.spyOn(clientAccountingApi, 'getExpenseSummary').mockResolvedValue({ totalRequested: 1000, totalPaid: 200, expenseUnpaid: '800', expenseUnpaidCurrency: 'TRY' } as never);
    vi.spyOn(clientAccountingApi, 'getDebtorCollectionTotal').mockResolvedValue(0);
    vi.spyOn(clientAccountingApi, 'listPayouts').mockResolvedValue({ items: [], total: 0, page: 1, limit: 20 });
    fetchMock = vi.fn(); // bakiye okuması gerçek istemciden geçer: sunucu gövdesi hataya nasıl taşınıyorsa öyle ölçülür
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('403: neden görünür; bakiye ve "hesap yok" görünmez; öteki kartlar durur', async () => {
    fetchMock.mockImplementation(async () => json(403, body));
    show();
    expect(await screen.findByText(REASON)).toBeInTheDocument();
    expect(fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => !url.endsWith('/cases/case-1/balance?clientId=c1'))).toEqual([]);
    expect(screen.queryByText('Yüklenemedi.')).toBeNull();
    expect(screen.queryByText(/hesabı yok/i)).toBeNull();
    expect(await screen.findByText(formatMoneyString('300', 'TRY'))).toBeInTheDocument();
  });

  it('soru 17: müvekkil mali izni yoksa bütün kartlar ve ödeme listesi nedeni yazar; tutar ve "kayıtlı ödeme yok" görünmez', async () => {
    const message = 'Bu kayıttaki müvekkil mali bilgilerinin tamamını görme izniniz yok.';
    const denied = Object.assign(new Error('403'), { status: 403, body: { code: 'CLIENT_FINANCE_SCOPE_DENIED', message } });
    for (const read of ['getOutstanding', 'getExpenseSummary', 'listPayouts'] as const) vi.spyOn(clientAccountingApi, read).mockRejectedValue(denied);
    fetchMock.mockImplementation(async () => json(403, denied.body));
    show();
    await vi.waitFor(() => expect(screen.getAllByText(message)).toHaveLength(5));
    expect(screen.queryByText(/kayıtlı ödeme yok/)).toBeNull();
    expect(screen.queryByText('Yüklenemedi.')).toBeNull();
  });

  it('soru 17: mali izni olmayan kişide ödeme talebi düğmesi pasiftir ve nedeni düğmeye bağlıdır; pencere açılmaz', async () => {
    const message = 'Bu kayıttaki müvekkil mali bilgilerinin tamamını görme izniniz yok.';
    const denied = Object.assign(new Error('403'), { status: 403, body: { code: 'CLIENT_FINANCE_SCOPE_DENIED', message } });
    vi.spyOn(clientAccountingApi, 'getOutstanding').mockRejectedValue(denied);
    fetchMock.mockImplementation(async () => json(403, denied.body));
    show();
    const button = await screen.findByRole('button', { name: /Ödeme Talebi Oluştur/ });
    await vi.waitFor(() => expect(button).toHaveAccessibleDescription(message)); // okuma sürerken de pasiftir; neden yanıtla gelir
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(screen.queryByText('ödeme penceresi')).toBeNull();
  });

  it('soru 51 (B): tutarı görebilen ama ödeme talebi açamayan kişide düğme pasiftir, neden sunucudan gelir ve tutar görünür', async () => {
    const reason = 'Müvekkile ödeme talebini yalnız ortak ya da yönetici konumundaki avukat açar.';
    vi.spyOn(clientAccountingApi, 'getOutstanding').mockResolvedValue({ currency: 'TRY', outstanding: '300', payoutRequestDenied: reason } as never);
    fetchMock.mockImplementation(async () => json(403, body));
    show();
    expect(await screen.findByText(formatMoneyString('300', 'TRY'))).toBeInTheDocument();
    const button = screen.getByRole('button', { name: /Ödeme Talebi Oluştur/ });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(reason);
    fireEvent.click(button);
    expect(screen.queryByText('ödeme penceresi')).toBeNull();
  });

  it.each([
    ['izinli kişide', null],
    ['geçici hatada (izin reddi değil)', Object.assign(new Error('500'), { status: 500, body: { message: 'Internal server error' } })],
  ])('ödeme talebi düğmesi %s açık kalır', async (_ad, failure) => {
    fetchMock.mockImplementation(async () => json(403, body));
    if (failure) vi.spyOn(clientAccountingApi, 'getOutstanding').mockRejectedValue(failure);
    show();
    await screen.findByText(failure ? 'Yüklenemedi.' : formatMoneyString('300', 'TRY'));
    const button = screen.getByRole('button', { name: /Ödeme Talebi Oluştur/ });
    expect(button).toBeEnabled();
    expect(button).not.toHaveAttribute('aria-describedby');
    fireEvent.click(button);
    expect(await screen.findByText('ödeme penceresi')).toBeInTheDocument();
  });

  it('sunucu dosya döndürmezse "dosya bulunmuyor" denmez: görünmeyen dosya olabileceği ve görevli olmak gerektiği yazar', async () => {
    // Sunucu gerçekten dosyası olmayan ile görülemeyen dosyada aynı boş listeyi verir; ekran da ikisini ayırmaz.
    vi.spyOn(clientAccountingApi, 'getCases').mockResolvedValue([]);
    show();
    expect(await screen.findByText('Bu müvekkilin muhasebesi için görebildiğiniz dosya yok. Dosyası varsa görmek için o dosyada görevli olmanız gerekir.')).toBeInTheDocument();
    expect(screen.queryByText(/bulunmuyor/)).toBeNull();
  });

  it('yanıt gelmezse kartın kendi metni kalır', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    show();
    expect(await screen.findByText('Yüklenemedi.')).toBeInTheDocument();
  });
});
