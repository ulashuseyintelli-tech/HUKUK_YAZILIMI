import { ForbiddenException } from "@nestjs/common";
import type { Prisma, Task } from "@prisma/client";
import { clientObjectScope } from "../client/client-object-scope";
import { isCaseViewScopeEnabled } from "../case/case-view-scope";
import { CaseViewScopeService, requireCaseViewScope } from "../case/case-view-scope.service";
import { debtorScopeWhere } from "../debtor/debtor-case-view-scope.guard";
import { expenseTaskClosureReasons } from "../expense-request/expense-task-link";
import { isExpenseReadScoped } from "../expense-request/expense-view-scope";
import { financeVisibleCaseIds } from "../work-scope-permission/client-finance-scope";
import { TASK_HISTORY_ACTOR, TASK_HISTORY_EVENT } from "./task-history";
import { isReviewApplicable } from "./task-review";

type Db = Prisma.TransactionClient;
const unique = (values: (string | null)[]) => [...new Set(values.filter((id): id is string => !!id))];

async function visibleClients(db: Db, tenantId: string, actorId: string | undefined, ids: string[]) {
  if (!ids.length || !actorId) return [];
  let scope: Prisma.ClientWhereInput;
  try {
    scope = await clientObjectScope(db, tenantId, actorId);
  } catch (error) {
    if (error instanceof ForbiddenException) return [];
    throw error;
  }
  return db.client.findMany({
    where: { tenantId, isActive: true, id: { in: ids }, AND: [scope] },
    select: { id: true, displayName: true, companyName: true, firstName: true, lastName: true },
  });
}

/** FINAL R04 8-A: görevin borçlusu yalnız aktöre görünüyorsa adıyla döner; dosyasız görev de borçlu adını açmaz. Bayrak kapalı → kiracı süzgeci. */
async function visibleDebtorWhere(
  db: Db, tenantId: string, actorId: string | undefined, caseViewScope: CaseViewScopeService | undefined,
): Promise<Prisma.DebtorWhereInput> {
  if (!caseViewScope || !isCaseViewScopeEnabled()) return { tenantId };
  if (!actorId) return { id: { in: [] } };
  const scope = await caseViewScope.scopeWhere(tenantId, actorId, db);
  return debtorScopeWhere(db, tenantId, actorId, { tenantId, ...(scope ? { AND: [scope] } : {}) });
}

/** projectTaskCards ve TaskService.findHistory yalnız aktörün görebildiği dosya numaralarını alır. */
export async function visibleTaskCases(
  db: Db, tenantId: string, actorId: string | undefined, ids: string[], caseViewScope: CaseViewScopeService | undefined,
) {
  if (!ids.length) return [];
  const scope = await caseViewScope?.scopeWhere(tenantId, actorId, db);
  return db.case.findMany({
    where: { tenantId, id: { in: ids }, ...(scope ? { AND: [scope] } : {}) },
    select: { id: true, fileNumber: true },
  });
}

/**
 * Çağıranlar: projectTaskCards ve TaskService.setReviewRequirement.
 * Masraf gecikmesini kullanıcı başlatır. Görev sahibi ve üretici ayrı olgulardır.
 * Geçmişi olan bir kullanıcı görevinin başlığı veya açıklaması üretici kanıtı olamaz.
 */
export async function taskProducerIds(db: Db, tenantId: string, rows: Task[]) {
  const creation = await db.taskHistoryEvent.findMany({
    where: { tenantId, taskId: { in: rows.map(row => row.id) }, eventType: TASK_HISTORY_EVENT.CREATED },
    select: { taskId: true, actorType: true, details: true },
  });
  const manual = new Set<string>();
  const produced = new Set<string>();
  const expenses = new Set<string>();
  for (const event of creation) {
    const producer = (event.details as { producer?: string } | null)?.producer;
    if (event.actorType === TASK_HISTORY_ACTOR.USER && !producer) manual.add(event.taskId);
    else produced.add(event.taskId);
    if (typeof producer === "string" && producer.startsWith("EXPENSE_")) expenses.add(event.taskId);
  }
  for (const row of rows) {
    // Geçmişsiz eski üreticilerde FK olmadan başlığa müvekkil, açıklamaya tutar yazılabiliyordu.
    if (/^EXPENSE_(EMAIL_NOT_SENT|OVERDUE|SENT_FOLLOWUP):/.test(row.dedupeKey ?? "") || (!manual.has(row.id) && (
      /^Masraf [Tt]akibi - /.test(row.title) ||
      /TL masraf talebi (müvekkile gönderildi|vadesi geçti)/.test(row.description ?? "")
    ))) expenses.add(row.id);
  }
  return { produced, expenses };
}

/** Masraf listesinin aktöre uygulanan süzgeci (EK-10). Kapsam çözülemezse hiçbir talep görünür sayılmaz; görev yanıtı yine döner. */
async function expenseRequestScope(tenantId: string, actorId: string | undefined, caseViewScope: CaseViewScopeService | undefined) {
  if (!isExpenseReadScoped()) return null;
  const hidden: Prisma.ExpenseRequestWhereInput = { id: { in: [] } };
  if (!caseViewScope) return hidden;
  try {
    return await caseViewScope.expenseScopeWhere(tenantId, actorId);
  } catch (error) {
    if (error instanceof ForbiddenException) return hidden;
    throw error;
  }
}

/**
 * TaskService liste, detay ve yazım yanıtları. Bağ yalnız doğrulanmış FK'den gelir.
 * Görev izni K16, dosya veya masraf okuma yetkisi vermez. Satır başına sorgu yapılmaz.
 */
