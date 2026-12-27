/**
 * Y-76: dosyanın masraflarını göremeyen kullanıcıda avans bakiyesi kartı sunucunun yazdığı NEDENİ gösterir; tutar ya da "hesap yok"
 * göstermez ve öteki kartlar çalışır. Neden gelmeyen hatada kartın kendi metni kalır.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import ClientAccountingPage from '@/app/(dashboard)/clients/[clientId]/accounting/page';
import { clientAccountingApi, formatMoneyString } from '@/lib/api/client-accounting';

vi.mock('next/navigation', () => ({ useParams: () => ({ clientId: 'c1' }), useSearchParams: () => new URLSearchParams({ caseId: 'case-1' }), usePathname: () => '/clients/c1/accounting', useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock('@/components/client-accounting/PayoutCreateModal', () => ({ PayoutCreateModal: () => null }));
vi.mock('@/components/client-accounting/PendingPayoutRequests', () => ({ PendingPayoutRequests: () => null }));
vi.mock('@/components/client-accounting/AdvanceMovementsSection', () => ({ AdvanceMovementsSection: () => null })); // kendi ret metni kendi testinde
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

  it('yanıt gelmezse kartın kendi metni kalır', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    show();
    expect(await screen.findByText('Yüklenemedi.')).toBeInTheDocument();
  });
});
