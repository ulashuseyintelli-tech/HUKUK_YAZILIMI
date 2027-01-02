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

interface PrincipalRecord {
  currency?: string | null;
  principalAmount?: unknown;
  claimItems?: Array<{ itemType?: string; currency?: string; status?: string; amount?: unknown; demandedAmount?: unknown }> | null;
}

/** Dosyanın kendi para birimindeki kayıtlı asıl alacağı; alacak kalemi yoksa dosyadaki eski tutar, o da yoksa null. */
export function recordedPrincipal(record: PrincipalRecord): number | null {
  const items = (record.claimItems ?? []).filter(
    (item) => item.itemType === "PRINCIPAL" && item.currency === record.currency && item.status !== "CANCELLED" && item.status !== "WAIVED",
  );
  if (items.length > 0) return items.reduce((sum, item) => sum + Number(item.demandedAmount ?? item.amount), 0);
  return record.principalAmount == null ? null : Number(record.principalAmount);
}

/**
 * Türk Lirası karşılığı, asıl alacağın yazılan kurla bulunan tutarından bir kuruştan fazla ayrılıyorsa uyarı; yoksa null.
 * Karşılık faiz ve yan alacağı da içerebilir: yüksek olan yalnız uyarılır, düşük olan kaydedilmez (`low`).
 */
export function fxEquivalentNote(value: FxClaimValue, principal: number | null | undefined): { low: boolean; text: string } | null {
  if (!principal || !value.fxRate || !value.fxTlEquivalent) return null;
  const expected = Math.round(principal * Number(value.fxRate) * 100);
  const difference = Math.round(Number(value.fxTlEquivalent) * 100) - expected;
  if (Math.abs(difference) <= 1) return null;
  const amount = (expected / 100).toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const low = difference < 0;
  return {
    low,
    text: low
      ? `Türk Lirası karşılığı, asıl alacağın yazdığınız kurla bulunan tutarından (${amount} TL) düşük. Kuru ya da karşılığı düzeltin.`
      : `Türk Lirası karşılığı, asıl alacağın yazdığınız kurla bulunan tutarından (${amount} TL) yüksek. Faiz ve yan alacak dahil değilse kuru ve karşılığı kontrol edin.`,
  };
}

/** Kaydetmeden önce yazılması gereken ilk eksik; yoksa null. Son denetim sunucudadır. */
export function fxClaimGap(value: FxClaimValue, principal?: number | null): string | null {
  if (!value.fxClaimForm) return "Alacak dövizli: döviz talep biçimini seçin.";
  if (value.fxClaimForm === "VADE_KURU" && !value.exchangeDate) return "Vade günündeki kur seçildi: kur günü olarak vade gününü yazın.";
  if (value.fxClaimForm === "TL_KARSILIGI" && !value.fxTlEquivalent) return "Türk Lirası karşılığını yazın.";
  if ((value.fxRate || value.fxTlEquivalent) && !value.exchangeDate) return "Kurun hangi güne ait olduğunu yazın.";
  if (value.fxRate && !value.fxRateSource.trim()) return "Kurun kaynağını yazın.";
  const note = fxEquivalentNote(value, principal);
  return note?.low ? note.text : null;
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
