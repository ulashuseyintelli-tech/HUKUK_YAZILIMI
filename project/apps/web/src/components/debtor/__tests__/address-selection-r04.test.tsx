import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { api, type AddressDTO } from "@/lib/api";
import { DebtorRole, DebtorType, NotificationMode, type CaseDebtor, type DebtorAddress } from "@/types/debtor";
import { sanitizeCaseDebtorsForSubmit } from "@/lib/case-wizard-draft";
import { AddressListSection } from "../AddressListSection";
import { DebtorStep } from "../DebtorStep";
import { SelectedDebtorCard } from "../SelectedDebtorCard";

vi.mock("../NewDebtorModal", () => ({ NewDebtorModal: () => null }));

/**
 * FINAL R04 ADR-3 ikinci tur: varsayılan adresi sunucu kendi kuralıyla seçer, ekran birincil adresi kendiliğinden göndermez; seçicide adresin
 * kime ait olduğu ve elverişsizliği görünür; öneri, borçluya ait sayılmayan ya da elverişsiz adresi "mevcut" saymaz.
 */
const row = (id: string, over: Partial<DebtorAddress> = {}): DebtorAddress => ({
  id, street: `Sentetik Sk. ${id}`, city: "Ankara", isPrimary: false, verified: false, ownAddress: "NOT_CONFIRMED", serviceEligibility: "UNDETERMINED", ...over,
});
const FOREIGN = { ownAddress: "OTHER_OR_UNCLEAR", responseOrigin: "aile üyelerinin adresi", recordedOrigin: "aile üyelerinin adresi" } as const;
const debtor = (debtorAddresses: DebtorAddress[], defaultAddressId?: string) =>
  ({ id: "d1", type: DebtorType.INDIVIDUAL, name: "Sentetik Borçlu", debtorAddresses, defaultAddressId }) as never;
const caseDebtor = (over: Partial<CaseDebtor>): CaseDebtor =>
  ({ debtorId: "d1", role: DebtorRole.ASIL_BORCLU, notificationMode: NotificationMode.NORMAL, prepareNotification: true, ...over });

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => undefined));

