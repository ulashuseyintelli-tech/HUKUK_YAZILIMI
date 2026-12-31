import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { ADVANCE_SURPLUS_NEXT_STEP } from '../case-balance/advance-sufficiency';
import { toCents } from '../interest-engine/allocation/minor-unit';
import { LIVE_LEDGER_PAYMENT, type CaseBalanceReader } from '../interest-engine/orchestration/accrued-interest-coverage';
import { caseAllocationVerified } from '../interest-engine/orchestration/collection-split-check';
import { hasUnledgeredCollection, UNLEDGERED_COLLECTION_REASON } from '../interest-engine/orchestration/unledgered-collections';
import { findActiveCollectionAllocationHolds } from '../collection/collection-allocation-hold';
import { loadCaseOwnership } from '../client-statement/client-statement-case-ownership';
import { hasPendingCollectionVoid } from '../collection/collection-pending-void';
import { FINANCIAL_CASE_CLOSE_STATUSES, INTEREST_GATED_CLOSE_STATUSES } from './financial-case-close.constants';

/**
 * Owner kararı 31.12.2026, soru 49-A: bekleyen ödeme iptali, mahsup ya da açıklanamayan bakiye varken dosya kapatılmaz. Onay bu engeli
 * kaldırmaz; önce neden giderilir. Kod tektir, nedeni ileti söyler; ikisi de yalnız dosyanın mali bilgisini görebilen kişiye yazılır.
 */
export const CASE_CLOSE_FINANCE_BLOCKED = 'CASE_CLOSE_FINANCE_BLOCKED';
const REFUSED = 'Dosya kapatılamaz: ';
const UNREADABLE_ADVANCE = 'avans hesabının bakiyesi hareketleriyle karşılaştırılamadı (para birimi farklı ya da okunamayan hareket var). Avans hareketlerini büronun mali yetkilisiyle inceleyin.';

/** Dosyayı kapatan bütün statüler. */
export const isCaseCloseStatus = (status: unknown): boolean => FINANCIAL_CASE_CLOSE_STATUSES.has(String(status)) || INTEREST_GATED_CLOSE_STATUSES.has(String(status));

/** Kalemde yazılı tahsil edilen tutar, geçerli defter kayıtlarının o kaleme dağıttığı toplamla aynı mı? */
async function collectedAmountsExplained(db: Prisma.TransactionClient, tenantId: string, caseId: string): Promise<boolean> {
  const items = await db.claimItem.findMany({ where: { tenantId, caseId }, select: { id: true, collectedAmount: true } });
  if (items.length === 0) return true;
  const posted = await db.ledgerAllocation.groupBy({
    by: ['claimItemId'], where: { claimItemId: { in: items.map(({ id }) => id) }, ledgerEntry: { tenantId, caseId, ...LIVE_LEDGER_PAYMENT } }, _sum: { amount: true },
  });
  const byItem = new Map(posted.map((row) => [row.claimItemId, Number(row._sum.amount ?? 0)]));
  return items.every((item) => toCents(Number(item.collectedAmount ?? 0)) === toCents(byItem.get(item.id) ?? 0));
}

/**
 * Dosyanın avans bakiyesi kendi hareketleriyle açıklanmıyorsa nedeni ve gerçekten açık olan yolu söyler; açıklanıyorsa null. Yalnız eksik fark
 * belgeyle kaydedilebilir. Para birimi tutarsız ya da okunamayan hesap açıklanmamış sayılır.
 */
async function advanceProblem(db: Prisma.TransactionClient, tenantId: string, caseId: string): Promise<string | null> {
  const accounts = await db.caseBalance.findMany({ where: { tenantId, caseId }, select: { id: true, balance: true, currency: true } });
  for (const account of accounts) {
    try {
      const ownership = await loadCaseOwnership(db, { tenantId, caseId, caseBalanceId: account.id });
      const difference = ownership?.balanceDifference(account);
      if (!difference) return UNREADABLE_ADVANCE;
      if (difference.gt(0)) return `avans hesabının bakiyesi kayıtlı avans hareketlerinin toplamından yüksek. ${ADVANCE_SURPLUS_NEXT_STEP}`;
      if (!difference.isZero()) return 'avans hesabının bakiyesi kayıtlı avans hareketleriyle uyuşmuyor. Önce Masraf Avansı Hareketleri bölümünde farkın nedenini kaydedin.';
    } catch {
      return UNREADABLE_ADVANCE;
    }
  }
  return null;
}

/**
 * Kapatmayı engelleyen mali neden; yoksa null. Yalnız okur. Hesap hata verirse bakiye açıklanamamış sayılır. Tahsilatı olmayan dosyada
 * yazılmamış faiz engel değildir: o dosya soru 19-A gereği avukat onayına gider.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - assertCloseFinanceClear() → POST /case-status/:caseId/change (talep açılırken ve dosya kilidi altında), kapanış onayının uygulanması
 * - CollectionService.checkCaseCompletion() → GET /collections/check-completion/:caseId
 * - assertLegacyCloseAllowed() → PUT / PATCH /cases/:id (eski durum alanı ve arşiv)
 * </remarks>
 */
export async function closeFinanceBlock(db: Prisma.TransactionClient, balances: CaseBalanceReader | undefined, { tenantId, caseId }: { tenantId: string; caseId: string }): Promise<string | null> {
  if (await hasPendingCollectionVoid(db, tenantId, caseId)) return `${REFUSED}bir tahsilatın iptali onay bekliyor; iptal kesinleşirse borç yeniden doğar. Önce iptal talebini sonuçlandırın.`;
  if ((await findActiveCollectionAllocationHolds(db, tenantId, caseId)).length > 0) return `${REFUSED}mahsubu bekleyen tahsilat var. Önce tahsilatın mahsubunu tamamlayın ya da tahsilatı iptal edin.`;
  if (await hasUnledgeredCollection(db, { tenantId, caseIds: [caseId] })) return `${REFUSED}bakiye açıklanamıyor. ${UNLEDGERED_COLLECTION_REASON}`;
  const advance = await advanceProblem(db, tenantId, caseId);
  if (advance) return `${REFUSED}${advance}`;
  let explained = false;
  try {
    explained = (await collectedAmountsExplained(db, tenantId, caseId)) && (await caseAllocationVerified(db, balances, { tenantId, caseId }));
  } catch {
    explained = false;
  }
  return explained ? null : `${REFUSED}bakiye açıklanamıyor; tahsilatların mahsubu alacak kalemleriyle ya da faiz hesabıyla uyuşmuyor. Önce Hesap Özeti ve Ödemeler bölümünden kayıtları düzeltin.`;
}

export async function assertCloseFinanceClear(db: Prisma.TransactionClient, balances: CaseBalanceReader | undefined, scope: { tenantId: string; caseId: string }): Promise<void> {
  const message = await closeFinanceBlock(db, balances, scope);
  if (message) throw new ConflictException({ code: CASE_CLOSE_FINANCE_BLOCKED, message });
}
