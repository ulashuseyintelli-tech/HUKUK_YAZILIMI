import { CLIENT_REACTIVATION_UNAVAILABLE } from '@/lib/client-reactivation';

/** Owner kararı 3: pasif müvekkile mali bildirim gönderilmez. Karar sunucudadır; ekran yalnız nedeni yazar. */
export const DISCLOSURE_CLIENT_INACTIVE_TEXT =
  `Müvekkil pasif; mali bildirim gönderilmez ve müvekkil portalında yayımlanmaz. Göndermek için önce müvekkili etkinleştirin. ${CLIENT_REACTIVATION_UNAVAILABLE}.`;

/** Sağlayıcı kabulünden sonra: e-posta gitmiştir, yalnız portal yayımı durur. */
export const DISCLOSURE_ACCEPTED_CLIENT_INACTIVE_TEXT =
  `E-posta sağlayıcı tarafından kabul edildi; müvekkil pasif olduğu için portalda yayımlanmadı. Müvekkil etkinleştirilince yayın, e-posta yeniden gönderilmeden tamamlanabilir. ${CLIENT_REACTIVATION_UNAVAILABLE}.`;

/** Pasif müvekkil reddinin metni; başka hatada `null`. */
export const disclosureClientInactiveText = (cause: unknown): string | null => {
  const code = (cause as { body?: { code?: unknown } } | null)?.body?.code;
  if (code === 'DISCLOSURE_PUBLICATION_ACCEPTED_CLIENT_INACTIVE') return DISCLOSURE_ACCEPTED_CLIENT_INACTIVE_TEXT;
  return code === 'DISCLOSURE_PUBLICATION_CLIENT_INACTIVE' ? DISCLOSURE_CLIENT_INACTIVE_TEXT : null;
};
