import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { api } from "@/lib/api";
import { CrossFileAddressPanel } from "../CrossFileAddressPanel";

/**
 * FINAL R04 (R03D-07): panel, sunucunun gerçek yanıt alanlarını okur (cross-file.service `CrossFileAddressDto`: addressId, fromCaseId,
 * fromCaseFileNumber). Önceki sahteler `id` / `fromCase` taşıyordu; gerçek yanıtta panel çöküyor, kopyalama tanımsız kimlikle gidiyordu.
 */
const served = (over: Record<string, unknown> = {}) => ({
  addressId: "a1", street: "Sentetik Sk. 1", city: "Ankara", fullText: "Sentetik Sk. 1, Ankara", source: "USER_INPUT", verified: false,
  fromCaseId: "c2", fromCaseFileNumber: "S-2", notificationSuccess: false, ...over,
});

describe("diğer dosya adresleri paneli — sunucu sözleşmesi", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("kaynak dosyanın numarasını gösterir; kopyalama adresin kimliğiyle gider", async () => {
    vi.spyOn(api, "getCrossFileAddresses").mockResolvedValue([served(), served({ addressId: "a2", fullText: "Sentetik Sk. 2, Ankara", fromCaseFileNumber: "S-3" })] as never);
    const copy = vi.spyOn(api, "copyAddressToCase").mockResolvedValue({ success: true, newAddressId: "n1" } as never);
    render(<CrossFileAddressPanel debtorId="d1" currentCaseId="c1" />);
    expect(await screen.findByText("S-2")).toBeTruthy();
    expect(screen.getByText("S-3")).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "Kopyala" })[0]);
    expect(await screen.findByText("Kopyalandı")).toBeTruthy();
    expect(copy).toHaveBeenCalledWith("a1", "d1");
    expect(screen.getAllByRole("button", { name: "Kopyala" })).toHaveLength(1);
  });

  it("street/city ile kayıtlı, tam metni olmayan adres boş satır göstermez", async () => {
    vi.spyOn(api, "getCrossFileAddresses").mockResolvedValue([served({ fullText: undefined })] as never);
    render(<CrossFileAddressPanel debtorId="d1" currentCaseId="c1" />);
    expect(await screen.findByText("Sentetik Sk. 1")).toBeTruthy();
  });

  it("sunucu kopyalamadıysa (adres zaten var) 'Kopyalandı' yazmaz", async () => {
    vi.spyOn(api, "getCrossFileAddresses").mockResolvedValue([served()] as never);
    vi.spyOn(api, "copyAddressToCase").mockResolvedValue({ success: false, message: "Bu adres zaten mevcut", existingAddressId: "x" } as never);
    const copied = vi.fn();
    render(<CrossFileAddressPanel debtorId="d1" currentCaseId="c1" onAddressCopied={copied} />);
    fireEvent.click(await screen.findByRole("button", { name: "Kopyala" }));
    expect(await screen.findByText("Bu adres zaten mevcut")).toBeTruthy();
    expect(screen.queryByText("Kopyalandı")).toBeNull();
    expect(copied).not.toHaveBeenCalled();
  });
});
