/**
 * Açılış masraf seti — PEŞİN HARÇ MATRAHI TL olarak hesaplanabilir mi?
 *
 * Ölçülen kusur (main 6917e8aa, gerçek HTTP + disposable PostgreSQL): otomatik açılış masraf seti peşin harcı (TL
 * tarifesi oranı) anapara kalemlerinin SAYISINA para birimine bakmadan uygular. 10.000 USD anaparalı dosyada peşin harç
 * 10.000 TL'ymiş gibi 120,00 TL bulunuyor; talep (toplam 1.431,10 TL) PENDING / BLOCKING kayıt olarak ve muhasebe
 * günlüğüne yazılıyordu.
 *
 * Owner ara kararı (2026-10-01): kur / matrah sözleşmesi yokken yanlış tutarlı otomatik masraf talebi kayda geçmez;
 * dosya açılışı engellenmez; eksik tutar 0 sayılmaz ve talep tamamlanmış gösterilmez. Mevcut sözleşme tutarı eksik
 * (kısmi) talebi desteklemez — kalem tutarı ve talep toplamı zorunludur, talep oluşurken muhasebe günlüğüne yazılır ve
 * UYAP kapısını kilitler — bu yüzden otomatik talep OLUŞTURULMAZ; neden ve tamamlanması gereken bilgi bildirilir.
 *
 * Bu yardımcı HESAP YAPMAZ, tutar ÇEVİRMEZ ve kayıt YAZMAZ; kur tarihi, kur türü ya da matrah kuralı SEÇMEZ. Yalnız şunu
 * bildirir: matrahı oluşturan tutarların tamamı tarife para biriminde mi?
 *
 * Dayanak: RECEIVABLE-GOVERNANCE REC-FX-002 (yetkili kur sözleşmesi olmadan çevirme yok), REC-FEE-003 (eksik hukuki /
 * tarife verisi sessiz 0 ya da varsayılan üretmez).
 */
import { DueCanonicalViewUnsafeError, type DueCanonicalUnsafeCode } from '@/modules/case/due-canonical-overlay';
import { principalRequiredFor, readCasePrincipal, type CaseDebtDue, type CaseDebtItem, type CasePrincipal } from './case-principal';

import type { OpeningExpenseEmailNotSentStatus } from './opening-expense-email-outcome';

/** Açılış masraf kalemlerinin (harç / gider) tarifesinin para birimi. */
export const OPENING_EXPENSE_TARIFF_CURRENCY = 'TRY' as const;

export const OPENING_EXPENSE_FX_BASIS_POLICY_MISSING = 'OPENING_EXPENSE_FX_BASIS_POLICY_MISSING' as const;

/** Dosyada asıl alacak kaydı yok: oranlı harç 0 matrahla hesaplanmaz. */
export const OPENING_EXPENSE_PRINCIPAL_MISSING = 'OPENING_EXPENSE_PRINCIPAL_MISSING' as const;

/** Borç kayıtlı ama asıl alacak türünde değil: peşin harcın matrahı karara bağlanmamıştır. */
export const OPENING_EXPENSE_PRINCIPAL_BASIS_UNDECIDED = 'OPENING_EXPENSE_PRINCIPAL_BASIS_UNDECIDED' as const;
/** Borç satırları ile alacak kalemleri farklı asıl alacak gösteriyor: biri seçilmez. */
export const OPENING_EXPENSE_PRINCIPAL_CONFLICT = 'OPENING_EXPENSE_PRINCIPAL_CONFLICT' as const;

/** Tarife ORANININ matraha uygulanmasıyla bulunan açılış kalemleri (sabit tutarlı kalemler burada yer almaz). */
const RATE_BASED_OPENING_ITEMS = [{ itemCode: 'PESIN_HARC', label: 'Peşin Harç' }] as const;

export interface OpeningExpenseBasisInput {
  /** Dosya para birimi (Case.currency). */
  readonly caseCurrency?: string | null;
  /** Peşin harç matrahını oluşturan kayıtların para birimleri (kalem yoksa boş: matrah dosya anaparasıdır). */
  readonly basisRecordCurrencies: readonly (string | null | undefined)[];
}

