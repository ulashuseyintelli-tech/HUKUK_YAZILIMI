import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";

const previewCasePayment = vi.fn();
vi.mock("@/lib/api", () => ({
  api: { createCollection: vi.fn(), updateCollection: vi.fn(), cancelCollection: vi.fn(), previewCasePayment: (...a: unknown[]) => previewCasePayment(...a) },
}));

import { CollectionModal } from "../CollectionModal";

const refused = (blockingDetails?: Array<{ code: string; message: string }>) => ({
  nonPersistent: true,
  caseId: "case-1",
  input: { amount: 777.43, currency: "TRY", caseDebtorId: null },
  acceptance: { wouldAccept: false, blockingReasons: ["COLLECTION_CURRENCY_MISMATCH"], ...(blockingDetails ? { blockingDetails } : {}), warnings: [] },
  balanceImpact: { currentOutstandingAmount: null, paymentAmount: 777.43, appliedAmount: null, overpaymentAmount: null, projectedOutstandingAmount: null },
  distributionPreview: { status: "BLOCKED", source: "UNKNOWN", totalAmount: 777.43, requiresClientSelection: false, lines: [] },
});

async function openPreview() {
  render(<CollectionModal isOpen onClose={vi.fn()} caseId="case-1" onSuccess={vi.fn()} defaultCurrency="USD" />);
  fireEvent.change(screen.getByPlaceholderText("0.00"), { target: { value: "777.43" } });
  fireEvent.click(screen.getByRole("button", { name: /Önizle/ }));
}

/** B-2: ret nedeni kayıttan önce, sunucunun kayıtta döneceği metinle görünür. */
describe("CollectionModal — para birimi uymayan ödeme", () => {
  it("sunucunun ret metni gösterilir; kod ve 'mahsup bekletilecek' yazılmaz", async () => {
    const message = "Dosyanın para birimi USD, ödemenin para birimi TRY. Ödeme kaydedilmedi.";
    previewCasePayment.mockResolvedValue(refused([{ code: "COLLECTION_CURRENCY_MISMATCH", message }]));
    await openPreview();
    expect(await screen.findByText(message)).toBeTruthy();
    expect(screen.getByTestId("collection-preview-distribution-blocked").textContent).toBe("Ödeme kaydedilemeyeceği için dağıtım yapılmaz.");
    expect(document.body.textContent).not.toMatch(/COLLECTION_CURRENCY_MISMATCH|bekletileceği/);
  });

  it("sunucu metin göndermezse Türkçe etiket gösterilir", async () => {
    previewCasePayment.mockResolvedValue(refused());
    await openPreview();
    expect(await screen.findByText(/para birimi aynı değil; ödeme kaydedilemez/)).toBeTruthy();
  });
});
