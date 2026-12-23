import type { ApiHttpError } from '@/lib/api-error';

/** F09 Y-33: kısıtlı kurulumun red kodları (sunucu: common/f03-read.guard, common/f03-role-refusal). */
const CLOSED_CODES: readonly unknown[] = ['F03_READ_ONLY', 'F03_ROLE_DENIED'];

/** Red, kişinin yetkisinden değil kısıtlı kurulumdan mı geliyor. */
export function isRestrictedProfileRefusal(cause: unknown): boolean {
  const error = cause as Partial<ApiHttpError> | null;
  return error?.status === 403 && CLOSED_CODES.includes((error.body as { code?: unknown } | null | undefined)?.code);
}

/** Kapalı bölümün sorgu sonucu. Sunucunun boş (`null`) yanıtından ayrıdır: o, hata olarak kalır. */
export const SECTION_CLOSED = 'SECTION_CLOSED';

/**
 * Kapalı bölüm hata değil, sonuçtur: sorgu başarıyla `SECTION_CLOSED` döner; böylece istek yinelenmez ve ekran yeniden
 * denetmez. Başka her hata olduğu gibi yükselir.
 */
export async function readUnlessSectionClosed<T>(read: Promise<T>): Promise<T | typeof SECTION_CLOSED> {
  try {
    return await read;
  } catch (cause) {
    if (isRestrictedProfileRefusal(cause)) return SECTION_CLOSED;
    throw cause;
  }
}

export function DisclosureSectionClosed() {
  return (
    <p role="status" className="rounded-lg border border-gray-200 bg-gray-50 p-4 text-sm text-gray-700">
      Bu bölüm bu kurulumda kapalı. Gerekiyorsa sistem yöneticinize başvurun.
    </p>
  );
}