export interface OpeningExpenseNotCalculableItem {
  readonly itemCode: string;
  readonly label: string;
}

export interface OpeningExpenseBasisCalculable {
  readonly calculable: true;
}

export interface OpeningExpenseBasisNotCalculable {
  readonly calculable: false;
  readonly reasonCode: typeof OPENING_EXPENSE_FX_BASIS_POLICY_MISSING | typeof OPENING_EXPENSE_PRINCIPAL_MISSING
    | typeof OPENING_EXPENSE_PRINCIPAL_BASIS_UNDECIDED | typeof OPENING_EXPENSE_PRINCIPAL_CONFLICT | 'TARIFF_ITEM_MISSING' | 'INTEREST_RATE_UNAVAILABLE' | DueCanonicalUnsafeCode;
  /** Kullanıcıya gösterilecek neden. */
  readonly message: string;
  /** Talebin oluşturulabilmesi için tamamlanması gereken bilgi. */
  readonly requiredInfo: readonly string[];
  /** Hesaplanamayan kalemler (tutarları YOKTUR; 0 değildir). */
  readonly notCalculableItems: readonly OpeningExpenseNotCalculableItem[];
  readonly caseCurrency: string;
  /** Dosya para birimi dahil, matrahta görülen para birimleri (sıralı, tekil). */
  readonly basisCurrencies: readonly string[];
  readonly tariffCurrency: typeof OPENING_EXPENSE_TARIFF_CURRENCY;
}

export type OpeningExpenseBasisDecision = OpeningExpenseBasisCalculable | OpeningExpenseBasisNotCalculable;

/** Otomatik açılış masraf setinin durumu (salt okuma). */
export interface OpeningExpenseAutomationStatus {
  readonly caseId: string;
  readonly clientAssigned: boolean;
  readonly expenseTarget?: Omit<import('./expense-target').ExpenseTargetStatus, 'candidates'>;
  /** İptal edilmemiş OPENING aşamalı talep var mı? */
  readonly openingRequestExists: boolean;
  /** Dosyadaki iptal edilmemiş masraf talebi sayısı (elle oluşturulanlar dahil). */
  readonly activeExpenseRequestCount: number;
  readonly automaticCalculation: OpeningExpenseBasisDecision;
  /** Yalnız gönderilmemiş (PENDING) açılış talebinin SON e-posta denemesi başarısızsa gelir; aksi hâlde alan yoktur. */
  readonly openingRequestEmail?: OpeningExpenseEmailNotSentStatus;
}

/** Dosya açılış yanıtındaki sonuç: otomatik açılış masraf talebi OLUŞTURULMADI. */
export interface OpeningExpenseNotCreatedOutcome extends Omit<OpeningExpenseBasisNotCalculable, 'calculable' | 'reasonCode'> {
  readonly reasonCode: OpeningExpenseBasisNotCalculable['reasonCode'] | 'EXPENSE_TARGET_REQUIRED' | 'EXPENSE_TARGET_MISSING';
  readonly status: 'NOT_CREATED';
  /** Kullanıcı masraf e-postası istemiş miydi? Talep oluşmadığı için e-posta GÖNDERİLMEZ. */
  readonly expenseEmailRequested: boolean;
  readonly expenseEmailSent: false;
}

const normalizeCurrency = (value: string | null | undefined, fallback: string): string => {
  const code = String(value ?? '').trim().toUpperCase();
  return code || fallback;
};

/** Tarife oranının uygulanacağı matrahın para birimi durumu (tutar, kur ya da toplam İÇERMEZ). */
export interface ExpenseBasisCurrencyProfile {
  /** Matrahı oluşturan tutarların tamamı tarife para biriminde mi? */
  readonly tariffCurrencyOnly: boolean;
  readonly caseCurrency: string;
  /** Dosya para birimi dahil, matrahta görülen para birimleri (sıralı, tekil). */
  readonly basisCurrencies: readonly string[];
  /** Nedenin durum kısmı ("dosya para birimi USD" vb.); matrah tarife para birimindeyse boştur. */
  readonly context: string;
}

