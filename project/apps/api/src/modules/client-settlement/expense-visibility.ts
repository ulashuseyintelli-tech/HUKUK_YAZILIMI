import { ForbiddenException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { limited } from '../../common/f03-boundary';
import type { PrismaService } from '../../prisma/prisma.service';
import { embeddedExpenseScope, type CaseViewScopeService } from '../case/case-view-scope.service';
import { EXPENSE_VIEW_ALL_KEY, expenseCaseLinkWhere, expenseViewWhereFor, isExpenseViewScopeEnabled } from '../expense-request/expense-view-scope';
import { ELIGIBLE_ROLES } from './client-settlement-read.service';
import type { WorkScopePermissionService } from '../work-scope-permission/work-scope-permission.service';

/**
 * Masrafa yazan mahsup ve iade önerisinde aktörün masraf görünüm kapsamı; ödeme ve iptal ile AYNI kural
 * (ExpenseRequestService.viewScopeWhere). null = süzme yok: bayrak kapalı (ek sorgu yok) ya da büro geneli
 * `office.expenses.view_all`. Bayrak açık + aktör / çözücü yok → 403.
 * Callers: ClientOffsetService, DispositionPostingService.{recommend,post}.
 */
export async function actorExpenseScopeWhere(
  prisma: PrismaService,
  workScope: WorkScopePermissionService | undefined,
  tenantId: string,
  actorUserId?: string,
): Promise<Prisma.ExpenseRequestWhereInput | null> {
  if (!isExpenseViewScopeEnabled()) return null;
  if (!actorUserId || !workScope) {
    throw new ForbiddenException({ code: 'EXPENSE_VIEW_SCOPE_UNRESOLVED', message: 'Masraf görünüm kapsamı çözümlenemedi' });
  }
  return expenseViewWhereFor(await workScope.resolve(prisma, tenantId, actorUserId, EXPENSE_VIEW_ALL_KEY), tenantId, actorUserId);
}

/** Y-40: tek gövde (hangi masrafın gizli olduğu, sayısı ve tutarı verilmez); dosya kapsamındaki reddin masraf karşılığı. */
export const CLIENT_EXPENSE_TOTAL_SCOPE_DENIED = {
  code: 'EXPENSE_VIEW_SCOPE_CLIENT_TOTAL',
  message: 'Bu müvekkilin ve dosyalarının tüm masraflarını görme yetkiniz olmadığı için müvekkil carisi gösterilemiyor',
} as const;

/**
 * Y-40 — müvekkil carisi (toplam ve hareket) masraf tutarı taşır: aktör müvekkilin BÜTÜN masraf taleplerini (tek dosya istenmişse
 * o dosyadakileri) göremiyorsa 403; eksik toplam üretilmez. İptal edilmiş talep de sayılır (ödemesi hareketlerde görünür).
 * Cari, müvekkilin alacaklı olduğu dosyaların DOSYA GENELİ avans bakiyesini ve hareketlerini de taşır; bunlara öteki alacaklıların masraf
 * ödemeleri de yazılır. Bu yüzden o dosyaların bütün talepleri sayılır. `clientOnly`: yanıt dosya geneli satır taşımıyorsa
 * (movements?group=CLIENT_SPECIFIC) yalnız müvekkilin kendi talepleri.
 * Bayrak kapalı → sorgu yok. "Gizli var mı" sorusu iki sayımın farkıdır: `NOT` süzgeci onaylayanı boş satırı düşürürdü.
 * Callers: ClientAccountingController.{movements,summary,summaryByCurrency}.
 */
export async function assertClientExpensesVisible(
  prisma: PrismaService | undefined,
  viewScope: CaseViewScopeService | undefined,
  tenantId: string,
  actorUserId: string | undefined,
  clientId: string,
  caseId?: string,
  clientOnly = false,
): Promise<void> {
  await assertExpensesVisible(prisma, viewScope, tenantId, actorUserId, CLIENT_EXPENSE_TOTAL_SCOPE_DENIED, {
    tenantId,
    ...(caseId ? { caseId } : {}),
    ...(clientOnly
      ? { clientId }
      : { OR: [{ clientId }, { case: { caseClients: { some: { clientId, role: { in: ELIGIBLE_ROLES } } } } }] }),
  }, clientOnly ? undefined : { ...(caseId ? { id: caseId } : {}), caseClients: { some: { clientId, role: { in: ELIGIBLE_ROLES } } } });
}

/** Y-73: ekstre metni; kod cari kapısıyla aynıdır. */
export const CLIENT_STATEMENT_EXPENSE_SCOPE_DENIED = {
  code: CLIENT_EXPENSE_TOTAL_SCOPE_DENIED.code,
  message: 'Bu ekstredeki tüm masrafları görme yetkiniz olmadığı için ekstre gösterilemiyor ve değiştirilemiyor',
} as const;

/**
 * Y-73 — ekstre satırları ve bakiyesi masraf tutarı taşır. Süzgeç ekstrenin KENDİ kaynağıdır (`ClientStatementService`): dosya ekstresi
 * dosyanın bütün taleplerini, müvekkil düzeyi (ve para birimi başına) ekstre yalnız müvekkilin taleplerini okur.
 * Callers: ClientStatementController, ClientStatementNativeController.
 */
export async function assertStatementExpensesVisible(
  prisma: PrismaService | undefined,
  viewScope: CaseViewScopeService | undefined,
  tenantId: string,
  actorUserId: string | undefined,
  source: { clientId: string } | { caseId: string },
): Promise<void> {
  await assertExpensesVisible(prisma, viewScope, tenantId, actorUserId, CLIENT_STATEMENT_EXPENSE_SCOPE_DENIED, { tenantId, ...source },
    'caseId' in source ? { id: source.caseId } : undefined); // müvekkil düzeyi ekstre avans defterini okumaz
}

/** Y-76: dosyanın avans bakiyesi ve hareketleri. */
export const CASE_BALANCE_EXPENSE_SCOPE_DENIED = {
  code: 'EXPENSE_VIEW_SCOPE_CASE_BALANCE',
  message:
    'Bu dosyadaki tüm masrafları görme yetkiniz olmadığı için masraf avansı bakiyesi ve hareketleri gösterilemiyor. Gerekiyorsa büro yöneticinizden masraf görüntüleme izni isteyin.',
} as const;

/**
 * Y-76 — dosyanın avans bakiyesi ve defter satırları, dosyadaki bütün müvekkillerin masraf ödemelerini taşır (cari ve ekstredeki aynı
 * satırlar): dosyanın taleplerinden biri bile gizliyse 403; satır gizlenip eksik bakiye verilmez. Var olmayan ya da başka büronun
 * dosyasında talep sayısı 0'dır → bulunamadı yanıtını servis verir.
 * R06b (talimat tercihi 26.12.2026): dosyanın gerçekleşen masrafı da sayılır ve gerçekleşen masraf özeti aynı kapıdan geçer.
 * Callers: CaseBalanceController.{getBalance,getLedger,getOwnership,assignOwner,getActualExpenseSummary}.
 */
export async function assertCaseBalanceExpensesVisible(
  prisma: Prisma.TransactionClient | undefined,
  viewScope: CaseViewScopeService | undefined,
  tenantId: string,
  actorUserId: string | undefined,
  caseId: string,
): Promise<void> {
  await assertExpensesVisible(prisma, viewScope, tenantId, actorUserId, CASE_BALANCE_EXPENSE_SCOPE_DENIED, { tenantId, caseId }, { id: caseId });
}

/** Y-78: bakiye, talep adedi ve toplamın yerine yazılan neden (tutar ve adet içermez). */
export const CASE_EXPENSE_TOTALS_HIDDEN_NOTICE =
  'Bu dosyadaki tüm masrafları görme yetkiniz olmadığı için masraf avansı bakiyesi, talep adedi ve toplamı gösterilmiyor. Gerekiyorsa büro yöneticinizden masraf görüntüleme izni isteyin.';

/**
 * Y-78 — yazım yanıtı, hazırlık kararı ve ret iletisi için `assertCaseBalanceExpensesVisible` ile AYNI kural; fırlatmaz: iş kararı ve
 * yazım değişmez, yalnız tutar gizlenir. Bayrak kapalı → false, sorgu yok. Kapsam çözülemezse true (kısıtlayıcı yön).
 * Yazım / okumadan SONRA sorulur: arada açılan gizli talebin tutarı yanıta girmez.
 * Callers: CaseBalanceController (credit, debit, expense-actual), StageTriggerService.handleUyapPrepare, CaseService.delete,
 * ledgerEffectHiddenFrom (avans düzeltmesinin onayı; karar işleminde o işlemin istemcisiyle),
 * ClientNotificationHistoryAccessService (gerçekleşen masraf bildirimi).
 */
export async function caseExpenseTotalsHidden(
  prisma: Prisma.TransactionClient | undefined,
  viewScope: CaseViewScopeService | undefined,
  tenantId: string,
  actorUserId: string | undefined,
  caseId: string,
): Promise<boolean> {
  try {
    await assertCaseBalanceExpensesVisible(prisma, viewScope, tenantId, actorUserId, caseId);
    return false;
  } catch {
    return true;
  }
}

/** Y-82, Y-84: süzgeçle daraltılmış yevmiye raporu. */
export const JOURNAL_REPORT_EXPENSE_SCOPE_DENIED = {
  code: 'EXPENSE_VIEW_SCOPE_JOURNAL_REPORT',
  message:
    'Bu daraltılmış muhasebe raporunun kapsadığı tüm masrafları görme yetkiniz olmadığı için rapor gösterilemiyor. Gerekiyorsa büro yöneticinizden masraf görüntüleme izni isteyin.',
} as const;

/**
 * Y-82 — mizan ve geçiş hazırlığı masraf hesaplarının tutarını taşır. Büro düzeyi TOPLAM (S1, 09.11.2026) yöneticiye açık kalır; tek
 * dosyaya, dosya tarafına ya da müvekkile daraltan süzgeçte o kümenin taleplerinden biri bile gizliyse 403, eksik toplam üretilmez.
 * Sayılan küme: süzgecin kendi talepleri (dosya tarafında yalnız o tarafın müvekkilinin o dosyadaki talepleri) ve o dosyanın / tarafın
 * alacağından BAŞKA dosyanın masrafına yapılan mahsuplar (yevmiyenin CLIENT_PAYABLE satırı ödenecek dosyaya masrafın tutarıyla yazılır).
 * Y-84 (owner kararı 19-A) — dosya / müvekkil taşımayan HER süzgeç de (kaynak, hesap, işlem, para birimi, tarih) tek masrafın tutarına
 * inebilir: o zaman küme büronun bütün talepleridir. Süzgeçsiz istek yalnız parametresiz istektir; sunucu varsayılan tarih aralığı
 * uygulamaz, bu yüzden açıkça verilen her tarih sınırı daraltma sayılır. Yeni eklenen süzgeç kendiliğinden bu kurala girer.
 * Süzgeç yoksa ya da bayrak kapalıysa sorgu yok. Dosya kapsamı (`assertJournalReportFilterScope`) ÖNCE aranır.
 * Callers: AccountingJournalTrialBalanceController, AccountingJournalCutoverReadinessController.
 */
export async function assertJournalReportExpensesVisible(
  prisma: PrismaService | undefined,
  viewScope: CaseViewScopeService | undefined,
  actorUserId: string | undefined,
  filters: { tenantId: string; caseId?: string; clientId?: string; caseClientId?: string },
): Promise<void> {
  const { tenantId, caseId, clientId, caseClientId, ...rest } = filters;
  const bySubject = !!(caseId || clientId || caseClientId);
  if (!bySubject && Object.values(rest).every((value) => value === undefined)) return;
  await assertExpensesVisible(prisma, viewScope, tenantId, actorUserId, JOURNAL_REPORT_EXPENSE_SCOPE_DENIED, async (db) => {
    if (!bySubject) return { tenantId };
    const party = caseClientId
      ? await db.caseClient.findFirst({ where: { id: caseClientId, case: { tenantId } }, select: { caseId: true, clientId: true } })
      : null;
    const own: Prisma.ExpenseRequestWhereInput[] = [
      { ...(caseId ? { caseId } : {}), ...(clientId ? { clientId } : {}) },
      ...(caseClientId ? [party ? { caseId: party.caseId, clientId: party.clientId } : { id: { in: [] } }] : []),
    ];
    const offsets = caseId || caseClientId
      ? await db.clientOffset.findMany({
          where: {
            tenantId,
            ...(caseId ? { payableCaseId: caseId } : {}),
            ...(caseClientId ? { payableCaseClientId: caseClientId } : {}),
            ...(clientId ? { clientId } : {}),
          },
          select: { expenseRequestId: true },
          distinct: ['expenseRequestId'],
        })
      : [];
    return { tenantId, OR: [{ AND: own }, { id: { in: offsets.map((offset) => offset.expenseRequestId) } }] };
    // Gerçekleşen masrafın yevmiye satırı dosya taşır, müvekkil taşımaz: müvekkile / tarafa daraltan rapora girmez.
  }, !bySubject ? {} : caseId && !clientId && !caseClientId ? { id: caseId } : undefined);
}

/**
 * Y-84 — dosya ekranındaki müvekkil ekstresi (yalnız müvekkil borcu hesabı) masraf tutarını ancak mahsup satırıyla taşır. Sayılan küme
 * ekstreye GERÇEKTEN giren masraflardır: mahsup edilmemiş gizli talep ekstreyi kapatmaz; giren biri gizliyse 403, satır düşürülüp yanlış
 * bakiye verilmez. `null` (masrafı bulunamayan mahsup) kısıtlayıcı yönde sayılır. Bayrak kapalı ya da büro geneli izin → sorgu yok.
 * Callers: AccountingJournalFinancialStatementController.
 */
export async function assertStatementOffsetExpensesVisible(
  prisma: PrismaService | undefined,
  viewScope: CaseViewScopeService | undefined,
  tenantId: string,
  actorUserId: string | undefined,
  expenseRequestIds: () => Promise<string[] | null>,
): Promise<void> {
  await assertExpensesVisible(prisma, viewScope, tenantId, actorUserId, JOURNAL_REPORT_EXPENSE_SCOPE_DENIED, async () => {
    const ids = await expenseRequestIds();
    if (!ids) throw new ForbiddenException(JOURNAL_REPORT_EXPENSE_SCOPE_DENIED);
    return { tenantId, id: { in: ids } };
  });
}

/**
 * Ortak gövde: bayrak kapalı → sorgu yok; `where` içindeki taleplerden biri bile gizliyse 403. `cases` verilmişse yanıt o dosyaların
 * avans hareketlerini de taşır: gerçekleşen masraf satırı taleple aynı ölçüyle (dosya bağı ya da kaydı kendisi yazmış) sayılır.
 */
async function assertExpensesVisible(
  prisma: Prisma.TransactionClient | undefined,
  viewScope: CaseViewScopeService | undefined,
  tenantId: string,
  actorUserId: string | undefined,
  denied: { code: string; message: string },
  filter: Prisma.ExpenseRequestWhereInput | ((db: Prisma.TransactionClient) => Promise<Prisma.ExpenseRequestWhereInput>),
  cases?: Prisma.CaseWhereInput,
): Promise<void> {
  const scope = await embeddedExpenseScope(viewScope, tenantId, actorUserId, prisma);
  if (!scope) return;
  if (!prisma) throw new ForbiddenException(denied);
  const where = typeof filter === 'function' ? await filter(prisma) : filter;
  const total = await prisma.expenseRequest.count({ where });
  if (total && (await prisma.expenseRequest.count({ where: { AND: [where, scope] } })) !== total) {
    throw new ForbiddenException(denied);
  }
  if (!cases || !actorUserId) return; // aktör yoksa kapsam yukarıda zaten 403 verdi
  // Kısıtlı profil satırın türünü ve yazanını okuyamaz: orada her borç satırı masraf sayılır (kısıtlayıcı yön).
  const actual: Prisma.BalanceLedgerWhereInput = {
    tenantId, caseBalance: { case: { AND: [{ tenantId }, cases] } }, ...(limited ? { type: 'DEBIT' as const } : { entryKind: 'EXPENSE_ACTUAL' as const }),
  };
  const posted = await prisma.balanceLedger.count({ where: actual });
  if (!posted) return;
  const seen: Prisma.BalanceLedgerWhereInput[] = [
    { caseBalance: { case: expenseCaseLinkWhere(tenantId, actorUserId) } },
    ...(limited ? [] : [{ createdById: actorUserId }]),
  ];
  if ((await prisma.balanceLedger.count({ where: { AND: [actual, { OR: seen }] } })) !== posted) throw new ForbiddenException(denied);
}
