import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

/**
 * Müvekkili yeniden etkinleştiren ekran yok (yalnız PUT /clients/:id). "Önce müvekkili etkinleştirin" diyen her ileti bunu da
 * söyler. Ekran eklenince bu cümle ve web karşılığı (`apps/web/src/lib/client-reactivation.ts`) birlikte kaldırılır.
 */
export const CLIENT_REACTIVATION_UNAVAILABLE = 'Etkinleştirme şu anda uygulama ekranlarından yapılamıyor.';

/**
 * F09 K20 — pasif müvekkile bildirim gönderilmez: elle, toplu ve otomatik gönderimde tek kural, tek metin.
 *
 * Mali bildirim de bu kurala tabidir (owner kararı 3, 24.12.2026); kendi taşıma yolunu kullandığı için denetimi
 * `ClientFinancialDisclosurePublicationService.assertClientActive` içindedir.
 */
export const CLIENT_INACTIVE = {
  code: 'CLIENT_INACTIVE',
  message: `Müvekkil pasif; ileti gönderilmedi. Göndermek için önce müvekkili etkinleştirin. ${CLIENT_REACTIVATION_UNAVAILABLE}`,
  retryable: false,
} as const;

/** Gönderilmeyen bildirimin kaydına yazılan sabit neden. */
export const CLIENT_INACTIVE_REASON = 'client-inactive';

/** Son denetim okuma hatasıyla tamamlanamadı: taşıyıcı çağrılmadı, müvekkilin durumu bilinmiyor. */
export const PRE_SEND_CHECK_INCOMPLETE_REASON = 'pre-send-check-incomplete';
export const PRE_SEND_CHECK_INCOMPLETE_MESSAGE = 'Gönderim öncesi son denetim tamamlanamadı; ileti gönderilmedi, tekrar deneyin';

/** Taşıyıcı çağrılmadan önce yazılan ret nedenleri: ileti kesin çıkmamıştır. Sağlayıcı reddi ve belirsiz sonuç bu kümede yer almaz. */
export const NEVER_REACHED_CARRIER_REASONS = [CLIENT_INACTIVE_REASON, PRE_SEND_CHECK_INCOMPLETE_REASON] as const;

/**
 * Taşıyıcıdan hemen önceki etkinlik denetimi (owner kararı 3): ilk denetimden sonra, ayar okunurken ya da onay işlenirken
 * pasifleşen müvekkile ileti çıkmaz. Çağıranlar: ClientNotificationService.assertBeforeCarrier, ExpenseSendApprovalService.begin.
 */
export async function assertClientStillActive(db: Pick<Prisma.TransactionClient, 'client'>, tenantId: string, clientId: string): Promise<void> {
  const client = await db.client.findFirst({ where: { id: clientId, tenantId }, select: { isActive: true } });
  if (!client) throw new BadRequestException('Müvekkil bulunamadı');
  if (client.isActive === false) throw new BadRequestException(CLIENT_INACTIVE);
}

export const isClientInactiveError = (error: unknown): boolean =>
  error instanceof BadRequestException && (error.getResponse() as { code?: unknown }).code === CLIENT_INACTIVE.code;
