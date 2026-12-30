import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), put: vi.fn() } }));
import { api } from "@/lib/api";
import { CheckPresentmentDays } from "../CheckPresentmentDays";

const get = vi.mocked(api.get);
const put = vi.mocked(api.put);
const CEK = { id: "i1", instrumentType: "CEK", serialNo: "S-1", presentmentDate: null };
const goster = (rows: unknown, onSaved = vi.fn()) => {
  get.mockResolvedValue({ data: rows } as never);
  render(<CheckPresentmentDays caseId="c1" onSaved={onSaved} />);
  return onSaved;
};

/** Açılmış dosyada çek ibraz günü: eksik gün görünür, dayanaksız ya da ileri gün gönderilmez, kayıt sonrası hesap yenilenir. */
describe("CheckPresentmentDays", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(cleanup);

  it("yalnız çekleri gösterir; gün ve dayanakla kaydeder, hesabı yeniletir", async () => {
    const onSaved = goster([CEK, { ...CEK, id: "i2", instrumentType: "SENET", serialNo: "S-2" }]);
    put.mockResolvedValue({ data: {} } as never);
    expect(await screen.findByText("ibraz günü yazılmamış")).toBeTruthy();
    expect(screen.queryByText(/S-2/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "S-1 numaralı çekin ibraz gününü yaz" }));
    fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));
    expect(screen.getByRole("alert").textContent).toBe("İbraz gününü yazın.");
    fireEvent.change(screen.getByLabelText("İbraz günü"), { target: { value: "2999-01-01" } });
    fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));
    expect(screen.getByRole("alert").textContent).toContain("bugünden sonra olamaz");
    fireEvent.change(screen.getByLabelText("İbraz günü"), { target: { value: "2026-03-02" } });
    fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));
    expect(screen.getByRole("alert").textContent).toContain("dayanağını yazın");
    expect(put).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText(/Dayanak/), { target: { value: " Sentetik banka şerhi " } });
    fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(put).toHaveBeenCalledWith("/case-instruments/i1/presentment-day", { presentmentDate: "2026-03-02", sourceReference: "Sentetik banka şerhi" });
    expect(screen.getByRole("status").textContent).toContain("02.03.2026");
  });

  it("çek yoksa bölüm görünmez; liste okunamazsa nedeni yazılır, ret girilen bilgiyi silmez", async () => {
    goster([]);
    await waitFor(() => expect(get).toHaveBeenCalled());
    expect(screen.queryByTestId("cek-ibraz-gunleri")).toBeNull();
    cleanup();
    goster({ bozuk: true });
    expect((await screen.findByRole("alert")).textContent).toContain("Çek kayıtları okunamadı");
    cleanup();
    goster([{ ...CEK, presentmentDate: "2026-03-02T00:00:00.000Z" }]);
    put.mockRejectedValue(new Error("x"));
    fireEvent.click(await screen.findByRole("button", { name: "S-1 numaralı çekin ibraz gününü düzelt" }));
    fireEvent.change(screen.getByLabelText(/Dayanak/), { target: { value: "Sentetik şerh" } });
    fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect((screen.getByLabelText("İbraz günü") as HTMLInputElement).value).toBe("2026-03-02");
  });
});
