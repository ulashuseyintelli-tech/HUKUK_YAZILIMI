"use client";

// P4 — Office Approval Inbox. error-logs sayfasıyla AYNI desen (filtre + liste + drawer).
// Karar aksiyonları (onay/red/revizyon/geri çekme) drawer İÇİNDE (Decision UI); karar sonrası liste
// onDecided ile yenilenir. Executor, dashboard widget, notification badge — kapsam dışı.
import { useState, useEffect } from "react";
import { useAuth } from "@/lib/auth-context";
import { toActionErrorMessage } from "@/lib/action-error";
import { PendingDistributionDecisions } from "@/components/expense/PendingDistributionDecisions";
import { ApproverAvailability } from "@/components/office-approval/ApproverAvailability";
import { ClientFinanceScopeNote } from "@/components/scope/ClientFinanceScopeNote";
import { ClipboardCheck } from "lucide-react";
import { officeApprovalApi, type OfficeApprovalSummary, type OfficeApprovalStatusValue } from "@/lib/api/office-approval";
import { OfficeApprovalDetailDrawer } from "@/components/office-approval/OfficeApprovalDetailDrawer";
import { OFFICE_APPROVAL_DENIED, STATUS_LABELS, STATUS_OPTIONS } from "@/components/office-approval/status-labels";
import { actionLabel, targetTypeLabel } from "@/components/office-approval/labels";
import { relativeTime } from "@/lib/relative-time";

type ApprovalView = "inbox" | "mine";

export default function OfficeApprovalsPage() {
  const { user } = useAuth();
  return <ApprovalInbox key={`${user?.tenantId}:${user?.id}`} />;
}

function ApprovalInbox() {
  const [view, setView] = useState<ApprovalView | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [items, setItems] = useState<OfficeApprovalSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<OfficeApprovalStatusValue>("PENDING_APPROVAL");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    setView(new URLSearchParams(window.location.search).get("view") === "mine" ? "mine" : "inbox");
  }, []);

  useEffect(() => {
    if (!view) return;
    let current = true;
    setLoading(true);
    setError(null);
    const list = view === "mine" ? officeApprovalApi.getMine : officeApprovalApi.getInbox;
    list(statusFilter)
      .then((rows) => {
        if (current) setItems(rows);
      })
      .catch((e) => {
        if (!current) return;
        setItems([]);
        setError(e?.status === 403 ? OFFICE_APPROVAL_DENIED : toActionErrorMessage(e, e?.message || "Onay talepleri yüklenemedi"));
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => { current = false; };
  }, [view, statusFilter, refresh]);

  const fetchData = () => setRefresh((value) => value + 1);
  const switchView = (next: ApprovalView) => {
    if (view === next) return;
    setSelectedId(null);
    setLoading(true);
    setView(next);
  };

  return (
    <div className="p-6">
      <div className="flex items-center justify-between mb-6">
        <div className="flex items-center gap-2">
          <ClipboardCheck className="w-6 h-6 text-primary" />
          <h1 className="text-2xl font-bold">Onay Kutusu</h1>
        </div>
        <button
          onClick={fetchData}
          className="flex items-center gap-2 px-3 py-2 bg-blue-600 text-white rounded-lg text-sm"
        >
          Yenile
        </button>
      </div>

      <div className="flex flex-wrap gap-3 mb-4">
        <div role="group" aria-label="Talep görünümü" className="flex rounded-lg border p-1">
          {(["inbox", "mine"] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              aria-pressed={view === tab}
              onClick={() => switchView(tab)}
              className="rounded-md px-3 py-1.5 text-sm aria-pressed:bg-blue-50 aria-pressed:text-blue-800 aria-pressed:font-medium"
            >
              {tab === "mine" ? "Taleplerim" : "Gelen talepler"}
            </button>
          ))}
        </div>
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value as OfficeApprovalStatusValue)}
          aria-label="Durum filtresi"
          className="border rounded-lg px-3 py-2 text-sm"
        >
          {STATUS_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      </div>

      {view === "inbox" && <ClientFinanceScopeNote className="mb-2" />}
      <div className="bg-white rounded-lg border">
        {loading ? (
          <div className="p-8 text-center text-gray-500">Yükleniyor...</div>
        ) : error ? (
          <div role="alert" className="p-8 text-center text-red-600">{error}</div>
        ) : items.length === 0 ? (
          <div className="p-8 text-center text-gray-500">
            {statusFilter === "PENDING_APPROVAL" ? "Bekleyen onay yok" : "Bu durumda onay talebi yok"}
          </div>
        ) : (
          <div className="divide-y">
            {items.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setSelectedId(item.id)}
                className="w-full text-left p-4 hover:bg-gray-50 flex items-start gap-3"
              >
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-xs px-2 py-0.5 rounded bg-gray-100">{STATUS_LABELS[item.status] ?? item.status}</span>
                    <span className="text-xs text-gray-500">{targetTypeLabel(item.targetType)}</span>
                  </div>
                  <div className="font-medium mt-1 truncate">{actionLabel(item.actionCode)}</div>
                  <div className="text-sm text-gray-500 truncate">Talep eden: {item.requesterName || "adı bulunamadı"}</div>
                  <ApproverAvailability request={item} />
                  <div className="text-xs text-gray-400 mt-1">
                    <span title={new Date(item.createdAt).toLocaleString("tr-TR")}>
                      Oluşturuldu {relativeTime(item.createdAt)}
                    </span>
                    {item.decidedAt && (
                      <span className="ml-2" title={new Date(item.decidedAt).toLocaleString("tr-TR")}>
                        · Karar {relativeTime(item.decidedAt)}
                      </span>
                    )}
                  </div>
                </div>
              </button>
            ))}
          </div>
        )}
      </div>

      {view === "inbox" && <PendingDistributionDecisions refresh={refresh} />}

      <OfficeApprovalDetailDrawer requestId={selectedId} onClose={() => setSelectedId(null)} onDecided={fetchData} />
    </div>
  );
}
