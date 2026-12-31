import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { CasePledgeCard } from "../CasePledgeCard";

vi.mock("@/lib/api", () => ({ api: { getCollateralsByCase: vi.fn(), createPledge: vi.fn(), updatePledge: vi.fn() } }));
const mocked = api as unknown as Record<"getCollateralsByCase" | "createPledge" | "updatePledge", ReturnType<typeof vi.fn>>;

const ac = () => fireEvent.click(screen.getByRole("button", { name: /Rehin ve ipotek bilgisi/ }));
const yaz = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const kayit = (over = {}) => ({
  id: "k1", caseId: "c1", collateralType: "IPOTEK", description: "Sentetik taşınmaz", currency: "TRY", createdAt: "2026-01-01", registrationDate: "2025-01-05T00:00:00.000Z",
  mortgageDeedNature: "KREDI_HESAP_OZETI", accountStatementServedAt: "2026-01-10T00:00:00.000Z", ownerStatus: "UCUNCU_KISI_REHIN_VERDI", ownerName: "Sentetik Malik", ownerAddress: "Sentetik Sokak 3", ...over,
});

/** S45-A (owner 31.12.2026) — rehnedilen, ipoteğin niteliği ve üçüncü kişi malik dosya sayfasından girilir. */
describe("Rehin ve ipotek kartı", () => {
  beforeEach(() => vi.resetAllMocks());
  afterEach(() => cleanup());

  it("dosya sayfasına bağlıdır ve bilgiyi yalnız bölüm açılınca okur", async () => {
    expect(readFileSync(resolve(process.cwd(), "src/app/(dashboard)/cases/[id]/page.tsx"), "utf8")).toContain("<CasePledgeCard caseId={caseData.id} />");
    mocked.getCollateralsByCase.mockResolvedValue([]);
    render(<CasePledgeCard caseId="c1" />);
    expect(mocked.getCollateralsByCase).not.toHaveBeenCalled();
    ac();
    expect(await screen.findByText("Kayıtlı rehin ya da ipotek yok.")).toBeTruthy();
  });

  it("okunamazsa ekleme formu açılmaz; yeniden denenebilir", async () => {
    mocked.getCollateralsByCase.mockRejectedValueOnce(new Error("x")).mockResolvedValue([]);
    render(<CasePledgeCard caseId="c1" />);
    ac();
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Rehin ya da ipotek ekle" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Tekrar dene" }));
    expect(await screen.findByRole("button", { name: "Rehin ya da ipotek ekle" })).toBeTruthy();
  });

  it("ipotekte nitelik, tebliğ günü ve üçüncü kişi malik zorunludur; seçilen değerler gönderilir", async () => {
    mocked.getCollateralsByCase.mockResolvedValue([]);
    render(<CasePledgeCard caseId="c1" />);
    ac();
    fireEvent.click(await screen.findByRole("button", { name: "Rehin ya da ipotek ekle" }));
    expect(screen.queryByLabelText("Hesap özeti ya da ihtarın noterden tebliğ günü *")).toBeNull();
    expect(screen.queryByLabelText("Malikin adı *")).toBeNull();
    yaz("Rehnedilen *", "Sentetik taşınmaz");
    yaz("İpotek belgesinin tarihi *", "2025-01-05");
    yaz("Akit tablosunun niteliği *", "KREDI_HESAP_OZETI");
    yaz("Rehnedilenin maliki *", "MULKIYET_UCUNCU_KISIYE_GECTI");
    expect(screen.getByRole("note")).toHaveTextContent("m. 150/c");
    for (const label of ["Akit tablosunun niteliği *", "Rehnedilenin maliki *", "Hesap özeti ya da ihtarın noterden tebliğ günü *", "Malikin adı *", "Malikin adresi *"]) expect(screen.getByLabelText(label)).toBeRequired();
    yaz("Hesap özeti ya da ihtarın noterden tebliğ günü *", "2026-01-10");
    yaz("Malikin adı *", "Sentetik Malik");
    yaz("Malikin adresi *", "Sentetik Sokak 3");
    fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));
    await waitFor(() => expect(mocked.createPledge).toHaveBeenCalledWith("c1", expect.objectContaining({
      collateralType: "IPOTEK", description: "Sentetik taşınmaz", registrationDate: "2025-01-05", mortgageDeedNature: "KREDI_HESAP_OZETI", accountStatementServedAt: "2026-01-10",
      ownerStatus: "MULKIYET_UCUNCU_KISIYE_GECTI", ownerName: "Sentetik Malik", ownerAddress: "Sentetik Sokak 3",
    })));
  });

  it("kayıt görünür; malik borçluya çevrilince üçüncü kişi bilgisi, nitelik değişince tebliğ günü gönderilmez", async () => {
    mocked.getCollateralsByCase.mockResolvedValue([kayit()]);
    render(<CasePledgeCard caseId="c1" />);
    ac();
    expect(await screen.findByText(/icra emri \(İİK m\. 150\/ı\)/)).toBeTruthy();
    expect(screen.getByText("Malik: Rehni veren üçüncü kişi, Sentetik Malik, Sentetik Sokak 3")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Düzenle" }));
    expect(screen.getByLabelText("Hesap özeti ya da ihtarın noterden tebliğ günü *")).toHaveValue("2026-01-10");
    yaz("Akit tablosunun niteliği *", "DIGER");
    yaz("Rehnedilenin maliki *", "BORCLU");
    fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));
    await waitFor(() => expect(mocked.updatePledge).toHaveBeenCalledWith("k1", expect.objectContaining({ mortgageDeedNature: "DIGER", accountStatementServedAt: "", ownerStatus: "BORCLU", ownerName: "", ownerAddress: "" })));
  });

  it("nitelik ve malik seçilmemiş eski kayıtta belgenin üretilmeyeceği yazılır; kayıt hatasında form açık kalır", async () => {
    mocked.getCollateralsByCase.mockResolvedValue([kayit({ mortgageDeedNature: null, accountStatementServedAt: null, ownerStatus: null, ownerName: null })]);
    mocked.updatePledge.mockRejectedValue(new Error("x"));
    render(<CasePledgeCard caseId="c1" />);
    ac();
    expect(await screen.findByText(/niteliği seçilmemiş; ödeme emri ve icra emri üretilmez/)).toBeTruthy();
    expect(screen.getByText(/maliki seçilmemiş; belge üretilmez/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Düzenle" }));
    yaz("Akit tablosunun niteliği *", "DIGER");
    yaz("Rehnedilenin maliki *", "BORCLU");
    fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByLabelText("Akit tablosunun niteliği *")).toHaveValue("DIGER");
  });
});
