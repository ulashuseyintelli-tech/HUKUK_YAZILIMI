/**
 * FINAL R03 K-EK-07 (2) — kapalı ya da arşivdeki dosyada yeni masraf talebi UYARI ve GEREKÇEYLE açılır.
 *
 * Kapalı kararı ve metin SUNUCUDANDIR: pencere, sunucunun kodlu reddinde (`EXPENSE_CLOSED_CASE_REASON_REQUIRED`) uyarıyı ve zorunlu
 * gerekçe alanını gösterir; oluşmamış otomatik set listesi aynı uyarıyı durum yanıtındaki `closedCase` alanından yazar. Gerekçe
 * yazılmadan ikinci istek başlatılmaz; açık dosyada hiçbir alan görünmez ve istek gövdesi değişmez. Yalnız ağ katmanı taklit edilir.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AutomaticExpenseSetNotice, type AutomaticExpenseSetStatus } from "../AutomaticExpenseSetNotice";
import { ExpenseRequestModal } from "../ExpenseRequestModal";
import { api } from "@/lib/api";
import { apiClient } from "@/lib/api/client";

vi.mock("@/lib/api", () => ({
  api: {
    getCostPackages: vi.fn(),
    getExpenseCatalog: vi.fn(),
    computeExpenseRequest: vi.fn(),
    createExpenseRequestFromPackage: vi.fn(),
    createExpenseRequest: vi.fn(),
    sendExpenseEmail: vi.fn(),
  },
}));
vi.mock("@/lib/api/client", () => ({ apiClient: { get: vi.fn(), post: vi.fn() } }));

type Fn = ReturnType<typeof vi.fn>;
const mocked = api as unknown as Record<
  "getCostPackages" | "getExpenseCatalog" | "computeExpenseRequest" | "createExpenseRequestFromPackage" | "createExpenseRequest" | "sendExpenseEmail",
  Fn
>;
const apiGet = apiClient.get as unknown as Fn;
const apiPost = apiClient.post as unknown as Fn;

const WARNING = "Dosya kapalı; masraf talebi oluşturulmadı. Masraf yine de kaydedilecekse gerekçesini yazıp yeniden deneyin.";
const REASON = "Kapanıştan sonra gelen tebligat faturası";
const refusal = () => Object.assign(new Error(WARNING), { status: 409, body: { code: "EXPENSE_CLOSED_CASE_REASON_REQUIRED", message: WARNING } });

describe("ExpenseRequestModal — kapalı dosya uyarısı ve gerekçe", () => {
  const onClose = vi.fn();
  const onSuccess = vi.fn();
  const modal = (props: { isOpen?: boolean; caseId?: string; initialPackageCode?: string } = {}) => (
    <ExpenseRequestModal
      isOpen={props.isOpen ?? true}
      onClose={onClose}
      onSuccess={onSuccess}
      caseId={props.caseId ?? "case-1"}
      clientId="client-1"
      targetClients={[{ clientId: "client-1", name: "Müvekkil" }]}
      clientName="Müvekkil"
      caseFileNumber="2026/1"
      initialPackageCode={props.initialPackageCode}
    />
  );
  const createButton = () => screen.getByRole("button", { name: /^Oluştur/ });
  const reasonField = () => screen.getByLabelText("Kapalı dosyada masraf gerekçesi (zorunlu)");
  const fillManual = async () => {
    await waitFor(() => expect(mocked.getExpenseCatalog).toHaveBeenCalled());
    fireEvent.change(screen.getAllByLabelText(/ tutarı$/)[0], { target: { value: "252" } });
  };

  beforeEach(() => {
    for (const fn of [...Object.values(mocked), onClose, onSuccess]) fn.mockReset();
    mocked.getCostPackages.mockResolvedValue([{ code: "UYAP_PRE", name: "Sentetik paket", items: [] }]);
    mocked.getExpenseCatalog.mockResolvedValue([
      { code: "TEBLIGAT_GIDERI", officeLabel: "Tebligat Gideri", clientLabel: "Tebligat gideri", group: "ICRA_TAKIP", manualDescriptionRequired: false },
    ]);
    mocked.computeExpenseRequest.mockResolvedValue({
      packageCode: "UYAP_PRE", packageName: "Sentetik paket", totalSuggested: 615, messageTemplateCode: null,
      items: [{ itemCode: "BASVURMA_HARCI", label: "Başvurma Harcı", suggestedAmount: 615, finalAmount: 615, isEditable: false, sortOrder: 1 }],
    });
    vi.spyOn(window, "alert").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["elle", undefined, "createExpenseRequest"],
    ["paket", "UYAP_PRE", "createExpenseRequestFromPackage"],
  ] as const)("%s kip: ret uyarıyı gösterir; gerekçe yazılmadan yeniden gönderilemez, gerekçe AYNI istek anahtarıyla gider", async (_mode, initialPackageCode, endpoint) => {
    mocked[endpoint].mockRejectedValueOnce(refusal()).mockResolvedValueOnce({ id: "talep-1" });
    render(modal({ initialPackageCode }));
    if (initialPackageCode) await screen.findByText("Başvurma Harcı");
    else await fillManual();
    expect(screen.queryByTestId("expense-closed-case")).toBeNull();

    fireEvent.click(createButton());
    const box = await screen.findByTestId("expense-closed-case");
    expect(within(box).getByRole("alert")).toHaveTextContent(WARNING);
    expect(window.alert).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(createButton()).toBeDisabled();
    fireEvent.change(reasonField(), { target: { value: "   " } });
    expect(createButton()).toBeDisabled();
    fireEvent.click(createButton());
    expect(mocked[endpoint]).toHaveBeenCalledTimes(1);

    fireEvent.change(reasonField(), { target: { value: `  ${REASON} ` } });
    fireEvent.click(createButton());
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(onSuccess).toHaveBeenCalledTimes(1);
    const [first, second] = mocked[endpoint].mock.calls.map(([body]) => body);
    expect(first).not.toHaveProperty("closedCaseReason");
    expect(second).toEqual({ ...first, closedCaseReason: REASON });
    expect(second.idempotencyKey).toMatch(/^expense-request-/);
  });

  it("açık dosya: uyarı ve gerekçe alanı yoktur; başka bir ret eskisi gibi kendi metniyle bildirilir", async () => {
    mocked.createExpenseRequest.mockRejectedValueOnce(Object.assign(new Error("Başka neden"), { status: 409, body: { code: "EXPENSE_TARGET_MISSING", message: "Başka neden" } }))
      .mockResolvedValueOnce({ id: "talep-1" });
    render(modal());
    await fillManual();
    fireEvent.click(createButton());
    await waitFor(() => expect(window.alert).toHaveBeenCalledWith("Başka neden"));
    expect(screen.queryByTestId("expense-closed-case")).toBeNull();
    fireEvent.click(createButton());
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    for (const [body] of mocked.createExpenseRequest.mock.calls) expect(body).not.toHaveProperty("closedCaseReason");
  });

  it.each([
    ["pencere kapatılıp açılınca", (rerender: (ui: JSX.Element) => void) => { rerender(modal({ isOpen: false })); rerender(modal()); }],
    ["başka dosyaya geçilince", (rerender: (ui: JSX.Element) => void) => rerender(modal({ caseId: "case-2" }))],
  ])("%s uyarı ve yazılan gerekçe taşınmaz", async (_label, move) => {
    mocked.createExpenseRequest.mockRejectedValue(refusal());
    const { rerender } = render(modal());
    await fillManual();
    fireEvent.click(createButton());
    fireEvent.change(await screen.findByLabelText("Kapalı dosyada masraf gerekçesi (zorunlu)"), { target: { value: REASON } });

    move(rerender);

    expect(screen.queryByTestId("expense-closed-case")).toBeNull();
    await waitFor(() => expect(createButton()).not.toBeDisabled());
    fireEvent.click(createButton());
    await screen.findByTestId("expense-closed-case");
    expect(reasonField()).toHaveValue("");
    expect(mocked.createExpenseRequest.mock.calls[1][0]).not.toHaveProperty("closedCaseReason");
  });

  it("gerekçeyle oluşan talebin gönderim sonucu gösterilirken uyarı kalkar; yeniden deneme gerekçe istemez", async () => {
    mocked.createExpenseRequest.mockRejectedValueOnce(refusal()).mockResolvedValueOnce({ id: "talep-1" });
    mocked.sendExpenseEmail.mockRejectedValue(new Error("sentetik gönderim hatası"));
    render(modal());
    await fillManual();
    fireEvent.click(screen.getByRole("checkbox", { name: /e-posta gönderim onayı iste/ }));
    fireEvent.click(createButton());
    fireEvent.change(await screen.findByLabelText("Kapalı dosyada masraf gerekçesi (zorunlu)"), { target: { value: REASON } });
    fireEvent.click(createButton());

    await screen.findByTestId("expense-send-result");
    expect(screen.queryByTestId("expense-closed-case")).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Yeniden Dene" }));
    await waitFor(() => expect(mocked.sendExpenseEmail).toHaveBeenCalledTimes(2));
    expect(mocked.createExpenseRequest).toHaveBeenCalledTimes(2);
  });
});

describe("AutomaticExpenseSetNotice — kapalı dosya uyarısı ve gerekçe", () => {
  const NOTICE = "Dosya kapalı: masraf seti yalnız gerekçe yazılarak oluşturulur; gerekçe denetim kaydına yazılır.";
  const CANDIDATES = [{ clientId: "client-a", name: "Sentetik A" }, { clientId: "client-b", name: "Sentetik B" }];
  const stageGap = (override: Record<string, unknown> = {}) => ({
    kind: "STAGE_TRANSITION", stageCode: "RE_NOTIFICATION", stageName: "Yeniden Tebligat Masrafları", transitionId: "gecis-1",
    reasonCode: "EXPENSE_CLOSED_CASE_REASON_REQUIRED", message: "Kapalı dosyada otomatik set oluşturulmaz.", creatable: true, ...override,
  });
  const openingGap = { kind: "OPENING", stageCode: "OPENING", stageName: "Takip Açılış Masrafları", reasonCode: "EXPENSE_TARGET_REQUIRED", message: "Hedef seçimi gerekli.", creatable: true };
  const durum = (gaps: unknown[], extra: Partial<AutomaticExpenseSetStatus> = {}, selectionRequired = false) => ({
    data: { caseId: "case-1", target: { available: true, selectionRequired, candidates: CANDIDATES }, gaps, ...extra },
  });
  const createButton = (row: HTMLElement) => within(row).getByRole("button", { name: "Masraf setini oluştur" });
  const rows = () => screen.findAllByTestId("otomatik-masraf-seti-satir");

  beforeEach(() => {
    apiGet.mockReset();
    apiPost.mockReset();
  });

  it("uyarı ve neden görünür; aşama seti gerekçe yazılmadan oluşturulamaz, gerekçe geçiş kimliğiyle birlikte gider", async () => {
    apiGet.mockResolvedValueOnce(durum([stageGap()], { closedCase: { message: NOTICE } })).mockResolvedValue(durum([]));
    apiPost.mockResolvedValue({ data: { id: "talep-1" } });
    render(<AutomaticExpenseSetNotice caseId="case-1" />);

    const [row] = await rows();
    expect(screen.getByTestId("otomatik-masraf-seti-kapali-dosya")).toHaveTextContent(NOTICE);
    expect(within(row).getByText("Gerekçe gerekli")).toBeInTheDocument();
    expect(createButton(row)).toBeDisabled();
    const field = within(row).getByLabelText("Yeniden Tebligat Masrafları kapalı dosya gerekçesi");
    fireEvent.change(field, { target: { value: "  " } });
    expect(createButton(row)).toBeDisabled();
    fireEvent.change(field, { target: { value: ` ${REASON} ` } });
    fireEvent.click(createButton(row));

    await waitFor(() => expect(apiPost).toHaveBeenCalledWith("/expense-requests/case/case-1/stage/RE_NOTIFICATION", { automationTransitionId: "gecis-1", clientId: undefined, closedCaseReason: REASON }));
    expect(await screen.findByTestId("otomatik-masraf-seti-sonuc")).toHaveTextContent("oluşturuldu");
  });

  it("hedef seçimi de gerekiyorsa düğme ikisi tamamlanınca açılır; açılış setinin gerekçesi başka satıra taşınmaz", async () => {
    apiGet.mockResolvedValue(durum([openingGap, stageGap({ reasonCode: "EXPENSE_TARGET_REQUIRED" })], { closedCase: { message: NOTICE } }, true));
    apiPost.mockResolvedValue({ data: { id: "talep-1" } });
    render(<AutomaticExpenseSetNotice caseId="case-1" />);

    const [opening, stage] = await rows();
    fireEvent.change(within(opening).getByLabelText("Takip Açılış Masrafları kapalı dosya gerekçesi"), { target: { value: REASON } });
    expect(createButton(opening)).toBeDisabled();
    fireEvent.change(within(opening).getByRole("combobox"), { target: { value: "client-b" } });
    fireEvent.change(within(stage).getByRole("combobox"), { target: { value: "client-a" } });
    expect(createButton(stage)).toBeDisabled();
    fireEvent.click(createButton(opening));
    await waitFor(() => expect(apiPost).toHaveBeenCalledWith("/expense-requests/case/case-1/opening", { clientId: "client-b", closedCaseReason: REASON }));
    expect(apiPost).toHaveBeenCalledTimes(1);
  });

  it("dosya liste okunduktan sonra kapanmışsa ret metni görünür ve yenilenen durum gerekçe alanını açar", async () => {
    apiGet.mockResolvedValueOnce(durum([stageGap({ reasonCode: "AUTOMATIC_EXPENSE_SET_UNEXPECTED_FAILURE" })])).mockResolvedValue(durum([stageGap()], { closedCase: { message: NOTICE } }));
    apiPost.mockRejectedValueOnce(refusal());
    render(<AutomaticExpenseSetNotice caseId="case-1" />);

    const [row] = await rows();
    expect(screen.queryByTestId("otomatik-masraf-seti-kapali-dosya")).toBeNull();
    expect(within(row).queryByRole("textbox")).toBeNull();
    fireEvent.click(createButton(row));
    expect(await screen.findByRole("alert")).toHaveTextContent(WARNING);
    expect(await screen.findByLabelText("Yeniden Tebligat Masrafları kapalı dosya gerekçesi")).toBeInTheDocument();
    expect(apiPost.mock.calls[0][1]).not.toHaveProperty("closedCaseReason");
  });

  it("ekrandan oluşturulamayan set için gerekçe istenmez", async () => {
    apiGet.mockResolvedValue(durum([stageGap({ reasonCode: "STAGE_EXPENSE_FX_BASIS_POLICY_MISSING", creatable: false })], { closedCase: { message: NOTICE } }));
    render(<AutomaticExpenseSetNotice caseId="case-1" />);
    const [row] = await rows();
    expect(within(row).queryByRole("textbox")).toBeNull();
    expect(screen.queryByTestId("otomatik-masraf-seti-kapali-dosya")).toBeNull();
  });
});
