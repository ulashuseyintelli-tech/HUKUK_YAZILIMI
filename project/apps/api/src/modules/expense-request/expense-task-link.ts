import { ConflictException } from '@nestjs/common';
import {
  diffTaskHistory, newTaskHistoryCorrelationId, systemCompletion, systemTaskHistoryRow, TASK_HISTORY_ACTOR, TASK_HISTORY_EVENT,
} from '../task/task-history';
import type { Prisma } from '@prisma/client';
import { limitationWarningIdOf } from '../task/limitation-task-key';
import { TASK_REVIEW_STATUS } from '../task/task-review';
import { lockExpenseRequest } from './expense-request-lock';
import { EXPENSE_PAST_DUE_MARK_STATUSES } from './expense-status-view';

/**
 * F07 R03 PR-2 (§3.5) — masraf talebi ↔ görev bağı: üretici anahtarı (`Task.dedupeKey`).
 *
 * Gecikme görevi anahtarı `EXPENSE_OVERDUE:<talep>:<sıra>` biçimindedir. `Task.dedupeKey` bütün görevlerde tekildir
 * (yalnız açık görevlerde değil); sıra numarası, görevi kullanıcının kapattığı talebe yeniden uygun hale geldiğinde YENİ görev
 * açılabilmesini sağlar. Aynı talep için en fazla bir AÇIK gecikme görevi bulunur; bunu çağıran, talep satırı kilidi altında
 * `openExpenseOverdueTaskWhere` ile denetler.
 *
 * F07 R03 PR-4 (§3.8) — ilk gerçek gönderimde açılan "Masraf Takibi" görevi `EXPENSE_SENT_FOLLOWUP:<talep>` anahtarıyla
 * talebe bağlanır (talep başına tek görev). Tam ödeme ve iptal YALNIZ bu talebe bağlı, otomatik kapanabilir görevleri
 * kapatır (bkz. `closableExpenseFollowupTasksWhere`); gönderim hatası görevi (`EXPENSE_EMAIL_NOT_SENT:<talep>`) yalnız
 * gerçek gönderim kanıtıyla kapanır. Kapanış sorguları sıfır satır etkileyebilir; bu hata değildir.
 *
 * FINAL R03 K-EK-05 — görevler talebin ORTAK kalanını izler (toplam − ödenen − net mahsup − net iade): kalan hangi işlemle
 * biterse bitsin (ödeme, mahsup, masraf iadesi) görevler kapanır; ters kayıt kalanı yeniden açarsa sistemin kapattığı görevler
 * yeniden açılır (`syncExpenseTasksWithRemaining`). Kayıtlı talep durumu bu adımda değişmez.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ExpenseNotificationService.createOverdueTask() → POST /expense-requests/:id/create-overdue-task
 * - ExpenseNotificationService.sendExpenseRequest() → POST /expense-requests/:id/send-email ve dosya açılış gönderimi
 * - ExpenseRequestService.recordPayment() → POST /expense-requests/:id/payment ve /:id/receive
 * - ExpenseRequestService.reversePaymentForActor() / reversePayment() → POST /expense-requests/:id/payments/:paymentId/reverse
 * - ExpenseRequestService.cancel() → POST /expense-requests/:id/cancel
 * </remarks>
 */
const EXPENSE_OVERDUE_TASK_KEY = 'EXPENSE_OVERDUE';
const EXPENSE_SENT_FOLLOWUP_TASK_KEY = 'EXPENSE_SENT_FOLLOWUP';
const EXPENSE_EMAIL_NOT_SENT_TASK_KEY = 'EXPENSE_EMAIL_NOT_SENT';

/** Açık görev durumları. "Kontrolde" (IN_PROGRESS + reviewStatus AWAITING) görev de açıktır. */
export const EXPENSE_OVERDUE_OPEN_TASK_STATUSES = ['PENDING', 'IN_PROGRESS'] as const;

export function expenseOverdueTaskKeyPrefix(requestId: string): string {
  return `${EXPENSE_OVERDUE_TASK_KEY}:${requestId}:`;
}

export function expenseOverdueTaskKey(requestId: string, sequence: number): string {
  return `${expenseOverdueTaskKeyPrefix(requestId)}${sequence}`;
}

