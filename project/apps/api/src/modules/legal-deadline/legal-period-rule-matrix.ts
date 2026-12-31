import { ProceedingType, RentalType, BankruptcyType, JudgmentExecutionType, NextActionType } from "@prisma/client";

/**
 * MPB-028(a) PR-3C — Canonical Proceeding-Type and Legal-Period Rule Matrix.
 *
 * Tek merkezli, typed kanonik süre kaynağı (owner Decision, 2026-07-13). Hiçbir tüketici
 * kod içinde +7/+10/+15/+30 gibi sabit sayı YAZMAZ — hepsi bu tablodan okunur.
 *
 * Kapsam dışı bırakılan ProceedingType'lar (owner'ın açık sınırı — "doğrulanmamış süre
 * kuralı ekleme; UNRESOLVED bırak"): alt türü yazılmamış PLEDGE ve MORTGAGE, bağımsız EVICTION, PUBLIC_RECEIVABLE.
 * Bu tabloda bilinçli olarak YOKTURLAR; resolveLegalPeriodRule bunlar için UNRESOLVED (null)
 * döner — tahmin edilmiş bir sayı ASLA üretilmez.
 *
 * Rehin ve ipotek (S45-A, owner 31.12.2026): süre, gönderilen emre göre değişir (İİK m. 146, 149, 149/b, 150/h; mevzuat.gov.tr
 * MevzuatNo=2004 ve Yönetmelik Örnek 6, 8, 9, 44; 31.12.2026'da okundu). Hangi emir olduğu bilinmeyen dosyada kural yine yoktur.
 *
 * MTS bu tabloda YOKTUR — MTS bir ProceedingType değildir (bkz. PreEnforcementProcessType).
 *
 * Enstrüman (çek/bono/poliçe) ayrımı bilinçli olarak YOKTUR — owner Decision: CAMBIO'nun
 * süre kuralı enstrüman türüne göre farklılaşmaz; kanonik enstrüman kaynağı ayrı, mevcut
 * `CaseInstrument[]` modelidir, bu PR'ın kapsamı dışındadır.
 */

/** Rehin / ipotek takibinin süre alt türü: borçluya gönderilen emir. */
export const PLEDGE_PERIOD_TYPES = Object.freeze({
  /** m. 146, Örnek 8 */ MOVABLE_PAYMENT_ORDER: 'MOVABLE_PAYMENT_ORDER',
  /** m. 149/b, Örnek 9 */ MORTGAGE_PAYMENT_ORDER: 'MORTGAGE_PAYMENT_ORDER',
  /** m. 149 ve 150/ı, Örnek 6 */ MORTGAGE_EXECUTION_ORDER: 'MORTGAGE_EXECUTION_ORDER',
  /** m. 150/h, Örnek 44 */ MOVABLE_EXECUTION_ORDER: 'MOVABLE_EXECUTION_ORDER',
});

export interface LegalPeriodRule {
  readonly proceedingType: ProceedingType;
  readonly subTypeCode: string | null;
  readonly objectionDays: number | null;
  readonly paymentDays: number | null;
  readonly vacateDays: number | null;
  readonly performanceDays: number | null;
  readonly complaintDays: number | null;
  /**
   * true ise performanceDays kanonik tabloda sabit bir sayı TAŞIMAZ (owner Decision —
   * JUDGMENT_ENFORCEMENT.SPECIFIC_PERFORMANCE, İİK m.30 "bir işin yapılması/yapılmaması"):
   * mahkeme/icra müdürünce belirlenir, çağıran tarafından doğrulanmış bir girdi olarak
   * sağlanmalıdır (PR-2'nin objectionPeriodDays caller-supplied deseniyle aynı ilke) —
   * servis bu durumda TAHMİN ETMEZ, fail-closed davranır.
   */
  readonly requiresCallerSuppliedPerformanceDays: boolean;
  readonly nextActionType: NextActionType;
}

function rule(input: Omit<LegalPeriodRule, "requiresCallerSuppliedPerformanceDays"> & {
  requiresCallerSuppliedPerformanceDays?: boolean;
}): LegalPeriodRule {
  return { requiresCallerSuppliedPerformanceDays: false, ...input };
}

/**
 * Anahtar: `${proceedingType}` (subType'ı olmayan ProceedingType'lar için) veya
 * `${proceedingType}:${subTypeCode}` (RENT/BANKRUPTCY/JUDGMENT_ENFORCEMENT için).
 */
