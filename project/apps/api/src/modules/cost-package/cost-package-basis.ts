/**
 * Masraf paketi önerisi (POST /cost-packages/compute) — MATRAHA BAĞLI (oranlı) kalemin önerisi hesaplanabilir mi?
 *
 * Ölçülen kusur (main 8727e5d2, gerçek HTTP + disposable PostgreSQL): paket hesabı yüzde kuralını (`calcRule.type =
 * 'percentage'`, `base: 'principalAmount'`) dosya anaparasının SAYISINA para birimine bakmadan uygular. "UYAP Öncesi /
 * Takip Açılış Masrafları" paketinde 1.000.000 USD / EUR anaparalı dosyanın peşin harç önerisi 5.000 TL, paket toplamı
 * 5.857,90 TL — 1.000.000 TL'lik dosyayla AYNI; USD + TRY anaparalı dosyada da aynı. Öneri masraf talebi penceresine dolu
 * gelir; kaydedilirse PENDING / BLOCKING talep ve muhasebe günlüğü olur.
 *
 * Owner ara kararı (2026-10-01): kur / matrah sözleşmesi yokken yanlış tutarlı otomatik masraf tutarı kesinleşmiş gibi
 * oluşmaz / sunulmaz; eksik tutar 0 sayılmaz; sessizce atlanmaz, neden ve tamamlanması gereken bilgi gösterilir; TL
 * dosyanın davranışı değişmez.
 *
 * Bu yardımcı HESAP YAPMAZ, tutar ÇEVİRMEZ ve kayıt YAZMAZ; kur tarihi, kur türü ya da matrah kuralı SEÇMEZ. Yalnız şunu
 * bildirir: hangi kalemin önerisi matraha bağlıdır ve matrah TL değilken eksik kalan öneri nasıl anlatılır? Matrahın TL
 * olup olmadığı kararı açılış masraf setiyle AYNI kaynaktan gelir (opening-expense-basis.ts).
 *
 * KAPSAM DIŞI (owner kararı): dövizli takipte oranlı kalemin hangi tutar ve kur üzerinden hesaplanacağı; istekle gelen
 * anapara sayısının (`principalAmount`) para birimi — beyan edilmediği için dövizli / karma dosyada TL matrah sayılmaz.
 *
 * Dayanak: RECEIVABLE-GOVERNANCE REC-FX-002 (yetkili kur sözleşmesi olmadan çevirme yok), REC-FEE-003 (eksik hukuki /
 * tarife verisi sessiz 0 ya da varsayılan üretmez).
 */
import type { PrismaClient } from '@prisma/client';
import type { ExpenseCalculatorService } from '@/modules/expense-request/expense-calculator.service';
import {
  evaluateOpeningExpenseBasis,
  openingExpenseBasisInputOfCase,
  OPENING_EXPENSE_TARIFF_CURRENCY,
  OpeningExpenseBasisNotCalculable,
} from '@/modules/expense-request/opening-expense-basis';
import { principalRequiredFor } from '@/modules/expense-request/case-principal';
import { feeCaseTypeOfCase } from '@/modules/fee-engine/fee-case-type';
import { applicablePackageItems, isOfficialRateItem, readMissingTariffItems } from './cost-package-official-items';

export const COST_PACKAGE_FX_BASIS_POLICY_MISSING = 'COST_PACKAGE_FX_BASIS_POLICY_MISSING' as const;
/** Resmî kalemin tutarı işlem gününün yıl tarifesinde yok: tutar üretilmez. */
export const COST_PACKAGE_TARIFF_MISSING = 'COST_PACKAGE_TARIFF_MISSING' as const;
/** Oranlı kalemin matrahı (asıl alacak) dosyada kayıtlı değil: 0 matrahla hesaplanmaz. */
export const COST_PACKAGE_PRINCIPAL_MISSING = 'COST_PACKAGE_PRINCIPAL_MISSING' as const;

/**
 * Yüzde kuralının para birimi TAŞIMAYAN (adet) tabanları. Bu listede OLMAYAN her taban parasal matrah sayılır: yeni bir
 * taban sınıflandırılmadan eklenirse dövizli dosyada kalemin önerisi üretilmez (güvenli taraf).
 */
