import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApiHttpError } from "@/lib/api-error";

/**
 * FINAL-R03 — müvekkil ayarlarındaki "Vekaletler" penceresi.
 *
 * K-EK-17: pasif müvekkile vekâlet eklenmesi 409 ile reddedilir; kullanıcı nedeni ve ne yapacağını (önce müvekkili
 * etkinleştirme) okur, form kapanmaz ve başarı izlenimi verilmez.
 */
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams() }));
vi.mock("@/components/client/PoaScannerWizard", () => ({ PoaScannerWizard: () => null }));
vi.mock("@/components/client/PoaCaseLinks", () => ({ PoaCaseLinks: () => null, default: () => null }));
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
    const message = "Pasif müvekkile vekalet eklenemez; önce müvekkili etkinleştirin.";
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
});
