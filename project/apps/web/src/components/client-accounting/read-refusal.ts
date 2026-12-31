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

/**
 * Sayfada seçili dosyanın masraf okuması 404 dönerse neden yazılır. Sunucu görünmeyen ile bulunmayan dosyayı bilerek ayırmaz; metin de ayırmaz.
 *
 * <remarks>Çağrıldığı yerler: müvekkil cari sayfasının masraf ve avans kartları</remarks>
 */
export const caseExpenseRefusalText = (error: unknown): string =>
  (error as { status?: number } | null)?.status === 404
    ? 'Bu dosyanın masraf ve avans bilgisi size açık değil. Dosyada görevli değilseniz görevlendirme için büro yöneticisine başvurun.'
    : readRefusalText(error, 'Yüklenemedi.');

/** Yalnız kodla dönen ekstre işlemi retlerinin Türkçe karşılığı. Sunucu kodu sözleşmedir ve değişmez; metin yalnız burada yazılır. */
const STATEMENT_CHANGED = 'Bu ekstre başka bir işlemle değişmiş. Sayfayı yenileyip güncel durumu kontrol edin.';
const STATEMENT_ACTION_REASONS: Record<string, string> = {
  E2_DELIVERY_BOUND_SET: 'Bu belge setinin gönderimi daha önce denenmiş; bu yüzden yenilenemez ve geçersiz kılınamaz. Dönemi müvekkille elle değerlendirin.',
  E2_SET_NOT_ACTIVE: STATEMENT_CHANGED,
  E2_SET_CHANGED: STATEMENT_CHANGED,
  E2_CONCURRENT_SET_CHANGE: STATEMENT_CHANGED,
  E2_ACTIVE_SET_EXISTS: 'Bu dönemin geçerli bir belge seti zaten var; yenisini oluşturmak yerine onu yenileyin.',
  E2_SOURCE_PARENT_NOT_PROVEN: 'Dönemdeki bir hareketin dosya ya da müvekkil bağı doğrulanamadı; önce kaynak kaydı düzeltin.',
  E2_COMPLETE_CLIENT_SCOPE_REQUIRED: 'Müvekkilin bütün dosyalarını görme yetkiniz olmadığı için bu işlem yapılamadı.',
};

/** İşlem (yazma) reddinin metni: bilinen kod Türkçe nedene çevrilir, bilinmeyen kod gösterilmez; bağlantı hatasının "işlem yapılmadı" dili korunur. */
export function actionRefusalText(error: unknown, fallback: string): string {
  const { message, code } = toActionError(error, fallback);
  const known = [code, message].find((text) => text !== undefined && Object.hasOwn(STATEMENT_ACTION_REASONS, text));
  return known ? STATEMENT_ACTION_REASONS[known] : NOT_A_REASON.test(message) ? fallback : message;
}
