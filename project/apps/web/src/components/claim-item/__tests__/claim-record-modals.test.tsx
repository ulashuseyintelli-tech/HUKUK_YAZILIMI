/**
 * Oran çizelgesi, ödeme kuru ve kalemin günü girişleri; teyitsiz faizsiz vekâlet ücretinde seçim. Kaynak, tarih ve dayanak
 * zorunludur; hiçbir değişiklik doğrudan yazılmaz, onaya gider. Tutarlar SENTETİK.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ClaimItemPanel } from "../ClaimItemPanel";
import { api } from "@/lib/api";
import { apiClient } from "@/lib/api/client";
import { faizTuruKatalogu } from "@/test-utils/faiz-turu-katalogu";

vi.mock("@/lib/api", () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), getCaseCollections: vi.fn(), getCaseClaimLiability: vi.fn() },
}));

const m = api as unknown as Record<"get" | "put" | "getCaseCollections" | "getCaseClaimLiability", ReturnType<typeof vi.fn>>;

const ITEMS = [
  { id: "usd", itemType: "PRINCIPAL", amount: 1000, currency: "USD", description: "Sentetik dolar alacağı", interestAccrualStatus: "UNKNOWN" },
  { id: "tl", itemType: "PRINCIPAL", amount: 777.43, currency: "TRY", description: "Sentetik lira alacağı", interestAccrualStatus: "UNKNOWN" },
  { id: "ttk", itemType: "PRINCIPAL", amount: 777.43, currency: "TRY", description: "Sentetik tedarik alacağı", interestAccrualStatus: "ACCRUES", interestTypeCode: "TTK_1530" },
  { id: "sozlesme", itemType: "PRINCIPAL", amount: 777.43, currency: "TRY", description: "Sentetik sözleşme alacağı", interestAccrualStatus: "ACCRUES", interestTypeCode: "CONTRACTUAL", interestRate: 60 },
  { id: "mevduat", itemType: "PRINCIPAL", amount: 777.43, currency: "TRY", description: "Sentetik kıdem alacağı", interestAccrualStatus: "ACCRUES", interestTypeCode: "MEVDUAT_TL_BANKALARCA" },
  { id: "masraf", itemType: "EXPENSE", amount: 777.43, currency: "TRY", description: "Sentetik masraf", interestAccrualStatus: "NO_INTEREST", noInterestConfirmedById: null },
  { id: "vu", itemType: "ATTORNEY_FEE", amount: 777.43, currency: "TRY", description: "Sentetik vekâlet ücreti", interestAccrualStatus: "NO_INTEREST", noInterestConfirmedById: null, attorneyFeeBasis: null },
  { id: "ilam", itemType: "ATTORNEY_FEE", amount: 777.43, currency: "TRY", description: "Sentetik ilam ücreti", interestAccrualStatus: "ACCRUES", attorneyFeeBasis: "JUDGMENT_AWARDED", interestTypeCode: "COMMERCIAL_AVANS_3095_2_2" },
  { id: "teyitli", itemType: "ATTORNEY_FEE", amount: 10, currency: "TRY", description: "Sentetik teyitli ücret", interestAccrualStatus: "NO_INTEREST", noInterestConfirmedById: "u1" },
].map((i) => ({ status: "ACTIVE", isCalculated: false, ...i }));

const odeme = (id: string, currency: string, ek = {}) => ({ id, currency, amount: 40000, date: "2026-03-04T00:00:00.000Z", status: "CONFIRMED", ...ek });

async function ac(itemId: string, dugme: string, fxClaimForm?: string) {
  render(<ClaimItemPanel caseId="case-1" fxClaimForm={fxClaimForm} readOnly metadataEdit />);
  const satir = (await screen.findByText(ITEMS.find((i) => i.id === itemId)!.description)).closest("div.p-4") as HTMLElement;
  fireEvent.click(within(satir).getByRole("button", { name: dugme }));
  return screen.findByRole("dialog");
}
const yaz = (etiket: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(etiket), { target: { value } });
const gonder = () => fireEvent.click(screen.getByRole("button", { name: "Onaya gönder" }));
const hata = async (metin: string | RegExp) => {
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(metin));
  expect(m.put).not.toHaveBeenCalled();
};

beforeEach(() => {
  vi.clearAllMocks();
  m.put.mockResolvedValue({ data: { data: { applied: false, approvalRequired: true } } });
  m.getCaseClaimLiability.mockRejectedValue(new Error("yok"));
  m.get.mockImplementation((url: string) => Promise.resolve({ data: { data: url.endsWith("/summary") ? null : ITEMS } }));
  vi.spyOn(apiClient, "get").mockResolvedValue({ data: faizTuruKatalogu } as never);
  vi.spyOn(window, "alert").mockImplementation(() => undefined);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("oran çizelgesi", () => {
  it("dövizli alacakta banka yazısı oranı: dönem, oran ve kaynak zorunlu; onaya gider", async () => {
    await ac("usd", "Oran çizelgesi");
    gonder();
    await hata("En az bir dönem ekleyin.");
    fireEvent.click(screen.getByRole("button", { name: "Dönem ekle" }));
    gonder();
    await hata("1. satır: oran türünü seçin.");
    yaz("Oran türü", "DOVIZ_BANKA");
    yaz("Başlangıç günü", "2026-01-01");
    gonder();
    await hata("bitiş gününü yazın");
    yaz("Bitiş günü (dahil)", "2026-06-30");
    yaz("Yıllık oran (%)", "3,65");
    gonder();
    await hata("kaynağı yazın");
    yaz(/^Kaynak/, "  Sentetik banka yazısı 1 ");
    gonder();
    await waitFor(() => expect(m.put).toHaveBeenCalledWith("/claim-items/usd", {
      interestRateSchedule: [{ kind: "DOVIZ_BANKA", validFrom: "2026-01-01", validTo: "2026-06-30", annualRatePercent: 3.65, sourceReference: "Sentetik banka yazısı 1" }],
    }));
    expect(await screen.findByTestId("approval-notice")).toHaveTextContent("İkinci kişi onaylayana kadar hesap değişmez");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("TL alacakta banka yazısı sunulmaz; sunucunun ret nedeni yazılır ve girilenler durur", async () => {
    m.put.mockRejectedValue({ response: { status: 400, data: { message: "Sentetik ret nedeni" } } });
    await ac("tl", "Oran çizelgesi");
    fireEvent.click(screen.getByRole("button", { name: "Dönem ekle" }));
    expect([...(screen.getByLabelText("Oran türü") as HTMLSelectElement).options].map((o) => o.value)).toEqual(["", "AKDI", "TEMERRUT"]);
    yaz("Oran türü", "AKDI");
    yaz("Başlangıç günü", "2026-01-01");
    yaz("Yıllık oran (%)", "40");
    yaz(/^Kaynak/, "Sentetik sözleşme m.4");
    gonder();
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    expect(screen.getByLabelText("Yıllık oran (%)")).toHaveValue("40");
    expect(screen.getByRole("button", { name: "Onaya gönder" })).toBeEnabled();
  });
});

describe("TTK 1530 koşulları", () => {
  it("düğme yalnız bu faiz türünde; her koşul zorunlu, en erken gün yazılır, kayıt onaya gider", async () => {
    await ac("ttk", "TTK 1530 koşulları");
    expect(screen.getAllByRole("button", { name: "TTK 1530 koşulları" })).toHaveLength(1);
    gonder();
    await hata("ticari işletme olduğunu onaylayın");
    fireEvent.click(screen.getByLabelText(/Alacaklı ve borçlu ticari işletme/));
    gonder();
    await hata("kendi borcunu yerine getirdiğini onaylayın");
    fireEvent.click(screen.getByLabelText("Alacaklı kendi borcunu yerine getirdi"));
    yaz("Tedarikin konusu", "HIZMET");
    expect(screen.getByText(/tartışmalıdır/)).toBeInTheDocument();
    gonder();
    await hata("dayandığı günü seçin");
    yaz("Faiz başlangıcının dayandığı gün", "FATURA");
    yaz("Dayanak gün", "2025-01-05");
    expect(screen.getByText("Faiz en erken 05.02.2025 gününden işler.")).toBeInTheDocument();
    gonder();
    await hata("Kaynağı yazın");
    yaz(/^Kaynak/, " Sentetik fatura 7 ");
    gonder();
    await waitFor(() => expect(m.put).toHaveBeenCalledWith("/claim-items/ttk", {
      ttk1530Terms: { commercialEnterprises: true, creditorPerformed: true, subject: "HIZMET", basis: "FATURA", basisDate: "2025-01-05", sourceReference: "Sentetik fatura 7" },
    }));
  });

  it("altmış günü aşan ödeme süresi onaylanmadan gönderilmez (m.1530/5)", async () => {
    await ac("ttk", "TTK 1530 koşulları");
    fireEvent.click(screen.getByLabelText(/Alacaklı ve borçlu ticari işletme/));
    fireEvent.click(screen.getByLabelText("Alacaklı kendi borcunu yerine getirdi"));
    yaz("Tedarikin konusu", "MAL");
    yaz("Faiz başlangıcının dayandığı gün", "ODEME_SURESI");
    yaz("Dayanak gün", "2025-03-01");
    yaz(/^Kaynak/, "Sentetik sözleşme m.4");
    gonder();
    await hata("Ödeme süresinin sayıldığı");
    yaz(/^Sürenin sayıldığı gün/, "2024-12-30");
    gonder();
    await hata("Ödeme süresi 61 gün");
    fireEvent.click(screen.getByLabelText(/^Süre 61 gün/));
    gonder();
    await waitFor(() => expect(m.put).toHaveBeenCalledWith("/claim-items/ttk", {
      ttk1530Terms: {
        commercialEnterprises: true, creditorPerformed: true, subject: "MAL", basis: "ODEME_SURESI", basisDate: "2025-03-01", sourceReference: "Sentetik sözleşme m.4",
        termCountedFrom: "2024-12-30", longerTermConfirmed: true,
      },
    }));
  });
});

describe("faiz karşılaştırması (S23)", () => {
  const cevap = (data: Record<string, unknown>) =>
    m.get.mockImplementation((url: string) => Promise.resolve({ data: { data: url.includes("/interest-alternatives") ? data : url.endsWith("/summary") ? null : ITEMS } }));
  const hesap = (code: string, interest: number | null, rateKind: string | null = null, ratePercent: number | null = null) => ({ code, interest, rateKind, ratePercent });
  const TTK = { kind: "TTK1530_AVANS", asOfDate: "2025-01-01", reason: null, rateKindRequired: false, alternatives: [hesap("TTK_1530", 24197.26), hesap("AVANS", 26087.67)], difference: 1890.41 };
  const SINIR = {
    kind: "TBK_SINIR", asOfDate: "2025-07-01", reason: null, rateKindRequired: true, difference: 24000,
    alternatives: [hesap("YAZILI_ORAN", 60000, null, 60), hesap("SINIR_ORANI", 36000, "AKDI", 36), hesap("SINIR_ORANI", 48000, "TEMERRUT", 48)],
  };

  it("iki tutarı ve farkı gösterir; hesap, gerekçe ve dayanak olmadan göndermez", async () => {
    cevap(TTK);
    await ac("ttk", "Faiz karşılaştırması");
    expect(await screen.findByText("24.197,26 TL")).toBeInTheDocument();
    expect(screen.getByText("26.087,67 TL")).toBeInTheDocument();
    expect(screen.getByText("1.890,41 TL")).toBeInTheDocument();
    gonder();
    await hata("Uygulanacak hesabı seçin.");
    fireEvent.click(screen.getByLabelText(/^Avans faizi/));
    gonder();
    await hata("gerekçesini yazın");
    yaz("Gerekçe", "Avans faizi alacaklı lehine");
    gonder();
    await hata("Dayanağı yazın");
    yaz(/^Dayanak/, "Sözleşme m.4");
    gonder();
    await waitFor(() => expect(m.put).toHaveBeenCalledWith("/claim-items/ttk", {
      interestChoice: { chosen: "AVANS", reason: "Avans faizi alacaklı lehine", sourceReference: "Sözleşme m.4" },
    }));
  });

  it("sınırı aşan oranda ticari iş sorulur; sunucunun emredici sınır reddi pencerede yazılır", async () => {
    cevap(SINIR);
    await ac("sozlesme", "Faiz karşılaştırması");
    fireEvent.click(await screen.findByLabelText(/^Sözleşmedeki yazılı oran/));
    gonder();
    await hata("ticari işletmesiyle ilgili olup olmadığını");
    yaz(/ticari işletmesiyle ilgili mi/, "EVET");
    expect(screen.getByRole("status")).toHaveTextContent(/Hukuk Genel Kurulu.*uygulamıyor.*E\. 2017\/1650, K\. 2019\/507.*Kira alacağında daire kararları ayrılıyor/);
    yaz(/ticari işletmesiyle ilgili mi/, "HAYIR");
    expect(screen.getByText(/sınırı aşan yazılı oran seçilemez/)).toBeInTheDocument();
    yaz("Yazılı oranın türü", "TEMERRUT");
    yaz("Gerekçe", "Sentetik uzun gerekçe");
    yaz(/^Dayanak/, "Sözleşme m.7");
    m.put.mockRejectedValueOnce({ response: { status: 400, data: { message: "Yazılı temerrüt faiz oranı sınırı aşıyor." } } });
    gonder();
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("sınırı aşıyor"));
    fireEvent.click(screen.getByLabelText(/temerrüt faizi, TBK m\.120/));
    gonder();
    await waitFor(() => expect(m.put).toHaveBeenLastCalledWith("/claim-items/sozlesme", {
      interestChoice: { chosen: "SINIR_ORANI", reason: "Sentetik uzun gerekçe", sourceReference: "Sözleşme m.7", bothMerchants: false, rateKind: "TEMERRUT" },
    }));
  });

  it("yeniden seçimde sözleşmenin asıl oranı ile kayıtlı oran ayrı adla ve farkıyla görünür", async () => {
    cevap({ ...SINIR, contractRateUnknown: false, difference: 18330.56, alternatives: [hesap("YAZILI_ORAN", 56401.72, null, 20), hesap("KAYITLI_ORAN", 38071.16, null, 13.5)] });
    await ac("sozlesme", "Faiz karşılaştırması");
    expect(await screen.findByLabelText(/^Sözleşmedeki yazılı oran, %20/)).toBeInTheDocument();
    expect(screen.getByLabelText(/^Kayıtlı oran \(önceki seçim\), %13,5/)).toBeInTheDocument();
    expect(screen.getByText("18.330,56 TL")).toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: /Sözleşmedeki oranı denetledim/ })).toBeNull();
  });

  it("asıl oranı yazılmamış eski kayıtta oran sözleşme oranı diye gösterilmez; sözleşme denetlenmeden gönderilmez", async () => {
    cevap({ ...SINIR, contractRateUnknown: true, difference: 0, alternatives: [hesap("KAYITLI_ORAN", 38071.16, null, 13.5)] });
    await ac("sozlesme", "Faiz karşılaştırması");
    fireEvent.click(await screen.findByLabelText(/^Kayıtlı oran \(önceki seçim\), %13,5/));
    expect(screen.queryByText(/Sözleşmedeki yazılı oran/)).toBeNull();
    expect(screen.getByText(/sözleşmedeki asıl oran yazılı değil/)).toBeInTheDocument();
    yaz(/ticari işletmesiyle ilgili mi/, "HAYIR");
    yaz("Yazılı oranın türü", "AKDI");
    yaz("Gerekçe", "Sentetik uzun gerekçe");
    yaz(/^Dayanak/, "Sözleşme m.7");
    gonder();
    await hata("Sözleşmedeki oranı denetleyin");
    expect(m.put).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("checkbox", { name: /Sözleşmedeki oranı denetledim/ }));
    gonder();
    await waitFor(() => expect(m.put).toHaveBeenCalledWith("/claim-items/sozlesme", {
      interestChoice: { chosen: "KAYITLI_ORAN", reason: "Sentetik uzun gerekçe", sourceReference: "Sözleşme m.7", bothMerchants: false, rateKind: "AKDI" },
    }));
  });

  it("avukat sözleşmedeki oranı bildirir: karşılaştırma o oranla yenilenir, oran taleple gider", async () => {
    const bilinmiyor = { ...SINIR, contractRateUnknown: true, contractRateInput: "ORAN", earlierRatePercents: [20], difference: 0, alternatives: [hesap("KALEMDEKI_ORAN", 10861.47, null, 10)] };
    cevap(bilinmiyor);
    await ac("sozlesme", "Faiz karşılaştırması");
    expect(await screen.findByLabelText(/^Kalemdeki oran \(seçimden sonra değiştirilmiş\), %10/)).toBeInTheDocument();
    expect(screen.getByText("Önceden yazılı oranlar: %20")).toBeInTheDocument();
    expect(screen.getByText(/yeni sınırı aşan sözleşme oranı kaleme yazılamaz/)).toBeInTheDocument();
    yaz("Sözleşmede yazılı oran (%)", "on");
    fireEvent.click(screen.getByRole("button", { name: "Bu oranla karşılaştır" }));
    expect(await screen.findByText(/sayı olarak yazın/)).toBeInTheDocument();
    yaz("Sözleşmede yazılı oran (%)", "12,5");
    gonder();
    await hata("yeniden karşılaştırın");
    cevap({ ...bilinmiyor, contractRateUnknown: false, difference: 2715.37, alternatives: [hesap("YAZILI_ORAN", 13576.84, null, 12.5), hesap("KALEMDEKI_ORAN", 10861.47, null, 10)] });
    fireEvent.click(screen.getByRole("button", { name: "Bu oranla karşılaştır" }));
    fireEvent.click(await screen.findByLabelText(/^Sözleşmedeki yazılı oran, %12,5/));
    expect(m.get).toHaveBeenLastCalledWith("/claim-items/sozlesme/interest-alternatives?contractRatePercent=12.5");
    yaz(/ticari işletmesiyle ilgili mi/, "HAYIR");
    yaz("Yazılı oranın türü", "AKDI");
    yaz("Gerekçe", "Sentetik uzun gerekçe");
    yaz(/^Dayanak/, "Sözleşme m.7");
    gonder();
    await waitFor(() => expect(m.put).toHaveBeenCalledWith("/claim-items/sozlesme", {
      interestChoice: { chosen: "YAZILI_ORAN", reason: "Sentetik uzun gerekçe", sourceReference: "Sözleşme m.7", bothMerchants: false, rateKind: "AKDI", contractRatePercent: 12.5 },
    }));
  });

  it("karşılaştırma kapalıyken de asıl oran bildirilebilir; çizelgede önceki kayıt listeden seçilir", async () => {
    const satir = (annualRatePercent: number) => [{ kind: "AKDI", validFrom: "2024-03-17", validTo: null, annualRatePercent, sourceReference: "Sentetik m.7" }];
    cevap({ kind: null, asOfDate: "2025-01-01", reason: "Kalemdeki oran sınırı aşmıyor.", rateKindRequired: false, contractRateUnknown: true, contractRateInput: "CIZELGE", earlierRatePercents: [], rateSchedules: [satir(10), satir(20)], alternatives: [], difference: null });
    await ac("sozlesme", "Faiz karşılaştırması");
    expect(await screen.findByText("Kalemdeki oran sınırı aşmıyor.")).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /^Önceki kayıt: .*17\.03\.2024 – bitiş yok: %20/ })).toBeInTheDocument();
    yaz("Sözleşmedeki oranlar", "1");
    fireEvent.click(screen.getByRole("button", { name: "Bu oranla karşılaştır" }));
    await waitFor(() => expect(m.get).toHaveBeenLastCalledWith("/claim-items/sozlesme/interest-alternatives?contractRateScheduleIndex=1"));
  });

  it("karşılaştırma yokken de asıl sözleşme oranının bilinmediği ve sözleşmenin denetlenmesi gerektiği yazılır", async () => {
    const yok = { kind: null, asOfDate: "2025-01-01", reason: "Kalemdeki oran sınırı aşmıyor.", rateKindRequired: false, contractRateUnknown: true, contractRateInput: "ORAN", earlierRatePercents: [20], alternatives: [], difference: null };
    cevap(yok);
    await ac("sozlesme", "Faiz karşılaştırması");
    expect(await screen.findByText(/asıl oranı bilinmiyor.*Sözleşmeyi denetleyin/)).toBeInTheDocument();
    // Seçim yapılamayan pencerede denetim işareti istenmez
    expect(screen.queryByRole("checkbox", { name: /denetledim/ })).toBeNull();
    cleanup();
    cevap({ ...yok, contractRateUnknown: false });
    await ac("sozlesme", "Faiz karşılaştırması");
    expect(await screen.findByText("Kalemdeki oran sınırı aşmıyor.")).toBeInTheDocument();
    expect(screen.queryByText(/asıl oranı bilinmiyor/)).toBeNull();
  });

  it("seçenek yokken 'Onaya gönder' kapalıdır; seçenek gelince açılır", async () => {
    const dugme = () => screen.getByRole("button", { name: "Onaya gönder" });
    m.get.mockImplementation((url: string) => (url.includes("interest-alternatives") ? new Promise(() => undefined) : Promise.resolve({ data: { data: url.endsWith("/summary") ? null : ITEMS } })));
    await ac("sozlesme", "Faiz karşılaştırması");
    expect(dugme()).toBeDisabled();
    cleanup();
    cevap({ kind: null, asOfDate: "2025-01-01", reason: "Kalemdeki oran sınırı aşmıyor.", rateKindRequired: false, alternatives: [], difference: null });
    await ac("sozlesme", "Faiz karşılaştırması");
    await screen.findByText("Kalemdeki oran sınırı aşmıyor.");
    expect(dugme()).toBeDisabled();
    cleanup();
    cevap(SINIR);
    await ac("sozlesme", "Faiz karşılaştırması");
    await screen.findAllByRole("radio");
    expect(dugme()).toBeEnabled();
  });

  it("asıl oranın bildirilemediği hâlde uyarı, olmayan giriş kutusuna yönlendirmez", async () => {
    cevap({ kind: null, asOfDate: "2025-01-01", reason: "Sınır ölçülemedi.", rateKindRequired: false, contractRateUnknown: true, contractRateInput: null, earlierRatePercents: [20], alternatives: [], difference: null });
    await ac("sozlesme", "Faiz karşılaştırması");
    const uyari = await screen.findByText(/asıl oranı bilinmiyor.*Sözleşmeyi denetleyin/);
    expect(uyari).toHaveTextContent("Sınır yeniden ölçülene kadar faiz seçimi yenilenemez");
    expect(uyari).not.toHaveTextContent("aşağıda");
    expect(screen.queryByRole("button", { name: "Bu oranla karşılaştır" })).toBeNull();
  });

  it('"en çok" tek oranlı kalemde yalnız kanuni sınırda, çizelgede yalnız dönem oranları farklıysa yazılır', async () => {
    const satir = (kind: string, annualRatePercent: number, validFrom = "2024-03-17") => ({ kind, validFrom, validTo: null, annualRatePercent, sourceReference: "Sentetik m.7" });
    const iki = [hesap("YAZILI_ORAN", 56401.72, null, 20), hesap("SINIR_ORANI", 38071.16, null, 13.5)];
    const adlar = async (ek: Record<string, unknown>, alternatives = iki) => {
      cleanup();
      cevap({ ...SINIR, ...ek, alternatives });
      await ac("sozlesme", "Faiz karşılaştırması");
      return (await screen.findAllByRole("radio")).map((r) => r.closest("label")?.querySelector("span")?.textContent?.trim());
    };
    expect(await adlar({ contractRateInput: null, rateSchedules: [] }, [iki[0], hesap("SINIR_ORANI", 38071.16, "AKDI", 13.5)]))
      .toEqual(["Sözleşmedeki yazılı oran, %20", "Kanuni sınırdaki oran (akdi faiz, TBK m.88), en çok %13,5"]);
    // Tek oranlı kalemin önceki kaydında çizelge bulunabilir; kalemin oranı yine tektir
    expect(await adlar({ contractRateInput: "ORAN", rateSchedules: [[satir("AKDI", 10), satir("AKDI", 20, "2025-01-01")]] })).toContain("Sözleşmedeki yazılı oran, %20");
    expect(await adlar({ contractRateInput: null, rateSchedules: [[satir("AKDI", 10), satir("AKDI", 20, "2025-01-01")]] })).toContain("Sözleşmedeki yazılı oran, en çok %20");
    expect(await adlar({ contractRateInput: "CIZELGE", rateSchedules: [[satir("AKDI", 20)], [satir("AKDI", 10)]] })).toContain("Sözleşmedeki yazılı oran, %20");
  });

  it("hesaplanamayan tutar sıfır gösterilmez; ikinci hesap yoksa nedeni yazılır; öbür türlerde düğme yoktur", async () => {
    cevap({ ...TTK, difference: null, alternatives: [hesap("TTK_1530", null), hesap("AVANS", 777.43)] });
    await ac("ttk", "Faiz karşılaştırması");
    expect(await screen.findAllByText("Hesaplanamadı")).toHaveLength(2);
    const satir = screen.getByText("Sentetik lira alacağı").closest("div.p-4") as HTMLElement;
    expect(within(satir).queryByRole("button", { name: "Faiz karşılaştırması" })).toBeNull();
    cleanup();
    cevap({ kind: null, asOfDate: "2025-01-01", reason: "Önce TTK 1530 koşullarını kaydedin.", rateKindRequired: false, alternatives: [], difference: null });
    await ac("ttk", "Faiz karşılaştırması");
    expect(await screen.findByText("Önce TTK 1530 koşullarını kaydedin.")).toBeInTheDocument();
  });
});

describe("ilam faizi", () => {
  it("yasal faizden başka tür seçilen ilam ücretinde hükümdeki yer zorunlu; onaya gider", async () => {
    await ac("ilam", "İlam faizi");
    expect(screen.getAllByRole("button", { name: "İlam faizi" })).toHaveLength(1);
    gonder();
    await hata("ya da kalemde yasal faizi seçin");
    yaz(/^Hükümdeki yeri/, " Sentetik ilam fıkra 3 ");
    gonder();
    await waitFor(() => expect(m.put).toHaveBeenCalledWith("/claim-items/ilam", { judgmentInterestSource: "Sentetik ilam fıkra 3" }));
  });
});

describe("ödeme kuru", () => {
  it("yalnız kur gerektiren, iptal edilmemiş ödemeler; kur günü boş gelir, ödeme gününü aşamaz, kaynak zorunlu", async () => {
    m.getCaseCollections.mockResolvedValue([
      odeme("p1", "TRY"), odeme("p2", "USD"), odeme("p3", "TRY", { status: "CANCELLED", cancelledAt: "2026-03-05" }), odeme("p4", "EUR"),
    ]);
    await ac("usd", "Ödeme kuru");
    const satirlar = await screen.findAllByTestId(/^odeme-kuru-/);
    expect(satirlar).toHaveLength(1);
    expect(satirlar[0]).toHaveTextContent("04.03.2026 günlü 40.000,00 TRY ödeme");
    expect(screen.getByLabelText("Kur günü")).toHaveValue("");
    yaz("1 USD kaç TL", "40,25");
    gonder();
    await hata("kur gününü yazın");
    yaz("Kur günü", "2026-03-05");
    gonder();
    await hata("kur günü ödeme gününden sonra olamaz");
    yaz("Kur günü", "2026-03-03");
    expect(screen.getByText(/O gün kur yayımlanmadığını doğrulayın/)).toBeInTheDocument();
    gonder();
    await hata("kurun kaynağını yazın");
    yaz(/^Kaynak/, "Sentetik bülten 2026/1");
    gonder();
    await waitFor(() => expect(m.put).toHaveBeenCalledWith("/claim-items/usd", {
      paymentConversions: [{ paymentId: "p1", paymentCurrency: "TRY", rateDate: "2026-03-03", rate: 40.25, sourceReference: "Sentetik bülten 2026/1" }],
    }));
  });

  it("kuru ödemenin kendisinde yazılan tahsilat satır olarak sunulmaz; nereden yazılacağı söylenir (D09-5)", async () => {
    m.getCaseCollections.mockResolvedValue([
      odeme("p1", "TRY"),
      odeme("p2", "TRY", { allocationHold: { status: "HELD", ratePending: true } }),
      odeme("p3", "TRY", { fxConversion: { rate: "40" } }),
    ]);
    await ac("usd", "Ödeme kuru");
    expect(await screen.findAllByTestId(/^odeme-kuru-/)).toHaveLength(1);
    expect(screen.getByRole("note")).toHaveTextContent("1 ödemenin kuru buradan yazılmaz");
    expect(screen.getByText(/^1 ödemenin kuru Ödemeler bölümünde yazılmış/)).toBeInTheDocument();
    expect(screen.getByRole("note")).toHaveTextContent("Ödemeler bölümünde");
    cleanup();
    m.getCaseCollections.mockResolvedValue([odeme("p2", "TRY", { allocationHold: { status: "HELD", ratePending: true } })]);
    await ac("usd", "Ödeme kuru");
    expect(await screen.findByRole("note")).toHaveTextContent("1 ödemenin kuru buradan yazılmaz");
    expect(screen.queryByText(/kur gerektiren ödeme yok/)).toBeNull();
  });

  it("kuru Ödemeler bölümünde yazılmış ödeme için yeniden kur istenmez (D09-Y7 a)", async () => {
    m.getCaseCollections.mockResolvedValue([odeme("p3", "TRY", { fxConversion: { rate: "40" } })]);
    await ac("usd", "Ödeme kuru");
    expect(await screen.findByText(/^1 ödemenin kuru Ödemeler bölümünde yazılmış/)).toBeInTheDocument();
    expect(screen.queryByText(/kurunu orada yazın/)).toBeNull();
    expect(screen.queryByTestId("odeme-kuru-0")).toBeNull();
  });

  it.each(["TAKIP_TARIHI_KURU", "VADE_KURU"])("alacak TL'ye çevrildiyse (%s) TL ödemeye kur istenmez; kuru bekleyen döviz ödemesi Ödemeler bölümüne yönlendirilir (D09-Y7 b, c)", async (form) => {
    m.getCaseCollections.mockResolvedValue([odeme("p1", "TRY")]);
    await ac("usd", "Ödeme kuru", form);
    expect(await screen.findByText(/Türk Lirası ödeme alacağa doğrudan sayılır/)).toBeInTheDocument();
    expect(screen.queryByTestId("odeme-kuru-0")).toBeNull();
    expect(await screen.findByText("Bu dosyada kuru yazılması gereken ödeme yok.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Onaya gönder" })).toBeDisabled();
    cleanup();
    m.getCaseCollections.mockResolvedValue([odeme("p1", "TRY"), odeme("p2", "USD", { allocationHold: { status: "HELD", ratePending: true } })]);
    await ac("usd", "Ödeme kuru", form);
    expect(await screen.findByRole("note")).toHaveTextContent("1 ödemenin kuru buradan yazılmaz");
    expect(screen.queryByText(/ödeme yok/)).toBeNull();
    expect(screen.queryByTestId("odeme-kuru-0")).toBeNull();
  });

  it("alacak dövizde kalıyorsa TL ödemenin kuru buradan yazılmaya devam eder", async () => {
    m.getCaseCollections.mockResolvedValue([odeme("p1", "TRY")]);
    await ac("usd", "Ödeme kuru", "FIILI_ODEME_KURU");
    expect(await screen.findByTestId("odeme-kuru-0")).toBeInTheDocument();
  });

  it("mali izin yoksa ödeme listesi yerine nedeni yazılır; kur gönderilmez", async () => {
    m.getCaseCollections.mockRejectedValue({ response: { status: 403, data: { code: "CLIENT_FINANCE_SCOPE_DENIED", message: "x" } } });
    await ac("usd", "Ödeme kuru");
    expect((await screen.findAllByText(/mali/i)).length).toBeGreaterThan(0);
    gonder();
    await waitFor(() => expect(screen.getAllByRole("alert").length).toBeGreaterThan(0));
    expect(m.put).not.toHaveBeenCalled();
  });
});

describe("kalemin günü", () => {
  it("gün ve dayanak birlikte zorunlu, gelecekte olamaz; onaya gider", async () => {
    await ac("masraf", "Kalemin günü");
    gonder();
    await hata("Kalemin gününü yazın.");
    yaz("Gün", "2999-01-01");
    gonder();
    await hata("bugünden sonra olamaz");
    yaz("Gün", "2026-02-03");
    gonder();
    await hata("Günün dayanağını yazın");
    yaz(/^Dayanak/, "Sentetik makbuz 7");
    gonder();
    await waitFor(() => expect(m.put).toHaveBeenCalledWith("/claim-items/masraf", { issueDate: "2026-02-03", issueDateSource: "Sentetik makbuz 7" }));
  });
});

describe("eski hata (üç pencere)", () => {
  const yok = () => expect(screen.queryByRole("alert")).toBeNull();

  it("kalemin günü: alan düzeltilince hata kalkar; ilgisiz alan değişince durur", async () => {
    await ac("masraf", "Kalemin günü");
    gonder();
    await hata("Kalemin gününü yazın.");
    yaz(/^Dayanak/, "Sentetik makbuz 7");
    await hata("Kalemin gününü yazın.");
    yaz("Gün", "2026-02-03");
    yok();
  });

  it("oran çizelgesi: eksik dönem eklenince ve oran türü seçilince hata kalkar", async () => {
    await ac("tl", "Oran çizelgesi");
    gonder();
    await hata("En az bir dönem ekleyin.");
    fireEvent.click(screen.getByRole("button", { name: "Dönem ekle" }));
    yok();
    gonder();
    await hata("1. satır: oran türünü seçin.");
    yaz("Oran türü", "AKDI");
    yok();
  });

  it("ödeme kuru: kur günü düzeltilince hata kalkar", async () => {
    m.getCaseCollections.mockResolvedValue([odeme("p1", "TRY")]);
    await ac("usd", "Ödeme kuru");
    await screen.findByTestId("odeme-kuru-0");
    yaz("1 USD kaç TL", "40");
    yaz("Kur günü", "2026-03-05");
    gonder();
    await hata("kur günü ödeme gününden sonra olamaz");
    yaz("Kur günü", "2026-03-04");
    yok();
  });

  it("sunucunun ret nedeni bilgi değişene kadar durur", async () => {
    m.put.mockRejectedValue({ response: { status: 400, data: { message: "Sentetik ret nedeni" } } });
    await ac("masraf", "Kalemin günü");
    yaz("Gün", "2026-02-03");
    yaz(/^Dayanak/, "Sentetik makbuz 7");
    gonder();
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    yaz("Gün", "2026-02-04");
    yok();
  });
});

describe("vekâlet ücretinde faiz seçimi (H-04)", () => {
  const durum = () => screen.getByTestId("claim-item-interest-accrual-status-select") as HTMLSelectElement;
  const kaydet = () => fireEvent.click(screen.getByRole("button", { name: "Onaya Gönder" }));

  it("ilamda hükmedilen seçilince faiz seçimi yapılmadan gönderilmez; 'faiz işler' türü ve dayanağıyla gider", async () => {
    await ac("vu", "Düzenle");
    expect(durum()).toBeEnabled();
    fireEvent.change(screen.getByTestId("claim-item-attorney-fee-basis-select"), { target: { value: "JUDGMENT_AWARDED" } });
    kaydet();
    await hata("İlamda hükmedilen vekâlet ücretinde faiz seçimi yapın");
    fireEvent.change(durum(), { target: { value: "ACCRUES" } });
    kaydet();
    await hata("faiz türü seçilmelidir");
    await screen.findByRole("option", { name: /Yasal/ });
    yaz("Faiz Türü", "YASAL");
    yaz("Faiz Başlangıcının Dayanağı", "JUDGMENT_DATE");
    yaz("Faiz Başlangıç", "2026-01-15");
    kaydet();
    await waitFor(() => expect(m.put).toHaveBeenCalledWith("/claim-items/vu", expect.objectContaining({
      attorneyFeeBasis: "JUDGMENT_AWARDED", interestAccrualStatus: "ACCRUES", interestTypeCode: "LEGAL_3095",
      interestStartDateProvenance: "JUDGMENT_DATE", interestStartDate: "2026-01-15",
    })));
  });

  it("gerekçeli 'faiz işlemez' de seçilebilir; teyitli kayıt kilitli kalır", async () => {
    await ac("vu", "Düzenle");
    fireEvent.change(durum(), { target: { value: "NO_INTEREST" } });
    kaydet();
    await hata("gerekçesi zorunludur");
    yaz("Faiz işlememe gerekçesi", "Sentetik gerekçe");
    kaydet();
    await waitFor(() => expect(m.put).toHaveBeenCalledWith("/claim-items/vu", expect.objectContaining({ interestAccrualStatus: "NO_INTEREST", noInterestReason: "Sentetik gerekçe" })));
    cleanup();
    await ac("teyitli", "Düzenle");
    expect(durum()).toBeDisabled();
  });

  it("akdi faizde oran yazılmadan gönderilmez", async () => {
    await ac("tl", "Düzenle");
    fireEvent.change(durum(), { target: { value: "ACCRUES" } });
    await screen.findByRole("option", { name: /Akdi/ });
    yaz("Faiz Türü", "AKDI");
    yaz("Faiz Başlangıcının Dayanağı", "ENFORCEMENT_PROCEEDING_DATE");
    kaydet();
    await hata("yıllık oran yazılmalıdır");
    yaz("Faiz Oranı (%)", "36");
    kaydet();
    await waitFor(() => expect(m.put).toHaveBeenCalledWith("/claim-items/tl", expect.objectContaining({ interestTypeCode: "CONTRACTUAL", interestRate: 36 })));
  });
});

describe("S26: mevduat faizi ve asgari giderim", () => {
  const kosullu = { ...ITEMS[2], id: "tedarik", description: "Sentetik koşullu tedarik", ttk1530Terms: { commercialEnterprises: true, creditorPerformed: true, subject: "MAL", basis: "FATURA", basisDate: "2025-01-05", sourceReference: "Sentetik fatura" } };
  beforeEach(() => { ITEMS.push(kosullu); });
  afterEach(() => { ITEMS.pop(); });

  it("TL mevduat faizinde yalnız banka yazısı sunulur, bitiş günü zorunludur, talep onaya gider", async () => {
    await ac("mevduat", "Oran çizelgesi");
    fireEvent.click(screen.getByRole("button", { name: "Dönem ekle" }));
    expect(within(screen.getByLabelText("Oran türü")).getAllByRole("option").map((o) => (o as HTMLOptionElement).value).filter(Boolean)).toEqual(["MEVDUAT_BANKA"]);
    yaz("Oran türü", "MEVDUAT_BANKA");
    yaz("Başlangıç günü", "2025-01-01");
    yaz("Yıllık oran (%)", "36,5");
    yaz(/^Kaynak/, "Sentetik banka yazısı 2");
    gonder();
    await hata("bitiş gününü yazın");
    yaz("Bitiş günü (dahil)", "2025-12-31");
    gonder();
    await waitFor(() => expect(m.put).toHaveBeenCalledWith("/claim-items/mevduat", {
      interestRateSchedule: [{ kind: "MEVDUAT_BANKA", validFrom: "2025-01-01", validTo: "2025-12-31", annualRatePercent: 36.5, sourceReference: "Sentetik banka yazısı 2" }],
    }));
  });

  it("asgari giderim yalnız onaylı tutardan seçilir; istek yılı taşır, tutarı taşımaz", async () => {
    const satir = { id: "g1", validFrom: "2025-01-01", validTo: "2025-12-31", amount: 777.43, active: true, source: "Sentetik ilan" };
    vi.spyOn(apiClient, "get").mockImplementation(((url: string) =>
      Promise.resolve({ data: url === "/interest-rates/minimum-recovery" ? { rows: [satir, { ...satir, id: "g0", validFrom: "2024-01-01", active: false }], warnings: [] } : faizTuruKatalogu })) as never);
    const post = vi.mocked(api.post).mockResolvedValue({ data: { approvalRequired: true } } as never);
    await ac("tedarik", "Asgari giderim");
    const secim = await screen.findByLabelText("Tutarın yılı");
    expect(within(secim).getAllByRole("option")).toHaveLength(2);
    expect(within(secim).getByRole("option", { name: "2025: 777,43 TL" })).toBeInTheDocument();
    gonder();
    await hata("Tutarın yılını seçin.");
    yaz("Tutarın yılı", "2025");
    expect(screen.getByRole("dialog")).toHaveTextContent("Sentetik ilan");
    gonder();
    await waitFor(() => expect(post).toHaveBeenCalledWith("/cases/case-1/dues/minimum-recovery", { claimItemId: "tedarik", year: 2025 }));
    expect(m.put).not.toHaveBeenCalled();
    expect(await screen.findByTestId("approval-notice")).toHaveTextContent("onaya gönderildi");
  });

  it("onaylı tutar yoksa ya da koşullar kayıtlı değilse istenemez", async () => {
    vi.spyOn(apiClient, "get").mockImplementation(((url: string) => Promise.resolve({ data: url === "/interest-rates/minimum-recovery" ? { rows: [], warnings: [] } : faizTuruKatalogu })) as never);
    await ac("tedarik", "Asgari giderim");
    expect(await screen.findByText(/Onaylı asgari giderim tutarı yok/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Onaya gönder" })).toBeDisabled();
    const kosulsuz = screen.getByText("Sentetik tedarik alacağı").closest("div.p-4") as HTMLElement;
    expect(within(kosulsuz).queryByRole("button", { name: "Asgari giderim" })).toBeNull();
  });
});
