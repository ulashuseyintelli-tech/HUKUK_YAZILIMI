import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { api, type UyapQueryDTO } from "@/lib/api";
import { UyapQueryResponseModal } from "../UyapQueryResponseModal";

/**
 * FINAL R03 düzeltmesi 2-C (Y-30), altıncı tur: borçlunun kendi adresini bildirmeyen sorguda yanıt penceresi uyarır; adres
 * doğrulanmadıysa nedeni pencere kapanmadan gösterilir.
 */
const WARNING = "Bu sorgunun bildirdiği: aile üyelerinin adresi. Girilen adres borçluya ait doğrulanmış adres sayılmaz.";
const query = (over: Partial<UyapQueryDTO> = {}): UyapQueryDTO =>
  ({ id: "q1", caseDebtorId: "cd1", queryType: "NUFUS_ADRES", queryCode: "AA", status: "PENDING", requestedAt: "2026-01-01T00:00:00.000Z", addressesFound: 0, ...over });

const open = (over: Partial<UyapQueryDTO> = {}) => {
  const [onClose, onSuccess] = [vi.fn(), vi.fn()];
  render(<UyapQueryResponseModal open onClose={onClose} onSuccess={onSuccess} query={query(over)} />);
  return { onClose, onSuccess };
};
const submit = () => {
  fireEvent.click(screen.getByRole("button", { name: /Adres Ekle/ }));
  fireEvent.change(screen.getByPlaceholderText("Tam adres..."), { target: { value: "Sentetik Sk. 1" } });
  fireEvent.click(screen.getByRole("button", { name: "Sonucu Kaydet" }));
};
const answers = (addressNotices?: object[]) => {
  vi.spyOn(api, "processUyapQueryAddresses").mockResolvedValue({ addresses: [], addressNotices: [] } as never);
  return vi.spyOn(api, "recordUyapQueryResponse").mockResolvedValue({ ...query({ status: "COMPLETED" }), addressNotices } as never);
};

describe("UYAP yanıt penceresi", () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it("uyarı yalnız sunucu uyarı gönderdiğinde ve adres girilebilen durumda görünür", () => {
    open({ queryType: "AILE", queryCode: "AN", addressNotice: WARNING });
    expect(screen.getByText(WARNING)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Sonuç Yok/ }));
    expect(screen.queryByText(WARNING)).toBeNull();
    cleanup();
    open();
    expect(screen.queryByText(/doğrulanmış adres sayılmaz/)).toBeNull();
  });

  it("doğrulanmayan adresin nedeni gösterilir; pencere kullanıcı kapatınca kapanır ve liste o zaman yenilenir", async () => {
    const record = answers([{ address: "Sentetik Sk. 1", code: "FIELD_VISIT_ABSENT", message: "Adres doğrulanmadı: son saha sonucu." }]);
    const { onClose, onSuccess } = open();
    submit();
    await screen.findByText(/Adres doğrulanmadı: son saha sonucu\./);
    expect(screen.getByText("Sentetik Sk. 1")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sonucu Kaydet" })).toBeNull();
    expect([onClose.mock.calls.length, onSuccess.mock.calls.length]).toEqual([0, 0]);
    fireEvent.click(screen.getByRole("button", { name: "Tamam" }));
    expect([onClose.mock.calls.length, onSuccess.mock.calls.length, record.mock.calls.length]).toEqual([1, 1, 1]);
  });

  it("neden gösterilirken sağ üstteki düğmeyle kapatmak da listeyi yeniler", async () => {
    answers([{ address: "Sentetik Sk. 1", code: "ADDED_UNVERIFIED", message: "Adres doğrulanmamış olarak eklendi." }]);
    const { onClose, onSuccess } = open();
    submit();
    await screen.findByText(/doğrulanmamış olarak eklendi/);
    fireEvent.click(screen.getByRole("button", { name: "Kapat" }));
    expect([onClose.mock.calls.length, onSuccess.mock.calls.length]).toEqual([1, 1]);
  });

  it.each([[[]], [undefined]])("bildirilecek neden yoksa pencere eskisi gibi kendiliğinden kapanır (%j)", async (notices) => {
    answers(notices);
    const { onClose, onSuccess } = open();
    submit();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(onSuccess).toHaveBeenCalledTimes(1);
  });
});
