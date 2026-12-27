import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { api, type AddressDTO, type NotificationChainDTO } from "@/lib/api";
import DebtorsPage from "@/app/(dashboard)/debtors/page";
import { AddressListSection } from "../AddressListSection";
import { legalStatusLabels } from "../address-source";
import { AddressFormModal } from "../modals/AddressFormModal";
import { NotificationChainPanel } from "../NotificationChainPanel";

vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(""), useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock("../NewDebtorModal", () => ({ NewDebtorModal: () => null }));

/**
 * FINAL R04 ADR-3 üçüncü tur: adres seçilen ve gösterilen her yerde hangi adres olduğu, kime ait olduğu ve elverişsizlik kararı görünür.
 * Kullanılmayan adresin seçimi onay ister ama engellenmez (K6). Adres türü TK 21/2 sonucu gibi yazılmaz.
 */
const address = (id: string, over: Partial<AddressDTO> = {}): AddressDTO => ({
  id, type: "MERNIS", source: "MERNIS", street: `Sentetik Sk. ${id}`, city: "Ankara", fullText: `Sentetik Sk. ${id}, Ankara`, legalPriority: "HIGH", canApply21_2: false,
  verified: true, ownAddress: "CONFIRMED", serviceEligibility: "UNDETERMINED", riskFlags: [], isPrimary: false, tk21_2Applied: false, ...over,
});
const REFUSED = address("elverissiz", { serviceEligibility: "NOT_ELIGIBLE" });
const FOREIGN = address("yakin", { ownAddress: "OTHER_OR_UNCLEAR", verified: false, responseOrigin: "aile üyelerinin adresi" });
const OWN = address("kendi");

