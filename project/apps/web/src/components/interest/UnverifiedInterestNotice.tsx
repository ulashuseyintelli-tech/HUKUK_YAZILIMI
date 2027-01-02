/** Faiz tutarı iç ekranda uyarıyla görünür, dışarı çıkan belgeye yazılmaz (owner kararı 27.12.2026, soru 56-A). */
export const UNVERIFIED_INTEREST_TEXT =
  "Doğrulanmamış: faiz tutarı, resmî kaynaktan doğrulanmamış oranla hesaplandı. Yalnız iç bilgi içindir; belgeye, rapora ya da müvekkile yazmayın.";
export const UNVERIFIED_INTEREST_OUTPUT_TEXT = "Faiz oranı doğrulanana kadar faiz tutarı yazdırılamaz ve dosya olarak indirilemez.";
/** Sunucunun `X-Faiz-Uyari` başlığındaki kod ve kullanıcıya söylenen metin. */
export const UNVERIFIED_INTEREST_CODE = "DOGRULANMAMIS_FAIZ";
export const OLD_DOCUMENT_INTEREST_TEXT =
  "Bu eski belge doğrulanmamış faiz oranı ya da faiz tutarı taşıyor olabilir. Kullanmadan önce faizi kontrol edin; belgeyi bu hâliyle göndermeyin.";

export function UnverifiedInterestNotice({ className = "" }: { className?: string }) {
  return (
    <p role="note" data-testid="unverified-interest" className={`rounded border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 ${className}`}>
      {UNVERIFIED_INTEREST_TEXT}
    </p>
  );
}
