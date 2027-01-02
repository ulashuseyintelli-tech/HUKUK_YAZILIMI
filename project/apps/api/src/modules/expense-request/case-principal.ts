/**
 * Dosyanın kayıtlı asıl alacağı — açılış masraf seti, masraf paketi önerisi ve UYAP masraf şartı peşin harcın matrahını AYNI ölçüden okur.
 * Yalnız etkin kayıt sayılır: iptal ya da feragat edilmiş kalem ve ona bağlı borç satırı girmez. Onay bekleyen ekleme talebi kalem
 * satırı değildir, onaylanana kadar hiçbir yolda okunmaz; onay bekleyen değişiklikte onaylı değer geçerlidir.
 * Tutar okunamıyorsa 0 kullanılmaz, nedeni (`state`) döner (`principalRequiredFor`).
 */
import type { Prisma, PrismaClient } from '@prisma/client';
import {
  DUE_OVERLAY_CLAIM_ITEM_SELECT, DUE_OVERLAY_EXCLUDED_ITEM_STATUSES, dueSyncSourceDueId, overlayDuesWithCanonicalItems,
  type DueOverlayClaimItem, type DueOverlayRow,
} from '@/modules/case/due-canonical-overlay';

export type CasePrincipalReadClient = Pick<PrismaClient, 'due' | 'claimItem'>;

export interface CasePrincipalRow {
  readonly id: string;
  readonly tenantId: string;
  readonly principalAmount?: Prisma.Decimal | number | null;
}

export type CaseDebtDue = DueOverlayRow & { type?: string; amount?: unknown; currency?: string | null };
export type CaseDebtItem = DueOverlayClaimItem & { itemType: string };

/** Ölçünün kalemden okuduğu alanlar. */
export const CASE_DEBT_ITEM_SELECT = { ...DUE_OVERLAY_CLAIM_ITEM_SELECT, itemType: true } as const;

/**
 * RECORDED: matrah kayıtlı. UNDECIDED: borç kayıtlı ama asıl alacak türünde değil; matrahı karara bağlanmamıştır. CONFLICT: borç satırı ile
 * kalem aynı alacağı farklı tutarla gösteriyor olabilir. EXCLUDED: asıl alacak kalemlerinin tamamı iptal ya da feragat. MISSING: borç yok.
 */
export type CasePrincipalState = 'RECORDED' | 'UNDECIDED' | 'CONFLICT' | 'EXCLUDED' | 'MISSING';

export interface CasePrincipal<D extends CaseDebtDue = CaseDebtDue> {
  readonly state: CasePrincipalState;
  /** Yalnız RECORDED durumunda 0'dan büyüktür. */
  readonly principal: number;
  /** Etkin asıl alacak borç satırları, onaylı değerleriyle. */
  readonly dues: D[];
  /** Matraha giren kayıtların para birimleri. */
  readonly currencies: readonly (string | null | undefined)[];
  /** UNDECIDED durumunda dosyadaki borç türlerinin adları. */
  readonly debtLabels: readonly string[];
}

const PRINCIPAL = 'PRINCIPAL';
/** Kanonik karşılığı asıl alacak kalemi olan borç türleri (due-to-claim-item.mapper.ts). */
const PRINCIPAL_DUE_TYPES: readonly string[] = [PRINCIPAL, 'KIRA', 'AIDAT', 'PRIM'];
const OTHER_DEBT = 'diğer alacak';
const DEBT_LABELS: Readonly<Record<string, string>> = {
  NAFAKA: 'nafaka', CEZAI_SART: 'cezai şart', CONTRACTUAL_PENALTY: 'cezai şart', TAZMINAT: 'tazminat', PENALTY: 'tazminat', CHECK_PENALTY: 'çek tazminatı',
  VEKALET_UCRETI: 'vekâlet ücreti', ATTORNEY_FEE: 'vekâlet ücreti', INTEREST: 'işlemiş faiz', PRE_INTEREST: 'işlemiş faiz', POST_INTEREST: 'işlemiş faiz',
  EXPENSE: 'masraf', HARC: 'harç', FEE: 'harç', KOMISYON: 'komisyon', YARGILAMA_GIDERI: 'yargılama gideri',
};

const isExcluded = (item: { status?: string }) => (DUE_OVERLAY_EXCLUDED_ITEM_STATUSES as readonly string[]).includes(item.status ?? '');
const cents = (amount: unknown): number => Math.round(Number(amount ?? 0) * 100);
const sumCents = (rows: ReadonlyArray<{ amount?: unknown }>): number => rows.reduce((sum, row) => sum + cents(row.amount), 0);

/**
 * Peşin harcın matrahı asıl alacak olan takip türü mü? İlamlı takipte peşin harç alınmaz (492 s. Kanun m.29). Tahliye takibi para
 * alacağı olmadan açılabilir; orada matrahın ne olacağı karara bağlı değildir, bugünkü hesap (alacak yoksa 0) aynen kalır.
 *
 * <remarks>Çağrıldığı yerler: openingPrincipalGap() (opening-expense-basis.ts), loadIncompleteSuggestion() (cost-package-basis.ts)</remarks>
 */
