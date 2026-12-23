import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { EXPENSE_AUDIT_INFO_UNAVAILABLE_TEXT, EXPENSE_NO_SEND_RECORD_TEXT, EXPENSE_PAST_DUE_NOT_SENT_TEXT, EXPENSE_PAST_DUE_TEXT } from "@/lib/expense-status-badge";
import { ExpensePaymentAction } from "../ExpensePaymentAction";
import { ExpenseRequestRow, type ExpenseRequestRowItem } from "../ExpenseRequestRow";

/**
 * FINAL R03 Y-38 — kısıtlı kurulumda sunucu gönderim denemesini ve ödeme geri almayı okuyamaz (`auditInfoUnavailable`).
 * Ekran bunu kısa notla yazar; "gönderim kaydı yok" / "gönderilmedi" demez. Alan yoksa ekran değişmez. Veri sentetiktir.
 */
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { id: "actor", tenantId: "tenant", role: "ADMIN" }, tenant: { id: "tenant" } }) }));
vi.mock("@/lib/api", () => ({ api: { getExpenseRequest: vi.fn(), getExpenseThreeView: vi.fn(), recordExpensePayment: vi.fn() } }));

const item: ExpenseRequestRowItem = { id: "e1", amount: 100, date: "2026-01-01T00:00:00Z", paidAmount: 40, remaining: "60.00", pastDue: true, dueDate: "2026-01-05T00:00:00Z", hasSendEvidence: false };

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe("Y-38 — okunamayan gönderim / geri alma bilgisi", () => {
  it("masraf satırı: not yazılır, tutar ve durum durur, 'kayıt yok' ve 'gönderilmedi' denmez", () => {
    render(<ExpenseRequestRow item={{ ...item, auditInfoUnavailable: true }} status="PARTIAL" />);
    expect(EXPENSE_AUDIT_INFO_UNAVAILABLE_TEXT).toBe("Gönderim denemesi ve ödeme geri alma bilgisi bu kurulumda okunamıyor.");
    expect(screen.getByTestId("expense-row-audit-unavailable").textContent).toBe(EXPENSE_AUDIT_INFO_UNAVAILABLE_TEXT);
    expect(screen.getByTestId("expense-row-remaining").textContent).toContain("60");
    expect(screen.getByTestId("expense-row-past-due").textContent).toBe(EXPENSE_PAST_DUE_TEXT);
    expect(screen.queryByTestId("expense-row-last-send")).toBeNull();
  });

  it("alan yoksa satır bugünküyle aynıdır", () => {
    render(<ExpenseRequestRow item={{ ...item, lastEmailAttempt: null }} status="PARTIAL" />);
    expect(screen.queryByTestId("expense-row-audit-unavailable")).toBeNull();
    expect(screen.getByTestId("expense-row-last-send").textContent).toBe(EXPENSE_NO_SEND_RECORD_TEXT);
    expect(screen.getByTestId("expense-row-past-due").textContent).toBe(EXPENSE_PAST_DUE_NOT_SENT_TEXT);
  });

  it.each([true, undefined])("ödeme penceresi (auditInfoUnavailable: %s): önceki ödemeler listelenir, not yalnız alan geldiğinde yazılır", async (auditInfoUnavailable) => {
    vi.mocked(api.getExpenseRequest).mockResolvedValue({ id: "expense", caseId: "case-a", currency: "TRY" } as never);
    vi.mocked(api.getExpenseThreeView).mockResolvedValue({ task: {}, clientRequest: {}, finance: {
      id: "expense", totalAmount: 100, paidAmount: 40, remainingAmount: 60, remaining: "60.00", auditInfoUnavailable,
      payments: [{ id: "p1", amount: 40, date: "2026-01-02T09:00:00.000Z", method: "CASH" }],
    } } as never);
    render(<ExpensePaymentAction expenseId="expense" caseId="case-a" status="PARTIAL" />);
    fireEvent.click(screen.getByRole("button", { name: "Ödeme kaydet" }));
    expect(within(await screen.findByRole("list", { name: "Önceki ödemeler" })).getAllByRole("listitem")).toHaveLength(1);
    expect(screen.queryByTestId("expense-payment-audit-unavailable")?.textContent).toBe(auditInfoUnavailable ? EXPENSE_AUDIT_INFO_UNAVAILABLE_TEXT : undefined);
  });
});
