/**
 * Müvekkil portalı — dosya durumu ve aşama sözlüğü (F09 R03 PR-5, tercih 14).
 *
 * Kural:
 *  - `DERDEST`, `ISLEMDE`, `DERKENAR` kendi adlarıyla gösterilir.
 *  - Kapanış türlerinin HEPSİ müvekkile tek nötr etiketle ("Kapandı") gösterilir; kapanışın türü
 *    (aciz, feragat, azil …) portalda açıklanmaz.
 *  - Tanınmayan / boş değer ham kod GÖSTERMEZ; nötr metne düşer.
 *
 * Anahtarlar `apps/api/prisma/schema.prisma` içindeki `LegalCaseStatus` ve `WorkflowStage`
 * enum'larıyla birebir aynıdır; eksiksizlik `lib/__tests__/portal-case-labels.test.ts` içinde
 * şema dosyası okunarak doğrulanır.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - app/portal/cases/page.tsx (durum rozeti)
 * - app/portal/cases/[id]/page.tsx (durum rozeti, "Aşama" kartı)
 * </remarks>
 */
export const PORTAL_CASE_CLOSED_LABEL = "Kapandı";
export const PORTAL_CASE_STATUS_UNKNOWN_LABEL = "Durum bilgisi yok";
export const PORTAL_WORKFLOW_STAGE_UNKNOWN_LABEL = "Aşama bilgisi yok";

export const PORTAL_CASE_STATUS_LABELS: Readonly<Record<string, string>> = {
  DERDEST: "Derdest",
  ISLEMDE: "İşlemde",
  DERKENAR: "Derkenar",
  HITAM: PORTAL_CASE_CLOSED_LABEL,
  INFAZ: PORTAL_CASE_CLOSED_LABEL,
  MUVEKKILE_IADE: PORTAL_CASE_CLOSED_LABEL,
  ACIZ: PORTAL_CASE_CLOSED_LABEL,
  BATAK: PORTAL_CASE_CLOSED_LABEL,
  MAHSUP: PORTAL_CASE_CLOSED_LABEL,
  TEMLIK: PORTAL_CASE_CLOSED_LABEL,
  AZIL: PORTAL_CASE_CLOSED_LABEL,
  FERAGAT: PORTAL_CASE_CLOSED_LABEL,
  SULH: PORTAL_CASE_CLOSED_LABEL,
};

/** Liste rozeti renkleri: üç açık durum kendi rengiyle; kapanış ve tanınmayan değer nötr gri. */
const PORTAL_CASE_STATUS_OPEN_TONES: Readonly<Record<string, string>> = {
  DERDEST: "bg-blue-100 text-blue-700",
  ISLEMDE: "bg-green-100 text-green-700",
  DERKENAR: "bg-amber-100 text-amber-700",
};
const PORTAL_CASE_STATUS_NEUTRAL_TONE = "bg-gray-100 text-gray-700";

export const PORTAL_WORKFLOW_STAGE_LABELS: Readonly<Record<string, string>> = {
  INITIAL: "Başlangıç",
  PAYMENT_ORDER: "Ödeme Emri",
  WAITING_RESPONSE: "Yanıt Bekleniyor",
  OBJECTION: "İtiraz",
  ENFORCEMENT: "Haciz Aşaması",
  SEIZURE: "Haciz",
  SALE_REQUEST: "Satış Talebi",
  AUCTION: "İhale Aşaması",
  COLLECTION: "Tahsilat",
  PARTIAL_PAYMENT: "Kısmi Ödeme",
  FULL_PAYMENT: "Tam Ödeme",
  CLOSED: PORTAL_CASE_CLOSED_LABEL,
  SUSPENDED: "Askıda",
};

function ownLabel(labels: Readonly<Record<string, string>>, value: unknown): string | null {
  if (typeof value !== "string") return null;
  // `constructor`, `toString` gibi devralınan adlar sözlük anahtarı sayılmaz.
  return Object.prototype.hasOwnProperty.call(labels, value) ? labels[value] : null;
}

export function portalCaseStatusLabel(value: unknown): string {
  return ownLabel(PORTAL_CASE_STATUS_LABELS, value) ?? PORTAL_CASE_STATUS_UNKNOWN_LABEL;
}

export function portalCaseStatusTone(value: unknown): string {
  return ownLabel(PORTAL_CASE_STATUS_OPEN_TONES, value) ?? PORTAL_CASE_STATUS_NEUTRAL_TONE;
}

export function portalWorkflowStageLabel(value: unknown): string {
  return ownLabel(PORTAL_WORKFLOW_STAGE_LABELS, value) ?? PORTAL_WORKFLOW_STAGE_UNKNOWN_LABEL;
}
