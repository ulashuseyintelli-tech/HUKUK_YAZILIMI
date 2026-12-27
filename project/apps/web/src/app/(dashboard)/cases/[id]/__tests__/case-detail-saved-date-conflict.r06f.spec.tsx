import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import CaseDetailPage from '../page';
import { api } from '@/lib/api';

/**
 * R06f — borçlu kartı kaydedilince dosya sayfası baştan yüklenir ve çekmece yeniden kurulur; tebliğ tarihi çelişkisini bildiren kayıt
 * iletisi bu yüklemede kaybolmamalıdır (gerçek tarayıcıda kaybolduğu ölçüldü). Çekmece gerçek, yalnız içindeki paneller taklittir.
 */
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api');
  const registry: Record<string, ReturnType<typeof vi.fn>> = {};
  return { ...actual, api: new Proxy({}, { get: (_target, prop: string) => (registry[prop] ??= vi.fn().mockResolvedValue([])) }) };
});
vi.mock('@/components/debtor/AddressListSection', () => ({ AddressListSection: () => null }));
vi.mock('@/components/debtor/NotificationChainPanel', () => ({ NotificationChainPanel: () => null }));
vi.mock('@/components/debtor/AssetQueryPanel', () => ({ AssetQueryPanel: () => null }));
vi.mock('@/components/debtor/DebtorLedgerBalanceCard', () => ({ DebtorLedgerBalanceCard: () => null }));
vi.mock('@/components/debtor/modals/ServiceUpdateModal', () => ({
  ServiceUpdateModal: ({ onSubmit }: { onSubmit: (data: object) => Promise<void> }) => (
    <button type="button" onClick={() => void onSubmit({ status: 'DELIVERED', deliveredAt: '2026-12-14' })}>sentetik kaydet</button>
  ),
}));
vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'case-1' }), useSearchParams: () => new URLSearchParams(''),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }), usePathname: () => '/cases/case-1',
}));
vi.mock('next/link', () => ({ default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a> }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: { id: 'u1', tenantId: 't1', role: 'ADMIN' }, loading: false }) }));

const mocked = api as unknown as Record<string, ReturnType<typeof vi.fn>>;
const TEXT = 'Tebliğ tarihi iki kayıtta farklı: borçlu kartında 14.12.2026, tebligat kaydında 15.12.2026.';
const CONFLICT = { cardDay: '2026-12-14', tebligatDay: '2026-12-15', tebligatId: 't1', text: TEXT };
const debtor = (over: object = {}) => ({
  id: 'd1', caseDebtorId: 'cd1', displayName: 'Sentetik Borçlu', personType: 'REAL', role: 'ASIL_BORCLU', lifecycleStatus: 'ACTIVE', serviceStatus: 'DELIVERED',
  serviceLabel: 'Tebliğ Edildi', assets: { vehicle: 'UNKNOWN', realEstate: 'UNKNOWN', bank: 'UNKNOWN', sgkWage: 'UNKNOWN' }, alertCount: 0, alertLevel: 'NONE', issues: [],
  addresses: [], service: { status: 'DELIVERED', deliveredAt: '2026-12-14T00:00:00.000Z' }, riskFlags: [], quickNote: '', ...over,
});
const row = async () => (await screen.findAllByText('Sentetik Borçlu')).map((el) => el.closest('[role="button"]')).find(Boolean) as HTMLElement;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('testte ağ kapalı')));
  mocked.getCase.mockResolvedValue({ id: 'case-1', fileNumber: '2026/1', debtors: [], caseClients: [], lawyers: [], claimItems: [] });
  mocked.getCaseDebtors.mockResolvedValue({ summary: { total: 1, delivered: 1, pending: 0, returned: 0, danger: 0 }, items: [debtor()] });
  mocked.getCaseDebtorDetail.mockResolvedValue(debtor());
  mocked.getCrossFileDebtorAlerts.mockResolvedValue({ hasAlert: false });
  mocked.getAddressTasksForCase.mockResolvedValue({ tasks: [] });
  mocked.getAddressNotesForCase.mockResolvedValue({ notes: [] });
  mocked.getActiveCaseFeeAgreement.mockResolvedValue(null);
  const none = { type: 'NONE', id: null, confidence: 'EVENT_CONFIRMED' };
  mocked.getCaseResponsibilityAt.mockResolvedValue({ caseId: 'case-1', asOf: new Date().toISOString(), operationOwner: none, legalResponsibleLawyer: { lawyerId: null, confidence: 'EVENT_CONFIRMED' }, horizon: {} });
  mocked.getCaseResponsibilityHistory.mockResolvedValue({ caseId: 'case-1', from: null, to: null, events: [], horizon: {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('R06f — kayıt iletisi dosya sayfası yeniden yüklenince de durur', () => {
  it('çelişkiyle kaydedilince ileti yeni kurulan çekmecede görünür; kapatılıp açılınca ve çelişkisiz kayıtta kalkar', async () => {
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><CaseDetailPage /></QueryClientProvider>);
    fireEvent.click(await row());
    const save = async (saved: object) => {
      mocked.updateServiceStatus.mockResolvedValue(saved);
      mocked.getCaseDebtorDetail.mockResolvedValue(saved);
      const before = mocked.getCase.mock.calls.length;
      fireEvent.click(await screen.findByRole('button', { name: 'sentetik kaydet' }));
      await waitFor(() => expect(mocked.getCase.mock.calls.length).toBeGreaterThan(before)); // sayfa yeniden okundu
      await screen.findByRole('button', { name: 'sentetik kaydet' }); // çekmece yeniden kuruldu
    };
    const notice = () => screen.queryByText(`Tebligat bilgileri kaydedildi. ${TEXT}`);

    await save(debtor({ serviceDateConflict: CONFLICT }));
    await waitFor(() => expect(notice()).toHaveAttribute('role', 'alert'));

    fireEvent.click(screen.getByTitle('Borçlu bilgisini yenile').nextElementSibling!); // kapat
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Borçlu Detayı' })).toBeNull());
    fireEvent.click(await row());
    await screen.findByRole('button', { name: 'sentetik kaydet' });
    expect(notice()).toBeNull(); // eski kaydın iletisi yeni açılışta gösterilmez

    await save(debtor({ serviceDateConflict: CONFLICT }));
    await waitFor(() => expect(notice()).not.toBeNull());
    await save(debtor());
    await waitFor(() => expect(notice()).toBeNull());
  }, 20000); // sayfa birkaç kez baştan kurulur; yavaş makinede 5 saniyeyi aşar
});
