import { CLIENT_REACTIVATION_UNAVAILABLE } from '@/lib/client-reactivation';

/** Owner kararı 3: pasif müvekkile mali bildirim gönderilmez. Karar sunucudadır; ekran yalnız nedeni yazar. */
export const DISCLOSURE_CLIENT_INACTIVE_TEXT =
  `Müvekkil pasif; mali bildirim gönderilmez ve müvekkil portalında yayımlanmaz. Göndermek için önce müvekkili etkinleştirin. ${CLIENT_REACTIVATION_UNAVAILABLE}.`;

export const isDisclosureClientInactiveError = (cause: unknown): boolean =>
  ((cause as { body?: { code?: unknown } } | null)?.body?.code) === 'DISCLOSURE_PUBLICATION_CLIENT_INACTIVE';