/** Sıradaki numara: bu talebin önekini taşıyan en büyük numara + 1. Önek dışı / bozuk anahtar sayılmaz. */
export function nextExpenseOverdueTaskSequence(requestId: string, existingKeys: ReadonlyArray<string | null | undefined>): number {
  const prefix = expenseOverdueTaskKeyPrefix(requestId);
  let highest = 0;
  for (const key of existingKeys) {
    if (typeof key !== 'string' || !key.startsWith(prefix)) continue;
    const suffix = key.slice(prefix.length);
    if (!/^[1-9]\d*$/.test(suffix)) continue;
    highest = Math.max(highest, Number(suffix));
  }
  return highest + 1;
}

/**
 * Talebin AÇIK gecikme görevi: anahtarı bu talebin önekini taşıyan görev ya da — anahtar öncesi düzenden kalan —
 * talebe `taskId` ile bağlı görev. Büro ve dosya süzgeci her zaman uygulanır; `NOT` süzgeci kullanılmaz.
 */
export function openExpenseOverdueTaskWhere(
  tenantId: string,
  request: { id: string; caseId: string; taskId?: string | null },
): Prisma.TaskWhereInput & { OR: Prisma.TaskWhereInput[] } {
  return {
    tenantId,
    caseId: request.caseId,
    status: { in: [...EXPENSE_OVERDUE_OPEN_TASK_STATUSES] },
    OR: [{ dedupeKey: { startsWith: expenseOverdueTaskKeyPrefix(request.id) } }, ...(request.taskId ? [{ id: request.taskId }] : [])],
  };
}

/** İlk gerçek gönderimde açılan "Masraf Takibi" görevinin anahtarı: talep başına tek görev. */
export function expenseSentFollowupTaskKey(requestId: string): string {
  return `${EXPENSE_SENT_FOLLOWUP_TASK_KEY}:${requestId}`;
}

/** Gönderim hatası görevinin anahtarı (üretici: `recordOpeningExpenseEmailNotSent`). */
export function expenseEmailNotSentTaskKey(requestId: string): string {
  return `${EXPENSE_EMAIL_NOT_SENT_TASK_KEY}:${requestId}`;
}

/**
 * Sistemin kendiliğinden kapatabileceği görev durumu: bekleyen ya da "Kontrolde" OLMAYAN devam eden görev.
 * Tamamlanmış, iptal edilmiş ve Kontrolde (IN_PROGRESS + reviewStatus AWAITING) görev bu süzgece girmez; kullanıcının
 * kapanış atfı ve inceleme kararı korunur. `not` süzgeci boş (NULL) satırı düşürdüğü için boş dal açıkça yazılır.
 */
export function closableExpenseTaskStateWhere(): Prisma.TaskWhereInput {
  return {
    OR: [
      { status: 'PENDING' },
      { status: 'IN_PROGRESS', OR: [{ reviewStatus: null }, { reviewStatus: { not: TASK_REVIEW_STATUS.AWAITING } }] },
    ],
  };
}

/** Aynı büro ve dosyada talebe bağlı tüm durumlar. Çağıranlar: closableExpenseFollowupTasksWhere, closeExpenseTasksInTx. */
function expenseFollowupLinks(tenantId: string, request: { id: string; caseId: string; taskId?: string | null }) {
  return {
    tenantId,
    caseId: request.caseId,
    OR: [
      { dedupeKey: expenseSentFollowupTaskKey(request.id) },
      { dedupeKey: { startsWith: expenseOverdueTaskKeyPrefix(request.id) } },
      ...(request.taskId ? [{ id: request.taskId }] : []),
    ],
  };
}

/**
 * Kalan bittiğinde ve iptalde kapatılacak görevler: aynı büro ve dosyada, YALNIZ bu talebe bağlı (gönderim takibi anahtarı,
 * gecikme anahtarı öneki ya da — anahtar öncesi düzenden kalan — `taskId` bağı) ve otomatik kapanabilir durumdaki
 * görevler. Gönderim hatası görevi burada yer almaz. Ad, tarih ya da metin benzerliğiyle eşleştirme yapılmaz.
 */
export function closableExpenseFollowupTasksWhere(
  tenantId: string,
  request: { id: string; caseId: string; taskId?: string | null },
): Prisma.TaskWhereInput {
  const { caseId, OR } = expenseFollowupLinks(tenantId, request);
  return { tenantId, caseId, AND: [closableExpenseTaskStateWhere(), { OR }] };
}

/** Gerçek gönderim kanıtıyla kapatılacak gönderim hatası görevi (aynı büro ve dosya, otomatik kapanabilir durum). */
export function closableExpenseEmailNotSentTaskWhere(tenantId: string, request: { id: string; caseId: string }): Prisma.TaskWhereInput {
  return { tenantId, caseId: request.caseId, dedupeKey: expenseEmailNotSentTaskKey(request.id), AND: [closableExpenseTaskStateWhere()] };
}

