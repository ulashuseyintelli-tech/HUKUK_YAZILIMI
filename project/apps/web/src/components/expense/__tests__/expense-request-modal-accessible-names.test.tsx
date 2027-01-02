/**
 * FINAL R03 Y-7 — masraf talebi oluşturma penceresinde adsız alan ya da düğme kalmaz.
 *
 * Ölçülen kusur: kalem türü kutusu, tutar alanları, "Son Ödeme Tarihi" ve "Notlar" etiketsizdi; pencereyi kapatan ve kalemi
 * silen düğmelerin adı yoktu. Yalnız ağ katmanı taklit edilir; veriler sentetiktir.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ExpenseRequestModal } from "../ExpenseRequestModal";

const { api } = vi.hoisted(() => ({
  api: { getCostPackages: vi.fn(), getExpenseCatalog: vi.fn(), computeExpenseRequest: vi.fn(), createExpenseRequest: vi.fn(), createExpenseRequestFromPackage: vi.fn() },
}));
vi.mock("@/lib/api", () => ({ api }));

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  api.getExpenseCatalog.mockResolvedValue([{ code: "TEBLIGAT_GIDERI", officeLabel: "Tebligat Gideri", manualDescriptionRequired: false }]);
  api.getCostPackages.mockResolvedValue([{ code: "P1", name: "Sentetik paket", items: [] }]);
  api.computeExpenseRequest.mockResolvedValue({ items: [{ itemCode: "TEBLIGAT_GIDERI", label: "Tebligat Gideri", suggestedAmount: 15, finalAmount: 15, isEditable: true }] });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.resetAllMocks(); });

const open = async () => {
  await act(async () => {
    render(<ExpenseRequestModal isOpen onClose={vi.fn()} caseId="c1" clientId="m1" clientName="Sentetik Müvekkil"
      targetClients={[{ clientId: "m1", name: "Sentetik Müvekkil" }]} caseFileNumber="2026/1" />);
  });
};
/** `placeholder` ad sayılmaz: alan dolunca görünmez olur. */
const unnamed = () => [...document.querySelectorAll<HTMLElement>("input, select, textarea, button")].filter((element) => {
  const label = (element as HTMLInputElement).labels?.[0]?.textContent ?? element.getAttribute("aria-label") ?? (element.tagName === "BUTTON" ? element.textContent : "");
  return !label?.trim();
}).map((element) => element.outerHTML.slice(0, 120));

it("elle giriş: her alan ve düğme adlı; kalemlerin adları birbirinden ayrılır", async () => {
  await open();
  fireEvent.click(screen.getByRole("button", { name: "Kalem Ekle" }));
  expect(unnamed()).toEqual([]);
  expect(screen.getByLabelText("Son Ödeme Tarihi")).toHaveAttribute("type", "date");
  expect(screen.getByLabelText("Notlar (Opsiyonel)").tagName).toBe("TEXTAREA");
  expect(screen.getByLabelText("1. kalem türü").tagName).toBe("SELECT");
  expect(screen.getByLabelText("2. kalem açıklaması")).toHaveValue("");
  expect(screen.getByLabelText("2. kalem tutarı")).toHaveAttribute("inputmode", "decimal");
  fireEvent.click(screen.getByRole("button", { name: "2. kalemi sil" }));
  expect(screen.queryByLabelText("2. kalem türü")).toBeNull();
  expect(screen.getByRole("button", { name: "Pencereyi kapat" })).toBeInTheDocument();
});

it("paket: hesaplanan kalemin tutar alanı kalem adıyla adlandırılır", async () => {
  await open();
  fireEvent.click(screen.getByRole("button", { name: "Paket Seç" }));
  await act(async () => { fireEvent.change(screen.getByLabelText("Masraf Paketi"), { target: { value: "P1" } }); });
  expect(screen.getByLabelText("Tebligat Gideri tutarı")).toHaveValue("15");
  expect(unnamed()).toEqual([]);
});
