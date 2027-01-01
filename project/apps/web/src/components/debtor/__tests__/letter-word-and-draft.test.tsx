import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { api } from "@/lib/api";
import { ThirdPartyPanel } from "../ThirdPartyPanel";

/** 89 ihbarnamesi ve alacak haczi talebi: Word çıktısı ve onay bekleyen metnin taslağı. Kişiler ve tutarlar sentetiktir. */
const DOSYA = {
  id: "e1", externalOffice: "Sentetik İcra Dairesi", externalCaseNo: "2026/777", counterpartyName: "Sentetik Karşı Taraf", claimAmount: 777.43, claimCurrency: "TRY",
  attachmentStatus: "HACIZ_TALEP", allowedManualTransitions: [],
};
const ucuncu = (approval: string) => ({
  id: "tp1", name: "Sentetik Banka", type: "BANKA", address: "Sentetik adres", isActive: true,
  noticeText: { approval, message: "İhbarname metni onay bekliyor." },
  ihbarnameStatus: { currentStage: "89_1", canProceed: false, message: "Sentetik durum" },
});
let fetchMock: ReturnType<typeof vi.fn>;
const istekler = () => fetchMock.mock.calls.map(([url, init]) => [String(url).replace(/^.*\/api\//, "/"), JSON.parse(init.body)]);

beforeEach(() => {
  fetchMock = vi.fn(async () => ({ ok: true, blob: async () => new Blob(["x"]), headers: new Headers() }));
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("alert", vi.fn());
  URL.createObjectURL = vi.fn(() => "blob:sentetik");
  URL.revokeObjectURL = vi.fn();
  HTMLAnchorElement.prototype.click = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const ac = (uclar: object[], dosyalar: object[] = []) => {
  vi.spyOn(api, "get").mockImplementation(async (url: string) => ({ data: url.includes("external-cases") ? dosyalar : uclar }) as never);
  render(<ThirdPartyPanel caseDebtorId="cd2" debtorName="Sentetik Borçlu" caseId="c1" />);
};

describe("89 ihbarnamesi ve alacak haczi belgeleri", () => {
  it("onaylı ihbarname Word olarak aynı bilgilerle indirilir", async () => {
    ac([ucuncu("ONAYLI")]);
    fireEvent.click(await screen.findByRole("button", { name: /89\/1 Belgesi/ }));
    await waitFor(() => expect(istekler()).toHaveLength(1));
    fireEvent.click(await screen.findByRole("button", { name: "Word" }));
    await waitFor(() => expect(istekler()).toHaveLength(2));
    const [pdf, word] = istekler();
    expect([pdf[0], word[0]]).toEqual(["/documents/case/c1/ihbarname-89-1", "/documents/case/c1/ihbarname-89-1/word"]);
    expect(word[1]).toEqual(pdf[1]);
    expect(screen.queryByRole("button", { name: /taslağı/ })).toBeNull();
  });

  it("metni onay bekleyen ihbarnamede kesin belge düğmeleri kapalı, yalnız taslak açıktır", async () => {
    ac([ucuncu("ONAY_BEKLIYOR")]);
    expect(await screen.findByRole("button", { name: /89\/1 Belgesi/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Word" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Word taslağı gör" }));
    await waitFor(() => expect(istekler().map(([url]) => url)).toEqual(["/documents/case/c1/ihbarname-89-1/taslak?format=docx"]));
  });

  it("alacak haczi talebi onay beklediği için durursa nedeni yazılır ve taslak düğmeleri çıkar", async () => {
    ac([], [DOSYA]);
    fireEvent.click(screen.getByRole("button", { name: /Dosya/ }));
    expect(await screen.findByRole("button", { name: "Word" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: /taslağı/ })).toBeNull();
    fetchMock.mockImplementationOnce(async () => ({ ok: false, status: 400, json: async () => ({ code: "RESMI_METIN_ONAY_BEKLIYOR", message: "Metin onay bekliyor." }) }));
    fireEvent.click(screen.getByRole("button", { name: /Haciz Talebi/ }));
    fireEvent.click(await screen.findByRole("button", { name: "PDF taslağı gör" }));
    await waitFor(() => expect(istekler().map(([url]) => url)).toEqual(["/documents/case/c1/alacak-haczi-talebi", "/documents/case/c1/alacak-haczi-talebi/taslak?format=pdf"]));
    expect(alert).toHaveBeenCalledWith("Metin onay bekliyor.");
  });
});
