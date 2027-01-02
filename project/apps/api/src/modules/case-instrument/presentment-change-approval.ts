import { ConflictException } from '@nestjs/common';
import { CHECK_PRESENTMENT_CHANGE_INTENT_VERSION, CLAIM_ITEM_CASE_TARGET_TYPE } from '../claim-item/claim-item-approval.constants';
import { stableJsonHash } from '../permission-diagnostics/guided-edge/canonical-json';

/**
 * S32 — yazılmış çek ibraz gününün değişikliği mevcut "yüksek etkili kalem değişikliği" onayından geçer (aynı iki kişi kuralı).
 * Talep hiçbir çek kaydını değiştirmez; gün onay yürütmesinde yazılır. SAF modül.
 */
export interface PresentmentChangeIntent {
  version: typeof CHECK_PRESENTMENT_CHANGE_INTENT_VERSION;
  caseId: string;
  instrumentId: string;
  serialNo: string;
  /** Talep anındaki gün ve dayanak; yürütme bunlarla karşılaştırır. */
  before: { presentmentDate: string; sourceReference: string | null };
  after: { presentmentDate: string; sourceReference: string };
  reason: string;
}

export const PRESENTMENT_CHANGE_REQUESTED_MESSAGE =
  'İbraz günü değişikliği onaya gönderildi. İkinci bir kişinin onayından sonra uygulanır; o zamana kadar kayıtlı gün ve faiz değişmez.';

/** Bir çek için aynı anda tek bekleyen talep. Çağrıldığı yerler: CaseInstrumentService.requestPresentmentChange() */
export const presentmentChangeKey = (instrumentId: string): string => `check-presentment-change:${instrumentId}`;

/** Aynı değişiklik yeniden gönderilirse aynı talep döner. Çağrıldığı yerler: CaseInstrumentService.requestPresentmentChange() */
export const presentmentChangeDigest = (intent: Pick<PresentmentChangeIntent, 'before' | 'after' | 'reason'>): string =>
  stableJsonHash({ before: intent.before, after: intent.after, reason: intent.reason });

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Kayıtlı niyeti doğrulayarak okur; bozuk kayıt uygulanmaz. Çağrıldığı yerler: CaseInstrumentService.applyApprovedPresentmentChangeInTx() */
export function readPresentmentChangeIntent(req: { targetType: string; targetRef: string; savedIntent: unknown }): PresentmentChangeIntent {
  const value = req.savedIntent as Partial<PresentmentChangeIntent> | null;
  const valid = value?.version === CHECK_PRESENTMENT_CHANGE_INTENT_VERSION
    && req.targetType === CLAIM_ITEM_CASE_TARGET_TYPE && typeof value.caseId === 'string' && value.caseId === req.targetRef
    && typeof value.instrumentId === 'string' && value.instrumentId.length > 0
    && DAY.test(String(value.before?.presentmentDate)) && DAY.test(String(value.after?.presentmentDate))
    && typeof value.after?.sourceReference === 'string' && value.after.sourceReference.trim().length >= 3
    && typeof value.reason === 'string' && value.reason.trim().length > 0;
  if (!valid) throw new ConflictException({ code: 'PRESENTMENT_CHANGE_INTENT_INVALID', message: 'İbraz günü değişikliği talebi geçersiz; uygulanmadı.' });
  return value as PresentmentChangeIntent;
}
