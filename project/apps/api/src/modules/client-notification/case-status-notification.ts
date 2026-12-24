import { BadRequestException } from '@nestjs/common';

/** Dosya durumu bildirimi (varsayılan şablon `DOSYA_DURUMU`): konu ve gövdesi dosya bilgisinden oluşur. */
export const CASE_STATUS_TEMPLATE_CODE = 'DOSYA_DURUMU';
/** Dosyada karşılığı kayıtlı olmayan alanın müvekkile giden metni (boş satır yerine). */
export const CASE_STATUS_FIELD_NOT_RECORDED = 'Henüz kayıtlı değil';
const CASE_STATUS_FIELDS = ['caseFileNumber', 'executionFileNumber', 'executionOfficeName'] as const;

/**
 * R04 (Y-63) — dosya durumu bildirimi dosya seçilmeden ya da boş dosya alanıyla gönderilmez (400). Öteki şablonlara karışmaz;
 * hiç verilmeyen alanı şablon işleme adımı zaten reddeder.
 *
 * @remarks Çağrıldığı yerler: ClientService.sendTemplateNotification(), NotificationDispatcherService.resendForActor()
 */
export function assertCaseStatusNotificationComplete(
  templateCode: string,
  caseId: string | null | undefined,
  tokens: Record<string, unknown> = {},
): void {
  if (templateCode !== CASE_STATUS_TEMPLATE_CODE) return;
  if (!caseId) throw new BadRequestException('Dosya durumu bildirimi göndermeden önce bağlı bir dosya seçin.');
  const blank = CASE_STATUS_FIELDS.some((field) => field in tokens && !String(tokens[field] ?? '').trim());
  if (blank) throw new BadRequestException('Dosya durumu bildirimi boş dosya alanıyla gönderilemez.');
}
