/**
 * Masraf paketinin RESMÎ harç, pul ve tebligat kalemleri: tutar işlem gününün (bugün) onaylı yıl tarifesinden okunur.
 *
 * Paket satırındaki tutar ve kural (sistem paketlerinde 2025 tutarları kayıtlıdır) bu kalemlerde hiçbir yolda kullanılmaz ve
 * gösterilmez; tarife ya da kalem yoksa tutar üretilmez (0 da yazılmaz). Burada olmayan kalemler büro tahminidir, paketteki
 * tutarla kalır. Hesabın kendisi açılış masraf setiyle AYNI kaynaktandır (ExpenseCalculatorService).
 */
import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { TARIFF_ITEM_MISSING, type ExpenseCalculatorService } from '@/modules/expense-request/expense-calculator.service';
import { resolveCanonicalExpenseCode } from '@/modules/expense-request/expense-item-catalog';
import { feeCaseTypeOfCase } from '@/modules/fee-engine/fee-case-type';

export interface OfficialItemContext {
  readonly debtorCount: number;
  readonly tebligatCount: number;
  readonly principalAmount: number;
  readonly feeCaseType: string;
}

type OfficialAmount = (calculator: ExpenseCalculatorService, context: OfficialItemContext) => Prisma.Decimal;

const PESIN_HARC = 'PESIN_HARC';

/** Kod → hesap. İşlev, istemciden gelen adla nesneden okunmaz; yalnız aşağıdaki sabit kollardan biri seçilir. */
const officialAmountOf = (itemCode: string): OfficialAmount | undefined => {
  switch (resolveCanonicalExpenseCode(itemCode)) {
    case 'BASVURMA_HARCI':
      return (calculator, { principalAmount }) => calculator.calculateBasvurmaHarci(principalAmount);
    case 'VEKALET_HARCI':
      return (calculator) => calculator.calculateVekaletHarci();
    case 'VEKALET_PULU':
      return (calculator) => calculator.calculateVekaletPulu();
    case PESIN_HARC:
      return (calculator, { principalAmount, feeCaseType }) => calculator.calculatePesinHarc(principalAmount, 0, feeCaseType);
    case 'TEBLIGAT_GIDERI':
      return (calculator, { debtorCount }) => calculator.calculateTebligatGideri(debtorCount || 1);
    case 'YENIDEN_TEBLIGAT':
      return (calculator, { tebligatCount }) => calculator.calculateTebligatGideri(tebligatCount || 1);
    case 'HACIZ_HARCI':
      return (calculator) => calculator.calculateHacizHarci();
    case 'SATIS_HARCI':
      return (calculator) => calculator.calculateSatisHarci();
    default:
      return undefined;
  }
};

/**
 * Kalemin tutarı yıl tarifesinden mi gelir?
 *
 * <remarks>Çağrıldığı yerler: CostPackageService.computeExpenseRequest(), withoutStoredOfficialAmounts(), readMissingTariffItems()</remarks>
 */
export function isOfficialTariffItem(itemCode: string): boolean {
  return officialAmountOf(itemCode) !== undefined;
}

/**
 * Kalemin matrahı dosyanın parasal alacağı mı (peşin harç)?
 *
 * <remarks>Çağrıldığı yerler: loadIncompleteSuggestion() (cost-package-basis.ts), CostPackageService.computeExpenseRequest()</remarks>
 */
export function isOfficialRateItem(itemCode: string): boolean {
  return resolveCanonicalExpenseCode(itemCode) === PESIN_HARC;
}

/**
 * Resmî kalemin tarifedeki tutarı; tarife ya da kalem yoksa ExpenseCalculatorService ret (409) verir.
 *
 * <remarks>Çağrıldığı yerler: CostPackageService.computeExpenseRequest(), readMissingTariffItems()</remarks>
 */
export function officialItemAmount(calculator: ExpenseCalculatorService, itemCode: string, context: OfficialItemContext): number {
  const amount = officialAmountOf(itemCode);
  if (!amount) throw new RangeError(`Resmî tarife kalemi değil: ${itemCode}`);
  return amount(calculator, context).toNumber();
}

/**
 * İstemcinin "öneri" diye gönderdiği resmî tutar bugünkü tarifeyle aynı mı? Yıl dönümünde ya da tarife değişince açık kalan
 * pencerenin eski tutarı öneri diye kaydedilmez; farklı kalemler döner. Bilinçli değişiklik `finalAmount` ile yapılır, denetlenmez.
 *
 * <remarks>Çağrıldığı yerler: ExpenseRequestService.createFromPackage() → POST /expense-requests/from-package</remarks>
 */