/** Sistem kapanışının yazdığı alanlar (mevcut ödeme kapanışıyla aynı). `Task.reviewStatus` alanlarına yazılmaz. */
export function expenseTaskAutoCloseData(now: Date) {
  return { status: 'COMPLETED' as const, completedAt: now, resolutionType: 'AUTO_SYSTEM' as const, completedByUserId: null };
}

/** Kalanı azaltan ve artıran işlemler; ad, görev geçmişine üretici olarak yazılır. */
type ExpenseRemainingChange = 'EXPENSE_OFFSET' | 'EXPENSE_REIMBURSEMENT'
  | 'EXPENSE_PAYMENT_REVERSAL' | 'EXPENSE_OFFSET_REVERSAL' | 'EXPENSE_REIMBURSEMENT_REVERSAL';

type ExpenseClosure = 'EXPENSE_PAYMENT' | 'EXPENSE_CANCEL' | 'EXPENSE_EMAIL_SENT' | ExpenseRemainingChange;

/** Görev yanıtında kapanış nedeni olarak tanınan üreticiler (FINAL R03 F07 EK-10). Kayıt tipi yeni üreticiyi derlemede zorunlu kılar. */
const EXPENSE_CLOSURES: Record<ExpenseClosure, true> = {
  EXPENSE_PAYMENT: true, EXPENSE_CANCEL: true, EXPENSE_EMAIL_SENT: true, EXPENSE_OFFSET: true, EXPENSE_REIMBURSEMENT: true,
  EXPENSE_PAYMENT_REVERSAL: true, EXPENSE_OFFSET_REVERSAL: true, EXPENSE_REIMBURSEMENT_REVERSAL: true,
};

const EXPENSE_TASK_KEY = new RegExp(`^(?:${EXPENSE_EMAIL_NOT_SENT_TASK_KEY}|${EXPENSE_OVERDUE_TASK_KEY}|${EXPENSE_SENT_FOLLOWUP_TASK_KEY}):([^:]+)`);

/**
 * FINAL R03 F07 EK-10 — sistemin kapattığı masraf görevlerinin kapanış nedeni: görev geçmişindeki SON sistem kapanışının
 * üreticisi. Kullanıcının kapattığı / iptal ettiği, açık, masraf dışı ya da geçmişi yazılmamış eski görev sonuçta yer almaz.
 * Neden talebin sonucunu (ödendi, iptal edildi) açıklar: yalnız masraf talebini görebilen aktöre döner; `requestScope` masraf
 * listesinin süzgecidir (null → büro geneli). Satır başına sorgu yapılmaz; kapanmış sistem görevi yoksa hiç sorgu yapılmaz.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - task-card projectTaskCards() → GET /tasks, GET /tasks/:id ve görev yazım yanıtları
 * </remarks>
 */
export async function expenseTaskClosureReasons(
  db: Prisma.TransactionClient, tenantId: string,
  rows: { id: string; dedupeKey: string | null; status: string; resolutionType: string | null }[],
  requestScope: () => Promise<Prisma.ExpenseRequestWhereInput | null>,
): Promise<Map<string, ExpenseClosure>> {
  const reasons = new Map<string, ExpenseClosure>();
  const closed = rows.filter(row => row.status === 'COMPLETED' && row.resolutionType === 'AUTO_SYSTEM');
  if (!closed.length) return reasons;
  const events = await db.taskHistoryEvent.findMany({
    where: { tenantId, taskId: { in: closed.map(row => row.id) }, eventType: TASK_HISTORY_EVENT.STATUS_CHANGED, toValue: 'COMPLETED' },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], distinct: ['taskId'], select: { taskId: true, actorType: true, details: true },
  });
  for (const event of events) {
    const producer = (event.details as { producer?: unknown } | null)?.producer;
    if (event.actorType === TASK_HISTORY_ACTOR.SYSTEM && typeof producer === 'string' && Object.prototype.hasOwnProperty.call(EXPENSE_CLOSURES, producer)) {
      reasons.set(event.taskId, producer as ExpenseClosure);
    }
  }
  if (!reasons.size) return reasons;
  const requestIds = new Map(closed.map(row => [row.id, EXPENSE_TASK_KEY.exec(row.dedupeKey ?? '')?.[1]]));
  const scope = await requestScope();
  const visible = await db.expenseRequest.findMany({
    where: {
      tenantId, OR: [{ id: { in: [...requestIds.values()].filter((id): id is string => !!id) } }, { taskId: { in: [...reasons.keys()] } }],
      ...(scope ? { AND: [scope] } : {}),
    },
    select: { id: true, taskId: true },
  });
  const ids = new Set(visible.map(request => request.id));
  const linked = new Set(visible.map(request => request.taskId));
  for (const taskId of reasons.keys()) {
    const requestId = requestIds.get(taskId);
    if (requestId ? !ids.has(requestId) : !linked.has(taskId)) reasons.delete(taskId);
  }
  return reasons;
}

