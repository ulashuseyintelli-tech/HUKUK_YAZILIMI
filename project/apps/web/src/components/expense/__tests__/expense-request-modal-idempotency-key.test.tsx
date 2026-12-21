/**
 * Masraf talebi penceresi — oluşturma isteğinin İSTEK ANAHTARI yaşam döngüsü (F06 R03 PR-1).
 *
 * Ölçülen kusur: pencere oluşturma isteğinde anahtar göndermiyordu; yanıtı kaybolan istek yeniden denendiğinde sunucu ikinci
 * talebi yazıyordu (koruma yalnız pencere içi bayraktı).
 *
 * Sözleşme: anahtar kullanıcı işlemi başına tektir — yanıt kaybında ve yeniden denemede AYNI anahtar gider; form içeriği
 * değişince ya da talep oluşup form sıfırlandıktan sonra YENİ anahtar üretilir; anahtarsız istek gönderilmez. Yalnız ağ
 * katmanı (`@/lib/api`) taklit edilir.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ExpenseRequestModal } from "../ExpenseRequestModal";
import { api } from "@/lib/api";

vi.mock("@/lib/api", () => ({
  api: {
    getCostPackages: vi.fn(),
    getExpenseCatalog: vi.fn(),
    computeExpenseRequest: vi.fn(),
    createExpenseRequestFromPackage: vi.fn(),
    createExpenseRequest: vi.fn(),
    sendExpenseRequest: vi.fn(),
    sendExpenseEmail: vi.fn(),
  },
}));

type Fn = ReturnType<typeof vi.fn>;
const mocked = api as unknown as Record<
  "getCostPackages" | "getExpenseCatalog" | "computeExpenseRequest" | "createExpenseRequestFromPackage" | "createExpenseRequest" | "sendExpenseRequest" | "sendExpenseEmail",
  Fn
>;

const PACKAGE = { code: "UYAP_PRE", name: "Sentetik paket", items: [] };
const PACKAGE_SUGGESTION = {
  packageCode: "UYAP_PRE",
  packageName: PACKAGE.name,
  items: [
    { itemCode: "BASVURMA_HARCI", label: "Başvurma Harcı", suggestedAmount: 600, finalAmount: 600, isEditable: false, sortOrder: 1 },
    { itemCode: "TEBLIGAT_GIDERI", label: "Tebligat Gideri", suggestedAmount: 15, finalAmount: 15, isEditable: true, sortOrder: 2 },
  ],
  totalSuggested: 615,
  messageTemplateCode: null,
};

const modal = (props: { isOpen?: boolean; initialPackageCode?: string } = {}) => (
  <ExpenseRequestModal
    isOpen={props.isOpen ?? true}
    onClose={() => undefined}
    caseId="case-1"
    clientId="client-1"
    targetClients={[{ clientId: "client-1", name: "Müvekkil" }, { clientId: "client-2", name: "İkinci" }]}
    clientName="Müvekkil A.Ş."
    caseFileNumber="2026/1"
    initialPackageCode={props.initialPackageCode}
  />
);

const KEY_PATTERN = /^expense-request-[0-9a-f-]{36}$/;
const createButton = () => screen.getByRole("button", { name: /^Oluştur/ });
const keyOf = (fn: Fn, call: number): string => fn.mock.calls[call][0].idempotencyKey;

async function fillManualAmount(value: string) {
  await waitFor(() => expect(mocked.getExpenseCatalog).toHaveBeenCalled());
  fireEvent.change(screen.getAllByRole("spinbutton")[0], { target: { value } });
}

describe("ExpenseRequestModal — oluşturma isteği anahtarı", () => {
  beforeEach(() => {
    for (const fn of Object.values(mocked)) fn.mockReset();
    mocked.getCostPackages.mockResolvedValue([PACKAGE]);
    mocked.getExpenseCatalog.mockResolvedValue([
      { code: "TEBLIGAT_GIDERI", officeLabel: "Tebligat Gideri", clientLabel: "Tebligat gideri", group: "ICRA_TAKIP", manualDescriptionRequired: false },
    ]);
    mocked.computeExpenseRequest.mockResolvedValue(PACKAGE_SUGGESTION);
    vi.spyOn(window, "alert").mockImplementation(() => undefined);
    vi.spyOn(window, "confirm").mockImplementation(() => true);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("YANIT KAYBI: istek hata verince aynı form yeniden gönderilirse AYNI anahtar gider", async () => {
    mocked.createExpenseRequest.mockRejectedValueOnce(new Error("Failed to fetch")).mockResolvedValueOnce({ id: "talep-1" });
    render(modal());
    await fillManualAmount("252");

    fireEvent.click(createButton());
    await waitFor(() => expect(window.alert).toHaveBeenCalledWith("Failed to fetch"));
    fireEvent.click(createButton());
    await waitFor(() => expect(mocked.createExpenseRequest).toHaveBeenCalledTimes(2));

    expect(keyOf(mocked.createExpenseRequest, 0)).toMatch(KEY_PATTERN);
    expect(keyOf(mocked.createExpenseRequest, 1)).toBe(keyOf(mocked.createExpenseRequest, 0));
  });

  it("DEĞİŞEN İÇERİK: başarısız istekten sonra tutar, hedef, vade ya da not değişirse YENİ anahtar gider", async () => {
    mocked.createExpenseRequest.mockRejectedValue(new Error("Failed to fetch"));
    render(modal());
    await fillManualAmount("252");
    const submit = async (expectedCalls: number) => {
      fireEvent.click(createButton());
      await waitFor(() => expect(mocked.createExpenseRequest).toHaveBeenCalledTimes(expectedCalls));
      await waitFor(() => expect(createButton()).not.toBeDisabled());
    };

    await submit(1);
    fireEvent.change(screen.getAllByRole("spinbutton")[0], { target: { value: "253" } });
    await submit(2);
    fireEvent.change(screen.getByLabelText("Masraf hedefi"), { target: { value: "client-2" } });
    await submit(3);
    fireEvent.change(document.querySelector('input[type="date"]') as HTMLInputElement, { target: { value: "2031-01-15" } });
    await submit(4);
    fireEvent.change(document.querySelector("textarea") as HTMLTextAreaElement, { target: { value: "Sentetik not" } });
    await submit(5);
    await submit(6); // içerik değişmedi → aynı anahtar

    const keys = [0, 1, 2, 3, 4, 5].map((call) => keyOf(mocked.createExpenseRequest, call));
    for (const key of keys) expect(key).toMatch(KEY_PATTERN);
    expect(new Set(keys.slice(0, 5)).size).toBe(5);
    expect(keys[5]).toBe(keys[4]);
    expect(mocked.createExpenseRequest.mock.calls[2][0].clientId).toBe("client-2");
  });

  it("YANIT KAYBI + KAPAT / AÇ: pencere kapatılıp aynı içerikle yeniden açılırsa AYNI anahtar gider (ikinci talep yazılmaz)", async () => {
    mocked.createExpenseRequest.mockRejectedValueOnce(new Error("Failed to fetch")).mockResolvedValueOnce({ id: "talep-1" });
    const view = render(modal());
    await fillManualAmount("252");
    fireEvent.click(createButton());
    await waitFor(() => expect(window.alert).toHaveBeenCalledWith("Failed to fetch"));

    view.rerender(modal({ isOpen: false }));
    view.rerender(modal());
    await waitFor(() => expect(createButton()).not.toBeDisabled());
    fireEvent.click(createButton());
    await waitFor(() => expect(mocked.createExpenseRequest).toHaveBeenCalledTimes(2));

    expect(mocked.createExpenseRequest.mock.calls[1][0].items).toEqual(mocked.createExpenseRequest.mock.calls[0][0].items);
    expect(keyOf(mocked.createExpenseRequest, 1)).toBe(keyOf(mocked.createExpenseRequest, 0));
  });

  it("İSTEK SÜRERKEN form kilitlidir: uçuştaki isteğin içeriği değiştirilemez", async () => {
    let release: (value: unknown) => void = () => undefined;
    mocked.createExpenseRequest.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
    render(modal());
    await fillManualAmount("252");
    fireEvent.click(createButton());
    await waitFor(() => expect(mocked.createExpenseRequest).toHaveBeenCalledTimes(1));

    expect(screen.getByLabelText("Masraf hedefi").closest("fieldset")).toBeDisabled();
    release({ id: "talep-1" });
  });

  it("BAŞARIDAN SONRA: pencere yeniden açılıp aynı içerik girilse de YENİ anahtar gider (yeni işlem)", async () => {
    mocked.createExpenseRequest.mockResolvedValue({ id: "talep-1" });
    const view = render(modal());
    await fillManualAmount("252");
    fireEvent.click(createButton());
    await waitFor(() => expect(mocked.createExpenseRequest).toHaveBeenCalledTimes(1));

    view.rerender(modal({ isOpen: false }));
    view.rerender(modal());
    await fillManualAmount("252");
    fireEvent.click(createButton());
    await waitFor(() => expect(mocked.createExpenseRequest).toHaveBeenCalledTimes(2));

    expect(keyOf(mocked.createExpenseRequest, 1)).toMatch(KEY_PATTERN);
    expect(keyOf(mocked.createExpenseRequest, 1)).not.toBe(keyOf(mocked.createExpenseRequest, 0));
  });

  it("PAKET KİPİ: paket isteği de anahtar taşır; yanıt kaybında aynı, kalem tutarı değişince yeni anahtar", async () => {
    mocked.createExpenseRequestFromPackage.mockRejectedValue(new Error("Failed to fetch"));
    render(modal({ initialPackageCode: "UYAP_PRE" }));
    await waitFor(() => expect(mocked.computeExpenseRequest).toHaveBeenCalled());
    await screen.findByText("Başvurma Harcı");
    const submit = async (expectedCalls: number) => {
      fireEvent.click(createButton());
      await waitFor(() => expect(mocked.createExpenseRequestFromPackage).toHaveBeenCalledTimes(expectedCalls));
      await waitFor(() => expect(createButton()).not.toBeDisabled());
    };

    await submit(1);
    await submit(2);
    fireEvent.change(screen.getAllByRole("spinbutton")[1], { target: { value: "20" } }); // düzenlenebilir kalem
    await submit(3);

    const keys = [0, 1, 2].map((call) => keyOf(mocked.createExpenseRequestFromPackage, call));
    expect(keys[0]).toMatch(KEY_PATTERN);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).toMatch(KEY_PATTERN);
    expect(keys[2]).not.toBe(keys[0]);
    expect(mocked.createExpenseRequest).not.toHaveBeenCalled();
  });

  it("GÜVENLİ ENTROPİ YOK: anahtar üretilemezse istek BAŞLATILMAZ ve hata görünür olur", async () => {
    mocked.createExpenseRequest.mockResolvedValue({ id: "talep-1" });
    vi.stubGlobal("crypto", {});
    try {
      render(modal());
      await fillManualAmount("252");
      fireEvent.click(createButton());
      await waitFor(() => expect(window.alert).toHaveBeenCalledWith(expect.stringContaining("Güvenli anahtar üretilemedi")));
      expect(mocked.createExpenseRequest).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
