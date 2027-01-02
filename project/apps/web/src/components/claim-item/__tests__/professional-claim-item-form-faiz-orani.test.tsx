/**
 * Owner kararı 25.12.2026 — ekranda sabit faiz oranı yok. Taslak belgeler (Word, PDF, XML) kalemin faiz türünü gönderir, değişen
 * oranı sunucu yazar; kullanıcının yazdığı sözleşme oranı aynen gider. Faiz hesaplanamazsa eksik faiz 0 sayılıp toplam ya da
 * belge üretilmez. Form gerçektir; yalnız ağ katmanı taklittir. Veri sentetiktir.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ProfessionalClaimItemForm } from "../ProfessionalClaimItemForm";
import { apiClient } from "@/lib/api/client";
import { api } from "@/lib/api";
import { faizTuruKatalogu } from "@/test-utils/faiz-turu-katalogu";

vi.mock("@/lib/api/client", () => ({ apiClient: { get: vi.fn(), post: vi.fn() } }));
vi.mock("@/lib/api", () => ({
  api: {
    post: vi.fn(),
    previewCekFormation: vi.fn(),
    getToken: vi.fn(() => "jeton"),
    downloadTakipTalebiWord: vi.fn(),
    downloadTakipTalebiPdf: vi.fn(),
    downloadTakipTalebiXml: vi.fn(),
  },
}));

const BOS: never[] = [];
const ORAN_YOK = "Takip tarihi için faiz oranı kayıtlı değil.";
let faizYaniti: (body: any) => unknown;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.getToken).mockReturnValue("jeton");
  vi.mocked(apiClient.get).mockResolvedValue({ data: faizTuruKatalogu } as any);
  faizYaniti = (body) => ({ success: true, cached: false, data: { estimatedInterest: 500, currentRate: 31, days: 61, interestType: body.interestType } });
  vi.mocked(apiClient.post).mockImplementation((async (url: string, body: any) => url === "/fee-engine/preview"
    ? { data: { success: true, cached: false, data: { estimatedFees: 1431.1, estimatedAttorneyFee: 11000, tariffYear: 2026, breakdown: { basvurmaHarci: 738.5, vekaletHarci: 105, pesinHarc: 120, dosyaGideri: 50, tebligatGideri: 252, vekaletPulu: 165.6 } } } }
    // Sunucu sözleşmesi: başlangıç bitişten önce değilse INVALID_DATE_RANGE (interest-engine.service previewCalculation)
    : { data: body.startDate < body.endDate ? faizYaniti(body) : { success: false, cached: false, error: { code: "INVALID_DATE_RANGE", message: "Başlangıç tarihi bitiş tarihinden önce olmalıdır" } } }) as any);
  for (const fn of [api.downloadTakipTalebiWord, api.downloadTakipTalebiPdf, api.downloadTakipTalebiXml]) vi.mocked(fn).mockResolvedValue(new Blob(["x"]));
  globalThis.URL.createObjectURL = vi.fn(() => "blob:x");
  globalThis.URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function goster(kalem: Record<string, unknown>, hesapTarihi = "2026-10-31") {
  const kalemler = [{
    id: "kalem-1", kalemTuru: "ILAM", toplamTutar: 10000, bakiyeTutar: 10000, currency: "TRY", vadeTarihi: "2026-08-01",
    faizOrani: null, faizsizGerekce: "", hesaplanmisFaiz: false, aciklama: "", ...kalem,
  }];
  const view = render(
    <ProfessionalClaimItemForm caseType="GENEL_ICRA" currency="TRY" takipTuruCode="ILAMLI" documentSource="ILAM" takipTarihi="2026-10-01"
      hesapTarihi={hesapTarihi} borcluSayisi={1} caseDebtors={BOS} initialItems={kalemler} creditors={BOS} debtors={BOS} />,
  );
  await screen.findByText("SON BORÇ", {}, { timeout: 4000 });
  return view;
}

const satir = (container: HTMLElement, basi: string) =>
  Array.from(container.querySelectorAll("div.flex.justify-between"))
    .map((row) => Array.from(row.children).map((c) => (c.textContent ?? "").trim()))
    .find(([etiket]) => etiket?.startsWith(basi))?.[1];

const faizIstekleri = () => vi.mocked(apiClient.post).mock.calls.filter(([url]) => url === "/interest-engine/preview").map(([, body]) => body as any);

describe("çek / senet: avans yalnız öneridir (H-10)", () => {
  it.each(["CEK", "SENET"])("%s kaleminde yasal faiz seçilir ve seçim kalır", async (kalemTuru) => {
    // S41: çekte faiz yalnız dayanaklı ibraz gününden istenir
    const cek = kalemTuru === "CEK" ? { cekBilgileri: { ibrazTarihi: "2026-08-05", ibrazDayanagi: "Sentetik banka şerhi", cekSeriNo: "CK-1" } } : {};
    await goster({ kalemTuru, takipOncesiFaiz: "TICARI_DEGISEN", takipSonrasiFaiz: "TICARI_DEGISEN", ...cek });
    const secim = () => (screen.getAllByRole("combobox") as HTMLSelectElement[]).find((s) => Array.from(s.options).some((o) => o.value === "AKDI"))!;
    await waitFor(() => expect(Array.from(secim().options).find((o) => o.value === "YASAL")?.disabled).toBe(false));
    expect(secim().value).toBe("TICARI_DEGISEN");
    fireEvent.change(secim(), { target: { value: "YASAL" } });
    await waitFor(() => expect(faizIstekleri().some((body) => body.interestType === "LEGAL_3095")).toBe(true));
    expect(secim().value).toBe("YASAL");
  });
});

describe("faiz türü seçenekleri ve dönem dökümü", () => {
  const secenekler = () => Array.from((screen.getAllByRole("combobox") as HTMLSelectElement[]).find((s) => Array.from(s.options).some((o) => o.value === "AKDI"))!.options);

  it("K-27: seçenekler sunucudaki listeden gelir; TTK 1530 seçilebilir, TL mevduat seçilemez ve nedeni yazılıdır", async () => {
    await goster({ takipOncesiFaiz: "YASAL", takipSonrasiFaiz: "YASAL" });
    await waitFor(() => expect(secenekler().map((o) => o.value)).toEqual(["YOK", "YASAL", "TICARI_DEGISEN", "TICARI_SABIT", "TTK_1530", "AKDI"]));
    expect(screen.getByText(/Aidatta aylık %5 gecikme tazminatı/)).toBeTruthy();
    expect(screen.getAllByText(/fesih gününde sabitlenir/).length).toBeGreaterThan(0);
  });

  it("dövizli kalemde TL oranlı türler sunulmaz; duran seçim başka türe dönmez ve uyarı yazılır", async () => {
    await goster({ takipOncesiFaiz: "YASAL", takipSonrasiFaiz: "YASAL", currency: "USD" });
    await waitFor(() => expect(secenekler().filter((o) => !o.disabled).map((o) => o.value)).toEqual(["YOK", "TICARI_SABIT", "AKDI"]));
    expect(secenekler().find((o) => o.value === "YASAL")?.disabled).toBe(true);
    expect(screen.getByTestId("faiz-turu-uyarisi").textContent).toContain("USD alacağına uygulanmaz");
  });

  it("K-19: TTK 1530 seçilince kapsam uyarısı görünür", async () => {
    await goster({ takipOncesiFaiz: "TTK_1530", takipSonrasiFaiz: "TTK_1530" });
    expect((await screen.findByTestId("faiz-turu-uyarisi")).textContent).toContain("yalnız mal tedarikine");
    expect(faizIstekleri()[0].interestType).toBe("TTK_1530");
  });

  it("liste alınamazsa boş liste gibi davranmaz: neden ve yeniden deneme görünür", async () => {
    vi.mocked(apiClient.get).mockRejectedValueOnce(new Error("ağ"));
    await goster({ takipOncesiFaiz: "YASAL", takipSonrasiFaiz: "YASAL" });
    fireEvent.click(await screen.findByRole("button", { name: "Yeniden dene" }));
    await waitFor(() => expect(secenekler().length).toBe(6));
  });

  it("K-44: dönemler gün, oran, matrah, tutar ve kaynakla listelenir", async () => {
    faizYaniti = (body) => ({ success: true, cached: false, data: { estimatedInterest: 500, currentRate: 31, days: 61, interestType: body.interestType,
      segments: [{ startDate: body.startDate, endDate: body.endDate, days: 61, annualRatePct: 31, principal: 10000, interest: 500, rateId: "r1", rateSource: "RG 33326" }] } });
    await goster({ takipOncesiFaiz: "YASAL", takipSonrasiFaiz: "YASAL" });
    fireEvent.click(await screen.findByRole("button", { name: /Faiz dökümü/ }));
    const satirlar = screen.getAllByRole("row").map((r) => r.textContent);
    expect(satirlar).toContain("01.08.2026 - 01.10.202661%31,0010.000,00 ₺500,00 ₺RG 33326");
  });
});

describe("oran dönemden döneme değişiyor (T-12)", () => {
  const donem = (validFrom: string, validTo: string, annualRatePercent: string) => ({ kind: "AKDI", validFrom, validTo, annualRatePercent, sourceReference: "Sentetik sözleşme m.4" });
  const AKDI = { takipOncesiFaiz: "AKDI", takipSonrasiFaiz: "AKDI", faizOrani: 42.5 };

  it("her dönem kendi oranıyla hesaplatılır; tek oran kullanılmaz; taslak belge tek oranla üretilmez", async () => {
    const { container } = await goster({ ...AKDI, oranCizelgesi: [donem("2026-01-01", "2026-08-31", "40"), donem("2026-09-01", "", "50,5")] });
    expect(faizIstekleri().map((b) => [b.startDate, b.endDate, b.fixedRate])).toEqual([
      ["2026-08-01", "2026-09-01", 40], ["2026-09-01", "2026-10-01", 50.5], ["2026-10-01", "2026-10-31", 50.5],
    ]);
    expect(satir(container, "Takip Öncesi Faiz")).toContain("1.000,00");
    expect(screen.getByTestId("taslak-belge-pdf")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Word" })).toBeDisabled();
    expect(screen.getByText(/taslak belge tek oran yazar/)).toBeTruthy();
  });

  it("oranı olmayan günler yazılır; tek orana düşülmez ve sıfır basılmaz", async () => {
    await goster({ ...AKDI, oranCizelgesi: [donem("2026-01-01", "2026-08-31", "40"), donem("2026-09-11", "", "50")] });
    expect(screen.getByTestId("kalem-hesap-faiz-hesaplanamadi").textContent).toContain("01.09.2026 – 10.09.2026 için oran yazılmamış");
    expect(faizIstekleri().some((b) => b.fixedRate === 42.5)).toBe(false);
  });

  it("kaynağı yazılmamış dönemde hesap durur, neden yazılır; dönem ekrandan eklenir", async () => {
    await goster(AKDI);
    expect(faizIstekleri().every((b) => b.fixedRate === 42.5)).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Dönem ekle" }));
    await waitFor(() => expect(screen.getByTestId("kalem-hesap-faiz-hesaplanamadi").textContent).toContain("Oran dönemleri: 1. satır: oran türünü seçin."), { timeout: 4000 });
    expect(screen.getByTestId("oran-donemleri").textContent).toContain("ikinci kişinin onayına gider");
  });
});

describe("taslak belgenin faiz bilgisi", () => {
  it.each([
    ["YASAL", null, { type: "LEGAL_3095" }],
    ["TICARI_DEGISEN", null, { type: "COMMERCIAL_AVANS_3095_2_2" }],
    ["AKDI", 42.5, { type: "CONTRACTUAL", rate: 42.5 }],
    ["TICARI_SABIT", 36, { type: "COMMERCIAL_FIXED", rate: 36 }],
    ["YOK", null, { type: "NO_INTEREST" }],
  ])("%s: üç çıktıya aynı tür gider; oran yalnız kullanıcının yazdığı sabit oranda", async (tur, oran, beklenen) => {
    await goster({ takipOncesiFaiz: tur, takipSonrasiFaiz: tur, faizOrani: oran });
    fireEvent.click(screen.getByRole("button", { name: "Word" }));
    fireEvent.click(screen.getByTestId("taslak-belge-pdf"));
    fireEvent.click(screen.getByTestId("taslak-belge-xml"));
    await waitFor(() => expect(api.downloadTakipTalebiXml).toHaveBeenCalledTimes(1));
    for (const fn of [api.downloadTakipTalebiWord, api.downloadTakipTalebiPdf, api.downloadTakipTalebiXml]) {
      expect((vi.mocked(fn).mock.calls[0][0] as any).interestInfo).toEqual(beklenen);
    }
    for (const istek of faizIstekleri()) {
      expect(istek.interestType).toBe(beklenen.type);
      expect(istek.fixedRate).toBe((beklenen as any).rate);
    }
    expect(faizIstekleri().length > 0).toBe(tur !== "YOK");
  });
});

describe("takip öncesi ve sonrası faiz seçimi", () => {
  it.each([
    ["YOK", "YASAL", { type: "LEGAL_3095" }],
    ["YASAL", "TICARI_DEGISEN", { type: "COMMERCIAL_AVANS_3095_2_2" }],
    ["YASAL", "YOK", { type: "NO_INTEREST" }],
    ["YASAL", "AKDI", { type: "CONTRACTUAL", rate: 42.5 }],
  ])("Öncesi=%s, Sonrası=%s: belge, ekrandaki takip sonrası faizin türünü ister; kalemin bu hâliyle kaydedilemeyeceği yazılır", async (oncesi, sonrasi, beklenen) => {
    await goster({ takipOncesiFaiz: oncesi, takipSonrasiFaiz: sonrasi, faizOrani: (beklenen as any).rate ?? null });
    fireEvent.click(screen.getByTestId("taslak-belge-pdf"));
    await waitFor(() => expect(api.downloadTakipTalebiPdf).toHaveBeenCalledTimes(1));
    expect((vi.mocked(api.downloadTakipTalebiPdf).mock.calls[0][0] as any).interestInfo).toEqual(beklenen);
    const sonrakiIstek = faizIstekleri().find((istek) => istek.startDate === "2026-10-01");
    expect(sonrakiIstek?.interestType ?? "NO_INTEREST").toBe(beklenen.type);
    expect(screen.getByTestId("faiz-secimi-farkli").textContent).toContain("ikisini aynı seçin");
    // Sonrası sabit oranlıysa oran alanı görünür
    expect(screen.queryByLabelText("Yıllık sabit faiz oranı") !== null).toBe(sonrasi === "AKDI");
  });

  it("Öncesi değişince aynı duran Sonrası onu izler; kullanıcının ayırdığı Sonrası'na dokunulmaz", async () => {
    await goster({ takipOncesiFaiz: "YASAL", takipSonrasiFaiz: "YASAL" });
    const [oncesi, sonrasi] = (screen.getAllByRole("combobox") as HTMLSelectElement[]).filter((s) => Array.from(s.options).some((o) => o.value === "TICARI_DEGISEN"));
    fireEvent.change(oncesi, { target: { value: "AKDI" } });
    expect([oncesi.value, sonrasi.value]).toEqual(["AKDI", "AKDI"]);
    fireEvent.change(screen.getByLabelText("Yıllık sabit faiz oranı"), { target: { value: "30" } });
    fireEvent.change(sonrasi, { target: { value: "YASAL" } });
    expect(oncesi.value).toBe("AKDI");
    expect(screen.getByTestId("faiz-secimi-farkli")).toBeTruthy();
    fireEvent.change(oncesi, { target: { value: "TICARI_DEGISEN" } });
    expect(sonrasi.value).toBe("YASAL");
    fireEvent.change(oncesi, { target: { value: "YASAL" } });
    expect(screen.queryByTestId("faiz-secimi-farkli")).toBeNull();
  });
});

describe("aynı gün: faiz işleyecek gün yok", () => {
  it("hesap günü takip günüyse takip sonrası faiz 0'dır; toplamlar ve üç taslak belge açıktır", async () => {
    const { container } = await goster({ takipOncesiFaiz: "YASAL", takipSonrasiFaiz: "YASAL" }, "2026-10-01");
    expect(faizIstekleri().map((istek) => [istek.startDate, istek.endDate])).toEqual([["2026-08-01", "2026-10-01"]]);
    expect(satir(container, "TAKİP TUTARI")).toBe("10.500,00 ₺");
    for (const toplam of ["TOPLAM BORÇ", "SON BORÇ"]) expect(satir(container, toplam)).toMatch(/₺$/);
    for (const dugme of [screen.getByRole("button", { name: "Word" }), screen.getByTestId("taslak-belge-pdf"), screen.getByTestId("taslak-belge-xml")]) {
      expect((dugme as HTMLButtonElement).disabled).toBe(false);
    }
  });

  it("vade takip günüyse takip öncesi faiz 0'dır; istek yalnız takip sonrası için gider", async () => {
    const { container } = await goster({ takipOncesiFaiz: "YASAL", takipSonrasiFaiz: "YASAL", vadeTarihi: "2026-10-01" });
    expect(faizIstekleri().map((istek) => [istek.startDate, istek.endDate])).toEqual([["2026-10-01", "2026-10-31"]]);
    expect(satir(container, "TAKİP TUTARI")).toBe("10.000,00 ₺");
    expect(satir(container, "SON BORÇ")).toMatch(/₺$/);
    expect(screen.queryByTestId("kalem-hesap-faiz-hesaplanamadi")).toBeNull();
  });
});

describe("faiz oranı bulunamadı", () => {
  it("takip öncesi faiz bilinmiyorsa hiçbir toplam yazılmaz, üç taslak belge de üretilmez, neden görünür", async () => {
    faizYaniti = () => ({ success: false, cached: false, error: { code: "RATE_NOT_FOUND", message: ORAN_YOK } });
    const { container } = await goster({ takipOncesiFaiz: "YASAL", takipSonrasiFaiz: "YASAL" });

    expect(satir(container, "Takip Öncesi Faiz")).toBe("hesaplanamadı");
    expect(satir(container, "İCRA MASRAFLARI")).toBe("hesaplanamadı");
    for (const toplam of ["TAKİP TUTARI", "TOPLAM BORÇ", "SON BORÇ"]) expect(satir(container, toplam)).toBe("gösterilemez");
    expect(screen.getByTestId("kalem-hesap-faiz-hesaplanamadi").textContent).toBe(ORAN_YOK);
    expect(screen.getByTestId("taslak-belge-engel-notu").textContent).toBe("Faiz hesaplanamadığı için taslak belge (Word / PDF / XML) üretilemez.");
    const word = screen.getByRole("button", { name: "Word" });
    for (const dugme of [word, screen.getByTestId("taslak-belge-pdf"), screen.getByTestId("taslak-belge-xml")]) {
      expect((dugme as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(dugme);
    }
    expect(api.downloadTakipTalebiWord).not.toHaveBeenCalled();
    expect(api.downloadTakipTalebiPdf).not.toHaveBeenCalled();
  });

  it("yalnız takip sonrası faiz bilinmiyorsa takip tutarı kalır, SON BORÇ yazılmaz", async () => {
    faizYaniti = (body) => body.startDate === "2026-10-01"
      ? { success: false, cached: false, error: { code: "RATE_NOT_FOUND", message: ORAN_YOK } }
      : { success: true, cached: false, data: { estimatedInterest: 500, currentRate: 31, days: 61, interestType: body.interestType } };
    const { container } = await goster({ takipOncesiFaiz: "YASAL", takipSonrasiFaiz: "YASAL" });

    expect(satir(container, "TAKİP TUTARI")).toBe("10.500,00 ₺");
    expect(satir(container, "Takip Sonrası Faiz")).toBe("hesaplanamadı");
    expect(satir(container, "SON BORÇ")).toBe("gösterilemez");
    expect((screen.getByRole("button", { name: "Word" }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByTestId("taslak-belge-pdf") as HTMLButtonElement).disabled).toBe(true);
  });
});
