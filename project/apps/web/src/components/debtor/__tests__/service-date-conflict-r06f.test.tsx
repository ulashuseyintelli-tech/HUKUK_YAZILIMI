import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { api } from "@/lib/api";
import { TebligatCard } from "@/components/case/TebligatCard";
import { TebligatPanel as CaseTebligatPanel } from "@/components/case/TebligatPanel";
import { DebtorRow } from "../DebtorRow";

/**
 * R06f — borçlu kartındaki tebliğ tarihi tebligat kaydındakinden farklıysa sunucunun iki tarihli uyarısı kartta, borçlu satırında, dosyanın
 * Tebligat bölümünde ve kart kaydedilince görünür. Ekran karşılaştırma yapmaz, sunucunun metnini yazar.
 */
vi.mock("../AddressListSection", () => ({ AddressListSection: () => null }));
vi.mock("../NotificationChainPanel", () => ({ NotificationChainPanel: () => null }));
vi.mock("../AssetQueryPanel", () => ({ AssetQueryPanel: () => null }));
vi.mock("../DebtorLedgerBalanceCard", () => ({ DebtorLedgerBalanceCard: () => null }));
vi.mock("../../address-discovery", () => ({ AddressResearchWidget: () => null }));
vi.mock("../../case/IntelStatementSection", () => ({ IntelStatementSection: () => null }));
vi.mock("../NewDebtorModal", () => ({ NewDebtorModal: () => null }));
vi.mock("../modals/ServiceUpdateModal", () => ({
  ServiceUpdateModal: ({ onSubmit }: { onSubmit: (data: object) => Promise<void> }) => (
    <button type="button" onClick={() => void onSubmit({ status: "DELIVERED", deliveredAt: "2026-12-14" })}>sentetik kaydet</button>
  ),
}));
import { DebtorDetailDrawer } from "../DebtorDetailDrawer";

const TEXT = "Tebliğ tarihi iki kayıtta farklı: borçlu kartında 14.12.2026, tebligat kaydında 15.12.2026. Yasal süre tebligat kaydından hesaplanır.";
const CONFLICT = { cardDay: "2026-12-14", tebligatDay: "2026-12-15", tebligatId: "t1", text: TEXT };
const debtor = (over: object = {}) => ({
  id: "d1", caseDebtorId: "cd1", displayName: "Sentetik Borçlu", personType: "REAL", role: "ASIL_BORCLU", lifecycleStatus: "ACTIVE", serviceStatus: "DELIVERED",
  serviceLabel: "Tebliğ Edildi", assets: { vehicle: "UNKNOWN", realEstate: "UNKNOWN", bank: "UNKNOWN", sgkWage: "UNKNOWN" }, alertCount: 0, alertLevel: "NONE", issues: [],
  addresses: [], service: { status: "DELIVERED", deliveredAt: "2026-12-14T00:00:00.000Z" }, riskFlags: [], quickNote: "", ...over,
});
const notice = (over: object = {}) => ({
  id: "t1", caseId: "c1", tebligatType: "ODEME_EMRI", addressType: "BILINEN", addressText: "Sentetik Sk. 1", recipientName: "Sentetik Alıcı", channel: "PTT",
  status: "TESLIM_EDILDI", pttResult: "TESLIM_EDILDI", deliveredAt: "2026-12-15T00:00:00.000Z", preparedAt: "2026-12-01T10:00:00.000Z", createdAt: "2026-12-01T10:00:00.000Z", ...over,
});
const SUMMARY = { total: 1, hazirlanan: 0, gonderilen: 0, teslimEdilen: 1, iadeGelen: 0, tebligEdilmisSayilan: 0, bekleyenIslem: 0 };
const openDrawer = async (onUpdate = vi.fn()) => {
  render(<DebtorDetailDrawer isOpen onClose={vi.fn()} caseId="c1" caseDebtorId="cd1" onUpdate={onUpdate} />);
  await screen.findByText("Sentetik Borçlu");
  return onUpdate;
};