/**
 * Çağıranlar: ExpenseRequestService.recordPayment, cancel ve ExpenseNotificationService.sendExpenseRequest.
 * Talep kilidinden sonra aynı büro ve dosyadaki adayları kimlik sırasıyla kilitle.
 * Beklerken değişebilen durum ve bağı koşullu yazımda yeniden denetle.
 */
export async function closeExpenseTasksInTx(
  tx: Prisma.TransactionClient, tenantId: string, request: { id: string; caseId: string; taskId?: string | null },
  producer: ExpenseClosure, now: Date,
) {
  const where = producer === 'EXPENSE_EMAIL_SENT'
    ? closableExpenseEmailNotSentTaskWhere(tenantId, request)
    : closableExpenseFollowupTasksWhere(tenantId, request);
  // Ödeme, eski taskId bağını görev kapalı veya kontrolde olsa da doğrular.
  // Kapsam kilidini beklerken yeniden açılabilen diğer görevleri de kimlik sırasına al.
  const requiredId = producer === 'EXPENSE_PAYMENT' ? request.taskId : null;
  const candidates = await tx.task.findMany({
    where: requiredId ? expenseFollowupLinks(tenantId, request) : where, select: { id: true },
  });
  const ids = candidates.map(t => t.id);
  const verifyScope = (found: boolean) => {
    if (!found) throw new ConflictException({ code: 'EXPENSE_PAYMENT_TASK_SCOPE_MISMATCH', message: 'Ödeme görevi aynı büro ve dosyada bulunamadı' });
  };
  if (requiredId) verifyScope(ids.includes(requiredId));
  if (ids.length === 0) return;
  const locked = await tx.$queryRaw<{ id: string; status: string; dedupeKey?: string | null }[]>`
    SELECT id, status, "dedupeKey" FROM "Task"
    WHERE "tenantId" = ${tenantId} AND "caseId" = ${request.caseId} AND id = ANY(${ids}::text[])
    ORDER BY id FOR UPDATE`;
  if (requiredId) {
    verifyScope(locked.some(task => task.id === requiredId));
    // Beklerken dosyaya yeni bir açık takip görevi bağlanmış olabilir. Kimlik
    // sırasını tersine çevirerek ek kilit alma. Ödemeyi de aynı işlemde geri al.
    const added = await tx.task.findFirst({
      where: { ...where, id: { notIn: locked.map(task => task.id) } }, select: { id: true },
    });
    if (added) throw new ConflictException({
      code: 'EXPENSE_PAYMENT_TASK_SET_CHANGED', message: 'Ödeme görevleri değişti. Talebi yenileyin.',
    });
  }
  for (const task of locked) {
    if (task.status !== 'PENDING' && task.status !== 'IN_PROGRESS') continue;
    // Zamanaşımı görevi yalnız aksiyon / avukat kararı kaydıyla kapanır; masraf bağı taşısa da otomatik kapanmaz (soru 30).
    if (limitationWarningIdOf(task)) continue;
    const result = await tx.task.updateMany({
      where: { ...where, id: task.id }, data: expenseTaskAutoCloseData(now),
    });
    if (result.count) {
      await tx.taskHistoryEvent.create({ data: systemCompletion(tenantId, task.id, producer, task.status) });
    }
  }
}

/**
 * Sistemin yeniden açtığı görevin alanları. Sistemce yeniden doğan iş önceki atamayı devralmaz (`operational-task-reopen` ile
 * aynı kural): kişi o arada ayrılmış ya da kapsam dışında kalmış olabilir. İnceleme, eskalasyon, vade ve öncelik değişmez.
 */
export function expenseTaskReopenData() {
  return { status: 'PENDING' as const, assigneeId: null, completedAt: null, completedByUserId: null, resolutionType: null };
}