const COUNT_BASES: ReadonlySet<string> = new Set(['debtorCount', 'tebligatCount']);

/** Önerisi hesaplanamayan paket kalemi: kalemin tutar DIŞINDAKİ alanları (tutarı YOKTUR; 0 değildir). */
export interface CostPackageNotCalculableItem {
  readonly itemCode: string;
  readonly label: string;
  readonly isEditable: boolean;
  readonly sortOrder: number;
}

/** Eksik öneri: paket kalemlerinin bir kısmı hesaplanamadı. Yalnız eksik sonucu kabul ettiğini beyan eden çağırana döner. */
export interface CostPackageIncompleteSuggestion {
  readonly reasonCode: typeof COST_PACKAGE_FX_BASIS_POLICY_MISSING | typeof COST_PACKAGE_TARIFF_MISSING | typeof COST_PACKAGE_PRINCIPAL_MISSING;
  /** Kullanıcıya gösterilecek neden. */
  readonly message: string;
  /** Önerinin tamamlanabilmesi için gereken bilgi. */
  readonly requiredInfo: readonly string[];
  /** Hesaplanamayan kalemler; `items` içinde YER ALMAZ ve `totalSuggested` bunları İÇERMEZ. */
  readonly notCalculableItems: readonly CostPackageNotCalculableItem[];
  readonly caseCurrency: string;
  /** Dosya para birimi dahil, matrahta görülen para birimleri (sıralı, tekil). */
  readonly basisCurrencies: readonly string[];
  readonly tariffCurrency: typeof OPENING_EXPENSE_TARIFF_CURRENCY;
  /** Yalnız tarife eksikliğinde: tarifede neyin eksik olduğu. */
  readonly tariffReason?: string;
}

/**
 * Kalemin önerisi parasal matraha (dosya anaparasına) mı bağlı? Sabit tutarlı, adet bazlı ve tanınmayan kural türündeki
 * kalemler (bunlar paket varsayılan tutarını alır) matrahtan bağımsızdır.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - CostPackageService.computeExpenseRequest() → POST /cost-packages/compute, StageTriggerService.handleUyapPrepare()
 * </remarks>
 */
export function isBasisDependentCalcRule(calcRule: unknown): boolean {
  const rule = (calcRule ?? {}) as { type?: unknown; base?: unknown };
  return rule.type === 'percentage' && !COUNT_BASES.has(String(rule.base));
}

/**
 * <remarks>
 * Çağrıldığı yerler:
 * - CostPackageService.computeExpenseRequest() → POST /cost-packages/compute, StageTriggerService.handleUyapPrepare()
 * </remarks>
 */
export function describeIncompleteSuggestion(
  packageName: string,
  notCalculableItems: readonly CostPackageNotCalculableItem[],
  basis: Pick<OpeningExpenseBasisNotCalculable, 'caseCurrency' | 'basisCurrencies' | 'tariffCurrency'>,
): CostPackageIncompleteSuggestion {
  const context =
    basis.basisCurrencies.length === 1
      ? `dosya para birimi ${basis.caseCurrency}`
      : `dosyada birden fazla para birimi var (${basis.basisCurrencies.join(', ')})`;
  const labels = notCalculableItems.map((item) => item.label).join(', ');
  const itemWord = notCalculableItems.length > 1 ? 'kalemler' : 'kalem';

  return {
    reasonCode: COST_PACKAGE_FX_BASIS_POLICY_MISSING,
    message:
      `${packageName} paketinin önerisi eksik: ${context}. ${labels} anaparaya oran uygulanarak TL olarak hesaplanır; alacağın ` +
      `TL karşılığı için kullanılacak kur (tarih ve tür) sistemde tanımlı değildir. ${labels} hesaplanmadı, tutar çevrilmedi ve ` +
      `eksik tutar 0 sayılmadı; paket toplamı bu ${itemWord} olmadan eksiktir. Masraf talebi, kalemler elle girilerek oluşturulabilir.`,
    requiredInfo: notCalculableItems.map((item) => `${item.label} tutarı (TL)`),
    notCalculableItems,
    caseCurrency: basis.caseCurrency,
    basisCurrencies: basis.basisCurrencies,
    tariffCurrency: basis.tariffCurrency,
  };
}

