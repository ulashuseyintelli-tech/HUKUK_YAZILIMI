import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { OfficeApprovalSummary } from '@/lib/api/office-approval';
import {
  clientFinancialDisclosureApi,
  OFFICE_DISCLOSURE_TIMELINE_EVENT_TYPES,
  type OfficeDisclosureDetail,
  type OfficeDisclosureSummary,
  type OfficeDisclosureTimelineEvent,
} from '@/lib/api/client-financial-disclosure';
import { apiClient } from '@/lib/api/client';

vi.mock('@/lib/api/client', () => ({ apiClient: { post: vi.fn() } }));

/**
 * FINAL-R03 Z — sunucunun döndüğü `blockedReason` (B03-b, K-EK-03) ve gönderimi kapatma alanları (F09 K1 / K5) ortak API
 * tiplerindedir. Sabitler tip dökümü (`as`) içermez: alan tipten düşerse `tsc --noEmit` kırılır. Eski sunucuda alanlar yoktur.
 */
const TALEP: OfficeApprovalSummary = {
  id: 't1', actionCode: 'CHANGE_STATUS', targetType: 'LegalCase', targetRef: 'c1', status: 'PENDING_APPROVAL', executionStatus: 'NOT_RUN',
  requesterUserId: 'k1', approverUserId: null, hasReplacement: false, reason: null, createdAt: '2026-12-01T09:00:00Z', decidedAt: null, expiresAt: null,
};
const OZET: OfficeDisclosureSummary = {
  disclosureId: 'd1', versionId: 'v1', version: 1, status: 'CANCELLED', clientName: 'Örnek Müvekkil', officeFileNumber: 'BÜRO-1', currency: 'TRY',
  totalCollected: '0', clientNetAmount: '0', updatedAt: '2026-12-01T09:00:00Z', publishedAt: null, isCurrentEffective: false,
  actions: {
    canRequestOfficeApproval: false, canCompleteOfficeApproval: false, canRequestContentApproval: false, canCompleteContentApproval: false,
    canReconcileConsumedApproval: false, canPublish: false, canRetryPublication: false, canReverse: false, canSupersede: false,
  },
};
const DETAY: OfficeDisclosureDetail = {
  ...OZET, lines: [], approval: { officeRequestedAt: null, officeApprovedAt: null, contentApprovedAt: null },
  delivery: { state: 'NOT_REQUESTED', sendRequestedAt: null, providerAcceptedAt: null, publishedAt: null },
  supersedesVersionId: null, supersededByVersionId: null, correctionReason: null, reversedAt: null, cancelledAt: null,
};

describe('Z — ofis onayı ve finansal bildirim sözleşme tipleri', () => {
  it('karara kapalı talebin neden kodu özet yanıtın parçasıdır; eski sunucuda yoktur', () => {
    const kapali: OfficeApprovalSummary = { ...TALEP, blockedReason: 'REQUESTER_IDENTITY_UNPROVEN' };
    expect([kapali.blockedReason, TALEP.blockedReason]).toEqual(['REQUESTER_IDENTITY_UNPROVEN', undefined]);
  });

  it('kapatılan gönderim özet, detay ve çizelge tiplerinde taşınır; eski sunucuda alanlar yoktur', () => {
    const ozet: OfficeDisclosureSummary = { ...OZET, sendClosed: true };
    const detay: OfficeDisclosureDetail = {
      ...DETAY, sendClosed: true, delivery: { ...DETAY.delivery, state: 'SEND_CLOSED' }, correctionAmountsUnchanged: null,
      sendClosure: { state: 'CLOSED', canClose: false, availableAt: null, mayHaveReachedClient: true },
    };
    const olay: OfficeDisclosureTimelineEvent = { type: 'SEND_CLOSED', occurredAt: '2026-12-01T09:00:00Z', actor: 'OFFICE_USER' };
    expect([ozet.sendClosed, detay.delivery.state, detay.sendClosure?.state]).toEqual([true, 'SEND_CLOSED', 'CLOSED']);
    expect(OFFICE_DISCLOSURE_TIMELINE_EVENT_TYPES).toContain(olay.type);
    expect([DETAY.sendClosed, DETAY.sendClosure, DETAY.correctionAmountsUnchanged]).toEqual([undefined, undefined, undefined]);
  });
});

describe('Z — gönderimi kapatma komutu ortak istemcidedir', () => {
  beforeEach(() => vi.clearAllMocks());

  it('gerekçeyi ve ekranın gördüğü durumu gönderir', async () => {
    vi.mocked(apiClient.post).mockResolvedValue({ data: { disclosureVersionId: 'v/1', status: 'CANCELLED', baska: 'alan' } });
    await expect(clientFinancialDisclosureApi.closeSend('v/1', 'Yanıt yok', 'SEND_FAILED'))
      .resolves.toEqual({ disclosureVersionId: 'v/1', status: 'CANCELLED' });
    expect(apiClient.post).toHaveBeenCalledExactlyOnceWith('/client-financial-disclosures/v%2F1/close-send', { reason: 'Yanıt yok', expectedStatus: 'SEND_FAILED' });
  });

  it.each([null, { disclosureVersionId: 'baska', status: 'CANCELLED' }, { disclosureVersionId: 'v1', status: 'SEND_FAILED' }])(
    'doğrulanamayan yanıt başarı sayılmaz: %j', async (data) => {
      vi.mocked(apiClient.post).mockResolvedValue({ data });
      await expect(clientFinancialDisclosureApi.closeSend('v1', 'x', 'SEND_FAILED')).rejects.toThrow('Disclosure send closure result unavailable');
    });
});
