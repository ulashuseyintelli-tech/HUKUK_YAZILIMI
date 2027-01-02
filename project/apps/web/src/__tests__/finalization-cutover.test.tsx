import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { ServiceStatusBadge } from "../components/debtor/ServiceStatusBadge";
import { DebtorDetailDrawer } from "../components/debtor/DebtorDetailDrawer";

/**
 * Kesinleştirme talebi uygunluğu (MPB-028(a) PR-4; owner kararı 27.12.2026, soru 27 ve 71; karar 10-C).
 *
 * `finalizationRequestEligibleDate` bir süre hesabıdır, kesinleşme olgusu değildir. Kart gününe yedi gün eklenerek üretilen tahmini
 * kesinleşme günü kalktı: bayraktan bağımsız olarak hiçbir yerde "Kesinleşti" / "Kesinleşme" yazılmaz.
 */

const apiMock = vi.hoisted(() => ({
  getCaseDebtorDetail: vi.fn(),
  updateServiceStatus: vi.fn(),
  startNewServiceAttempt: vi.fn(),
  updateDebtorQuickNote: vi.fn(),
  getDebtor: vi.fn(),
  setActiveAddress: vi.fn(),
  getCrossFileDebtorAlerts: vi.fn().mockResolvedValue({ hasAlert: false }),
}));

vi.mock("@/lib/api", () => ({
  api: apiMock,
  DebtorRoleLabels: { ASIL_BORCLU: "Asil Borclu", KEFIL: "Kefil" },
}));

vi.mock("../components/debtor/AddressListSection", () => ({
  AddressListSection: () => <div data-testid="address-list" />,
}));
vi.mock("../components/debtor/NotificationChainPanel", () => ({
  NotificationChainPanel: () => <div data-testid="notification-chain" />,
}));
vi.mock("../components/debtor/AssetQueryPanel", () => ({
  AssetQueryPanel: () => <div data-testid="asset-query-panel" />,
}));
vi.mock("../components/address-discovery", () => ({
  AddressResearchWidget: () => <div data-testid="address-research-widget" />,
}));
vi.mock("../components/case/IntelStatementSection", () => ({
  IntelStatementSection: () => <div data-testid="intel-statement-section" />,
}));
vi.mock("../components/debtor/modals/ServiceUpdateModal", () => ({
  ServiceUpdateModal: () => null,
}));
vi.mock("../components/debtor/NewDebtorModal", () => ({
  NewDebtorModal: () => <div data-testid="new-debtor-modal" />,
}));

const baseDebtor = {
  id: "debtor-1",
  caseDebtorId: "case-debtor-1",
  displayName: "Ali Veli",
  personType: "REAL",
  role: "ASIL_BORCLU",
  lifecycleStatus: "ACTIVE",
  serviceStatus: "DELIVERED",
  serviceLabel: "Tebliğ Edildi",
  assets: { vehicle: "UNKNOWN", realEstate: "UNKNOWN", bank: "UNKNOWN", sgkWage: "UNKNOWN" },
  alertCount: 0,
  alertLevel: "NONE",
  issues: [],
  emailMasked: undefined,
  phone: undefined,
  email: undefined,
  identityNo: undefined,
  address: undefined,
  addresses: [],
  selectedAddressId: undefined,
  riskFlags: [],
  quickNote: "",
};

describe("ServiceStatusBadge — kesinleştirme talebi uygunluğu", () => {
  it.each(["LEGACY", "CANONICAL", "UNRESOLVED", undefined] as const)("eski tahmini kesinleşme günü gelse de (%s) 'Kesinleşti' yazmaz", (source) => {
    const old = { finalizationDate: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString() };
    render(<ServiceStatusBadge status={"DELIVERED" as any} finalizationEligibilitySource={source} {...old} />);
    expect(screen.getByText("Tebliğ Edildi")).toBeInTheDocument();
    expect(screen.queryByText(/Kesinleşti/)).not.toBeInTheDocument();
  });

  it("CANONICAL eligibility (gelecek tarih) tooltip'te 'Kesinleştirme talebine N gün' gösterir, 'Kesinleşti' yazmaz", () => {
    const eligibleFuture = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString();
    render(
      <ServiceStatusBadge
        status={"DELIVERED" as any}
        finalizationRequestEligibleDate={eligibleFuture}
        finalizationEligibilitySource="CANONICAL"
      />
    );
    expect(screen.getByTitle(/Kesinleştirme talebine 10 gün/)).toBeInTheDocument();
    // "Kesinleşti(?!rme)": "Kesinleştirme" (bu testte beklenen, doğru ifade) kelimesini hariç
    // tutar; asıl kontrol edilen, LEGACY'nin ürettiği "Kesinleşti"/"Kesinleşme:" hükmünün YOK olmasıdır.
    expect(screen.queryByTitle(/Kesinleşti(?!rme)/)).not.toBeInTheDocument();
  });

  it("UNRESOLVED: tahmini tarih göstermez, nötr tooltip verir", () => {
    render(
      <ServiceStatusBadge status={"DELIVERED" as any} finalizationEligibilitySource="UNRESOLVED" />
    );
    expect(
      screen.getByTitle(/Kesinleştirme talebi için uygunluk hesaplanamadı/)
    ).toBeInTheDocument();
  });
});

