import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import CaseDetailPage from '../page';
import { api } from '@/lib/api';

const cancellationSession = vi.hoisted(() => ({ role: 'ADMIN' }));

/**
 * F07 R03 PR-5 — dosya sayfası: masraf üç görünümünün (GET /expense-requests/case/:caseId/three-view) üç panele eşlenmesi.
 *
 * Kusur (ölçüldü): (1) sayfa sunucunun verdiği vade / kalan / son gönderim / para birimi alanlarını Finans satırına
 * taşımıyordu; (2) gecikmiş talepten türeyen görev `URGENT` önceliğiyle geliyor, öncelik rozeti bu değeri tanımadığı için
 * "Düşük" yazıyordu; (3) üç görünüm iptal edilmiş talebi de döndürünce iptal talebin görevi ve müvekkil talebi
 * "bekliyor" görünürdü.
 *
 * Ölçülen katman: gerçek sayfa + gerçek OperationDeck + gerçek satır bileşeni (jsdom); `api` ikamedir. Veriler sentetiktir.
 */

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


const norm = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim();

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
  applyDefaults();
});
afterEach(() => cleanup());

const openTasksTab = async () => fireEvent.click(await screen.findByRole('button', { name: /Yapılacaklar/ }));
const openFinanceTab = async () => fireEvent.click(await screen.findByRole('button', { name: /^Finans$/ }));
const openClientRequestsTab = async () => fireEvent.click(await screen.findByRole('button', { name: /Müvekkil Talepleri/ }));
const row = async (id: string) => {
  const rows = await screen.findAllByTestId('expense-request-row');
  const hit = rows.find((el) => el.getAttribute('data-expense-id') === id);
  if (!hit) throw new Error(`satır yok: ${id}`);
  return within(hit);
};

describe('Finans satırı — sunucunun verdiği vade / kalan / son gönderim / para birimi alanları satıra taşınır', () => {
  it('SENT + pastDue + ortak kalan 500 + gönderilemeyen son deneme: dört bilgi ayrı yazılır', async () => {
    mocked.getExpenseThreeViewForCase.mockResolvedValue([item('exp-1', 'SENT', {
      remaining: '500.00', remainingAmount: 500, dueDate: '2026-08-10T00:00:00.000Z', pastDue: true,
      lastEmailAttempt: { result: 'NOT_SENT', at: '2026-08-06T09:00:00.000Z', reasonCode: 'PAYMENT_IBAN_MISSING', message: 'Sentetik neden.' },
    })]);
    renderPage(); await openFinanceTab();
    const r = await row('exp-1');
    expect(norm(r.getByTestId('expense-row-status-badge').textContent)).toBe('Gönderildi');
    // F07 EK-4: gönderim kanıtı olmayan talepte (`hasSendEvidence: false`) vade uyarısı ayrı metinledir.
    expect(norm(r.getByTestId('expense-row-past-due').textContent)).toBe('Gönderilmedi; vadesi geçti');
    expect(norm(r.getByTestId('expense-row-remaining').textContent)).toBe('Kalan: 500 ₺');
    expect(r.getByTestId('expense-row-last-send').getAttribute('data-send-result')).toBe('NOT_SENT');
  });

  it('FINAL R03 B02-EK-1: dağıtıma ayrılan tutar kalanın yanında yazılır; kalan ayrılanın altına inince takılan dağıtım uyarısı çıkar', async () => {
    mocked.getExpenseThreeViewForCase.mockResolvedValue([
      item('exp-ayrilan', 'SENT', { reservedForDistribution: '300.00', distributionBlocked: false }),
      item('exp-takilan', 'PARTIAL', { paidAmount: 800, remaining: '200.00', remainingAmount: 200, reservedForDistribution: '300.00', distributionBlocked: true }),
      item('exp-yok', 'SENT', { reservedForDistribution: '0.00', distributionBlocked: false }),
    ]);
    renderPage(); await openFinanceTab();
    const [held, stuck, none] = [await row('exp-ayrilan'), await row('exp-takilan'), await row('exp-yok')];
    expect(norm(held.getByTestId('expense-row-reserved').textContent)).toBe('Dağıtıma ayrılan: 300 ₺');
    expect(held.queryByTestId('expense-row-distribution-blocked')).toBeNull();
    expect(norm(stuck.getByTestId('expense-row-remaining').textContent)).toBe('Kalan: 200 ₺');
    expect(norm(stuck.getByTestId('expense-row-reserved').textContent)).toBe('Dağıtıma ayrılan: 300 ₺');
    expect(stuck.getByTestId('expense-row-distribution-blocked').textContent).toMatch(/^Ayrılan tutar kalandan fazla: kalanı aşan dağıtım kesinleştirilemez\./);
    expect(none.queryByTestId('expense-row-reserved')).toBeNull();
  });

  it('USD talep: satır ve kart toplamı USD ile yazılır', async () => {
    mocked.getExpenseThreeViewForCase.mockResolvedValue([item('exp-usd', 'PARTIAL', { currency: 'USD', totalAmount: 250, paidAmount: 100, remaining: '150.00', remainingAmount: 150 })]);
    renderPage(); await openFinanceTab();
    const r = await row('exp-usd');
    expect(norm(r.getByTestId('expense-row-remaining').textContent)).toBe('Kalan: 150 USD');
    expect(norm(screen.getByTestId('finance-expense-request-total').textContent)).toBe('250 USD');
  });
});

