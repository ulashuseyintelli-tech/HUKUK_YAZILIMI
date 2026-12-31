// CLAIM_ITEM_HIGH_IMPACT_CHANGE — çekin ibraz günü değişikliği (niyet sürümü CHECK_PRESENTMENT_DAY_V1, S32).
// Kaynak yalnız kayıtlı niyettir; eksik ya da tanınmayan içerik yarım özet üretmez ("unsafe").
import type { ApprovalSummaryProjector } from "./types";
import { isNonEmptyString, isRecord } from "./guards";

export const CHECK_PRESENTMENT_CHANGE_INTENT_VERSION = "CHECK_PRESENTMENT_DAY_V1";

const gun = (value: unknown): string | null => {
  const match = typeof value === "string" ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) : null;
  return match ? `${match[3]}.${match[2]}.${match[1]}` : null;
};

/** Çağrıldığı yer: registry.ts → projectClaimItemHighImpact() */
export const projectCheckPresentmentChange: ApprovalSummaryProjector = (savedIntent) => {
  const intent = isRecord(savedIntent) ? savedIntent : {};
  const before = isRecord(intent.before) ? intent.before : {};
  const after = isRecord(intent.after) ? intent.after : {};
  const [eski, yeni] = [gun(before.presentmentDate), gun(after.presentmentDate)];
  if (!eski || !yeni || !isNonEmptyString(intent.serialNo) || !isNonEmptyString(after.sourceReference) || !isNonEmptyString(intent.reason)) {
    return { kind: "unsafe", fields: [], reason: "Bu ibraz günü talebinin içeriği eksik; okunur özet üretilemiyor. Ayrıntı yalnız teknik bölümdedir." };
  }
  return {
    kind: "summary",
    fields: [
      { label: "İşlem", value: "Çekin ibraz günü değişikliği" },
      { label: "Çek no", value: intent.serialNo },
      { label: "İbraz günü", value: `${eski} → ${yeni}`, tone: "warning" },
      { label: "Kayıtlı dayanak", value: isNonEmptyString(before.sourceReference) ? before.sourceReference : "Yazılmamış" },
      { label: "Yeni dayanak", value: after.sourceReference },
      { label: "Gerekçe", value: intent.reason },
    ],
    impactNotes: [
      "Onaylanınca yeni gün çek kaydına yazılır; çekte faiz bu günden önce başlayamaz, hesap ve belgeler yeni günü kullanır.",
      "Kalemin faiz başlangıcı kendiliğinden değişmez. Çek kaydı talepten sonra değiştiyse onay uygulanmaz.",
    ],
  };
};
