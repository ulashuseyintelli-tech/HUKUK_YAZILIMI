import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import DebtorsPage from "@/app/(dashboard)/debtors/page";
import { AddressSourceLabels, api, type AddressDTO } from "@/lib/api";
import { AddressCard } from "../AddressCard";
import { isInstitutionSource } from "../address-source";
import { CrossFileAddressPanel } from "../../address-discovery/CrossFileAddressPanel";
import { ServiceUpdateModal } from "../modals/ServiceUpdateModal";

/**
 * FINAL R03 düzeltmesi 2-C (Y-30), dördüncü tur: doğrulama rozeti dayanağını yazar. Kurum adı taşıyıp kurum yanıtına dayanmayan
 * doğrulanmış adres hiçbir ekranda kurum doğrulaması gibi görünmez. Beşinci tur: not yalnız bilineni söyler; gerçek kaynak adı görünür;
 * tür MERNİS iken doğrulama MERNİS yanıtına dayanmıyorsa bu da yazar.
 */
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(""), useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock("@/components/debtor/NewDebtorModal", () => ({ NewDebtorModal: () => null }));

const row = (over: Record<string, unknown>) => ({
  id: "a1", type: "MERNIS", source: "MERNIS", street: "Sentetik Sk. 1", city: "Ankara", fullText: "Sentetik Sk. 1, Ankara", legalPriority: "HIGH",
  canApply21_2: true, verified: true, riskFlags: [], isPrimary: false, tk21_2Applied: false, addressId: "a1", fromCaseId: "c2", fromCaseFileNumber: "S-1", ...over,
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
// Beklenti DEĞİŞTİ (beşinci tur): doğrulanmış satırda not "kurum yanıtı kayıtlı değil" diyordu; saha teyidi almış satırda kurum yanıtı
// kayıtlı olabilir. Altıncı tur: aynı ibare doğrulanmamış satırda da yanlış olabiliyordu; yerine yalnız bilinen yazılır.
const LABEL_ONLY = /kaynak etiketi doğrulama değildir/;
const NOT_DEBTOR = /borçluya ait doğrulanmış adres sayılmaz/;
const NOT_INSTITUTION = /doğrulama kurum yanıtına dayanmıyor/;
const UNKNOWN_BASIS = /doğrulamanın dayanağı bilinmiyor/;
const NOT_MERNIS = /doğrulama MERNİS yanıtına dayanmıyor/;
const MAYBE_NOT_MERNIS = /MERNİS yanıtı olmayabilir/;
const NOTES = [LABEL_ONLY, NOT_DEBTOR, NOT_INSTITUTION, UNKNOWN_BASIS, NOT_MERNIS, MAYBE_NOT_MERNIS];
const expectOnly = (note?: RegExp) => expect(NOTES.filter((n) => screen.queryAllByText(n).length > 0)).toEqual(note ? [note] : []);

describe.each(SCREENS)("doğrulama dayanağı — %s", (_name, show) => {
  beforeEach(() => vi.spyOn(console, "error").mockImplementation(() => undefined));
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it.each([
    ["FIELD", /Sahada doğrulandı/, NOT_INSTITUTION],
    ["MANUAL", /Elle doğrulandı/, NOT_INSTITUTION],
    ["UNKNOWN", /Doğrulanmış \(dayanağı belirsiz\)/, UNKNOWN_BASIS],
    [undefined, /Doğrulanmış \(dayanağı belirsiz\)/, UNKNOWN_BASIS],
  ])("kurum kaynaklı, dayanak %s: rozet dayanağı yazar, not yalnız bilineni söyler", async (verificationBasis, label, note) => {
    for (const source of ["MERNIS", "UYAP_AA", "TICARET_SICILI", "SGK_LETTER"]) {
      await show(row({ type: "DECLARED", source, verificationBasis }));
      expect(screen.getAllByText(label)).toHaveLength(1);
      expectOnly(note);
      expect(screen.queryByText(/Kurum yanıtıyla doğrulandı/)).toBeNull();
      cleanup();
    }
  });

  it("kurum yanıtına dayanan doğrulama öyle yazılır, not çıkmaz", async () => {
    await show(row({ type: "DECLARED", source: "UYAP", verificationBasis: "REGISTRY_RESPONSE" }));
    expect(screen.getAllByText(/Kurum yanıtıyla doğrulandı/)).toHaveLength(1);
    expectOnly();
  });

  it("kurum adı taşımayan kaynakta not çıkmaz; doğrulanmamış adres doğrulanmış görünmez", async () => {
    await show(row({ type: "DECLARED", source: "CONTRACT", verificationBasis: "FIELD" }));
    expect(screen.getAllByText(/Sahada doğrulandı/)).toHaveLength(1);
    expectOnly();
    cleanup();
    await show(row({ verified: false }));
    expect(screen.queryByText(/doğrulandı|Doğrulanmış \(/)).toBeNull();
    expectOnly(LABEL_ONLY);
    expect(screen.queryByText(/kayıtlı değil/)).toBeNull();
    cleanup();
    await show(row({ type: "DECLARED", source: "CLIENT", verified: false }));
    expectOnly();
  });

  it.each(["UYAP", "MERNIS", "CROSS_FILE"])("doğrulanmamış adres başka kişiye ait yanıttan geldiyse kime ait olduğu yazar (kaynak %s)", async (source) => {
    await show(row({ type: "DECLARED", source, verified: false, responseOrigin: "aile üyelerinin adresi" }));
    expect(screen.getAllByText(/aile üyelerinin adresi/)).toHaveLength(1);
    expectOnly(NOT_DEBTOR);
    expect(screen.queryByText(/doğrulandı|Doğrulanmış \(/)).toBeNull();
  });
});

describe.each(SCREENS.filter(([name]) => name !== "diğer dosyalardaki adresler"))("MERNİS türü — %s", (_name, show) => {
  beforeEach(() => vi.spyOn(console, "error").mockImplementation(() => undefined));
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it.each([
    ["SGK_LETTER", "REGISTRY_RESPONSE", NOT_MERNIS],
    ["UYAP_AB", "REGISTRY_RESPONSE", NOT_MERNIS],
    ["TICARET_SICILI", "REGISTRY_RESPONSE", NOT_MERNIS],
    ["CONTRACT", "REGISTRY_RESPONSE", MAYBE_NOT_MERNIS], // hangi kurumun doğruladığı kaynakta yazmaz
    ["CLIENT", "FIELD", NOT_INSTITUTION],
    ["USER_INPUT", "MANUAL", NOT_INSTITUTION],
    ["CLIENT", "UNKNOWN", UNKNOWN_BASIS],
    ["MERNIS", "REGISTRY_RESPONSE", undefined], // nüfus idaresi yazısı
    ["UYAP_AA", "REGISTRY_RESPONSE", undefined], // UYAP MERNİS adres sorgusu
  ])("kaynak %s, dayanak %s: MERNİS yanıtına dayanmayan doğrulama notla görünür", async (source, verificationBasis, note) => {
    await show(row({ source, verificationBasis }));
    expectOnly(note);
  });
});

describe("borçlu listesi gerçek kaynak adını yazar", () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });
  const show = SCREENS[1][1];

  it.each([
    ["SGK_LETTER", "SGK Yazı Yanıtı"], ["VERGI_LETTER", "Vergi Dairesi Yazı Yanıtı"], ["TICARET_SICILI_LETTER", "Ticaret Sicili Yazı Yanıtı"],
    ["BELEDIYE_LETTER", "Belediye Yazı Yanıtı"], ["UYAP_AA", "UYAP MERNİS Adres Sorgusu"], ["UYAP_AB", "UYAP SGK Sorgusu"],
    ["UYAP_AF", "UYAP Ticaret Odası Sorgusu"], ["UYAP_AJ", "UYAP Vergi Dairesi Sorgusu"], ["UYAP_AR", "UYAP GSM Sorgusu"],
    ["UYAP", "UYAP Sorgusu"], ["MERSIS", "MERSİS Sorgusu"], ["TICARET_SICILI", "Ticaret Sicil Gazetesi"], ["CONTRACT", "Sözleşme"],
    ["CLIENT", "Müvekkil Beyanı"], ["CROSS_FILE", "Başka Dosyadan"], ["USER_INPUT", "Manuel"], ["MERNIS", "MERNİS"],
  ])("%s → %s", async (source, label) => {
    await show(row({ type: "DECLARED", source, verificationBasis: "REGISTRY_RESPONSE" }));
    expect(screen.getByText(label)).toBeTruthy();
    expect(screen.queryByText("Sistem")).toBeNull();
  });

  it("müvekkil kategorisi kurum kaynağını örtmez; elle girişte 'Müvekkil' kalır", async () => {
    await show(row({ type: "DECLARED", source: "SGK_LETTER", addressCategory: "DECLARED_CLIENT", verificationBasis: "REGISTRY_RESPONSE" }));
    expect(screen.getByText("SGK Yazı Yanıtı")).toBeTruthy();
    cleanup();
    await show(row({ type: "DECLARED", source: "USER_INPUT", addressCategory: "DECLARED_CLIENT", verified: false }));
    expect(screen.getByText("Müvekkil")).toBeTruthy();
  });
});

it("kaynak sınıfı sunucudaki tek tanımla aynıdır ve her kaynağın adı vardır", () => {
  const api = readFileSync(resolve(process.cwd(), "../api/src/modules/debtor/address-verification-basis.ts"), "utf8");
  const classes = [...api.matchAll(/^ {2}([A-Z_]+): "(QUERY|RECORD|NONE)",/gm)].map(([, source, kind]) => [source, kind !== "NONE"] as const);
  expect(classes).toHaveLength(17);
  expect(classes.map(([source]) => [source, isInstitutionSource(source)])).toEqual(classes);
  expect(Object.keys(AddressSourceLabels).sort()).toEqual(classes.map(([source]) => source).sort());
});

it("adres kartı: eskimiş doğrulama da dayanağını yazar", () => {
  render(<AddressCard address={row({ verificationBasis: "FIELD", verificationStatus: "OUTDATED", daysSinceVerification: 45 }) as unknown as AddressDTO} />);
  expect(screen.getByText(/Sahada doğrulandı.*Güncelleme gerekli/)).toBeTruthy();
  cleanup();
});