/**
 * Talebin SON sistem kapanışında kapanan görevlerini yeniden açar. Kullanıcının tamamladığı / iptal ettiği ve Kontrolde bekleyen
 * görev `AUTO_SYSTEM` kapanışı taşımadığı için dışarıda kalır. Tek kapanış bütün görevlere aynı `completedAt` değerini yazar;
 * daha eski kapanışlar kapalı kalır. Talebin açık gecikme görevi varsa ikinci bir gecikme görevi açılmaz.
 * Çağıran: syncExpenseTasksWithRemaining (talep satırı kilitli).
 */
async function reopenExpenseTasksInTx(
  tx: Prisma.TransactionClient, tenantId: string, request: { id: string; caseId: string; taskId: string | null }, producer: ExpenseRemainingChange,
): Promise<void> {
  const where: Prisma.TaskWhereInput = {
    ...expenseFollowupLinks(tenantId, request), status: 'COMPLETED', resolutionType: 'AUTO_SYSTEM', completedByUserId: null,
  };
  const ids = (await tx.task.findMany({ where, select: { id: true } })).map(task => task.id);
  if (ids.length === 0) return;
  await tx.$queryRaw`SELECT id FROM "Task" WHERE "tenantId" = ${tenantId} AND "caseId" = ${request.caseId} AND id = ANY(${ids}::text[])
    ORDER BY id FOR UPDATE`;
  // Kilit beklenirken kullanıcı görevi değiştirmiş olabilir: karar kilit altında yeniden okunan satırla verilir.
  const locked = await tx.task.findMany({ where: { ...where, id: { in: ids } }, orderBy: { id: 'asc' } });
  const lastClosure = Math.max(...locked.map(task => task.completedAt?.getTime() ?? 0));
  const hasOpenOverdue = await tx.task.count({ where: openExpenseOverdueTaskWhere(tenantId, request) }) > 0;
  const followupKey = expenseSentFollowupTaskKey(request.id);
  for (const task of locked) {
    if ((task.completedAt?.getTime() ?? 0) !== lastClosure || (hasOpenOverdue && task.dedupeKey !== followupKey)) continue;
    const data = expenseTaskReopenData();
    const result = await tx.task.updateMany({ where: { ...where, id: task.id }, data });
    if (!result.count) continue;
    const correlationId = newTaskHistoryCorrelationId();
    await tx.taskHistoryEvent.createMany({
      data: diffTaskHistory(task, { ...task, ...data }).map(change => systemTaskHistoryRow({ tenantId, taskId: task.id, producer, change, correlationId })),
    });
  }
}

/**
 * FINAL R03 K-EK-05 — talebin ortak kalanını değiştiren işlem, kalan bittiyse görevleri kapatır, bitmiş kalan yeniden doğduysa açar.
 *
 * Çağıran, ortak kalan kilidini (`clientOffsetLockKey`) TUTARKEN ve kendi satırlarını yazdıktan sonra çağırır; `remainingBefore` /
 * `remainingAfter` o kilit altında `computeExpenseRemaining` ile bulunan HAM değerlerdir. Bu adım talep satırını, sonra görevleri
 * kimlik sırasıyla kilitler (ödemeyle aynı sıra). Sıfır sınırı geçilmediyse sorgu yapılmaz. Talep açık durumda değilse
 * (ödendi, iptal, avukat karşıladı, eski alındı kaydı) hiçbir görev değişmez.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ExpenseRequestService.reversePaymentInTransaction() → POST /expense-requests/:id/payments/:paymentId/reverse
 * </remarks>
 */
export async function syncExpenseTasksWithRemaining(
  tx: Prisma.TransactionClient, tenantId: string,
  change: { expenseRequestId: string; remainingBefore: Prisma.Decimal; remainingAfter: Prisma.Decimal; producer: ExpenseRemainingChange },
): Promise<void> {
  const hadRemaining = change.remainingBefore.gt(0);
  const hasRemaining = change.remainingAfter.gt(0);
  if (hadRemaining === hasRemaining) return;
  await lockExpenseRequest(tx, tenantId, change.expenseRequestId);
  const request = await tx.expenseRequest.findFirst({
    where: { id: change.expenseRequestId, tenantId }, select: { id: true, caseId: true, taskId: true, status: true },
  });
  if (!request || !EXPENSE_PAST_DUE_MARK_STATUSES.includes(request.status)) return;
  if (hasRemaining) await reopenExpenseTasksInTx(tx, tenantId, request, change.producer);
  else await closeExpenseTasksInTx(tx, tenantId, request, change.producer, new Date());
}
