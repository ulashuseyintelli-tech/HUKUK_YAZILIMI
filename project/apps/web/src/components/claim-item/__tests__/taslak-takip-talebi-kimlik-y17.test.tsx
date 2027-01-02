/**
 * FINAL-R03 Y-17 (K-EK-20) — sihirbazın taslak "takip talebi" çıktıları (Word, PDF, XML) tarafın kimliğini türüne uygun
 * alanda ve ÜÇ çıktıda AYNI değerle taşır. Önceden şirketin VKN'si PDF / XML'de `identityNo` alanına yazılıyor (sunucu bunu
 * "T.C. Kimlik No" diye basar), Word'de hiç gitmiyordu. Form gerçektir; yalnız ağ katmanı taklittir. Numaralar sentetiktir.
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
    getClientCases: vi.fn(async () => ({ cases: [], total: 0, page: 1, limit: 100 })),
    getToken: vi.fn(() => "jeton"),
    downloadTakipTalebiWord: vi.fn(),
    downloadTakipTalebiPdf: vi.fn(),
    downloadTakipTalebiXml: vi.fn(),
  },
}));

const TCKN = "10000000146";
const VKN = "1234567890";
const BOS: never[] = [];
const KALEMLER = [{
  id: "kalem-1", kalemTuru: "ASIL_ALACAK", toplamTutar: 10000, bakiyeTutar: 10000, currency: "TRY", vadeTarihi: "2026-08-01",
  takipOncesiFaiz: "YOK", takipSonrasiFaiz: "YOK", faizOrani: null, faizsizGerekce: "", hesaplanmisFaiz: false, aciklama: "",
}];

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.getToken).mockReturnValue("jeton");
  vi.mocked(apiClient.get).mockResolvedValue({ data: faizTuruKatalogu } as any);
  vi.mocked(apiClient.post).mockImplementation((async (url: string, body: any) => url === "/fee-engine/preview"
    ? { data: { success: true, cached: false, data: { estimatedFees: 1431.1, estimatedAttorneyFee: 11000, tariffYear: 2026, breakdown: { basvurmaHarci: 738.5, vekaletHarci: 105, pesinHarc: 120, dosyaGideri: 50, tebligatGideri: 252, vekaletPulu: 165.6 } } } }
    : { data: { success: true, cached: false, data: { estimatedInterest: 0, currentRate: 24, days: 0, interestType: body.interestType } } }) as any);
  for (const fn of [api.downloadTakipTalebiWord, api.downloadTakipTalebiPdf, api.downloadTakipTalebiXml]) {
    vi.mocked(fn).mockResolvedValue(new Blob(["x"]));
  }
  globalThis.URL.createObjectURL = vi.fn(() => "blob:x");
  globalThis.URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function ciktilar(taraflar: { creditors: any[]; debtors: any[] }) {
  render(
    <ProfessionalClaimItemForm caseType="GENEL_ICRA" currency="TRY" takipTuruCode="ILAMSIZ_GENEL" takipTarihi="2026-10-01"
      hesapTarihi="2026-10-01" borcluSayisi={1} caseDebtors={BOS} initialItems={KALEMLER} {...taraflar} />,
  );
  await screen.findByText("SON BORÇ", {}, { timeout: 4000 });
  fireEvent.click(screen.getByRole("button", { name: "Word" }));
  fireEvent.click(screen.getByTestId("taslak-belge-pdf"));
  fireEvent.click(screen.getByTestId("taslak-belge-xml"));
  await waitFor(() => expect(api.downloadTakipTalebiXml).toHaveBeenCalledTimes(1));
  const kimlik = (p: any) => [p.identityNo, p.taxNo, p.taxOffice];
  return [api.downloadTakipTalebiWord, api.downloadTakipTalebiPdf, api.downloadTakipTalebiXml].map((fn) => {
    const veri = vi.mocked(fn).mock.calls[0][0] as any;
    return { alacakli: veri.creditors.map(kimlik), borclu: veri.debtors.map(kimlik) };
  });
}

describe("Y-17 — taslak takip talebinde taraf kimliği", () => {
  it.each(["COMPANY", "PUBLIC"])("%s müvekkil: VKN üç çıktıda da vergi no alanında; T.C. kimlik alanı boş", async (type) => {
    const [word, pdf, xml] = await ciktilar({
      creditors: [{ type, name: "Sentetik Kurum", identityNo: VKN, taxOffice: "Deneme VD" }],
      debtors: [{ type: "COMPANY", name: "Borçlu Ltd.", identityNo: "", taxNo: VKN, taxOffice: "Borçlu VD" }],
    });
    const beklenen = { alacakli: [["", VKN, "Deneme VD"]], borclu: [["", VKN, "Borçlu VD"]] };
    expect(word).toEqual(beklenen);
    expect(pdf).toEqual(beklenen);
    expect(xml).toEqual(beklenen);
  });

  it("şahıs taraf: TCKN üç çıktıda da T.C. kimlik alanında; vergi no alanı boş", async () => {
    const [word, pdf, xml] = await ciktilar({
      creditors: [{ type: "PERSON", name: "Sentetik Kişi", identityNo: TCKN }],
      debtors: [{ type: "INDIVIDUAL", name: "Borçlu Kişi", identityNo: TCKN }],
    });
    const beklenen = { alacakli: [[TCKN, "", ""]], borclu: [[TCKN, "", ""]] };
    expect(word).toEqual(beklenen);
    expect(pdf).toEqual(beklenen);
    expect(xml).toEqual(beklenen);
  });

  it("şahısta yalnız vergi no varsa hiçbir çıktı onu T.C. kimlik no diye yazmaz ya da düşürmez", async () => {
    const sonuc = await ciktilar({ creditors: [{ type: "PERSON", name: "Sentetik Kişi", taxNo: VKN }], debtors: [] });
    for (const cikti of sonuc) expect(cikti.alacakli).toEqual([["", VKN, ""]]);
    expect(screen.queryByTestId("taslak-belge-maskeli-kimlik-notu")).toBeNull();
  });
});

/** `GET /clients` (client-internal-read.presenter, LIST) numaraları ilk 3 + son 2 hane görünecek biçimde maskeler. */
describe("Y-60 — müvekkil listesinden maskeli gelen numara belgeye yazılmaz", () => {
  it("üç çıktıda da kimlik alanları boş kalır, neden ekranda taraf adıyla yazar; maskesiz taraf etkilenmez", async () => {
    const sonuc = await ciktilar({
      creditors: [
        { type: "COMPANY", name: "Sentetik Kurum", identityNo: "", taxNo: "123****90", taxOffice: "Deneme VD" },
        { type: "PERSON", name: "Sentetik Kişi", identityNo: "100****46", taxNo: "" },
      ],
      debtors: [{ type: "COMPANY", name: "Borçlu Ltd.", taxNo: VKN, taxOffice: "Borçlu VD" }],
    });
    for (const cikti of sonuc) {
      expect(cikti).toEqual({ alacakli: [["", "", ""], ["", "", ""]], borclu: [["", VKN, "Borçlu VD"]] });
    }
    const not = screen.getByTestId("taslak-belge-maskeli-kimlik-notu").textContent!;
    expect(not).toContain("Sentetik Kurum, Sentetik Kişi");
    expect(not).toContain("numarayı elle ekleyin");
    expect(not).not.toContain("Borçlu Ltd.");
  });

  // Owner kararı 16-A: tam numara istemciye gelmez; kayıtlı müvekkilde ekran yalnız kaydı söyler, numarayı sunucu yazar.
  it("kayıtlı müvekkilde üç çıktıya numara değil kayıt kimliği gider; ekran numarayı sunucunun yazacağını söyler", async () => {
    await ciktilar({
      creditors: [
        { clientId: "muvekkil-1", type: "COMPANY", name: "Sentetik Kurum", taxNo: "123****90", taxOffice: "Deneme VD" },
        { clientId: "muvekkil-2", type: "PERSON", name: "Sentetik Kişi", identityNo: "" },
      ],
      debtors: [],
    });
    for (const fn of [api.downloadTakipTalebiWord, api.downloadTakipTalebiPdf, api.downloadTakipTalebiXml]) {
      const veri = vi.mocked(fn).mock.calls[0][0] as any;
      expect(veri.creditors.map((c: any) => [c.clientId, c.identityNo, c.taxNo])).toEqual([["muvekkil-1", "", ""], ["muvekkil-2", "", ""]]);
      expect(JSON.stringify(veri)).not.toContain("****");
    }
    expect(screen.getByTestId("taslak-belge-sunucu-kimlik-notu").textContent).toContain("Sentetik Kurum, Sentetik Kişi");
    expect(screen.queryByTestId("taslak-belge-maskeli-kimlik-notu")).toBeNull();
  });
});

