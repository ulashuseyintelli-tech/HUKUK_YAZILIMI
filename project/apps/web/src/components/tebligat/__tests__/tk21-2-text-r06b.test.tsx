import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { api } from "@/lib/api";
import { TebligatPanel } from "../TebligatPanel";

/** FINAL R06b S21 K4: TK 21/2 için "ihbar + 15 gün" yazılmaz; sunucunun okumadığı 21/1 - 21/2 seçimi ekranda sunulmaz. */
const ROW = {
  id: "t1", caseId: "c1", tebligatType: "ODEME_EMRI", addressType: "MERNIS", addressText: "Sentetik Sk. 1", recipientName: "Sentetik Alıcı",
  channel: "PTT", status: "GONDERILDI", preparedAt: "2026-07-01T10:00:00.000Z", createdAt: "2026-07-01T10:00:00.000Z",
};

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("PTT sonucu penceresi", () => {
  it("MERNİS adresinde muhtar sonucu: 15 gün ve etkisiz rejim seçimi yoktur, ihbar tarihi sorulur ve gönderilir", async () => {
    vi.stubGlobal("alert", vi.fn());
    vi.spyOn(api, "get").mockImplementation((async (url: string) => ({ data: url.includes("/tebligat/case") ? [ROW] : null })) as never);
    const post = vi.spyOn(api, "post").mockResolvedValue({ data: {} } as never);
    render(<TebligatPanel caseId="c1" />);
    fireEvent.click(await screen.findByRole("button", { name: /PTT Sonucu Gir/ }));
    const form = document.querySelector("form")!;
    fireEvent.change(form.querySelector("select")!, { target: { value: "MUHTARLIGA_BIRAKILDI" } });
    expect(form.textContent).not.toMatch(/15 gün/);
    expect(form.querySelectorAll("select")).toHaveLength(1);
    expect(form.textContent).toMatch(/adres kaydındaki karara bakılır/);
    const [, , notice] = [...form.querySelectorAll<HTMLInputElement>('input[type="date"]')];
    fireEvent.change(notice, { target: { value: "2026-07-10" } });
    fireEvent.submit(form);
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1]).toMatchObject({ pttResult: "MUHTARLIGA_BIRAKILDI", ilanDate: "2026-07-10" });
    expect(post.mock.calls[0][1]).not.toHaveProperty("tk21Type");
  });
});
