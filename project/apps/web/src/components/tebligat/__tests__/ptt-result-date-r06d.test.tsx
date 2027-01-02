import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { api } from "@/lib/api";
import { TebligatPanel as CaseTebligatPanel } from "@/components/case/TebligatPanel";
import { TebligatPanel } from "../TebligatPanel";

/**
 * R06d 27/a: posta sonucu formu bugünün tarihiyle açılmaz. Muhtara bırakılan ve imtina edilen evrakta tarihsiz sonuç incelemeye düşer;
 * öteki sonuçlarda tarih kullanıcıdan istenir, sunucu bugünü yazmasın.
 */
const ROW = {
  id: "t1", caseId: "c1", caseDebtorId: "cd1", tebligatType: "ODEME_EMRI", addressType: "BILINEN", addressText: "Sentetik Sk. 1", recipientName: "Sentetik Alıcı",
  channel: "PTT", status: "GONDERILDI", preparedAt: "2026-07-01T10:00:00.000Z", createdAt: "2026-07-01T10:00:00.000Z",
};
const SUMMARY = { total: 1, hazirlanan: 0, gonderilen: 1, teslimEdilen: 0, iadeGelen: 0, tebligEdilmisSayilan: 0, bekleyenIslem: 0 };

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

/** Kaydedilen gövdeyi döndürür. */
const PANELS = [
  ["dosya kartı", () => {
    vi.spyOn(api, "get").mockImplementation((async (url: string) => ({ data: url.includes("/summary") ? SUMMARY : url.includes("/tebligat/case") ? [ROW] : null })) as never);
    const save = vi.spyOn(api, "post").mockResolvedValue({ data: { message: "Kaydedildi" } } as never);
    render(<TebligatPanel caseId="c1" />);
    return save;
  }],
  ["dosya sekmesi", () => {
    vi.spyOn(api, "getTebligatsByCase").mockResolvedValue([ROW] as never);
    vi.spyOn(api, "getTebligatSummary").mockResolvedValue(SUMMARY as never);
    const save = vi.spyOn(api, "recordPttResult").mockResolvedValue({ message: "Kaydedildi" } as never);
    render(<CaseTebligatPanel caseId="c1" />);
    return save;
  }],
] as const;

describe.each(PANELS)("posta sonucu tarihi — %s", (_label, open) => {
  const start = async (result: string) => {
    vi.spyOn(window, "alert").mockImplementation(() => undefined);
    const save = open();
    fireEvent.click(await screen.findByRole("button", { name: /PTT Sonucu Gir/ }));
    fireEvent.change(screen.getByRole("combobox"), { target: { value: result } });
    return save;
  };
  const date = () => screen.getByLabelText<HTMLInputElement>(/^(Sonuç Tarihi|Tarih)/);
  const submit = () => fireEvent.click(screen.getByRole("button", { name: /^Kaydet/ }));

  it("tarih boş açılır; teslim sonucunda zorunludur", async () => {
    await start("TESLIM_EDILDI");
    expect([date().value, date().required]).toEqual(["", true]);
  });

  it.each(["MUHTARLIGA_BIRAKILDI", "IMTINA"])("%s: tarihsiz kaydedilir ve boş tarih gönderilmez; muhtarlığa bırakılma tarihi sorulur", async (result) => {
    const save = await start(result);
    expect([date().required, screen.getByLabelText<HTMLInputElement>(/Muhtarlığa Bırakılma Tarihi/).value]).toEqual([false, ""]);
    submit();
    await waitFor(() => expect(save).toHaveBeenCalled());
    expect(save.mock.calls[0][1]).toMatchObject({ pttResult: result, pttResultDate: undefined, muhtarlikDate: undefined });
  });

  it("imtinada girilen muhtarlık tarihi gönderilir", async () => {
    const save = await start("IMTINA");
    fireEvent.change(screen.getByLabelText(/Muhtarlığa Bırakılma Tarihi/), { target: { value: "2026-07-21" } });
    submit();
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ pttResult: "IMTINA", muhtarlikDate: "2026-07-21" })));
  });
});
