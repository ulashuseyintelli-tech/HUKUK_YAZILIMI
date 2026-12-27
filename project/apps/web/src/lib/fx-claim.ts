/**
 * Dövizli alacağın talep biçimi alanları (K-20). Seçenekler ve hukuki uyarılar sunucudan gelir; burada yalnız form değeri tutulur.
 *
 * Çağrıldığı yerler: yeni dosya sihirbazı, FxClaimFields, FxClaimCard.
 */
export interface FxClaimValue {
  fxClaimForm: string;
  /** Kur günü (YYYY-MM-DD) */
  exchangeDate: string;
  fxRateType: string;
  fxRate: string;
  fxRateSource: string;
  fxTlEquivalent: string;
}

export const EMPTY_FX_CLAIM: FxClaimValue = { fxClaimForm: "", exchangeDate: "", fxRateType: "", fxRate: "", fxRateSource: "", fxTlEquivalent: "" };

export const FX_RATE_TYPE_LABELS: Record<string, string> = { EFEKTIF_SATIS: "Efektif satış", DOVIZ_SATIS: "Döviz satış" };

/** Kaydetmeden önce yazılması gereken ilk eksik; yoksa null. Son denetim sunucudadır. */
export function fxClaimGap(value: FxClaimValue): string | null {
  if (!value.fxClaimForm) return "Alacak dövizli: döviz talep biçimini seçin.";
  if (value.fxClaimForm === "VADE_KURU" && !value.exchangeDate) return "Vade günündeki kur seçildi: kur günü olarak vade gününü yazın.";
  if (value.fxClaimForm === "TL_KARSILIGI" && !value.fxTlEquivalent) return "Türk Lirası karşılığını yazın.";
  if ((value.fxRate || value.fxTlEquivalent) && !value.exchangeDate) return "Kurun hangi güne ait olduğunu yazın.";
  if (value.fxRate && !value.fxRateSource.trim()) return "Kurun kaynağını yazın.";
  return null;
}

/** İstek alanları. `clearEmpty`: boş alan kayıttan silinir (düzenleme); yoksa hiç gönderilmez (yeni dosya). */
export function fxClaimPayload(value: FxClaimValue, clearEmpty = false) {
  const empty = clearEmpty ? null : undefined;
  return {
    fxClaimForm: value.fxClaimForm || empty,
    exchangeDate: value.exchangeDate || empty,
    fxRateType: value.fxRateType || empty,
    fxRate: value.fxRate ? Number(value.fxRate) : empty,
    fxRateSource: value.fxRateSource.trim() || empty,
    fxTlEquivalent: value.fxTlEquivalent ? Number(value.fxTlEquivalent) : empty,
  };
}
