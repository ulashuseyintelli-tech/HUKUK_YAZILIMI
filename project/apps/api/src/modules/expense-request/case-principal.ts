/**
 * Dosyanın kayıtlı asıl alacağı — açılış masraf seti ile masraf paketi önerisi peşin harcı AYNI kayıttan hesaplar.
 * Kayıt yoksa sonuç 0'dır; oranlı harç bu 0'la hesaplanmaz (`principalRequiredFor`), "asıl alacak eksik" denir.
 */
import type { Prisma, PrismaClient } from '@prisma/client';
import { DUE_OVERLAY_CLAIM_ITEM_SELECT, overlayDuesWithCanonicalItems, type DueOverlayRow } from '@/modules/case/due-canonical-overlay';

export type CasePrincipalReadClient = Pick<PrismaClient, 'due' | 'claimItem'>;

export interface CasePrincipalRow {
  readonly id: string;
  readonly tenantId: string;
  readonly principalAmount?: Prisma.Decimal | number | null;
}

/**
 * Peşin harcın matrahı asıl alacak olan takip türü mü? İlamlı takipte peşin harç alınmaz (492 s. Kanun m.29). Tahliye takibi para
 * alacağı olmadan açılabilir; orada matrahın ne olacağı karara bağlı değildir, bugünkü hesap (alacak yoksa 0) aynen kalır.
 *
 * <remarks>Çağrıldığı yerler: ExpenseRequestService.createOpeningExpenseSet() / evaluateOpeningExpenseBasisForCase(), loadIncompleteSuggestion()</remarks>
 */
export function principalRequiredFor(feeCaseType: string): boolean {
  return feeCaseType !== 'ILAMLI' && feeCaseType !== 'TAHLIYE';
}

/**
 * Asıl alacak: anapara kalemleri (Due, onaylı kanonik değeriyle) varsa onlar, yoksa anapara alacak kalemleri, o da yoksa dosya kartı.
 * "Due varsa Due'lar" kararı ham satırlara göredir; `dues` onaylı değerler bindirilmiş görünümdür.
 *
 * <remarks>Çağrıldığı yerler: ExpenseRequestService.createOpeningExpenseSet(), loadCasePrincipal()</remarks>
 */
export async function readCasePrincipal<D extends DueOverlayRow & { amount?: unknown }>(
  client: Pick<CasePrincipalReadClient, 'claimItem'>,
  row: CasePrincipalRow,
  dues: readonly D[],
  principalItems: ReadonlyArray<{ amount?: unknown }>,
): Promise<{ principal: number; dues: D[] }> {
  const sumOf = (rows: ReadonlyArray<{ amount?: unknown }>) => rows.reduce((sum, entry) => sum + Number(entry.amount ?? 0), 0);
  if (dues.length > 0) {
    const view = overlayDuesWithCanonicalItems(
      [...dues],
      await client.claimItem.findMany({ where: { caseId: row.id, tenantId: row.tenantId }, select: DUE_OVERLAY_CLAIM_ITEM_SELECT }),
      { caseId: row.id },
    ).dues as D[];
    return { principal: sumOf(view), dues: view };
  }
  return { principal: principalItems.length > 0 ? sumOf(principalItems) : Number(row.principalAmount ?? 0), dues: [] };
}

/**
 * <remarks>
 * Çağrıldığı yerler:
 * - ExpenseRequestService.evaluateOpeningExpenseBasisForCase()
 * - packagePrincipalOf()
 * </remarks>
 */
export async function loadCasePrincipal(client: CasePrincipalReadClient, row: CasePrincipalRow): Promise<number> {
  const [dues, items] = await Promise.all([
    client.due.findMany({ where: { caseId: row.id, type: 'PRINCIPAL' } }),
    client.claimItem.findMany({ where: { caseId: row.id, tenantId: row.tenantId, itemType: 'PRINCIPAL' }, select: { amount: true } }),
  ]);
  return (await readCasePrincipal(client, row, dues, items)).principal;
}

/**
 * Paket önerisinin matrahı: istekte verilen tutar, yoksa dosya kartındaki özet, o da boşsa kayıtlı asıl alacak kalemleri.
 *
 * <remarks>Çağrıldığı yerler: CostPackageService.computeExpenseRequest(), ExpenseRequestService.createFromPackage()</remarks>
 */
export async function packagePrincipalOf(client: CasePrincipalReadClient, row: CasePrincipalRow, given?: number): Promise<number> {
  if (typeof given === 'number' && given > 0) return given;
  const card = Number(row.principalAmount ?? 0);
  return card > 0 ? card : loadCasePrincipal(client, row);
}