/** Owner kararı 27.12.2026, soru 33 (A): tam numara için önce dosya seçilir; listeyi ve asıl kararı sunucu verir. */
describe("Soru 33 (A) — kimlik numarası için dosya seçimi", () => {
  const kayitli = [{ clientId: "muvekkil-1", type: "PERSON", name: "Sentetik Kişi", identityNo: "100****46" }];
  const dosyalar = (...cases: Array<[string, string]>) =>
    vi.mocked(api.getClientCases).mockResolvedValue({ cases: cases.map(([id, fileNumber]) => ({ id, fileNumber })), total: cases.length, page: 1, limit: 100 } as never);

  it("yalnız görevli olunan dosyalar istenir; kendiliğinden seçilmez, seçilmeden belgeye dosya gitmez", async () => {
    dosyalar(["dosya-1", "2026/1"], ["dosya-2", "2026/2"]);
    await ciktilar({ creditors: kayitli, debtors: [] });
    expect(api.getClientCases).toHaveBeenCalledWith("muvekkil-1", { assigned: true, limit: 100, page: 1 });
    expect(await screen.findByLabelText("Kimlik numarası için dosya")).toHaveValue("");
    for (const fn of [api.downloadTakipTalebiWord, api.downloadTakipTalebiPdf, api.downloadTakipTalebiXml]) {
      expect(vi.mocked(fn).mock.calls[0][0]).not.toHaveProperty("identityCaseId");
    }
  });

  it("seçilen dosya üç çıktıda da sunucuya gider", async () => {
    dosyalar(["dosya-1", "2026/1"], ["dosya-2", "2026/2"]);
    render(
      <ProfessionalClaimItemForm caseType="GENEL_ICRA" currency="TRY" takipTuruCode="ILAMSIZ_GENEL" takipTarihi="2026-10-01"
        hesapTarihi="2026-10-01" borcluSayisi={1} caseDebtors={BOS} initialItems={KALEMLER} creditors={kayitli as never} debtors={[]} />,
    );
    fireEvent.change(await screen.findByLabelText("Kimlik numarası için dosya", {}, { timeout: 4000 }), { target: { value: "dosya-2" } });
    fireEvent.click(screen.getByRole("button", { name: "Word" }));
    fireEvent.click(screen.getByTestId("taslak-belge-pdf"));
    fireEvent.click(screen.getByTestId("taslak-belge-xml"));
    await waitFor(() => expect(api.downloadTakipTalebiXml).toHaveBeenCalledTimes(1));
    for (const fn of [api.downloadTakipTalebiWord, api.downloadTakipTalebiPdf, api.downloadTakipTalebiXml]) {
      expect(vi.mocked(fn).mock.calls[0][0]).toHaveProperty("identityCaseId", "dosya-2");
    }
  });

  it("görevli dosya yoksa ya da liste okunamazsa seçim yerine sonuç yazar; belge yine indirilebilir", async () => {
    vi.mocked(api.getClientCases).mockRejectedValue(new Error("404"));
    await ciktilar({ creditors: kayitli, debtors: [] });
    expect((await screen.findByTestId("taslak-belge-kimlik-dosyasi-yok")).textContent).toContain("numarası boş kalır");
    expect(screen.queryByLabelText("Kimlik numarası için dosya")).toBeNull();
  });

  it("kayıtlı müvekkil yoksa dosya sorulmaz", async () => {
    await ciktilar({ creditors: [{ type: "PERSON", name: "Yeni Kişi", identityNo: TCKN }], debtors: [] });
    expect(api.getClientCases).not.toHaveBeenCalled();
    expect(screen.queryByTestId("taslak-belge-kimlik-dosyasi-yok")).toBeNull();
  });
});

