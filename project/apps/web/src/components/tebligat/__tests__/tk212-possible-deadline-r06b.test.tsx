import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { api } from "@/lib/api";
import { DebtorRow } from "@/components/debtor/DebtorRow";
import { TebligatPanel as CaseTebligatPanel } from "@/components/case/TebligatPanel";
import { TebligatPanel } from "../TebligatPanel";

/**
 * FINAL R06b S21 K7: TK 21/2 incelemesi bekleyen tebligatta sunucunun inceleme metni iki tebligat panelinde ve borçlu listesinde görünür.
 * Dosya sekmesindeki posta sonucu formu muhtara bırakılma ve ihbar tarihini de alır.
 */
// Beklenti DEĞİŞTİ (owner kararı 27.12.2026, soru 27): tahmini son gün hiçbir yerde gösterilmez.
const REVIEW = { text: "Hesaplanamadı, mazbatayı hemen inceleyin. TK 21/2 kararı yok. İnceleme beklemek süreyi durdurmaz." };
const row = (over: object = {}) => ({
  id: "t1", caseId: "c1", tebligatType: "ODEME_EMRI", addressType: "MERNIS", addressText: "Sentetik Sk. 1", recipientName: "Sentetik Alıcı",
  channel: "PTT", status: "MUHTARLIGA_BIRAKILDI", pttResult: "MUHTARLIGA_BIRAKILDI", preparedAt: "2026-07-01T10:00:00.000Z", createdAt: "2026-07-01T10:00:00.000Z", ...over,
});
const SUMMARY = { total: 1, hazirlanan: 0, gonderilen: 0, teslimEdilen: 0, iadeGelen: 0, tebligEdilmisSayilan: 0, bekleyenIslem: 1 };
const openCaseTab = (data: object) => {
  vi.spyOn(api, "getTebligatsByCase").mockResolvedValue([data] as never);
  vi.spyOn(api, "getTebligatSummary").mockResolvedValue(SUMMARY as never);
  render(<CaseTebligatPanel caseId="c1" />);
};

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("R06b S21 K7 — inceleme metni", () => {
  it("dosya kartı ve dosya sekmesinde sunucunun metni görünür", async () => {
    vi.spyOn(api, "get").mockImplementation((async (url: string) => ({ data: url.includes("/summary") ? SUMMARY : url.includes("/tebligat/case") ? [row({ tk21_2ReviewRequired: true, tk21_2Review: REVIEW })] : null })) as never);
    render(<TebligatPanel caseId="c1" />);
    expect(await screen.findByText(REVIEW.text)).toBeTruthy();
    cleanup();
    openCaseTab(row({ tk21_2ReviewRequired: true, tk21_2Review: REVIEW }));
    expect(await screen.findByText(REVIEW.text)).toBeTruthy();
  });

  it("borçlu satırında görünür; incelemesi olmayan borçluda görünmez", () => {
    const debtor = { id: "d1", caseDebtorId: "cd1", displayName: "Sentetik Borçlu", personType: "REAL", role: "BORCLU", lifecycleStatus: "ACTIVE", serviceStatus: "NOT_STARTED", serviceLabel: "Muhtara bırakıldı — inceleme bekliyor", alertCount: 0, alertLevel: "NONE", issues: [] };
    const { rerender } = render(<DebtorRow debtor={{ ...debtor, tk21_2Review: REVIEW } as never} />);
    expect(screen.getByText(REVIEW.text)).toBeTruthy();
    expect(screen.getByText("Muhtara bırakıldı — inceleme bekliyor")).toBeTruthy();
    rerender(<DebtorRow debtor={debtor as never} />);
    expect(screen.queryByText(/Hesaplanamadı/)).toBeNull();
  });
});

describe("R06b S21 K7 — dosya sekmesinde posta sonucu formu", () => {
  const openForm = async () => {
    vi.spyOn(window, "alert").mockImplementation(() => undefined);
    const save = vi.spyOn(api, "recordPttResult").mockResolvedValue({ message: "Kaydedildi" } as never);
    openCaseTab(row({ status: "GONDERILDI", pttResult: undefined }));
    fireEvent.click(await screen.findByRole("button", { name: /PTT Sonucu Gir/ }));
    return save;
  };
  const choose = (value: string) => fireEvent.change(screen.getByRole("combobox"), { target: { value } });
  const submit = () => fireEvent.click(screen.getByRole("button", { name: /^Kaydet/ }));

  it("muhtara bırakılma ve ihbar tarihi alınır ve gönderilir", async () => {
    const save = await openForm();
    expect(screen.queryByLabelText(/İhbar Yapıştırma Tarihi/)).toBeNull();
    choose("MUHTARLIGA_BIRAKILDI");
    fireEvent.change(screen.getByLabelText(/Muhtarlığa Bırakılma Tarihi/), { target: { value: "2026-07-21" } });
    fireEvent.change(screen.getByLabelText(/İhbar Yapıştırma Tarihi/), { target: { value: "2026-07-20" } });
    submit();
    await waitFor(() => expect(save).toHaveBeenCalledWith("t1", expect.objectContaining({ pttResult: "MUHTARLIGA_BIRAKILDI", muhtarlikDate: "2026-07-21", ilanDate: "2026-07-20" })));
  });

  it("sonuç değiştirilirse muhtar tarihleri gönderilmez", async () => {
    const save = await openForm();
    choose("MUHTARLIGA_BIRAKILDI");
    fireEvent.change(screen.getByLabelText(/İhbar Yapıştırma Tarihi/), { target: { value: "2026-07-20" } });
    choose("TASINMIS");
    fireEvent.change(screen.getByLabelText(/^Tarih/), { target: { value: "2026-07-21" } }); // bugünle dolu açılmaz, zorunludur (soru 27/a)
    submit();
    await waitFor(() => expect(save).toHaveBeenCalled());
    expect(save.mock.calls[0][1]).toMatchObject({ pttResult: "TASINMIS", muhtarlikDate: undefined, ilanDate: undefined });
  });
});
