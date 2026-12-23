import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { FinancialDisclosureWorkspace } from '../FinancialDisclosureWorkspace';
import type { OfficeDisclosureActionCapabilities, OfficeDisclosureStatus } from '@/lib/api/client-financial-disclosure';

/**
 * F09 K5 (web) — tutarı değişmeyen düzeltmede engellemeyen uyarı. Karşılaştırmayı sunucu yapar; burada uyarının yalnız
 * sunucu söylediğinde ve karar düğmelerinin üstünde göründüğü, hiçbir onay / yayın komutunu değiştirmediği ölçülür.
 * Komutlar gerçek istemciye (`apiClient.post`) giden istekle doğrulanır. Fikstürler sentetiktir.
 */
const RECIPIENT = 'alici@example.test';
type Row = { status: OfficeDisclosureStatus; actions: Partial<OfficeDisclosureActionCapabilities>; correctionAmountsUnchanged?: unknown };

const post = vi.fn(), getDetail = vi.fn();
let row: Row;
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: { id: 'actor-a', tenantId: 'tenant-a' } }) }));
vi.mock('@/lib/api/client', () => ({ apiClient: { post: (...args: unknown[]) => post(...args) } }));
vi.mock('@/lib/api/client-financial-disclosure', async importOriginal => {
  const original = await importOriginal<typeof import('@/lib/api/client-financial-disclosure')>();
  return { ...original, clientFinancialDisclosureApi: { ...original.clientFinancialDisclosureApi,
    list: async () => ({ surface: 'OFFICE_LIST', items: [summary()] }), getDetail: (...args: unknown[]) => getDetail(...args),
    getHistory: async () => ({ surface: 'OFFICE_HISTORY', disclosureId: 'root-a', currentEffectiveVersionId: null, items: [summary()] }),
    getTimeline: async () => ({ surface: 'OFFICE_TIMELINE', versionId: 'version-b', events: [] }),
    getRecipientSelection: async () => ({ surface: 'OFFICE_RECIPIENT_SELECTION', options: [{ email: RECIPIENT, label: 'Örnek' }], selectedRecipient: { email: RECIPIENT } }),
    listPreparationSources: async () => ({ surface: 'OFFICE_PREPARATION_SOURCES', items: [] }),
    getPreview: async () => ({ surface: 'OFFICE_PREVIEW', rendered: { contractVersion: 'ClientFinancialDisclosureRenderV1', subject: 'Örnek konu', text: 'Örnek metin' } }) } };
});

const noActions: OfficeDisclosureActionCapabilities = {
  canRequestOfficeApproval: false, canCompleteOfficeApproval: false, canRequestContentApproval: false, canCompleteContentApproval: false,
  canReconcileConsumedApproval: false, canPublish: false, canRetryPublication: false, canReverse: false, canSupersede: false,
};
const summary = () => ({
  disclosureId: 'root-a', versionId: 'version-b', version: 2, status: row.status, clientName: 'Örnek Müvekkil',
  officeFileNumber: 'BÜRO-ÖRNEK-1', currency: 'TRY', totalCollected: '1200.00', clientNetAmount: '900.00',
  updatedAt: '2026-03-03T10:00:00.000Z', publishedAt: null, isCurrentEffective: false, actions: { ...noActions, ...row.actions },
});

async function open(state: Row) {
  row = state;
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={qc}><FinancialDisclosureWorkspace clientId="client-a" /></QueryClientProvider>);
  const settled = () => waitFor(() => expect(qc.isFetching() + qc.isMutating()).toBe(0));
  await screen.findByText('Bildirim detayı');
  await settled();
  return settled;
}
const notice = () => screen.queryByTestId('financial-disclosure-amounts-unchanged');

beforeEach(() => {
  vi.clearAllMocks();
  getDetail.mockImplementation(async () => ({
    ...summary(), lines: [], approval: { officeRequestedAt: null, officeApprovedAt: null, contentApprovedAt: null },
    delivery: { state: 'NOT_REQUESTED', sendRequestedAt: null, providerAcceptedAt: null, publishedAt: null },
    supersedesVersionId: 'version-a', supersededByVersionId: null, correctionReason: 'Sentetik gerekçe', reversedAt: null, cancelledAt: null,
    sourceStatus: 'CURRENT', sendClosure: null,
    ...('correctionAmountsUnchanged' in row ? { correctionAmountsUnchanged: row.correctionAmountsUnchanged } : {}),
  }));
});

