// Onay Kutusu — alacak kalemi alan değişikliği (UPDATE) okunur özeti. Sentetik değerler; gerçek dosya / kişi bilgisi YOK.
import { describe, it, expect } from "vitest";
import { getApprovalSummary } from "@/components/office-approval/summary/registry";
import {
  CLAIM_ITEM_UPDATE_UNSUPPORTED_REASON,
  projectClaimItemUpdate,
} from "@/components/office-approval/summary/claim-item-update.projector";

const SNAPSHOT = {
  itemType: "YARGILAMA_GIDERI",
  description: "Sentetik yargılama gideri",
  interestAccrualStatus: "UNKNOWN",
  interestStartDate: "2025-06-16T00:00:00.000Z",
  interestStartDateProvenance: null,
  interestTypeCode: "LEGAL_3095",
  interestType: "YASAL",
  interestRate: null,
  noInterestReason: null,
  noInterestConfirmedById: null,
  dueDate: null,
  sortOrder: 0,
};

const intent = (proposedPatch: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  version: "OWN29D_CLAIM_ITEM_HIGH_IMPACT_V1",
  operation: "UPDATE",
  caseId: "case-s1",
  claimItemId: "item-s1",
  proposedPatch,
  currentSnapshot: SNAPSHOT,
  currentSnapshotHash: "h",
  reason: "r",
  ...extra,
});

const values = (result: ReturnType<typeof projectClaimItemUpdate>) => Object.fromEntries(result.fields.map((f) => [f.label, f.value]));

