// ClientService içe aktarma grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { AuditService } from "../../audit/audit.service";
import { PrismaService } from "../../../prisma/prisma.service";
import { ClientService, contactTaskDedupeKey } from "../client.service";
import { PersonAvailabilityService } from "../../person-availability/person-availability.service";
import { turkeyToday } from "../../../common/turkey-calendar";

/**
 * F03-A2 (OFP-03a; R01 §8 "otomatik görev yeniden doğuşu") — müvekkil eksik-bilgi görevinin YENİDEN DOĞUŞU, gerçek PostgreSQL.
 *
 * Birim testi (`contact-followup.spec.ts`) çağrıların biçimini sahte veritabanıyla sınar; bu takım aynı ürün kodunu
 * (`ClientService.syncContactFollowUpTask`) gerçek veritabanına karşı çalıştırır:
 *  1. Sistem satırı tablo kısıtlarından geçer (aktör kullanıcı yok, yetki kaynağı SYSTEM_PRODUCER) ve önceki kapanış atfını saklar.
 *  2. Görev güncellemesi ile geçmiş satırları TEK işlemdedir: geçmiş yazılamazsa görev de yeniden açılmaz.
 *  3. Açık görevde eksik listesi güncellemesi geçmiş satırı üretmez (yeniden doğuş değildir).
 *  4. Önceki atanan geçmişte kalır. Zorunlu denetim başarısızsa görev ve geçmiş birlikte geri alınır.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Contact follow-up history spec requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

type FollowUpClient = { id: string; phone?: string | null; email?: string | null; contactFollowUpStatus?: string | null };
type SyncHost = { prisma: unknown; audit?: AuditService };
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

  const sync = (client: FollowUpClient, host: SyncHost = { prisma: db }) => syncContactFollowUpTask.call({ audit: new AuditService(db as unknown as PrismaService), ...host }, tenantId, client);
  const taskOf = (clientId: string) => db.task.findUniqueOrThrow({ where: { dedupeKey: contactTaskDedupeKey(clientId) } });
  const historyOf = (taskId: string) => db.taskHistoryEvent.findMany({ where: { taskId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  /** Eksik iletişim bilgili sentetik müvekkil + açık eksik-bilgi görevi. */
  const clientWithOpenTask = async () => {
    const client = await db.client.create({ data: { tenantId, displayName: `F03A2 Sentetik Müvekkil ${suffix}-${++clientSeq}`, type: "COMPANY" } });
    await sync({ id: client.id, phone: null, email: null, contactFollowUpStatus: null });
    const task = await taskOf(client.id);
    expect([task.status, task.taskCategory, task.clientId]).toEqual(["PENDING", "OPERATIONAL_COMPLETENESS", client.id]);
    expect(await historyOf(task.id)).toEqual([expect.objectContaining({
      eventType: "CREATED", actorType: "SYSTEM", actorUserId: null, actorRole: null,
      authoritySource: "SYSTEM_PRODUCER", details: expect.objectContaining({ producer: "CLIENT_CONTACT_FOLLOWUP" }),
    })]);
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

  it.each(["WAIVED", "COMPLETED"] as const)("otomatik kapanış %s tek geçiş yazar", async state => {
    const { clientId, taskId } = await clientWithOpenTask();
    const client = { id: clientId, phone: "5550000000", email: "test@example.test", contactFollowUpStatus: state };
    await db.client.update({ where: { id: clientId }, data: {
      phone: client.phone, email: client.email, contactFollowUpStatus: state,
    } });
    await sync(client);
    await sync(client);
    const target = state === "WAIVED" ? "CANCELLED" : "COMPLETED";
    expect(await historyOf(taskId)).toEqual([
      expect.objectContaining({ eventType: "CREATED" }),
      expect.objectContaining({ eventType: "STATUS_CHANGED", fromValue: "PENDING", toValue: target, actorType: "SYSTEM" }),
    ]);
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
        reasonCode: "SYSTEM_REOPEN", decisionResult: "SUCCESS",
        oldValues: { status: "COMPLETED", assigneeId: former.id, ASSIGNEE_CHANGED: former.id },
        newValues: { status: "PENDING", assigneeId: null, ASSIGNEE_CHANGED: null },
      }),
    ]);
  });

  it("atama denetimi yazılamazsa geçmiş ve yeniden açılış da geri alınır", async () => {
    const { clientId, taskId } = await clientWithOpenTask();
    await db.task.update({ where: { tenantId, id: taskId }, data: { status: "CANCELLED", assigneeId: closerId } });
    const occupied = await db.auditLog.create({ data: { tenantId, action: "TEST", entityType: "TASK" } });
    const audit = new AuditService(db as unknown as PrismaService);
    jest.spyOn(audit, "logInTransaction").mockImplementationOnce(async tx => {
      await tx.auditLog.create({ data: { id: occupied.id, tenantId, action: "TEST", entityType: "TASK" } });
    });
    await expect(sync({ id: clientId, contactFollowUpStatus: "ACTIVE" }, { prisma: db, audit })).rejects.toMatchObject({ code: "P2002" });
    expect(await taskOf(clientId)).toMatchObject({ status: "CANCELLED", assigneeId: closerId });
    expect((await historyOf(taskId)).map(row => row.eventType)).toEqual(["CREATED"]);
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
      // Kilit sonrası güncel PENDING okunur. Kapalıdan açığa geçiş yapılmaz.
      expect(await attempt).toBeUndefined();
      expect(blocked).toBe(true);
      expect(await taskOf(clientId)).toMatchObject({ status: "PENDING", assigneeId: closerId });
      expect((await historyOf(taskId)).map(row => row.eventType)).toEqual(["CREATED"]);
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

    await db.client.update({ where: { id: clientId }, data: { contactFollowUpStatus: "COMPLETED" } });
    await sync({ id: clientId, phone: null, email: null, contactFollowUpStatus: "COMPLETED" });

    const task = await taskOf(clientId);
    expect([task.status, task.completedAt, task.completedByUserId, task.resolutionType, task.escalationLevel]).toEqual(["PENDING", null, null, null, "STAFF"]);
    const rows = (await historyOf(taskId)).filter(row => row.eventType !== "CREATED");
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

  it("açık işi eşitlerken önceki atananı korur, kapanıştan sonra atamayı ve denetimi birlikte yazar", async () => {
    const { clientId, taskId } = await clientWithOpenTask();
    const client = { id: clientId, phone: null, email: null, contactFollowUpStatus: "ACTIVE" } as const;
    const audits = () => db.auditLog.findMany({ where: { tenantId, entityType: "TASK", entityId: taskId } });
    await db.task.update({ where: { id: taskId }, data: { status: "IN_PROGRESS", assigneeId: closerId } });
    await sync(client);
    expect(await taskOf(clientId)).toMatchObject({ status: "IN_PROGRESS", assigneeId: closerId });
    expect(await audits()).toEqual([]);
    const closed = await db.task.update({ where: { id: taskId }, data: {
      status: "COMPLETED", completedAt: new Date(), completedByUserId: closerId, resolutionType: "MANUAL",
    } });
    const audit = new AuditService(db as unknown as PrismaService);
    const write = audit.logInTransaction.bind(audit);
    jest.spyOn(audit, "logInTransaction").mockImplementationOnce(async (tx, input) => {
      await write(tx, input);
      throw new Error("denetim sonrasında hata");
    });
    await expect(sync(client, { prisma: db, audit })).rejects.toThrow("denetim sonrasında hata");
    expect(await taskOf(clientId)).toEqual(closed);
    expect(await audits()).toEqual([]);
    expect((await historyOf(taskId)).map(row => row.eventType)).toEqual(["CREATED"]);

    await sync(client);
    await sync(client);
    expect(await taskOf(clientId)).toMatchObject({ status: "PENDING", assigneeId: null });
    const events = await historyOf(taskId);
    const opened = events.find(row => row.eventType === "REOPENED")!;
    expect(opened.details).toMatchObject({ previousCompletedByUserId: closerId });
    expect(events.filter(row => row.eventType === "ASSIGNEE_CHANGED")).toEqual([expect.objectContaining({
      fromValue: closerId, toValue: null, correlationId: opened.correlationId, actorType: "SYSTEM",
    })]);
    expect(await audits()).toEqual([expect.objectContaining({
      action: "TASK_UPDATED", actorType: "SYSTEM", userId: null, correlationId: opened.correlationId,
      oldValues: { status: "COMPLETED", assigneeId: closerId, ASSIGNEE_CHANGED: closerId },
      newValues: { status: "PENDING", assigneeId: null, ASSIGNEE_CHANGED: null },
      metadata: expect.objectContaining({ producer: "CLIENT_CONTACT_FOLLOWUP", authoritySource: "SYSTEM_PRODUCER" }),
    })]);
  });

  it("pasif hesaba ait kapalı iş sistemce yeniden doğduğunda atanmamış olur", async () => {
    const { clientId, taskId } = await clientWithOpenTask();
    const former = await db.user.create({ data: {
      tenantId, email: `f05-former-${suffix}@example.test`, name: "Önceki", surname: "F05", role: "USER",
    } });
    await db.task.update({ where: { id: taskId }, data: { status: "CANCELLED", assigneeId: former.id } });
    await db.user.update({ where: { id: former.id }, data: { isActive: false } });
    await sync({ id: clientId, phone: null, email: null, contactFollowUpStatus: "ACTIVE" });
    expect(await taskOf(clientId)).toMatchObject({ status: "PENDING", assigneeId: null });
    const events = await historyOf(taskId);
    const reopened = events.find(event => event.eventType === "REOPENED")!;
    expect(events.filter(event => event.eventType === "ASSIGNEE_CHANGED")).toEqual([expect.objectContaining({
      actorType: "SYSTEM", actorUserId: null, authoritySource: "SYSTEM_PRODUCER", fromValue: former.id, toValue: null,
      correlationId: reopened.correlationId,
    })]);
  });

  it("iptal edilmiş görev de yeniden doğar ve kaydı yazılır", async () => {
    const { clientId, taskId } = await clientWithOpenTask();
    await db.task.update({ where: { id: taskId }, data: { status: "CANCELLED" } });

    await sync({ id: clientId, phone: null, email: null, contactFollowUpStatus: "ACTIVE" });

    expect((await taskOf(clientId)).status).toBe("PENDING");
    const rows = await historyOf(taskId);
    expect(rows.filter((row) => row.eventType === "REOPENED").map((row) => [row.fromValue, row.toValue, row.actorType])).toEqual([["CANCELLED", "PENDING", "SYSTEM"]]);
  });

  it.each(["WAIVED", "COMPLETED"] as const)("kilitteyken iletişim %s olduysa eski eksiklik işi yeniden açmaz", async state => {
    const { clientId, taskId } = await clientWithOpenTask();
    const before = await db.task.update({ where: { id: taskId }, data: { status: "CANCELLED", assigneeId: closerId } });
    let pending: Promise<unknown> | undefined;
    let waiting = false;
    await db.$transaction(async tx => {
      const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      await tx.client.update({ where: { id: clientId }, data: {
        contactFollowUpStatus: state, ...(state === "COMPLETED" ? { phone: "5550000000", email: "test@example.test" } : {}),
      } });
      pending = sync({ id: clientId, phone: null, email: null, contactFollowUpStatus: "ACTIVE" });
      for (let i = 0; i < 100; i++) {
        const [block] = await tx.$queryRaw<{ waiting: boolean }[]>`
          SELECT EXISTS (SELECT 1 FROM pg_locks WHERE NOT granted AND ${pid}::int = ANY(pg_blocking_pids(pid))) AS waiting`;
        if (block.waiting) { waiting = true; break; }
        await new Promise(resolve => setTimeout(resolve, 15));
      }
    });
    await pending;
    expect(waiting).toBe(true);
    expect(await taskOf(clientId)).toEqual(before);
    expect((await historyOf(taskId)).map(row => row.eventType)).toEqual(["CREATED"]);
    expect(await db.auditLog.count({ where: { tenantId, entityType: "TASK", entityId: taskId } })).toBe(0);
  });

  it("satır kilidini bekleyen sistem kapanışı son durumu kaydeder", async () => {
    const { clientId, taskId } = await clientWithOpenTask();
    let pending: Promise<unknown> | undefined;
    let waiting = false;
    await db.$transaction(async tx => {
      const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      await tx.client.update({ where: { id: clientId }, data: { phone: "5550000000", email: "example@example.invalid" } });
      pending = sync({ id: clientId, phone: "5550000000", email: "example@example.invalid", contactFollowUpStatus: "ACTIVE" })
        .then(() => "ok", () => "failed");
      for (let i = 0; i < 100; i++) {
        const [block] = await tx.$queryRaw<{ waiting: boolean }[]>`
          SELECT EXISTS (SELECT 1 FROM pg_locks
            WHERE NOT granted AND ${pid}::int = ANY(pg_blocking_pids(pid))) AS waiting`;
        if (block.waiting) { waiting = true; break; }
        await new Promise(resolve => setTimeout(resolve, 15));
      }
      await db.$queryRaw`SELECT 1::int FROM pg_sleep(0.035)`;
      await db.task.update({ where: { id: taskId }, data: {
        status: "IN_PROGRESS", historyEvents: { create: {
          eventType: "STATUS_CHANGED", actorType: "USER", actorUserId: closerId, actorRole: "USER",
          authoritySource: "TENANT_WRITER", fromValue: "PENDING", toValue: "IN_PROGRESS", correlationId: randomUUID(),
        } },
      } });
    });
    expect(await pending).toBe("ok");
    expect(waiting).toBe(true);
    expect((await taskOf(clientId)).status).toBe("COMPLETED");
    const changes = (await historyOf(taskId)).filter(row => row.eventType === "STATUS_CHANGED");
    expect(changes[1].createdAt.getTime()).toBeGreaterThan(changes[0].createdAt.getTime());
    expect(changes).toEqual([
      expect.objectContaining({ actorType: "USER", fromValue: "PENDING", toValue: "IN_PROGRESS" }),
      expect.objectContaining({ actorType: "SYSTEM", fromValue: "IN_PROGRESS", toValue: "COMPLETED" }),
    ]);
  });

  it("ATOMİKLİK: geçmiş satırı yazılamazsa görev de yeniden açılmaz", async () => {
    const { clientId, taskId } = await clientWithOpenTask();
    await db.task.update({ where: { id: taskId }, data: { status: "COMPLETED", completedAt: new Date(), completedByUserId: closerId, resolutionType: "MANUAL" } });
    // Aynı gerçek istemci; yalnız geçmiş yazımı tablo kısıtını (boş korelasyon) ihlal edecek biçimde bozulur.
    const failingHistory = {
      $transaction: (run: (tx: unknown) => Promise<unknown>) => db.$transaction(tx => run({
        task: tx.task, client: tx.client, $queryRaw: tx.$queryRaw.bind(tx),
        taskHistoryEvent: {
          createMany: (args: { data: Array<Record<string, unknown>> }) =>
            tx.taskHistoryEvent.createMany({ data: args.data.map((row) => ({ ...row, correlationId: " " })) as never }),
        },
      })),
    };

    await expect(sync({ id: clientId, phone: null, email: null, contactFollowUpStatus: "ACTIVE" }, { prisma: failingHistory })).rejects.toThrow();

    const task = await taskOf(clientId);
    expect([task.status, task.completedByUserId, task.resolutionType]).toEqual(["COMPLETED", closerId, "MANUAL"]);
    expect((await historyOf(taskId)).map(row => row.eventType)).toEqual(["CREATED"]);
  });

  it("açık görevde eksik listesi güncellemesi yeniden doğuş değildir: geçmiş satırı üretmez", async () => {
    const { clientId, taskId } = await clientWithOpenTask();

    await db.client.update({ where: { id: clientId }, data: { phone: "5550000000" } });
    await sync({ id: clientId, phone: "5550000000", email: null, contactFollowUpStatus: "ACTIVE" });

    const task = await taskOf(clientId);
    expect(task.status).toBe("PENDING");
    expect((await historyOf(taskId)).map(row => row.eventType)).toEqual(["CREATED"]);
  });

  /**
   * FINAL-R01 B08 Ç2 — F04 izin ile F05 üreticinin (CLIENT_CONTACT_FOLLOWUP) çapraz ölçümü. Atanan İZİNLİDİR
   * (ON_LEAVE); ayrılmış ya da pasif DEĞİLDİR: kartı ve hesabı etkindir. İzin satırı doğrudan ekilir; kişinin
   * gerçekten izinli sayıldığı her testte ürünün kendi okuyucusuyla (PersonAvailabilityService) ölçülür.
   * Beklenen: kapalı görev izinli kişiye bırakılmadan atanmamış doğar; açık görevde izinli atanan korunur;
   * üretici izin kaydına, karta ve hesaba dokunmaz.
   */
  describe("FINAL-R01 B08 Ç2 — atanan izinli (ayrılmamış)", () => {
    let onLeave = "";
    let lawyerId = "";
    const state = async () => ({
      availability: (await db.$transaction(tx =>
        new PersonAvailabilityService().getAvailability(tx, tenantId, [onLeave], new Date()))).get(onLeave),
      absences: await db.personAbsence.findMany({ where: { tenantId } }),
      card: await db.lawyer.findUniqueOrThrow({ where: { id: lawyerId }, select: { isActive: true, userId: true, updatedAt: true } }),
      account: await db.user.findUniqueOrThrow({ where: { id: onLeave }, select: { isActive: true, updatedAt: true } }),
    });

    beforeAll(async () => {
      onLeave = (await db.user.create({ data: { tenantId, email: `f03a2-izinli-${suffix}@example.test`, name: "izinli", surname: "B08", role: "USER" } })).id;
      const office = await db.office.create({ data: { tenantId, name: "Sentetik Büro" } });
      lawyerId = (await db.lawyer.create({ data: { tenantId, userId: onLeave, officeId: office.id, name: "izinli", surname: "B08" } })).id;
      // Başlangıç dündür: test gece yarısını aşsa da izin sürer. Bitiş yoktur (açık uçlu izin).
      const startsAt = new Date(new Date(turkeyToday() + "T00:00:00.000Z").getTime() - 86_400_000);
      await db.personAbsence.create({ data: { tenantId, lawyerId, startsAt, createdById: closerId } });
    });

    afterAll(async () => {
      await db.personAbsence.deleteMany({ where: { tenantId } });
      await db.lawyer.deleteMany({ where: { tenantId } });
      await db.office.deleteMany({ where: { tenantId } });
    });

    it.each(["COMPLETED", "CANCELLED"] as const)("%s görev yeniden doğarken izinli kişiye bırakılmaz, atanmamış açılır", async status => {
      const before = await state();
      expect(before.availability).toEqual({ eligible: false, reason: "ON_LEAVE" });
      expect(before).toMatchObject({ card: { isActive: true, userId: onLeave }, account: { isActive: true } });
      const { clientId, taskId } = await clientWithOpenTask();
      await db.task.update({ where: { tenantId, id: taskId }, data: {
        status, assigneeId: onLeave,
        ...(status === "COMPLETED" ? { completedAt: new Date(), completedByUserId: onLeave, resolutionType: "MANUAL" as const } : {}),
      } });

      await sync({ id: clientId, contactFollowUpStatus: "ACTIVE" });
      await sync({ id: clientId, contactFollowUpStatus: "ACTIVE" });

      expect(await taskOf(clientId)).toMatchObject({ status: "PENDING", assigneeId: null, completedAt: null, completedByUserId: null });
      const rows = await historyOf(taskId);
      expect(rows.filter(row => row.eventType === "CREATED")).toHaveLength(1);
      const reborn = rows.filter(row => row.eventType !== "CREATED");
      expect(reborn.map(row => row.eventType).sort()).toEqual(["ASSIGNEE_CHANGED", "DUE_DATE_CHANGED", "REOPENED"]);
      for (const row of reborn) {
        expect(row).toMatchObject({
          actorType: "SYSTEM", actorUserId: null, actorRole: null, authoritySource: "SYSTEM_PRODUCER",
          correlationId: reborn[0].correlationId, details: expect.objectContaining({ producer: "CLIENT_CONTACT_FOLLOWUP" }),
        });
      }
      expect(reborn.find(row => row.eventType === "ASSIGNEE_CHANGED")).toMatchObject({ fromValue: onLeave, toValue: null });
      expect(rows.some(row => row.toValue === onLeave)).toBe(false);
      expect(await state()).toEqual(before);
    });

    it.each(["PENDING", "IN_PROGRESS"] as const)("%s görevde üretici yeniden tetiklenince izinli atanan korunur, iz yazılmaz", async status => {
      const before = await state();
      expect(before.availability).toEqual({ eligible: false, reason: "ON_LEAVE" });
      const { clientId, taskId } = await clientWithOpenTask();
      await db.task.update({ where: { tenantId, id: taskId }, data: { status, assigneeId: onLeave } });

      await sync({ id: clientId, contactFollowUpStatus: "ACTIVE" });
      await sync({ id: clientId, contactFollowUpStatus: "ACTIVE" });

      expect(await taskOf(clientId)).toMatchObject({ status, assigneeId: onLeave });
      expect((await historyOf(taskId)).map(row => row.eventType)).toEqual(["CREATED"]);
      expect(await db.auditLog.count({ where: { tenantId, entityType: "TASK", entityId: taskId } })).toBe(0);
      expect(await state()).toEqual(before);
    });

    it("karşı örnek: izin iptal edilince aynı kişi uygun sayılır (ölçülen durum izindir, pasiflik değil)", async () => {
      const [row] = await db.personAbsence.findMany({ where: { tenantId } });
      await db.personAbsence.update({ where: { id: row.id }, data: { cancelledAt: new Date(), cancelledById: closerId } });
      try {
        expect((await state()).availability).toEqual({ eligible: true, reason: "OK" });
      } finally {
        await db.personAbsence.update({ where: { id: row.id }, data: { cancelledAt: null, cancelledById: null, updatedAt: row.updatedAt } });
      }
      expect((await state()).availability).toEqual({ eligible: false, reason: "ON_LEAVE" });
    });
  });
});
