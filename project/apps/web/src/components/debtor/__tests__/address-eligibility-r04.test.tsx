import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { api, type AddressDTO } from "@/lib/api";
import { AddressCard } from "../AddressCard";
import { AddressListSection } from "../AddressListSection";
import { ServiceUpdateModal } from "../modals/ServiceUpdateModal";

/**
 * FINAL R04 ADR-3: kurum bilgisi / kendi adresi / tebligata elverişlilik ekranda da ayrıdır. Doğrulanmış MERNİS adresi tek başına
 * TK 21/2 uygulanabilir görünmez; karar gerekçesiyle girilir.
 */
const address = (over: Partial<AddressDTO> = {}): AddressDTO => ({
  id: "a1", type: "MERNIS", source: "MERNIS", street: "Sentetik Sk. 1", city: "Ankara", fullText: "Sentetik Sk. 1, Ankara", legalPriority: "HIGH",
  canApply21_2: false, verified: true, verificationBasis: "REGISTRY_RESPONSE", ownAddress: "CONFIRMED", serviceEligibility: "UNDETERMINED",
  tk21_2Eligibility: "UNDETERMINED", tk21_2Candidate: true, updatedAt: "2026-02-01T10:00:00.000Z", riskFlags: [], isPrimary: true, tk21_2Applied: false, ...over,
});
const list = (row: AddressDTO, onUpdate = vi.fn(), readOnly = false) =>
  render(<AddressListSection debtorId="d1" caseDebtorId="cd1" debtorType="NATURAL" selectedAddressId="a1" addresses={[row]} onUpdate={onUpdate} readOnly={readOnly} />);
const openDecision = () => {
  fireEvent.click(document.querySelector(".lucide-ellipsis-vertical, .lucide-more-vertical")!.closest("button")!);
  fireEvent.click(screen.getByText("Tebligata elverişlilik"));
};