describe("sihirbazda borçlu adresi", () => {
  it.each([
    ["elverişsiz birincil adres", { serviceEligibility: "NOT_ELIGIBLE" } as const],
    ["yakınının birincil adresi", FOREIGN],
    ["borçlunun kendi birincil adresi", {}],
  ])("%s ekranca seçilmiş sayılmaz; seçim sunucuya bırakılır", async (_label, primary) => {
    vi.spyOn(api, "get").mockResolvedValue({ data: { data: [debtor([row("birincil", { isPrimary: true, ...primary }), row("kendi")], "kendi")] } });
    const changed = vi.fn();
    render(<DebtorStep selectedDebtors={[]} onDebtorsChange={changed} />);
    fireEvent.click(await screen.findByText("Sentetik Borçlu"));
    const [added] = changed.mock.calls[0][0];
    expect([added.debtorId, added.selectedAddressId, added.selectedAddressSource]).toEqual(["d1", undefined, undefined]);
  });

  const select = (over: Partial<CaseDebtor>) => {
    const onUpdate = vi.fn();
    render(<SelectedDebtorCard caseDebtor={caseDebtor({ tebligatLegalMethod: "POSTAL" as never, ...over })} onUpdate={onUpdate} onRemove={vi.fn()} />);
    const element = screen.getAllByRole("combobox")[1] as HTMLSelectElement; // rol seçicisinden sonraki: tebligat adresi
    return { onUpdate, element, options: [...element.options].map((option) => option.textContent ?? "") };
  };
  const all = [row("a", { isPrimary: true, ...FOREIGN }), row("b", { serviceEligibility: "NOT_ELIGIBLE" }), row("c")];

  it("sunucunun seçeceği adres söylenir; her seçenekte adres, kime ait olduğu ve elverişsizliği yazar", () => {
    const { element, options } = select({ debtor: debtor(all, "c") });
    expect(element.value).toBe("");
    expect(options[0]).toMatch(/^Sistem seçer: .*Sentetik Sk\. c/);
    expect(options[1]).toMatch(/Sentetik Sk\. a.*aile üyelerinin adresi/);
    expect(options[2]).toMatch(/Sentetik Sk\. b.*elverişsiz/);
    expect(options[3]).not.toMatch(/elverişsiz|başka/i);
  });

  it("kullanılabilir adres yoksa sistemin adres seçmeyeceği söylenir", () => {
    expect(select({ debtor: debtor(all.slice(0, 2)) }).options[0]).toMatch(/kullanılabilir adres yok/);
  });

  it("elverişsiz adres seçilebilir (K6): seçim kullanıcının olarak gider, uyarı kartta kalır; seçim geri bırakılabilir", () => {
    const { element, onUpdate } = select({ debtor: debtor(all, "c") });
    fireEvent.change(element, { target: { value: "b" } });
    expect(onUpdate).toHaveBeenLastCalledWith({ selectedAddressId: "b", selectedAddressSource: "USER", selectedAddress: all[1] });
    cleanup();
    const chosen = select({ debtor: debtor(all, "c"), selectedAddressId: "b", selectedAddressSource: "USER" });
    expect(screen.getByRole("status").textContent).toMatch(/elverişsiz/);
    fireEvent.change(chosen.element, { target: { value: "" } });
    expect(chosen.onUpdate).toHaveBeenLastCalledWith({ selectedAddressId: undefined, selectedAddressSource: undefined, selectedAddress: undefined });
  });

  it("başkasının adresi seçilince gerekçe ve dayanak alanları açılır; yazılan kartla taşınır, seçim değişince silinir (R06b S21 K6)", () => {
    const { element, onUpdate } = select({ debtor: debtor(all, "c"), selectedAddressId: "a", selectedAddressSource: "USER", addressReason: "Eski" });
    expect((screen.getByLabelText("Gerekçe *") as HTMLInputElement).value).toBe("Eski");
    fireEvent.change(screen.getByLabelText("Dayanak *"), { target: { value: "Sentetik dayanak" } });
    expect(onUpdate).toHaveBeenLastCalledWith({ addressReason: "Eski", addressBasis: "Sentetik dayanak" });
    fireEvent.change(element, { target: { value: "c" } });
    expect(onUpdate).toHaveBeenLastCalledWith({ selectedAddressId: "c", selectedAddressSource: "USER", selectedAddress: all[2], addressReason: undefined, addressBasis: undefined });
    cleanup();
    select({ debtor: debtor(all, "c"), selectedAddressId: "b", selectedAddressSource: "USER" });
    expect(screen.queryByLabelText("Gerekçe *")).toBeNull();
  });

  it("yararlı adres rozeti yalnız kullanılabilir adres varken çıkar", () => {
    select({ debtor: debtor(all.slice(0, 2)) });
    expect(screen.queryByTitle("Yararlı adres mevcut")).toBeNull();
    cleanup();
    select({ debtor: debtor(all) });
    expect(screen.getByTitle("Yararlı adres mevcut")).toBeTruthy();
  });

  it("taslaktaki seçimin kaynağı uydurulmaz; adres düşerse kaynak da düşer", () => {
    const owned = debtor([row("c")]);
    const send = (over: Partial<CaseDebtor>) => {
      const [sent] = sanitizeCaseDebtorsForSubmit([caseDebtor({ debtor: owned, ...over })], [owned]);
      return [sent.selectedAddressId, sent.selectedAddressSource];
    };
    expect(send({ selectedAddressId: "c" })).toEqual(["c", undefined]);
    expect(send({ selectedAddressId: "c", selectedAddressSource: "USER" })).toEqual(["c", "USER"]);
    expect(send({ selectedAddressId: "silinmis", selectedAddressSource: "USER" })).toEqual([undefined, undefined]);
    const [dropped] = sanitizeCaseDebtorsForSubmit([caseDebtor({ debtor: owned, selectedAddressId: "silinmis", addressReason: "Eski", addressBasis: "Eski" })], [owned]);
    expect([dropped.addressReason, dropped.addressBasis]).toEqual([undefined, undefined]);
  });
});

