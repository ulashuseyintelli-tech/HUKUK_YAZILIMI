/**
 * FINAL R03 F06R03-S9-172 — onay kutusundaki "masraf dağıtım kararı bekleyenler" bölümü: sayı ve satırlar sunucudan gelir, satır
 * dosyaya götürür, karar bu bölümde verilmez.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";

vi.mock("@/lib/api", () => ({ api: { getPendingDistributionDecisions: vi.fn() } }));
vi.mock("@/lib/api/office-approval", () => ({ officeApprovalApi: { getInbox: vi.fn(), getMine: vi.fn(), getDetail: vi.fn() } }));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { id: "onayci-1", tenantId: "buro-1" } }) }));

import { api } from "@/lib/api";
import { officeApprovalApi } from "@/lib/api/office-approval";
import { PendingDistributionDecisions } from "../PendingDistributionDecisions";
import OfficeApprovalsPage from "@/app/(dashboard)/office-approvals/page";

const get = vi.mocked(api.getPendingDistributionDecisions);
const satir = (n: number, extra: object = {}) => ({
  id: `talep-${n}`, caseId: `dosya-${n}`, fileNumber: `HY-${n}`, executionFileNumber: null, clientName: `Sentetik Müvekkil ${n}`,
  totalAmount: "1250.5", currency: "TRY", createdAt: "2026-12-01T09:00:00.000Z", canDecide: true, independentApproverCount: 1, ...extra,
});
const yanit = (items: ReturnType<typeof satir>[], total = items.length, page = 1) => ({ items, total, page, limit: 20 });
const bolum = () => screen.findByRole("region", { name: /Masraf dağıtım kararı bekleyenler/ });

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(officeApprovalApi.getInbox).mockResolvedValue([]);
  vi.mocked(officeApprovalApi.getMine).mockResolvedValue([]);
});

describe("Masraf dağıtım kararı bekleyenler", () => {
  it("toplam sayıyı ve her satırda dosya, müvekkil, tutar ve dosya bağlantısını gösterir; karar düğmesi yok", async () => {
    get.mockResolvedValue(yanit([satir(1), satir(2, { executionFileNumber: "2026/15", currency: "USD" })]));
    render(<PendingDistributionDecisions />);

    const links = await screen.findAllByRole("link");
    const region = await bolum();
    expect(within(region).getByRole("heading")).toHaveTextContent("Masraf dağıtım kararı bekleyenler (2)");
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["/cases/dosya-1", "/cases/dosya-2"]);
    expect(links[0]).toHaveTextContent("HY-1");
    expect(links[0]).toHaveTextContent("Sentetik Müvekkil 1");
    expect(links[0]).toHaveTextContent("1.250,50 TRY");
    expect(links[1]).toHaveTextContent("2026/15");
    expect(links[1]).toHaveTextContent("1.250,50 USD");
    expect(region).toHaveTextContent("Karar masrafın dosyasında verilir");
    expect(within(region).queryAllByRole("button")).toEqual([]);
  });

  it("kullanıcının karar verebileceği satır ile veremeyeceği satır ayrılır; bağımsız onaycısı olmayan talep yazılır", async () => {
    get.mockResolvedValue(yanit([satir(1), satir(2, { canDecide: false }), satir(3, { canDecide: false, independentApproverCount: 0 }), satir(4, { canDecide: undefined }),
      satir(5, { canDecide: false, independentApproverCount: null, requesterIdentityUnproven: true }),
      satir(6, { canDecide: false, independentApproverCount: 0, secondFinanceApproverMissing: true })]));
    render(<PendingDistributionDecisions />);
    const links = await screen.findAllByRole("link");
    expect(links[0]).toHaveTextContent("Kararınızı bekliyor");
    for (const link of links.slice(1)) expect(link).not.toHaveTextContent("Kararınızı bekliyor");
    expect(links[1]).toHaveTextContent("Başka bir onaycının kararını bekliyor");
    expect(links[2]).toHaveTextContent("Uygun bağımsız onaycı yok");
    expect(links[4]).toHaveTextContent("talebi oluşturanın kişi kartı ya da kartında geçerli TCKN yok"); // R06 / S34
    expect(links[4]).not.toHaveTextContent("Başka bir onaycının");
    expect(links[5]).toHaveTextContent("İkinci mali yetkili henüz belirlenmedi"); // Soru 51 (B)
  });

  it("bekleyen yoksa bunu yazar", async () => {
    get.mockResolvedValue(yanit([]));
    render(<PendingDistributionDecisions />);
    expect(await screen.findByText("Dağıtım kararı bekleyen masraf yok")).toBeInTheDocument();
  });

  it("liste alınamazsa boş liste ya da 0 gösterilmez; neden yazılır ve yeniden denenir", async () => {
    get.mockRejectedValueOnce({ status: 500 }).mockResolvedValue(yanit([satir(1)]));
    render(<PendingDistributionDecisions />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Dağıtım kararı bekleyen masraflar yüklenemedi");
    expect(screen.queryByText("Dağıtım kararı bekleyen masraf yok")).toBeNull();
    expect(screen.getByRole("heading").textContent).toBe("Masraf dağıtım kararı bekleyenler");
    fireEvent.click(screen.getByRole("button", { name: "Yeniden dene" }));
    expect(await screen.findByRole("link")).toHaveTextContent("HY-1");
  });

  it("sayfalar arasında gezilir; geç gelen eski sayfa yenisinin yerine geçmez", async () => {
    let geciken!: (value: ReturnType<typeof yanit>) => void;
    get.mockResolvedValueOnce(yanit([satir(1)], 45))
      .mockImplementationOnce(() => new Promise((resolve) => { geciken = resolve; }))
      .mockResolvedValueOnce(yanit([satir(3)], 45, 3));
    render(<PendingDistributionDecisions />);
    expect(await screen.findByText("Sayfa 1 / 3")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Önceki" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Sonraki" }));
    fireEvent.click(screen.getByRole("button", { name: "Sonraki" }));
    expect(await screen.findByText("Sayfa 3 / 3")).toBeInTheDocument();
    await act(async () => geciken(yanit([satir(2)], 45, 2)));
    expect(get.mock.calls.map(([page]) => page)).toEqual([1, 2, 3]);
    expect(await screen.findByRole("link")).toHaveTextContent("HY-3");
    expect(screen.getByRole("button", { name: "Sonraki" })).toBeDisabled();
  });

  it("son sayfadaki kararlar verilip sayfa boşalınca var olan son sayfaya dönülür", async () => {
    get.mockResolvedValueOnce(yanit([satir(1)], 21)).mockResolvedValueOnce(yanit([], 20, 2)).mockResolvedValue(yanit([satir(5)], 20));
    render(<PendingDistributionDecisions />);
    fireEvent.click(await screen.findByRole("button", { name: "Sonraki" }));
    expect(await screen.findByText("HY-5")).toBeInTheDocument();
    expect(get.mock.calls.map(([page]) => page)).toEqual([1, 2, 1]);
  });
});

describe("Onay kutusu sayfası", () => {
  it("bölüm gelen taleplerden ayrı durur, 'Yenile' ile yenilenir; genel onay kutusu 403 verse de görünür", async () => {
    vi.mocked(officeApprovalApi.getInbox).mockRejectedValue({ status: 403 });
    get.mockResolvedValue(yanit([satir(1)]));
    render(<OfficeApprovalsPage />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Yetkiniz yok");
    expect(await within(await bolum()).findByRole("link")).toHaveAttribute("href", "/cases/dosya-1");
    fireEvent.click(screen.getByRole("button", { name: "Yenile" }));
    await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(2));

    fireEvent.click(screen.getByRole("button", { name: "Taleplerim" }));
    await vi.waitFor(() => expect(screen.queryByRole("region", { name: /Masraf dağıtım kararı/ })).toBeNull());
  });
});