export function principalRequiredFor(feeCaseType: string): boolean {
  return feeCaseType !== 'ILAMLI' && feeCaseType !== 'TAHLIYE';
}

/**
 * Yüklenmiş borç satırları ve kalemlerden asıl alacağı okur. Borç satırına bağlı kalem bir kez sayılır, bağlı olmayan kalem eklenir.
 * Borç satırlarından biri kaleme bağlı değilken bağlı olmayan kalem de varsa ikisi aynı alacağı gösterebilir: tutarlar eşitse bir kez
 * sayılır, farklıysa CONFLICT döner. Dosya kartındaki özet yalnız hiç asıl alacak kaydı yokken okunur. Hesap ve yazım yapmaz.
 *
 * <remarks>Çağrıldığı yerler: readOpeningBasis() (opening-expense-basis.ts), loadCasePrincipal()</remarks>
 */
export function readCasePrincipal<D extends CaseDebtDue>(
  row: { id?: string; principalAmount?: unknown },
  allDues: readonly D[] = [],
  allItems: readonly CaseDebtItem[] = [],
): CasePrincipal<D> {
  const isPrincipalDue = (due: D) => PRINCIPAL_DUE_TYPES.includes(due.type ?? PRINCIPAL);
  const principalDues = allDues.filter(isPrincipalDue);
  // Asıl alacak dışı borç satırına bağlı asıl alacak kalemi, kendi değeriyle sayılır
  const principalDueIds = new Set(principalDues.map((due) => due.id));
  const dueIds = new Set(allDues.map((due) => due.id));
  const sourceOf = (item: CaseDebtItem) => {
    const source = dueSyncSourceDueId(item.metadata);
    return source && dueIds.has(source) ? source : null;
  };
  const boundDueIds = new Set(allItems.map(sourceOf).filter(Boolean));
  const principalItems = allItems.filter((item) => item.itemType === PRINCIPAL);
  const looseItems = principalItems.filter((item) => !principalDueIds.has(sourceOf(item) ?? '') && !isExcluded(item));

  const dues = overlayDuesWithCanonicalItems(principalDues, allItems, { caseId: row.id }).dues as D[];
  const unbound = dues.filter((due) => !boundDueIds.has(due.id));
  const records = { dues, currencies: [...dues, ...looseItems].map((record) => record.currency), debtLabels: [] };
  const sameDebtTwice = unbound.length > 0 && looseItems.length > 0;
  if (sameDebtTwice && sumCents(unbound) !== sumCents(looseItems)) return { ...records, state: 'CONFLICT', principal: 0 };
  const principal = (sumCents(dues) + (sameDebtTwice ? 0 : sumCents(looseItems))) / 100;
  if (principal > 0) return { ...records, state: 'RECORDED', principal };

  const hasPrincipalRecord = principalDues.length + principalItems.length > 0;
  const card = Number(row.principalAmount ?? 0);
  if (!hasPrincipalRecord && card > 0) return { ...records, state: 'RECORDED', principal: card };

  // İptal / feragat edilmiş asıl alacak: geriye başka borç kalsa da eksik olan asıl alacaktır
  if (principalItems.some(isExcluded)) return { ...records, state: 'EXCLUDED', principal: 0 };
  const typeOfDue = new Map(allDues.map((due) => [due.id, due.type]));
  const others = [
    ...allItems.filter((item) => item.itemType !== PRINCIPAL && !isExcluded(item) && cents(item.amount) > 0).map((item) => typeOfDue.get(sourceOf(item) ?? '') ?? item.itemType),
    ...allDues.filter((due) => !isPrincipalDue(due) && !boundDueIds.has(due.id) && cents(due.amount) > 0).map((due) => due.type ?? ''),
  ];
  if (others.length > 0) {
    return { ...records, state: 'UNDECIDED', principal: 0, debtLabels: [...new Set(others.map((type) => DEBT_LABELS[type] ?? OTHER_DEBT))] };
  }
  return { ...records, state: 'MISSING', principal: 0 };
}

/**
 * <remarks>
 * Çağrıldığı yerler:
 * - CostPackageService.computeExpenseRequest() → POST /cost-packages/compute, UYAP hazırlığı
 * - ExpenseRequestService.createFromPackage() → POST /expense-requests/from-package
 * </remarks>
 */
export async function loadCasePrincipal(client: CasePrincipalReadClient, row: CasePrincipalRow): Promise<CasePrincipal> {
  const [dues, items] = await Promise.all([
    client.due.findMany({ where: { caseId: row.id } }),
    client.claimItem.findMany({ where: { caseId: row.id, tenantId: row.tenantId }, select: CASE_DEBT_ITEM_SELECT }),
  ]);
  return readCasePrincipal(row, dues, items);
}
