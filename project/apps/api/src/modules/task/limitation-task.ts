import { ConflictException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { limited } from "../../common/f03-boundary";

/**
 * Zamanaşımı uyarısının takip görevi (owner kararı 27.12.2026, soru 30). Görev, uyarı için `RESOLVED` kaydı (alınan aksiyon ya da
 * gerekçeli avukat kararı) yazılmadan kapanmaz; "gördüm" yetmez. Kaydı `LimitationWarningService.resolve` yazar.
 */
export const LIMITATION_WARNING_TASK_SOURCE = "LIMITATION_WARNING";
const PREFIX = `${LIMITATION_WARNING_TASK_SOURCE}:`;
/** Kayıtsız geçen bu kadar iş günü sonunda görev, atananla birlikte yöneticiye de gösterilir. */
export const LIMITATION_ESCALATION_BUSINESS_DAYS = 3;

export const limitationTaskKey = (warningId: string): string => `${PREFIX}${warningId}`;

/** Görev bir zamanaşımı uyarısının göreviyse uyarının kimliği, değilse null. */
export const limitationWarningIdOf = (task: { dedupeKey?: string | null }): string | null =>
  task.dedupeKey?.startsWith(PREFIX) ? task.dedupeKey.slice(PREFIX.length) : null;

type Db = Pick<Prisma.TransactionClient, "limitationRiskLog" | "task">;

/**
 * Çağıranlar: TaskService.update (tamamlama ve kontrole gönderme), review (onay), cancel. Kısıtlı kullanımda uyarı kaydı
 * okunamaz; okunamayan kayıt "var" sayılmaz, görev açık kalır.
 */
export async function assertLimitationTaskClosable(db: Db, tenantId: string, task: { dedupeKey: string | null }): Promise<void> {
  const warningId = limitationWarningIdOf(task);
  if (!warningId) return;
  if (!limited) {
    const resolved = await db.limitationRiskLog.count({
      where: { tenantId, AND: [{ metadata: { path: ["warningId"], equals: warningId } }, { metadata: { path: ["event"], equals: "RESOLVED" } }] },
    });
    if (resolved > 0) return;
  }
  throw new ConflictException({
    code: "LIMITATION_RESOLUTION_REQUIRED",
    message: limited
      ? "Zamanaşımı görevi bu kullanımda kapatılamaz; alınan aksiyon ya da avukat kararı kaydı burada okunamıyor."
      : "Zamanaşımı görevi, alınan aksiyon ya da gerekçeli avukat kararı kaydedilmeden kapanmaz. Kaydı dosya sayfasındaki \"Zamanaşımı uyarıları\" bölümünden girin; \"gördüm\" demek yetmez.",
  });
}

/**
 * Üç iş gündür kaydı girilmemiş açık zamanaşımı görevleri: atanana ve dosyayı görebilen yöneticiye. Süre OKURKEN hesaplanır;
 * zamanlayıcıya bağlı değildir. İş günü sayımı büro içi planlamadır (soru 32) ve çağırandan gelir; zamanaşımı süresiyle ilgisi yoktur. Dosyayı göremeyen yöneticiye görevin varlığı da bildirilmez.
 *
 * Çağıran: TaskService.reviewAlerts → GET /tasks/review-alerts.
 */
export async function overdueLimitationTasks(
  db: Db, tenantId: string, actor: { id: string; isAdmin: boolean }, caseScope: Prisma.CaseWhereInput | null, businessDaysSince: (from: Date) => Promise<number>,
) {
  const audience: Prisma.TaskWhereInput[] = [{ assigneeId: actor.id }];
  if (actor.isAdmin) audience.push({ case: { AND: [{ tenantId }, ...(caseScope ? [caseScope] : [])] } });
  const tasks = await db.task.findMany({
    where: { tenantId, status: { in: ["PENDING", "IN_PROGRESS"] }, dedupeKey: { startsWith: PREFIX }, OR: audience },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { id: true, title: true, createdAt: true, dedupeKey: true, assigneeId: true },
  });
  const late: typeof tasks = [];
  for (const task of tasks) if ((await businessDaysSince(task.createdAt)) >= LIMITATION_ESCALATION_BUSINESS_DAYS) late.push(task);
  if (!late.length) return [];
  const resolved = new Set(limited ? [] : (await db.limitationRiskLog.findMany({
    where: { tenantId, metadata: { path: ["event"], equals: "RESOLVED" } }, select: { metadata: true },
  })).map((row) => (row.metadata as { warningId?: string } | null)?.warningId));
  return late.filter((task) => !resolved.has(limitationWarningIdOf(task)!))
    .map(({ id, title, createdAt, assigneeId }) => ({ id, title, createdAt, mine: assigneeId === actor.id }));
}
