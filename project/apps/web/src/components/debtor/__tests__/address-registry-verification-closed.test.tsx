import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { AddressListSection } from "../AddressListSection";
import { api, type AddressDTO } from "@/lib/api";

/**
 * FINAL R03 düzeltmesi 2-C (Y-30, karar 11'in dar kısmı): MERNİS / MERSİS bağlantısı yokken tekil ve toplu doğrulama
 * düğmeleri kapalıdır, nedeni ekranda yazar ve hiçbir istek gitmez. Öteki adres işlemleri açık kalır.
 */
const REASON = /Kurum bağlantısı kurulu değil/;

const address = (over: Partial<AddressDTO>): AddressDTO =>
  ({
    id: "a1", type: "MERNIS", source: "USER_INPUT", street: "Sentetik Sk. 1", city: "Ankara", fullText: "Sentetik Sk. 1, Ankara",
    legalPriority: "HIGH", canApply21_2: true, verified: false, riskFlags: [], isPrimary: false, tk21_2Applied: false,
    verificationStatus: "NOT_VERIFIED", ...over,
  }) as AddressDTO;

const CASES = [
  ["gerçek kişi, doğrulanmamış MERNİS adresi", "NATURAL", "10000000146", address({}), "Doğrula"],
  ["şirket, eskimiş ticaret sicili adresi", "LEGAL", "1234567890", address({ type: "LEGAL_CENTER", verified: true, verificationStatus: "OUTDATED" }), "Yeniden Doğrula"],
] as const;

describe("AddressListSection — kurum doğrulaması kapalı", () => {
  let fetchSpy: ReturnType<typeof vi.fn>;
  const onUpdate = vi.fn();

  beforeEach(() => {
    fetchSpy = vi.fn(() => Promise.reject(new Error("istek beklenmiyordu")));
    vi.stubGlobal("fetch", fetchSpy);
    vi.stubGlobal("alert", vi.fn());
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    onUpdate.mockReset();
  });

  const show = (row: AddressDTO, debtorType: "NATURAL" | "LEGAL", identityNo: string, readOnly = false) => {
    const view = render(
      <AddressListSection debtorId="d1" caseDebtorId="cd1" addresses={[row]} debtorType={debtorType} identityNo={identityNo} readOnly={readOnly} onUpdate={onUpdate} />,
    );
    return { ...view, openMenu: () => fireEvent.click(view.container.querySelector("svg.lucide-more-vertical, svg.lucide-ellipsis-vertical")!.closest("button")!) };
  };

  it.each(CASES)("%s: tekil ve toplu düğme kapalı, neden yazılı, istek yok", (_label, debtorType, identityNo, row, singleLabel) => {
    const { openMenu } = show(row, debtorType, identityNo);

    const all = screen.getByRole("button", { name: "Tümünü Doğrula" }) as HTMLButtonElement;
    expect(all.disabled).toBe(true);
    const reason = document.getElementById(all.getAttribute("aria-describedby")!);
    expect(reason?.textContent).toMatch(REASON);

    openMenu();
    const single = screen.getByRole("button", { name: new RegExp(`^${singleLabel}`) }) as HTMLButtonElement;
    expect(single.disabled).toBe(true);
    expect(single.textContent).toMatch(REASON);

    fireEvent.click(all);
    fireEvent.click(single);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(onUpdate).not.toHaveBeenCalled();
    expect(screen.queryByText(/Doğrulama Başarılı/)).toBeNull();
  });

  it("öteki adres işlemleri açık kalır: menüden aktif yapma isteği gider", async () => {
    const setActive = vi.spyOn(api, "setActiveAddress").mockResolvedValue(undefined as never);
    const { openMenu } = show(address({}), "NATURAL", "10000000146");
    openMenu();
    expect((screen.getByRole("button", { name: "Düzenle" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Aktif Yap" }));
    await vi.waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
    expect(setActive).toHaveBeenCalledWith("cd1", "a1");
  });

  it("kurumdan doğrulanmayan adres türünde ve salt okunur kayıtta doğrulama satırı menüde yok", () => {
    const { openMenu } = show(address({ type: "DECLARED" }), "NATURAL", "10000000146");
    openMenu();
    expect(screen.queryByRole("button", { name: /Doğrula/ })).toBeNull();
    cleanup();
    show(address({}), "NATURAL", "10000000146", true).openMenu();
    expect(screen.queryByRole("button", { name: /^Doğrula/ })).toBeNull();
  });
});
