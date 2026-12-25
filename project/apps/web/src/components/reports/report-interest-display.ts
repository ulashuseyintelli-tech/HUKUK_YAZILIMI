import { getInterestReadDisplayLabel, isApiInterestTypeCode } from "@/lib/interest-type-resolver";

/** Rapor tutarı: sunucu null gönderdiyse (faiz hesaplanamadı) 0 değil "Hesaplanamadı". */
export const formatReportAmount = (amount: number | null, currency = "TRY"): string =>
  amount == null ? "Hesaplanamadı" : new Intl.NumberFormat("tr-TR", { style: "currency", currency }).format(amount);

/** Raporun faiz türü: motor kodu ya da eski kayıt değeri → Türkçe etiket. */
export const reportInterestTypeLabel = (type?: string | null): string =>
  type === "KARMA" ? "Birden çok faiz türü" : getInterestReadDisplayLabel(
    type === "NO_INTEREST" ? { interestAccrualStatus: type } : type && isApiInterestTypeCode(type) ? { interestTypeCode: type } : { interestType: type },
  ) ?? "-";