export function staleOfficialItems<T extends { itemCode: string; suggestedAmount: number }>(
  calculator: ExpenseCalculatorService,
  items: readonly T[],
  context: OfficialItemContext,
): T[] {
  return items.filter((item) => isOfficialTariffItem(item.itemCode)
    && Math.round(item.suggestedAmount * 100) !== Math.round(officialItemAmount(calculator, item.itemCode, context) * 100));
}

/** Paket önerisinin kullanıcıya söylenecek sınırı; tutarı değiştirmez. */
export interface CostPackageNotice {
  readonly code: 'AMOUNT_YEAR_UNKNOWN' | 'SALE_FEE_NOT_INCLUDED';
  readonly message: string;
  readonly itemCodes: readonly string[];
}

/**
 * Önerinin söylenmesi gereken sınırları: yıl tarifesinden gelmeyen kalemin hangi yıla ait olduğu bilinmez; satış paketinde satış
 * harcı yoksa toplam onu içermez.
 *
 * <remarks>Çağrıldığı yerler: CostPackageService.computeExpenseRequest() → POST /cost-packages/compute</remarks>
 */
export function packageNotices(packageCode: string, items: ReadonlyArray<{ itemCode: string; label: string }>): CostPackageNotice[] {
  const notices: CostPackageNotice[] = [];
  const undated = items.filter((item) => !isOfficialTariffItem(item.itemCode));
  if (undated.length > 0) {
    notices.push({
      code: 'AMOUNT_YEAR_UNKNOWN',
      itemCodes: undated.map((item) => item.itemCode),
      message: `${undated.map((item) => item.label).join(', ')}: tutar yılın tarifesinden değil, paketteki kayıttan gelir; hangi yıla ait olduğu bilinmiyor. Kaydetmeden önce denetleyin.`,
    });
  }
  if (packageCode === 'SATIS' && !items.some((item) => resolveCanonicalExpenseCode(item.itemCode) === 'SATIS_HARCI')) {
    notices.push({
      code: 'SALE_FEE_NOT_INCLUDED',
      itemCodes: ['SATIS_HARCI'],
      message: 'Bu pakette Satış Harcı kalemi yok; paket toplamı satış harcını içermez. Satış harcı, satış aşamasının masraf setinde yılın tarifesinden hesaplanır.',
    });
  }
  return notices;
}

/**
 * Bu dosyada uygulanan paket kalemleri: ilama dayanan takipte peşin harç alınmaz (492 s. Kanun m.29).
 *
 * <remarks>Çağrıldığı yerler: CostPackageService.computeExpenseRequest(), loadIncompleteSuggestion()</remarks>
 */
export function applicablePackageItems<T extends { itemCode: string }>(
  caseRow: { proceedingType?: string | null; type?: string | null },
  items: readonly T[],
): T[] {
  return feeCaseTypeOfCase(caseRow) === 'ILAMLI' ? items.filter((item) => !isOfficialRateItem(item.itemCode)) : [...items];
}

/**
 * Tarifede karşılığı olmayan resmî kalemler ve nedenleri. Tutar döndürmez.
 *
 * <remarks>Çağrıldığı yerler: loadIncompleteSuggestion() (cost-package-basis.ts)</remarks>
 */
export function readMissingTariffItems<T extends { itemCode: string }>(
  calculator: ExpenseCalculatorService,
  items: readonly T[],
): { items: T[]; reasons: string[] } {
  const missing: T[] = [];
  const reasons = new Set<string>();
  for (const item of items) {
    if (!isOfficialTariffItem(item.itemCode)) continue;
    try {
      officialItemAmount(calculator, item.itemCode, { debtorCount: 1, tebligatCount: 1, principalAmount: 0, feeCaseType: 'ILAMSIZ' });
    } catch (error) {
      const body = error instanceof ConflictException ? (error.getResponse() as { code?: string; message?: string }) : null;
      if (body?.code !== TARIFF_ITEM_MISSING) throw error;
      missing.push(item);
      reasons.add(String(body.message).split(';')[0]);
    }
  }
  return { items: missing, reasons: [...reasons] };
}

/**
 * Paket tanımı dışarı verilirken resmî kalemin kayıtlı (eski yıl) tutarı ve kuralı çıkarılır.
 *
 * <remarks>Çağrıldığı yerler: CostPackageService.findAll() / findByCode() → GET /cost-packages, GET /cost-packages/:code</remarks>
 */
export function withoutStoredOfficialAmounts<I extends { itemCode: string; defaultAmount: unknown; calcRule: unknown }, P extends object>(pkg: P & { items: I[] }) {
  return {
    ...pkg,
    items: pkg.items.map((item) => (isOfficialTariffItem(item.itemCode) ? { ...item, defaultAmount: null, calcRule: null } : item)),
  };
}