export async function projectTaskCards(
  db: Db, tenantId: string, actorId: string | undefined, rows: Task[], caseViewScope?: CaseViewScopeService,
) {
  if (!rows.length) return [];
  const taskIds = rows.map(row => row.id);
  // Bağ kaldırılması eski açıklama ve gerekçeleri açmaz.
  const links = await db.taskHistoryEvent.groupBy({
    by: ["taskId", "fromValue", "toValue"],
    where: { tenantId, taskId: { in: taskIds }, eventType: TASK_HISTORY_EVENT.CASE_LINK_CHANGED },
  });
  const caseIds = unique([...rows.map(row => row.caseId), ...links.flatMap(link => [link.fromValue, link.toValue])]);
  const debtorIds = unique(rows.map(row => row.debtorId));
  const addressIds = unique(rows.map(row => row.addressId));
  const userIds = (row: Task) => [row.assigneeId, row.createdById, row.completedByUserId,
    row.reviewSubmittedByUserId, row.reviewedByUserId];
  const people = unique(rows.flatMap(userIds));
  const visibleDebtor = debtorIds.length ? await visibleDebtorWhere(db, tenantId, actorId, requireCaseViewScope(caseViewScope)) : {};
  const [cases, clients, debtors, users, expenses, sources, closures, financeCases] = await Promise.all([
    caseIds.length ? visibleTaskCases(db, tenantId, actorId, caseIds, requireCaseViewScope(caseViewScope)) : [],
    visibleClients(db, tenantId, actorId, unique(rows.map(row => row.clientId))),
    debtorIds.length ? db.debtor.findMany({
      where: { AND: [visibleDebtor], id: { in: debtorIds } },
      select: { id: true, name: true, debtorAddresses: { where: { id: { in: addressIds } }, select: { id: true } } },
    }) : [],
    people.length ? db.user.findMany({
      where: { tenantId, id: { in: people } }, select: { id: true, name: true, surname: true },
    }) : [],
    db.expenseRequest.findMany({ where: { tenantId, taskId: { in: taskIds } }, select: { taskId: true } }),
    taskProducerIds(db, tenantId, rows),
    expenseTaskClosureReasons(db, tenantId, rows, () => expenseRequestScope(tenantId, actorId, caseViewScope)),
    financeVisibleCaseIds(db, tenantId, actorId, caseIds),
  ]);
  const byCase = new Map(cases.map(c => [c.id, c]));
  const expenseIds = new Set(expenses.map(expense => expense.taskId));
  const hiddenLinks = new Set<string>();
  for (const event of links) {
    if ([event.fromValue, event.toValue].some(id => id && !byCase.has(id))) hiddenLinks.add(event.taskId);
  }
  const byClient = new Map(clients.map(c => [c.id, {
    id: c.id, displayName: c.displayName || c.companyName || [c.firstName, c.lastName].filter(Boolean).join(" "),
  }]));
  const byDebtor = new Map(debtors.map(d => [d.id, d]));
  const byUser = new Map(users.map(u => [u.id, u]));
  const person = (id: string | null) => id && byUser.has(id) ? id : null;

  return rows.map(row => {
    const file = row.caseId ? byCase.get(row.caseId) : undefined;
    const client = row.clientId ? byClient.get(row.clientId) : undefined;
    const debtor = row.debtorId ? byDebtor.get(row.debtorId) : undefined;
    const addressId = debtor?.debtorAddresses.some(a => a.id === row.addressId) ? row.addressId : null;
    const { dedupeKey, ...task } = row;
    const expense = expenseIds.has(row.id) || sources.expenses.has(row.id);
    const detached = !row.clientId && (row.taskSubType === "CLIENT_CONTACT" || dedupeKey?.startsWith("OPCOMP:CONTACT:"));
    const unknownUser = userIds(row).some(id => id && !byUser.has(id));
    const scopeRestricted = !!(expense || detached || unknownUser || hiddenLinks.has(row.id) || (row.caseId && !file) || (row.clientId && !client)
      || (row.debtorId && !debtor) || (row.addressId && !addressId));
    return {
      ...task,
      // FINAL R03 F07 EK-10: sistem kapanışının nedeni; dosyayı ve masrafı göremeyen aktöre null. Durum değişmez.
      closureReason: file ? closures.get(row.id) ?? null : null,
      scopeRestricted, reviewApplicable: !expense && !sources.produced.has(row.id) && isReviewApplicable(row),
      case: file ?? null, caseId: file?.id ?? null,
      client: client ?? null, clientId: client?.id ?? null,
      debtor: debtor ? { id: debtor.id, name: debtor.name } : null, debtorId: debtor?.id ?? null, addressId,
      assigneeRestricted: !!row.assigneeId && !byUser.has(row.assigneeId),
      assigneeId: person(row.assigneeId), assignee: row.assigneeId ? byUser.get(row.assigneeId) ?? null : null,
      createdById: person(row.createdById), createdBy: row.createdById ? byUser.get(row.createdById) ?? null : null,
      completedByUserId: person(row.completedByUserId), reviewedByUserId: person(row.reviewedByUserId),
      reviewSubmittedByUserId: person(row.reviewSubmittedByUserId),
      ...(scopeRestricted ? {
        // Soru 17 (B): mali izni olmayan kişi görevi görür, masraf için açıldığını görmez.
        title: expense && (!financeCases || (row.caseId && financeCases.has(row.caseId))) ? "Masraf takibi" : "Kapsamı sınırlı görev",
        description: null, reviewNote: null, missingFields: null,
      } : {}),
    };
  });
}