beforeEach(() => { vi.spyOn(api, "getCrossFileDebtorAlerts").mockResolvedValue({ hasAlert: false } as never); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("R06f — tebliğ tarihi iki kayıtta farklı", () => {
  it("borçlu kartında tebliğ tarihinin yanında görünür; fark yoksa görünmez", async () => {
    const detail = vi.spyOn(api, "getCaseDebtorDetail").mockResolvedValue(debtor({ serviceDateConflict: CONFLICT }) as never);
    await openDrawer();
    const section = screen.getByRole("heading", { name: "Tebligat Durumu" }).parentElement!;
    expect(within(section).getByRole("status")).toHaveTextContent(TEXT);
    expect(screen.queryByRole("alert")).toBeNull(); // kayıt yapılmadan "kaydedildi" denmez
    cleanup();
    detail.mockResolvedValue(debtor() as never);
    await openDrawer();
    expect(screen.queryByText(/iki kayıtta farklı/)).toBeNull();
  });

  it("kart kaydedilince uyarı ayrıca bildirilir; sonraki kayıtta fark kalmadıysa kalkar", async () => {
    const detail = vi.spyOn(api, "getCaseDebtorDetail").mockResolvedValue(debtor() as never);
    const save = vi.spyOn(api, "updateServiceStatus").mockImplementation((async () => {
      detail.mockResolvedValue(debtor({ serviceDateConflict: CONFLICT }) as never);
      return debtor({ serviceDateConflict: CONFLICT });
    }) as never);
    const onUpdate = await openDrawer();
    fireEvent.click(screen.getByRole("button", { name: "sentetik kaydet" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(`Tebligat bilgileri kaydedildi. ${TEXT}`);
    await waitFor(() => expect(onUpdate).toHaveBeenCalled());
    save.mockImplementation((async () => { detail.mockResolvedValue(debtor() as never); return debtor(); }) as never);
    fireEvent.click(screen.getByRole("button", { name: "sentetik kaydet" }));
    await waitFor(() => expect(screen.queryByText(/iki kayıtta farklı/)).toBeNull());
  });

  it("borçlu satırında görünür", () => {
    render(<DebtorRow debtor={debtor({ serviceDateConflict: CONFLICT }) as never} />);
    expect(screen.getByRole("status")).toHaveTextContent(TEXT);
    // Dar ad sütununda kelime kelime kırılmaz: satırın bütün enini kaplayan ayrı bir alt satırdır.
    const row = screen.getByRole("button");
    expect(screen.getByRole("status").parentElement).toBe(row);
    expect(screen.getByRole("status")).toHaveClass("basis-full");
    expect(row).toHaveClass("flex-wrap");
    cleanup();
    render(<DebtorRow debtor={debtor() as never} />);
    expect(screen.getByRole("button")).not.toHaveClass("flex-wrap"); // uyarısız satırın düzeni değişmez
  });

  it("dosyanın Tebligat bölümünde görünür; borçlu kartı kaydedilince açık bölüm yeniden okunur", async () => {
    let row: object = notice();
    const get = vi.spyOn(api, "get").mockImplementation((async (url: string) => ({ data: url.includes("/summary") ? SUMMARY : [row] })) as never);
    const view = render(<TebligatCard caseId="c1" readOnly={false} refreshKey={0} />);
    fireEvent.click(screen.getByRole("button", { name: /Göster/ }));
    await screen.findByText("Sentetik Alıcı", { exact: false });
    expect(screen.queryByText(/iki kayıtta farklı/)).toBeNull();
    row = notice({ serviceDateConflict: CONFLICT });
    const before = get.mock.calls.length;
    view.rerender(<TebligatCard caseId="c1" readOnly={false} refreshKey={1} />);
    expect(await screen.findByText(TEXT)).toHaveAttribute("role", "status");
    expect(get.mock.calls.length).toBeGreaterThan(before);
  });

  it("dosya sekmesindeki tebligat tablosunda da görünür", async () => {
    vi.spyOn(api, "getTebligatsByCase").mockResolvedValue([notice({ serviceDateConflict: CONFLICT })] as never);
    vi.spyOn(api, "getTebligatSummary").mockResolvedValue(SUMMARY as never);
    render(<CaseTebligatPanel caseId="c1" />);
    expect(await screen.findByText(TEXT)).toBeInTheDocument();
  });
});
