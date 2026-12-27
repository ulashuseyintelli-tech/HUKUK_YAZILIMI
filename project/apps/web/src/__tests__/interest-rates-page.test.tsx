import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";

vi.mock("@/lib/api/client", () => ({ apiClient: { get: vi.fn() } }));
import { apiClient } from "@/lib/api/client";
import InterestRatesPage from "@/app/(dashboard)/settings/interest-rates/page";

const get = apiClient.get as ReturnType<typeof vi.fn>;
const row = (p: object = {}) => ({
  id: "r1", validFrom: "2026-07-31", validTo: "2026-12-31", annualRate: 0.31, status: "KULLANILIR", current: true, source: "TCMB 30.07.2026 reeskont oranı",
  sourceUrl: "https://www.tcmb.gov.tr/oran", gazetteDate: "2025-12-20", gazetteNumber: "33113", verifiedAt: "2026-12-27", verificationMethod: "Resmî sayfada görüldü", ...p,
});
const list = (types: object[]) => ({ data: { today: "2026-12-27", canChange: false, types } });
const legal = (p: object = {}) => ({ interestType: "LEGAL_3095", name: "yasal faiz (3095 s.K. m.1)", rows: [row()], startsOn: "2026-07-31", warnings: [], history: [], ...p });

describe("Faiz Oranları ekranı", () => {
  beforeEach(() => get.mockReset());

  it("tür, oran, dönem, kaynak, doğrulama tarihi ve geçmişi gösterir; oran yazan düğme yoktur", async () => {
    get.mockResolvedValue(list([legal({ history: [{ at: "2026-12-27T21:30:00Z", action: "EKLENDI", validFrom: "2026-07-31", validTo: "2026-12-31", annualRate: 0.31, reason: "ilk yükleme" }] })]));
    render(<InterestRatesPage />);
    const section = await screen.findByRole("region", { name: "Yasal faiz (3095 s.K. m.1)" });
    expect(get).toHaveBeenCalledWith("/interest-rates");
    for (const text of ["%31,00", "Bugün geçerli", "Hesapta kullanılır", "27.12.2026", "Resmî sayfada görüldü"]) expect(within(section).getByText(text)).toBeInTheDocument();
    expect(section).toHaveTextContent("31.07.2026 – 31.12.2026");
    expect(section).toHaveTextContent("Resmî Gazete 20.12.2025, sayı 33113");
    expect(section).toHaveTextContent("31.07.2026 gününden öncesi için oran yok; o günleri içeren faiz hesaplanmaz.");
    expect(within(section).getByRole("link", { name: "TCMB 30.07.2026 reeskont oranı" })).toHaveAttribute("href", "https://www.tcmb.gov.tr/oran");
    expect(section).toHaveTextContent("28.12.2026 · Eklendi: 31.07.2026 – 31.12.2026, %31,00 · Gerekçe: ilk yükleme"); // Türkiye günü
    expect(screen.getAllByRole("button").map((button) => button.textContent?.trim())).toEqual(["Yenile"]);
  });

  it("eksik dönem uyarısı ve kullanılmayan eski satır açıkça görünür", async () => {
    get.mockResolvedValue(list([legal({
      startsOn: null,
      warnings: ["Bugün geçerli, doğrulanmış oran yok; son oran 31.12.2026 gününde bitti."],
      rows: [row({ status: "DOGRULANMAMIS", current: false, validTo: null, source: null, sourceUrl: null, gazetteDate: null, verifiedAt: null, verificationMethod: null })],
    })]));
    render(<InterestRatesPage />);
    expect(within(await screen.findByRole("list", { name: "Uyarılar" })).getByText(/doğrulanmış oran yok/)).toBeInTheDocument();
    expect(screen.getByText("Doğrulanmamış, kullanılmaz")).toBeInTheDocument();
    expect(screen.getByText("Kaynak kaydı yok")).toBeInTheDocument();
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByText("Bugün geçerli")).toBeNull();
    expect(screen.queryByText(/gününden öncesi için oran yok/)).toBeNull();
  });

  it("yetki reddi ve okuma hatası boş tablo gibi görünmez; yeniden denenir", async () => {
    get.mockRejectedValueOnce(Object.assign(new Error("x"), { status: 403, body: { message: "Faiz oranlarını görme izniniz kapatılmış." } }));
    const { unmount } = render(<InterestRatesPage />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Faiz oranlarını görme izniniz kapatılmış.");
    expect(screen.queryByText("Tekrar dene")).toBeNull();
    unmount();

    get.mockRejectedValueOnce(Object.assign(new Error("x"), { status: 500 })).mockResolvedValueOnce(list([legal()]));
    render(<InterestRatesPage />);
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.queryByText("Kayıtlı oran yok.")).toBeNull();
    fireEvent.click(screen.getByText("Tekrar dene"));
    expect(await screen.findByText("%31,00")).toBeInTheDocument();
  });
});
