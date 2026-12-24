import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import DebtorsPage from "@/app/(dashboard)/debtors/page";
import { api, type AddressDTO } from "@/lib/api";
import { AddressCard } from "../AddressCard";
import { CrossFileAddressPanel } from "../../address-discovery/CrossFileAddressPanel";
import { ServiceUpdateModal } from "../modals/ServiceUpdateModal";

/**
 * FINAL R03 düzeltmesi 2-C (Y-30), dördüncü tur: doğrulama rozeti dayanağını yazar. Kurum adı taşıyıp kurum yanıtına dayanmayan
 * doğrulanmış adres hiçbir ekranda kurum doğrulaması gibi görünmez.
 */
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(""), useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock("@/components/debtor/NewDebtorModal", () => ({ NewDebtorModal: () => null }));

const row = (over: Record<string, unknown>) => ({
  id: "a1", type: "MERNIS", source: "MERNIS", street: "Sentetik Sk. 1", city: "Ankara", fullText: "Sentetik Sk. 1, Ankara", legalPriority: "HIGH",
  canApply21_2: true, verified: true, riskFlags: [], isPrimary: false, tk21_2Applied: false, fromCase: { id: "c2", fileNumber: "S-1" }, ...over,
});

/** Rozeti gösteren dört ekran, aynı adres satırıyla. */
const SCREENS: Array<[string, (address: ReturnType<typeof row>) => Promise<void>]> = [
  ["adres kartı", async (address) => void render(<AddressCard address={address as unknown as AddressDTO} />)],
  ["borçlular sayfası", async (address) => {
    const debtor = { id: "d1", type: "INDIVIDUAL", name: "Sentetik Borçlu", activeCasesCount: 0, createdAt: "2026-01-01T00:00:00.000Z", debtorAddresses: [address] };
    vi.spyOn(api, "get").mockImplementation((async (url: string) =>
      /\/debtors\/[^/?]+$/.test(url) ? { data: debtor } : { data: { data: [debtor], meta: { total: 1, page: 1, limit: 25, totalPages: 1 } } }) as never);
    render(<DebtorsPage />);
    fireEvent.click(await screen.findByText("Sentetik Borçlu"));
    await screen.findByText(/Sentetik Sk\. 1/);
  }],
  ["diğer dosyalardaki adresler", async (address) => {
    vi.spyOn(api, "getCrossFileAddresses").mockResolvedValue([address] as never);
    render(<CrossFileAddressPanel debtorId="d1" currentCaseId="c1" />);
    await screen.findByText("Sentetik Sk. 1, Ankara");
  }],
  ["tebligat güncelleme penceresi", async (address) => {
    const debtor = { id: "d1", caseDebtorId: "cd1", displayName: "Sentetik Borçlu", personType: "NATURAL", service: { status: "NOT_STARTED" }, serviceLabel: "Başlamadı", addresses: [address], selectedAddressId: "a1" };
    render(<ServiceUpdateModal isOpen onClose={vi.fn()} onSubmit={vi.fn()} debtor={debtor as never} />);
  }],
];
const NOTE = /kurum yanıtı kayıtlı değil/;

describe.each(SCREENS)("doğrulama dayanağı — %s", (_name, show) => {
  beforeEach(() => vi.spyOn(console, "error").mockImplementation(() => undefined));
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it.each([
    ["FIELD", /Sahada doğrulandı/],
    ["MANUAL", /Elle doğrulandı/],
    ["UNKNOWN", /Doğrulanmış \(dayanağı belirsiz\)/],
    [undefined, /Doğrulanmış \(dayanağı belirsiz\)/],
  ])("MERNİS kaynaklı, dayanak %s: rozet dayanağı yazar ve kurum yanıtı olmadığı notu kalır", async (verificationBasis, label) => {
    await show(row({ verificationBasis }));
    expect(screen.getAllByText(label)).toHaveLength(1);
    expect(screen.getByText(NOTE)).toBeTruthy();
    expect(screen.queryByText(/Kurum yanıtıyla doğrulandı/)).toBeNull();
  });

  it("kurum yanıtına dayanan doğrulama öyle yazılır, not çıkmaz", async () => {
    await show(row({ source: "UYAP", verificationBasis: "REGISTRY_RESPONSE" }));
    expect(screen.getAllByText(/Kurum yanıtıyla doğrulandı/)).toHaveLength(1);
    expect(screen.queryByText(NOTE)).toBeNull();
  });

  it("kurum adı taşımayan kaynakta not çıkmaz; doğrulanmamış adres doğrulanmış görünmez", async () => {
    await show(row({ source: "CONTRACT", verificationBasis: "FIELD" }));
    expect(screen.getAllByText(/Sahada doğrulandı/)).toHaveLength(1);
    expect(screen.queryByText(NOTE)).toBeNull();
    cleanup();
    await show(row({ verified: false }));
    expect(screen.queryByText(/doğrulandı|Doğrulanmış \(/)).toBeNull();
  });
});

it("adres kartı: eskimiş doğrulama da dayanağını yazar", () => {
  render(<AddressCard address={row({ verificationBasis: "FIELD", verificationStatus: "OUTDATED", daysSinceVerification: 45 }) as unknown as AddressDTO} />);
  expect(screen.getByText(/Sahada doğrulandı.*Güncelleme gerekli/)).toBeTruthy();
  cleanup();
});