describe('iptal edilmiş talep sunucudan gelir: Finans satırında "İptal"; bekleyen iş / bekleyen talep / kart toplamı değildir', () => {
  const rows = () => [
    item('exp-open', 'SENT'),
    item('exp-gone', 'CANCELLED', { totalAmount: 300, remaining: '300.00', remainingAmount: 300 }, { status: 'IPTAL' }, { status: 'IPTAL', amount: 300 }),
  ];

  it('Finans: iptal satırı "İptal" rozetiyle görünür; kart toplamına girmez', async () => {
    mocked.getExpenseThreeViewForCase.mockResolvedValue(rows());
    renderPage(); await openFinanceTab();
    expect(norm((await row('exp-gone')).getByTestId('expense-row-status-badge').textContent)).toBe('İptal');
    expect(norm(screen.getByTestId('finance-expense-request-total').textContent)).toBe('1.000 ₺');
  });

  it('Yapılacaklar: iptal talebin görevi listelenmez; açık talebin görevi listelenir', async () => {
    mocked.getExpenseThreeViewForCase.mockResolvedValue(rows());
    renderPage(); await openTasksTab();
    expect(await screen.findByText('Görev exp-open')).toBeTruthy();
    expect(screen.queryByText('Görev exp-gone')).toBeNull();
  });

  it('Müvekkil Talepleri: iptal talep bekleyen talep olarak listelenmez', async () => {
    mocked.getExpenseThreeViewForCase.mockResolvedValue(rows());
    renderPage(); await openClientRequestsTab();
    expect(await screen.findByText('İstek exp-open')).toBeTruthy();
    expect(screen.queryByText('İstek exp-gone')).toBeNull();
  });
});

describe('gecikmiş talepten türeyen görevin URGENT önceliği "Acil" görünür', () => {
  it('URGENT → "Acil" (önceden tanınmayan değer "Düşük" yazılıyordu); MEDIUM görev etkilenmez', async () => {
    mocked.getExpenseThreeViewForCase.mockResolvedValue([
      item('exp-late', 'OVERDUE', {}, { priority: 'URGENT' }),
      item('exp-normal', 'SENT', {}, { priority: 'MEDIUM' }),
    ]);
    renderPage(); await openTasksTab();
    const lateTitle = await screen.findByText('Görev exp-late');
    const normalTitle = screen.getByText('Görev exp-normal');
    // Görev satırı: başlıktan yukarı, diğer görevin başlığını içermeyen en geniş kapsayıcı.
    const taskRow = (title: HTMLElement, other: HTMLElement) => {
      let node = title;
      while (node.parentElement && !node.parentElement.contains(other)) node = node.parentElement;
      return norm(node.textContent);
    };
    const lateRow = taskRow(lateTitle, normalTitle);
    expect(lateRow).toContain('Acil');
    expect(lateRow).not.toContain('Düşük');
    const normalRow = taskRow(normalTitle, lateTitle);
    expect(normalRow).toContain('Normal');
    expect(normalRow).not.toContain('Acil');
  });
});