describe("DebtorDetailDrawer — kesinleştirme talebi uygunluğu", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiMock.getCrossFileDebtorAlerts.mockResolvedValue({ hasAlert: false });
  });

  it("LEGACY: karttaki günden tahmini kesinleşme üretilmez, uygunluk bloğu da çıkmaz", async () => {
    apiMock.getCaseDebtorDetail.mockResolvedValue({
      ...baseDebtor,
      service: { status: "DELIVERED", deliveredAt: "2026-05-01T00:00:00.000Z" },
      finalizationEligibilitySource: "LEGACY",
    });

    render(<DebtorDetailDrawer isOpen onClose={vi.fn()} caseId="case-1" caseDebtorId="case-debtor-1" />);

    expect(await screen.findByText("Tebliğ Tarihi")).toBeInTheDocument();
    expect(screen.queryByText(/Kesinleşti|Kesinleşme:|gün kaldı/)).not.toBeInTheDocument();
    expect(screen.queryByText("Kesinleştirme Talebi Uygunluğu")).not.toBeInTheDocument();
  });

  it("CANONICAL: finalizationDate geçmişte olsa bile 'Kesinleşti' göstergesi HİÇ render edilmez, yalnız 'Kesinleştirme talebine N gün' gösterilir", async () => {
    const eligibleDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    apiMock.getCaseDebtorDetail.mockResolvedValue({
      ...baseDebtor,
      service: { status: "DELIVERED", deliveredAt: "2026-05-01T00:00:00.000Z" },
      finalizationDate: new Date("2026-05-08T00:00:00.000Z").toISOString(), // LEGACY projection — geçmişte
      finalizationRequestEligibleDate: eligibleDate,
      finalizationEligibilitySource: "CANONICAL",
    });

    render(<DebtorDetailDrawer isOpen onClose={vi.fn()} caseId="case-1" caseDebtorId="case-debtor-1" />);

    // Flag açıkken finalizationDate (LEGACY projection) ARTIK hiç render edilmez — "Kesinleşti" YOK.
    await screen.findByText("Kesinleştirme Talebi Uygunluğu");
    expect(screen.queryByText("✓ Kesinleşti")).not.toBeInTheDocument();
    expect(screen.queryByText(/Kesinleşme:/)).not.toBeInTheDocument();
    expect(screen.getByText("Kesinleştirme talebine 30 gün")).toBeInTheDocument();
  });

  it("UNRESOLVED: eligibility bloğu 'Hesaplanamadı' gösterir, tahmini tarih üretmez, 'Kesinleşti' hiç görünmez", async () => {
    apiMock.getCaseDebtorDetail.mockResolvedValue({
      ...baseDebtor,
      service: { status: "DELIVERED", deliveredAt: "2026-05-01T00:00:00.000Z" },
      finalizationDate: new Date("2026-05-08T00:00:00.000Z").toISOString(),
      finalizationRequestEligibleDate: undefined,
      finalizationEligibilitySource: "UNRESOLVED",
    });

    render(<DebtorDetailDrawer isOpen onClose={vi.fn()} caseId="case-1" caseDebtorId="case-debtor-1" />);

    expect(await screen.findByText("Hesaplanamadı")).toBeInTheDocument();
    expect(screen.queryByText("✓ Kesinleşti")).not.toBeInTheDocument();
    expect(screen.queryByText(/Kesinleştirme talebine \d/)).not.toBeInTheDocument();
  });
});
