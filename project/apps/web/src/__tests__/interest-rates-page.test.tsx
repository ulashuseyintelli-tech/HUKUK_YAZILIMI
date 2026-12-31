import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";

vi.mock("@/lib/api/client", () => ({ apiClient: { get: vi.fn() } }));
vi.mock("@/lib/api", () => ({ api: { post: vi.fn() } }));
import { api } from "@/lib/api";
import { apiClient } from "@/lib/api/client";
import InterestRatesPage from "@/app/(dashboard)/settings/interest-rates/page";

const get = apiClient.get as ReturnType<typeof vi.fn>;
const row = (p: object = {}) => ({
  id: "r1", validFrom: "2026-07-31", validTo: "2026-12-31", annualRate: 0.31, status: "KULLANILIR", current: true, source: "TCMB 30.07.2026 reeskont oranı",
  sourceUrl: "https://www.tcmb.gov.tr/oran", gazetteDate: "2025-12-20", gazetteNumber: "33113", verifiedAt: "2026-12-27", verificationMethod: "Resmî sayfada görüldü",
  calculationMethod: "REESKONT_YUZDE_80", sourceDocumentId: "b1", approvedBy: "Sentetik Sahip", approvedAt: "2026-12-30T21:30:00Z", recordedAt: "2026-12-30T21:30:00Z", previousRateId: "r0",
  changeReason: "Yıl sonu düzeltmesi", ...p,
});
const list = (types: object[]) => ({ data: { today: "2026-12-27", canChange: false, types } });
const legal = (p: object = {}) => ({ interestType: "LEGAL_3095", name: "yasal faiz (3095 s.K. m.1)", rows: [row()], startsOn: "2026-07-31", warnings: [], history: [], ...p });

const post = api.post as ReturnType<typeof vi.fn>;
/** Sunucu yanıtları adrese göre; `rates` bir kez hata verebilir. */
const serve = (rates: object, more: { recovery?: object; proposals?: object } = {}) => get.mockImplementation(async (url: string) =>
  url === "/interest-rates" ? rates
    : url === "/interest-rates/minimum-recovery" ? { data: more.recovery ?? { rows: [], warnings: ["Bugün için onaylı asgari giderim tutarı yok."] } }
      : { data: more.proposals ?? { pending: [], decided: [], automaticCheck: false } });