describe('F09 K5 — "tutarlar değişmedi" uyarısı', () => {
  it('tutarı değişmeyen düzeltmede nedeni ve sonucu söyler; onay düğmelerinin üstündedir', async () => {
    await open({ status: 'DRAFT', actions: { canRequestOfficeApproval: true }, correctionAmountsUnchanged: true });
    expect(notice()).toHaveTextContent('Tutarlar değişmedi');
    expect(notice()).toHaveTextContent('yerine geçeceği bildirimle aynı');
    expect(notice()).toHaveTextContent('müvekkil aynı tutarlı iki bildirim alabilir');
    expect(notice()).toHaveTextContent('Düzeltmenin gerekli olduğunu kontrol edin; bu uyarı onayı ve yayını engellemez');
    const approve = screen.getByRole('button', { name: 'Ofis onayına gönder' });
    expect(notice()!.compareDocumentPosition(approve) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it.each([
    ['tutar farklı', { correctionAmountsUnchanged: false }],
    ['düzeltme değil ya da yayımlanmış', { correctionAmountsUnchanged: null }],
    ['alan yok (eski sunucu)', {}],
    ['tanınmayan değer', { correctionAmountsUnchanged: 'true' }],
  ])('%s: uyarı görünmez', async (_label, field) => {
    await open({ status: 'DRAFT', actions: { canRequestOfficeApproval: true }, ...field });
    expect(screen.getByRole('button', { name: 'Ofis onayına gönder' })).toBeEnabled();
    expect(notice()).not.toBeInTheDocument();
  });

  it.each([
    ['DRAFT', 'Ofis onayına gönder', 'canRequestOfficeApproval', 'request-office-approval', {}, 'OFFICE_APPROVAL_PENDING'],
    ['OFFICE_APPROVAL_PENDING', 'Ofis onayını tamamla', 'canCompleteOfficeApproval', 'complete-office-approval', {}, 'OFFICE_APPROVED'],
    ['OFFICE_APPROVED', 'İçerik onayına gönder', 'canRequestContentApproval', 'request-content-approval', { approvedRecipientEmail: RECIPIENT }, 'CONTENT_APPROVAL_PENDING'],
    ['CONTENT_APPROVAL_PENDING', 'İçerik onayını tamamla', 'canCompleteContentApproval', 'complete-content-approval', {}, 'CONTENT_APPROVED'],
    ['CONTENT_APPROVED', 'Yayınla ve gönder', 'canPublish', 'publish', {}, 'PUBLISHED'],
  ] as const)('%s: uyarı dururken "%s" komutu ek adım olmadan, aynı gövdeyle gider', async (status, label, action, path, body, next) => {
    const settled = await open({ status, actions: { [action]: true }, correctionAmountsUnchanged: true });
    expect(notice()).toBeInTheDocument();
    if (action === 'canRequestContentApproval') {
      await waitFor(() => expect(screen.getByLabelText('Onaylanacak alıcı e-postası')).toBeEnabled());
      fireEvent.change(screen.getByLabelText('Onaylanacak alıcı e-postası'), { target: { value: RECIPIENT } });
    }
    await waitFor(() => expect(screen.getByRole('button', { name: label })).toBeEnabled());
    post.mockImplementation(async () => {
      row = { status: next, actions: {}, correctionAmountsUnchanged: next === 'PUBLISHED' ? null : true };
      return { data: { disclosureVersionId: 'version-b', previousStatus: status, status: next, replayed: false } };
    });
    fireEvent.click(screen.getByRole('button', { name: label }));
    await screen.findByRole('status');
    await settled();
    expect(post).toHaveBeenCalledExactlyOnceWith(`/client-financial-disclosures/version-b/${path}`, body);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    // Yayımlanınca verilecek karar kalmaz ve uyarı kalkar; ara adımlarda durur.
    if (next === 'PUBLISHED') expect(notice()).not.toBeInTheDocument();
    else expect(notice()).toBeInTheDocument();
  });
});