/**
 * <remarks>
 * Çağrıldığı yerler:
 * - evaluateOpeningExpenseBasis() (açılış seti: peşin harç)
 * - evaluateStageExpenseBasis() (aşama setleri: haciz harcı, satış harcı) — stage-expense-basis.ts
 * </remarks>
 */
export function describeExpenseBasisCurrencies(input: OpeningExpenseBasisInput): ExpenseBasisCurrencyProfile {
  const tariff = OPENING_EXPENSE_TARIFF_CURRENCY;
  // Şemada para birimi alanları zorunludur (varsayılan TRY); boş değer yalnız savunma amaçlı ele alınır.
  const caseCurrency = normalizeCurrency(input.caseCurrency, tariff);
  const recordCurrencies = [...new Set(input.basisRecordCurrencies.map((currency) => normalizeCurrency(currency, caseCurrency)))].sort();
  const basisCurrencies = [...new Set([caseCurrency, ...recordCurrencies])].sort();

  if (basisCurrencies.length === 1 && basisCurrencies[0] === tariff) {
    return { tariffCurrencyOnly: true, caseCurrency, basisCurrencies, context: '' };
  }

  let context: string;
  if (basisCurrencies.length === 1) {
    context = `dosya para birimi ${caseCurrency}`;
  } else if (recordCurrencies.length <= 1) {
    context = `dosya para birimi (${caseCurrency}) ile anapara kalemlerinin para birimi (${recordCurrencies[0]}) uyuşmuyor`;
  } else {
    context = `anapara kalemleri birden fazla para biriminde (${recordCurrencies.join(', ')})`;
  }

  return { tariffCurrencyOnly: false, caseCurrency, basisCurrencies, context };
}

/**
 * <remarks>
 * Çağrıldığı yerler:
 * - ExpenseRequestService.createOpeningExpenseSet() → POST /expense-requests/case/:caseId/opening,
 *   POST /expense-requests/case/:caseId/stage/OPENING ve dosya açılışı
 * - ExpenseRequestService.evaluateOpeningExpenseBasisForCase() → CaseService.create(), GET .../opening-status
 * </remarks>
 */
export function evaluateOpeningExpenseBasis(input: OpeningExpenseBasisInput): OpeningExpenseBasisDecision {
  const { tariffCurrencyOnly, caseCurrency, basisCurrencies, context } = describeExpenseBasisCurrencies(input);

  if (tariffCurrencyOnly) {
    return { calculable: true };
  }

  return {
    calculable: false,
    reasonCode: OPENING_EXPENSE_FX_BASIS_POLICY_MISSING,
    message:
      `Açılış masraf talebi otomatik oluşturulmadı: ${context}. Peşin harç TL tarifesindeki oranla hesaplanır; alacağın TL ` +
      'karşılığı için kullanılacak kur (tarih ve tür) sistemde tanımlı değildir. Peşin harç hesaplanmadı, tutar çevrilmedi ' +
      've eksik tutarla talep oluşturulmadı. Masraf talebi, kalemler elle girilerek oluşturulabilir.',
    requiredInfo: ['Peşin harç tutarı (TL)'],
    notCalculableItems: RATE_BASED_OPENING_ITEMS,
    caseCurrency,
    basisCurrencies,
    tariffCurrency: OPENING_EXPENSE_TARIFF_CURRENCY,
  };
}

/**
 * Asıl alacak tutarı okunamıyorsa nedeninin durum cümlesi; açılış seti ile masraf paketi aynı nedeni söyler. Matrah kararı vermez.
 *
 * <remarks>Çağrıldığı yerler: openingPrincipalGap(), describeMissingPrincipal() (cost-package-basis.ts)</remarks>
 */
