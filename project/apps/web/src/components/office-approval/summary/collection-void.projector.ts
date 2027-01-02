// COLLECTION_VOID savedIntent -> insan-okur özet. Kaynak şekil: collection-cancel-executor.ts buildCollectionVoidIntent
// -> { caseId, collectionId, cancelReason, correlationId? }. Tutar ve müvekkil niyette yoktur; sunucunun güncel kayıttan verdiği
// bağlamdan (displayContext) okunur. Bağlam gelmediyse tutar uydurulmaz, neden yazılmadığı söylenir.
import type { ApprovalSummaryField, ApprovalSummaryProjector } from "./types";
import { UNSAFE_SUMMARY_REASON } from "./types";
import { isNonEmptyString, isRecord } from "./guards";
import { formatAmountWithCurrency } from "./format";

export const projectCollectionVoid: ApprovalSummaryProjector = (savedIntent, ctx) => {
  if (!isRecord(savedIntent) || !isNonEmptyString(savedIntent.collectionId) || !isNonEmptyString(savedIntent.cancelReason)) {
    return { kind: "unsafe", fields: [], reason: UNSAFE_SUMMARY_REASON };
  }
  const collection = ctx.displayContext?.collection;
  const fileNumber = ctx.displayContext?.case.fileNumber;
  const fields: ApprovalSummaryField[] = [];
  if (collection) {
    fields.push({ label: "İptal edilecek tahsilat", value: formatAmountWithCurrency(collection.amount, collection.currency), tone: "warning" });
    fields.push({ label: "Tahsilat tarihi", value: collection.date.split("-").reverse().join(".") });
  } else {
    fields.push({ label: "İptal edilecek tahsilat", value: "Tahsilat bilgisi alınamadı; tutarı görmeden onaylamayın.", tone: "danger" });
  }
  if (fileNumber) fields.push({ label: "Dosya", value: fileNumber });
  if (collection?.clientNames.length) fields.push({ label: "Müvekkil", value: collection.clientNames.join(", ") });
  fields.push({ label: "İptal gerekçesi", value: savedIntent.cancelReason });
  return { kind: "summary", fields };
};
