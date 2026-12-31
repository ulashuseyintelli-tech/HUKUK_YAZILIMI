// S22-A (TBK 101) ve S32-A: ödemenin sayılacağı alacak dayanağıyla seçilir; iptal edilmiş tahsilat gerekçeyle yeniden kaydedilir.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const api = vi.hoisted(() => ({ createCollection: vi.fn(), updateCollection: vi.fn(), previewCasePayment: vi.fn(), cancelCollection: vi.fn(), reenterCollection: vi.fn() }));
vi.mock("@/lib/api", () => ({ api }));

import { CollectionModal } from "../CollectionModal";

const debt = (id: string, over: object = {}) => ({ id, itemType: "PRINCIPAL", status: "ACTIVE", description: `Sentetik ${id}`, demandedAmount: "20000", currency: "TRY", dueDate: "2026-07-03T00:00:00.000Z", ...over });
const DEBTS = [debt("a1"), debt("a2"), debt("faiz", { itemType: "POST_INTEREST" }), debt("iptal", { status: "CANCELLED" })];
const alerts = vi.fn();
const confirms = vi.fn();
const open = (props: object = {}) => {
  const handlers = { onSuccess: vi.fn(), onClose: vi.fn() };
  render(<CollectionModal isOpen caseId="case-1" {...handlers} {...props} />);
  return handlers;
};
const set = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const save = () => fireEvent.click(screen.getByRole("button", { name: "Ekle" }));

beforeEach(() => {
  Object.values(api).forEach((fn) => fn.mockReset().mockResolvedValue({ id: "yeni" }));
  alerts.mockReset(); confirms.mockReset().mockReturnValue(true);
  vi.stubGlobal("alert", alerts); vi.stubGlobal("confirm", confirms);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => vi.unstubAllGlobals());

describe("ödemenin sayılacağı alacak (TBK 101)", () => {
  it("yalnız etkin asıl alacaklar sunulur; tek asıl alacakta alan yoktur", () => {
    open({ claimItems: DEBTS });
    const options = [...(screen.getByLabelText("Ödemenin sayılacağı alacak") as HTMLSelectElement).options].map((o) => o.value);
    expect(options).toEqual(["", "a1", "a2"]);
    expect(screen.getByRole("option", { name: "Sentetik a1 · 20.000,00 TRY · vade 03.07.2026" })).toBeInTheDocument();
  });

  it.each([[[debt("a1")]], [undefined]])("seçilecek borç yoksa alan gösterilmez", (claimItems) => {
    open({ claimItems });
    expect(screen.queryByLabelText("Ödemenin sayılacağı alacak")).toBeNull();
  });

  it("dayanak eksikse ya da bildirim ödeme gününden sonraysa kayıt gönderilmez; tamamsa gider", async () => {
    open({ claimItems: DEBTS });
    fireEvent.change(screen.getByPlaceholderText("0.00"), { target: { value: "777.43" } });
    fireEvent.change(document.querySelector('input[type="date"]')!, { target: { value: "2026-10-01" } });
    set("Ödemenin sayılacağı alacak", "a2");
    save();
    expect(alerts).toHaveBeenLastCalledWith("Alacak seçiminin dayanağını seçin.");
    set("Dayanak *", "DEBTOR_NOTICE");
    set("Bildirim günü *", "2026-10-02");
    save();
    expect(alerts).toHaveBeenLastCalledWith(expect.stringMatching(/ödeme gününden sonra olamaz/));
    expect(api.createCollection).not.toHaveBeenCalled();
    set("Bildirim günü *", "2026-10-01");
    save();
    await waitFor(() => expect(api.createCollection).toHaveBeenCalledTimes(1));
    expect(api.createCollection.mock.calls[0][1]).toMatchObject({ debtDesignation: { claimItemId: "a2", basis: "DEBTOR_NOTICE", noticeDate: "2026-10-01" } });
  });

  it("makbuz dayanağı numara ve itiraz edilmediği beyanını ister", async () => {
    open({ claimItems: DEBTS });
    fireEvent.change(screen.getByPlaceholderText("0.00"), { target: { value: "777.43" } });
    set("Ödemenin sayılacağı alacak", "a1");
    set("Dayanak *", "RECEIPT");
    set("Makbuz no *", "SNT-7");
    save();
    expect(alerts).toHaveBeenLastCalledWith(expect.stringMatching(/derhâl itiraz etmediyse/));
    fireEvent.click(screen.getByRole("checkbox"));
    save();
    await waitFor(() => expect(api.createCollection).toHaveBeenCalledTimes(1));
    expect(api.createCollection.mock.calls[0][1]).toMatchObject({ receiptNo: "SNT-7", debtDesignation: { claimItemId: "a1", basis: "RECEIPT", noImmediateObjection: true } });
  });

  it("seçim yoksa istek eskisi gibidir; ön izleme seçimi taşır", async () => {
    open({ claimItems: DEBTS });
    fireEvent.change(screen.getByPlaceholderText("0.00"), { target: { value: "777.43" } });
    save();
    await waitFor(() => expect(api.createCollection).toHaveBeenCalledTimes(1));
    expect(api.createCollection.mock.calls[0][1]).not.toHaveProperty("debtDesignation");
    api.previewCasePayment.mockRejectedValue(new Error("deneme"));
    set("Ödemenin sayılacağı alacak", "a2");
    fireEvent.click(screen.getByRole("button", { name: "Önizleme" }));
    await waitFor(() => expect(api.previewCasePayment.mock.calls[0][1]).toMatchObject({ designatedClaimItemId: "a2" }));
  });
});