const RULE_MATRIX: ReadonlyMap<string, LegalPeriodRule> = new Map<string, LegalPeriodRule>([
  [
    ProceedingType.GENERAL_EXECUTION,
    rule({
      proceedingType: ProceedingType.GENERAL_EXECUTION,
      subTypeCode: null,
      objectionDays: 7,
      paymentDays: 7,
      vacateDays: null,
      performanceDays: null,
      complaintDays: null,
      nextActionType: NextActionType.HACIZ_REQUEST_ELIGIBLE,
    }),
  ],
  [
    ProceedingType.CAMBIO,
    rule({
      proceedingType: ProceedingType.CAMBIO,
      subTypeCode: null,
      objectionDays: 5,
      paymentDays: 10,
      vacateDays: null,
      performanceDays: null,
      complaintDays: null,
      nextActionType: NextActionType.HACIZ_REQUEST_ELIGIBLE,
    }),
  ],
  [
    `${ProceedingType.RENT}:${RentalType.RESIDENTIAL_COMMERCIAL}`,
    rule({
      proceedingType: ProceedingType.RENT,
      subTypeCode: RentalType.RESIDENTIAL_COMMERCIAL,
      objectionDays: 7,
      paymentDays: null,
      vacateDays: 30,
      performanceDays: null,
      complaintDays: null,
      nextActionType: NextActionType.EVICTION_REQUEST_ELIGIBLE,
    }),
  ],
  [
    `${ProceedingType.RENT}:${RentalType.GENERAL}`,
    rule({
      proceedingType: ProceedingType.RENT,
      subTypeCode: RentalType.GENERAL,
      objectionDays: 7,
      paymentDays: null,
      vacateDays: 10,
      performanceDays: null,
      complaintDays: null,
      nextActionType: NextActionType.EVICTION_REQUEST_ELIGIBLE,
    }),
  ],
  [
    `${ProceedingType.RENT}:${RentalType.CROP}`,
    rule({
      proceedingType: ProceedingType.RENT,
      subTypeCode: RentalType.CROP,
      objectionDays: 7,
      paymentDays: null,
      vacateDays: 60,
      performanceDays: null,
      complaintDays: null,
      nextActionType: NextActionType.EVICTION_REQUEST_ELIGIBLE,
    }),
  ],
  [
    `${ProceedingType.RENT}:${RentalType.EVICTION_COMMITMENT}`,
    rule({
      proceedingType: ProceedingType.RENT,
      subTypeCode: RentalType.EVICTION_COMMITMENT,
      objectionDays: 7,
      paymentDays: null,
      vacateDays: 15,
      performanceDays: null,
      complaintDays: null,
      nextActionType: NextActionType.EVICTION_REQUEST_ELIGIBLE,
    }),
  ],
  [
    `${ProceedingType.BANKRUPTCY}:${BankruptcyType.ORDINARY}`,
    rule({
      proceedingType: ProceedingType.BANKRUPTCY,
      subTypeCode: BankruptcyType.ORDINARY,
      objectionDays: 7,
      paymentDays: 7,
      vacateDays: null,
      performanceDays: null,
      complaintDays: null,
      nextActionType: NextActionType.BANKRUPTCY_REQUEST_ELIGIBLE,
    }),
  ],
  [
    `${ProceedingType.BANKRUPTCY}:${BankruptcyType.CAMBIO}`,
    rule({
      proceedingType: ProceedingType.BANKRUPTCY,
      subTypeCode: BankruptcyType.CAMBIO,
      objectionDays: 5,
      paymentDays: 5,
      vacateDays: null,
      performanceDays: null,
      complaintDays: null,
      nextActionType: NextActionType.BANKRUPTCY_REQUEST_ELIGIBLE,
    }),
  ],
  [
    `${ProceedingType.JUDGMENT_ENFORCEMENT}:${JudgmentExecutionType.MONEY_OR_SECURITY}`,
    rule({
      proceedingType: ProceedingType.JUDGMENT_ENFORCEMENT,
      subTypeCode: JudgmentExecutionType.MONEY_OR_SECURITY,
      objectionDays: null,
      paymentDays: null,
      vacateDays: null,
      performanceDays: 7,
      complaintDays: null,
      nextActionType: NextActionType.FORCED_PERFORMANCE_ELIGIBLE,
    }),
  ],
  [
    `${ProceedingType.JUDGMENT_ENFORCEMENT}:${JudgmentExecutionType.MOVABLE_DELIVERY}`,
    rule({
      proceedingType: ProceedingType.JUDGMENT_ENFORCEMENT,
      subTypeCode: JudgmentExecutionType.MOVABLE_DELIVERY,
      objectionDays: null,
      paymentDays: null,
      vacateDays: null,
      performanceDays: 7,
      complaintDays: null,
      nextActionType: NextActionType.FORCED_DELIVERY_ELIGIBLE,
    }),
  ],
  [
    `${ProceedingType.JUDGMENT_ENFORCEMENT}:${JudgmentExecutionType.IMMOVABLE_DELIVERY_OR_EVICTION}`,
    rule({
      proceedingType: ProceedingType.JUDGMENT_ENFORCEMENT,
      subTypeCode: JudgmentExecutionType.IMMOVABLE_DELIVERY_OR_EVICTION,
      objectionDays: null,
      paymentDays: null,
      vacateDays: 7,
      performanceDays: null,
      complaintDays: null,
      nextActionType: NextActionType.EVICTION_REQUEST_ELIGIBLE,
    }),
  ],
  [
    `${ProceedingType.JUDGMENT_ENFORCEMENT}:${JudgmentExecutionType.SPECIFIC_PERFORMANCE}`,
    rule({
      proceedingType: ProceedingType.JUDGMENT_ENFORCEMENT,
      subTypeCode: JudgmentExecutionType.SPECIFIC_PERFORMANCE,
      objectionDays: null,
      paymentDays: null,
      vacateDays: null,
      performanceDays: null,
      complaintDays: null,
      requiresCallerSuppliedPerformanceDays: true,
      nextActionType: NextActionType.FORCED_PERFORMANCE_ELIGIBLE,
    }),
  ],
  [
    `${ProceedingType.JUDGMENT_ENFORCEMENT}:${JudgmentExecutionType.MORTGAGE_JUDGMENT}`,
    rule({
      proceedingType: ProceedingType.JUDGMENT_ENFORCEMENT,
      subTypeCode: JudgmentExecutionType.MORTGAGE_JUDGMENT,
      objectionDays: null,
      paymentDays: null,
      vacateDays: null,
      performanceDays: 30,
      complaintDays: null,
      nextActionType: NextActionType.SALE_REQUEST_ELIGIBLE,
    }),
  ],
  [
    `${ProceedingType.PLEDGE}:${PLEDGE_PERIOD_TYPES.MOVABLE_PAYMENT_ORDER}`,
    rule({
      proceedingType: ProceedingType.PLEDGE,
      subTypeCode: PLEDGE_PERIOD_TYPES.MOVABLE_PAYMENT_ORDER,
      objectionDays: 7,
      paymentDays: 15,
      vacateDays: null,
      performanceDays: null,
      complaintDays: null,
      nextActionType: NextActionType.SALE_REQUEST_ELIGIBLE,
    }),
  ],
  [
    `${ProceedingType.PLEDGE}:${PLEDGE_PERIOD_TYPES.MOVABLE_EXECUTION_ORDER}`,
    rule({
      proceedingType: ProceedingType.PLEDGE,
      subTypeCode: PLEDGE_PERIOD_TYPES.MOVABLE_EXECUTION_ORDER,
      objectionDays: null,
      paymentDays: null,
      vacateDays: null,
      performanceDays: 7,
      complaintDays: null,
      nextActionType: NextActionType.SALE_REQUEST_ELIGIBLE,
    }),
  ],
  [
    `${ProceedingType.MORTGAGE}:${PLEDGE_PERIOD_TYPES.MORTGAGE_PAYMENT_ORDER}`,
    rule({
      proceedingType: ProceedingType.MORTGAGE,
      subTypeCode: PLEDGE_PERIOD_TYPES.MORTGAGE_PAYMENT_ORDER,
      objectionDays: 7,
      paymentDays: 30,
      vacateDays: null,
      performanceDays: null,
      complaintDays: null,
      nextActionType: NextActionType.SALE_REQUEST_ELIGIBLE,
    }),
  ],
  [
    `${ProceedingType.MORTGAGE}:${PLEDGE_PERIOD_TYPES.MORTGAGE_EXECUTION_ORDER}`,
    rule({
      proceedingType: ProceedingType.MORTGAGE,
      subTypeCode: PLEDGE_PERIOD_TYPES.MORTGAGE_EXECUTION_ORDER,
      objectionDays: null,
      paymentDays: null,
      vacateDays: null,
      performanceDays: 30,
      complaintDays: null,
      nextActionType: NextActionType.SALE_REQUEST_ELIGIBLE,
    }),
  ],
]);

