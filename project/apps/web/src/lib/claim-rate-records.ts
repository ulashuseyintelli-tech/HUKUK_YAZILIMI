/**
 * Alacağa bağlı oran çizelgesi ve ödeme kuru satırlarının form kuralları. Sunucu kuralının (api
 * `interest-engine/calc-prep/claim-rate-records.ts`) istemci karşılığıdır; gevşetilmez, son karar sunucudadır.
 *
 * Çağrıldığı yerler: ClaimRecordModals (dosya sayfası), RateScheduleRows ve ProfessionalClaimItemForm (sihirbaz ön izlemesi).
 */
export type ClaimRateKind = "AKDI" | "TEMERRUT" | "DOVIZ_BANKA" | "MEVDUAT_BANKA";

export const CLAIM_RATE_KIND_LABELS: Record<ClaimRateKind, string> = {
  AKDI: "Akdi faiz (sözleşme)",
  TEMERRUT: "Temerrüt faizi (sözleşme)",
  DOVIZ_BANKA: "Banka yazısı (döviz mevduatı)",
  MEVDUAT_BANKA: "Banka yazısı (en yüksek TL mevduat faizi)",
};

/** Çek / senet kaydıyla açılan kalemde açılış beyanı gönderilmez: yazılan oran dönemleri de onaya gitmez, bu söylenir. */
export const OPENING_RATE_SCHEDULE_REMINDER =
  "Çek ya da senet kaydıyla açılan kalemde yazdığınız oran dönemleri onaya gönderilmedi. Dosyada Alacak Kalemleri (Kanonik) bölümünden Oran çizelgesi'ni açıp dönemleri onaya gönderin; onaylanana kadar hesap kalemin tek oranıyla yapılır.";

export interface ClaimRateRow {
  kind: ClaimRateKind;
  validFrom: string;
  validTo: string | null;
  annualRatePercent: number;
  sourceReference: string;
}

/** Form satırı: oran yazıldığı gibi tutulur (virgül ya da nokta). */
export type RateRowForm = Omit<ClaimRateRow, "annualRatePercent" | "validTo" | "kind"> & { kind: ClaimRateKind | ""; validTo: string; annualRatePercent: string };

export const emptyRateRow = (): RateRowForm => ({ kind: "", validFrom: "", validTo: "", annualRatePercent: "", sourceReference: "" });

export const toRateRowForm = (row: ClaimRateRow): RateRowForm => ({
  kind: row.kind,
  validFrom: row.validFrom.slice(0, 10),
  validTo: row.validTo?.slice(0, 10) ?? "",
  annualRatePercent: String(row.annualRatePercent).replace(".", ","),
  sourceReference: row.sourceReference,
});

/** TL mevduat faizi türünde (sunucu ya da form kodu) yalnız banka yazısı; döviz banka yazısı yalnız döviz alacağında. */
export const isTlDepositType = (interestType?: string | null): boolean =>
  ["MEVDUAT_TL_BANKALARCA", "MEVDUAT_TL_KAMU", "BANKA_TL", "KAMU_BANKA_TL"].includes(interestType ?? "");
export const rateKindsFor = (currency: string, interestType?: string | null): ClaimRateKind[] =>
  currency !== "TRY" ? ["DOVIZ_BANKA", "AKDI", "TEMERRUT"] : isTlDepositType(interestType) ? ["MEVDUAT_BANKA"] : ["AKDI", "TEMERRUT"];

/** "40,5" ya da "40.5" → sayı; başka biçim (binlik ayraç dahil) null. */
export function decimalInput(text: string): number | null {
  const value = /^\d+([.,]\d+)?$/.test(text.trim()) ? Number(text.trim().replace(",", ".")) : NaN;
  return Number.isFinite(value) && value > 0 ? value : null;
}

export const sourceMissing = (text: string): boolean => text.trim().length < 3 || text.trim().length > 300;

