import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { api } from "@/lib/api";
import { DebtorRow } from "../DebtorRow";
import { ServiceUpdateModal } from "../modals/ServiceUpdateModal";

/**
 * Owner kararı 27.12.2026, soru 27 ve 71 (10-C ile birlikte): borçlu kartı ve satırı süreyi evraktan okur, tahmini gün üretmez ve hiçbir
 * dosyaya "Kesinleşti" demez. Tebliğ günü karttan yazılmaz; pencere evraka yönlendirir.
 */
vi.mock("../AddressListSection", () => ({ AddressListSection: () => null }));
vi.mock("../NotificationChainPanel", () => ({ NotificationChainPanel: () => null }));
vi.mock("../AssetQueryPanel", () => ({ AssetQueryPanel: () => null }));
vi.mock("../DebtorLedgerBalanceCard", () => ({ DebtorLedgerBalanceCard: () => null }));
vi.mock("../../address-discovery", () => ({ AddressResearchWidget: () => null }));
vi.mock("../../case/IntelStatementSection", () => ({ IntelStatementSection: () => null }));
vi.mock("../NewDebtorModal", () => ({ NewDebtorModal: () => null }));
import { DebtorDetailDrawer } from "../DebtorDetailDrawer";

const TERM = { status: "OK", serviceDay: "2026-12-14", firstDay: "2026-12-15", lastDay: "2026-12-21", holidayNote: null, tebligatId: "t1", text: "" };
const REVIEW_TEXT = "Hesaplanamadı, mazbatayı hemen inceleyin. Borçlunun evraklarında farklı tebliğ günleri var. İnceleme beklemek süreyi durdurmaz.";
const REVIEW = { ...TERM, status: "REVIEW", serviceDay: null, firstDay: null, lastDay: null, text: REVIEW_TEXT };
const debtor = (over: object = {}) => ({
  id: "d1", caseDebtorId: "cd1", displayName: "Sentetik Borçlu", personType: "REAL", role: "ASIL_BORCLU", lifecycleStatus: "ACTIVE", serviceStatus: "DELIVERED",
  serviceLabel: "Tebliğ Edildi — 14 Ara 2026", assets: { vehicle: "UNKNOWN", realEstate: "UNKNOWN", bank: "UNKNOWN", sgkWage: "UNKNOWN" }, alertCount: 0, alertLevel: "NONE",
  issues: [], addresses: [], service: { status: "DELIVERED", deliveredAt: "2026-12-14T00:00:00.000Z" }, riskFlags: [], quickNote: "", finalizationEligibilitySource: "LEGACY", ...over,
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-18T09:00:00.000Z") });
  vi.spyOn(api, "getCrossFileDebtorAlerts").mockResolvedValue({ hasAlert: false } as never);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe("borçlu kartı", () => {
  const open = async (over: object) => {
    vi.spyOn(api, "getCaseDebtorDetail").mockResolvedValue(debtor(over) as never);
    render(<DebtorDetailDrawer isOpen onClose={vi.fn()} caseId="c1" caseDebtorId="cd1" />);
    await screen.findByText("Sentetik Borçlu");
    return within(screen.getByRole("heading", { name: "Tebligat Durumu" }).parentElement!);
  };

  it.each([
    ["2026-12-18T09:00:00.000Z", "Kanuni son güne 3 gün kaldı"],
    ["2026-12-20T21:30:00.000Z", "Bugün kanuni son gün"], // Türkiye saatiyle 21.12 00:30
    ["2026-12-23T09:00:00.000Z", "Kanuni son gün geçti"],
  ])("geri sayım evrakın son gününden (%s: %s); süre dolunca da kesinleşti denmez", async (now, label) => {
    vi.setSystemTime(new Date(now));
    const box = await open({ serviceTerm: TERM });
    expect(box.getByText(label)).toBeInTheDocument();
    expect(box.getByText(/İlk hesap günü 15\.12\.2026, kanuni son gün 21\.12\.2026/)).toBeInTheDocument();
    expect(box.queryByText(/Kesinleşti(?!r)|Kesinleşme:/)).toBeNull();
  });

  it("takvim onaylanmamışsa süre görünür, onay beklendiği yanında yazar (S35-A)", async () => {
    const box = await open({ serviceTerm: { ...TERM, calendarNote: "2026 tatil takvimi henüz onaylanmadı." } });
    expect(box.getByText("2026 tatil takvimi henüz onaylanmadı.")).toBeInTheDocument();
    expect(box.getByText("Kanuni son güne 3 gün kaldı")).toBeInTheDocument();
  });

  it("itiraz süresinde son günün itiraz için olduğu yazar (T7)", async () => {
    expect((await open({ serviceTerm: { ...TERM, objection: true } })).getByText(/İlk hesap günü 15\.12\.2026, itiraz için kanuni son gün 21\.12\.2026/)).toBeInTheDocument();
    cleanup();
    render(<DebtorRow debtor={debtor({ serviceTerm: { ...TERM, objection: true } }) as never} />);
    expect(screen.getByTitle(/İtiraz için kanuni son gün: 21\.12\.2026/)).toBeInTheDocument();
  });

  it("büro içi güvenli işlem günü kanuni son günden ayrı görünür; geçince uyarır, kanuni gün değişmez (S35-A)", async () => {
    vi.setSystemTime(new Date("2026-12-21T09:00:00.000Z"));
    const box = await open({ serviceTerm: { ...TERM, safeDay: "2026-12-18" } });
    expect(box.getByText(/Büro içi güvenli işlem günü: 18\.12\.2026 \(geçti, işlemi bekletmeyin\)/)).toBeInTheDocument();
    expect(box.getByText("Bugün kanuni son gün")).toBeInTheDocument();
    cleanup();
    render(<DebtorRow debtor={debtor({ serviceTerm: { ...TERM, safeDay: "2026-12-18" } }) as never} />);
    expect(screen.getByTitle(/Büro içi güvenli işlem günü: 18\.12\.2026\s+Kanuni son gün: 21\.12\.2026/)).toBeInTheDocument();
    cleanup();
    expect((await open({ serviceTerm: { ...TERM, safeDay: null } })).getByText("Büro içi güvenli işlem günü: belirlenemedi")).toBeInTheDocument();
  });

  it("süre belirlenemiyorsa tahmini gün yerine inceleme uyarısı çıkar", async () => {
    vi.setSystemTime(new Date("2027-02-01T09:00:00.000Z"));
    const box = await open({ serviceTerm: REVIEW });
    expect(box.getByRole("status")).toHaveTextContent(REVIEW_TEXT);
    expect(box.queryByText(/kaldı|son gün|Kesinleşti/i)).toBeNull();
  });

  it("kartta gün yokken de uyarı görünür", async () => {
    const box = await open({ service: { status: "MUHTAR" }, serviceTerm: REVIEW });
    expect(box.getByRole("status")).toHaveTextContent(REVIEW_TEXT);
  });
});

describe("borçlu satırı", () => {
  it("inceleme isteyen süre satırda yazar; yanında ikinci bir tarih uyarısı yinelenmez", () => {
    render(<DebtorRow debtor={debtor({ serviceTerm: REVIEW, serviceDateConflict: { text: "Tebliğ tarihi iki kayıtta farklı" } }) as never} />);
    expect(screen.getAllByRole("status").map((node) => node.textContent)).toEqual([REVIEW_TEXT]);
    expect(screen.getByRole("button")).toHaveClass("flex-wrap");
  });

  it("rozet son günü evraktan yazar; eski tahmini kesinleşme günü gelse de Kesinleşti demez", () => {
    render(<DebtorRow debtor={debtor({ serviceTerm: TERM, finalizationDate: "2026-01-01T00:00:00.000Z" }) as never} />);
    expect(screen.getByTitle(/Kanuni son gün: 21\.12\.2026/)).toBeInTheDocument();
    expect(screen.queryByText(/Kesinleşti/)).toBeNull();
  });
});

describe("tebligat güncelleme penceresi (soru 71)", () => {
  const show = (over: object = {}) => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(<ServiceUpdateModal isOpen onClose={vi.fn()} onSubmit={onSubmit} debtor={debtor(over) as never} />);
    return onSubmit;
  };
  const ROUTE = /borçlu kartından yazılmaz.*Tebliğ Tarihini Düzelt/;

  it("tebliğ edilmiş kartta gün değiştirilemez; evraka yönlendirir, öteki bilgiler kaydedilir", async () => {
    const onSubmit = show();
    expect(screen.getByText(ROUTE)).toBeInTheDocument();
    expect(screen.queryByText(/^Tebliğ Tarihi/)).toBeNull();
    fireEvent.change(screen.getByPlaceholderText("RR123456789TR"), { target: { value: "S-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Güncelle" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ status: "DELIVERED", trackingNo: "S-1" });
    expect(onSubmit.mock.calls[0][0].deliveredAt).toBeUndefined();
  });

  it("gönderilmiş kartta tebliğ durumları seçilemez; iade günü ve nedeniyle girilir", async () => {
    vi.spyOn(api, "suggestNextAddress").mockResolvedValue(null as never);
    const onSubmit = show({ service: { status: "SENT", sentAt: "2026-12-01T00:00:00.000Z" }, serviceStatus: "SENT" });
    expect(screen.getByText(ROUTE)).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /Tebliğ Edildi|Muhtar|İlan/ })).toBeNull();
    fireEvent.change(screen.getAllByRole("combobox")[0], { target: { value: "RETURNED" } });
    fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));
    expect(await screen.findByText("İade tarihi zorunludur")).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });
});
