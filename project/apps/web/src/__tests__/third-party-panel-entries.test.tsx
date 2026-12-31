import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThirdPartyPanel } from "@/components/debtor/ThirdPartyPanel";
import { api } from "@/lib/api";
import { turkeyToday } from "@/lib/turkey-calendar";

vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
}));

/** D09-Y1, Y2, Y3, Y8: 89 bölümünün girişleri. Kişiler ve tutarlar sentetiktir. */
const m = api as unknown as Record<"get" | "post" | "put", ReturnType<typeof vi.fn>>;
type Row = Record<string, unknown>;
const kisi = (id: string, name: string, ek: Row = {}): Row => ({
  id, name, type: "BANKA", ihbarname89_1_date: "2026-11-02T00:00:00.000Z", ihbarname89_1_served_on: "2026-11-04T00:00:00.000Z",
  ihbarnameStatus: { currentStage: "89_1", nextAction: "SEND_89_2", canProceed: true, message: "89/1 süresi doldu - 89/2 gönderilebilir." }, ...ek,
});
const YENI = { ihbarname89_1_date: null, ihbarname89_1_served_on: null, ihbarnameStatus: { currentStage: "NONE", nextAction: "SEND_89_1", canProceed: true, message: "89/1 ihbarnamesi gönderilebilir" } };
let rows: Row[];
let external: Row[];
const ac = () => render(<ThirdPartyPanel caseDebtorId="cd-1" debtorName="Sentetik Borçlu" caseId="c1" />);
const kart = async (name: string) => within((await screen.findByText(name)).closest("div.p-4.border") as HTMLElement);
const yaz = (alan: HTMLElement, value: string) => fireEvent.change(alan, { target: { value } });

