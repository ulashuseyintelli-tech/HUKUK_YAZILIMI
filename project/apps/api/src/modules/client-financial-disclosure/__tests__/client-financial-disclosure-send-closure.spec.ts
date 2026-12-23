/** @jest-environment node */
import type { DisclosureDeliveryEvidenceVersion } from '../client-financial-disclosure-delivery-evidence';
import {
  CLIENT_FINANCIAL_DISCLOSURE_SEND_IN_PROGRESS_WINDOW_MS,
  loadDisclosureSendClosure,
} from '../client-financial-disclosure-send-closure';

/**
 * F09 K1 / K2 — gönderim kapatma kuralının tablosu (saf). Komut ve ekran bu tek kuralı kullanır; gerçek HTTP +
 * PostgreSQL kanıtı `client-financial-disclosure-send-closure-k1.http.db-gated.integration.spec.ts` içindedir.
 */
describe('F09 K1 / K2 — gönderim kapatma kuralı', () => {
  const claimedAt = new Date('2026-12-01T09:00:00.000Z');
  const acceptedAt = new Date('2026-12-01T09:00:05.000Z');
  const HOUR = 60 * 60 * 1000;

  const row = (over: Partial<DisclosureDeliveryEvidenceVersion>): DisclosureDeliveryEvidenceVersion => ({
    id: 'surum', tenantId: 'buro', disclosureId: 'bildirim', version: 1, status: 'SEND_FAILED', sendRequestedAt: claimedAt,
    providerMessageId: null, providerAcceptedAt: null, sendFailureCode: 'SMTP_550', publishedAt: null, ...over,
  });
  const outcome = (action: 'SENT' | 'SEND_FAILED', metadata: Record<string, unknown> | null) => ({
    tenantId: 'buro', entityId: 'surum', action: `CLIENT_FINANCIAL_DISCLOSURE_${action}`,
    metadata: metadata && { disclosureId: 'bildirim', version: 1, provider: 'smtp', sendRequestedAt: claimedAt.toISOString(), ...metadata },
  });
  const rejected = outcome('SEND_FAILED', { deliveryOutcome: 'REJECTED', failureCode: 'SMTP_550' });
  const uncertain = outcome('SEND_FAILED', { deliveryOutcome: 'INDETERMINATE', failureCode: 'ETIMEDOUT' });
  const sent = outcome('SENT', { providerMessageId: 'ileti', providerAcceptedAt: acceptedAt.toISOString() });
  const verdict = (version: Partial<DisclosureDeliveryEvidenceVersion>, outcomes: unknown[], nowMs = claimedAt.getTime() + HOUR) => {
    const findMany = jest.fn().mockResolvedValue(outcomes);
    return { findMany, result: loadDisclosureSendClosure({ auditLog: { findMany } } as never, row(version), nowMs) };
  };

  it.each<[string, Partial<DisclosureDeliveryEvidenceVersion>, unknown[], 'REJECTED' | 'UNKNOWN']>([
    ['kesin reddedilmiş gönderim', {}, [rejected], 'REJECTED'],
    ['iki denemesi de kesin reddedilmiş gönderim', {}, [outcome('SEND_FAILED', { deliveryOutcome: 'REJECTED', failureCode: 'SMTP_550', sendRequestedAt: '2026-11-30T09:00:00.000Z' }), rejected], 'REJECTED'],
    ['kesin retten sonra serbest bırakılmış gönderim', { status: 'SEND_PENDING', sendRequestedAt: null, sendFailureCode: null }, [rejected], 'REJECTED'],
    ['sonucu belirsiz gönderim', { sendFailureCode: 'ETIMEDOUT' }, [uncertain], 'UNKNOWN'],
    ['ret kaydı satırdaki hata koduyla tutmuyor', { sendFailureCode: 'BASKA_KOD' }, [rejected], 'UNKNOWN'],
    ['ret kaydı başka bir denemeye ait', { sendRequestedAt: acceptedAt }, [rejected], 'UNKNOWN'],
    ['denemelerden biri belirsiz', {}, [uncertain, rejected], 'UNKNOWN'],
    ['önceki denemesi belirsiz, sonuncusu reddedilmiş gönderim', {}, [outcome('SEND_FAILED', { deliveryOutcome: 'INDETERMINATE', failureCode: 'ETIMEDOUT', sendRequestedAt: '2026-11-30T09:00:00.000Z' }), rejected], 'UNKNOWN'],
    ['serbest bırakılmış ama denemelerinden biri belirsiz gönderim', { status: 'SEND_PENDING', sendRequestedAt: null, sendFailureCode: null }, [uncertain, rejected], 'UNKNOWN'],
    ['sonuç kaydı içeriksiz', {}, [outcome('SEND_FAILED', null)], 'UNKNOWN'],
    ['sonuç kaydı olmayan eski kayıt', { sendRequestedAt: null }, [], 'UNKNOWN'],
    ['yanıt vermeden kesilmiş gönderim', { status: 'SEND_PENDING', sendFailureCode: null }, [], 'UNKNOWN'],
    ['sahiplenmesi boş ama hata kodu taşıyan gönderim', { status: 'SEND_PENDING', sendRequestedAt: null }, [], 'UNKNOWN'],
  ])('%s kapatılabilir', async (_name, version, outcomes, deliveryEvidence) => {
    await expect(verdict(version, outcomes).result).resolves.toEqual({ state: 'AVAILABLE', deliveryEvidence });
  });

  it.each<[string, Partial<DisclosureDeliveryEvidenceVersion>, unknown[]]>([
    ['kabul edilmiş', { status: 'SEND_PENDING', sendFailureCode: null, providerMessageId: 'ileti', providerAcceptedAt: acceptedAt }, [sent]],
    ['kabul edilmiş ama gönderim sırasında mührü değişmiş', { status: 'SEND_PENDING', sendFailureCode: 'DISCLOSURE_SEND_SEAL_CHANGED', providerMessageId: 'ileti', providerAcceptedAt: acceptedAt }, [sent]],
    ['yalnız ileti kimliği yazılı', { providerMessageId: 'ileti' }, []],
    ['yalnız kabul zamanı yazılı', { providerAcceptedAt: acceptedAt }, []],
    ['kabulü yalnız denetim kaydında', { status: 'SEND_PENDING', sendFailureCode: null }, [sent]],
    ['kabul kaydı içeriksiz', {}, [rejected, outcome('SENT', null)]],
  ])('K2: %s gönderim kapatılamaz (süre geçse de)', async (_name, version, outcomes) => {
    await expect(verdict(version, outcomes, claimedAt.getTime() + 1000 * HOUR).result).resolves.toEqual({ state: 'PROVIDER_ACCEPTED' });
  });

  it('sonucu yazılmamış gönderim güvenlik süresi boyunca kapatılamaz; sınır tam 15. dakikadadır', async () => {
    const pending = { status: 'SEND_PENDING', sendFailureCode: null };
    const limit = claimedAt.getTime() + CLIENT_FINANCIAL_DISCLOSURE_SEND_IN_PROGRESS_WINDOW_MS;
    expect(CLIENT_FINANCIAL_DISCLOSURE_SEND_IN_PROGRESS_WINDOW_MS).toBe(15 * 60 * 1000);
    for (const now of [claimedAt.getTime() - 1, claimedAt.getTime(), limit - 1]) {
      await expect(verdict(pending, [], now).result).resolves.toEqual({ state: 'SEND_IN_PROGRESS', availableAt: new Date(limit) });
    }
    await expect(verdict(pending, [], limit).result).resolves.toEqual({ state: 'AVAILABLE', deliveryEvidence: 'UNKNOWN' });
    // Sonucu yazılmış (SEND_FAILED) gönderimde sağlayıcı yanıt vermiştir; süre aranmaz.
    await expect(verdict({}, [rejected], claimedAt.getTime()).result).resolves.toEqual({ state: 'AVAILABLE', deliveryEvidence: 'REJECTED' });
  });

  it('hiç gönderilmemiş, yayımlanmış ve kapanmış sürüm bu yolun konusu değildir', async () => {
    await expect(verdict({ status: 'SEND_PENDING', sendRequestedAt: null, sendFailureCode: null }, []).result).resolves.toEqual({ state: 'NOT_APPLICABLE' });
    for (const status of ['DRAFT', 'OFFICE_APPROVAL_PENDING', 'OFFICE_APPROVED', 'CONTENT_APPROVAL_PENDING', 'CONTENT_APPROVED', 'PUBLISHED', 'SUPERSEDED', 'REVERSED', 'CANCELLED']) {
      const { findMany, result } = verdict({ status }, [rejected]);
      await expect(result).resolves.toEqual({ state: 'NOT_APPLICABLE' });
      expect(findMany).not.toHaveBeenCalled();
    }
    await expect(verdict({ status: 'SEND_PENDING', publishedAt: acceptedAt }, []).result).resolves.toEqual({ state: 'NOT_APPLICABLE' });
  });

  it('gönderim izleri yalnız aynı büronun aynı sürümü için okunur', async () => {
    const { findMany, result } = verdict({}, [rejected]);
    await result;
    expect(findMany.mock.calls[0][0].where).toEqual({
      tenantId: 'buro', entityType: 'ClientFinancialDisclosureVersion', entityId: 'surum',
      action: { in: ['CLIENT_FINANCIAL_DISCLOSURE_SENT', 'CLIENT_FINANCIAL_DISCLOSURE_SEND_FAILED'] },
    });
  });
});