describe("FINAL-R04 — borçlu adresi taslak belgede sessizce boş kalmaz", () => {
  const adresler = async (debtors: any[]) => {
    await ciktilar({ creditors: [], debtors });
    return [api.downloadTakipTalebiWord, api.downloadTakipTalebiPdf, api.downloadTakipTalebiXml].map((fn) =>
      (vi.mocked(fn).mock.calls[0][0] as any).debtors.map((d: any) => [d.name, d.address, d.city, d.district]));
  };

  it("adres, il ve ilçe üç çıktıda da yazılır; not görünmez", async () => {
    const sonuc = await adresler([{ type: "INDIVIDUAL", name: "Borçlu Kişi", address: "Sentetik Sokak 2", city: "Ankara", district: "Çankaya" }]);
    for (const cikti of sonuc) expect(cikti).toEqual([["Borçlu Kişi", "Sentetik Sokak 2", "Ankara", "Çankaya"]]);
    expect(screen.queryByTestId("taslak-belge-borclu-notu")).toBeNull();
  });

  it("kayıtlı adres açılışta gelecekse Word ve PDF bunu yazar, XML'e not yazılmaz; ekran nedeni söyler", async () => {
    const [word, pdf, xml] = await adresler([{ type: "INDIVIDUAL", name: "Yazılan Ad", address: "", addressNotice: "(Kayıtlı adres dosya açılınca gelir)" }]);
    expect(word).toEqual([["Yazılan Ad", "(Kayıtlı adres dosya açılınca gelir)", "", ""]]);
    expect(pdf).toEqual(word);
    expect(xml).toEqual([["Yazılan Ad", "", "", ""]]);
    const not = screen.getByTestId("taslak-belge-borclu-notu").textContent!;
    expect(not).toContain("Yazılan Ad");
    expect(not).toContain("dosya açılınca kayıttan gelir");
  });

  it("adresi olmayan borçlu ekranda adıyla söylenir", async () => {
    await adresler([{ type: "INDIVIDUAL", name: "Adressiz Borçlu" }]);
    expect(screen.getByTestId("taslak-belge-borclu-notu").textContent).toContain("Adresi olmayan borçlu: Adressiz Borçlu");
  });

  it("kayıtlı adresi olup hiçbiri kullanılamayan borçluya 'adresi olmayan' denmez; neden ve yapılacak iş söylenir", async () => {
    await adresler([{ type: "INDIVIDUAL", name: "Kullanılamayan Borçlu", address: "", noUsableAddress: true }]);
    const not = screen.getByTestId("taslak-belge-borclu-notu").textContent!;
    expect(not).toContain("Kayıtlı adresleri kendiliğinden kullanılamayan borçlu: Kullanılamayan Borçlu");
    expect(not).toContain("Borçlu adımında adres seçin");
    expect(not).not.toContain("Adresi olmayan borçlu");
  });
});

