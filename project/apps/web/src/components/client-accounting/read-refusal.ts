import { toActionError } from '@/lib/action-error';

/**
 * Y-40: cari okumasının hata metni. Sunucu nedeni yazdıysa (ör. "tüm masraflarını görme yetkiniz olmadığı için…") o gösterilir;
 * yanıt yoksa ya da güvenli ileti gelmediyse ekranın kendi metni kalır (ağ hatasının "işlem yapılmadı" dili okumada kullanılmaz).
 */
export function readRefusalText(error: unknown, fallback: string): string {
  const { message, transient } = toActionError(error, fallback);
  return transient ? fallback : message;
}