describe("Faiz Oranları ekranı", () => {
  beforeEach(() => { get.mockReset(); post.mockReset(); });

  it("tür, oran, dönem, kaynak, doğrulama tarihi ve geçmişi gösterir; mali yetki sahibi olmayana aday bölümü görünmez", async () => {
    serve(list([legal({ rows: [row(), row({ id: "r0", annualRate: 0.24, status: "YERINE_GECILDI", current: false, previousRateId: null })], history: [{ at: "2026-12-27T21:30:00Z", action: "EKLENDI", validFrom: "2026-07-31", validTo: "2026-12-31", annualRate: 0.31, reason: "ilk yükleme" }] })]));
    render(<InterestRatesPage />);
    const section = await screen.findByRole("region", { name: "Yasal faiz (3095 s.K. m.1)" });
    expect(get).toHaveBeenCalledWith("/interest-rates");
    const [first] = within(section).getAllByRole("row").slice(1);
    for (const text of ["%31,00", "Bugün geçerli", "Hesapta kullanılır", "27.12.2026", "Resmî sayfada görüldü"]) expect(within(first).getByText(text)).toBeInTheDocument();
    // S3: yöntem, kayıt günü, onaylayan, önceki sürüm, gerekçe, kaynak belgesi
    for (const text of ["31 Aralık reeskont oranının yüzde sekseni", "Sentetik Sahip, 31.12.2026", "Kayıt: 31.12.2026", "Önceki sürüm: 31.07.2026 – 31.12.2026, %24,00", "Gerekçe: Yıl sonu düzeltmesi", "Kaynak belgesini indir"]) {
      expect(first).toHaveTextContent(text);
    }
    expect(section).toHaveTextContent("31.07.2026 – 31.12.2026");
    expect(section).toHaveTextContent("Resmî Gazete 20.12.2025, sayı 33113");
    expect(section).toHaveTextContent("31.07.2026 gününden öncesi için oran yok; o günleri içeren faiz hesaplanmaz.");
    expect(within(first).getByRole("link", { name: "TCMB 30.07.2026 reeskont oranı" })).toHaveAttribute("href", "https://www.tcmb.gov.tr/oran");
    expect(section).toHaveTextContent("28.12.2026 · Eklendi: 31.07.2026 – 31.12.2026, %31,00 · Gerekçe: ilk yükleme"); // Türkiye günü
    expect(new Set(screen.getAllByRole("button").map((button) => button.textContent?.trim()))).toEqual(new Set(["Yenile", "Kaynak belgesini indir"]));
    expect(screen.queryByText("Onay bekleyen resmî oranlar")).toBeNull();
    expect(get).not.toHaveBeenCalledWith("/interest-rates/proposals");
  });

  it("eksik dönem uyarısı ve kullanılmayan eski satır açıkça görünür", async () => {
    serve(list([legal({
      startsOn: null,
      warnings: ["Bugün geçerli, onaylı oran yok; son oran 31.12.2026 gününde bitti."],
      rows: [row({ status: "DOGRULANMAMIS", current: false, validTo: null, source: null, sourceUrl: null, gazetteDate: null, verifiedAt: null, verificationMethod: null, calculationMethod: null, sourceDocumentId: null, approvedBy: null, approvedAt: null, previousRateId: null, changeReason: null })],
    })]));
    render(<InterestRatesPage />);
    expect(within(await screen.findByRole("list", { name: "Uyarılar" })).getByText(/onaylı oran yok/)).toBeInTheDocument();
    expect(screen.getByText("Doğrulanmamış ya da onaysız, kullanılmaz")).toBeInTheDocument();
    expect(screen.getByText("Kaynak kaydı yok")).toBeInTheDocument();
    expect(screen.getByText("Onaylanmamış")).toBeInTheDocument();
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

    serve(list([legal()]));
    get.mockRejectedValueOnce(Object.assign(new Error("x"), { status: 500 }));
    render(<InterestRatesPage />);
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.queryByText("Kayıtlı oran yok.")).toBeNull();
    fireEvent.click(screen.getByText("Tekrar dene"));
    expect(await screen.findByText("%31,00")).toBeInTheDocument();
  });
});

