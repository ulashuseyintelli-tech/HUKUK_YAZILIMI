// ClientService içe aktarma grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { Prisma, PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { ClientService, contactTaskDedupeKey } from "../client.service";

/**
 * F03-A2 (OFP-03a; R01 §8 "otomatik görev yeniden doğuşu") — müvekkil eksik-bilgi görevinin YENİDEN DOĞUŞU, gerçek PostgreSQL.
 *
 * Birim testi (`contact-followup.spec.ts`) çağrıların biçimini sahte veritabanıyla sınar; bu takım aynı ürün kodunu
 * (`ClientService.syncContactFollowUpTask`) gerçek veritabanına karşı çalıştırır:
 *  1. Sistem satırı tablo kısıtlarından geçer (aktör kullanıcı yok, yetki kaynağı SYSTEM_PRODUCER) ve önceki kapanış atfını saklar.
 *  2. Görev güncellemesi ile geçmiş satırları TEK işlemdedir: geçmiş yazılamazsa görev de yeniden açılmaz.
 *  3. Açık görevde eksik listesi güncellemesi geçmiş satırı üretmez (yeniden doğuş değildir).
 * Ürün kodu taklit edilmez; servis yöntemi yalnız veritabanı istemcisiyle çağrılır (yöntem başka bağımlılık kullanmaz).
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Contact follow-up history spec requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

type FollowUpClient = { id: string; phone?: string | null; email?: string | null; contactFollowUpStatus?: string | null };
type SyncHost = { prisma: unknown };
const syncContactFollowUpTask = (ClientService.prototype as unknown as {
  syncContactFollowUpTask(this: SyncHost, tenantId: string, client: FollowUpClient): Promise<void>;
}).syncContactFollowUpTask;

describeDb("F03-A2 — müvekkil eksik-bilgi görevinin yeniden doğuşu görev geçmişine yazılır (gerçek PostgreSQL)", () => {
  jest.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const tenantId = `test-f03a2-dogus-${suffix}`;
  let db: PrismaClient;
  let closerId = "";
  let clientSeq = 0;

  const sync = (client: FollowUpClient, host: SyncHost = { prisma: db }) => syncContactFollowUpTask.call(host, tenantId, client);
  const taskOf = (clientId: string) => db.task.findUniqueOrThrow({ where: { dedupeKey: contactTaskDedupeKey(clientId) } });
  const historyOf = (taskId: string) => db.taskHistoryEvent.findMany({ where: { taskId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  /** Eksik iletişim bilgili sentetik müvekkil + açık eksik-bilgi görevi. */
  const clientWithOpenTask = async () => {
    const client = await db.client.create({ data: { tenantId, displayName: `F03A2 Sentetik Müvekkil ${suffix}-${++clientSeq}`, type: "COMPANY" } });
    await sync({ id: client.id, phone: null, email: null, contactFollowUpStatus: null });
    const task = await taskOf(client.id);
    expect([task.status, task.taskCategory, task.clientId]).toEqual(["PENDING", "OPERATIONAL_COMPLETENESS", client.id]);
    return { clientId: client.id, taskId: task.id };
  };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    await db.tenant.create({ data: { id: tenantId, name: tenantId, slug: tenantId } });
    closerId = (await db.user.create({ data: { tenantId, email: `f03a2-dogus-${suffix}@example.test`, name: "kapatan", surname: "F03A2", role: "USER" } })).id;
  });

  afterAll(async () => {
    await db.auditLog.deleteMany({ where: { tenantId } });
    await db.taskHistoryEvent.deleteMany({ where: { tenantId } }).catch(() => undefined);
    await db.task.deleteMany({ where: { tenantId } }).catch(() => undefined);
    await db.client.deleteMany({ where: { tenantId } }).catch(() => undefined);
    await db.user.deleteMany({ where: { tenantId } }).catch(() => undefined);
    await db.tenant.deleteMany({ where: { id: tenantId } }).catch(() => undefined);
    await db.$disconnect();
  });

  it("ayrılan kişiye ait kapalı iş yeniden atanmadan açılır, aynı tetik ikinci atama izi üretmez", async () => {
    const { clientId, taskId } = await clientWithOpenTask();
    const former = await db.user.create({ data: {
      tenantId, email: randomUUID() + "@example.test", name: "F04", surname: "Test", role: "USER", isActive: false,
    } });
    await db.task.update({ where: { tenantId, id: taskId }, data: {
      status: "COMPLETED", completedAt: new Date(), resolutionType: "AUTO_SYSTEM", assigneeId: former.id,
    } });
    await sync({ id: clientId, contactFollowUpStatus: "ACTIVE" });
    await sync({ id: clientId, contactFollowUpStatus: "ACTIVE" });
    expect(await taskOf(clientId)).toMatchObject({ status: "PENDING", assigneeId: null });
    const rows = await historyOf(taskId);
    const changes = rows.filter(row => row.eventType === "ASSIGNEE_CHANGED");
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ actorType: "SYSTEM", fromValue: former.id, toValue: null });
    expect(rows.find(row => row.eventType === "REOPENED")?.correlationId).toBe(changes[0].correlationId);
    expect(await db.auditLog.findMany({ where: { tenantId, entityType: "TASK", entityId: taskId } })).toEqual([
      expect.objectContaining({
        action: "TASK_UPDATED", actorType: "SYSTEM", correlationId: changes[0].correlationId,
        oldValues: { ASSIGNEE_CHANGED: former.id }, newValues: { ASSIGNEE_CHANGED: null },
      }),
    ]);
  });

  it("atama denetimi yazılamazsa geçmiş ve yeniden açılış da geri alınır", async () => {
    const { clientId, taskId } = await clientWithOpenTask();
    await db.task.update({ where: { tenantId, id: taskId }, data: { status: "CANCELLED", assigneeId: closerId } });
    const occupied = await db.auditLog.create({ data: { tenantId, action: "TEST", entityType: "TASK" } });
    const failingAudit = {
      task: db.task, taskHistoryEvent: db.taskHistoryEvent, $transaction: db.$transaction.bind(db),
      auditLog: { create: ({ data }: { data: Prisma.AuditLogCreateInput }) => db.auditLog.create({ data: { ...data, id: occupied.id } }) },
    };
    await expect(sync({ id: clientId, contactFollowUpStatus: "ACTIVE" }, { prisma: failingAudit })).rejects.toMatchObject({ code: "P2002" });
    expect(await taskOf(clientId)).toMatchObject({ status: "CANCELLED", assigneeId: closerId });
    expect(await historyOf(taskId)).toEqual([]);
  });

  it("kilit beklerken yapılan açık atama eski kapanış okumasıyla silinemez", async () => {
    const { clientId, taskId } = await clientWithOpenTask();
    await db.task.update({ where: { tenantId, id: taskId }, data: { status: "COMPLETED", resolutionType: "AUTO_SYSTEM" } });
    const second = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    let attempt: Promise<unknown> | undefined;
    let blocked = false;
    try {
      await second.$connect();
      await db.$transaction(async tx => {
        await tx.task.update({ where: { tenantId, id: taskId }, data: {
          status: "PENDING", resolutionType: null, assigneeId: closerId,
        } });
        attempt = sync({ id: clientId, contactFollowUpStatus: "ACTIVE" }, { prisma: second }).catch(error => error);
        const until = Date.now() + 5000;
        while (!blocked && Date.now() < until) {
          const [row] = await tx.$queryRaw<{ waiting: boolean }[]>`
            SELECT EXISTS (SELECT 1 FROM pg_stat_activity
              WHERE datname = current_database() AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS waiting`;
          blocked = row.waiting;
          if (!blocked) await new Promise(resolve => setTimeout(resolve, 25));
        }
      }, { timeout: 10000 });
      expect(await attempt).toMatchObject({ code: "P2025" });
      expect(blocked).toBe(true);
      expect(await taskOf(clientId)).toMatchObject({ status: "PENDING", assigneeId: closerId });
      expect(await historyOf(taskId)).toEqual([]);
      expect(await db.auditLog.count({ where: { tenantId, entityId: taskId } })).toBe(0);
    } finally {
      await attempt;
      await second.$disconnect();
    }
  });

  it("tamamlanmış görev yeniden doğar: sistem satırları kısıtlardan geçer, önceki tamamlama atfı geçmişte saklanır", async () => {
    const { clientId, taskId } = await clientWithOpenTask();
    const completedAt = new Date("2026-01-05T10:00:00.000Z");
    await db.task.update({ where: { id: taskId }, data: { status: "COMPLETED", completedAt, completedByUserId: closerId, resolutionType: "MANUAL" } });

    await sync({ id: clientId, phone: null, email: null, contactFollowUpStatus: "COMPLETED" });

    const task = await taskOf(clientId);
    expect([task.status, task.completedAt, task.completedByUserId, task.resolutionType, task.escalationLevel]).toEqual(["PENDING", null, null, null, "STAFF"]);
    const rows = await historyOf(taskId);
    expect(rows.map((row) => row.eventType).sort()).toEqual(["DUE_DATE_CHANGED", "REOPENED"]);
    for (const row of rows) {
      expect([row.actorType, row.actorUserId, row.actorRole, row.authoritySource, row.tenantId]).toEqual(["SYSTEM", null, null, "SYSTEM_PRODUCER", tenantId]);
      expect(row.details).toMatchObject({ producer: "CLIENT_CONTACT_FOLLOWUP" });
    }
    expect(new Set(rows.map((row) => row.correlationId)).size).toBe(1);
    const reopened = rows.find((row) => row.eventType === "REOPENED")!;
    expect([reopened.fromValue, reopened.toValue]).toEqual(["COMPLETED", "PENDING"]);
    // yeniden açma atfı siler; önceki atıf geçmiş satırında durur
    expect(reopened.details).toMatchObject({ previousCompletedAt: completedAt.toISOString(), previousCompletedByUserId: closerId, previousResolutionType: "MANUAL" });
  });

  it("iptal edilmiş görev de yeniden doğar ve kaydı yazılır", async () => {
    const { clientId, taskId } = await clientWithOpenTask();
    await db.task.update({ where: { id: taskId }, data: { status: "CANCELLED" } });

    await sync({ id: clientId, phone: null, email: null, contactFollowUpStatus: "ACTIVE" });

    expect((await taskOf(clientId)).status).toBe("PENDING");
    const rows = await historyOf(taskId);
    expect(rows.filter((row) => row.eventType === "REOPENED").map((row) => [row.fromValue, row.toValue, row.actorType])).toEqual([["CANCELLED", "PENDING", "SYSTEM"]]);
  });

  it("ATOMİKLİK: geçmiş satırı yazılamazsa görev de yeniden açılmaz", async () => {
    const { clientId, taskId } = await clientWithOpenTask();
    await db.task.update({ where: { id: taskId }, data: { status: "COMPLETED", completedAt: new Date(), completedByUserId: closerId, resolutionType: "MANUAL" } });
    // Aynı gerçek istemci; yalnız geçmiş yazımı tablo kısıtını (boş korelasyon) ihlal edecek biçimde bozulur.
    const failingHistory = {
      task: db.task,
      client: db.client,
      $transaction: db.$transaction.bind(db),
      taskHistoryEvent: {
        createMany: (args: { data: Array<Record<string, unknown>> }) =>
          db.taskHistoryEvent.createMany({ data: args.data.map((row) => ({ ...row, correlationId: " " })) as never }),
      },
    };

    await expect(sync({ id: clientId, phone: null, email: null, contactFollowUpStatus: "ACTIVE" }, { prisma: failingHistory })).rejects.toThrow();

    const task = await taskOf(clientId);
    expect([task.status, task.completedByUserId, task.resolutionType]).toEqual(["COMPLETED", closerId, "MANUAL"]);
    expect(await historyOf(taskId)).toEqual([]);
  });

  it("açık görevde eksik listesi güncellemesi yeniden doğuş değildir: geçmiş satırı üretmez", async () => {
    const { clientId, taskId } = await clientWithOpenTask();

    await sync({ id: clientId, phone: "5550000000", email: null, contactFollowUpStatus: "ACTIVE" });

    const task = await taskOf(clientId);
    expect(task.status).toBe("PENDING");
    expect(await historyOf(taskId)).toEqual([]);
  });
});
