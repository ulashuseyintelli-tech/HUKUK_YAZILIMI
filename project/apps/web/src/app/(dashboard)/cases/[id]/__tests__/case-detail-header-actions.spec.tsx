import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import CaseDetailPage from '../page';
import { api } from '@/lib/api';

vi.mock('@/lib/api', () => {
  const registry: Record<string, ReturnType<typeof vi.fn>> = {};
  return { api: new Proxy({}, { get(_target, prop: string) { return registry[prop] ??= vi.fn().mockResolvedValue([]); } }) };
});
vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'case-r03' }), useSearchParams: () => new URLSearchParams(''),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }), usePathname: () => '/cases/case-r03',
}));
vi.mock('next/link', () => ({ default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a> }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: { id: 'actor', tenantId: 'tenant-r03', role: 'USER' }, loading: false }) }));
// Unrelated calculation/intelligence panels use a separate HTTP client.
vi.mock('@/lib/api/client', () => ({ apiClient: { get: vi.fn(async (path: string) => ({ data: path.includes('/calculation-summary') ? null : [] })) } }));

/**
 * FINAL R03 2. bölüm — dosya ekranı başlığı:
 *  F08 K12: işlevsiz "Sil" ve "Paylaş" düğmeleri yok, öteki düğmeler yerinde;
 */
const mocked = api as unknown as Record<string, ReturnType<typeof vi.fn>>;
const unexpectedFetch = vi.fn(() => { throw new Error('Bu test gerçek ağ isteği yapmaz'); });
const alertSpy = vi.fn();
const caseBase = { id: 'case-r03', fileNumber: '2026/1', caseStatus: 'DERDEST', principalAmount: 0, debtors: [], lawyers: [], claimItems: [], caseClients: [] };
function renderPage() {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={cache}><CaseDetailPage /></QueryClientProvider>);
}
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', unexpectedFetch);
  vi.stubGlobal('alert', alertSpy);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mocked.getCaseDebtors.mockResolvedValue({ summary: { total: 0, delivered: 0, pending: 0, returned: 0, danger: 0 }, items: [] });
  mocked.getAddressTasksForCase.mockResolvedValue({ tasks: [] });
  mocked.getAddressNotesForCase.mockResolvedValue({ notes: [] });
  mocked.getActiveCaseFeeAgreement.mockResolvedValue(null);
  mocked.getCaseDues.mockResolvedValue([]); mocked.getCaseCollections.mockResolvedValue([]);
  mocked.getCollectionDispositionsByCase.mockResolvedValue([]); mocked.getExpenseThreeViewForCase.mockResolvedValue([]);
  mocked.getCases.mockResolvedValue({ data: [] });
  mocked.getCase.mockResolvedValue(caseBase);
  mocked.getCaseResponsibilityAt.mockResolvedValue({ caseId: caseBase.id, asOf: new Date().toISOString(), operationOwner: { type: 'NONE', id: null, confidence: 'EVENT_CONFIRMED' }, legalResponsibleLawyer: { lawyerId: null, confidence: 'EVENT_CONFIRMED' }, horizon: {} });
  mocked.getCaseResponsibilityHistory.mockResolvedValue({ caseId: caseBase.id, from: null, to: null, events: [], horizon: {} });
});
afterEach(() => {
  cleanup();
  expect(unexpectedFetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('F08 K12 — başlıkta işlevsiz düğme yok', () => {
  it('"Sil" ve "Paylaş" yoktur; öteki başlık düğmeleri yerindedir', async () => {
    renderPage();
    await screen.findByTitle('Yenile');
    expect(screen.queryByTitle('Sil')).toBeNull();
    expect(screen.queryByTitle('Paylaş')).toBeNull();
    for (const title of ['Ödeme Talimatı', 'Word İndir', 'PDF İndir', 'XML İndir', 'Düzenle']) expect(screen.getByTitle(title)).toBeTruthy();
  });
});
