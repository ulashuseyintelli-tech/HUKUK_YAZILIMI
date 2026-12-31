import type { Prisma } from '@prisma/client';
import { turkeyCalendarDate } from '../../../common/turkey-calendar';
import { LIVE_LEDGER_PAYMENT } from './accrued-interest-coverage';

/** Soru 50-A: kullanıcıya yazılan ortak cümle; tutar ve tarih taşımaz. */
export const UNLEDGERED_COLLECTION_REASON =
  'Dosyada mahsup kaydı olmayan eski tahsilat var; hesap ve borç belgeleri bu tahsilat deftere işlenene kadar durdu.';

interface CollectionLike { readonly id: string; readonly status?: unknown; readonly cancelledAt?: Date | null; readonly amount?: unknown; readonly date?: Date | string | null }
interface LedgerLike { readonly id: string; readonly entryType: string; readonly collectionId?: string | null; readonly reversesLedgerEntryId?: string | null }

/**
 * Onaylı olduğu hâlde geçerli defter ödemesi bulunmayan tahsilatlar (soru 50-A). Defter ödemesi ters kaydedilmişse yok sayılır. Sıfır tutarlı
 * kayıt borcu etkilemez. Mahsubu bekletilen tahsilat ayrı bir durumdur; çağıran onu listeye koymaz. SAF.
 *
 * <remarks>Çağrıldığı yerler: CaseBalanceService.computeCaseBalance() → hesap durur.</remarks>
 */
export function unledgeredCollectionsOf<T extends CollectionLike>(collections: readonly T[], ledger: readonly LedgerLike[], until: string): T[] {
  const reversed = new Set(ledger.filter((row) => row.entryType === 'REVERSAL').map((row) => row.reversesLedgerEntryId));
  const posted = new Set(ledger.filter((row) => row.entryType === 'PAYMENT' && !reversed.has(row.id)).map((row) => row.collectionId));
  return collections.filter((row) =>
    row.status === 'CONFIRMED' && !row.cancelledAt && Number(row.amount) !== 0 && !posted.has(row.id) &&
    !(row.date && turkeyCalendarDate(new Date(row.date)) > until));
}

/**
 * Verilen dosyalarda mahsup kaydı olmayan (bekletme kaydı da bulunmayan) onaylı tahsilat var mı? `until` verilirse o günden sonraki aranmaz.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - readFilingEngine(), readCaseDocumentAmounts() → borç belgeleri
 * - ClientStatementService.assertNoUnledgeredCollection() → ekstre üretimi ve yenileme
 * - FinancialInputAdapter.build() → risk puanı girdisi
 * - TemplateEngineService.getCaseData() → faiz istemeyen takip belgesi
 * </remarks>
 */
export async function hasUnledgeredCollection(db: Prisma.TransactionClient, scope: { tenantId: string; caseIds: readonly string[] }, until?: string): Promise<boolean> {
  if (scope.caseIds.length === 0) return false;
  const oldest = await db.collection.findFirst({
    where: {
      tenantId: scope.tenantId, caseId: { in: [...scope.caseIds] }, status: 'CONFIRMED', cancelledAt: null, amount: { not: 0 },
      NOT: { allocationHold: { is: { status: 'HELD' } } }, ledgerEntries: { none: LIVE_LEDGER_PAYMENT },
    },
    orderBy: { date: 'asc' },
    select: { date: true },
  });
  return !!oldest && (!until || turkeyCalendarDate(oldest.date) <= until);
}
