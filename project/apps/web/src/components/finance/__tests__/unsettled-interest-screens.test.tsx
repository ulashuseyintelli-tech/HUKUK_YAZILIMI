/**
 * Owner kararı 27.12.2026, soru 19-A — işlemiş faizi yazılmamış dosya: hesap özeti ve alacak sorumluluğu ekranları kalan rakamını kesin
 * göstermez, nedenini yazar; kapatma isteği avukat onayına gittiğinde ekran nedenini söyler. Tutarlar sentetiktir.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

const useCaseCalculation = vi.fn();
const apiMock = vi.hoisted(() => ({ get: vi.fn(), getCaseClaimLiability: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: apiMock }));
vi.mock("@/hooks/useCaseCalculation", async (original) => ({
  ...(await original<typeof import("@/hooks/useCaseCalculation")>()),
  useCaseCalculation: (...a: unknown[]) => useCaseCalculation(...a),
}));
vi.mock("@/hooks/useBalanceShadowDiff", () => ({ useBalanceShadowDiff: () => ({ data: null, loading: false, error: null, refetch: vi.fn() }) }));

import { ClaimItemPanel } from "../../claim-item/ClaimItemPanel";
import { statusApprovalPendingMessage } from "@/lib/guarded-edge";
import { HesapOzetiPanel } from "../HesapOzetiPanel";

const hesap = {
  caseId: "case-1", hesapTarihi: "2026-06-24", takipTarihi: "2026-06-01", kalemTuru: "ASIL_ALACAK", asilAlacak: 10000, tazminat: 0, komisyon: 0,
  takipOncesiFaiz: 0, takipTutari: 10000, basvurmaHarci: 0, vekaletHarci: 0, pesinHarc: 0, dosyaGideri: 0, tebligatGideri: 0, vekaletPulu: 0,
  icraMasraflari: 0, pesinHarcDahilTahsilHarci: 0, pesinHarcHaricTahsilHarci: 0, vekaletUcreti: 0, takipSonrasiFaiz: 0, toplamBorc: 10000,
  sonBorc: 10000, toplamTahsilat: 777.43, mahsupDetaylari: [], faizSegmentleri: { takipOncesi: [], takipSonrasi: [] }, tahsilOranlari: [],
};
const showSummary = (extra: object) => {
  useCaseCalculation.mockReturnValue({ data: { ...hesap, ...extra }, loading: false, error: null, refetch: vi.fn() });
  render(<HesapOzetiPanel caseId="case-1" />);
};

beforeEach(() => vi.clearAllMocks());
afterEach(() => cleanup());

describe("19-A: işlemiş faizi yazılmamış dosyanın ekranları", () => {
  it("hesap özeti: ayrım doğrulanamadıysa kalan borç rakamı yok, neden yazılı", () => {
    showSummary({ tahsilatAyrimiDogrulandi: false, kalanBorc: null, kalanAnapara: null });
    expect(screen.getByTestId("hesap-deger-kalanBorc")).toHaveTextContent("doğrulanamadı");
    expect(screen.getByTestId("hesap-ayrim-dogrulanamadi")).toHaveTextContent("alacak kalemini avukat ekler");
  });

  it("hesap özeti: ayrım doğrulandıysa kalan borç bugünkü gibi yazılır", () => {
    showSummary({ tahsilatAyrimiDogrulandi: true, kalanBorc: 9222.57, kalanAnapara: 10000 });
    expect(screen.getByTestId("hesap-deger-kalanBorc")).toHaveTextContent("9.222,57");
    expect(screen.queryByTestId("hesap-ayrim-dogrulanamadi")).toBeNull();
  });

  it("alacak kalemleri: sorumluluk etiketi kalır, sunucunun uyarısı görünür", async () => {
    const totals = { principal: 10000, preInterest: 0, postInterest: 0, totalInterest: 0, expense: 0, fee: 0, attorneyFee: 0, penalty: 0, tax: 0, other: 0, grandTotal: 10000 };
    const item = { id: "k1", itemType: "PRINCIPAL", amount: 10000, currency: "TRY", description: "Sentetik", status: "ACTIVE", isCalculated: false };
    apiMock.get.mockImplementation((url: string) =>
      Promise.resolve({ data: { data: url.endsWith("/summary") ? { caseId: "case-1", currency: "TRY", items: [], totals, calculationDate: "2026-03-01T00:00:00.000Z" } : [item] } }));
    apiMock.getCaseClaimLiability.mockResolvedValue({
      kalemler: [{ claimItemId: "k1", sorumlulukTuru: "BELIRLENMEDI", uzlasiyor: true, tahsilEdilen: null, ortakKalan: null, atifsizMahsup: null, engeller: [], taraflar: [] }],
      borclular: [], dosyaKalani: [], secimYazmaAcik: false, aciklamalar: {}, mahsupDogrulanamadi: true, mahsupNotu: "Sunucu uyarısı: ayrım doğrulanamadı.",
    });
    render(<ClaimItemPanel caseId="case-1" />);
    expect(await screen.findByTestId("claim-liability-split-unverified")).toHaveTextContent("Sunucu uyarısı: ayrım doğrulanamadı.");
    expect(screen.getByTestId("claim-item-liability-k1")).toHaveTextContent("Belirlenmedi");
  });

  it("kapatma isteği onaya gidince ekran nedeni de söyler", () => {
    const text = statusApprovalPendingMessage({ actionCode: "FINANCIAL_CASE_CLOSE", reasonCode: "CASE_CLOSE_INTEREST_UNSETTLED", message: "Dosyada işlemiş faiz yazılmamış." });
    expect(text).toBe("Statü değişmedi: değişiklik avukat onayına gönderildi. Dosyada işlemiş faiz yazılmamış.");
  });

  it("mali izni eksik kişinin kapatma isteği: ekran sunucunun yansız nedenini yazar", () => {
    const text = statusApprovalPendingMessage({ actionCode: "FINANCIAL_CASE_CLOSE", reasonCode: "CASE_CLOSE_FINANCE_SCOPE_REVIEW", message: "Kapanış avukat onayı ister." });
    expect(text).toBe("Statü değişmedi: değişiklik avukat onayına gönderildi. Kapanış avukat onayı ister.");
  });
});
