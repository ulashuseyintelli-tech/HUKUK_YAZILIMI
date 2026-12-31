import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { api } from "@/lib/api";
import { ThirdPartyPanel } from "../ThirdPartyPanel";

const DOSYA = {
  id: "e1", externalOffice: "Sentetik İcra Dairesi", externalCaseNo: "2026/777", counterpartyName: "Sentetik Karşı Taraf", claimAmount: 777.43, claimCurrency: "TRY",
  attachmentStatus: "HACIZ_TALEP", allowedManualTransitions: [],
};

beforeEach(() => {
  vi.spyOn(api, "get").mockImplementation(async (url: string) => ({ data: url.includes("external-cases") ? [DOSYA] : [] }) as never);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("alacak haczi talebi, açık olan borçlu için istenir; sunucunun ret nedeni kullanıcıya gösterilir", async () => {
  const fetchMock = vi.fn(async () => ({ ok: false, json: async () => ({ message: "Sentetik ret nedeni" }) }));
  const alertMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("alert", alertMock);
  render(<ThirdPartyPanel caseDebtorId="cd2" debtorName="Sentetik Borçlu" caseId="c1" />);
  fireEvent.click(screen.getByRole("button", { name: /Dosya/ }));
  fireEvent.click(await screen.findByRole("button", { name: /Haciz Talebi/ }));
  await waitFor(() => expect(alertMock).toHaveBeenCalledWith("Sentetik ret nedeni"));
  const [url, init] = fetchMock.mock.calls[0] as unknown as [string, { body: string }];
  expect(url).toContain("/documents/case/c1/alacak-haczi-talebi");
  expect(JSON.parse(init.body)).toMatchObject({ caseDebtorId: "cd2", externalCaseNo: "2026/777" });
});
