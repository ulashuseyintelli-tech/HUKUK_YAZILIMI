import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ThirdPartyPanel } from "@/components/debtor/ThirdPartyPanel";
import { api } from "@/lib/api";

vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
}));

/** 89 ihbarnamesi ucu üçüncü kişiyi `name` / `type` / `firstIhbarnameDate` alanlarından okur. Değerler sentetiktir. */
describe("ThirdPartyPanel 89 ihbarname isteği", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sunucunun okuduğu alan adlarını gönderir", async () => {
    const tp = { id: "tp-1", type: "BANKA", name: "Sentetik Banka", address: "Sentetik Sokak", ihbarname89_1_date: "2026-02-01T00:00:00.000Z", ihbarnameStatus: { currentStage: "89_2" } };
    vi.mocked(api.get).mockImplementation((endpoint: string) =>
      Promise.resolve({ data: endpoint.includes("/third-parties/with-status") ? [tp] : [] }) as never,
    );
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, json: async () => ({ message: "dur" }) });
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(window, "alert").mockImplementation(() => {});

    render(<ThirdPartyPanel caseDebtorId="cd-1" debtorName="Test Borçlu" caseId="c1" />);
    fireEvent.click(await screen.findByText(/89_2 Belgesi/));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ name: "Sentetik Banka", address: "Sentetik Sokak", type: "BANKA", firstIhbarnameDate: "01.02.2026" });
  });
});
