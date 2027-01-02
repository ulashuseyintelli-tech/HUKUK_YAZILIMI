/**
 * Oluşmamış otomatik masraf setleri — Finans bölümü uyarısı (F06 R03 PR-2).
 *
 * Kural: neden, metin ve aday listesi SUNUCUDANDIR (GET /expense-requests/case/:caseId/automatic-sets). Oluşturulabilir
 * sette hedef seçilmeden istek başlatılmaz; aşama seti aşama geçişinin kimliğiyle (anahtarı sunucu türetir), açılış seti
 * açılış ucundan oluşturulur; çift tıklama ikinci istek başlatmaz; okuma hatası "eksik yok" ile karıştırılmaz.
 * Yalnız ağ katmanı taklit edilir.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AutomaticExpenseSetNotice, type AutomaticExpenseSetStatus } from "../AutomaticExpenseSetNotice";
import { apiClient } from "@/lib/api/client";

vi.mock("@/lib/api/client", () => ({
  apiClient: { get: vi.fn(), post: vi.fn() },
}));

const apiGet = apiClient.get as unknown as ReturnType<typeof vi.fn>;
const apiPost = apiClient.post as unknown as ReturnType<typeof vi.fn>;

const CANDIDATES = [{ clientId: "client-a", name: "Sentetik A" }, { clientId: "client-b", name: "Sentetik B" }];
const stageGap = (override: Record<string, unknown> = {}) => ({
  kind: "STAGE_TRANSITION" as const, stageCode: "RE_NOTIFICATION", stageName: "Yeniden Tebligat Masrafları", transitionId: "gecis-1",
  reasonCode: "EXPENSE_TARGET_REQUIRED", message: "Hedef seçimi gerekli: sunucu metni.", creatable: true, ...override,
});
const openingGap = (override: Record<string, unknown> = {}) => ({
  kind: "OPENING" as const, stageCode: "OPENING", stageName: "Takip Açılış Masrafları",
  reasonCode: "EXPENSE_TARGET_REQUIRED", message: "Hedef seçimi gerekli: açılış.", creatable: true, ...override,
});
const durum = (gaps: unknown[], target: Partial<AutomaticExpenseSetStatus["target"]> = {}): { data: AutomaticExpenseSetStatus } => ({
  data: { caseId: "case-1", target: { available: true, selectionRequired: true, candidates: CANDIDATES, ...target }, gaps: gaps as AutomaticExpenseSetStatus["gaps"] },
});
const createButtons = () => screen.getAllByRole("button", { name: "Masraf setini oluştur" });

describe("AutomaticExpenseSetNotice", () => {
  beforeEach(() => {
    apiGet.mockReset();
    apiPost.mockReset();
  });

  it("eksik set yoksa hiçbir şey çizmez; doğru ucu okur", async () => {
    apiGet.mockResolvedValue(durum([]));
    const view = render(<AutomaticExpenseSetNotice caseId="case-1" />);
    await waitFor(() => expect(apiGet).toHaveBeenCalledWith("/expense-requests/case/case-1/automatic-sets"));
    expect(view.container).toBeEmptyDOMElement();
  });

  it("okuma hatası 'eksik yok' gibi gösterilmez", async () => {
    apiGet.mockRejectedValue(new Error("ağ"));
    render(<AutomaticExpenseSetNotice caseId="case-1" />);
    expect(await screen.findByTestId("otomatik-masraf-seti-okunamadi")).toBeInTheDocument();
  });

  it("E6 — sunucu izin yokluğundan reddederse nedeni yazılır; arıza gibi 'okunamadı' denmez", async () => {
    const message = "Müvekkil mali bilgisini görme izniniz yok.";
    apiGet.mockRejectedValue(Object.assign(new Error(message), { status: 403, body: { statusCode: 403, code: "CLIENT_FINANCE_SCOPE_DENIED", message } }));
    render(<AutomaticExpenseSetNotice caseId="case-1" />);
    const notice = await screen.findByTestId("otomatik-masraf-seti-okunamadi");
    expect(notice).toHaveTextContent(`Otomatik masraf setlerinin durumu gösterilmiyor. ${message}`);
    expect(notice).not.toHaveTextContent("okunamadı");
  });

  it.each([
    ["EXPENSE_TARGET_MISSING", "Alacaklı ilişkisi eksik"],
    ["STAGE_EXPENSE_FX_BASIS_POLICY_MISSING", "Dövizli matrah"],
    ["TARIFF_ITEM_MISSING", "Tarife kayıtlı değil"],
    ["OPENING_EXPENSE_PRINCIPAL_MISSING", "Asıl alacak kayıtlı değil"],
    ["OPENING_EXPENSE_PRINCIPAL_BASIS_UNDECIDED", "Peşin harç matrahı belirlenmedi"],
    ["OPENING_EXPENSE_PRINCIPAL_CONFLICT", "Alacak kayıtları uyuşmuyor"],
    ["INTEREST_RATE_UNAVAILABLE", "Faiz oranı eksik"],
    ["DUE_CANONICAL_BINDING_AMBIGUOUS", "Alacak kaydının bağı okunamadı"],
    ["DUE_CANONICAL_CURRENCY_MISMATCH", "Alacak kaydının bağı okunamadı"],
  ])("oluşturulamayan neden (%s): sunucu metni ve neden etiketi görünür, oluşturma düğmesi YOK", async (reasonCode, label) => {
    apiGet.mockResolvedValue(durum([stageGap({ reasonCode, message: "Sunucu nedeni.", creatable: false })], { available: reasonCode !== "EXPENSE_TARGET_MISSING", selectionRequired: false, candidates: [] }));
    render(<AutomaticExpenseSetNotice caseId="case-1" />);

    expect(await screen.findByText("Sunucu nedeni.")).toBeInTheDocument();
    expect(screen.getByText(label)).toBeInTheDocument();
    expect(screen.getByTestId("otomatik-masraf-seti-satir")).toHaveAttribute("data-reason", reasonCode);
    expect(screen.queryByRole("button", { name: "Masraf setini oluştur" })).toBeNull();
  });

  it("HEDEF SEÇİMİ GEREKLİ: hedef seçilmeden düğme kapalıdır; seçilince aşama seti geçiş kimliği ve hedefle oluşturulur, sonra durum yeniden okunur", async () => {
    apiGet.mockResolvedValueOnce(durum([stageGap()])).mockResolvedValue(durum([]));
    apiPost.mockResolvedValue({ data: { id: "talep-1" } });
    const onCreated = vi.fn();
    render(<AutomaticExpenseSetNotice caseId="case-1" onCreated={onCreated} />);

    expect(await screen.findByText("Hedef seçimi gerekli")).toBeInTheDocument();
    expect(createButtons()[0]).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Yeniden Tebligat Masrafları masraf hedefi"), { target: { value: "client-b" } });
    const button = createButtons()[0];
    fireEvent.click(button);
    fireEvent.click(button); // çift tıklama

    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(apiPost).toHaveBeenCalledTimes(1);
    expect(apiPost).toHaveBeenCalledWith("/expense-requests/case/case-1/stage/RE_NOTIFICATION", { automationTransitionId: "gecis-1", clientId: "client-b" });
    expect(JSON.stringify(apiPost.mock.calls[0][1])).not.toContain("idempotencyKey"); // anahtar istemciden gitmez
    await waitFor(() => expect(apiGet).toHaveBeenCalledTimes(2));
    expect(await screen.findByTestId("otomatik-masraf-seti-sonuc")).toHaveTextContent("Yeniden Tebligat Masrafları oluşturuldu.");
  });

  it("AÇILIŞ SETİ: açılış ucundan seçilen hedefle oluşturulur", async () => {
    apiGet.mockResolvedValueOnce(durum([openingGap()])).mockResolvedValue(durum([]));
    apiPost.mockResolvedValue({ data: { id: "talep-1" } });
    render(<AutomaticExpenseSetNotice caseId="case-1" />);

    fireEvent.change(await screen.findByLabelText("Takip Açılış Masrafları masraf hedefi"), { target: { value: "client-a" } });
    fireEvent.click(createButtons()[0]);

    await waitFor(() => expect(apiPost).toHaveBeenCalledWith("/expense-requests/case/case-1/opening", { clientId: "client-a" }));
  });

  it("BEKLENMEYEN HATA (tek alacaklı): hedef sorulmaz; set geçiş kimliğiyle oluşturulur", async () => {
    apiGet.mockResolvedValueOnce(durum([stageGap({ reasonCode: "AUTOMATIC_EXPENSE_SET_UNEXPECTED_FAILURE", message: "Beklenmeyen hata: sunucu metni." })], { selectionRequired: false, candidates: [CANDIDATES[0]] })).mockResolvedValue(durum([]));
    apiPost.mockResolvedValue({ data: { id: "talep-1" } });
    render(<AutomaticExpenseSetNotice caseId="case-1" />);

    expect(await screen.findByText("Beklenmeyen hata")).toBeInTheDocument();
    expect(screen.queryByRole("combobox")).toBeNull();
    fireEvent.click(createButtons()[0]);

    await waitFor(() => expect(apiPost).toHaveBeenCalledWith("/expense-requests/case/case-1/stage/RE_NOTIFICATION", { automationTransitionId: "gecis-1", clientId: undefined }));
  });

  it("sunucu reddederse neden satırda görünür ve durum yeniden okunur; satır kaybolmaz", async () => {
    apiGet.mockResolvedValue(durum([stageGap()]));
    apiPost.mockRejectedValue(Object.assign(new Error("HTTP 400"), { body: { code: "EXPENSE_TARGET_INVALID", message: "Masraf hedefi bu dosyanın uygun alacaklıları arasında değil." } }));
    render(<AutomaticExpenseSetNotice caseId="case-1" />);

    fireEvent.change(await screen.findByLabelText("Yeniden Tebligat Masrafları masraf hedefi"), { target: { value: "client-a" } });
    fireEvent.click(createButtons()[0]);

    expect(await screen.findByRole("alert")).toHaveTextContent("uygun alacaklıları arasında değil");
    await waitFor(() => expect(apiGet).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId("otomatik-masraf-seti-satir")).toBeInTheDocument();
  });

  it("ÇAKIŞMA (set başka hedefle zaten oluşturulmuş): eksik kalmasa da hata görünür kalır ve masraf listesi yenilenir", async () => {
    apiGet.mockResolvedValueOnce(durum([stageGap()])).mockResolvedValue(durum([]));
    apiPost.mockRejectedValue(Object.assign(new Error("HTTP 409"), { body: { code: "IDEMPOTENCY_KEY_CONFLICT", message: "Aynı idempotencyKey farklı içerikle kullanılamaz." } }));
    const onCreated = vi.fn();
    render(<AutomaticExpenseSetNotice caseId="case-1" onCreated={onCreated} />);

    fireEvent.change(await screen.findByLabelText("Yeniden Tebligat Masrafları masraf hedefi"), { target: { value: "client-a" } });
    fireEvent.click(createButtons()[0]);

    await waitFor(() => expect(screen.queryByTestId("otomatik-masraf-seti-satir")).toBeNull());
    expect(screen.getByRole("alert")).toHaveTextContent("başka bir hedefle zaten oluşturulmuş");
    expect(onCreated).toHaveBeenCalledTimes(1);
  });

  it("ÇAKIŞMA + başka eksik duruyor: çakışan satır kalksa da hata kutunun üstünde görünür kalır", async () => {
    apiGet.mockResolvedValueOnce(durum([openingGap(), stageGap()])).mockResolvedValue(durum([openingGap()]));
    apiPost.mockRejectedValue(Object.assign(new Error("HTTP 409"), { body: { code: "IDEMPOTENCY_KEY_CONFLICT", message: "Aynı idempotencyKey farklı içerikle kullanılamaz." } }));
    render(<AutomaticExpenseSetNotice caseId="case-1" />);

    fireEvent.change(await screen.findByLabelText("Yeniden Tebligat Masrafları masraf hedefi"), { target: { value: "client-a" } });
    fireEvent.click(createButtons()[1]);

    await waitFor(() => expect(screen.getAllByTestId("otomatik-masraf-seti-satir")).toHaveLength(1));
    expect(screen.getByRole("alert")).toHaveTextContent("başka bir hedefle zaten oluşturulmuş");
    expect(screen.getByText("Takip Açılış Masrafları")).toBeInTheDocument();
  });
});
