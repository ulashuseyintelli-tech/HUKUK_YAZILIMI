import type { OfficeApprovalSummary } from "@/lib/api/office-approval";

export function ApproverAvailability({ request }: { request: OfficeApprovalSummary }) {
  if (request.status !== "PENDING_APPROVAL") return null;
  const count = request.independentApproverCount;
  if (count === 0) {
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