/**
 * Asıl alacağı kayıtlı olmayan TL dosyada oranlı kalemin neden hesaplanmadığını anlatır.
 *
 * <remarks>Çağrıldığı yerler: loadIncompleteSuggestion()</remarks>
 */
export function describeMissingPrincipal(packageName: string, notCalculableItems: readonly CostPackageNotCalculableItem[]): CostPackageIncompleteSuggestion {
  const labels = notCalculableItems.map((item) => item.label).join(', ');
  return {
    reasonCode: COST_PACKAGE_PRINCIPAL_MISSING,
    message:
      `${packageName} paketinin önerisi eksik: dosyada asıl alacak tutarı kayıtlı değil. ${labels} asıl alacağa oran uygulanarak hesaplanır; ` +
      'tutar yazılmadı ve eksik tutar 0 sayılmadı. Önce asıl alacağı kaydedin ya da masraf talebini kalemleri elle girerek oluşturun.',
    requiredInfo: ['Asıl alacak tutarı (TL)'],
    notCalculableItems,
    caseCurrency: OPENING_EXPENSE_TARIFF_CURRENCY,
    basisCurrencies: [OPENING_EXPENSE_TARIFF_CURRENCY],
    tariffCurrency: OPENING_EXPENSE_TARIFF_CURRENCY,
  };
}

/**
 * Tarife eksikliğini anlatır; dövizli matrah ya da eksik asıl alacak nedeniyle eksik kalem de varsa iki neden birleştirilir, kalem bir kez sayılır.
 *
 * <remarks>Çağrıldığı yerler: loadIncompleteSuggestion()</remarks>
 */
export function describeMissingTariff(
  packageName: string,
  missing: { items: readonly CostPackageNotCalculableItem[]; reasons: readonly string[] },
  caseCurrency: string,
  fx: CostPackageIncompleteSuggestion | null,
): CostPackageIncompleteSuggestion {
  const labels = missing.items.map((item) => item.label).join(', ');
  const tariffReason = missing.reasons.join('; ');
  const message =
    `${packageName} paketinin önerisi eksik: ${tariffReason}. ${labels} için tutar yazılmadı ve eksik tutar 0 sayılmadı; paket ` +
    'toplamı eksiktir. Büronun mali yetkilisi yılın tarifesini onaylamalıdır; beklemeden masraf talebi, kalemler elle girilerek oluşturulabilir.';
  const notCalculableItems = [...missing.items, ...(fx?.notCalculableItems ?? []).filter((item) => !missing.items.some((other) => other.itemCode === item.itemCode))]
    .sort((left, right) => left.sortOrder - right.sortOrder);
  return {
    reasonCode: COST_PACKAGE_TARIFF_MISSING,
    message: fx ? `${message} ${fx.message}` : message,
    requiredInfo: notCalculableItems.map((item) => `${item.label} tutarı (TL)`),
    notCalculableItems,
    caseCurrency: fx?.caseCurrency ?? caseCurrency,
    basisCurrencies: fx?.basisCurrencies ?? [caseCurrency],
    tariffCurrency: OPENING_EXPENSE_TARIFF_CURRENCY,
    tariffReason,
  };
}

/** Önerinin eksik olup olmadığının okunması için gereken en küçük okuma yüzeyi (PrismaService ve işlem istemcisi uyar). */
export type CostPackageBasisReadClient = Pick<PrismaClient, 'due' | 'claimItem'>;

