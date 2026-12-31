import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

const complete = vi.fn();
const preview = vi.fn();
vi.mock("@/lib/api", () => ({
  api: {
    completeCollectionAllocation: (...a: unknown[]) => complete(...a), previewCasePayment: (...a: unknown[]) => preview(...a),
    createCollection: vi.fn(), updateCollection: vi.fn(), cancelCollection: vi.fn(),
  },
}));

import { CollectionModal } from "../CollectionModal";
import { reasonGuide } from "@/lib/engine-reason-guide";
import { isPaymentRatePendingCollection } from "@/lib/collection-allocation-hold";

const pending = {
  id: "c1", type: "TAHSILAT", amount: "777.43", currency: "TRY", date: "2026-11-10T00:00:00.000Z", status: "CONFIRMED",
  allocationHold: { status: "HELD", holdReason: "ON_BEHALF_DEBTOR_NOT_LIABLE", ratePending: true },
};
const open = (collection: object, props: object = {}) => {
  const onSuccess = vi.fn();
  render(<CollectionModal isOpen onClose={vi.fn()} caseId="case-1" onSuccess={onSuccess} defaultCurrency="USD" collection={collection} {...props} />);
  return onSuccess;
};
const type = (label: RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const button = () => screen.getByRole("button", { name: "Kuru yaz" }) as HTMLButtonElement;

/** S7-A: TL ödemenin ödeme günü kuru, ödeme açılarak yazılır. */
describe("PaymentRateBox", () => {
  beforeEach(() => { complete.mockReset(); preview.mockReset(); });

  it("eksik bilgi varken düğme kapalı ve nedeni yazılı; tamamlanınca yazılan kur sunucuya aynen gider", async () => {
    complete.mockResolvedValue({ status: "RELEASED", replayed: false });
    const onSuccess = open(pending, { caseRateType: "EFEKTIF_SATIS" });
    expect(screen.getByTestId("payment-rate-pending").textContent).toMatch(/777,43 TRY kaydedildi, henüz borçtan düşülmedi/);
    expect(button().disabled).toBe(true);
    type(/1 USD kaç TL/, "41,2345");
    expect(screen.getByText("Kurun kaynağını yazın.")).toBeTruthy();
    type(/Kurun kaynağı/, "Sentetik kur tablosu");
    expect(button().disabled).toBe(false);
    fireEvent.click(button());
    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
    expect(complete).toHaveBeenCalledWith("case-1", "c1", expect.objectContaining({
      paymentRate: { rate: 41.2345, rateDate: "2026-11-10", rateType: "EFEKTIF_SATIS", source: "Sentetik kur tablosu", noRateOnPaymentDay: false },
    }));
  });

  it("önceki günün kuru açık işaret ister; ödeme gününden sonraki gün kabul edilmez", () => {
    open(pending, { caseRateType: "DOVIZ_SATIS" });
    type(/1 USD kaç TL/, "40");
    type(/Kurun kaynağı/, "Sentetik kur tablosu");
    type(/Kur günü/, "2026-11-11");
    expect(button().disabled).toBe(true);
    type(/Kur günü/, "2026-11-09");
    expect(button().disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(/Ödeme günü kur yayımlanmadı/));
    expect(button().disabled).toBe(false);
  });

  it("sunucunun reddi ekranda kalır, başarı sayılmaz", async () => {
    complete.mockRejectedValue(new Error("Kur günü ödeme gününden sonra olamaz."));
    const onSuccess = open(pending, { caseRateType: "DOVIZ_SATIS" });
    type(/1 USD kaç TL/, "40");
    type(/Kurun kaynağı/, "Sentetik kur tablosu");
    fireEvent.click(button());
    expect((await screen.findByRole("alert")).textContent).toBe("Kur günü ödeme gününden sonra olamaz.");
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it("yazılmış kur, döviz karşılığı ve TL artan gösterilir; yeniden yazılamaz", () => {
    open({ ...pending, allocationHold: { status: "RELEASED" }, fxConversion: { debtAmount: "500.00", debtCurrency: "USD", allocatedAmount: "480.00", remainderAmount: "800.00", rateType: "DOVIZ_SATIS", rate: "40.000000", rateDate: "2026-11-10T00:00:00.000Z", rateSource: "Sentetik kur tablosu", noRateOnPaymentDay: false } });
    expect(screen.getByTestId("payment-rate-saved").textContent).toMatch(/1 USD = 40 TRY.*10\.11\.2026.*500,00 USD.*480,00 USD.*800,00 TRY.*Kur değiştirilemez/);
    expect(screen.queryByRole("button", { name: "Kuru yaz" })).toBeNull();
  });

  it("S52-A: Türk Lirasına çevrilmiş alacağa dövizle ödemede kur ödemenin dövizinden yazılır, dayanağı zorunludur, dosyanın kur türü bağlamaz", async () => {
    complete.mockResolvedValue({ status: "RELEASED", replayed: false });
    open({ ...pending, amount: "123.45", currency: "USD" }, { caseRateType: "EFEKTIF_SATIS" });
    expect(screen.getByTestId("payment-rate-pending").textContent).toMatch(/123,45 USD kaydedildi.*Türk Lirasına çevrilip kalan borçtan düşülür; tahsilat USD olarak kalır/);
    type(/1 USD kaç TL/, "42,5");
    expect(screen.getByText("Kur türünü seçin.")).toBeTruthy();
    type(/Kur türü/, "DOVIZ_SATIS");
    type(/Kurun kaynağı/, "Sentetik kur tablosu");
    expect(screen.getByText("Kurun dayanağını yazın.")).toBeTruthy();
    expect(button().disabled).toBe(true);
    type(/Kurun dayanağı/, " Sentetik sözleşme maddesi ");
    fireEvent.click(button());
    await waitFor(() => expect(complete).toHaveBeenCalledWith("case-1", "c1", expect.objectContaining({
      paymentRate: { rate: 42.5, rateDate: "2026-11-10", rateType: "DOVIZ_SATIS", source: "Sentetik kur tablosu", noRateOnPaymentDay: false, basis: "Sentetik sözleşme maddesi" },
    })));
  });

  it("S52-A: kayıtlı kurda ödenen döviz, Türk Lirası karşılığı, borca sayılan, artan ve dayanak ayrı gösterilir", () => {
    open({ ...pending, amount: "1100.00", currency: "USD", allocationHold: { status: "RELEASED" }, fxConversion: { debtAmount: "46200.00", debtCurrency: "TRY", allocatedAmount: "42000.00", remainderAmount: "100.00", rateType: "DOVIZ_SATIS", rate: "42.000000", rateDate: "2026-11-10T00:00:00.000Z", rateSource: "Sentetik kur tablosu", rateBasis: "Sentetik sözleşme maddesi", noRateOnPaymentDay: false } });
    expect(screen.getByTestId("payment-rate-saved").textContent).toMatch(/1 USD = 42 TRY.*Dayanağı: Sentetik sözleşme maddesi.*Ödenen 1\.100,00 USD; Türk Lirası karşılığı 46\.200,00 TRY; borca sayılan 42\.000,00 TRY; borçtan artan 100,00 USD/);
  });

  it("kur beklemeyen ödemede kutu yoktur; iptal edilmiş ödemede kur istenmez", () => {
    open({ ...pending, status: "CANCELLED" });
    expect(screen.queryByTestId("payment-rate-pending")).toBeNull();
    expect([isPaymentRatePendingCollection(pending), isPaymentRatePendingCollection({ allocationHold: { status: "HELD" } })]).toEqual([true, false]);
  });

  it("önizleme bekletmeyi ve nedenini kayıttan önce Türkçe yazar", async () => {
    preview.mockResolvedValue({
      nonPersistent: true, caseId: "case-1", input: { amount: 777.43, currency: "TRY", caseDebtorId: null },
      acceptance: { wouldAccept: true, blockingReasons: [], warnings: ["ALLOCATION_HELD_PAYMENT_RATE_PENDING", "DISTRIBUTION_DEFERRED_UNTIL_ALLOCATION_COMPLETED"] },
      balanceImpact: { currentOutstandingAmount: null, paymentAmount: 777.43, appliedAmount: null, overpaymentAmount: null, projectedOutstandingAmount: null },
      distributionPreview: { status: "BLOCKED", source: "UNKNOWN", totalAmount: 777.43, requiresClientSelection: false, lines: [] },
    });
    render(<CollectionModal isOpen onClose={vi.fn()} caseId="case-1" onSuccess={vi.fn()} defaultCurrency="USD" />);
    fireEvent.change(screen.getByPlaceholderText("0.00"), { target: { value: "777.43" } });
    fireEvent.click(screen.getByRole("button", { name: /Önizle/ }));
    expect(await screen.findByText(/ödeme günü kuru yazılana kadar borçtan düşülmez/)).toBeTruthy();
    expect(screen.getByTestId("collection-preview-distribution-blocked").textContent).toMatch(/Ödeme günü kuru yazılıp/);
    expect(document.body.textContent).not.toMatch(/[A-Z]+_RATE_PENDING/);
  });

  it("hesap durma nedeni Ödemeler bölümüne götürür; alacak kaleminden yazılan kurun yönü değişmez", () => {
    expect(reasonGuide("Dosyada ödeme günü kuru yazılmamış tahsilat var; hesap ve borç belgeleri kur yazılana kadar durdu.", "COLLECTION_RATE_PENDING")?.hedef).toBe("#odemeler");
    expect(reasonGuide("farklı para biriminde ödeme var; ödeme günü kuru ve kaynağı kayıtlı değil", "PAYMENT_CONVERSION_REQUIRED")?.hedef).toBe("#alacak-kalemleri");
  });
});
