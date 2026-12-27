/** Hesap motoru durduğunda sunucu tutarı boş, nedeni dolu gönderir. Ekran boş tutarı 0,00 yazmaz; nedeni gösterir. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { CaseCalculationResult } from "@/hooks/useCaseCalculation";

const previewCasePayment = vi.fn();
vi.mock("@/lib/api", () => ({ api: { previewCasePayment: (...a: unknown[]) => previewCasePayment(...a), createCollection: vi.fn(), updateCollection: vi.fn(), cancelCollection: vi.fn() } }));
vi.mock("@/lib/api/client", () => ({ apiClient: { get: vi.fn() } }));

import { apiClient } from "@/lib/api/client";
import { clientAccountingApi } from "@/lib/api/client-accounting";
import { CollectionModal } from "../CollectionModal";
import { HesapOzetiPanel } from "../HesapOzetiPanel";

const get = vi.mocked(apiClient.get);
const NEDEN = "Faiz hesaplanamadı: Asıl alacak: faiz türü seçilmemiş; avukatın seçmesi gerekiyor.";

async function onizle(balanceImpact: object, warnings: string[]) {
  previewCasePayment.mockResolvedValue({
    nonPersistent: true, caseId: "c", input: { amount: 500, currency: "TRY", caseDebtorId: null },
    acceptance: { wouldAccept: true, blockingReasons: [], warnings }, balanceImpact,
    distributionPreview: { status: "BLOCKED", source: "UNKNOWN", requiresClientSelection: false, lines: [] },
  });
  render(<CollectionModal isOpen onClose={vi.fn()} caseId="c" onSuccess={vi.fn()} />);
  fireEvent.change(screen.getByPlaceholderText("0.00"), { target: { value: "500" } });
  fireEvent.click(screen.getByRole("button", { name: /Önizle/ }));
  await screen.findByText("Mevcut kalan");
}
const kutu = (ad: string) => screen.getByText(ad).nextElementSibling!.textContent;

describe("hesaplanamayan tutar sıfır gösterilmez", () => {
  beforeEach(() => { previewCasePayment.mockReset(); get.mockReset(); });

  it("ödeme ön izlemesi: kalan borç yoksa 'hesaplanamadı' ve neden; yedek hesap yapıldığı söylenmez", async () => {
    await onizle({ currentOutstandingAmount: null, paymentAmount: 500, appliedAmount: null, overpaymentAmount: null, projectedOutstandingAmount: null, unavailableReason: NEDEN }, ["CURRENT_BALANCE_UNAVAILABLE"]);
    expect(["Mevcut kalan", "Uygulanacak", "Tahmini kalan"].map(kutu)).toEqual(["hesaplanamadı", "hesaplanamadı", "hesaplanamadı"]);
    expect(kutu("Ödeme tutarı")).toBe("500,00 TRY");
    expect(screen.getByText(NEDEN)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/yedek/);
    expect(screen.queryByText(/Fazla ödeme:/)).toBeNull();
  });

  it("ödeme ön izlemesi: gerçek sıfır 0,00 olarak kalır", async () => {
    await onizle({ currentOutstandingAmount: 0, paymentAmount: 500, appliedAmount: 0, overpaymentAmount: 500, projectedOutstandingAmount: 0 }, []);
    expect(["Mevcut kalan", "Uygulanacak", "Tahmini kalan"].map(kutu)).toEqual(["0,00 TRY", "0,00 TRY", "0,00 TRY"]);
    expect(screen.getByText(/Fazla ödeme: 500,00/)).toBeTruthy();
  });

  it("hesap özetinin düz alanları: boş toplam ve kalan 'hesaplanamadı'; faiz matrahı sıfıra inmiş görünmez", async () => {
    get.mockResolvedValue({ data: {
      caseId: "c", hesapTarihi: "2026-12-28", takipTarihi: "2026-09-01", kalemTuru: "ASIL_ALACAK", asilAlacak: 20000, tazminat: 0, komisyon: 0, takipOncesiFaiz: null, takipTutari: null,
      basvurmaHarci: 1, vekaletHarci: 1, pesinHarc: 1, dosyaGideri: 1, tebligatGideri: 1, vekaletPulu: 1, icraMasraflari: 6, pesinHarcDahilTahsilHarci: 1, pesinHarcHaricTahsilHarci: 1, vekaletUcreti: 9,
      takipSonrasiFaiz: null, toplamBorc: null, sonBorc: null, toplamTahsilat: 500, kalanBorc: null, kalanAnapara: null, hesaplanamamaNedeni: NEDEN,
      mahsupDetaylari: [{ tarih: "2026-10-01", tahsilatTutar: 500, mahsupMasraf: 0, mahsupVekalet: 0, mahsupTakipOncesiFaiz: 0, mahsupFaiz: 0, mahsupAnapara: 500, kalanAnapara: 19500 }],
      faizSegmentleri: { takipOncesi: [], takipSonrasi: [] }, tahsilOranlari: [{ oran: 0, label: "0", tutar: null }],
    } satisfies CaseCalculationResult } as never);
    render(<HesapOzetiPanel caseId="c" />);
    for (const alan of ["takipTutari", "toplamBorc", "sonBorc", "kalanBorc"]) expect((await screen.findByTestId(`hesap-deger-${alan}`)).textContent).toBe("hesaplanamadı");
    expect(screen.getByText("%0").nextElementSibling!.textContent).toBe("hesaplanamadı");
    expect(screen.queryByText(/Faiz Matrahı/)).toBeNull();
    expect(screen.getByText(NEDEN)).toBeTruthy();
  });

  it("borçlu tahsilatı okunamadıysa sıfır dönmez, hata verir", async () => {
    get.mockResolvedValue({ data: {} } as never);
    await expect(clientAccountingApi.getDebtorCollectionTotal("c")).rejects.toThrow("Borçlu tahsilatı okunamadı");
    get.mockResolvedValue({ data: { toplamTahsilat: 0 } } as never);
    await expect(clientAccountingApi.getDebtorCollectionTotal("c")).resolves.toBe(0);
  });
});
