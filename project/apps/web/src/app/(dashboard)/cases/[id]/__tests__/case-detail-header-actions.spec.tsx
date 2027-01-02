import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
 *  F09 K16: "Müvekkile göster / Müvekkilden gizle" yalnız sunucu izin bildirirse görünür;
 *  K-EK-04: reddedilen statü değişikliğinde sunucunun gerekçesi görünür.
 */
const mocked = api as unknown as Record<string, ReturnType<typeof vi.fn>>;
const unexpectedFetch = vi.fn(() => { throw new Error('Bu test gerçek ağ isteği yapmaz'); });
const alertSpy = vi.fn();
const caseBase = { id: 'case-r03', fileNumber: '2026/1', caseStatus: 'DERDEST', principalAmount: 0, debtors: [], lawyers: [], claimItems: [], caseClients: [] };
const refusal = (message: string, status = 409) => Object.assign(new Error('istek reddedildi'), { status, body: { message } });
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
    const header = within((await screen.findByTitle('Yenile')).parentElement as HTMLElement);
    expect(screen.queryByTitle('Sil')).toBeNull();
    expect(screen.queryByTitle('Paylaş')).toBeNull();
    for (const title of ['Ödeme Talimatı', 'Word İndir', 'PDF İndir', 'XML İndir (UYAP dosyası değildir)', 'Düzenle']) expect(header.getByTitle(title)).toBeTruthy();
  });
});

describe('F09 K16 — müvekkile göster / gizle', () => {
  it.each([undefined, false])('sunucu izin bildirmezse (%s) düğme yoktur', async (canChangeClientVisibility) => {
    mocked.getCase.mockResolvedValue({ ...caseBase, showToClient: true, canChangeClientVisibility });
    renderPage();
    await screen.findByTitle('Yenile');
    expect(screen.queryByRole('button', { name: /Müvekkile göster|Müvekkilden gizle/ })).toBeNull();
  });

  it.each([
    { from: true, label: 'Müvekkilden gizle', next: 'Müvekkile göster' },
    { from: false, label: 'Müvekkile göster', next: 'Müvekkilden gizle' },
  ])('$label: yeni değeri yazar, dosyayı yeniler ve düğme öteki duruma geçer', async ({ from, label, next }) => {
    mocked.getCase
      .mockResolvedValueOnce({ ...caseBase, showToClient: from, canChangeClientVisibility: true })
      .mockResolvedValue({ ...caseBase, showToClient: !from, canChangeClientVisibility: true });
    mocked.patch.mockResolvedValue({ data: {} });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: label }));
    expect(await screen.findByRole('button', { name: next })).toBeTruthy();
    expect(mocked.patch.mock.calls).toEqual([['/cases/case-r03', { showToClient: !from }]]);
    expect(alertSpy).not.toHaveBeenCalled();
  });

  it('sunucu reddederse gerekçe gösterilir, düğme eski durumda kalır', async () => {
    mocked.getCase.mockResolvedValue({ ...caseBase, showToClient: true, canChangeClientVisibility: true });
    mocked.patch.mockRejectedValue(refusal('Bu değişikliği yalnız dosya ekibindeki avukat yapabilir.', 403));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Müvekkilden gizle' }));
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith('Bu değişikliği yalnız dosya ekibindeki avukat yapabilir.'));
    expect(screen.getByRole('button', { name: 'Müvekkilden gizle' })).toBeTruthy();
  });
});

describe('K-EK-04 — reddedilen statü değişikliği', () => {
  it('sunucunun gerekçesi gösterilir', async () => {
    mocked.changeCaseStatus.mockRejectedValue(refusal('Bekleyen kapanış talebi var; önce talep sonuçlanmalı.'));
    renderPage();
    fireEvent.click(await screen.findByTitle('Statüyü Değiştir'));
    const select = screen.getAllByRole('combobox').find((s) => Array.from((s as HTMLSelectElement).options).some((o) => o.value === 'INFAZ')) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'INFAZ' } });
    fireEvent.click(select.parentElement!.querySelector('button') as HTMLButtonElement);
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith('Bekleyen kapanış talebi var; önce talep sonuçlanmalı.'));
  });
});
