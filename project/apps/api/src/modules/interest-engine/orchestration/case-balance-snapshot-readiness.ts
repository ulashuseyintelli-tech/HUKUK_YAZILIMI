/**
 * ADR-014 PR-8a: read-only snapshot/readiness signal.
 *
 * Bu katman snapshot URETMEZ veya persist ETMEZ. Yalniz mevcut CaseBalance
 * kanitini, ADR-014 MUST-NOT #8'deki bes canonical blocker sinifina kayipsiz
 * ve deterministik olarak indirger. Official snapshot lifecycle PR-8a disidir.
 */
import type { CaseBalanceResult } from './case-balance.service';

export type CanonicalSnapshotBlockerCode =
  | 'REVERSAL_INTEGRITY'
  | 'NO_BUCKETS'
  | 'TBK100_ALLOCATION'
  | 'INTEREST_BASE'
  | 'CURRENCY_INTEGRITY';

export type SnapshotReadinessBlockerCode =
  | CanonicalSnapshotBlockerCode
  | 'CASE_BALANCE_UNAVAILABLE';

export interface SnapshotReadinessBlocker {
  code: SnapshotReadinessBlockerCode;
  sourceCodes: string[];
  message: string;
}

export interface CaseBalanceSnapshotReadiness {
  /** BLOCKED = calculation blocker; UNSAFE = blocker yok ama official snapshot da yok. */
  status: 'BLOCKED' | 'UNSAFE';
  /** PR-8a official veya persisted snapshot uretmez. */
  snapshotAvailable: false;
  /** Runtime cutover/primary authority bu PR'de her durumda kapali kalir. */
  primaryDisplayEligible: false;
  blockers: SnapshotReadinessBlocker[];
}

const REVERSAL_CODES = new Set([
  'REVERSAL_INTEGRITY_INVALID',
  'REVERSAL_REFERENCE_MISSING',
  'REVERSAL_PAYMENT_NOT_FOUND',
  'REVERSAL_TENANT_MISMATCH',
  'REVERSAL_CASE_MISMATCH',
  'REVERSAL_CURRENCY_MISMATCH',
  'REVERSAL_SIGN_INVALID',
  'REVERSAL_AMOUNT_MISMATCH',
  'REVERSAL_DUPLICATE',
]);
const CURRENCY_CODES = new Set(['CURRENCY_MISSING', 'CURRENCY_UNSUPPORTED', 'CURRENCY_MISMATCH']);
const RECOGNIZED_FATAL_CODES = new Set([
  'REVERSAL_INTEGRITY_INVALID',
  'NO_BUCKETS',
  'CURRENCY_MISSING',
  'CURRENCY_UNSUPPORTED',
  'INTEREST_UNRESOLVED',
  'NON_ACCRUING_NOT_SIMULATED',
]);
/** K3-L D2-b1: simüle edilmeyen anapara — mevcut INTEREST_BASE sınıfına bağlanır (yeni sınıf açılmaz). */
const PRINCIPAL_NOT_SIMULATED_CODES = new Set(['INTEREST_UNRESOLVED', 'NON_ACCRUING_NOT_SIMULATED']);

/** Hesabı durdurmayan uyarılar: aynı listede dönerler ama durma nedeni sayılmazlar. */
const ADVISORY_CODES = new Set<string>([
  'RECORDED_INTEREST_GAP', 'RECORDED_INTEREST_CLAIM_UNKNOWN', 'RECORDED_INTEREST_NOT_CLAIMED',
  'PAYMENT_CONVERTED', 'FEE_INTEREST_BASIS_MISSING', 'FEE_DAY_AFTER_AS_OF',
  'CONTRACT_RATE_ABOVE_LIMIT', 'CONTRACT_RATE_LIMIT_NOT_CHECKED', 'TTK_1530_BELOW_AVANS', 'TTK_1530_LONG_TERM', 'TTK_1530_NATURE_UNCONFIRMED', 'BANK_RATE_CHANGED_MID_YEAR',
  'CONTRACT_DEFAULT_RATE_NOT_APPLIED', 'CONTRACT_RATE_NOT_APPLIED', 'CONTRACT_RATE_FLOOR_AFTER_PERIOD', 'CONTRACT_RATE_BELOW_LEGAL', 'FX_TYPE_NAME_MISMATCH', 'LEGAL_RATE_TRANSITION', 'INTEREST_CHOICE_RECORDED', 'FX_CLAIM_CONVERTED', 'FX_CLAIM_FORM_NOT_RECORDABLE',
  'RECORDED_INTEREST_OVERLAP_POSSIBLE', 'JUDGMENT_FEE_NO_INTEREST_UNCONFIRMED', 'JUDGMENT_FINALITY_UNKNOWN',
]);

const uniqueSorted = (values: string[]): string[] => [...new Set(values)].sort();

