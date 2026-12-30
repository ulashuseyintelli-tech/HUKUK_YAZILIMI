/** K-07 / K-08: Hesap Özeti faizi ve borcu motorun hesabından okur; motor durursa sıfır yerine gerekçe yazar. Değerler sentetik. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HesapOzetiPanel } from "../HesapOzetiPanel";
import { apiClient } from "@/lib/api/client";
import { formatTL } from "@/hooks/useCaseCalculation";
import type { CaseCalculationResult } from "@/hooks/useCaseCalculation";
import type { MotorHesabi } from "../MotorHesabiPanel";

vi.mock("@/lib/api/client", () => ({ apiClient: { get: vi.fn() } }));
const apiGet = apiClient.get as unknown as ReturnType<typeof vi.fn>;

const eskiOzet: CaseCalculationResult = {
  caseId: "case-mh", hesapTarihi: "2026-03-02", takipTarihi: "2026-02-01", kalemTuru: "ASIL_ALACAK",
  asilAlacak: 1000, tazminat: 0, komisyon: 0, takipOncesiFaiz: 0, takipTutari: 1000,
  basvurmaHarci: 11, vekaletHarci: 12, pesinHarc: 13, dosyaGideri: 14, tebligatGideri: 15, vekaletPulu: 16, icraMasraflari: 81,
  pesinHarcDahilTahsilHarci: 17, pesinHarcHaricTahsilHarci: 18, vekaletUcreti: 700, takipSonrasiFaiz: 0,
  toplamBorc: 1781, sonBorc: 1799, toplamTahsilat: 0, kalanBorc: 1799, kalanAnapara: 1000,
  mahsupDetaylari: [], faizSegmentleri: { takipOncesi: [], takipSonrasi: [] }, tahsilOranlari: [{ oran: 0, label: "0", tutar: 1781 }],
};
const hesaplandi: MotorHesabi = {
  durum: "HESAPLANDI", hesapGunu: "2026-03-02", gerekceler: [], faizIstenmiyor: false, motorSurumu: "2", kuralSurumu: "v2", oranTablosuSurumu: "x",
  paraBirimleri: [{
    paraBirimi: "TRY", durum: "HESAPLANDI", gerekceler: [], asilAlacak: 1000, takipOncesiFaiz: 31, takipSonrasiFaiz: 58, toplamFaiz: 89,
    masrafVeFeri: 200, toplamBorc: 1289, borcaSayilanTahsilat: 100, borcuAsanTahsilat: 0, sonrakiTahsilat: 0, kayitliFaizDahil: 0, kayitliFaizHaric: 0, kalanAnapara: 989, kalanFaiz: 0, kalanBorc: 1189, uyarilar: [],
    donemler: [
      { alacakId: "a", alacak: "Asıl Alacak", asama: "TAKIP_ONCESI", baslangic: "2026-01-01", bitis: "2026-02-01", gun: 31, oranYuzde: 36.5, matrah: 1000, tutar: 31, kaynak: "Sentetik karar 1" },
      { alacakId: "a", alacak: "Asıl Alacak", asama: "TAKIP_SONRASI", baslangic: "2026-02-01", bitis: "2026-03-02", gun: 29, oranYuzde: 73, matrah: 1000, tutar: 58, kaynak: null },
    ],
  }],
};
const durdu: MotorHesabi = {
  ...hesaplandi, durum: "HESAPLANMADI",
  paraBirimleri: [{
    ...hesaplandi.paraBirimleri[0], durum: "HESAPLANMADI", gerekceler: ["Asıl alacağın faizi hesaplanamadı.", "Asıl Alacak: faiz türü seçilmemiş."],
    takipOncesiFaiz: null, takipSonrasiFaiz: null, toplamFaiz: null, toplamBorc: null, borcaSayilanTahsilat: null, kalanAnapara: null, kalanFaiz: null, kalanBorc: null, donemler: [],
  }],
};
const ac = async (motorHesabi: MotorHesabi, ek: Partial<CaseCalculationResult> = {}) => {
  apiGet.mockImplementation(async (url: string) => ({ data: String(url).includes("calculation-summary") ? { ...eskiOzet, ...ek, motorHesabi } : null }));
  render(<HesapOzetiPanel caseId="case-mh" />);
  return screen.findByTestId("motor-hesabi");
};

describe("Hesap Özeti: motor hesabı", () => {
  beforeEach(() => apiGet.mockReset());

  it("faiz, toplam ve kalan borç motordan; eski özetin sıfır faizi ve toplamı görünmez", async () => {
    await ac(hesaplandi);
    expect(screen.getByTestId("motor-takipOncesiFaiz-TRY")).toHaveTextContent(formatTL(31));
    expect(screen.getByTestId("motor-takipSonrasiFaiz-TRY")).toHaveTextContent(formatTL(58));
    expect(screen.getByTestId("motor-toplamBorc-TRY")).toHaveTextContent(formatTL(1289));
    expect(screen.getByTestId("motor-kalanBorc-TRY")).toHaveTextContent(formatTL(1189));
    expect(screen.queryByTestId("hesap-deger-toplamBorc")).toBeNull();
    expect(screen.queryByText(formatTL(1781))).toBeNull();
  });

  it("dönem dökümü gün, oran, matrah, tutar ve kaynağı gösterir", async () => {
    await ac(hesaplandi);
    const once = within(screen.getByRole("list", { name: "Takip öncesi faiz dönemleri" }));
    expect(once.getByText("01.01.2026 - 01.02.2026")).toBeInTheDocument();
    expect(once.getByText(`31 gün, yıllık %36,50, matrah ${formatTL(1000)}`, { normalizer: (t) => t })).toBeInTheDocument();
    expect(once.getByText(formatTL(31), { normalizer: (t) => t })).toBeInTheDocument();
    expect(once.getByText("Oranın kaynağı: Sentetik karar 1")).toBeInTheDocument();
    expect(screen.getByText("Oranın kaynağı: kayıtlı değil")).toBeInTheDocument();
  });

  it("oranın niteliği, birleşen satırların kaynağı, doğrulama günü, dönem uyarısı ve kayıtlı faiz görünür", async () => {
    const [ilk, ikinci] = hesaplandi.paraBirimleri[0].donemler;
    const satir = (id: string, baglanti: string | null) => ({
      id, kaynak: `Sentetik karar ${id}`, baglanti, resmiGazeteGunu: "2026-01-02", resmiGazeteSayisi: "1", dogrulamaGunu: "2026-01-05",
    });
    await ac({
      ...hesaplandi,
      paraBirimleri: [{
        ...hesaplandi.paraBirimleri[0],
        donemler: [
          { ...ilk, bolum: "KAYITLI_FAIZ", gun: 0, oranYuzde: 0, matrah: 0, tutar: 250, kaynak: "Kayıtlı takip öncesi işlemiş faiz" },
          { ...ikinci, bolum: "ASIL_ALACAK", oranNiteligi: "TEMERRUT", oranSatirlari: [satir("A", "https://example.test/a"), satir("B", "javascript:alert(1)")], uyarilar: ["Sentetik dönem uyarısı."] },
        ],
        cevrilenOdemeler: [{ odemeId: "o", gun: "2026-02-11", tutar: 10, paraBirimi: "USD", kur: 40, kurGunu: "2026-02-11", kaynak: "Sentetik kur", karsilik: 400 }],
      }],
    });
    const once = screen.getByRole("list", { name: "Takip öncesi faiz dönemleri" });
    expect(once).toHaveTextContent("Kayıtlı takip öncesi faiz");
    expect(once).not.toHaveTextContent(/0 gün|%0,00/);
    const sonra = screen.getByRole("list", { name: "Takip sonrası faiz dönemleri" });
    expect(sonra).toHaveTextContent("%73,00 (temerrüt faizi)");
    expect(sonra).toHaveTextContent("Sentetik karar A, Resmî Gazete 02.01.2026 sayı 1, doğrulandığı gün 05.01.2026");
    expect(sonra).toHaveTextContent("Sentetik karar B");
    expect(sonra).toHaveTextContent("Sentetik dönem uyarısı.");
    expect(within(sonra).getAllByRole("link").map((a) => a.getAttribute("href"))).toEqual(["https://example.test/a"]);
    expect(screen.getByTestId("motor-hesabi")).toHaveTextContent(/günlü 10,00 USD ödeme .*400,00.* sayıldı\. Kur 40 .*Sentetik kur/);
  });

  it("oran uyarısı yalnız bütün dönemler doğrulanmışsa kalkar; yazdırma kapısı (soru 56-A) kapalı kalır", async () => {
    for (const [dogrulandi, sayi] of [[true, 0], [false, 1], [undefined, 1]] as const) {
      await ac(hesaplandi, { faizOranlariDogrulandi: dogrulandi });
      expect(screen.queryAllByTestId("unverified-interest")).toHaveLength(sayi);
      expect(screen.getByTestId("hesap-ozeti")).toHaveClass("print:hidden");
      cleanup();
    }
  });

  it("motor durursa sıfır yerine hesaplanamadı ve gerekçe yazar", async () => {
    const panel = await ac(durdu);
    for (const ad of ["takipOncesiFaiz", "takipSonrasiFaiz", "toplamBorc", "kalanBorc"]) {
      expect(screen.getByTestId(`motor-${ad}-TRY`)).toHaveTextContent("hesaplanamadı");
    }
    expect(within(panel).getByText("Asıl Alacak: faiz türü seçilmemiş.")).toBeInTheDocument();
    expect(panel).not.toHaveTextContent(/(^|[^0-9.,])0,00/);
  });

  it("duran dosyada tahsilat yoksa 'hesaplanamadı' değil 'tahsilat yok' yazar; tahsilat varsa ya da bekliyorsa hesaplanamadı kalır", async () => {
    for (const [ek, metin] of [
      [{ toplamTahsilat: 0 }, "tahsilat yok"],
      [{ toplamTahsilat: 50 }, "hesaplanamadı"],
      [{ toplamTahsilat: 0, mahsubuBekleyenTahsilat: 50 }, "hesaplanamadı"],
      [{ toplamTahsilat: undefined }, "hesaplanamadı"],
    ] as const) {
      await ac(durdu, ek as Partial<CaseCalculationResult>);
      expect(screen.getByTestId("motor-borcaSayilanTahsilat-TRY")).toHaveTextContent(metin);
      cleanup();
    }
  });

  const talepEdilenIslemisFaiz = {
    hesabaDahil: false as const, gerekce: "TALEP_EDILEN_ISLEMIS_FAIZ_HESAPLAMAYA_DAHIL_DEGIL" as const, toplamParaBirimiBazinda: { TRY: 250 },
    kalemler: [{ claimItemId: "i1", kalemTuru: "PRE_INTEREST", paraBirimi: "TRY", tutar: 250 }],
  };
  const satirIle = (ek: Partial<MotorHesabi["paraBirimleri"][number]>): MotorHesabi => ({ ...hesaplandi, paraBirimleri: [{ ...hesaplandi.paraBirimleri[0], ...ek }] });

  it("E-4: motorun hesaba kattığı kayıtlı faiz için 'eklenmedi' yazılmaz, dahil olduğu yazılır", async () => {
    const panel = await ac(satirIle({ kayitliFaizDahil: 250 }), { talepEdilenIslemisFaiz });
    expect(within(panel).getByTestId("motor-kayitliFaizDahil-TRY")).toHaveTextContent(formatTL(250));
    expect(screen.queryByTestId("claimed-interest-info")).toBeNull();
    expect(screen.queryByText(/eklenmedi; toplam|toplam borca eklenmedi/)).toBeNull();
  });

  it("E-4: hesaba girmeyen kayıtlı faiz bir kez, sunucunun uyarısıyla yazılır", async () => {
    const uyari = "Kayıtlı takip öncesi faiz (250,00 TL) bu hesaba girmedi; toplam borca eklenmedi.";
    const panel = await ac(satirIle({ kayitliFaizHaric: 250, uyarilar: [uyari] }), { talepEdilenIslemisFaiz });
    expect(within(panel).getByText(uyari)).toBeInTheDocument();
    expect(screen.queryByTestId("claimed-interest-info")).toBeNull();
    expect(screen.queryByTestId("motor-kayitliFaizDahil-TRY")).toBeNull();
  });

  it("E-4: hesap durduysa kayıtlı faiz kutusu kalır", async () => {
    await ac(durdu, { talepEdilenIslemisFaiz });
    expect(screen.getByTestId("claimed-interest-amount")).toHaveTextContent(formatTL(250));
  });

  it("E-5: borcu aşan ve sonraki tahsilat yalnız varsa yazılır", async () => {
    const panel = await ac(satirIle({ borcuAsanTahsilat: 3973.7, sonrakiTahsilat: 500 }));
    expect(within(panel).getByTestId("motor-borcuAsanTahsilat-TRY")).toHaveTextContent(formatTL(3973.7));
    expect(within(panel).getByTestId("motor-sonrakiTahsilat-TRY")).toHaveTextContent(formatTL(500));
  });

  it("E-5: aşan ve sonraki tahsilat yoksa satır da yoktur", async () => {
    await ac(hesaplandi);
    expect(screen.queryByTestId("motor-borcuAsanTahsilat-TRY")).toBeNull();
    expect(screen.queryByTestId("motor-sonrakiTahsilat-TRY")).toBeNull();
  });

  it("tarife tahmini ayrı durur ve borca eklenmediğini söyler", async () => {
    await ac(hesaplandi);
    const tahmin = screen.getByTestId("hesap-masraf-tahmini");
    expect(tahmin).toHaveTextContent("borca eklenmedi");
    expect(tahmin).toHaveTextContent(formatTL(81));
  });

  it("gün seçilince o günle yeniden hesaplar; hesaplanırken gün kutusu ekranda kalır", async () => {
    await ac(hesaplandi);
    let bitir: (v: unknown) => void = () => undefined;
    apiGet.mockImplementation((url: string) => (String(url).includes("calculation-summary") ? new Promise((r) => { bitir = r; }) : Promise.resolve({ data: null })));
    fireEvent.change(screen.getByLabelText("Hesap günü"), { target: { value: "2026-04-15" } });
    await waitFor(() => expect(apiGet).toHaveBeenLastCalledWith("/cases/case-mh/calculation-summary?date=2026-04-15"));
    expect(screen.getByLabelText("Hesap günü")).toHaveValue("2026-04-15");
    bitir({ data: { ...eskiOzet, motorHesabi: { ...hesaplandi, hesapGunu: "2026-04-15" } } });
    expect(await screen.findByText(/Hesap günü 15\.04\.2026/)).toBeInTheDocument();
  });
});