export const trDay = (day: string): string => day.slice(0, 10).split("-").reverse().join(".");

/** Form satırlarını denetler. Hatalı satır atlanmaz; ilk hata satır numarasıyla döner. */
export function parseRateRows(forms: readonly RateRowForm[], currency: string, interestType?: string | null): { rows: ClaimRateRow[] } | { error: string } {
  const rows: ClaimRateRow[] = [];
  for (const [index, form] of forms.entries()) {
    const fail = (text: string) => ({ error: `${index + 1}. satır: ${text}` });
    if (!form.kind || !rateKindsFor(currency, interestType).includes(form.kind)) return fail("oran türünü seçin.");
    if (!form.validFrom) return fail("oranın başlangıç gününü yazın.");
    if ((form.kind === "DOVIZ_BANKA" || form.kind === "MEVDUAT_BANKA") && !form.validTo) return fail("banka yazısındaki oranın bitiş gününü yazın.");
    if (form.validTo && form.validTo < form.validFrom) return fail("oranın bitişi başlangıcından önce olamaz.");
    const annualRatePercent = decimalInput(form.annualRatePercent);
    if (annualRatePercent === null || annualRatePercent > 1000) return fail("yıllık oranı sıfırdan büyük bir sayı olarak yazın.");
    if (sourceMissing(form.sourceReference)) return fail("kaynağı yazın (sözleşme maddesi ya da banka yazısının tarihi ve sayısı).");
    rows.push({ kind: form.kind, validFrom: form.validFrom, validTo: form.validTo || null, annualRatePercent, sourceReference: form.sourceReference.trim() });
  }
  const sorted = [...rows].sort((a, b) => a.kind.localeCompare(b.kind) || a.validFrom.localeCompare(b.validFrom));
  for (let i = 1; i < sorted.length; i++) {
    const [previous, current] = [sorted[i - 1], sorted[i]];
    if (previous.kind === current.kind && (!previous.validTo || previous.validTo >= current.validFrom)) {
      return { error: `${CLAIM_RATE_KIND_LABELS[current.kind]} dönemleri çakışıyor; her gün için tek oran yazılmalı.` };
    }
  }
  return { rows: sorted };
}

const addDay = (day: string, count: number): string => {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + count);
  return date.toISOString().slice(0, 10);
};

export interface SchedulePiece {
  from: string;
  /** Hariç. */
  to: string;
  row: ClaimRateRow;
}

/**
 * Sözleşme çizelgesinin [from, to) günlerine düşen parçaları ve oransız günler. Motorla aynı kural: o günün temerrüt satırı,
 * yoksa akdi satırı uygulanır; ikisi de yoksa gün oransızdır (komşu oran ya da kalemin tek oranı kullanılmaz).
 */
export function scheduleSegments(rows: readonly ClaimRateRow[], from: string, to: string): { pieces: SchedulePiece[]; gaps: Array<{ from: string; to: string }> } {
  const cuts = new Set([from, to]);
  for (const row of rows) {
    for (const cut of [row.validFrom, row.validTo ? addDay(row.validTo, 1) : null]) if (cut && cut > from && cut < to) cuts.add(cut);
  }
  const days = [...cuts].sort();
  const on = (kind: ClaimRateKind, day: string) => rows.find((row) => row.kind === kind && row.validFrom <= day && (!row.validTo || row.validTo >= day));
  const pieces: SchedulePiece[] = [];
  const gaps: Array<{ from: string; to: string }> = [];
  for (let i = 0; i < days.length - 1; i++) {
    const [start, end] = [days[i], days[i + 1]];
    const row = on("TEMERRUT", start) ?? on("AKDI", start);
    const last = row ? pieces[pieces.length - 1] : undefined;
    if (!row) gaps.push({ from: start, to: addDay(end, -1) });
    else if (last && last.to === start && last.row === row) last.to = end;
    else pieces.push({ from: start, to: end, row });
  }
  return { pieces, gaps };
}
