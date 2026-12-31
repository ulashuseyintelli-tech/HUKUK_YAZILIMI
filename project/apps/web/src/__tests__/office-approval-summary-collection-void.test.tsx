import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";

vi.mock("@/lib/api/office-approval", () => ({ officeApprovalApi: { getDetail: vi.fn() } }));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { id: "approver-1" } }) }));
vi.mock("@/lib/api/client-accounting", () => ({ clientAccountingApi: { finalizePayout: vi.fn() } }));
import { officeApprovalApi } from "@/lib/api/office-approval";
import { OfficeApprovalDetailDrawer } from "@/components/office-approval/OfficeApprovalDetailDrawer";
import { getApprovalSummary } from "@/components/office-approval/summary/registry";

// Sentetik değerler. Kaynak şekil: collection-cancel-executor.ts buildCollectionVoidIntent.
const INTENT = { caseId: "case-s1", collectionId: "col-s1", cancelReason: "Sentetik mükerrer kayıt" };
const CONTEXT = {
  requesterName: "Sentetik Talepçi",
  approverName: null,
  case: { status: "VISIBLE" as const, caseId: "case-s1", fileNumber: "2026/0777", claimItemLabel: null, intentCaseMatches: true },
  collection: { amount: "1777.43", currency: "TRY", date: "2026-03-04", clientNames: ["Sentetik Müvekkil A", "Sentetik Müvekkil B"] },
};
const DETAIL = {
  id: "req-v1", actionCode: "COLLECTION_VOID", targetType: "COLLECTION", targetRef: "col-s1", status: "PENDING_APPROVAL", executionStatus: "NOT_RUN",
  requesterUserId: "user-1", approverUserId: null, hasReplacement: false, reason: "Confirmed/posted tahsilat iptali K4 four-eyes onayı gerektirir.",
  createdAt: "2026-11-16T10:00:00Z", decidedAt: null, expiresAt: null, savedIntent: INTENT, payloadHash: "h", replacementSavedIntent: null,
  replacementPayloadHash: null, decisionNote: null, executedAt: null, displayContext: CONTEXT,
};

const open = async (detail: unknown) => {
  vi.mocked(officeApprovalApi.getDetail).mockResolvedValue(detail as never);
  render(<OfficeApprovalDetailDrawer requestId="req-v1" onClose={vi.fn()} />);
  await waitFor(() => expect(screen.queryByText("Yükleniyor...")).toBeNull());
};

beforeEach(() => vi.mocked(officeApprovalApi.getDetail).mockReset());

describe("tahsilat iptali onayı", () => {
  it("onaylayan tutarı, tarihi, dosya numarasını, müvekkili ve gerekçeyi okur; ham veri kapalıdır, gerekçe Türkçedir", async () => {
    await open(DETAIL);
    const summary = within(screen.getByTestId("approval-summary"));
    for (const text of ["1.777,43 TRY", "04.03.2026", "2026/0777", "Sentetik Müvekkil A, Sentetik Müvekkil B", "Sentetik mükerrer kayıt"]) {
      expect(summary.getByText(text)).toBeInTheDocument();
    }
    expect(summary.getByText("Onaylanırsa ne değişir?")).toBeInTheDocument();
    expect(screen.queryByText(/"collectionId"/)).toBeNull();
    expect(screen.getByText("Onaylı tahsilatın iptali; iki kişi onayı gerekir.")).toBeInTheDocument();
    expect(screen.queryByText(/four-eyes|posted/)).toBeNull();
  });

  it("sunucu tahsilat bilgisini vermediyse tutar uydurulmaz, eksik olduğu söylenir", async () => {
    const { collection: _omitted, ...withoutCollection } = CONTEXT;
    await open({ ...DETAIL, displayContext: withoutCollection });
    expect(screen.getByText("Tahsilat bilgisi alınamadı; tutarı görmeden onaylamayın.")).toBeInTheDocument();
    expect(screen.queryByText(/TRY/)).toBeNull();
  });

  it("mali içeriği gizlenmiş ya da bozuk niyet özetlenmez", () => {
    expect(getApprovalSummary("COLLECTION_VOID", { version: null, caseId: "case-s1", amountsHidden: true, notice: "x" }).kind).toBe("unsafe");
    expect(getApprovalSummary("COLLECTION_VOID", { ...INTENT, cancelReason: " " }).kind).toBe("unsafe");
  });
});
