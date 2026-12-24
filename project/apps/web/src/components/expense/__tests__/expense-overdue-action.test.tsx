/**
 * FINAL R03 F07 K6 — gecikmiş masraf talebi ekrandan elle işaretlenir. Zamanlayıcı yoktur; vade göstergesi ve gönderim kanıtı
 * sunucunun okuma anında verdiği alanlardır, kararı uç yeniden verir. Yalnız ağ katmanı taklit edilir.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ExpenseOverdueAction } from "../ExpenseOverdueAction";
import { api } from "@/lib/api";

vi.mock("@/lib/api", () => ({ api: { createExpenseOverdueTask: vi.fn() } }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const button = () => screen.queryByRole("button", { name: "Gecikmiş olarak işaretle" });
const press = async () => { await act(async () => { fireEvent.click(button()!); }); };
const refusal = (status: number, code: string, message: string) => Object.assign(new Error(String(status)), { status, body: { code, message } });

describe("düğme yalnız sunucu talebi uygun gösterdiğinde sunulur", () => {
  it.each(["SENT", "REMINDED", "PARTIAL"])("%s + vadesi geçmiş + gönderim kanıtı → sunulur", (status) => {
    render(<ExpenseOverdueAction expenseId="e1" status={status} pastDue hasSendEvidence />);
    expect(button()).toBeInTheDocument();
  });
  it.each([
    ["vadesi geçmemiş", { status: "SENT", pastDue: false, hasSendEvidence: true }],
    ["gönderim kanıtı yok", { status: "SENT", pastDue: true, hasSendEvidence: false }],
    ["alanları taşımayan eski yanıt", { status: "SENT" }],
    ["bekleyen talep", { status: "PENDING", pastDue: true, hasSendEvidence: true }],
    ["zaten gecikmiş", { status: "OVERDUE", pastDue: true, hasSendEvidence: true }],
    ["ödenmiş", { status: "PAID", pastDue: true, hasSendEvidence: true }],
    ["iptal edilmiş", { status: "CANCELLED", pastDue: true, hasSendEvidence: true }],
  ])("%s → sunulmaz", (_name, props) => {
    render(<ExpenseOverdueAction expenseId="e1" {...props} />);
    expect(button()).toBeNull();
  });
});

it("işaretleme tek istek gönderir, satırı yeniden okutur ve sonuç satır değişince de görünür", async () => {
  vi.mocked(api.createExpenseOverdueTask).mockResolvedValue({ id: "t1" });
  const onMarked = vi.fn();
  const view = render(<ExpenseOverdueAction expenseId="e1" status="SENT" pastDue hasSendEvidence onMarked={onMarked} />);
  await press();
  expect(api.createExpenseOverdueTask).toHaveBeenCalledExactlyOnceWith("e1");
  expect(onMarked).toHaveBeenCalledOnce();
  view.rerender(<ExpenseOverdueAction expenseId="e1" status="OVERDUE" pastDue hasSendEvidence onMarked={onMarked} />);
  expect(screen.getByRole("status").textContent).toBe("Talep gecikmiş olarak işaretlendi; takip görevi açık.");
  expect(button()).toBeNull();
});

it.each([
  [409, "EXPENSE_OVERDUE_NOT_DUE", "Vadesi henüz geçmemiş masraf talebi gecikmiş olarak işaretlenemez"],
  [409, "EXPENSE_OVERDUE_NO_REMAINING", "Kalan tutarı bulunmayan masraf talebi gecikmiş olarak işaretlenemez"],
  [400, "EXPENSE_OVERDUE_CANCELLED", "Ödeme alınmış veya iptal edilmiş talep gecikmiş durumuna taşınamaz"],
])("kodlu ret (%s %s) Türkçe nedeniyle yazılır; satır yeniden okunur, başarı yazılmaz", async (status, code, message) => {
  vi.mocked(api.createExpenseOverdueTask).mockRejectedValue(refusal(status, code, message));
  const onMarked = vi.fn();
  render(<ExpenseOverdueAction expenseId="e1" status="SENT" pastDue hasSendEvidence onMarked={onMarked} />);
  await press();
  expect(screen.getByRole("alert").textContent).toBe(message);
  expect(onMarked).toHaveBeenCalledOnce();
  expect(screen.queryByRole("status")).toBeNull();
});

it("yanıt gelmezse işlem yapılmadı denmez ve istek kendiliğinden yinelenmez", async () => {
  vi.mocked(api.createExpenseOverdueTask).mockRejectedValue(new TypeError("Failed to fetch"));
  const onMarked = vi.fn();
  render(<ExpenseOverdueAction expenseId="e1" status="SENT" pastDue hasSendEvidence onMarked={onMarked} />);
  await press();
  expect(screen.getByRole("alert").textContent).toBe("İşaretlemenin sonucu doğrulanamadı; talebin güncel durumunu yeniden okuyun.");
  expect(onMarked).toHaveBeenCalledOnce();
  expect(api.createExpenseOverdueTask).toHaveBeenCalledOnce();
});