describe("adresin tebligata elverişliliği (ADR-3)", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(api, "getAddressChanges").mockResolvedValue([]);
    vi.spyOn(api, "getAddressEligibility").mockResolvedValue({ canDecide: true });
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it("kurum yanıtıyla doğrulanmış MERNİS adresi: elverişlilik ve TK 21/2 belirlenmedi görünür, uygulanabilir denmez", () => {
    list(address());
    expect(screen.getByText("Tebligata elverişlilik belirlenmedi")).toBeTruthy();
    expect(screen.getByText("TK 21/2 belirlenmedi")).toBeTruthy();
    expect(screen.getByText(/TK 21\/2 uygulanabilir kararı kayıtlı değil/)).toBeTruthy();
    expect(screen.queryByText(/TK 21\/2 uygulanabilir \(karar\)/)).toBeNull();
  });

  it("sunucu alanları göndermezse belirlenmedi sayılır; aday olmayan türde TK 21/2 satırı çıkmaz", () => {
    render(<AddressCard address={address({ type: "DECLARED", serviceEligibility: undefined, tk21_2Eligibility: undefined, tk21_2Candidate: false })} />);
    expect(screen.getByText("Tebligata elverişlilik belirlenmedi")).toBeTruthy();
    expect(screen.queryByText(/TK 21\/2/)).toBeNull();
  });

  it("kayıtlı karar kartta ve öneride görünür", () => {
    list(address({ serviceEligibility: "ELIGIBLE", tk21_2Eligibility: "APPLICABLE", canApply21_2: true }));
    expect(screen.getByText("Tebligata elverişli (karar)")).toBeTruthy();
    expect(screen.getByText("TK 21/2 uygulanabilir (karar)")).toBeTruthy();
    expect(screen.getByText(/uygulanabilir kararı kayıtlı\./)).toBeTruthy();
  });

  it("tüzel kişi merkezinde eski 'uygulanabilir' kararı belirlenmedi görünür, geçersizliği ve doğru yol yazar; seçenek kapalıdır (owner kararı 27.12.2026, soru 25/B)", async () => {
    render(<AddressListSection debtorId="d1" caseDebtorId="cd1" debtorType="LEGAL" isCompany selectedAddressId="a1" onUpdate={vi.fn()}
      addresses={[address({ type: "LEGAL_CENTER", tk21_2Candidate: false, tk21_2Superseded: true, eligibilityBasis: "Sentetik eski gerekçe" })]} />);
    expect(screen.getByText("TK 21/2 belirlenmedi")).toBeTruthy();
    openDecision();
    const note = (await screen.findByRole("note")).textContent;
    expect(note).toContain("eski bir TK 21/2 uygulanabilir kararı kayıtlı; artık geçerli sayılmaz");
    expect(note).toContain("Önce elektronik tebligat değerlendirilsin; yapılamıyorsa TK 35 incelemesini görevli avukat yapsın.");
    expect((screen.getByRole("option", { name: "Uygulanabilir" }) as HTMLOptionElement).disabled).toBe(true);
  });

  it("eski metne dönen adreste önceki karar gerekçesiyle gösterilir, yeni değerlendirme istenir; seçim boş gelir (R06b S22)", async () => {
    vi.spyOn(api, "getAddressEligibility").mockResolvedValue({
      canDecide: true, previousDecision: { serviceEligibility: null, tk21_2Eligibility: "APPLICABLE", basis: "Sentetik eski gerekçe", decidedAt: "2026-07-01T10:00:00.000Z" },
    });
    list(address());
    openDecision();
    const note = await screen.findByText(/Bu adres metni için önceki karar/);
    expect(note.textContent).toContain("TK 21/2 uygulanabilir (karar)");
    expect(note.textContent).toContain("Gerekçesi: Sentetik eski gerekçe");
    expect(note.textContent).toContain("Bu karar artık geçerli değil; adresi yeniden değerlendirip karar girin.");
    expect((screen.getByLabelText("TK 21/2") as HTMLSelectElement).value).toBe("UNDETERMINED");
    expect((screen.getByLabelText("Gerekçe *") as HTMLTextAreaElement).value).toBe("");
  });

  it("gerekçesiz karar gönderilmez; gerekçeli karar görülen kaydın zamanıyla bir kez gider", async () => {
    const decide = vi.spyOn(api, "decideAddressEligibility").mockResolvedValue(address());
    const onUpdate = vi.fn();
    list(address(), onUpdate);
    openDecision();
    const save = await screen.findByText("Kararı kaydet");
    fireEvent.change(screen.getByLabelText("TK 21/2"), { target: { value: "APPLICABLE" } });
    fireEvent.click(save);
    expect(screen.getByRole("alert").textContent).toBe("Kararın gerekçesi zorunludur");
    fireEvent.change(screen.getByLabelText("Gerekçe *"), { target: { value: " Sentetik gerekçe " } });
    fireEvent.click(save);
    fireEvent.click(save);
    await waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
    expect(decide.mock.calls).toEqual([["a1", { serviceEligibility: "UNDETERMINED", tk21_2Eligibility: "APPLICABLE", basis: "Sentetik gerekçe", expectedUpdatedAt: "2026-02-01T10:00:00.000Z" }]]);
  });

  it("sunucu reddederse pencere açık kalır ve nedeni yazar", async () => {
    vi.spyOn(api, "decideAddressEligibility").mockRejectedValue(new Error("Adres siz incelerken değişti."));
    list(address());
    openDecision();
    fireEvent.change(await screen.findByLabelText("Gerekçe *"), { target: { value: "Sentetik" } });
    fireEvent.click(screen.getByText("Kararı kaydet"));
    expect((await screen.findByRole("alert")).textContent).toBe("Adres siz incelerken değişti.");
  });

  it("yakının adresinde elverişli / uygulanabilir seçilemez; geçmiş önceki metni ve değiştireni gösterir", async () => {
    vi.spyOn(api, "getAddressChanges").mockResolvedValue([
      { id: "h1", event: "TEXT_CHANGED", street: "Sentetik Eski Sk. 1", city: "Ankara", verified: true, actorUserId: "u1", actorName: "Sentetik Kullanıcı", createdAt: "2026-02-01T10:00:00.000Z" },
    ]);
    list(address({ verified: false, verificationBasis: undefined, ownAddress: "OTHER_OR_UNCLEAR", responseOrigin: "aile üyelerinin adresi", tk21_2Candidate: false }));
    openDecision();
    expect((screen.getByRole("option", { name: "Elverişli" }) as HTMLOptionElement).disabled).toBe(true);
    expect((screen.getByRole("option", { name: "Uygulanabilir" }) as HTMLOptionElement).disabled).toBe(true);
    expect(await screen.findByText(/Önceki: Sentetik Eski Sk\. 1, Ankara/)).toBeTruthy();
    expect(screen.getByText(/Sentetik Kullanıcı/)).toBeTruthy();
  });

  it.each([
    ["görevli avukat değilse", async () => ({ canDecide: false }), /yalnız borçlunun dosyasında görevli avukat kaydedebilir/],
    ["yetki okunamazsa", async () => { throw new Error("okunamadı"); }, /Karar yetkisi okunamadı/],
  ])("%s kararı değiştiremez: düğme yoktur, seçenekler kapalıdır ve nedeni yazar (R06b S21 K2)", async (_label, answer, reason) => {
    vi.spyOn(api, "getAddressEligibility").mockImplementation(answer);
    list(address());
    openDecision();
    expect(await screen.findByText(reason)).toBeTruthy();
    expect(screen.queryByText("Kararı kaydet")).toBeNull();
    expect((screen.getByLabelText("TK 21/2") as HTMLSelectElement).disabled).toBe(true);
  });

  it("pasif kayıtta karar düğmesi yoktur", async () => {
    list(address(), vi.fn(), true);
    openDecision();
    await waitFor(() => expect(screen.getByText("Kayıtlı değişiklik yok")).toBeTruthy());
    expect(screen.queryByText("Kararı kaydet")).toBeNull();
  });
});

