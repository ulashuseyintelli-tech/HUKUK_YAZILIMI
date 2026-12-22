import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import CaseDetailPage from '../page';
import { api } from '@/lib/api';

const cancellationSession = vi.hoisted(() => ({ role: 'ADMIN' }));
const deckProps = vi.hoisted(() => ({ last: null as null | { tasks?: Array<{ id: string; status?: string }>; muvekkilTalepleri?: Array<{ id: string }> } }));

/**
 * F07 R03 PR-5 — dosya sayfasının OperationDeck'e verdiği masraf görevleri / müvekkil talepleri (sayfa eşlemesi).
 *
 * Neden ayrı dosya: `case-detail-expense-row-status.spec.tsx` gerçek OperationDeck ile ölçer; deck zaten yalnız
 * `BEKLIYOR` görevi listelediği için sayfadaki iptal süzgeci o dosyada ölçülemiyordu (süzgeç silinince test yeşil
 * kalıyordu). Burada deck ikamedir ve sayfanın verdiği `tasks` / `muvekkilTalepleri` doğrudan okunur.
 *
 * Ölçülen katman: gerçek sayfa (jsdom); `api` ve OperationDeck ikamedir. Veriler sentetiktir.
 */
vi.mock('@/components/case-detail', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  OperationDeck: (props: { tasks?: Array<{ id: string; status?: string }>; muvekkilTalepleri?: Array<{ id: string }> }) => {
    deckProps.last = props;
    return <div data-testid="operation-deck-stub" />;
  },
}));

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <CaseDetailPage />
    </QueryClientProvider>,
  );
}

vi.mock('@/lib/api', () => {
  const registry: Record<string, ReturnType<typeof vi.fn>> = {};
  const handler: ProxyHandler<Record<string, unknown>> = {
    get(target, prop: string) {
      if (!(prop in registry)) registry[prop] = vi.fn().mockResolvedValue([]);
      return registry[prop];
    },
  };
  return { api: new Proxy({}, handler) };
});

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'case-1' }),
  useSearchParams: () => new URLSearchParams(''),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  usePathname: () => '/cases/case-1',
}));

vi.mock('next/link', () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));

vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ user: { id: 'u1', tenantId: 't1', role: cancellationSession.role }, loading: false }),
}));

const mocked = api as unknown as Record<string, ReturnType<typeof vi.fn>>;

const REAL_CASE = {
  id: 'case-1',
  fileNumber: '2026/1',
  principalAmount: 15000,
  debtors: [],
  caseClients: [],
  lawyers: [],
  claimItems: [],
};


const item = (id: string, status: string, finance: Record<string, unknown> = {}, task: Record<string, unknown> = {}, clientRequest: Record<string, unknown> = {}) => ({
  task: { id, title: `Görev ${id}`, description: 'Sentetik görev', status: 'BEKLIYOR', dueDate: null, priority: 'MEDIUM', ...task },
  finance: {
    id, totalAmount: 1000, date: '2026-08-05', description: `Talep ${id}`, status, paidAmount: 0, hasPaymentHistory: false, remainingAmount: 1000, items: [],
    currency: 'TRY', remaining: '1000.00', remainingNeedsReview: false, dueDate: null, pastDue: false, hasSendEvidence: false,
    lastEmailAttempt: null, reminderCount: 0, lastReminderAt: null, ...finance,
  },
  clientRequest: { id, content: `İstek ${id}`, amount: 1000, status: 'BEKLIYOR', createdAt: '2026-08-05T10:00:00.000Z', ...clientRequest },
});

function applyDefaults() {
  mocked.getCase.mockResolvedValue(REAL_CASE);
  mocked.getActualExpenseSummary.mockResolvedValue({ caseId: REAL_CASE.id, basis: 'TYPED_EXPENSE_ACTUAL', scope: 'CASE', exists: false, totals: [] });
  mocked.getCaseDebtors.mockResolvedValue({ summary: { total: 0, delivered: 0, pending: 0, returned: 0, danger: 0 }, items: [] });
  mocked.getAddressTasksForCase.mockResolvedValue({ tasks: [] });
  mocked.getAddressNotesForCase.mockResolvedValue({ notes: [] });
  mocked.getActiveCaseFeeAgreement.mockResolvedValue(null);
  mocked.getCaseDues.mockResolvedValue([]);
  mocked.getCaseCollections.mockResolvedValue([]);
  mocked.getCollectionDispositionsByCase.mockResolvedValue([]);
  mocked.getExpenseThreeViewForCase.mockResolvedValue([]);
  mocked.getCaseResponsibilityAt.mockResolvedValue({
    caseId: REAL_CASE.id, asOf: new Date().toISOString(),
    operationOwner: { type: 'NONE', id: null, confidence: 'EVENT_CONFIRMED' },
    legalResponsibleLawyer: { lawyerId: null, confidence: 'EVENT_CONFIRMED' }, horizon: {},
  });
  mocked.getCaseResponsibilityHistory.mockResolvedValue({ caseId: REAL_CASE.id, from: null, to: null, events: [], horizon: {} });
}

beforeEach(() => {
  cancellationSession.role = 'ADMIN';
  vi.clearAllMocks();
  deckProps.last = null;
  applyDefaults();
});
afterEach(() => cleanup());

describe('sayfa eşlemesi: iptal edilmiş masraf talebi deck\'e görev ya da müvekkil talebi olarak verilmez', () => {
  const rows = () => [
    item('exp-open', 'SENT'),
    item('exp-gone', 'CANCELLED', { totalAmount: 300, remaining: '300.00', remainingAmount: 300 }, { status: 'IPTAL' }, { status: 'IPTAL', amount: 300 }),
    item('exp-done', 'PAID', { paidAmount: 1000, remaining: '0.00', remainingAmount: 0 }, { status: 'YAPILDI' }, { status: 'TAMAMLANDI' }),
  ];

  it('tasks: yalnız açık talebin görevi verilir (iptal ve yapılmış görev verilmez)', async () => {
    mocked.getExpenseThreeViewForCase.mockResolvedValue(rows());
    renderPage();
    await waitFor(() => expect(deckProps.last?.tasks?.map((t) => t.id)).toContain('exp-open'));
    const ids = deckProps.last!.tasks!.map((t) => t.id);
    expect(ids).not.toContain('exp-gone');
    expect(ids).not.toContain('exp-done');
  });

  it('muvekkilTalepleri: iptal talep verilmez; açık ve tamamlanmış talep verilir', async () => {
    mocked.getExpenseThreeViewForCase.mockResolvedValue(rows());
    renderPage();
    await waitFor(() => expect(deckProps.last?.muvekkilTalepleri?.map((r) => r.id)).toContain('exp-open'));
    const ids = deckProps.last!.muvekkilTalepleri!.map((r) => r.id);
    expect(ids).not.toContain('exp-gone');
    expect(ids).toContain('exp-done');
  });
});
