import type { OfficeApprovalSummary } from "@/lib/api/office-approval";
import { approvalBlockedText, type ApprovalBlockedText } from "./approval-blocked-reason";

/** Durum + neden + ne yapılacağı. Kutu satırının tamamı düğme olduğundan bağlantı ve blok öğe içermez. */
export function ApprovalBlockedNotice({ text }: { text: ApprovalBlockedText }) {
  return (
    <span className="my-1 block max-w-prose text-sm text-amber-800" data-testid="approval-blocked-notice">
      <span className="block font-medium">{text.title}</span>
      <span className="block">{text.reason}</span>
      <span className="block">{text.solution}</span>
    </span>
  );
}

export function ApproverAvailability({ request }: { request: OfficeApprovalSummary & { blockedReason?: string | null } }) {
  if (request.status !== "PENDING_APPROVAL") return null;
  const blocked = approvalBlockedText(request.blockedReason);
  if (blocked) return <ApprovalBlockedNotice text={blocked} />;
  const count = request.independentApproverCount;
  if (count === 0) {
    // Neden kodu yok: türün kendi karar kuralı var (ör. müvekkile ödeme). Tek avukatlı büronun nedeni ve çözümü yukarıda koddan gelir.
    return <div className="my-1 text-sm font-medium text-amber-800">Uygun bağımsız onaycı yok</div>;
  }
  return (
    <div className="my-1 text-sm text-gray-600">
      {typeof count === "number" && Number.isSafeInteger(count) && count > 0
        ? `Uygun bağımsız onaycı sayısı ${count}`
        : "Bağımsız onaycı sayısı alınamadı"}
    </div>
  );
}
