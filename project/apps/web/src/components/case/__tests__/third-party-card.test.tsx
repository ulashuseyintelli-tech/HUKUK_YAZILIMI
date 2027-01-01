import { readFileSync } from "node:fs";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ThirdPartyCard } from "@/components/case/ThirdPartyCard";
import { api } from "@/lib/api";

vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
}));

/** D09-1: 89 ihbarname paneli dosya sayfasından açılır. Kişiler sentetiktir. */
const borclu = (id: string, name: string, lifecycleStatus = "ACTIVE") => ({ id, lifecycleStatus, debtor: { id: `d-${id}`, name } });
const ac = () => fireEvent.click(screen.getByRole("button", { name: /Üçüncü Şahıslar ve Alacak Haczi/ }));

describe("dosya sayfasında 89 ihbarname paneli", () => {
  beforeEach(() => {
    vi.mocked(api.get).mockReset().mockResolvedValue({ data: [] } as never);
  });

  it("dosya sayfası paneli dosyanın borçlularıyla gösterir", () => {
    const page = readFileSync("src/app/(dashboard)/cases/[id]/page.tsx", "utf8");
    expect(page).toContain("<ThirdPartyCard caseId={caseData.id} debtors={caseDebtorLinks} />");
  });

  it("kapalı gelir ve okuma yapmaz; tek borçluda doğrudan o borçlunun kayıtları açılır", async () => {
    render(<ThirdPartyCard caseId="c1" debtors={[borclu("cd-1", "Sentetik Borçlu")]} />);
    expect(api.get).not.toHaveBeenCalled();
    ac();
    expect(await screen.findByText("Henüz üçüncü şahıs eklenmedi")).toBeInTheDocument();
    expect(api.get).toHaveBeenCalledWith("/case-debtors/cd-1/third-parties/with-status");
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("kayıtlı borçlu vekili panele geçer: adres alanı yalnız o borçluda görünür", async () => {
    vi.mocked(api.get).mockResolvedValue({ data: [{ id: "tp-1", type: "BANKA", name: "Sentetik Banka" }] } as never);
    render(<ThirdPartyCard caseId="c1" debtors={[{ ...borclu("cd-1", "Birinci Sentetik"), debtorLawyerName: "Sentetik Vekil" }, borclu("cd-2", "İkinci Sentetik")]} />);
    ac();
    expect(await screen.findByLabelText(/Borçlu vekilinin adresi/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Borçlu"), { target: { value: "cd-2" } });
    expect(await screen.findByText("Sentetik Banka")).toBeInTheDocument();
    expect(screen.queryByLabelText(/Borçlu vekilinin adresi/)).toBeNull();
  });

  it("birden çok borçluda seçilen borçlunun kayıtları okunur; pasif borçlu işaretlidir", async () => {
    render(<ThirdPartyCard caseId="c1" debtors={[borclu("cd-1", "Birinci Sentetik"), borclu("cd-2", "İkinci Sentetik", "PASSIVE")]} />);
    ac();
    const secim = await screen.findByLabelText("Borçlu");
    expect(within(secim).getByRole("option", { name: "İkinci Sentetik (Pasif)" })).toBeInTheDocument();
    fireEvent.change(secim, { target: { value: "cd-2" } });
    await waitFor(() => expect(api.get).toHaveBeenLastCalledWith("/case-debtors/cd-2/third-parties/with-status"));
  });

  it("borçlusu olmayan dosyada nedeni yazar", () => {
    render(<ThirdPartyCard caseId="c1" debtors={[]} />);
    ac();
    expect(screen.getByText(/önce dosyaya borçlu ekleyin/)).toBeInTheDocument();
    expect(api.get).not.toHaveBeenCalled();
  });

  it("kayıtlar okunamazsa 'eklenmedi' yazılmaz; hata ve yeniden deneme görünür", async () => {
    vi.mocked(api.get).mockRejectedValue(new Error("Sunucuya ulaşılamadı"));
    render(<ThirdPartyCard caseId="c1" debtors={[borclu("cd-1", "Sentetik Borçlu")]} />);
    ac();
    expect(await screen.findByRole("alert")).toHaveTextContent("Üçüncü şahıslar okunamadı");
    expect(screen.queryByText("Henüz üçüncü şahıs eklenmedi")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Borçlunun Dosyaları/ }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Dış dosyalar okunamadı"));
    expect(screen.queryByText("Henüz dış dosya eklenmedi")).toBeNull();
    vi.mocked(api.get).mockResolvedValue({ data: [] } as never);
    fireEvent.click(screen.getByRole("button", { name: "Yeniden dene" }));
    expect(await screen.findByText("Henüz dış dosya eklenmedi")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
