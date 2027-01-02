import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { roleRefusal } from '../../common/f03-role-refusal';
import { ADVANCE_SURPLUS_NEXT_STEP } from '../case-balance/advance-sufficiency';
import { toCents } from '../interest-engine/allocation/minor-unit';
import { LIVE_LEDGER_PAYMENT, type CaseBalanceReader } from '../interest-engine/orchestration/accrued-interest-coverage';
import { debtShareOf } from '../interest-engine/orchestration/converted-debt';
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
const CLOSE_CHECK_INCOMPLETE = `${REFUSED}bakiye denetimi zamanında tamamlanamadı. Bu ileti kayıtlarda hata bulunduğu anlamına gelmez; biraz sonra yeniden deneyin, sürerse sistem yöneticinize başvurun.`;
const UNREADABLE_ADVANCE = 'avans hesabının bakiyesi hareketleriyle karşılaştırılamadı (para birimi farklı ya da okunamayan hareket var). Avans hareketlerini büronun mali yetkilisiyle inceleyin.';
/** Kısıtlı kurulumda veritabanı rolü avans kayıtlarını okuyamaz: veri sorunu değil yetki sınırıdır; avansın durumu hiç söylenmez. */
const ADVANCE_NOT_PERMITTED = 'sınırlı kurulumun veritabanı yetkisi avans hareketlerini denetlemeye yetmiyor. Bu ileti avans kayıtlarında sorun bulunduğu anlamına gelmez; gerekiyorsa sistem yöneticinize başvurun.';

const HELD_SURPLUS = 'borçtan fazla tahsil edilmiş ve ne olacağı sonuçlanmamış tutar var. Tutar yanlış girildiyse ya da dosyada eksik alacak kalemi varsa tahsilatı iptal edip doğru kayıtlarla yeniden girin. ' +
  'Para gerçekten fazla ödendiyse iadesi ya da başka borca sayılması bu sürümde ekrandan kaydedilemiyor; büronun mali yetkilisine başvurun.';
const UNPLACED_SURPLUS = 'bakiye açıklanamıyor; tahsilatın bir bölümü hiçbir alacak kalemine ya da fazla ödeme kaydına yazılmamış. Mahsup dışında kalan alacak kalemini düzeltin, sonra tahsilatı iptal edip yeniden girin.';
const CANCELLED_ITEM_PAID = 'bir tahsilatın sayıldığı alacak kalemi sonradan iptal edilmiş; para istenen bir alacağa karşılık gelmiyor. Tahsilatı iptal edip yeniden girin; tutar kalan alacaklara sayılır. ' +
  'Dosyada başka alacak kalmadıysa büronun mali yetkilisine başvurun.';
/** Feragat ödenmemiş kalandan da olabilir: gerçek ödemeyi iptal ettirmek onu fazla ödemeye ya da bekleyen tahsilata çevirir. Ödemenin sayılıp sayılmayacağı owner kararıdır. */
const WAIVED_ITEM_PAID = 'bir tahsilatın sayıldığı alacak kaleminden sonradan feragat edilmiş. Tahsilatı iptal edip yeniden girmek, gerçekten alınmış ödemeyi fazla ödemeye ya da mahsubu bekleyen tahsilata çevirebilir; ' +
  'bunu yapmadan önce büronun mali yetkilisine başvurun.';
const UNLINKED_SURPLUS = 'bakiye açıklanamıyor; tahsilat kaydına bağlı olmayan eski bir defter ödemesinin bir bölümü hiçbir alacak kalemine yazılmamış. Bu kaydı düzelten bir ekran yok; defter kaydını büronun mali yetkilisiyle inceleyin.';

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
 * Geçerli tahsilatın borca sayılmayan artanı: sonucu belli olmayan fazla ödeme ya da hiç kaydı bulunmayan artık (mahsup dışı kalan kalem
 * varken yalnız tanı olayı yazılır). Kurla sayılan ödemede artan, yuvarlama farkını ayıran kur kaydından okunur. Artan yoksa null.
 * İptal ya da feragat edilen kalem borç hesabına girmez; ona sayılmış para da karşılıksız kalır.
 */