/**
 * Paketin resmî kalemleri yılın tarifesinde, matraha bağlı (oranlı) kalemleri bu dosyada hesaplanabiliyor mu? Hesaplanamıyorsa
 * eksik öneriyi anlatır; tarife tam ve oranlı kalem yoksa ya da matrah TL ise null döner. SALT OKUMA: hesap yapmaz, tutar çevirmez, kayıt yazmaz.
 * Matrah, açılış masraf setiyle AYNI kayıtlardan okunur: anapara kalemleri (Due), yoksa anapara alacak kalemleri.
 * `principalAmount`: çağıranın çözdüğü asıl alacak (packagePrincipalOf); 0 ise oranlı kalem hesaplanmaz.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - CostPackageService.computeExpenseRequest() → POST /cost-packages/compute, StageTriggerService.handleUyapPrepare()
 * - ExpenseRequestService.createFromPackage() → POST /expense-requests/from-package (eksik paketten kayıt reddi)
 * </remarks>
 */
export async function loadIncompleteSuggestion(
  client: CostPackageBasisReadClient,
  caseRow: { id: string; currency: string; type?: string | null; proceedingType?: string | null },
  pkg: {
    name: string;
    items: ReadonlyArray<{ itemCode: string; label: string; isEditable: boolean; sortOrder: number; calcRule: unknown }>;
  },
  calculator: ExpenseCalculatorService,
  principalAmount: number,
): Promise<CostPackageIncompleteSuggestion | null> {
  const items = applicablePackageItems(caseRow, pkg.items);
  const withoutAmount = (item: CostPackageNotCalculableItem): CostPackageNotCalculableItem =>
    ({ itemCode: item.itemCode, label: item.label, isEditable: item.isEditable, sortOrder: item.sortOrder });
  const missing = readMissingTariffItems(calculator, items);
  const rateItems = items.filter((item) => isOfficialRateItem(item.itemCode) || isBasisDependentCalcRule(item.calcRule)).map(withoutAmount);
  const fx = await loadFxIncompleteSuggestion(client, caseRow, pkg.name, rateItems)
    ?? (rateItems.length > 0 && !(principalAmount > 0) && principalRequiredFor(feeCaseTypeOfCase(caseRow)) ? describeMissingPrincipal(pkg.name, rateItems) : null);
  return missing.items.length > 0
    ? describeMissingTariff(pkg.name, { items: missing.items.map(withoutAmount), reasons: missing.reasons }, caseRow.currency, fx)
    : fx;
}

/** Oranlı kalemlerin matrahı TL mi? <remarks>Çağrıldığı yerler: loadIncompleteSuggestion()</remarks> */
async function loadFxIncompleteSuggestion(
  client: CostPackageBasisReadClient,
  caseRow: { id: string; currency: string },
  packageName: string,
  notCalculableItems: readonly CostPackageNotCalculableItem[],
): Promise<CostPackageIncompleteSuggestion | null> {
  if (notCalculableItems.length === 0) {
    return null;
  }

  const [dues, claimItems] = await Promise.all([
    client.due.findMany({ where: { caseId: caseRow.id, type: 'PRINCIPAL' }, select: { currency: true } }),
    client.claimItem.findMany({ where: { caseId: caseRow.id, itemType: 'PRINCIPAL' }, select: { currency: true } }),
  ]);
  const basis = evaluateOpeningExpenseBasis(openingExpenseBasisInputOfCase({ currency: caseRow.currency, dues, claimItems }));

  return basis.calculable ? null : describeIncompleteSuggestion(packageName, notCalculableItems, basis);
}

/**
 * Eksik öneri reddinin (409) gövdesi: tutar, kalem listesi ya da toplam İÇERMEZ; yalnız neden ve gereken bilgi.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - CostPackageService.computeExpenseRequest() (beyansız çağıran)
 * - ExpenseRequestService.createFromPackage() (eksik paketten kayıt)
 * </remarks>
 */
export function incompleteSuggestionConflictBody(suggestion: CostPackageIncompleteSuggestion) {
  return {
    code: suggestion.reasonCode,
    message: suggestion.message,
    requiredInfo: suggestion.requiredInfo,
    notCalculableItems: suggestion.notCalculableItems,
    caseCurrency: suggestion.caseCurrency,
    basisCurrencies: suggestion.basisCurrencies,
    tariffCurrency: suggestion.tariffCurrency,
    ...(suggestion.tariffReason ? { tariffReason: suggestion.tariffReason } : {}),
  };
}