/** Canonical order: reversal → NO_BUCKETS → TBK100 → interest-base → currency/FX. */
export function buildCaseBalanceSnapshotReadiness(balance: CaseBalanceResult): CaseBalanceSnapshotReadiness {
  const fatalCodes = (balance.diagnostics?.fatal ?? []).map((diagnostic) => diagnostic.code);
  const paymentCodes = (balance.diagnostics?.payments ?? []).map((diagnostic) => diagnostic.code);
  const currencyCodes = (balance.diagnostics?.currency ?? []).map((diagnostic) => diagnostic.code);
  const perCurrencyCodes = (balance.diagnostics?.perCurrency ?? []).map((diagnostic) => diagnostic.code);
  const skippedReasons = (balance.currencyResults ?? [])
    .map((result) => result.skippedReason)
    .filter((reason): reason is NonNullable<typeof reason> => reason != null);
  const blockers: SnapshotReadinessBlocker[] = [];
  const finalDebtStateCurrencyMismatch = (balance.currencyResults ?? []).some((currencyResult) =>
    (currencyResult.result?.finalDebtStates ?? [])
      .some((state) => state.currency !== currencyResult.currency),
  );

  const reversalSourceCodes = uniqueSorted(
    [...fatalCodes, ...paymentCodes].filter((code) => REVERSAL_CODES.has(code)),
  );
  if (reversalSourceCodes.length > 0) {
    blockers.push({
      code: 'REVERSAL_INTEGRITY',
      sourceCodes: reversalSourceCodes,
      message: 'Reversal kaniti gecersiz veya uyumsuz; snapshot/readiness fail-closed kalir.',
    });
  }

  const noBucketsSourceCodes = uniqueSorted([
    ...fatalCodes.filter((code) => code === 'NO_BUCKETS'),
    ...skippedReasons.filter((code) => code === 'NO_BUCKETS'),
  ]);
  if (noBucketsSourceCodes.length > 0) {
    blockers.push({
      code: 'NO_BUCKETS',
      sourceCodes: noBucketsSourceCodes,
      message: 'Odeme etkisi hesaplanabilir claim bucket ile eslesmiyor.',
    });
  }

  const tbk100SourceCodes = uniqueSorted(paymentCodes.filter((code) => code === 'ZERO_OR_NEGATIVE_PAYMENT'));
  if (tbk100SourceCodes.length > 0) {
    blockers.push({
      code: 'TBK100_ALLOCATION',
      sourceCodes: tbk100SourceCodes,
      message: 'Gecersiz odeme girdisi TBK100 tahsis kanitini kullanilamaz kiliyor.',
    });
  }

  const principalNotSimulated =
    fatalCodes.some((code) => PRINCIPAL_NOT_SIMULATED_CODES.has(code)) ||
    skippedReasons.some((code) => PRINCIPAL_NOT_SIMULATED_CODES.has(code));
  // Anaparasız dosya: faiz motoru çalışmadı, masraf / fer'i faizi hesaplanmadı → nihai bakiye yok (mevcut INTEREST_BASE
  // sınıfı; yeni sınıf açılmaz). Kaynak tutarlar ücret projeksiyonunda ayrıca görünür.
  const principalFree = skippedReasons.includes('NO_PRINCIPAL_BASIS');
  const interestBaseSourceCodes = uniqueSorted([
    ...skippedReasons.filter((code) =>
      code === 'ENGINE_ERROR' || code === 'NO_PRINCIPAL_BASIS' || PRINCIPAL_NOT_SIMULATED_CODES.has(code)),
    ...fatalCodes.filter((code) => PRINCIPAL_NOT_SIMULATED_CODES.has(code)),
    ...perCurrencyCodes.filter((code) => !ADVISORY_CODES.has(code)),
    ...(balance.unsimulatedPrincipals ?? []).map((principal) => principal.reasonCode),
  ]);
  if (skippedReasons.includes('ENGINE_ERROR') || principalNotSimulated || principalFree) {
    blockers.push({
      code: 'INTEREST_BASE',
      sourceCodes: interestBaseSourceCodes.length > 0 ? interestBaseSourceCodes : ['ENGINE_ERROR'],
      message: principalNotSimulated
        ? 'Anaparanin faiz tabani cozulemedi veya faizsiz anapara simule edilmedi; kismi ya da sifir faizli bakiye uretilmez.'
        : principalFree && !skippedReasons.includes('ENGINE_ERROR')
          ? "Dosyada anapara yok; masraf / fer'i kaynak tutarlari gosterilir, faizleri hesaplanmadi; nihai bakiye uretilmez."
          : 'Interest-base hesaplama sonucu uretilemedi; bos veya sifir basari fallback uygulanmaz.',
    });
  }

  const currencySourceCodes = uniqueSorted(
    [
      ...fatalCodes,
      ...currencyCodes,
      ...(finalDebtStateCurrencyMismatch ? ['FINAL_DEBT_STATES_CURRENCY_MISMATCH'] : []),
    ].filter((code) => CURRENCY_CODES.has(code) || code === 'FINAL_DEBT_STATES_CURRENCY_MISMATCH'),
  );
  if (currencySourceCodes.length > 0) {
    blockers.push({
      code: 'CURRENCY_INTEGRITY',
      sourceCodes: currencySourceCodes,
      message: 'Currency kaniti eksik veya uyumsuz; conversion ve authority promotion uygulanmaz.',
    });
  }

  const unclassifiedFatalCodes = uniqueSorted(
    fatalCodes.filter((code) => !RECOGNIZED_FATAL_CODES.has(code)),
  );
  if (unclassifiedFatalCodes.length > 0) {
    blockers.push({
      code: 'CASE_BALANCE_UNAVAILABLE',
      sourceCodes: unclassifiedFatalCodes,
      message: 'CaseBalance fatal diagnostic nedeniyle kullanilamaz.',
    });
  }

  return {
    status: blockers.length > 0 ? 'BLOCKED' : 'UNSAFE',
    snapshotAvailable: false,
    primaryDisplayEligible: false,
    blockers,
  };
}