export function describePrincipalGap(basis: Pick<CasePrincipal, 'state' | 'debtLabels'>): { sentence: string; remedy: string; requiredInfo: string[] } {
  if (basis.state === 'UNDECIDED') {
    return {
      sentence: `dosyadaki borç türünde (${basis.debtLabels.join(', ')}) peşin harç matrahı belirlenmedi`,
      remedy: 'Peşin harcın tutarını belirleyip masraf talebini, "Peşin Harç" dahil kalemleri elle girerek oluşturun. Dosyada ayrıca asıl alacak varsa onu kaydedin.',
      requiredInfo: ['Peşin harç tutarı (TL)'],
    };
  }
  if (basis.state === 'CONFLICT') {
    return {
      sentence: 'dosyanın borç satırları ile alacak kalemlerindeki asıl alacak tutarı uyuşmuyor',
      remedy: 'Hangisinin doğru olduğu seçilmedi. Kayıtları düzeltin ya da masraf talebini, "Peşin Harç" dahil kalemleri elle girerek oluşturun.',
      requiredInfo: ['Doğru asıl alacak tutarı (TL)'],
    };
  }
  return {
    sentence: basis.state === 'EXCLUDED'
      ? 'dosyada etkin asıl alacak tutarı kayıtlı değil; asıl alacak kalemlerinin tamamı iptal ya da feragat edilmiş'
      : 'dosyada asıl alacak tutarı kayıtlı değil',
    remedy: 'Önce asıl alacağı kaydedin ya da masraf talebini kalemleri elle girerek oluşturun.',
    requiredInfo: ['Asıl alacak tutarı (TL)'],
  };
}

/**
 * Açılış setinin matrahı ve matrahın para birimi kararı. Borç satırının dövizi kararı tek başına veriyorsa, kalemle bağı uyuşmasa da
 * neden döviz gerekçesidir; öteki uyuşmazlık okuyucunun kendi hatasıyla (409) durur.
 *
 * <remarks>Çağrıldığı yerler: ExpenseRequestService.createOpeningExpenseSet() ve evaluateOpeningExpenseBasisForCase(), loadOpeningExpenseRequirement()</remarks>
 */
export function readOpeningBasis<D extends CaseDebtDue>(caseItem: {
  id?: string; currency?: string | null; principalAmount?: unknown; dues?: D[]; claimItems?: CaseDebtItem[];
}): { basis: OpeningExpenseBasisDecision; principal: CasePrincipal<D> } {
  const decide = (currencies: OpeningExpenseBasisInput['basisRecordCurrencies']) => evaluateOpeningExpenseBasis({ caseCurrency: caseItem.currency, basisRecordCurrencies: currencies });
  try {
    const principal = readCasePrincipal(caseItem, caseItem.dues, caseItem.claimItems);
    return { basis: decide(principal.currencies), principal };
  } catch (error) {
    const currencies = (caseItem.dues ?? []).filter((due) => (due.type ?? 'PRINCIPAL') === 'PRINCIPAL').map((due) => due.currency);
    const basis = decide(currencies);
    if (!(error instanceof DueCanonicalViewUnsafeError) || basis.calculable) throw error;
    return { basis, principal: { state: 'CONFLICT', principal: 0, dues: [], currencies, debtLabels: [] } };
  }
}

const PRINCIPAL_GAP_CODES = { UNDECIDED: OPENING_EXPENSE_PRINCIPAL_BASIS_UNDECIDED, CONFLICT: OPENING_EXPENSE_PRINCIPAL_CONFLICT } as const;

/**
 * Peşin harcın matrahı okunamayan TL dosyanın kararı: peşin harç 0 sayılmaz, talep yazılmaz. Matrah kayıtlıysa ya da takip türü
 * asıl alacak gerektirmiyorsa null. Çelişkili kayıt tahliye takibinde de durdurur: orada matrah isteğe bağlıdır ama 0 değildir.
 *
 * <remarks>Çağrıldığı yerler: ExpenseRequestService.createOpeningExpenseSet() ve evaluateOpeningExpenseBasisForCase(), loadOpeningExpenseRequirement()</remarks>
 */
