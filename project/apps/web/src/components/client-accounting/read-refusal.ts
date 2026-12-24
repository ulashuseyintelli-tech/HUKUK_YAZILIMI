import { toActionError } from '@/lib/action-error';

/** Kullanıcıya neden sayılmayan sunucu metni: makine kodu (ör. E2_ACTOR_REQUIRED) ve çerçevenin İngilizce varsayılanı. */
const NOT_A_REASON = /^[A-Z][A-Z0-9_]+$|^(Unauthorized|Forbidden( resource)?|Internal server error)$/;

/**
 * Y-40, Y-73, Y-76: cari, ekstre ve avans okumasının hata metni. Sunucu nedeni yazdıysa (ör. "tüm masraflarını görme yetkiniz olmadığı için…") o gösterilir;
 * yanıt yoksa ya da güvenli ileti gelmediyse ekranın kendi metni kalır (ağ hatasının "işlem yapılmadı" dili okumada kullanılmaz).
 */
export function readRefusalText(error: unknown, fallback: string): string {
  const { message, transient } = toActionError(error, fallback);
  return transient || NOT_A_REASON.test(message) ? fallback : message;
}