describe("kalem alanı değişikliği özeti", () => {
  it("oran çizelgesi ve ödeme kuru: her satır dönemi, oranı ve kaynağıyla; kaynaksız satır okunur özet üretmez", () => {
    const schedule = [
      { kind: "AKDI", currency: "USD", validFrom: "2025-01-01", validTo: null, annualRatePercent: 4.5, sourceReference: "Sentetik sözleşme m.4" },
      { kind: "DOVIZ_BANKA", currency: "USD", validFrom: "2025-01-01", validTo: "2025-12-31", annualRatePercent: 3, sourceReference: "Sentetik banka yazısı" },
    ];
    const conversion = { paymentId: "o1", paymentCurrency: "TRY", paymentDate: "2025-01-11", paymentAmount: 10000, rateDate: "2025-01-11", rate: 40.5, sourceReference: "Sentetik bülten" };
    expect(values(projectClaimItemUpdate(intent({ interestRateSchedule: schedule, paymentConversions: [conversion] }), {}))).toMatchObject({
      "Oran çizelgesi":
        "Boş → Akdi faiz 01.01.2025 – bitiş yok: %4,5 (Sentetik sözleşme m.4); Banka yazısı 01.01.2025 – 31.12.2025: %3 (Sentetik banka yazısı)",
      "Ödeme kuru": "Boş → 11.01.2025 günlü 10000 TRY ödeme: 11.01.2025 kuru 40,5 (Sentetik bülten)",
    });
    expect(projectClaimItemUpdate(intent({ interestRateSchedule: [{ ...schedule[0], sourceReference: "" }] }), {}).kind).toBe("unsafe");
  });

  it("TTK 1530 koşulları onaylayana eksiksiz yazılır; eksik kayıt özetlenmez", () => {
    const terms = { commercialEnterprises: true, creditorPerformed: true, subject: "MAL", basis: "FATURA", basisDate: "2025-01-05", sourceReference: "Sentetik fatura 7" };
    expect(values(projectClaimItemUpdate(intent({ ttk1530Terms: terms }), {}))).toMatchObject({
      "TTK 1530 koşulları": "Boş → İki taraf da ticari işletme; alacaklı borcunu yerine getirdi; konu: Mal; Faturanın alındığı gün: 05.01.2025 (Sentetik fatura 7)",
    });
    expect(projectClaimItemUpdate(intent({ ttk1530Terms: { ...terms, creditorPerformed: false } }), {}).kind).toBe("unsafe");
  });

  it("avukatın faiz seçimi tutarlar, beyan, gerekçe ve dayanakla yazılır; bilinmeyen seçim özetlenmez", () => {
    const choice = {
      kind: "TBK_SINIR", chosen: "SINIR_ORANI", reason: "Sentetik gerekçe metni", sourceReference: "Sözleşme m.7", bothMerchants: false, rateKind: "TEMERRUT", maxRatePercent: 48,
      asOfDate: "2025-07-01", compared: [{ code: "YAZILI_ORAN", interest: 60000 }, { code: "SINIR_ORANI", interest: null }], decidedById: "u1", decidedAt: "2025-07-01T09:00:00.000Z",
    };
    expect(values(projectClaimItemUpdate(intent({ interestChoice: choice }), {}))).toMatchObject({
      "Avukatın faiz seçimi": "Boş → Kanuni sınırdaki oran seçildi; 01.07.2025 gününe kadar faiz: Sözleşmedeki yazılı oran 60000 TL, Kanuni sınırdaki oran hesaplanamadı; iş iki tarafın ticari işi değil; yazılı oran: Temerrüt faizi; sözleşmedeki asıl oran kayıtta yazılı değil; gerekçe: Sentetik gerekçe metni (Sözleşme m.7)",
    });
    expect(projectClaimItemUpdate(intent({ interestChoice: { ...choice, chosen: "BASKA" } }), {}).kind).toBe("unsafe");
    const text = (over: Record<string, unknown>) => values(projectClaimItemUpdate(intent({ interestChoice: { ...choice, ...over } }), {}))["Avukatın faiz seçimi"];
    expect(text({ contractRatePercent: 13.75 })).toContain("sözleşmedeki asıl oran: %13,75;");
    expect(text({ contractRateSchedule: [{ kind: "AKDI", validFrom: "2025-01-01", validTo: null, annualRatePercent: 20, sourceReference: "Sentetik m.4" }] })).toContain("sözleşmedeki asıl oran: Akdi faiz 01.01.2025 – bitiş yok: %20 (Sentetik m.4);");
    expect(text({ chosen: "KAYITLI_ORAN" })).toMatch(/Kayıtlı oran \(önceki seçim\) seçildi.*sözleşmedeki asıl oran kayıtta yazılı değil/);
    expect(text({ chosen: "KALEMDEKI_ORAN", earlierRatePercents: [20, 13.5] })).toMatch(/Kalemdeki oran \(seçimden sonra değiştirilmiş\) seçildi.*önceden yazılı oranlar: %20, %13,5;/);
    expect(text({ contractRatePercent: 10, earlierRateSchedules: [[{ kind: "AKDI", validFrom: "2025-01-01", validTo: null, annualRatePercent: 20, sourceReference: "Sentetik m.4" }]] })).toMatch(/asıl oran: %10; önceden yazılı oranlar: Akdi faiz .*%20/);
    expect(text({ kind: "TTK1530_AVANS", chosen: "AVANS", bothMerchants: null, rateKind: null })).not.toContain("asıl oran");
    // TTK 1530 seçiminin taşıdığı sınır kaydı onaylayana gösterilir; çözülemeyen kayıt onaya kapalıdır
    const ttk = { kind: "TTK1530_AVANS", chosen: "AVANS", bothMerchants: null, rateKind: null, maxRatePercent: null };
    expect(text({ ...ttk, limitChoice: choice })).toContain("önceki sözleşme oranı seçimi geçerli kalır: Kanuni sınırdaki oran, denetlenen oran en çok %48, iş iki tarafın ticari işi değil;");
    expect(text({ ...ttk, limitChoice: null })).not.toContain("önceki sözleşme oranı seçimi");
    expect(projectClaimItemUpdate(intent({ interestChoice: { ...choice, ...ttk, limitChoice: { chosen: "SINIR_ORANI" } } }), {}).kind).toBe("unsafe");
  });

  it("ilam faizinin dayanağı önce → sonra yazılır", () => {
    expect(values(projectClaimItemUpdate(intent({ judgmentInterestSource: "Sentetik ilam fıkra 3" }), {}))).toMatchObject({
      "Yasal faizden başka türün ilamdaki yeri": "Boş → Sentetik ilam fıkra 3",
    });
  });

  it("faiz işler + kesinleşme: yalnız değişen alanlar; sunucunun aynen yazdığı faiz türü listelenmez", () => {
    const result = projectClaimItemUpdate(
      intent({
        interestAccrualStatus: "ACCRUES",
        interestStartDate: "2026-03-12",
        interestStartDateProvenance: "JUDGMENT_FINALIZATION_DATE",
        interestTypeCode: "LEGAL_3095",
        interestType: "YASAL",
        interestRate: null,
        noInterestReason: null,
        noInterestConfirmedById: null,
      }),
      {},
    );
    expect(result.kind).toBe("summary");
    expect(values(result)).toEqual({
      Kalem: "Yargılama Gideri — Sentetik yargılama gideri",
      "Faiz durumu": "Belirlenmedi → Faiz işler",
      "Faiz başlangıcı": "16.06.2025 → 12.03.2026",
      "Faiz başlangıcının dayanağı": "Boş → Kesinleşme tarihi",
    });
    expect(result.impactNotes).toEqual(["Onaylanınca yalnız listelenen alanlar kaleme yazılır; tutar ve kalem türü değişmez."]);
  });

  it("faiz işlemez: gerekçe, boşalan başlangıç ve teyit eden 'Talep eden' (kimlik yazılmaz)", () => {
    const result = projectClaimItemUpdate(
      intent({
        interestAccrualStatus: "NO_INTEREST",
        noInterestReason: "Sentetik gerekçe",
        interestStartDate: null,
        interestEndDate: null,
        interestStartDateProvenance: null,
        interestTypeCode: null,
        interestType: null,
        interestRate: null,
        noInterestConfirmedById: "user-xyz",
      }, {
        currentSnapshot: {
          ...SNAPSHOT,
          interestEndDate: "2025-06-27T00:00:00.000Z",
          interestStartDateProvenance: "JUDGMENT_FINALIZATION_DATE",
          dueDate: "2025-06-15T00:00:00.000Z",
        },
      }),
      {},
    );
    const v = values(result);
    expect(v["Faiz durumu"]).toBe("Belirlenmedi → Faiz işlemez");
    expect(v["Faiz işlememe gerekçesi"]).toBe("Boş → Sentetik gerekçe");
    expect(v["Faiz başlangıcı"]).toBe("16.06.2025 → Boş");
    expect(v["Faiz bitişi"]).toBe("27.06.2025 → Boş");
    expect(v["Faiz başlangıcının dayanağı"]).toBe("Kesinleşme tarihi → Boş");
    expect(v).not.toHaveProperty("Vade tarihi");
    expect(v["Faizsizliği teyit eden"]).toBe("Boş → Talep eden");
    expect(JSON.stringify(result)).not.toContain("user-xyz");
  });

  it("açıklaması boş kalemde ad tür etiketinden gelir; kod yazılmaz", () => {
    const result = projectClaimItemUpdate(
      intent({ interestAccrualStatus: "ACCRUES", interestStartDateProvenance: "JUDGMENT_DATE" }, { currentSnapshot: { ...SNAPSHOT, itemType: "PRINCIPAL", description: null } }),
      {},
    );
    expect(values(result).Kalem).toBe("Asıl Alacak");
  });

  it("kalemin günü ve dayanağı onaylayana önce → sonra yazılır", () => {
    const v = values(projectClaimItemUpdate(intent({ issueDate: "2026-02-03", issueDateSource: "Sentetik makbuz 7" }), {}));
    expect(v["Kalemin günü"]).toBe("Boş → 03.02.2026");
    expect(v["Günün dayanağı"]).toBe("Boş → Sentetik makbuz 7");
  });

  it("değişen alan yoksa uyarı tonuyla yazılır", () => {
    const result = projectClaimItemUpdate(intent({ interestTypeCode: "LEGAL_3095" }), {});
    expect(result.kind).toBe("summary");
    expect(result.fields.find((f) => f.label === "Değişiklik")).toEqual({ label: "Değişiklik", value: "Kayıtlı değere göre değişen alan yok", tone: "warning" });
  });

  it("tanınmayan alan (tutar), tanınmayan değer, bozuk tarih, eksik görüntü ya da başka sürüm → özet yok", () => {
    const unsupported = { kind: "unsafe", fields: [], reason: CLAIM_ITEM_UPDATE_UNSUPPORTED_REASON };
    expect(projectClaimItemUpdate(intent({ amount: "5" }), {})).toEqual(unsupported);
    expect(projectClaimItemUpdate(intent({ interestAccrualStatus: "MAYBE" }), {})).toEqual(unsupported);
    expect(projectClaimItemUpdate(intent({ interestStartDateProvenance: "SOMETHING" }), {})).toEqual(unsupported);
    expect(projectClaimItemUpdate(intent({ interestStartDate: "08/04/2026" }), {})).toEqual(unsupported);
    expect(projectClaimItemUpdate(intent({ interestTypeCode: "NOPE" }), {})).toEqual(unsupported);
    expect(projectClaimItemUpdate(intent({ interestAccrualStatus: "ACCRUES" }, { currentSnapshot: null }), {})).toEqual(unsupported);
    expect(projectClaimItemUpdate(intent({ interestAccrualStatus: "ACCRUES" }, { version: "X" }), {})).toEqual(unsupported);
  });

  it("kayıt defteri: UPDATE bu özete, sorumluluk seçimi kendi özetine gider", () => {
    const update = getApprovalSummary("CLAIM_ITEM_HIGH_IMPACT_CHANGE", intent({ interestAccrualStatus: "ACCRUES", interestStartDateProvenance: "JUDGMENT_DATE" }));
    expect(update.kind).toBe("summary");
    expect(update.fields.some((f) => f.label === "Faiz durumu")).toBe(true);
  });
});
