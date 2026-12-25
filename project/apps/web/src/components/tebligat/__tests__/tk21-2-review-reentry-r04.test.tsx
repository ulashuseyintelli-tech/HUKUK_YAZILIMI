import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { api } from "@/lib/api";
import { TebligatPanel } from "../TebligatPanel";
import { TebligatPanel as CaseTebligatPanel } from "@/components/case/TebligatPanel";

/**
 * FINAL R04 ADR-3 üçüncü tur: "TK 21/2 uygulanamaz" kararıyla çelişen muhtar sonucu kullanıcıdan sonucu yeniden girmesini ister;
 * bunu yapacağı düğme iki tebligat panelinde de görünür. Sunucunun işaretlemediği sonuç yeniden girilemez (eski davranış).
 */
const row = (over: object = {}) => ({
  id: "t1", caseId: "c1", tebligatType: "ODEME_EMRI", addressType: "MERNIS", addressText: "Sentetik Sk. 1", recipientName: "Sentetik Alıcı",
  channel: "PTT", status: "MUHTARLIGA_BIRAKILDI", pttResult: "MUHTARLIGA_BIRAKILDI", preparedAt: "2026-07-01T10:00:00.000Z", createdAt: "2026-07-01T10:00:00.000Z", ...over,
});
const SUMMARY = { total: 1, hazirlanan: 0, gonderilen: 0, teslimEdilen: 0, iadeGelen: 0, tebligEdilmisSayilan: 0, bekleyenIslem: 1 };

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const PANELS = [
  ["dosya kartı", (data: object, readOnly: boolean) => {
    vi.spyOn(api, "get").mockImplementation((async (url: string) => ({ data: url.includes("/summary") ? SUMMARY : url.includes("/tebligat/case") ? [data] : null })) as never);
    render(<TebligatPanel caseId="c1" readOnly={readOnly} />);
  }],
  ["dosya sekmesi", (data: object, readOnly: boolean) => {
    vi.spyOn(api, "getTebligatsByCase").mockResolvedValue([data] as never);
    vi.spyOn(api, "getTebligatSummary").mockResolvedValue(SUMMARY as never);
    render(<CaseTebligatPanel caseId="c1" readOnly={readOnly} />);
  }],
] as const;
const entry = () => screen.queryByRole("button", { name: /PTT Sonucu Gir/ });

describe.each(PANELS)("TK 21/2 kararıyla çelişen posta sonucu — %s", (_label, open) => {
  it("inceleme beklediği yazar ve sonuç yeniden girilebilir", async () => {
    open(row({ tk21_2ReviewRequired: true }), false);
    expect(await screen.findByText(/TK 21\/2 uygulanamaz kararı var: sonucu inceleyin/)).toBeTruthy();
    fireEvent.click(entry()!);
    expect(screen.getByRole("heading", { name: /^PTT Sonucu/ })).toBeTruthy(); // sonuç penceresi açıldı
  });

  it("salt okuma yüzeyinde inceleme görünür, düğme yoktur", async () => {
    open(row({ tk21_2ReviewRequired: true }), true);
    expect(await screen.findByText(/sonucu inceleyin/)).toBeTruthy();
    expect(entry()).toBeNull();
  });

  it("çelişmeyen sonuçta düğme ve uyarı yoktur; gönderilmiş tebligatta düğme sürer", async () => {
    open(row({ tk21_2ReviewRequired: false }), false);
    await screen.findByText("Sentetik Alıcı");
    expect([entry(), screen.queryByText(/sonucu inceleyin/)]).toEqual([null, null]);
    cleanup();
    open(row({ status: "GONDERILDI", pttResult: undefined }), false);
    await screen.findByText("Sentetik Alıcı");
    expect(entry()).toBeTruthy();
  });
});
