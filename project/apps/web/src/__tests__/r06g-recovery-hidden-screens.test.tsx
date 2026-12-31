/**
 * Owner kararı 27.12.2026, soru 61 (A): borçludan tahsilat ve ondan hesaplanan değerler müvekkil mali iznine bağlıdır.
 * Ekran izinsiz kişiye "0", "tahsilat yok" ya da "kayıt yok" demez; nedeni yazar ve kapalı işlemin düğmesini göstermez.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { apiClient } from '@/lib/api/client';
import { clientAccountingApi } from '@/lib/api/client-accounting';
import { heldClientMessagesApi } from '@/lib/api/held-client-messages';
import CaseDetailPage from '@/app/(dashboard)/cases/[id]/page';
import CasesPage from '@/app/(dashboard)/cases/page';
import ReportsPage from '@/app/(dashboard)/reports/page';
import ClientAccountingPage from '@/app/(dashboard)/clients/[clientId]/accounting/page';
import { OperationDeck } from '@/components/case-detail/OperationDeck';
import { ClaimItemPanel } from '@/components/claim-item/ClaimItemPanel';
import { ClientProfile } from '@/components/client/client-profile';
import { DebtorDetailDrawer } from '@/components/debtor/DebtorDetailDrawer';
import { ThirdPartyPanel } from '@/components/debtor/ThirdPartyPanel';
import { HesapOzetiPanel } from '@/components/finance/HesapOzetiPanel';
import { CaseDebtReport } from '@/components/reports/CaseDebtReport';
import { CollectionHistoryReport } from '@/components/reports/CollectionHistoryReport';

const registry = vi.hoisted(() => ({}) as Record<string, ReturnType<typeof vi.fn>>);
vi.mock('@/lib/api', async (original) => {
  return { ...(await original<typeof import('@/lib/api')>()), api: new Proxy({}, { get: (_t, prop: string) => (registry[prop] ??= vi.fn(async () => [])) }) };
});
vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'case-1', clientId: 'c1' }), useSearchParams: () => new URLSearchParams({ caseId: 'case-1' }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }), usePathname: () => '/x',
}));
vi.mock('next/link', () => ({ default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a> }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: { id: 'u1', tenantId: 't1', role: 'ADMIN' }, loading: false }) }));

// Bu dosyanın konusu olmayan yan bölümler (kendi testlerinde ölçülür).
vi.mock('@/components/debtor/NotificationChainPanel', () => ({ NotificationChainPanel: () => null }));
vi.mock('@/components/debtor/AssetQueryPanel', () => ({ AssetQueryPanel: () => null }));
vi.mock('@/components/address-discovery', () => ({ AddressResearchWidget: () => null }));
vi.mock('@/components/client-accounting/CaseReceiptsSection', () => ({ CaseReceiptsSection: () => null }));
vi.mock('@/components/client-accounting/AdvanceMovementsSection', () => ({ AdvanceMovementsSection: () => null }));
vi.mock('@/components/client-accounting/PendingPayoutRequests', () => ({ PendingPayoutRequests: () => null }));
vi.mock('@/components/client-accounting/StatementSection', () => ({ StatementSection: () => null }));
vi.mock('@/components/client-accounting/FinancialStatementPanel', () => ({ FinancialStatementPanel: () => null }));

const m = api as unknown as Record<string, ReturnType<typeof vi.fn>>;
const REASON = /Tahsilat bilgisi, müvekkilin mali bilgisini görme izniniz olmadığı için gösterilmiyor/;
const SERVER = 'Bu kayıttaki müvekkil mali bilgilerinin tamamını görme izniniz yok.';
const denied = () => Object.assign(new Error(SERVER), { status: 403, body: { statusCode: 403, code: 'CLIENT_FINANCE_SCOPE_DENIED', message: SERVER } });
const show = (node: React.ReactNode) =>
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{node}</QueryClientProvider>);
const CASE = { id: 'case-1', fileNumber: '2026/1', type: 'ICRA', status: 'ACTIVE', principalAmount: 15000, currency: 'TRY', debtors: [], caseClients: [], lawyers: [], claimItems: [], createdAt: '2026-08-01T10:00:00.000Z' };

beforeEach(() => {
  for (const mock of Object.values(registry)) mock.mockReset().mockResolvedValue([]);
  localStorage.clear();
  m.getCase.mockResolvedValue(CASE);
  m.getCases.mockResolvedValue({ data: [CASE], meta: { total: 1, totalPages: 1 } });
  m.getCaseDebtors.mockResolvedValue({ summary: { total: 0, delivered: 0, pending: 0, returned: 0, danger: 0 }, items: [] });
  m.getAddressTasksForCase.mockResolvedValue({ tasks: [] });
  m.getAddressNotesForCase.mockResolvedValue({ notes: [] });
  m.getCaseResponsibilityAt.mockResolvedValue({ caseId: 'case-1', asOf: '2026-12-27T00:00:00.000Z', operationOwner: { type: 'NONE', id: null, confidence: 'EVENT_CONFIRMED' }, legalResponsibleLawyer: { lawyerId: null, confidence: 'EVENT_CONFIRMED' }, horizon: {} });
  m.getCaseResponsibilityHistory.mockResolvedValue({ caseId: 'case-1', from: null, to: null, events: [], horizon: {} });
  m.getActiveCaseFeeAgreement.mockResolvedValue(null);
  m.getCrossFileDebtorAlerts.mockResolvedValue({ hasAlert: false });
  m.getCaseDebtorLedgerBalances.mockRejectedValue(denied());
  m.getCaseClaimLiability.mockRejectedValue(denied());
  m.get.mockResolvedValue({ data: { data: [] } });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('dosya ayrıntısı', () => {
  it('tahsilat reddinde neden yazılır, "Henüz ödeme yok" ve "+ Yeni Ödeme" görünmez; takipte istenen kalem görünmeye devam eder', async () => {
    m.getCaseDues.mockResolvedValue([{ id: 'd1', type: 'INTEREST', amount: 500 }]);
    m.getCaseCollections.mockRejectedValue(denied());
    show(<CaseDetailPage />);
    expect(await screen.findByTestId('case-payments-denied', {}, { timeout: 5000 })).toHaveTextContent(REASON);
    expect(screen.getByText('Faiz')).toBeInTheDocument();
    expect(screen.queryByText('Henüz ödeme yok')).toBeNull();
    expect(screen.queryByText(/Yeni Ödeme/)).toBeNull();
    expect(screen.queryByText(/Finans verileri yüklenemedi/)).toBeNull();
  });

  it('izinli kişide boş tahsilat eskisi gibi "Henüz ödeme yok" yazar', async () => {
    show(<CaseDetailPage />);
    expect(await screen.findByText('Henüz ödeme yok', {}, { timeout: 5000 })).toBeInTheDocument();
    expect(screen.getByText(/Yeni Ödeme/)).toBeInTheDocument();
  });

  it('Operasyon Masası finans sekmesi: neden yazılır; sıfır, "Henüz tahsilat yok" ve yeniden deneme yoktur', () => {
    render(<OperationDeck caseId="case-1" collectionsSource="DENIED" expenseRequestsSource="READY" onRetryCollections={vi.fn()} />);
    fireEvent.click(screen.getAllByRole('button', { name: /Finans/ })[0]);
    expect(screen.getByTestId('finance-collection-source-unavailable')).toHaveTextContent('Mali bilgi görme izniniz yok; gösterilmiyor');
    expect(screen.getByTestId('finance-recent-collections-notice')).toHaveTextContent(REASON);
    expect(screen.queryByText('Henüz tahsilat yok')).toBeNull();
    expect(screen.queryByTestId('finance-collections-retry')).toBeNull();
  });

  it('hesap özeti sunucunun yazdığı nedeni gösterir, tutar göstermez', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(apiClient, 'get').mockRejectedValue(denied());
    const { container } = render(<HesapOzetiPanel caseId="case-1" debtorCount={1} />);
    expect(await screen.findByText(SERVER)).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/0,00|₺/);
  });

  it('alacak kalemleri: faiz dökümü izin nedeniyle okunamadıysa "belirlenemedi" değil neden yazılır', async () => {
    m.get.mockImplementation(async (url: string) => {
      if (url.includes('calculation-summary')) throw denied();
      if (url.endsWith('/summary')) return { data: { data: { currency: 'TRY', totals: { principal: 0, totalInterest: 0, expense: 777.43, fee: 0, tax: 0, grandTotal: 777.43 }, byType: [] } } };
      return { data: { data: [{ id: 'k1', itemType: 'EXPENSE', amount: 777.43, currency: 'TRY', status: 'ACTIVE', collectedAmount: null, recoveryHidden: true }] } };
    });
    show(<ClaimItemPanel caseId="case-1" />);
    expect(await screen.findByText(REASON)).toBeInTheDocument();
    expect(screen.getByTestId('claim-summary-interest-undetermined')).toHaveTextContent('gösterilmiyor');
  });
});

describe('dosya listesi', () => {
  it('gizli dosya "90 Gündür Tahsilat Yok" süzgecine girmez ve neden yazılır', async () => {
    m.getCases.mockResolvedValue({ data: [{ ...CASE, totalCollected: null, lastCollectionDate: null, recoveryHidden: true }, { ...CASE, id: 'case-2', fileNumber: '2026/2', lastCollectionDate: null }], meta: { total: 2, totalPages: 1 } });
    render(<CasesPage />);
    await screen.findByText('2026/1');
    expect(screen.getByTestId('recovery-hidden-notice')).toHaveTextContent('görme izniniz olmadığı için gösterilmiyor');
    fireEvent.click(screen.getByRole('button', { name: /Filtre Ekle/ }));
    fireEvent.click(screen.getByLabelText(/90 Gündür Tahsilat Yok/));
    fireEvent.click(screen.getByRole('button', { name: /^90 Gündür Tahsilat Yok/ }));
    await waitFor(() => expect(screen.queryByText('2026/1')).toBeNull());
    expect(screen.getByText('2026/2')).toBeInTheDocument();
  });
});

describe('müvekkil', () => {
  it('dosyalar sekmesi tahsil edilen yerine neden yazar', async () => {
    m.getClient.mockResolvedValue({ data: { id: 'c1', type: 'PERSON', displayName: 'Deneme Müvekkil', powerOfAttorneys: [], addresses: [], contacts: [] } });
    m.getClientOperatingSnapshot.mockRejectedValue(new Error('x'));
    m.getClientActionCatalog.mockResolvedValue({ data: [] });
    m.getClientCases.mockResolvedValue({ cases: [{ id: 'case-1', fileNumber: '2026/1', currency: 'TRY', totalClaim: 15000, totalCollected: null, recoveryHidden: true }], total: 1 });
    render(<ClientProfile clientId="c1" />);
    fireEvent.click(await screen.findByRole('tab', { name: /Dosyalar/ }));
    const cell = (await screen.findByText('Tahsil Edilen')).parentElement as HTMLElement;
    expect(cell).toHaveTextContent('gösterilmiyor');
    expect(within(cell).getByText(REASON)).toBeInTheDocument();
    expect(cell.textContent).not.toMatch(/0,00/);
  });

  it('muhasebe sayfasının borçlu tahsilatı kartı sunucunun nedenini yazar', async () => {
    vi.spyOn(clientAccountingApi, 'getCases').mockResolvedValue([{ caseId: 'case-1', caseClientId: 'cc-1', role: 'ALACAKLI', caseNumber: 'case-1', executionFileNumber: null, currency: 'TRY', caseOpenedAt: null }]);
    vi.spyOn(clientAccountingApi, 'getDebtorCollectionTotal').mockRejectedValue(denied());
    vi.spyOn(heldClientMessagesApi, 'list').mockResolvedValue({ canSend: false, blockedReason: null, messages: [] }); // soru 15-A bölümü aynı sayfada
    for (const read of ['getOutstanding', 'getExpenseSummary', 'listPayouts'] as const) vi.spyOn(clientAccountingApi, read).mockRejectedValue(new Error('x'));
    show(<ClientAccountingPage />);
    expect((await screen.findAllByText(SERVER)).length).toBeGreaterThan(0);
  });
});

describe('borçlu', () => {
  const debtor = { id: 'cd-1', caseDebtorId: 'cd-1', displayName: 'Deneme Borçlu', personType: 'REAL', role: 'ASIL_BORCLU', lifecycleStatus: 'ACTIVE', serviceStatus: 'READY', serviceLabel: 'Hazir', assets: { vehicle: 'UNKNOWN', realEstate: 'UNKNOWN', bank: 'UNKNOWN', sgkWage: 'UNKNOWN' }, alertCount: 0, alertLevel: 'NONE', issues: [], addresses: [], service: { status: 'READY' }, riskFlags: [], quickNote: '' };
  it('çekmecede tahsilat özeti yerine neden, kalem borcu kartında sunucunun nedeni yazar', async () => {
    m.getCaseDebtorDetail.mockResolvedValue({ ...debtor, financialSummary: null, recoveryHidden: true });
    show(<DebtorDetailDrawer isOpen onClose={vi.fn()} caseId="case-1" caseDebtorId="cd-1" />);
    const card = await screen.findByLabelText('Borclu finans ozeti');
    expect(card).toHaveTextContent(REASON);
    expect(card.textContent).not.toMatch(/0 kayit|tahsilat kaydi yok/);
    expect(await within(screen.getByTestId('debtor-ledger-balance')).findByText(SERVER)).toBeInTheDocument();
  });

  it('haciz konan dosyada tahsil edilen, kalan ve durum gizlidir; değiştirme düğmeleri görünmez', async () => {
    m.get.mockImplementation(async (url: string) => ({ data: url.includes('/external-cases') ? [{ id: 'ec-1', externalOffice: 'Deneme İcra', externalCaseNo: '2026/100', counterpartyName: 'Karşı Taraf', claimAmount: 7774.3, claimCurrency: 'TRY', attachmentStatus: null, receivedAmount: null, notes: null, allowedManualTransitions: [], canManualClose: false, recoveryHidden: true }] : [] }));
    render(<ThirdPartyPanel caseDebtorId="cd-1" debtorName="Deneme Borçlu" />);
    fireEvent.click(await screen.findByRole('button', { name: /Borçlunun Dosyaları/ }));
    expect(await screen.findByText(REASON)).toBeInTheDocument();
    expect(screen.getByText('Durum gösterilmiyor')).toBeInTheDocument();
    for (const label of ['Tahsil Edilen', 'Kalan']) expect(screen.getByText(label).parentElement).toHaveTextContent(`${label}gösterilmiyor`);
    for (const name of [/Düzenle/, /^Sil$/, /Tahsilat Ekle/, /Durum Geçir/]) expect(screen.queryByRole('button', { name })).toBeNull();
  });
});

describe('raporlar', () => {
  it('genel bakış toplam tahsilat yerine neden yazar; risk listesi puan ve puan sırası göstermez', async () => {
    m.get.mockImplementation(async (url: string) => {
      if (url === '/reports/dashboard') return { data: { data: { totalCases: 3, activeCases: 2, closedCases: 1, totalCollection: null, recoveryHidden: true, byTakipTuru: [] } } };
      if (url === '/reports/risk') return { data: { data: { summary: [], recoveryHidden: true, cases: [{ fileNumber: '2026/1', risk: 'Yüksek', riskScore: null, recoveryHidden: true }] } } };
      return { data: { data: [] } };
    });
    show(<ReportsPage />);
    const card = (await screen.findByText('Toplam Tahsilat')).parentElement as HTMLElement;
    expect(card).toHaveTextContent('Toplam gösterilmiyor');
    expect(card.textContent).not.toMatch(/₺|0/);
    fireEvent.click(screen.getByRole('button', { name: /Risk Analizi/ }));
    expect(await screen.findByText('puan gösterilmiyor')).toBeInTheDocument();
    expect(screen.queryByText('Risk Skoruna Göre Dosyalar')).toBeNull();
  });

  it('genel bakışta döviz tahsilatı Türk Lirası toplamına eklenmez, ayrı satırda yazılır', async () => {
    m.get.mockResolvedValue({ data: { data: { totalCases: 3, activeCases: 2, closedCases: 1, totalCollection: 777.43, otherCollections: [{ currency: 'USD', amount: 500 }], byTakipTuru: [] } } });
    show(<ReportsPage />);
    const card = (await screen.findByText('Toplam Tahsilat')).parentElement as HTMLElement;
    await waitFor(() => expect(card).toHaveTextContent('777,43 ₺500 USD'));
  });

  it('tahsilat geçmişi: kısmi liste bunu söyler, boş liste "kayıt bulunamadı" demez; ret nedeni görünür', async () => {
    const report = { currency: 'TRY', recoveryHidden: true, summary: { totalCollected: 0, totalPending: 0, totalCancelled: 0, collectionCount: 0, averageAmount: 0 }, byChannel: [], bySource: [], byMonth: [], collections: [], generatedAt: '2026-10-18T00:00:00Z' };
    m.get.mockResolvedValue({ data: { data: report } });
    render(<CollectionHistoryReport />);
    expect(await screen.findByText('Mali bilgisini görme izniniz olmayan müvekkillerin kayıtları burada gösterilmez.')).toBeInTheDocument();
    expect(screen.getByText('Görebildiğiniz dosyalarda tahsilat kaydı bulunamadı')).toBeInTheDocument();
    cleanup();
    m.get.mockRejectedValue(denied());
    render(<CollectionHistoryReport />);
    expect(await screen.findByText(SERVER)).toBeInTheDocument();
    expect(screen.queryByText('Toplam Tahsilat')).toBeNull();
  });

  it('dosya borç raporu ret nedenini yazar', async () => {
    m.get.mockRejectedValue(denied());
    render(<CaseDebtReport />);
    fireEvent.change(screen.getAllByRole('textbox')[0], { target: { value: 'case-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Hesapla' }));
    expect(await screen.findByText(SERVER)).toBeInTheDocument();
  });
});