describe("dosya borçlusunun adres listesi", () => {
  const address = (over: Partial<AddressDTO>): AddressDTO => ({
    id: "a1", type: "MERNIS", source: "MERNIS", street: "Sentetik Sk. 1", city: "Ankara", fullText: "Sentetik Sk. 1, Ankara", legalPriority: "HIGH", canApply21_2: false,
    verified: true, ownAddress: "CONFIRMED", serviceEligibility: "UNDETERMINED", riskFlags: [], isPrimary: true, tk21_2Applied: false, ...over,
  });
  const list = (addresses: AddressDTO[], debtorType: "NATURAL" | "LEGAL", over: object = {}) =>
    render(<AddressListSection debtorId="d1" caseDebtorId="cd1" debtorType={debtorType} selectedAddressId="a2" addresses={addresses} onUpdate={vi.fn()} {...over} />);
  const chosen = address({ id: "a2", type: "DECLARED", source: "CLIENT" });

  it.each([
    ["elverişsiz MERNİS adresi", "NATURAL", { serviceEligibility: "NOT_ELIGIBLE" }, /MERNİS adresi mevcut/, /TK m\.10: Gerçek kişilere öncelikle/],
    ["başkasına ait MERNİS türlü adres", "NATURAL", FOREIGN, /MERNİS adresi mevcut/, /TK m\.10: Gerçek kişilere öncelikle/],
    ["elverişsiz merkez adresi", "LEGAL", { type: "LEGAL_CENTER", serviceEligibility: "NOT_ELIGIBLE" }, /merkez adresi mevcut/, /TK m\.12: Tüzel kişilere öncelikle/],
  ] as const)("%s için adres mevcut sayılmaz ve o adrese tebligat önerilmez", (_label, debtorType, over, absent, present) => {
    list([address(over as Partial<AddressDTO>), chosen], debtorType);
    expect(screen.queryByText(absent)).toBeNull();
    expect(screen.getByText(present)).toBeTruthy();
  });

  it("bütün adresler elverişsizken doğrulama önerilmez, elverişsizlik söylenir", () => {
    render(<AddressListSection debtorId="d1" caseDebtorId="cd1" addresses={[address({ serviceEligibility: "NOT_ELIGIBLE" })]} onUpdate={vi.fn()} />);
    expect(screen.getByText(/kendiliğinden kullanılabilecek adres yok/)).toBeTruthy();
  });

  it("özel hukuk tüzel kişisinde iade yolu yazılır: elektronik tebligat, olmazsa TK 35 incelemesi (owner kararı 27.12.2026, soru 25/B)", () => {
    list([address({ id: "a2", type: "LEGAL_CENTER" })], "LEGAL", { isCompany: true });
    expect(screen.getByText(/İade halinde: Önce elektronik tebligat değerlendirilsin; yapılamıyorsa TK 35 incelemesini görevli avukat yapsın\./)).toBeTruthy();
  });

  it("türü bilinmeyen ya da kamu tüzel kişisinde TK 35 yazılmaz; yolu avukat belirler (R06b S21 K5)", () => {
    render(<AddressListSection debtorId="d1" caseDebtorId="cd1" debtorType="LEGAL" selectedAddressId="a1" addresses={[address({ type: "LEGAL_CENTER" })]} onUpdate={vi.fn()} />);
    expect(screen.getByText(/merkez adresi mevcut\. İade halinde: sonraki tebligat yolunu avukat belirlesin/)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/TK 35/);
  });

  it("seçili adresin uyarısı listenin üstünde görünür", () => {
    list([address({}), chosen], "NATURAL", { selectionWarning: "Adres uyarısı: sentetik" });
    expect(screen.getByText("Adres uyarısı: sentetik")).toBeTruthy();
  });

  it("silinen adreslerin son hâli, kararı ve sileni okunur; ret yanıtı boş liste gibi gösterilmez", async () => {
    const read = vi.spyOn(api, "getDeletedAddresses").mockResolvedValue([
      { id: "h2", addressId: "x", event: "DELETED", street: "Silinen Sk. 9", city: "Ankara", verified: false, serviceEligibility: "NOT_ELIGIBLE", eligibilityBasis: "Sentetik gerekçe", recordedOrigin: "aile üyelerinin adresi", actorUserId: "u1", actorName: "Ayşe Örnek", createdAt: "2026-02-01T10:00:00.000Z" },
    ]);
    list([chosen], "NATURAL");
    fireEvent.click(screen.getByText("Silinen adresler"));
    const text = (await screen.findByText(/Silinen Sk\. 9/)).closest("li")!.textContent!;
    for (const part of ["Adres silindi", "Ayşe Örnek", "Sentetik gerekçe", "elverişsiz", "aile üyelerinin adresi"]) expect(text).toContain(part);
    expect(read).toHaveBeenCalledWith("d1");
    cleanup();
    read.mockRejectedValue(new Error("Borçlu bulunamadı"));
    list([chosen], "NATURAL");
    fireEvent.click(screen.getByText("Silinen adresler"));
    expect((await screen.findByRole("alert")).textContent).toContain("Borçlu bulunamadı");
  });
});