describe("resmî oran adayları (yalnız mali yetki sahibi)", () => {
  const proposal = (p: object = {}) => ({
    id: "a1", kind: "LEGAL_3095", name: "yasal faiz", validFrom: "2027-01-01", validTo: "2027-06-30", annualRate: 0.294, amount: null, source: "TCMB 31.12.2026 reeskont", sourceUrl: "https://www.tcmb.gov.tr/oran",
    gazetteDate: "2026-12-17", gazetteNumber: "33463", verifiedAt: "2026-12-31", calculationMethod: "REESKONT_YUZDE_80", origin: "ELLE", document: { id: "b1", fileName: "t.pdf", sha256: "x" },
    previousVersion: null, preparedBy: "Sentetik Sahip", preparedReason: "Yeni yıl", preparedAt: "2026-12-31T09:00:00Z", status: "BEKLIYOR", decidedBy: null, decidedAt: null, decisionReason: null, ...p,
  });
  const amount = proposal({ id: "a2", kind: "TTK_1530_ASGARI_GIDERIM", name: "asgari giderim", annualRate: null, amount: 1777.43, document: null, previousVersion: "01.01.2026 – 31.12.2026, 1500,00 TL" });
  const open = async (pending: object[]) => {
    serve({ data: { today: "2026-12-31", canChange: true, types: [legal()] } }, { proposals: { pending, decided: [], automaticCheck: false } });
    render(<InterestRatesPage />);
    return screen.findByRole("region", { name: "Onay bekleyen resmî oranlar" });
  };
  beforeEach(() => { get.mockReset(); post.mockReset(); });

  it("her tür ayrı kutudadır; gerekçe ve ikinci onay olmadan gönderilmez; onaydan sonra tablo yeniden okunur", async () => {
    const panel = await open([proposal(), amount]);
    const legalBox = await within(panel).findByRole("group", { name: "Kanuni faiz" });
    expect(panel).toHaveTextContent("Otomatik resmî kaynak denetimi kapalı.");
    expect(legalBox).toHaveTextContent("01.01.2027 – 30.06.2027: %29,40 · Şimdiki kayıt: yok");
    const approve = within(legalBox).getByRole("button", { name: "Seçilenleri onayla" });
    expect(approve).toBeDisabled();
    fireEvent.click(within(legalBox).getByLabelText("Kanuni faiz, 01.01.2027 – 30.06.2027"));
    expect(approve).toBeDisabled();
    fireEvent.change(within(legalBox).getByLabelText("Karar gerekçesi"), { target: { value: " Belgeyle karşılaştırıldı " } });
    fireEvent.click(approve);
    expect(post).not.toHaveBeenCalled();
    post.mockResolvedValue({ data: { approved: 1 } });
    fireEvent.click(within(legalBox).getByRole("button", { name: "Evet, onayla" }));
    await waitFor(() => expect(get.mock.calls.filter(([url]) => url === "/interest-rates")).toHaveLength(2));
    expect(post.mock.calls).toEqual([["/interest-rates/proposals/approve", { ids: ["a1"], reason: "Belgeyle karşılaştırıldı" }]]);
    // D09-6: tablo yenilenirken bölüm kapanmaz; onayın sonucu ekranda kalır
    expect(await screen.findByText("%31,00")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("onaylandı ve yürürlüğe girdi");
  });

  it("yenilemede görme izni kapandıysa aday bölümü ekranda kalmaz (D09-6)", async () => {
    await open([proposal()]);
    get.mockRejectedValueOnce(Object.assign(new Error("x"), { status: 403, body: { message: "Faiz oranlarını görme izniniz kapatılmış." } }));
    fireEvent.click(screen.getByRole("button", { name: "Yenile" }));
    expect(await screen.findByText("Faiz oranlarını görme izniniz kapatılmış.")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Onay bekleyen resmî oranlar" })).toBeNull();
  });

  it("belgesiz aday onaylanamaz, nedeni yazılır; belge seçilen adaylara eklenir; ret açıktır", async () => {
    const panel = await open([amount]);
    const box = await within(panel).findByRole("group", { name: "TTK m.1530 asgari giderim tutarı" });
    expect(box).toHaveTextContent("1.777,43 TL · Şimdiki kayıt: 01.01.2026 – 31.12.2026, 1500,00 TL");
    fireEvent.click(within(box).getByLabelText("Tümünü seç"));
    fireEvent.change(within(box).getByLabelText("Karar gerekçesi"), { target: { value: "x" } });
    expect(within(box).getByRole("button", { name: "Seçilenleri onayla" })).toBeDisabled();
    expect(box).toHaveTextContent("Seçilen 1 adayın kaynak belgesi yok.");
    expect(within(box).getByRole("button", { name: "Seçilenleri reddet" })).toBeEnabled();
    post.mockResolvedValueOnce({ data: { id: "b9" } }).mockResolvedValueOnce({ data: { updated: 1 } });
    fireEvent.change(within(box).getByLabelText(/kaynak belgesi ekle/), { target: { files: [new File(["%PDF-1"], "t.pdf")] } });
    expect(await screen.findByRole("status")).toHaveTextContent("Belge 1 adaya eklendi.");
    expect(post.mock.calls[0][0]).toBe("/interest-rates/documents");
    expect(post.mock.calls[1]).toEqual(["/interest-rates/proposals/attach-document", { ids: ["a2"], documentId: "b9" }]);
  });

  it("elle girişte sonuç oranı değil TCMB'nin o günkü oranı sorulur; okunamayan sayı gönderilmez; sunucunun reddi aynen görünür", async () => {
    const panel = await open([]);
    fireEvent.click(within(panel).getByText("Yeni resmî oranı elle gir"));
    const fill = (label: string | RegExp, value: string) => fireEvent.change(within(panel).getByLabelText(label), { target: { value } });
    fill("Yıl", "2027");
    fill("31.12.2026 günkü TCMB avans oranı (%)", "otuz");
    fill("Resmî kaynakta gördüğünüz gün", "2026-12-31");
    fill("Resmî kaynağın adresi (https)", "https://www.tcmb.gov.tr/x");
    fill("Değişiklik gerekçesi", "Yeni yıl");
    fireEvent.change(within(panel).getByLabelText(/^Kaynak belgesi/), { target: { files: [new File(["%PDF-1"], "t.pdf")] } });
    const save = within(panel).getByRole("button", { name: "Aday olarak kaydet" });
    fireEvent.submit(save.closest("form")!);
    expect(within(panel).getByRole("alert")).toHaveTextContent("Oranı yüzde olarak yazın");
    expect(post).not.toHaveBeenCalled();
    fill("31.12.2026 günkü TCMB avans oranı (%)", "37,75");
    post.mockResolvedValueOnce({ data: { id: "b9" } }).mockRejectedValueOnce(Object.assign(new Error("x"), { status: 400, body: { message: "Bu dönem zaten aynı oranla kayıtlı." } }));
    fireEvent.submit(save.closest("form")!);
    expect(await within(panel).findByText("Bu dönem zaten aynı oranla kayıtlı.")).toBeInTheDocument();
    expect(post.mock.calls[1]).toEqual(["/interest-rates/proposals", {
      kind: "COMMERCIAL_AVANS_3095_2_2", year: 2027, half: 1, decemberPercent: 37.75, seenOn: "2026-12-31", sourceUrl: "https://www.tcmb.gov.tr/x", reason: "Yeni yıl", documentId: "b9",
    }]);
    expect(within(panel).getByLabelText("Yıl")).toHaveValue("2027"); // reddedilen giriş silinmez
  });

  it("asgari giderim faiz oranından ayrı bölümde, sürümüyle görünür; okunamazsa oran tablosu yine görünür", async () => {
    const base = { validFrom: "2026-01-01", validTo: "2026-12-31", source: "TTK m.1530/7 tebliği", sourceUrl: "https://www.resmigazete.gov.tr/x", sourceDocumentId: null, approvedBy: "Sentetik Sahip", approvedAt: "2026-12-31T09:00:00Z", recordedAt: "2026-12-31T08:00:00Z" };
    serve(list([legal()]), { recovery: { warnings: [], rows: [
      { ...base, id: "m2", amount: 1777.43, active: true, current: true, previousVersionId: "m1", changeReason: "Düzeltme" }, { ...base, id: "m1", amount: 1500, active: false, current: false, previousVersionId: null, changeReason: "İlk" },
    ] } });
    const { unmount } = render(<InterestRatesPage />);
    const section = await screen.findByRole("region", { name: "Asgari giderim tutarı (TTK m.1530/7)" });
    expect(section).toHaveTextContent(/1\.777,43 TL.*Önceki sürüm: 01\.01\.2026 – 31\.12\.2026, 1\.500,00 TL.*Yerine yeni sürüm yazıldı/);
    unmount();
    serve(list([legal()]));
    get.mockImplementationOnce(async () => list([legal()])).mockRejectedValueOnce(Object.assign(new Error("x"), { status: 500 }));
    render(<InterestRatesPage />);
    expect(await screen.findByText("%31,00")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });
});