async function collectionSurplusProblem(db: Prisma.TransactionClient, tenantId: string, caseId: string): Promise<string | null> {
  if (await db.collectionOverpayment.findFirst({ where: { tenantId, caseId, status: 'HELD', remainingAmount: { gt: 0 } }, select: { id: true } })) return HELD_SURPLUS;
  const paidTo = (status: 'WAIVED' | 'CANCELLED') =>
    db.ledgerAllocation.findFirst({ where: { amount: { gt: 0 }, claimItem: { status }, ledgerEntry: { tenantId, caseId, ...LIVE_LEDGER_PAYMENT } }, select: { id: true } });
  if (await paidTo('WAIVED')) return WAIVED_ITEM_PAID; // önce feragat: iki neden birlikteyse de tahsilat iptal ettirilmez
  if (await paidTo('CANCELLED')) return CANCELLED_ITEM_PAID;
  const entries = await db.ledgerEntry.findMany({
    where: {
      tenantId, caseId, ...LIVE_LEDGER_PAYMENT,
      OR: [{ collection: { is: { status: 'CONFIRMED', overpayment: { is: null } } } }, { collectionId: null }], // ikincisi: tahsilat kaydı olmayan eski ödeme
    },
    select: { collectionId: true, amount: true, allocations: { select: { amount: true, debtAmount: true } }, fxConversion: { select: { remainderAmount: true } } },
  });
  const unplaced = entries.filter((entry) => entry.fxConversion
    ? toCents(Number(entry.fxConversion.remainderAmount)) > 0n
    : toCents(Number(entry.amount)) > entry.allocations.reduce((sum, row) => sum + toCents(debtShareOf(row)), 0n));
  if (unplaced.length === 0) return null;
  return unplaced.some((entry) => entry.collectionId) ? UNPLACED_SURPLUS : UNLINKED_SURPLUS;
}

/**
 * Dosyanın avans bakiyesi kendi hareketleriyle açıklanmıyorsa nedeni ve gerçekten açık olan yolu söyler; açıklanıyorsa null. Yalnız eksik fark
 * belgeyle kaydedilebilir. Para birimi tutarsız ya da okunamayan hesap açıklanmamış sayılır.
 * Veritabanı rolü okumayı reddettiyse neden yetkidir (`ADVANCE_NOT_PERMITTED`).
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
    } catch (error) {
      return roleRefusal(error) === null ? UNREADABLE_ADVANCE : ADVANCE_NOT_PERMITTED;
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
  // Yetki eksiği de kapanışı durdurur ama en son söylenir: okunabilen gerçek bir engel varsa önce o yazılır
  if (advance && advance !== ADVANCE_NOT_PERMITTED) return `${REFUSED}${advance}`;
  const surplus = await collectionSurplusProblem(db, tenantId, caseId);
  if (surplus) return `${REFUSED}${surplus}`;
  let explained = false;
  try {
    explained = (await collectedAmountsExplained(db, tenantId, caseId)) && (await caseAllocationVerified(db, balances, { tenantId, caseId }));
  } catch (error) {
    // İşlem süresi ya da bağlantı havuzu: denetim bitmedi, kayıtlarda hata bulunmuş değildir
    if (['P2028', 'P2024'].includes(String((error as { code?: unknown } | null)?.code))) return CLOSE_CHECK_INCOMPLETE;
    explained = false;
  }
  if (!explained) return `${REFUSED}bakiye açıklanamıyor; tahsilatların mahsubu alacak kalemleriyle ya da faiz hesabıyla uyuşmuyor. Önce Hesap Özeti ve Ödemeler bölümünden kayıtları düzeltin.`;
  return advance ? `${REFUSED}${advance}` : null;
}

export async function assertCloseFinanceClear(db: Prisma.TransactionClient, balances: CaseBalanceReader | undefined, scope: { tenantId: string; caseId: string }): Promise<void> {
  const message = await closeFinanceBlock(db, balances, scope);
  if (message) throw new ConflictException({ code: CASE_CLOSE_FINANCE_BLOCKED, message });
}