describe("tebligat güncelleme penceresi", () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });
  const show = (row: AddressDTO) => {
    vi.spyOn(api, "suggestNextAddress").mockResolvedValue({ nextAddress: null, suggestion: "Sentetik öneri", canApplyTK21_2: row.canApply21_2, shouldAnnounce: false });
    const debtor = { id: "d1", caseDebtorId: "cd1", displayName: "Sentetik Borçlu", personType: "NATURAL", service: { status: "RETURNED", returnReason: "MOVED" }, serviceStatus: "RETURNED", serviceLabel: "İade", addresses: [row], selectedAddressId: "a1" };
    render(<ServiceUpdateModal isOpen onClose={vi.fn()} onSubmit={vi.fn()} debtor={debtor as never} />);
  };

  it("karar yokken TK 21/2 yönlendirmesi çıkmaz, belirlenmedi yazar", async () => {
    show(address());
    expect(await screen.findByText("Sentetik öneri")).toBeTruthy();
    expect(screen.getByText("TK 21/2 belirlenmedi")).toBeTruthy();
    expect(screen.queryByText(/Bu adrese TK 21\/2 uygulanabilir/)).toBeNull();
  });

  it("uygulanabilir kararı kayıtlıysa yeni tebligata yönlendirir; günleri kart almaz (R06g soru 71)", async () => {
    show(address({ tk21_2Eligibility: "APPLICABLE", canApply21_2: true }));
    expect(await screen.findByText(/Bu adrese TK 21\/2 uygulanabilir/)).toBeTruthy();
    expect(screen.queryByText(/Kapıya Yapıştırma Tarihi/)).toBeNull();
  });
});