let confirmed: ReturnType<typeof vi.fn>;
beforeEach(() => { confirmed = vi.fn(() => true); vi.stubGlobal("confirm", confirmed); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

/** Gerekçe penceresi: neden sorulduğu yazar; iki alan da dolmadan düğme kapalıdır. */
const justify = async (reason: string, basis: string, beforeConfirm: () => void) => {
  expect((await screen.findByRole("dialog")).textContent).toContain("aile üyelerinin adresi");
  const use = screen.getByRole("button", { name: "Bu adresi kullan" }) as HTMLButtonElement;
  expect(use.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("Gerekçe *"), { target: { value: reason } });
  expect(use.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("Dayanak *"), { target: { value: basis } });
  beforeConfirm();
  fireEvent.click(use);
};

describe("tebligat zinciri", () => {
  const open = async () => {
    const chain: NotificationChainDTO = {
      addresses: [REFUSED, FOREIGN, OWN].map((row) => ({ address: row, attemptCount: 0, isExhausted: false, nextInChain: false })),
      totalAttempts: 0, exhaustedCount: 0, notEligibleCount: 1, remainingCount: 2, chainStatus: "ACTIVE", recommendation: "Sentetik öneri",
    };
    vi.spyOn(api, "getNotificationChain").mockResolvedValue(chain);
    const select = vi.fn();
    render(<NotificationChainPanel debtorId="d1" onAddressSelect={select} />);
    await screen.findByText("Sentetik öneri");
    return select;
  };
  const choose = (at: number) => fireEvent.click(screen.getAllByRole("button", { name: "Seç" })[at]);

  it("aynı türdeki satırlar adresiyle ayrılır; elverişsiz ve başkasına ait olan satırda yazar", async () => {
    await open();
    const text = (id: string) => screen.getByText(new RegExp(`Sentetik Sk\\. ${id}`)).closest("[data-address-id]")!.textContent!;
    expect(text("elverissiz")).toContain("tebligata elverişsiz");
    expect(text("yakin")).toContain("aile üyelerinin adresi");
    expect(text("kendi")).not.toMatch(/elverişsiz|sayılmıyor/);
  });

  it("kullanılmayan adresin seçimi nedenini söyleyip onay ister; onaylanırsa seçilir, vazgeçilirse seçilmez", async () => {
    const select = await open();
    confirmed.mockReturnValueOnce(false);
    choose(0);
    expect(select).not.toHaveBeenCalled();
    expect(confirmed.mock.calls[0][0]).toContain("tebligata elverişsiz");
    choose(0);
    expect(select.mock.calls).toEqual([["elverissiz"]]);
  });

  it("borçluya ait sayılmayan adres gerekçe ve dayanak yazılmadan seçilmez (R06b S21 K6)", async () => {
    const select = await open();
    choose(1);
    await justify("Sentetik gerekçe", "Sentetik dayanak", () => expect(select).not.toHaveBeenCalled());
    expect([select.mock.calls, confirmed.mock.calls]).toEqual([[["yakin", { addressReason: "Sentetik gerekçe", addressBasis: "Sentetik dayanak" }]], []]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("borçlunun kullanılabilen adresi onaysız seçilir", async () => {
    const select = await open();
    choose(2);
    expect([select.mock.calls, confirmed.mock.calls]).toEqual([[["kendi"]], []]);
  });
});

it("adres kartındaki 'Aktif Yap' da aynı onayı ister", async () => {
  const setActive = vi.spyOn(api, "setActiveAddress").mockResolvedValue(undefined as never);
  render(<AddressListSection debtorId="d1" caseDebtorId="cd1" selectedAddressId="kendi" addresses={[REFUSED]} onUpdate={vi.fn()} />);
  const activate = async () => {
    fireEvent.click(document.querySelector("button .lucide-ellipsis-vertical, button .lucide-more-vertical")!.closest("button")!);
    fireEvent.click(await screen.findByText("Aktif Yap"));
  };
  confirmed.mockReturnValueOnce(false);
  await activate();
  expect(setActive).not.toHaveBeenCalled();
  await activate();
  await waitFor(() => expect(setActive).toHaveBeenCalledWith("cd1", "elverissiz"));
});

it("adres kartındaki 'Aktif Yap' başkasının adresinde gerekçe ve dayanak ister; sunucuya ikisi de gider (R06b S21 K6)", async () => {
  const setActive = vi.spyOn(api, "setActiveAddress").mockResolvedValue(undefined as never);
  render(<AddressListSection debtorId="d1" caseDebtorId="cd1" selectedAddressId="kendi" addresses={[FOREIGN]} onUpdate={vi.fn()} />);
  fireEvent.click(document.querySelector("button .lucide-ellipsis-vertical, button .lucide-more-vertical")!.closest("button")!);
  fireEvent.click(await screen.findByText("Aktif Yap"));
  await justify("Sentetik gerekçe", "Sentetik dayanak", () => expect(setActive).not.toHaveBeenCalled());
  await waitFor(() => expect(setActive).toHaveBeenCalledWith("cd1", "yakin", { addressReason: "Sentetik gerekçe", addressBasis: "Sentetik dayanak" }));
});

it("seçili adresin kayıtlı gerekçesi ve dayanağı listede görünür", () => {
  render(<AddressListSection debtorId="d1" caseDebtorId="cd1" selectedAddressId="yakin" addresses={[FOREIGN]} onUpdate={vi.fn()} selectionJustification={{ addressReason: "Sentetik gerekçe", addressBasis: "Sentetik dayanak", selectedAt: "2026-07-20T09:00:00.000Z" }} />);
  expect(screen.getByText(/Seçim gerekçesi: Sentetik gerekçe\. Dayanak: Sentetik dayanak\./)).toBeTruthy();
});

it.each([["NATURAL", /Tür seçimi TK 21\/2 uygulanabilirliğini belirlemez/], ["LEGAL", /Ticaret sicili merkezinde TK 21\/2 uygulanmaz/]] as const)("adres formunda tür TK 21/2 sonucu gibi yazılmaz (%s)", (debtorType, text) => {
  render(<AddressFormModal isOpen onClose={vi.fn()} onSave={vi.fn()} debtorId="d1" debtorType={debtorType} />);
  expect(screen.getByText(text)).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/✓ TK 21\/2/);
});

it("Borçlular sayfasındaki kartta elverişlilik ve TK 21/2 kararı görünür", async () => {
  const debtor = {
    id: "dbt-1", type: "INDIVIDUAL", name: "Sentetik Borçlu", firstName: "Sentetik", lastName: "Borçlu", activeCasesCount: 0, createdAt: "2026-01-01T00:00:00.000Z",
    debtorAddresses: [{ ...REFUSED, tk21_2Eligibility: "NOT_APPLICABLE" }],
  };
  vi.spyOn(api, "get").mockImplementation((async (url: string) =>
    /\/debtors\/[^/?]+$/.test(url) ? { data: { data: debtor } } : { data: { data: [debtor], meta: { total: 1, page: 1, limit: 25, totalPages: 1 } } }) as never);
  render(<DebtorsPage />);
  fireEvent.click(await screen.findByText("Sentetik Borçlu"));
  expect(await screen.findByText("Tebligata elverişsiz (karar)")).toBeTruthy();
  expect(screen.getByText("TK 21/2 uygulanamaz (karar)")).toBeTruthy();
});

it("okunamayan karar 'belirlenmedi' gibi yazılmaz", () => {
  expect(legalStatusLabels({ serviceEligibility: "UNAVAILABLE", tk21_2Eligibility: "UNAVAILABLE", tk21_2Candidate: true })).toEqual([
    "Tebligata elverişlilik kararı bu profilde okunamıyor", "TK 21/2 kararı bu profilde okunamıyor",
  ]);
});
