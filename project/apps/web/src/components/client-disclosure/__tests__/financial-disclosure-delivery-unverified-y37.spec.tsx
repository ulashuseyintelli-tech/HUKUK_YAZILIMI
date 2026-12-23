import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { OfficeDisclosureStatus } from '@/lib/api/client-financial-disclosure';
import { FinancialDisclosureWorkspace } from '../FinancialDisclosureWorkspace';

/** F09 Y-37 — teslimi belirsiz bildirim başarısız sayılmaz: rozet, sunucunun ayrımını gösterir. */
const api = vi.hoisted(() => ({
  list: vi.fn(), getDetail: vi.fn(), getHistory: vi.fn(), listPreparationSources: vi.fn(), getPreview: vi.fn(), getTimeline: vi.fn(), getRecipientSelection: vi.fn(),
}));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: { id: 'actor-a', tenantId: 'tenant-a' } }) }));
vi.mock('@/lib/api/client-financial-disclosure', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/api/client-financial-disclosure')>()), clientFinancialDisclosureApi: api,
}));
const UNVERIFIED = 'Durum: Teslim doğrulanamadı', FAILED = 'Durum: Gönderim başarısız';

async function open(status: OfficeDisclosureStatus, extra: Record<string, unknown>, deliveryState: string, canRetryPublication: boolean) {
  const item = { disclosureId: 'root-1', versionId: 'v1', version: 1, status, clientName: 'Sentetik', officeFileNumber: 'BÜRO-1', currency: 'TRY',
    totalCollected: '1.00', clientNetAmount: '1.00', updatedAt: '2026-12-01T10:00:00.000Z', publishedAt: null, isCurrentEffective: false,
    actions: { canRequestOfficeApproval: false, canCompleteOfficeApproval: false, canRequestContentApproval: false, canCompleteContentApproval: false,
      canReconcileConsumedApproval: false, canPublish: false, canRetryPublication, canReverse: false, canSupersede: false }, ...extra };
  api.list.mockResolvedValue({ surface: 'OFFICE_LIST', items: [item] });
  api.getHistory.mockResolvedValue({ surface: 'OFFICE_HISTORY', disclosureId: 'root-1', currentEffectiveVersionId: null, items: [item] });
  api.getDetail.mockResolvedValue({ ...item, lines: [], approval: { officeRequestedAt: null, officeApprovedAt: null, contentApprovedAt: null },
    delivery: { state: deliveryState, sendRequestedAt: null, providerAcceptedAt: null, publishedAt: null }, supersedesVersionId: null,
    supersededByVersionId: null, correctionReason: null, reversedAt: null, cancelledAt: null });
  api.listPreparationSources.mockResolvedValue({ surface: 'OFFICE_PREPARATION_SOURCES', items: [{ preparationReference: 'ref-1', canCreateFinancialDisclosure: false,
    officeFileNumber: 'BÜRO-1', postedAt: '2026-12-01T10:00:00.000Z', currency: 'TRY', totalAmount: '1.00',
    existingDisclosure: { disclosureId: 'root-1', currentVersionId: 'v1', status, ...extra } }] });
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><FinancialDisclosureWorkspace clientId="c1" /></QueryClientProvider>);
  await screen.findByText('Mevcut bildirim kökü');
  await screen.findByText('Sürüm 1');
  await screen.findByText('Kalem bulunmuyor.');
}
beforeEach(() => {
  vi.resetAllMocks();
  api.getPreview.mockResolvedValue({ surface: 'OFFICE_PREVIEW', rendered: { contractVersion: 'ClientFinancialDisclosureRenderV1', subject: 'k', text: 'm' } });
  api.getTimeline.mockResolvedValue({ surface: 'OFFICE_TIMELINE', events: [] });
  api.getRecipientSelection.mockResolvedValue({ surface: 'OFFICE_RECIPIENT_SELECTION', options: [], selectedRecipient: null });
});

describe('F09 Y-37 — teslim rozeti', () => {
  it('belirsiz teslim: hazırlama kaynağı, liste, detay ve geçmişte "Teslim doğrulanamadı"; yeniden gönderme düğmesi yoktur', async () => {
    await open('SEND_FAILED', { deliveryUnverified: true }, 'RECONCILIATION_REQUIRED', false);
    await waitFor(() => expect(screen.getAllByLabelText(UNVERIFIED)).toHaveLength(4));
    expect(screen.queryByLabelText(FAILED)).toBeNull();
    expect(screen.queryByRole('button', { name: /gönderim retry|yeniden (dene|gönder)/i })).toBeNull();
  });

  it('kanıtlı ret: rozet "Gönderim başarısız" kalır; yeniden gönderme düğmesi durur', async () => {
    await open('SEND_FAILED', {}, 'FAILED_RETRY_AVAILABLE', true);
    await waitFor(() => expect(screen.getAllByLabelText(FAILED)).toHaveLength(4));
    expect(screen.queryByLabelText(UNVERIFIED)).toBeNull();
    expect(await screen.findByRole('button', { name: /gönderim retry|yeniden (dene|gönder)/i })).toBeEnabled();
  });

  it.each([['false', { deliveryUnverified: false }], ['tanınmayan değer', { deliveryUnverified: 'UNKNOWN' }]])('alan %s ise ekran belirsizliği kendisi üretmez', async (_name, extra) => {
    await open('SEND_FAILED', extra, 'FAILED_RETRY_AVAILABLE', false);
    expect(screen.getAllByLabelText(FAILED).length).toBeGreaterThan(0);
    expect(screen.queryByLabelText(UNVERIFIED)).toBeNull();
  });

  it('alan başka bir durumla gelirse durumun kendi rozeti gösterilir', async () => {
    await open('PUBLISHED', { deliveryUnverified: true }, 'PUBLISHED', false);
    expect(screen.queryByLabelText(UNVERIFIED)).toBeNull();
    expect(screen.getAllByLabelText('Durum: Yayımlandı').length).toBeGreaterThan(0);
  });
});
