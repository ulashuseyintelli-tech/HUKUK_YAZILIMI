import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { api, type UyapQueryDTO } from "@/lib/api";
import { UyapQueryList } from "../UyapQueryList";
import { UyapQueryResponseModal } from "../modals/UyapQueryResponseModal";

/** FINAL R04 ADR-2: sonuçlanmış sorgu yalnız açık istekle, bir kez yenilenir. R03D-09: yanıt penceresi adresleri bir kez gönderir. */
const query = (over: Partial<UyapQueryDTO> = {}): UyapQueryDTO =>
  ({ id: "q1", caseDebtorId: "cd1", queryType: "NUFUS_ADRES", queryCode: "AA", status: "COMPLETED", requestedAt: "2026-01-01T00:00:00.000Z", addressesFound: 1, canRenew: true, ...over });

describe("UYAP sorgusunu yenileme", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(api, "getSuggestedUyapQueries").mockResolvedValue([]);
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  const show = async (rows: UyapQueryDTO[], readOnly = false) => {
    const load = vi.spyOn(api, "getUyapQueriesForDebtor").mockResolvedValue(rows);
    const onQueryClick = vi.fn();
    render(<UyapQueryList caseDebtorId="cd1" readOnly={readOnly} onQueryClick={onQueryClick} />);
    await screen.findAllByText("MERNİS Adres");
    return { load, onQueryClick };
  };

  it("düğme yalnız sunucunun yenilenebilir dediği satırda çıkar; pasif kayıtta çıkmaz; yenileme bağı yazar", async () => {
    await show([query({ id: "q2", status: "NO_RESULT", renewsQueryId: "q1" }), query({ canRenew: false })]);
    expect(screen.getAllByRole("button", { name: /Yenile/ })).toHaveLength(1);
    expect(screen.getAllByText(/önceki sorgunun yenilemesi/)).toHaveLength(1);
    cleanup();
    await show([query()], true);
    expect(screen.queryByRole("button", { name: /Yenile/ })).toBeNull();
  });

  it("onay verilmezse istek gitmez; çift tıklama tek istek gönderir, eski sorguya bağlar ve listeyi yeniler", async () => {
    const create = vi.spyOn(api, "createUyapQuery").mockResolvedValue(query({ id: "q2", status: "PENDING" }));
    const ask = vi.spyOn(window, "confirm").mockReturnValue(false);
    const { load, onQueryClick } = await show([query()]);
    const button = screen.getByRole("button", { name: /Yenile/ });
    fireEvent.click(button);
    expect(create).not.toHaveBeenCalled();
    ask.mockReturnValue(true);
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    expect(create.mock.calls).toEqual([[{ caseDebtorId: "cd1", queryType: "NUFUS_ADRES", renewsQueryId: "q1" }]]);
    expect(onQueryClick).not.toHaveBeenCalled();
  });

  it("belirsiz sonuçta istek yinelenmez; hata yazılır ve liste yeniden okunur", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const create = vi.spyOn(api, "createUyapQuery").mockRejectedValue(new Error("Bağlantı kesildi."));
    const { load } = await show([query()]);
    fireEvent.click(screen.getByRole("button", { name: /Yenile/ }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/Bağlantı kesildi\. Yeniden denemeden önce/);
    expect([create.mock.calls.length, load.mock.calls.length]).toEqual([1, 2]);
  });
});

describe("UYAP yanıt penceresi", () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it("adresleri yalnız yanıtla ve bir kez gönderir", async () => {
    const again = vi.spyOn(api, "processUyapQueryAddresses").mockResolvedValue({} as never);
    const record = vi.spyOn(api, "recordUyapQueryResponse").mockResolvedValue({ ...query(), addressNotices: [] } as never);
    const onClose = vi.fn();
    render(<UyapQueryResponseModal open onClose={onClose} query={query({ status: "PENDING", canRenew: false })} />);
    fireEvent.click(screen.getByRole("button", { name: /Adres Ekle/ }));
    fireEvent.change(screen.getByPlaceholderText("Tam adres..."), { target: { value: "Sentetik Sk. 1" } });
    const save = screen.getByRole("button", { name: "Sonucu Kaydet" });
    fireEvent.click(save);
    fireEvent.click(save);
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect([record.mock.calls.length, again.mock.calls.length]).toEqual([1, 0]);
  });
});
