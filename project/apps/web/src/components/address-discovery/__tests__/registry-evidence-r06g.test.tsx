import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { api, type InstitutionLetterDTO, type UyapQueryDTO } from "@/lib/api";
import { AddressResearchWidget } from "../AddressResearchWidget";

/** Owner kararı 27.12.2026, soru 24-B: nüfus adres yanıtında kaynak sistem ve sorgu tarihi girilir; karar ya da neden yazılmadığı görünür. */
const CLOSED = "Bu yanıt elverişlilik ve TK 21/2 kararı üretmez: bu yanıt türü için hukukçu teyidi henüz verilmedi.";
const query = (over: Partial<UyapQueryDTO> = {}): UyapQueryDTO =>
  ({ id: "q1", caseDebtorId: "cd1", queryType: "NUFUS_ADRES", queryCode: "AA", status: "PENDING", requestedAt: "2026-01-01T00:00:00.000Z", addressesFound: 0, registryEvidence: { open: false, text: CLOSED }, ...over });
const letter = (over: Partial<InstitutionLetterDTO> = {}): InstitutionLetterDTO =>
  ({ id: "y1", caseDebtorId: "cd1", institution: "NUFUS", letterType: "ADRES_SORGU", subject: "Adres talebi", body: "", status: "SENT", addressesFound: 0, createdAt: "2026-01-01T00:00:00.000Z", registryEvidence: { open: true, text: "Girin." }, ...over });

const open = async (queries: UyapQueryDTO[], letters: InstitutionLetterDTO[], readOnly = false) => {
  vi.spyOn(api, "getUyapQueriesForDebtor").mockResolvedValue(queries);
  vi.spyOn(api, "getInstitutionLettersForDebtor").mockResolvedValue(letters);
  render(<AddressResearchWidget caseId="c1" caseDebtorId="cd1" debtorId="d1" readOnly={readOnly} />);
  await screen.findByText("UYAP Sorguları");
};
const fill = (source = "Adres Kayıt Sistemi", day = "2026-01-02") => {
  fireEvent.click(screen.getByRole("button", { name: /Adres Ekle/ }));
  fireEvent.change(screen.getByPlaceholderText("Tam adres..."), { target: { value: "Sentetik Sk. 1" } });
  if (source) fireEvent.change(screen.getByLabelText("Yanıtta yazan kaynak sistem"), { target: { value: source } });
  if (day) fireEvent.change(screen.getByLabelText("Yanıtta yazan sorgu tarihi"), { target: { value: day } });
};

describe("nüfus adres yanıtının kaynağı (soru 24-B)", () => {
  beforeEach(() => {
    vi.spyOn(api, "getDebtorAddresses").mockResolvedValue([]);
    vi.spyOn(api, "getClientInfoRequestsForCase").mockResolvedValue([]);
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it("bekleyen sorgu borçlu panelinden açılır; yolun kapalı olduğu yazar, girilen kaynak gider, karar yazılmama nedeni görünür", async () => {
    const record = vi.spyOn(api, "recordUyapQueryResponse").mockResolvedValue({ ...query(), addressNotices: [], registryDecision: { applied: false, message: "Karar yazılmadı: neden." } } as never);
    await open([query(), query({ id: "q0", status: "COMPLETED" })], []);
    fireEvent.click(await screen.findByRole("button", { name: /MERNİS Adres: Sonucu gir/ }));
    expect(screen.getByRole("note").textContent).toBe(CLOSED);
    fill();
    fireEvent.click(screen.getByRole("button", { name: "Sonucu Kaydet" }));
    expect(await screen.findByText("Karar yazılmadı: neden.")).toBeTruthy();
    expect(record).toHaveBeenCalledWith("q1", expect.objectContaining({ registrySource: "Adres Kayıt Sistemi", registryQueriedAt: "2026-01-02" }));
    expect(screen.queryByText(/doğrulanmış sayılmadı/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Tamam" }));
    await waitFor(() => expect(screen.queryByText("Karar yazılmadı: neden.")).toBeNull());
  });

  it("kaynak girilmediyse istekte alan yok; pencere eskisi gibi kapanır", async () => {
    const record = vi.spyOn(api, "recordUyapQueryResponse").mockResolvedValue({ ...query(), addressNotices: [], registryDecision: { applied: false, message: "Karar yazılmadı." } } as never);
    await open([query()], []);
    fireEvent.click(await screen.findByRole("button", { name: /Sonucu gir/ }));
    fill("", "");
    fireEvent.click(screen.getByRole("button", { name: "Sonucu Kaydet" }));
    await waitFor(() => expect(screen.queryByPlaceholderText("Tam adres...")).toBeNull());
    expect(Object.keys(record.mock.calls[0][1])).not.toEqual(expect.arrayContaining(["registrySource"]));
    expect(screen.queryByText("Karar yazılmadı.")).toBeNull();
  });

  it("öteki sorgularda kaynak alanı yoktur", async () => {
    await open([query({ queryType: "GSM", queryCode: "AR", registryEvidence: undefined })], []);
    fireEvent.click(await screen.findByRole("button", { name: /Sonucu gir/ }));
    expect(screen.queryByLabelText("Yanıtta yazan kaynak sistem")).toBeNull();
  });

  it("gönderilmiş nüfus yazısının yanıtı aynı alanlarla girilir; yazılan karar görünür", async () => {
    const record = vi.spyOn(api, "markInstitutionLetterAsResponded").mockResolvedValue({ ...letter(), addressNotices: [], registryDecision: { applied: true, message: "Adres tebligata elverişli kaydedildi." } } as never);
    await open([], [letter(), letter({ id: "y0", status: "RESPONDED", subject: "Eski" })]);
    expect(screen.queryByText(/Eski/)).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: /Adres talebi: Yanıtı gir/ }));
    fill();
    fireEvent.click(screen.getByRole("button", { name: "Yanıtı Kaydet" }));
    expect(await screen.findByText("Adres tebligata elverişli kaydedildi.")).toBeTruthy();
    expect(record).toHaveBeenCalledWith("y1", expect.objectContaining({ registrySource: "Adres Kayıt Sistemi", registryQueriedAt: "2026-01-02", addresses: [expect.objectContaining({ fullAddress: "Sentetik Sk. 1" })] }));
  });

  it("taslak yazı önce gönderildi olarak kaydedilir; yol seçilmeden kaydedilmez ve hata pencerede kalır", async () => {
    const sent = vi.spyOn(api, "markInstitutionLetterAsSent").mockRejectedValueOnce(new Error("Yazı bulunamadı")).mockResolvedValue(letter() as never);
    await open([], [letter({ status: "DRAFT" })]);
    fireEvent.click(await screen.findByRole("button", { name: /Gönderildi yap/ }));
    const save = screen.getByRole("button", { name: "Gönderildi Olarak Kaydet" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/Gönderim yolu/), { target: { value: "KEP" } });
    fireEvent.click(save);
    expect(await screen.findByRole("alert")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Gönderildi Olarak Kaydet" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent).toHaveBeenLastCalledWith("y1", { sentMethod: "KEP" });
  });

  it("pasif kayıtta bekleyen yanıt düğmesi yoktur", async () => {
    await open([query()], [letter()], true);
    await waitFor(() => expect(api.getUyapQueriesForDebtor).toHaveBeenCalled());
    expect(screen.queryByRole("region", { name: "Bekleyen yanıtlar" })).toBeNull();
  });
});