/** İtirazı reddedilen borçlunun mal beyanı süresi (İİK m. 75; m. 168/6 ihtarı). Takip türüne bağlı değildir. */
/// <remarks>
/// Çağrıldığı yerler:
///  - paymentOrderNotice() (kambiyo ödeme emri)
/// </remarks>
export const REJECTED_OBJECTION_DECLARATION_DAYS = 3;

/**
 * Üçüncü kişiye gönderilen haciz ihbarnamelerinin süreleri (İİK m. 89/2-3; mevzuat.gov.tr, 31.12.2026'da okundu). Takip türüne bağlı
 * değildir; bu yüzden yukarıdaki tabloda satırı yoktur. `third`: ödeme, teslim ya da menfi tespit davası; `actionProof`: dava belgesinin teslimi.
 */
/// <remarks>
/// Çağrıldığı yerler:
///  - garnishmentNotice() (89/1, 89/2, 89/3 metni), ThirdPartyService (89 zincirinin bekleme süresi)
/// </remarks>
export const GARNISHMENT_NOTICE_PERIODS = Object.freeze({ first: 7, second: 7, third: 15, actionProof: 20 });

/**
 * Kanonik kuralı ProceedingType (+ varsa subTypeCode) üzerinden çözer. Eşleşme yoksa
 * (alt türsüz PLEDGE/MORTGAGE, bağımsız EVICTION ve PUBLIC_RECEIVABLE dahil) null döner — tahmin ETMEZ.
 */
export function resolveLegalPeriodRule(
  proceedingType: ProceedingType,
  subTypeCode?: string | null,
): LegalPeriodRule | null {
  const key = subTypeCode ? `${proceedingType}:${subTypeCode}` : proceedingType;
  return RULE_MATRIX.get(key) ?? null;
}
