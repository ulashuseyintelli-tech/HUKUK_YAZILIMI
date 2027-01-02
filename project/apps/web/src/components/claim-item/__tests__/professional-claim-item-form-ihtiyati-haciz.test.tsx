/**
 * YR-2 (talimat tercihi 26.12.2026, kesin onay ayrıca alınacak): kalem formunda girilen ihtiyati haciz bilgisi hiçbir
 * yere kaydedilmiyordu. Bölüm kapalıdır; kullanıcıya kaydın bu ekrandan yapılmadığı söylenir. Değerler sentetiktir.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { ProfessionalClaimItemForm } from "../ProfessionalClaimItemForm";
import { apiClient } from "@/lib/api/client";

vi.mock("@/lib/api/client", () => ({ apiClient: { get: vi.fn(), post: vi.fn() } }));
vi.mock("@/lib/api", () => ({ api: { post: vi.fn(), previewCekFormation: vi.fn(), getToken: vi.fn(() => "jeton") } }));

const KALEM = {
  id: "kalem-1", kalemTuru: "ASIL_ALACAK", toplamTutar: 10000, bakiyeTutar: 10000, currency: "TRY", vadeTarihi: "2026-08-01",
  takipOncesiFaiz: "YASAL", takipSonrasiFaiz: "YASAL", faizOrani: null, faizsizGerekce: "", hesaplanmisFaiz: false, aciklama: "",
};
const BORCLULAR: never[] = [];
const goster = () =>
  render(
    <ProfessionalClaimItemForm
      caseType="GENEL_ICRA" currency="TRY" takipTuruCode="ILAMLI_PARA" takipTarihi="2026-10-01" hesapTarihi="2026-11-01"
      borcluSayisi={1} caseDebtors={BORCLULAR} initialItems={[KALEM]}
    />,
  );

const masraf = {
  estimatedFees: 0, estimatedAttorneyFee: 0, tariffYear: 2026,
  breakdown: { basvurmaHarci: 0, vekaletHarci: 0, pesinHarc: 0, dosyaGideri: 0, tebligatGideri: 0, vekaletPulu: 0 },
};

beforeEach(() => {
  (apiClient.post as unknown as ReturnType<typeof vi.fn>).mockImplementation(async (url: string) =>
    url === "/fee-engine/preview"
      ? { data: { success: true, data: masraf, cached: false } }
      : { data: { success: true, data: { estimatedInterest: 0, currentRate: 24, days: 30, interestType: "YASAL" }, cached: false } },
  );
});
afterEach(cleanup);

describe("kalem formu — ihtiyati haciz bölümü", () => {
  it("bilgi girilecek hiçbir alan yoktur; neden ve ne yapılacağı yazılıdır", async () => {
    const { container } = goster();
    await waitFor(() => expect(screen.getByText("SON BORÇ")).toBeTruthy());
    expect(screen.queryByLabelText(/ihtiyati haciz kararı var/i)).toBeNull();
    const bolum = screen.getByTestId("ihtiyati-haciz-kapali");
    expect(bolum.querySelectorAll("input, select, textarea, button")).toHaveLength(0);
    expect(bolum.textContent).toContain("Bu ekrandan ihtiyati haciz bilgisi kaydedilmez");
    expect(container.textContent).not.toContain("İHTİYATİ HACİZ MASRAFLARI");
  });

  it("formun geri kalanı çalışır: hesap özeti satırları gelir", async () => {
    goster();
    expect(await screen.findByText("SON BORÇ", {}, { timeout: 4000 })).toBeTruthy();
  });
});
