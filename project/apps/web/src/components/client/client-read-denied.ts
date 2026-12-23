import type { ApiHttpError } from '@/lib/api-error';

/**
 * F09 Y-34: müvekkil kartı okuma reddinin (403) ekrandaki nedeni. Sunucu bu reddi iletisiz döner; `CLIENT_READ_DENIED`
 * yalnız USER / ADMIN olmayan hesaba verilir (client-object-scope). Kapsam dışı müvekkil 404'tür. Sunucu ileti
 * gönderdiyse ya da hata 403 değilse `null` döner: çağıran bugünkü metnini gösterir.
 */
export function clientReadDeniedText(cause: unknown): string | null {
  const error = cause as Partial<ApiHttpError> | null | undefined;
  const body = error?.body as { code?: unknown; message?: unknown } | null | undefined;
  if (error?.status !== 403 || body?.message) return null;
  return body?.code === 'CLIENT_READ_DENIED'
    ? 'Müvekkil kartı Görüntüleyici (VIEWER) hesaplara kapalı. Kartı görmeniz gerekiyorsa büro yöneticisinden hesabınızın rolünü değiştirmesini isteyin.'
    : 'Bu müvekkil kartını görme yetkiniz yok. Kartı görmeniz gerekiyorsa büro yöneticisine başvurun.';
}
