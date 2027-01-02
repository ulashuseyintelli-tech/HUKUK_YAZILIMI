/**
 * R06d E2 (dayanak: owner kararı 27.12.2026, soru 17-B) — müvekkil mali izniyle süzülen listelerde sabit not: boş liste "kayıt yok" gibi,
 * kısmi liste tam gibi okunmaz. Not herkese aynıdır; gizli kayıt olup olmadığını ve sayısını söylemez.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import OfficeApprovalsPage from '@/app/(dashboard)/office-approvals/page';
import { OperationDeck } from '@/components/case-detail/OperationDeck';
import { FinancialDisclosureWorkspace } from '@/components/client-disclosure/FinancialDisclosureWorkspace';
import { api } from '@/lib/api';
import { clientFinancialDisclosureApi } from '@/lib/api/client-financial-disclosure';
import { officeApprovalApi } from '@/lib/api/office-approval';

vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: { id: 'u1', tenantId: 't1', role: 'USER' }, loading: false }) }));
vi.mock('@/lib/api', () => {
  const known: Record<string, unknown> = {};
  return { api: new Proxy(known, { get: (target, name: string) => (target[name] ??= vi.fn().mockResolvedValue([])) }) };
});
vi.mock('@/lib/api/client', () => ({ apiClient: { get: vi.fn().mockResolvedValue({ data: null }) } }));
vi.mock('@/lib/api/office-approval', () => ({ officeApprovalApi: { getInbox: vi.fn(), getMine: vi.fn(), getDetail: vi.fn() } }));
vi.mock('@/lib/api/client-financial-disclosure', async (original) => ({
  ...(await original<object>()),
  clientFinancialDisclosureApi: { list: vi.fn(), getDetail: vi.fn(() => new Promise(() => {})), getHistory: vi.fn(() => new Promise(() => {})), listPreparationSources: vi.fn(), getPreview: vi.fn(() => new Promise(() => {})) },
}));

const NOTE = 'Mali bilgisini görme izniniz olmayan müvekkillerin kayıtları burada gösterilmez.';
const notes = () => screen.queryAllByText(NOTE);
const APPROVAL = {
  id: 'r1', actionCode: 'CHANGE_STATUS', targetType: 'LegalCase', targetRef: 'c1', status: 'PENDING_APPROVAL', requesterUserId: 'u2', canDecide: true,
  independentApproverCount: 1, createdAt: '2026-12-01T09:00:00.000Z',
};
const EXPENSE = {
  id: 'm1', caseId: 'd1', fileNumber: 'HY-1', executionFileNumber: null, clientName: 'Sentetik', totalAmount: '10.00', currency: 'TRY',
  createdAt: '2026-12-01T09:00:00.000Z', canDecide: true, independentApproverCount: 1,
};
const SOURCE = { preparationReference: 'k1', officeFileNumber: 'HY-1', postedAt: '2026-12-01T09:00:00.000Z', currency: 'TRY', totalAmount: '10.00', existingDisclosureStatus: null };
const DISCLOSURE = {
  versionId: 'v1', disclosureId: 'b1', version: 1, officeFileNumber: 'HY-1', status: 'DRAFT', currency: 'TRY', totalCollected: '10.00', clientNetAmount: '10.00',
  createdAt: '2026-12-01T09:00:00.000Z', isCurrentEffective: false, delivery: { state: 'NOT_SENT' },
};

describe('E2 — mali izinle süzülen listelerde sabit not', () => {
  beforeEach(() => { vi.mocked(officeApprovalApi.getMine).mockResolvedValue([]); });

  it.each([['boş', 0], ['dolu', 1]])('onay kutusu ve dağıtım kararı (%s liste); kendi taleplerinde yazmaz', async (_label, count) => {
    vi.mocked(officeApprovalApi.getInbox).mockResolvedValue((count ? [APPROVAL] : []) as never);
    vi.mocked(api.getPendingDistributionDecisions).mockResolvedValue({ items: count ? [EXPENSE] : [], total: count, page: 1, limit: 20 } as never);
    render(<OfficeApprovalsPage />);
    await screen.findByText(count ? 'Dosya durumu değişikliği' : 'Bekleyen onay yok');
    const region = await screen.findByRole('region', { name: /Masraf dağıtım kararı bekleyenler/ });
    expect(within(region).getByText(NOTE)).toBeInTheDocument();
    expect(notes()).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Taleplerim' }));
    await waitFor(() => expect(notes()).toHaveLength(0));
  });

  it.each([['boş', 0], ['dolu', 1]])('finansal bildirimler ve hazırlama kaynakları (%s liste)', async (_label, count) => {
    vi.mocked(clientFinancialDisclosureApi.list).mockResolvedValue({ surface: 'OFFICE_DISCLOSURE_LIST', items: count ? [DISCLOSURE] : [] } as never);
    vi.mocked(clientFinancialDisclosureApi.listPreparationSources).mockResolvedValue({ surface: 'OFFICE_PREPARATION_SOURCES', items: count ? [SOURCE] : [] } as never);
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><FinancialDisclosureWorkspace clientId="c1" /></QueryClientProvider>);
    await screen.findByText('Bildirim hazırlama kaynakları');
    await waitFor(() => expect(notes()).toHaveLength(2));
  });

  it('dosyanın masraf talepleri okunamadığında ve listelendiğinde', () => {
    const view = render(<OperationDeck caseId="d1" caseCurrency="TRY" collectionsSource="READY" expenseRequestsSource="ERROR" />);
    fireEvent.click(screen.getByRole('button', { name: /^Finans/ }));
    expect(notes()).toHaveLength(1);
    view.unmount();
    render(
      <OperationDeck caseId="d1" caseCurrency="TRY" collectionsSource="READY" expenseRequestsSource="READY"
        financeItems={[{ id: 'm1', type: 'MASRAF_TALEP', description: 'Masraf', amount: 10, status: 'PENDING', date: '2026-12-01', paidAmount: 0 }]} />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^Finans/ }));
    expect(notes()).toHaveLength(1);
  });
});
