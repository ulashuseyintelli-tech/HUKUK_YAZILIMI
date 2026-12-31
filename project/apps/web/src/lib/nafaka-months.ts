import { monthLabel } from "@/lib/nafaka-month-label";

/**
 * S27 — nafaka ay ay ayrı alacak kalemidir: her ayın vadesi, faiz başlangıcı ve tahsilatı kendi kaleminde izlenir.
 * Anahtar sunucudakiyle aynı biçimdedir: `tür:etiket:YYYY-MM`.
 */
export type NafakaKind = "TEDBIR" | "YOKSULLUK" | "ISTIRAK" | "DIGER";
export const NAFAKA_KIND_LABELS: Record<NafakaKind, string> = {
  TEDBIR: "Tedbir nafakası",
  YOKSULLUK: "Yoksulluk nafakası",
  ISTIRAK: "İştirak nafakası",
  DIGER: "Diğer nafaka",
};
export const NAFAKA_MONTHLY_REQUIRED = "Nafaka tek kalem olarak yazılmaz. \"Nafaka aylarını ekle\" bölümünden ay ay ekleyin.";

export interface NafakaMonthsInput {
  kind: NafakaKind;
  /** Aynı türden birden çok nafakayı ayırır (ör. "1. çocuk"); boş olabilir. */
  label: string;
  firstMonth: string;
  lastMonth: string;
  amount: string;
  paymentDay: string;
  /** Yazılırsa bu güne kadar muaccel olan aylarda faiz bu günden başlar. */
  decisionDate: string;
  noInterest: boolean;
  noInterestReason: string;
}

export interface NafakaMonth {
  key: string;
  description: string;
  amount: number;
  dueDate: string;
  /** Faiz istenmiyorsa null. */
  interestStartDate: string | null;
  noInterestReason: string | null;
}

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const pad = (n: number) => String(n).padStart(2, "0");

/**
 * Seçilen ay aralığını kalemlere böler; girdi eksikse nedeni döner.
 *
 * <remarks>Çağrıldığı yerler: NafakaMonthsForm (takip açılış sihirbazı ve açık dosya)</remarks>
 */
export function buildNafakaMonths(input: NafakaMonthsInput, existingKeys: readonly string[] = []): { rows: NafakaMonth[] } | { error: string } {
  const amount = Number(input.amount.trim().replace(",", "."));
  const day = Number(input.paymentDay);
  const label = input.label.trim();
  if (!MONTH.test(input.firstMonth) || !MONTH.test(input.lastMonth)) return { error: "İlk ve son ayı seçin." };
  if (input.lastMonth < input.firstMonth) return { error: "Son ay, ilk aydan önce olamaz." };
  if (!(amount > 0) || Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-6) return { error: "Aylık tutarı kuruşuyla yazın." };
  if (!Number.isInteger(day) || day < 1 || day > 31) return { error: "Ödeme gününü 1 ile 31 arasında yazın." };
  if (label.length > 40 || label.includes(":")) return { error: "Ayırt edici ad en çok 40 karakter olabilir ve iki nokta içeremez." };
  if (input.noInterest && !input.noInterestReason.trim()) return { error: "Faiz istenmiyorsa gerekçesini yazın." };
  const [firstYear, firstNo] = input.firstMonth.split("-").map(Number);
  const [lastYear, lastNo] = input.lastMonth.split("-").map(Number);
  const count = (lastYear - firstYear) * 12 + lastNo - firstNo + 1;
  if (count > 120) return { error: "Bir seferde en çok 120 ay eklenir." };

  const rows: NafakaMonth[] = [];
  for (let i = 0; i < count; i += 1) {
    const year = firstYear + Math.floor((firstNo - 1 + i) / 12);
    const no = ((firstNo - 1 + i) % 12) + 1;
    const month = `${year}-${pad(no)}`;
    const key = `${input.kind}:${label}:${month}`;
    if (existingKeys.includes(key)) return { error: `${monthLabel(month)} için bu nafaka zaten listede.` };
    // Ayın son gününü aşan ödeme günü ayın son gününe çekilir
    const dueDate = `${month}-${pad(Math.min(day, new Date(Date.UTC(year, no, 0)).getUTCDate()))}`;
    rows.push({
      key,
      description: `${NAFAKA_KIND_LABELS[input.kind]}${label ? ` (${label})` : ""} - ${monthLabel(month)}`,
      amount,
      dueDate,
      interestStartDate: input.noInterest ? null : input.decisionDate > dueDate ? input.decisionDate : dueDate,
      noInterestReason: input.noInterest ? input.noInterestReason.trim() : null,
    });
  }
  return { rows };
}

