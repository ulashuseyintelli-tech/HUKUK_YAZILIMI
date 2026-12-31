import type { Prisma, Task } from "@prisma/client";
import { limited } from "../../common/f03-boundary";
import { turkeyCalendarDate } from "../../common/turkey-calendar";

/**
 * Tebliğ günü düzelince bağlı görevlere yazılan uyarı (owner talimatı 31.12.2026, S35-A; tek tanım yeri). Görevin vadesi TAŞINMAZ. Bağlı görev:
 * aynı dosyada açık, vadesi olan, borçlusu aynı ya da yazılmamış ve vadesi eski / yeni tebliğ gününden önce olmayan görev. Tebligatın kendi
 * inceleme görevi hariçtir. Uyarı "kontrol ettim" denince, görevin vadesi değişince ya da tebliğ günü ilk hâline dönünce düşer.
 */
const OPEN = ["PENDING", "IN_PROGRESS"] as const;
const isOpen = (status: string) => (OPEN as readonly string[]).includes(status);
const day = (value: string) => new Date(`${value}T00:00:00.000Z`);
const show = (value: Date) => value.toISOString().slice(0, 10).split("-").reverse().join(".");

export interface ServiceDateChange {
  tenantId: string;
  caseId: string;
  caseDebtorId: string | null;
  tebligatId: string;
  /** YYYY-AA-GG; evrakta daha önce tebliğ günü yoksa null ve uyarı yazılmaz. */
  from: string | null;
  /** Yeni gün; belirlenemiyorsa null. */
  to: string | null;
  actorUserId: string;
}

/**
 * Uyarıları tebligatı değiştiren işlemde yazar, yazılan uyarı sayısını döner. Tebligat satırı kilitliyken çağrılır.
 *
 * <remarks>Çağrıldığı yerler: TebligatService.recordPttResult, TebligatService.correctServiceDate.</remarks>
 */
export async function warnTasksOfServiceDate(tx: Prisma.TransactionClient, change: ServiceDateChange): Promise<number> {
  const { tenantId, caseId, caseDebtorId, tebligatId, from, to, actorUserId } = change;
  if (limited || !from || from === to) return 0;
  const debtor = caseDebtorId ? await tx.caseDebtor.findFirst({ where: { id: caseDebtorId, case: { tenantId } }, select: { debtorId: true } }) : null;
  const earliest = to && to < from ? to : from;
  const tasks = (await tx.task.findMany({
    where: { tenantId, caseId, status: { in: [...OPEN] }, dueDate: { not: null }, ...(debtor && { OR: [{ debtorId: null }, { debtorId: debtor.debtorId }] }) },
    select: { id: true, dueDate: true, dedupeKey: true },
  })).filter((task) => !task.dedupeKey?.startsWith("TK21_2_REVIEW:") && turkeyCalendarDate(task.dueDate!) >= earliest);
  const standing = await tx.taskServiceDateWarning.findMany({ where: { tenantId, tebligatId, resolvedAt: null } });
  const firstDays = new Map(standing.map((row) => [row.taskId, row]));
  for (const row of standing) {
    await tx.taskServiceDateWarning.update({
      where: { id: row.id },
      data: { resolvedAt: new Date(), resolvedById: actorUserId, resolution: to && row.previousDay.getTime() === day(to).getTime() ? "REVERTED" : "REPLACED" },
    });
  }
  const rows = tasks.flatMap((task) => {
    const earlier = firstDays.get(task.id);
    // Vade ilk uyarıdan sonra elle değiştiyse kişi o günü zaten görmüştür; karşılaştırma son günden başlar.
    const previousDay = earlier && earlier.taskDueDate.getTime() === task.dueDate!.getTime() ? earlier.previousDay : day(from);
    if (to && previousDay.getTime() === day(to).getTime()) return [];
    return [{ tenantId, taskId: task.id, tebligatId, previousDay, newDay: to ? day(to) : null, taskDueDate: task.dueDate!, createdById: actorUserId }];
  });
  if (rows.length) await tx.taskServiceDateWarning.createMany({ data: rows });
  return rows.length;
}

export const taskWarningNote = (count: number): string => (count ? ` Dosyadaki ${count} açık görevin vadesi değişmedi; görevlere uyarı yazıldı, vadeleri kontrol edin.` : "");

export interface ServiceDateWarning {
  id: string;
  text: string;
}
type Row = Pick<Task, "id" | "status" | "dueDate">;

/**
 * Görevlerin duran uyarıları: görev kapalıysa ya da vadesi uyarıdan sonra değiştiyse yoktur.
 *
 * <remarks>Çağrıldığı yerler: withServiceDateWarnings, TaskService.reviewAlerts, TaskService.markServiceDateWarningsSeen.</remarks>
 */
export async function serviceDateWarningsOf(db: Pick<Prisma.TransactionClient, "taskServiceDateWarning">, tenantId: string, tasks: readonly Row[]): Promise<Map<string, ServiceDateWarning[]>> {
  const found = new Map<string, ServiceDateWarning[]>();
  const open = new Map(tasks.filter((task) => isOpen(task.status) && task.dueDate).map((task) => [task.id, task]));
  if (limited || !open.size) return found;
  const rows = await db.taskServiceDateWarning.findMany({ where: { tenantId, taskId: { in: [...open.keys()] }, resolvedAt: null }, orderBy: { createdAt: "asc" } });
  for (const row of rows) {
    if (open.get(row.taskId)!.dueDate!.getTime() !== row.taskDueDate.getTime()) continue;
    const changed = row.newDay
      ? `Tebliğ günü düzeltildi: ${show(row.previousDay)} yerine ${show(row.newDay)}.`
      : `Tebliğ günü değişti: ${show(row.previousDay)} günü artık geçerli değil, yeni gün yazılmadı.`;
    found.set(row.taskId, [...(found.get(row.taskId) ?? []), { id: row.id, text: `${changed} Bu görevin vadesi değişmedi; kontrol edin.` }]);
  }
  return found;
}

/**
 * Görev kartlarına duran uyarıyı ekler; kapsamı sınırlı kartta gün yazılmaz.
 *
 * <remarks>Çağrıldığı yerler: TaskService.findAll, TaskService.findOneForActor.</remarks>
 */
export async function withServiceDateWarnings<T extends Row & { scopeRestricted: boolean }>(
  db: Pick<Prisma.TransactionClient, "taskServiceDateWarning">, tenantId: string, cards: T[],
): Promise<Array<T & { serviceDateWarnings?: ServiceDateWarning[] }>> {
  const warnings = await serviceDateWarningsOf(db, tenantId, cards.filter((card) => !card.scopeRestricted));
  return cards.map((card) => (warnings.has(card.id) ? { ...card, serviceDateWarnings: warnings.get(card.id) } : card));
}
