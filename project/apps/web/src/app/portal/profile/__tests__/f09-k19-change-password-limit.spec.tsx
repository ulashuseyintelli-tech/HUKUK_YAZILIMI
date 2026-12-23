import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import PortalProfilePage from "@/app/portal/profile/page";
import { PORTAL_SESSION_REJECTED_EVENT } from "@/lib/portal-session";

/** F09 K19 — parola değiştirmede deneme sınırı dolunca müvekkil nedeni ve bekleme süresini görür, oturumu sürer. */
describe("PortalProfilePage — şifre değiştirme deneme sınırı (429)", () => {
  const LIMITED = "Mevcut şifre çok fazla kez yanlış girildi. 5 dakika sonra tekrar deneyin.";
  const fetchMock = vi.fn();
  const rejectedEvents = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    rejectedEvents.mockClear();
    vi.stubGlobal("fetch", fetchMock);
    localStorage.setItem("portal_token", "T1");
    localStorage.setItem("portal_user", JSON.stringify({ clientName: "Sentetik Müvekkil" }));
    window.addEventListener(PORTAL_SESSION_REJECTED_EVENT, rejectedEvents);
  });
  afterEach(() => {
    window.removeEventListener(PORTAL_SESSION_REJECTED_EVENT, rejectedEvents);
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  const submit = async (values: string[]) => {
    const inputs = document.querySelectorAll("form input");
    values.forEach((value, index) => fireEvent.change(inputs[index], { target: { value } }));
    await act(async () => { fireEvent.submit(document.querySelector("form")!); });
  };

  it("429 → sunucunun nedeni ve süresi görünür, başarı yazmaz, oturum korunur; süre dolunca aynı formdan yeniden denenir", async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 429, json: async () => ({ statusCode: 429, message: LIMITED, retryAfter: 300 }) });
    render(<PortalProfilePage />);
    await submit(["SentetikEski1!", "SentetikYeni1!", "SentetikYeni1!"]);
    expect(screen.getByText(LIMITED)).toBeTruthy();
    expect(screen.queryByText("Şifreniz başarıyla değiştirildi")).toBeNull();
    expect(localStorage.getItem("portal_token")).toBe("T1");
    expect(localStorage.getItem("portal_user")).not.toBeNull();
    expect(rejectedEvents).not.toHaveBeenCalled();

    fetchMock.mockResolvedValueOnce({ ok: true, status: 201, json: async () => ({ success: true }) });
    await act(async () => { fireEvent.submit(document.querySelector("form")!); });
    expect(screen.getByText("Şifreniz başarıyla değiştirildi")).toBeTruthy();
    expect(screen.queryByText(LIMITED)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
