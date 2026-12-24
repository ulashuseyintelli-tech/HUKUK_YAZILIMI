import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AddressCard } from "../AddressCard";
import { AddressFormModal } from "../modals/AddressFormModal";
import { CrossFileAddressPanel } from "../../address-discovery/CrossFileAddressPanel";
import { api, type AddressDTO } from "@/lib/api";

/**
 * FINAL R03 düzeltmesi 2-C (Y-30), ikinci tur: kaynak etiketi kurum yanıtı değildir. Form kurum kaynağıyla açılmaz, düzenleme
 * değişmeyen kaynağı göndermez ve kurum adı taşıyan doğrulanmamış adres ekranda açıkça doğrulanmamış görünür.
 */
const address = (over: Partial<AddressDTO> | Record<string, unknown> = {}): AddressDTO =>
  ({
    id: "a1", type: "MERNIS", source: "MERNIS", street: "Sentetik Sk. 1", city: "Ankara", fullText: "Sentetik Sk. 1, Ankara",
    legalPriority: "HIGH", canApply21_2: true, verified: false, riskFlags: [], isPrimary: false, tk21_2Applied: false,
    verificationStatus: "NOT_VERIFIED", ...over,
  }) as AddressDTO;

const NOTE = /Kaynak seçimi adresi doğrulamaz/;

describe("adres kaynağı doğrulama iddiası taşımaz", () => {
  const create = vi.fn();
  const update = vi.fn();
  const onSave = vi.fn();

  beforeEach(() => {
    vi.spyOn(api, "createAddress").mockImplementation(create.mockResolvedValue({}));
    vi.spyOn(api, "updateAddress").mockImplementation(update.mockResolvedValue({}));
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    [create, update, onSave].forEach((f) => f.mockReset());
  });

  const form = (debtorType: "NATURAL" | "LEGAL", row?: AddressDTO) =>
    render(<AddressFormModal isOpen onClose={vi.fn()} onSave={onSave} debtorId="d1" address={row} debtorType={debtorType} sourceCaseId="c1" />);
  const sourceSelect = () => screen.getAllByRole("combobox")[1] as HTMLSelectElement;
  const submit = async (label: "Ekle" | "Güncelle") => {
    fireEvent.click(screen.getByRole("button", { name: label }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
  };

  it.each(["NATURAL", "LEGAL"] as const)("%s borçluda yeni adres 'Manuel Giriş' kaynağıyla açılır ve öyle gönderilir", async (debtorType) => {
    form(debtorType);
    expect(sourceSelect().value).toBe("USER_INPUT");
    expect(screen.queryByText(NOTE)).toBeNull();
    fireEvent.change(screen.getByPlaceholderText(/Atatürk Cad/), { target: { value: "Sentetik Sk. 2" } });
    fireEvent.change(screen.getByPlaceholderText("İstanbul"), { target: { value: "Ankara" } });
    await submit("Ekle");
    expect(create.mock.calls[0][1]).toMatchObject({ source: "USER_INPUT", street: "Sentetik Sk. 2" });
    expect(create.mock.calls[0][1]).not.toHaveProperty("verified");
  });

  it.each(["MERNIS", "MERSIS", "UYAP", "TICARET_SICILI"])("%s seçilirse adresin doğrulanmış sayılmayacağı yazar", (source) => {
    form("NATURAL");
    fireEvent.change(sourceSelect(), { target: { value: source } });
    expect(screen.getByText(NOTE)).toBeTruthy();
  });

  it("düzenlemede değişmeyen kaynak ve doğrulama gönderilmez; değişen kaynak gönderilir", async () => {
    form("NATURAL", address());
    fireEvent.change(screen.getByPlaceholderText("34750"), { target: { value: "06100" } });
    await submit("Güncelle");
    expect(update.mock.calls[0][1]).toMatchObject({ postalCode: "06100", sourceCaseId: "c1" });
    expect(update.mock.calls[0][1].source).toBeUndefined();
    expect(update.mock.calls[0][1]).not.toHaveProperty("verified");

    cleanup();
    onSave.mockReset();
    form("NATURAL", address());
    fireEvent.change(sourceSelect(), { target: { value: "CONTRACT" } });
    await submit("Güncelle");
    expect(update.mock.calls[1][1].source).toBe("CONTRACT");
  });

  it("listede olmayan kayıtlı kaynak formda kurum sorgusu gibi görünmez", () => {
    form("NATURAL", address({ source: "CLIENT" }));
    expect(sourceSelect().value).toBe("CLIENT");
  });

  it.each([
    ["MERNIS", "MERNIS"],
    ["DECLARED", "UYAP"],
    ["DECLARED", "MERSIS"],
    ["DECLARED", "SGK_LETTER"],
    ["DECLARED", "TICARET_SICILI"],
  ])("kart: %s türünde %s kaynaklı doğrulanmamış adres açıkça işaretlenir", (type, source) => {
    render(<AddressCard address={address({ type, source })} />);
    expect(screen.getByText("Doğrulanmamış")).toBeTruthy();
    expect(screen.getByText(/kaynak etiketi doğrulama değildir/)).toBeTruthy();
  });

  // Beklenti DEĞİŞTİ (dördüncü tur): ibare her doğrulanmış adreste kalkıyordu; saha ya da elle doğrulama kurum doğrulaması gibi görünürdü.
  it("kart: kurum yanıtıyla doğrulanmış adreste ve kurum adı taşımayan kaynakta bu ibare yok", () => {
    render(<AddressCard address={address({ verified: true, verificationStatus: "VERIFIED", verificationBasis: "REGISTRY_RESPONSE" })} />);
    expect(screen.queryByText(/kaynak etiketi doğrulama değildir/)).toBeNull();
    cleanup();
    render(<AddressCard address={address({ type: "DECLARED", source: "CONTRACT" })} />);
    expect(screen.queryByText(/kaynak etiketi doğrulama değildir/)).toBeNull();
    expect(screen.queryByText("Doğrulanmamış")).toBeNull();
  });

  it("diğer dosyalardaki adresler: kurum adı taşıyan doğrulanmamış adres 'Doğrulanmamış' yazar, doğrulanmışta yazmaz", async () => {
    const other = (id: string, verified: boolean) => ({ addressId: id, street: id, city: "Ankara", fullText: id, source: "MERNIS", verified, fromCaseId: "c2", fromCaseFileNumber: "S-1" });
    const load = vi.spyOn(api, "getCrossFileAddresses").mockResolvedValue([other("x1", false)] as never);
    render(<CrossFileAddressPanel debtorId="d1" currentCaseId="c1" />);
    await screen.findByText("x1");
    expect(screen.getByText("Doğrulanmamış")).toBeTruthy();
    cleanup();
    load.mockResolvedValue([other("x2", true)] as never);
    render(<CrossFileAddressPanel debtorId="d1" currentCaseId="c1" />);
    await screen.findByText("x2");
    expect(screen.queryByText("Doğrulanmamış")).toBeNull();
  });
});