/** Soru 6-A (owner kararı 27.12.2026): ekran oran göndermez; oranı yalnız sunucu, doğrulanmış kaynaktan yazar. */
describe("6-A — taslak belgede faiz bilgisi", () => {
  const faizBilgisi = async (onceki: string, sonraki: string) => {
    render(
      <ProfessionalClaimItemForm caseType="GENEL_ICRA" currency="TRY" takipTuruCode="ILAMSIZ_GENEL" takipTarihi="2026-10-01"
        hesapTarihi="2026-10-01" borcluSayisi={1} caseDebtors={BOS} creditors={[]} debtors={[]}
        initialItems={KALEMLER} />,
    );
    await screen.findByText("SON BORÇ", {}, { timeout: 4000 });
    // Form faiz türünü açılışta kendi belirler; kullanıcı iki alanı ayrı ayrı seçer.
    const secimler = screen.getAllByRole("combobox").filter((el) => el.querySelector('option[value="YOK"]'));
    expect(secimler).toHaveLength(2);
    fireEvent.change(secimler[0], { target: { value: onceki } });
    fireEvent.change(secimler[1], { target: { value: sonraki } });
    await screen.findByText("SON BORÇ", {}, { timeout: 4000 });
    fireEvent.click(screen.getByRole("button", { name: "Word" }));
    fireEvent.click(screen.getByTestId("taslak-belge-pdf"));
    fireEvent.click(screen.getByTestId("taslak-belge-xml"));
    await waitFor(() => expect(api.downloadTakipTalebiXml).toHaveBeenCalledTimes(1));
    return [api.downloadTakipTalebiWord, api.downloadTakipTalebiPdf, api.downloadTakipTalebiXml].map((fn) => (vi.mocked(fn).mock.calls[0][0] as any).interestInfo);
  };

  // Cümle yalnız takip gününden sonraki faizi ister: sonrası YOK ise istek yoktur, takip öncesi faiz tutar olarak kalır
  it.each([["YASAL", "YASAL", "LEGAL_3095"], ["YOK", "YASAL", "LEGAL_3095"], ["YASAL", "YOK", "NO_INTEREST"], ["YOK", "YOK", "NO_INTEREST"]])(
    "takipten önce %s, sonra %s: üç çıktı da aynı bilgiyi taşır, oran yok",
    async (onceki, sonraki, type) => {
      for (const bilgi of await faizBilgisi(onceki, sonraki)) expect(bilgi).toEqual({ type });
    },
  );

  it("sunucu belgeyi üretmezse nedeni aynen gösterilir", async () => {
    const neden = "Bu belgeye yazılacak faiz oranı henüz doğrulanmadığı için belge üretilmedi.";
    vi.mocked(api.downloadTakipTalebiPdf).mockRejectedValue(new Error(neden));
    const uyari = vi.spyOn(window, "alert").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    await faizBilgisi("YASAL", "YASAL");
    await waitFor(() => expect(uyari).toHaveBeenCalledWith(expect.stringContaining(neden)));
  });
});
