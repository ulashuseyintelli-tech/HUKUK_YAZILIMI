import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApiHttpError } from "@/lib/api-error";

/**
 * FINAL-R03 — müvekkil ayarlarındaki "Vekaletler" penceresi.
 *
 * K-EK-17: pasif müvekkile vekâlet eklenmesi 409 ile reddedilir; kullanıcı nedeni ve ne yapacağını (önce müvekkili
 * etkinleştirme) okur, form kapanmaz ve başarı izlenimi verilmez.
 *
 * K-28: süresi dolmuş vekâlet bu pencereden iptal edilebilir; iptalden sonra kayıt ve bağlı dosyalar bölümü listede kalır.
 */
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams() }));
vi.mock("@/components/client/PoaScannerWizard", () => ({ PoaScannerWizard: () => null }));
vi.mock("@/components/client/PoaCaseLinks", () => ({ PoaCaseLinks: ({ poaId }: { poaId: string }) => <p>{`bağlı dosyalar: ${poaId}`}</p> }));
vi.mock("@/components/client/PoaDismissalDocuments", () => ({ PoaDismissalDocuments: ({ poaId }: { poaId: string }) => <p>{`azil belgeleri: ${poaId}`}</p> }));
vi.mock("@/components/bulk-email-modal", () => ({ BulkEmailModal: () => null }));
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() } }));

import { api } from "@/lib/api";
import ClientsSettingsPage from "@/app/(dashboard)/settings/clients/page";

const apiMock = api as unknown as Record<"get" | "post" | "put" | "delete", ReturnType<typeof vi.fn>>;
const CLIENT = { id: "client-1", type: "PERSON", name: "Sentetik Müvekkil", contacts: [], powerOfAttorneys: [] };

let poas: Array<Record<string, unknown>>;
const poaReads = () => apiMock.get.mock.calls.filter(([url]) => url === "/poa/client/client-1").length;

async function openPoaWindow() {
  render(<ClientsSettingsPage />);
  fireEvent.click(await screen.findByTitle("Vekaletler"));
  await screen.findByRole("button", { name: /Yeni Vekalet Ekle/ });
  await waitFor(() => expect(poaReads()).toBe(1));
}

describe("FINAL-R03 — Vekaletler penceresi", () => {
  let alertSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.clearAllMocks();
    poas = [];
    alertSpy = vi.spyOn(window, "alert").mockImplementation(() => undefined);
    apiMock.get.mockImplementation((url: string) => {
      if (url === "/clients") return Promise.resolve({ data: { data: [CLIENT] } });
      if (url === "/clients/lifecycle-eligibility") return Promise.resolve({ data: { data: { eligible: true } } });
      if (url === "/poa/client/client-1") return Promise.resolve({ data: poas });
      if (url === "/lawyers") return Promise.resolve({ data: { data: [] } });
      return Promise.reject(new Error(`taklit edilmemiş GET ${url}`));
    });
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it("K-EK-17: pasif müvekkil reddi olduğu gibi gösterilir; form açık kalır, liste yenilenmez", async () => {
    const message = "Pasif müvekkile vekalet eklenemez; önce müvekkili etkinleştirin. Etkinleştirme şu anda uygulama ekranlarından yapılamıyor.";
    apiMock.post.mockRejectedValue(buildApiHttpError({ message, reasonCode: "POA_CLIENT_INACTIVE" }, 409));
    await openPoaWindow();
    fireEvent.click(screen.getByRole("button", { name: /Yeni Vekalet Ekle/ }));
    const heading = screen.getByRole("heading", { name: "Yeni Vekalet Ekle" });
    const journal = heading.parentElement!.querySelector("input")!;
    fireEvent.change(journal, { target: { value: "100" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Kaydet" })); });

    expect(apiMock.post).toHaveBeenCalledTimes(1);
    expect(apiMock.post.mock.calls[0][0]).toBe("/poa");
    expect(alertSpy.mock.calls).toEqual([[message]]);
    expect(screen.getByRole("heading", { name: "Yeni Vekalet Ekle" })).toBeTruthy();
    expect((heading.parentElement!.querySelector("input") as HTMLInputElement).value).toBe("100");
    expect(poaReads()).toBe(1);
  });

  const EXPIRED = {
    id: "poa-1", status: "EXPIRED", isActive: true, isLimited: true, validUntil: "2026-04-01T00:00:00.000Z",
    journalNo: "100", scopeType: "GENEL", lawyers: [], hasFile: false,
  };

  it("K-28: süresi dolmuş vekâlet iptal edilir; kayıt 'İptal Edilmiş' olarak ve bağlı dosyalarıyla listede kalır", async () => {
    poas = [EXPIRED];
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    apiMock.delete.mockImplementation((url: string) => {
      poas = [{ ...EXPIRED, status: "REVOKED", isActive: false }];
      return Promise.resolve({ data: { success: true }, url });
    });
    await openPoaWindow();
    expect(await screen.findByText("Süresi Dolmuş")).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByTitle("Vekaleti iptal et")); });

    // R06 / S31: süresi dolmuş vekâlette soru açık teyit ister ve teyit sunucuya bildirilir.
    expect(confirmSpy.mock.calls).toEqual([[expect.stringMatching(/süresi dolmuş.*teyit ediyor musunuz.*Azil belgesi al/)]]);
    expect(apiMock.delete.mock.calls.map(([url]) => url)).toEqual(["/poa/poa-1?confirmExpired=true"]);
    expect(await screen.findByText("İptal Edilmiş")).toBeTruthy();
    expect(screen.queryByText("Süresi Dolmuş")).toBeNull();
    expect(screen.getByText("bağlı dosyalar: poa-1")).toBeTruthy();
    expect(alertSpy).not.toHaveBeenCalled();
  });

  it("R06 / S31: süresi dolmamış vekâletin iptali eskisi gibidir; azil belgesi bölümü her vekâlette vardır", async () => {
    poas = [{ ...EXPIRED, status: "ACTIVE", validUntil: "2999-01-01T00:00:00.000Z" }];
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    apiMock.delete.mockResolvedValue({ data: { success: true } });
    await openPoaWindow();
    expect(await screen.findByText("azil belgeleri: poa-1")).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByTitle("Vekaleti iptal et")); });
    expect(confirmSpy.mock.calls).toEqual([["Bu vekalet silinmez; hukuki geçmiş korunarak iptal edilir. Devam edilsin mi?"]]);
    expect(apiMock.delete.mock.calls.map(([url]) => url)).toEqual(["/poa/poa-1"]);
  });

  it("K-28: yetki reddinde neden gösterilir ve vekâlet iptal edilmiş görünmez", async () => {
    poas = [EXPIRED];
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const message = "Vekaleti iptal etme yetkiniz yok (PARTNER veya yetkilendirilmiş avukat gerekir)";
    apiMock.delete.mockRejectedValue(buildApiHttpError({ message }, 403));
    await openPoaWindow();
    await act(async () => { fireEvent.click(screen.getByTitle("Vekaleti iptal et")); });

    expect(alertSpy.mock.calls).toEqual([[message]]);
    expect(screen.getByText("Süresi Dolmuş")).toBeTruthy();
    expect(screen.queryByText("İptal Edilmiş")).toBeNull();
  });
});
