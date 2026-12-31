/** S41 — çekin ibraz günü boş gelir, vadeden kopyalanmaz; dayanaklı gün yazılmadan faiz istenmez ve nedeni görünür. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ProfessionalClaimItemForm } from "../ProfessionalClaimItemForm";
import { apiClient } from "@/lib/api/client";

vi.mock("@/lib/api/client", () => ({ apiClient: { get: vi.fn(), post: vi.fn() } }));
vi.mock("@/lib/api", () => ({ api: { post: vi.fn(), previewCekFormation: vi.fn().mockResolvedValue({ durum: "EKSIK", aciklama: "karşılıksız bilgisi yok" }), getToken: vi.fn(() => "jeton") } }));

const post = apiClient.post as unknown as ReturnType<typeof vi.fn>;
const SABIT: never[] = [];
let faizIstekleri: Array<Record<string, unknown>>;
const kalem = (cekBilgileri: Record<string, unknown>) => ({
  id: "k1", kalemTuru: "CEK", toplamTutar: 7777.43, bakiyeTutar: 7777.43, currency: "TRY", vadeTarihi: "2026-08-01",
  takipOncesiFaiz: "TICARI_DEGISEN", takipSonrasiFaiz: "TICARI_DEGISEN", faizOrani: null, faizsizGerekce: "", hesaplanmisFaiz: false, aciklama: "",
  cekBilgileri: { duzenlemeYeri: "", cekSeriNo: "CK-1", hesapNo: "", bankaVeSube: "", cekiImzalayanlar: "", ...cekBilgileri },
});
const goster = (item?: Record<string, unknown>, onItemsChange = vi.fn()) => {
  render(<ProfessionalClaimItemForm caseType="GENEL_ICRA" currency="TRY" takipTuruCode="KAMBIYO_CEK" takipTarihi="2026-09-01" hesapTarihi="2026-10-01" caseDebtors={SABIT} creditors={SABIT} lawyers={SABIT} debtors={SABIT} initialItems={item ? [item] : undefined} onItemsChange={onItemsChange} />);
  return onItemsChange;
};
const gun = () => screen.getByLabelText(/^İbraz günü \(/) as HTMLInputElement;
const dayanak = () => screen.getByLabelText("İbraz gününün dayanağı") as HTMLInputElement;

describe("Çek kalemi — ibraz günü", () => {
  beforeEach(() => {
    faizIstekleri = [];
    post.mockImplementation(async (url: string, body: Record<string, unknown>) => {
      if (url === "/interest-engine/preview") {
        faizIstekleri.push(body);
        return { data: { success: true, data: { estimatedInterest: 77.74, currentRate: 24, days: 1, interestType: body.interestType }, cached: false } };
      }
      return { data: { success: false, error: { code: "X", message: "Masraf yok" }, cached: false } };
    });
  });
  afterEach(cleanup);

  it("yeni çekte boş gelir; vade değişince de boş kalır", async () => {
    goster();
    expect([gun().value, dayanak().value]).toEqual(["", ""]);
    const vade = screen.getAllByDisplayValue(/^\d{4}-\d{2}-\d{2}$/)[0];
    fireEvent.change(vade, { target: { value: "2026-07-15" } });
    await waitFor(() => expect(gun().value).toBe(""));
    expect(screen.getByTestId("cek-ibraz-notu").textContent).toContain("faiz hesaplanmadı");
  });

  it("eski taslaktan gelen, vadeden kopyalanmış dayanaksız gün boşaltılır ve faiz istenmez", async () => {
    goster(kalem({ ibrazTarihi: "2026-08-01" }));
    expect(gun().value).toBe("");
    await screen.findByText("SON BORÇ", {}, { timeout: 4000 });
    expect(faizIstekleri).toEqual([]);
    expect(document.body.textContent).toContain("Takip Öncesi Faiz (Hesaplanamadı)");
  });

  it("gün dayanağıyla yazılınca faiz o günden istenir; dayanak silinirse hesap yeniden durur", async () => {
    goster(kalem({ ibrazTarihi: "2026-08-05", ibrazDayanagi: "" }));
    expect(screen.getByTestId("cek-ibraz-notu").textContent).toContain("dayanağı yazılmamış");
    fireEvent.change(dayanak(), { target: { value: "Sentetik banka şerhi" } });
    await waitFor(() => expect(faizIstekleri.length).toBeGreaterThan(0), { timeout: 4000 });
    expect(faizIstekleri[0].startDate).toBe("2026-08-05");
    fireEvent.change(gun(), { target: { value: "" } });
    expect(gun().value).toBe("");
    expect(screen.getByTestId("cek-ibraz-notu").textContent).toContain("günü boş");
  });
});
