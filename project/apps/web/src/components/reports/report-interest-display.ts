import { DebtorRoleLabels } from "@/types/debtor";
import { getInterestReadDisplayLabel, isApiInterestTypeCode } from "@/lib/interest-type-resolver";

/** Rapor tutarı: sunucu null gönderdiyse (faiz hesaplanamadı) 0 değil "Hesaplanamadı". */
export const formatReportAmount = (amount: number | null, currency = "TRY"): string =>
  amount == null ? "Hesaplanamadı" : new Intl.NumberFormat("tr-TR", { style: "currency", currency }).format(amount);

/** Raporun faiz türü: motor kodu ya da eski kayıt değeri → Türkçe etiket. */
export const reportInterestTypeLabel = (type?: string | null): string =>
  type === "KARMA" ? "Birden çok faiz türü" : getInterestReadDisplayLabel(
    type === "NO_INTEREST" ? { interestAccrualStatus: type } : type && isApiInterestTypeCode(type) ? { interestTypeCode: type } : { interestType: type },
  ) ?? "-";

const yuzde = (rate: number) => `%${rate.toLocaleString("tr-TR", { maximumFractionDigits: 4 })}`;

/**
 * Yıllık oran metni. Dönem içinde oran değiştiyse dönemlerin oranları yazılır; ortalama, gerçek oran gibi gösterilmez.
 * /// <remarks>Çağrıldığı yerler: CaseDebtReport (faiz satırı)</remarks>
 */
export const reportRateText = (rates: number[] | undefined, average?: number | null): string | null => {
  if (!rates) return average ? `ortalama ${yuzde(average)}` : null;
  if (rates.length === 0) return null;
  if (rates.length === 1) return yuzde(rates[0]);
  return rates.length <= 4
    ? `${rates.map(yuzde).join(", ")} kalem ve dönemlere göre`
    : `${yuzde(Math.min(...rates))} ile ${yuzde(Math.max(...rates))} arasında, kalem ve dönemlere göre`;
};

const CASE_STATUS_LABELS: Record<string, string> = {
  DERDEST: "Derdest", ISLEMDE: "İşlemde", DERKENAR: "Derkenar", HITAM: "Hitam", INFAZ: "İnfaz", MUVEKKILE_IADE: "Müvekkile İade",
  ACIZ: "Aciz", BATAK: "Batak", MAHSUP: "Mahsup", TEMLIK: "Temlik", AZIL: "Azil", FERAGAT: "Feragat", SULH: "Sulh",
};

/** Dosya durumu; tanınmayan değer ham kod göstermez. /// <remarks>Çağrıldığı yerler: CaseDebtReport</remarks> */
export const reportCaseStatusLabel = (status?: string | null): string => CASE_STATUS_LABELS[status ?? ""] ?? "Tanımsız durum";

/** Borçlunun dosyadaki sıfatı; tanınmayan değer ham kod göstermez. /// <remarks>Çağrıldığı yerler: CaseDebtReport</remarks> */
export const reportDebtorRoleLabel = (role?: string | null): string => (DebtorRoleLabels as Record<string, string>)[role ?? ""] ?? "Sıfatı tanımsız";