beforeEach(() => {
  vi.clearAllMocks();
  rows = [];
  external = [];
  m.get.mockImplementation(async (url: string) => ({ data: (url.endsWith("/external-cases") ? external : rows).map((row) => ({ ...row })) }));
  m.post.mockResolvedValue({ data: {} });
  m.put.mockResolvedValue({ data: {} });
  vi.spyOn(window, "alert").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe("ihbarname günü (D09-Y3)", () => {
  it("89/1 Gönder kayıt yapmaz, ne yazılacağını gösterir; gün değiştirilip onaylanınca kaydedilir", async () => {
    rows = [kisi("tp-1", "Sentetik Banka", YENI)];
    ac();
    const k = await kart("Sentetik Banka");
    fireEvent.click(k.getByRole("button", { name: "89/1 Gönder" }));
    expect(m.post).not.toHaveBeenCalled();
    expect(k.getByText(/89\/1 ihbarnamesinin çıkış günü olarak bu gün kaydedilir; kimseye ileti gitmez/)).toBeInTheDocument();
    const gun = k.getByLabelText("89/1 çıkış günü");
    expect(gun).toHaveValue(turkeyToday());
    fireEvent.click(k.getByRole("button", { name: "Vazgeç" }));
    expect(k.queryByLabelText("89/1 çıkış günü")).toBeNull();
    expect(m.post).not.toHaveBeenCalled();
    fireEvent.click(k.getByRole("button", { name: "89/1 Gönder" }));
    yaz(k.getByLabelText("89/1 çıkış günü"), "2026-11-02");
    m.post.mockRejectedValueOnce(new Error("Sentetik ret"));
    fireEvent.click(k.getByRole("button", { name: "89/1 gününü kaydet" }));
    expect(await k.findByRole("alert")).toHaveTextContent("Sentetik ret");
    expect(k.getByLabelText("89/1 çıkış günü")).toHaveValue("2026-11-02");
    fireEvent.click(k.getByRole("button", { name: "89/1 gününü kaydet" }));
    await waitFor(() => expect(m.post).toHaveBeenLastCalledWith("/third-parties/tp-1/send-next", { date: "2026-11-02" }));
    await waitFor(() => expect(k.queryByLabelText("89/1 çıkış günü")).toBeNull());
  });

  it("yazılmış ihbarname günü ekrandan düzeltilir", async () => {
    rows = [kisi("tp-1", "Sentetik Banka")];
    ac();
    const k = await kart("Sentetik Banka");
    fireEvent.click(k.getByRole("button", { name: "89/1 ihbarname gününü düzelt" }));
    const gun = k.getByLabelText("89/1 ihbarname günü");
    expect(gun).toHaveValue("2026-11-02");
    yaz(gun, "2026-11-01");
    fireEvent.click(k.getByRole("button", { name: "Günü kaydet" }));
    await waitFor(() => expect(m.post).toHaveBeenCalledWith("/third-parties/tp-1/ihbarname", { ihbarnameType: "89_1", date: "2026-11-01" }));
    await waitFor(() => expect(k.queryByLabelText("89/1 ihbarname günü")).toBeNull());
  });
});

describe("üçüncü kişinin cevabı (D09-Y2)", () => {
  it("ihbarname yoksa giriş yoktur; varsa gün ve özet zorunludur, kayıt sonraki adımı değiştirir", async () => {
    rows = [kisi("tp-1", "Sentetik Banka"), kisi("tp-2", "Sentetik Yeni", YENI)];
    ac();
    expect((await kart("Sentetik Yeni")).queryByRole("button", { name: /Cevap \/ itiraz/ })).toBeNull();
    const k = await kart("Sentetik Banka");
    fireEvent.click(k.getByRole("button", { name: "Cevap / itiraz gir" }));
    const kaydet = k.getByRole("button", { name: "Cevabı kaydet" });
    expect(kaydet).toBeDisabled();
    yaz(k.getByLabelText("Cevap günü"), "2026-11-06");
    yaz(k.getByLabelText("Cevabın ya da itirazın özeti"), "Sentetik itiraz");
    m.post.mockImplementationOnce(async () => {
      rows = [kisi("tp-1", "Sentetik Banka", { responseDate: "2026-11-06T00:00:00.000Z", responseContent: "Sentetik itiraz", ihbarnameStatus: { currentStage: "COMPLETED", nextAction: "COMPLETED", canProceed: false, message: "Üçüncü şahıstan cevap alındı" } })];
      return { data: {} };
    });
    fireEvent.click(kaydet);
    await waitFor(() => expect(m.post).toHaveBeenCalledWith("/third-parties/tp-1/response", { responseDate: "2026-11-06", responseContent: "Sentetik itiraz" }));
    expect(await k.findByText("Üçüncü şahıstan cevap alındı")).toBeInTheDocument();
    expect(k.getByText(/06\.11\.2026 günlü cevap: Sentetik itiraz/)).toBeInTheDocument();
    expect(k.queryByRole("button", { name: /89\/2 Gönder/ })).toBeNull();
    expect(k.queryByRole("button", { name: /COMPLETED/ })).toBeNull();
  });

  it("yanlış yazılan cevap düzeltilir ya da onay sorularak silinir; sunucunun reddi görünür", async () => {
    rows = [kisi("tp-1", "Sentetik Banka", { responseDate: "2026-11-06T00:00:00.000Z", responseContent: "Sentetik itiraz" })];
    ac();
    const k = await kart("Sentetik Banka");
    fireEvent.click(k.getByRole("button", { name: "Cevabı düzelt" }));
    expect(k.getByLabelText("Cevap günü")).toHaveValue("2026-11-06");
    m.post.mockRejectedValueOnce(new Error("Cevap günü ileri tarihli olamaz."));
    yaz(k.getByLabelText("Cevap günü"), "2026-11-07");
    fireEvent.click(k.getByRole("button", { name: "Cevabı kaydet" }));
    expect(await k.findByRole("alert")).toHaveTextContent("ileri tarihli olamaz");
    const sor = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    m.post.mockClear();
    fireEvent.click(k.getByRole("button", { name: "Cevap kaydını sil" }));
    expect(m.post).not.toHaveBeenCalled();
    fireEvent.click(k.getByRole("button", { name: "Cevap kaydını sil" }));
    expect(sor).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(m.post).toHaveBeenCalledWith("/third-parties/tp-1/response", { responseDate: null }));
  });
});

describe("kaydedilmemiş girişler (D09-Y8)", () => {
  const bos = { ihbarname89_1_served_on: null };
  it("bir kişinin tebliğ günü kaydedilince ötekine yazılan gün durur", async () => {
    rows = [kisi("tp-1", "Sentetik Bir", bos), kisi("tp-2", "Sentetik İki", bos)];
    ac();
    yaz((await kart("Sentetik İki")).getByLabelText("89/1 tebliğ günü"), "2026-11-05");
    const bir = await kart("Sentetik Bir");
    yaz(bir.getByLabelText("89/1 tebliğ günü"), "2026-11-04");
    m.post.mockImplementationOnce(async () => { rows[0].ihbarname89_1_served_on = "2026-11-04T00:00:00.000Z"; return { data: {} }; });
    fireEvent.click(bir.getByRole("button", { name: "Kaydet" }));
    await waitFor(() => expect(m.get).toHaveBeenCalledTimes(2));
    await waitFor(async () => expect((await kart("Sentetik Bir")).getByRole("button", { name: "Kaydet" })).toBeDisabled());
    expect((await kart("Sentetik İki")).getByLabelText("89/1 tebliğ günü")).toHaveValue("2026-11-05");
  });

  it("kayıttan sonra liste yenilenemezse yazılanlar durur, bilginin eski olabileceği söylenir", async () => {
    rows = [kisi("tp-1", "Sentetik Bir", bos), kisi("tp-2", "Sentetik İki", bos)];
    ac();
    yaz((await kart("Sentetik İki")).getByLabelText("89/1 tebliğ günü"), "2026-11-05");
    const bir = await kart("Sentetik Bir");
    yaz(bir.getByLabelText("89/1 tebliğ günü"), "2026-11-04");
    m.get.mockRejectedValueOnce(new Error("ağ"));
    fireEvent.click(bir.getByRole("button", { name: "Kaydet" }));
    expect(await screen.findByText(/Liste yenilenemedi; aşağıdaki bilgiler eski olabilir/)).toBeInTheDocument();
    expect((await kart("Sentetik İki")).getByLabelText("89/1 tebliğ günü")).toHaveValue("2026-11-05");
    fireEvent.click(screen.getByRole("button", { name: "Yeniden dene" }));
    await waitFor(() => expect(screen.queryByText(/Liste yenilenemedi/)).toBeNull());
    expect((await kart("Sentetik İki")).getByLabelText("89/1 tebliğ günü")).toHaveValue("2026-11-05");
  });
});

describe("dış dosya (D09-Y1)", () => {
  const sekme = async () => { ac(); fireEvent.click(screen.getByRole("button", { name: /Borçlunun Dosyaları/ })); };
  const tarih = () => document.querySelector("form input[type=date]") as HTMLInputElement;
  const gonder = () => fireEvent.submit(document.querySelector("form")!);

  it.each([["", {}], ["2026-12-01", { attachedAt: "2026-12-01" }]])("ekleme: haciz tarihi '%s' ise boş tarih gönderilmez", async (gun, ek) => {
    await sekme();
    fireEvent.click(await screen.findByRole("button", { name: /Dış Dosya Ekle/ }));
    const [daire, no, karsi] = Array.from(document.querySelectorAll<HTMLInputElement>("form input[type=text]"));
    yaz(daire, "Sentetik 5. İcra Dairesi");
    yaz(no, "2024/98765");
    yaz(karsi, "Sentetik Karşı Borçlu");
    yaz(document.querySelector("form input[type=number]") as HTMLElement, "15777.43");
    expect(tarih().max).toBe(turkeyToday()); // ileri tarihli haciz seçilemez (VB-5)
    if (gun) yaz(tarih(), gun);
    gonder();
    await waitFor(() => expect(m.post).toHaveBeenCalledWith("/case-debtors/cd-1/external-cases", {
      externalOffice: "Sentetik 5. İcra Dairesi", externalCaseNo: "2024/98765", counterpartyName: "Sentetik Karşı Borçlu", claimAmount: 15777.43, claimCurrency: "TRY", notes: "", ...ek,
    }));
  });

  it("sunucudan metin gelen tutar Türkçe biçimde yazılır", async () => {
    external = [{ id: "ec-1", externalOffice: "Sentetik Daire", externalCaseNo: "2024/555", counterpartyName: "Sentetik Karşı", claimAmount: "15777.43", claimCurrency: "TRY", attachmentStatus: "HACIZ_KONDU", receivedAmount: "1777.4", attachedAt: null }];
    await sekme();
    expect(await screen.findByText("15.777,43 ₺")).toBeInTheDocument();
    expect(screen.getByText("1.777,40 ₺")).toBeInTheDocument();
    expect(screen.getByText("14.000,03 ₺")).toBeInTheDocument();
  });

  it.each([[null, "", null], ["2026-11-10T00:00:00.000Z", "2026-11-10", "2026-11-10"]])("düzenleme: kayıtlı haciz tarihi %s alanda %s görünür", async (attachedAt, gorunen, giden) => {
    external = [{ id: "ec-1", externalOffice: "Sentetik Daire", externalCaseNo: "2024/555", counterpartyName: "Sentetik Karşı", claimAmount: 777.43, claimCurrency: "TRY", attachmentStatus: "HACIZ_TALEP", receivedAmount: 0, attachedAt }];
    await sekme();
    fireEvent.click(await screen.findByRole("button", { name: "Düzenle" }));
    expect(tarih()).toHaveValue(gorunen);
    expect(tarih().max).toBe(turkeyToday());
    gonder();
    await waitFor(() => expect(m.put).toHaveBeenCalledWith("/external-cases/ec-1", expect.objectContaining({ claimAmount: 777.43, attachedAt: giden })));
  });
});
