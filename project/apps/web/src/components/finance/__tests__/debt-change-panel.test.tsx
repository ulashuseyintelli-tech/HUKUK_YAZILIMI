/** İki gün arasındaki borç farkı: satırlar sunucudan gelir, hesap durduysa sıfır yerine neden yazılır. Değerler sentetik. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { DebtChangePanel } from "../DebtChangePanel";
import { buildApiHttpError } from "@/lib/api-error";
import { formatReportAmount as tl } from "@/components/reports/report-interest-display";
import { api } from "@/lib/api";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn() } }));
const get = api.get as unknown as ReturnType<typeof vi.fn>;

const satir = {
  paraBirimi: "TRY", durum: "ACIKLANDI", ilkBorc: 36_500, sonBorc: 32_430.4, fark: -4_069.6, kalemler: [], bekleyenTahsilatlar: [{ gun: "2026-10-05", tutar: 111.11 }],
  faizler: [{ alacak: "Asıl Alacak", bolum: "ASIL_ALACAK", baslangic: "2026-09-01", bitis: "2026-10-01", gun: 30, oranYuzde: 31, matrah: 36_500, tutar: 930.4 }],
  tahsilatlar: [{ odemeId: "o1", gun: "2026-10-01", dusulen: 5_000, artan: 777.43, masraf: 0, faiz: 930.4, anapara: 4_069.6 }],
};
const yanit = (paraBirimleri: object[]) => ({ data: { success: true, data: { ilkGun: "2026-09-01", sonGun: "2026-10-01", paraBirimleri } } });
const goster = () => fireEvent.click(screen.getByRole("button", { name: "Farkı göster" }));

describe("Borç neden değişti?", () => {
  beforeEach(() => get.mockReset());
  afterEach(cleanup);

  it("istek yalnız kullanıcı isteyince gider; faiz, tahsilat ve bekleyen tahsilat ayrı satırdır", async () => {
    get.mockResolvedValue(yanit([satir]));
    render(<DebtChangePanel caseId="d1" until="2026-10-01" />);
    expect(get).not.toHaveBeenCalled();
    goster();
    const bolum = await screen.findByRole("region", { name: "Borç farkı TRY" });
    expect(get).toHaveBeenCalledWith("/reports/debt-change/d1?to=2026-10-01");
    const satirlar = within(bolum).getAllByRole("listitem");
    expect(satirlar[0]).toHaveTextContent(`01.09.2026 günü borç${tl(36_500)}`);
    expect(satirlar[1]).toHaveTextContent(`Asıl Alacak: faiz, 01.09.2026 - 01.10.2026+${tl(930.4)}30 gün, yıllık %31,00, matrah ${tl(36_500)}`);
    expect(satirlar[2]).toHaveTextContent(`01.10.2026 tahsilatı${tl(-5_000)}`);
    expect(satirlar[2]).toHaveTextContent(`Borcu aşan ${tl(777.43)} borca sayılmadı.`);
    expect(satirlar[3]).toHaveTextContent(`01.10.2026 günü borç${tl(32_430.4)}`);
    expect(within(bolum).getByText(/mahsubu bekliyor; borçtan düşülmedi/)).toHaveTextContent(tl(111.11));
  });

  it("hesap durduysa sıfır değil neden yazılır", async () => {
    get.mockResolvedValue(yanit([{ ...satir, durum: "HESAPLANMADI", neden: "01.10.2026: Faiz türü seçilmemiş.", ilkBorc: null, sonBorc: null, fark: null, faizler: [], tahsilatlar: [], bekleyenTahsilatlar: [] }]));
    render(<DebtChangePanel caseId="d1" />);
    goster();
    expect(await screen.findByRole("status")).toHaveTextContent("Faiz türü seçilmemiş.");
    expect(screen.getAllByText("Hesaplanamadı")).toHaveLength(2);
    expect(screen.queryByText(/^Fark:/)).toBeNull();
  });

  it("sunucunun ret nedeni yazılır; gün ya da dosya değişince eski sonuç kalmaz, geç gelen yanıt yazılmaz", async () => {
    get.mockRejectedValueOnce(buildApiHttpError({ statusCode: 400, message: "İlk gün son günden önce olmalıdır.", error: "Bad Request" }, 400));
    const { rerender } = render(<DebtChangePanel caseId="d1" />);
    goster();
    expect(await screen.findByRole("alert")).toHaveTextContent("İlk gün son günden önce olmalıdır.");

    let coz!: (deger: unknown) => void;
    get.mockReturnValueOnce(new Promise((r) => { coz = r; }));
    goster();
    expect(screen.queryByRole("alert")).toBeNull();
    rerender(<DebtChangePanel caseId="d2" />);
    coz(yanit([satir]));
    await Promise.resolve(); await Promise.resolve();
    expect(screen.queryByRole("region", { name: "Borç farkı TRY" })).toBeNull();
    expect(screen.getByRole("button", { name: "Farkı göster" })).toBeEnabled();
  });
});