/** Takip açılış sihirbazının kalem kaydı. Çağrıldığı yerler: cases/new → NafakaMonthsForm.onSubmit */
export const nafakaClaimRaw = (row: NafakaMonth) => ({
  kalemTuru: "NAFAKA_BIRIKIMIS",
  toplamTutar: row.amount,
  bakiyeTutar: row.amount,
  currency: "TRY",
  vadeTarihi: row.dueDate,
  takipOncesiFaiz: row.interestStartDate ? "YASAL" : "YOK",
  takipSonrasiFaiz: row.interestStartDate ? "YASAL" : "YOK",
  faizOrani: null,
  faizsizGerekce: row.noInterestReason ?? "",
  hesaplanmisFaiz: false,
  aciklama: row.description,
  nafakaAnahtari: row.key,
  nafakaFaizBaslangici: row.interestStartDate ?? undefined,
});

/** Açık dosyaya kalem ekleme isteği. Çağrıldığı yerler: NafakaMonthsDialog → POST /cases/:id/dues */
export const nafakaDueRequest = (row: NafakaMonth) => ({
  type: "PRINCIPAL" as const,
  description: row.description,
  amount: row.amount,
  dueDate: row.dueDate,
  currency: "TRY",
  nafakaPeriodKey: row.key,
  ...(row.interestStartDate
    ? { interestTypeCode: "LEGAL_3095", interestStartDate: row.interestStartDate }
    : { interestAccrualStatus: "NO_INTEREST" as const, noInterestReason: row.noInterestReason ?? "" }),
});

interface NafakaClaim {
  kalemTuru?: unknown;
  nafakaAnahtari?: string;
  nafakaFaizBaslangici?: string;
  vadeTarihi?: string;
  aciklama?: string;
  takipOncesiFaiz?: string;
}

const isNafaka = (item: NafakaClaim | null | undefined): item is NafakaClaim => typeof item?.kalemTuru === "string" && item.kalemTuru.startsWith("NAFAKA");

/** Dosya nafaka takibi mi. Çağrıldığı yerler: dosya ayrıntısı (cases/[id]) → "Nafaka ayları" düğmesi */
export function isNafakaCase(file: object): boolean {
  const { subCategory, takipTuru, mahiyetTipi } = file as { subCategory?: string; takipTuru?: { code?: string } | null; mahiyetTipi?: { code?: string } | null };
  return [subCategory, takipTuru?.code, mahiyetTipi?.code].includes("NAFAKA");
}

/** Nafaka kaleminin sorunu; nafaka değilse ya da sorun yoksa null. Çağrıldığı yerler: assertPresentmentDay() yanında, buildDuesFromClaimItem() */
export function nafakaClaimProblem(item: NafakaClaim | null | undefined): string | null {
  if (!isNafaka(item)) return null;
  if (!item.nafakaAnahtari) return NAFAKA_MONTHLY_REQUIRED;
  if (item.takipOncesiFaiz !== "YOK" && item.nafakaFaizBaslangici && item.vadeTarihi && item.nafakaFaizBaslangici < item.vadeTarihi) {
    return `${monthLabel(item.nafakaAnahtari.slice(-7))} nafakasında faiz, o ayın vadesinden önce başlatılamaz.`;
  }
  return null;
}

/** Sunucuya giden satıra eklenecek alanlar. Çağrıldığı yerler: buildDuesFromClaimItem() */
export function nafakaDueFields(item: NafakaClaim | null | undefined): { nafakaPeriodKey?: string; description?: string } {
  return isNafaka(item) && item.nafakaAnahtari ? { nafakaPeriodKey: item.nafakaAnahtari, ...(item.aciklama ? { description: item.aciklama } : {}) } : {};
}

/** Kalemin faiz başlangıcı; aylık nafaka değilse vade. Çağrıldığı yerler: buildDuesFromClaimItem(), ProfessionalClaimItemForm.hesapla() */
export const claimInterestStart = (item: NafakaClaim): string | undefined => (isNafaka(item) && item.nafakaFaizBaslangici) || item.vadeTarihi;
