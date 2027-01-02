/**
 * Taslak ekranının Word, PDF ve XML düğmeleri AYNI alacak kalemlerini ve toplamları gönderir. Beklenen gövdeler ortak
 * dosyadadır: API kabul testi (faiz-orani-tek-kaynak) aynı gövdeleri gerçek uçlara gönderir; ekran değişirse burası kırılır.
 * Form gerçektir; yalnız ağ katmanı taklittir. Veri sentetiktir.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ProfessionalClaimItemForm } from "../ProfessionalClaimItemForm";
import { apiClient } from "@/lib/api/client";
import { api } from "@/lib/api";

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

const GOVDELER = JSON.parse(
  readFileSync(resolve(process.cwd(), "../api/src/modules/template-engine/__tests__/fixtures/web-taslak-govdeleri.json"), "utf8"),
);
const BOS: never[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.getToken).mockReturnValue("jeton");
  vi.mocked(apiClient.post).mockImplementation((async (url: string, body: any) => url === "/fee-engine/preview"
    ? { data: { success: true, cached: false, data: { estimatedFees: 1431.1, estimatedAttorneyFee: 11000, tariffYear: 2026, breakdown: { basvurmaHarci: 738.5, vekaletHarci: 105, pesinHarc: 120, dosyaGideri: 50, tebligatGideri: 252, vekaletPulu: 165.6 } } } }
    : { data: { success: true, cached: false, data: { estimatedInterest: 10, currentRate: 24, days: 10, interestType: body.interestType } } }) as any);
  for (const fn of [api.downloadTakipTalebiWord, api.downloadTakipTalebiPdf, api.downloadTakipTalebiXml]) vi.mocked(fn).mockResolvedValue(new Blob(["x"]));
  globalThis.URL.createObjectURL = vi.fn(() => "blob:x");
  globalThis.URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function govdeler(kalemTuru: string, caseType: string) {
  const kalemler = [{
    id: "kalem-1", kalemTuru, toplamTutar: 1000, bakiyeTutar: 1000, currency: "TRY", vadeTarihi: "2026-08-05",
    takipOncesiFaiz: "YASAL", takipSonrasiFaiz: "YASAL", faizOrani: null, faizsizGerekce: "", hesaplanmisFaiz: false, aciklama: "",
    // S41: dayanaklı ibraz günü yazılmamış çekte faiz ve taslak belge durur
    ...(kalemTuru === "CEK" ? { cekBilgileri: { ibrazTarihi: "2026-08-05", ibrazDayanagi: "Sentetik banka şerhi", cekSeriNo: "CK-1" } } : {}),
    // S25: komisyon yalnız istenirse belgeye girer
    ...(kalemTuru === "SENET" ? { kambiyoKomisyonu: true } : {}),
  }];
  render(
    <ProfessionalClaimItemForm caseType={caseType} currency="TRY" takipTuruCode="ILAMSIZ_GENEL" takipTarihi="2026-08-15"
      hesapTarihi="2026-08-15" borcluSayisi={1} caseDebtors={BOS} initialItems={kalemler}
      creditors={[{ type: "INDIVIDUAL", name: "Sentetik Alacaklı" }]}
      debtors={[{ type: "COMPANY", name: "Sentetik Borçlu A.Ş." }]}
      lawyers={[{ name: "Sentetik Vekil", barNumber: "1", barCity: "Ankara" }]} />,
  );
  await screen.findByText("SON BORÇ", {}, { timeout: 4000 });
  fireEvent.click(screen.getByRole("button", { name: "Word" }));
  fireEvent.click(screen.getByTestId("taslak-belge-pdf"));
  expect(screen.getByTestId("taslak-belge-xml").title).toBe("XML (UYAP dosyası değildir)");
  fireEvent.click(screen.getByTestId("taslak-belge-xml"));
  await waitFor(() => expect(api.downloadTakipTalebiXml).toHaveBeenCalledTimes(1));
  const [word, pdf, xml] = [api.downloadTakipTalebiWord, api.downloadTakipTalebiPdf, api.downloadTakipTalebiXml].map((fn) => vi.mocked(fn).mock.calls[0][0] as any);
  return { word, pdf, xml };
}

describe("taslak belge — üç düğme tek gövde", () => {
  it.each([["SENET", "KAMBIYO_SENET"], ["KREDI", "ILAMSIZ"]])("%s: Word, PDF ve XML aynı kalemleri ve toplamları gönderir", async (kalemTuru, caseType) => {
    const { word, pdf, xml } = await govdeler(kalemTuru, caseType);
    for (const govde of [pdf, xml]) {
      expect({ claimItems: govde.claimItems, totals: govde.totals }).toEqual({ claimItems: word.claimItems, totals: word.totals });
    }
    expect(word.claimItems.filter((k: any) => k.type === "INTEREST").map((k: any) => k.amount)).toEqual([10]);
    expect(word.totals.total).toBe(word.claimItems.reduce((t: number, k: any) => t + k.amount, 0));
    // API kabul testinin gönderdiği gövdelerle birebir aynı (JSON'a yazıldığı hâliyle)
    expect(JSON.parse(JSON.stringify({ word, pdf, xml }))).toEqual(GOVDELER[kalemTuru]);
  });

  it.each([["ISLEMIS_FAIZ", "INTEREST"], ["VEKALET_UCRETI", "VEKALET_UCRETI"]])("%s kalemi asıl alacak diye gitmez; kendi türü ve kovasıyla yazılır", async (kalemTuru, tur) => {
    const { word, pdf, xml } = await govdeler(kalemTuru, "ILAMSIZ");
    for (const govde of [word, pdf, xml]) {
      expect(govde.claimItems[0]).toMatchObject({ type: tur, amount: 1000 });
      expect(govde.totals.principal).toBe(0);
    }
  });

  it("CEK: sunucunun tazminat hesabının girdisi üç gövdede de aynıdır", async () => {
    const { word, pdf, xml } = await govdeler("CEK", "KAMBIYO_CEK");
    expect(word.cekFormationPreview).toBeTruthy();
    expect(pdf.cekFormationPreview).toEqual(word.cekFormationPreview);
    expect(xml.cekFormationPreview).toEqual(word.cekFormationPreview);
  });
});