export function openingPrincipalGap(basis: CasePrincipal, feeCaseType: string): OpeningExpenseBasisNotCalculable | null {
  if (basis.state === 'RECORDED' || feeCaseType === 'ILAMLI' || (basis.state !== 'CONFLICT' && !principalRequiredFor(feeCaseType))) return null;
  const { sentence, remedy, requiredInfo } = describePrincipalGap(basis);
  return {
    calculable: false,
    reasonCode: PRINCIPAL_GAP_CODES[basis.state as keyof typeof PRINCIPAL_GAP_CODES] ?? OPENING_EXPENSE_PRINCIPAL_MISSING,
    message: `Açılış masraf talebi oluşturulmadı: ${sentence}. Peşin harç hesaplanmadı ve 0 sayılmadı. ${remedy}`,
    requiredInfo,
    notCalculableItems: RATE_BASED_OPENING_ITEMS,
    caseCurrency: OPENING_EXPENSE_TARIFF_CURRENCY,
    basisCurrencies: [OPENING_EXPENSE_TARIFF_CURRENCY],
    tariffCurrency: OPENING_EXPENSE_TARIFF_CURRENCY,
  };
}

/**
 * Takip öncesi faizi hesaplanamayan dosyanın kararı: eksik faizle peşin harç yazılmaz. İleti faiz hesabının kendisindendir.
 *
 * <remarks>Çağrıldığı yerler: ExpenseRequestService.evaluateOpeningExpenseBasisForCase()</remarks>
 */
export function openingInterestUnavailable(message: string): OpeningExpenseBasisNotCalculable {
  return {
    calculable: false,
    reasonCode: 'INTEREST_RATE_UNAVAILABLE',
    message,
    requiredInfo: ['Takip öncesi dönemin faiz oranı'],
    notCalculableItems: RATE_BASED_OPENING_ITEMS,
    caseCurrency: OPENING_EXPENSE_TARIFF_CURRENCY,
    basisCurrencies: [OPENING_EXPENSE_TARIFF_CURRENCY],
    tariffCurrency: OPENING_EXPENSE_TARIFF_CURRENCY,
  };
}

/**
 * Borç satırı ile kaleminin bağı okunamayan dosyanın kararı: hangi tutarın doğru olduğu belli değildir, tutar üretilmez. Durum uçları
 * nedeni bununla söyler; yazan yol aynı kodla (409) durmaya devam eder.
 *
 * <remarks>Çağrıldığı yerler: ExpenseRequestService.evaluateOpeningExpenseBasisForCase()</remarks>
 */
export function openingLinkUnreadable(error: DueCanonicalViewUnsafeError): OpeningExpenseBasisNotCalculable {
  return {
    calculable: false,
    reasonCode: error.code,
    message: `Açılış masraf talebi oluşturulmadı. ${error.message}`,
    requiredInfo: ['Borç kaydına bağlı tek ve aynı para biriminde alacak kalemi'],
    notCalculableItems: RATE_BASED_OPENING_ITEMS,
    caseCurrency: OPENING_EXPENSE_TARIFF_CURRENCY,
    basisCurrencies: [OPENING_EXPENSE_TARIFF_CURRENCY],
    tariffCurrency: OPENING_EXPENSE_TARIFF_CURRENCY,
  };
}

/**
 * <remarks>
 * Çağrıldığı yerler:
 * - CaseService.create() → POST /cases yanıtındaki `openingExpenseRequest` alanı
 * </remarks>
 */
export function buildOpeningExpenseNotCreatedOutcome(
  decision: OpeningExpenseBasisNotCalculable,
  expenseEmailRequested: boolean,
): OpeningExpenseNotCreatedOutcome {
  return {
    status: 'NOT_CREATED',
    reasonCode: decision.reasonCode,
    message: decision.message,
    requiredInfo: decision.requiredInfo,
    notCalculableItems: decision.notCalculableItems,
    caseCurrency: decision.caseCurrency,
    basisCurrencies: decision.basisCurrencies,
    tariffCurrency: decision.tariffCurrency,
    expenseEmailRequested,
    expenseEmailSent: false,
  };
}
