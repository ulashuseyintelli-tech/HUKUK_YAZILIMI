// TaskModule grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException } from "@nestjs/common";
import { AuthGuard } from "@nestjs/passport";
import { Test } from "@nestjs/testing";
import { PrismaClient } from "@prisma/client";
import * as request from "supertest";
import { allowCaseTaskCreate } from "../../../../test/case-task-permission";
import { buildScopeApp, scopeFlag } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { PrismaService } from "../../../prisma/prisma.service";
import { AccountingJournalWriterService } from "../../accounting-journal";
import { AuditService } from "../../audit/audit.service";
import { CASE_VIEW_SCOPE_FLAG } from "../../case/case-view-scope";
import { CaseBalanceService } from "../../case-balance/case-balance.service";
import { ClientSettlementReadService } from "../../client-settlement/client-settlement-read.service";
import { ExpenseCalculatorService } from "../../expense-request/expense-calculator.service";
import { ExpenseGateService } from "../../expense-request/expense-gate.service";
import { ExpenseNotificationService } from "../../expense-request/expense-notification.service";
import { ExpenseRequestController } from "../../expense-request/expense-request.controller";
import { ExpenseRequestService } from "../../expense-request/expense-request.service";
import { ExpenseViewService } from "../../expense-request/expense-view.service";
import { cleanupRemainingWorld, createRemainingWorld, D, grantWorldFinance, RemainingWorld } from "../../expense-request/__tests__/expense-remaining-world.fixture";
import { CpeRequiredGuard } from "../../policy-engine";
import { WorkScopePermissionService } from "../../work-scope-permission/work-scope-permission.service";
import { TaskModule } from "../task.module";
import { TASK_VIEW_SCOPE_FLAG } from "../task-view-scope";

/**
 * FINAL-R01 B11 — masraf talebine bağlı görevin dosya bağı `PUT /tasks/:id` ile değiştirilemez ve kaldırılamaz.
 *
 * Kusur: tam ödeme, talebe bağlı görevi talebin dosyasında arar (`closeExpenseTasksInTx`); görev başka dosyaya taşınmışsa
 * ödeme her denemede 409 `EXPENSE_PAYMENT_TASK_SCOPE_MISMATCH` ile geri alınır. Yalnız üretici anahtarıyla bağlı görev
 * taşınırsa ödeme geçer ama görev kapanmadan açık kalır. Koruma görev yazımındadır: bağ, kilit altında okunur; ret hiçbir
 * alan, geçmiş satırı ya da denetim kaydı yazmaz. Ödeme 409 sözleşmesi DEĞİŞMEZ.
 *
 * Ölçülen katman: gerçek HTTP + gerçek `TaskModule` (PUT /tasks/:id) + gerçek `ExpenseRequestController` / servis (gönderim,
 * gecikme görevi, ödeme) + tek kullanımlık PostgreSQL. Kimlik doğrulama test kimliğiyle, CPE kararı "izinli" ikamesiyle
 * değiştirilir. E-posta sağlayıcısı çağrılmaz: dağıtıcı ikamesi yalnız kalıcı bildirim satırını yazar. Kayıtlar sentetiktir.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error("FINAL-R01 B11 task/expense case link spec requires disposable TEST_DATABASE_URL");
const dbDescribe = url ? describe : describe.skip;

dbDescribe("FINAL-R01 B11 — masraf talebine bağlı görevin dosya bağı korunur (HTTP + PostgreSQL)", () => {
  jest.setTimeout(240_000);
  const LOCKED = "TASK_CASE_LINK_LOCKED_BY_EXPENSE";
  const DAY = 86_400_000;
  const taskFlag = scopeFlag(TASK_VIEW_SCOPE_FLAG);
  const caseFlag = scopeFlag(CASE_VIEW_SCOPE_FLAG);
  let db: PrismaService;
  let taskApp: INestApplication;
  let expenseApp: INestApplication;
  let requests: ExpenseRequestService;
  let w: RemainingWorld;
  let otherCaseId: string;

  const sendDispatcher = { dispatch: async (tenantId: string, _userId: string, input: { clientId: string; caseId?: string; refId: string }) => {
    const dedupeKey = `EXPENSE_REQUEST:ExpenseRequest:${input.refId}:1`;
    const existing = await db.clientNotification.findFirst({ where: { tenantId, dedupeKey } });
    if (existing) return { status: "skipped" as const, notificationId: existing.id, dedupeKey };
    const row = await db.clientNotification.create({ data: {
      tenantId, clientId: input.clientId, caseId: input.caseId, channel: "EMAIL", type: "MASRAF_ISTEK", subject: "Synthetic", body: "Synthetic",
      status: "SENT", sentById: w.adminId, dedupeKey,
    } });
    return { status: "sent" as const, notificationId: row.id, dedupeKey };
  } };

  const put = (id: string, body: object, actor = w.adminId) => request(taskApp.getHttpServer()).put(`/tasks/${id}`).set("x-test-user-id", actor).send(body);
  const createTask = async (body: Record<string, unknown>) => {
    const res = await request(taskApp.getHttpServer()).post("/tasks").set("x-test-user-id", w.adminId).send(body);
    expect(res.status).toBe(201);
    return res.body.id as string;
  };
  const expense = (path: string, body: object = {}) => request(expenseApp.getHttpServer()).post(path).set("x-test-user-id", w.adminId).send(body);
  const pay = (amount: number, key: string) => expense(`/expense-requests/${w.expenseRequestId}/payment`, {
    idempotencyKey: `synthetic-${key}-${w.suffix}`, amount, paymentDate: "2026-01-05T10:00:00.000Z", method: "BANK_TRANSFER", reference: "SYNTHETIC-REF",
  });
  const followupKey = () => `EXPENSE_SENT_FOLLOWUP:${w.expenseRequestId}`;
  const taskRow = (id: string) => db.task.findUniqueOrThrow({ where: { id } });
  const history = (id: string) => db.taskHistoryEvent.findMany({ where: { tenantId: w.tenantId, taskId: id }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  /** Görevin kalıcı izi: satır (bütün alanlar), geçmiş satırları ve denetim kaydı sayısı. */
  const trace = async (id: string) => ({
    row: await taskRow(id),
    history: await history(id),
    audits: await db.auditLog.count({ where: { tenantId: w.tenantId, entityType: "TASK", entityId: id } }),
  });
  /** Ret: kararlı kod + görevin kalıcı izi bayt bayt aynı. */
  const expectLocked = async (id: string, body: object) => {
    const before = await trace(id);
    const res = await put(id, body);
    expect([res.status, res.body.code]).toEqual([409, LOCKED]);
    expect(await trace(id)).toEqual(before);
  };
  /** Gerçek ilk gönderim → "Masraf Takibi" görevi (yalnız üretici anahtarıyla bağlı; `taskId` yazılmaz). */
  const realFollowup = async () => {
    const sent = await expense(`/expense-requests/${w.expenseRequestId}/send-email`);
    expect([sent.status, sent.body.success, sent.body.newlySent]).toEqual([201, true, true]);
    const task = await db.task.findUniqueOrThrow({ where: { dedupeKey: followupKey() } });
    expect((await db.expenseRequest.findUniqueOrThrow({ where: { id: w.expenseRequestId } })).taskId).toBeNull();
    return task.id;
  };
  /** Gerçek gönderim + vadesi geçmiş talepte gerçek gecikme komutu → A (anahtar) ve B (anahtar + `taskId`). */
  const realOverdue = async () => {
    const a = await realFollowup();
    await db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: { dueDate: new Date(Date.now() - DAY) } });
    const marked = await expense(`/expense-requests/${w.expenseRequestId}/create-overdue-task`);
    expect(marked.status).toBe(201);
    const b = marked.body.id as string;
    expect((await db.expenseRequest.findUniqueOrThrow({ where: { id: w.expenseRequestId } })).taskId).toBe(b);
    return { a, b };
  };
  const expectClosedByPayment = async (id: string) => {
    const task = await taskRow(id);
    expect({ caseId: task.caseId, status: task.status, resolutionType: task.resolutionType }).toEqual({ caseId: w.caseId, status: "COMPLETED", resolutionType: "AUTO_SYSTEM" });
    expect((await history(id)).filter(event => event.eventType === "STATUS_CHANGED").map(event => [event.actorType, event.toValue, event.details]))
      .toEqual([["SYSTEM", "COMPLETED", { producer: "EXPENSE_PAYMENT" }]]);
  };

  beforeAll(async () => {
    db = new PrismaService({ datasources: { db: { url } } });
    await db.$connect();
    taskFlag.off();
    caseFlag.off();
    taskApp = await buildScopeApp(() => db, [TaskModule]);

    class Identity implements CanActivate {
      async canActivate(context: ExecutionContext) {
        const req = context.switchToHttp().getRequest();
        const user = await db.user.findUnique({ where: { id: String(req.headers["x-test-user-id"] ?? "") } });
        if (!user?.isActive) throw new UnauthorizedException();
        req.user = user; return true;
      }
    }
    const writer = new AccountingJournalWriterService(db);
    const settlementRead = new ClientSettlementReadService(db);
    const notification = new ExpenseNotificationService(db, {} as never, { get: () => undefined } as never, sendDispatcher as never,
      undefined, new WorkScopePermissionService(db, new AuditService(db)));
    requests = new ExpenseRequestService(db, new CaseBalanceService(db, writer), {} as never,
      notification, { dispatch: jest.fn().mockResolvedValue({ status: "sent" }) } as never,
      { getOfficeIdentity: jest.fn().mockResolvedValue({ name: "Synthetic Office" }) } as never, writer,
      undefined, new WorkScopePermissionService(db, new AuditService(db)));
    const module = await Test.createTestingModule({ controllers: [ExpenseRequestController], providers: [
      { provide: ExpenseRequestService, useValue: requests },
      { provide: ExpenseNotificationService, useValue: notification },
      { provide: ExpenseGateService, useValue: new ExpenseGateService(db, settlementRead) },
      ...[ExpenseViewService, ExpenseCalculatorService].map(provide => ({ provide, useValue: {} })),
    ] }).overrideGuard(AuthGuard("jwt")).useValue(new Identity())
      .overrideGuard(CpeRequiredGuard).useValue({ canActivate: () => true }).compile();
    expenseApp = module.createNestApplication();
    await expenseApp.listen(0, "127.0.0.1");
  });
  beforeEach(async () => {
    w = await createRemainingWorld(db);
    await grantWorldFinance(db, w, w.adminId); // masraf gönderimi, ödemesi ve bağlı görev müvekkilin mali iznini ister (soru 17-B)
    await allowCaseTaskCreate(db, w.tenantId, w.adminId); // soru 5: burada izin değil, sınanan öteki kural ölçülür
    // F07 K1: masraf e-postası yalnız büronun kendi varsayılan hesabıyla gider.
    await db.office.create({ data: { tenantId: w.tenantId, name: "Synthetic Office",
      bankAccounts: { create: { bankName: "Synthetic Bank", iban: "TR000000000000000000000000", accountName: "Synthetic Office", isDefault: true } } } });
    // Gönderim ön kapısı dosyaya bağlı avukat ve talep kalemi ister.
    const lawyer = await db.lawyer.findFirstOrThrow({ where: { tenantId: w.tenantId, userId: w.adminId } });
    await db.caseLawyer.create({ data: { caseId: w.caseId, lawyerId: lawyer.id } });
    await db.expenseRequestItem.create({ data: {
      expenseRequestId: w.expenseRequestId, itemCode: "SYNTHETIC_ITEM", label: "Sentetik kalem", suggestedAmount: D(1000), finalAmount: D(1000),
    } });
    otherCaseId = (await db.case.create({ data: { tenantId: w.tenantId, type: "GENERAL_EXECUTION", fileNumber: `B11-OTHER-${w.suffix}` } })).id;
  });
  afterEach(async () => {
    await db.clientNotification.deleteMany({ where: { tenantId: w.tenantId } }).catch(() => undefined);
    await cleanupRemainingWorld(db, w);
  });
  afterAll(async () => {
    taskFlag.restore();
    caseFlag.restore();
    await taskApp?.close();
    await expenseApp?.close();
    await db?.$disconnect();
  });

  describe("bağsız görev ve dosya bağı değişmeyen düzenleme serbesttir", () => {
    it("masrafa bağlı olmayan elle görev başka dosyaya taşınır ve bağı kaldırılır; her değişiklik geçmişe yazılır", async () => {
      const id = await createTask({ title: `B11 elle görev ${w.suffix}`, caseId: w.caseId });
      const moved = await put(id, { caseId: otherCaseId });
      expect(moved.status).toBe(200);
      expect((await taskRow(id)).caseId).toBe(otherCaseId);
      const removed = await put(id, { caseId: null });
      expect(removed.status).toBe(200);
      expect((await taskRow(id)).caseId).toBeNull();
      expect((await history(id)).filter(event => event.eventType === "CASE_LINK_CHANGED").map(event => [event.fromValue, event.toValue]))
        .toEqual([[w.caseId, otherCaseId], [otherCaseId, null]]);
    });

    it("bağlı görev: aynı dosya kimliğini geri gönderen ya da dosya alanını hiç göndermeyen düzenleme geçer", async () => {
      const { b } = await realOverdue();
      const same = await put(b, { caseId: w.caseId, priority: "URGENT", title: `B11 yeni başlık ${w.suffix}` });
      expect(same.status).toBe(200);
      const withoutCase = await put(b, { status: "IN_PROGRESS" });
      expect(withoutCase.status).toBe(200);
      const row = await taskRow(b);
      expect({ caseId: row.caseId, priority: row.priority, status: row.status }).toEqual({ caseId: w.caseId, priority: "URGENT", status: "IN_PROGRESS" });
      expect((await history(b)).some(event => event.eventType === "CASE_LINK_CHANGED")).toBe(false);
    });

    it("masraf bağı kaldırılmış görev yeniden taşınabilir (koruma göreve değil bağa bağlıdır)", async () => {
      const id = await createTask({ title: `B11 eski bağ ${w.suffix}`, caseId: w.caseId });
      await db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: { taskId: id } });
      await expectLocked(id, { caseId: otherCaseId });
      await db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: { taskId: null } });
      expect((await put(id, { caseId: otherCaseId })).status).toBe(200);
      expect((await taskRow(id)).caseId).toBe(otherCaseId);
    });
  });

  describe("masraf talebine bağlı görevin dosya bağı değiştirilemez ve kaldırılamaz (409, hiçbir yazım yok)", () => {
    it("`taskId` ile bağlı gerçek gecikme görevi taşınamaz; ardından tam ödeme geçer ve görevler kapanır", async () => {
      const { a, b } = await realOverdue();
      await expectLocked(b, { caseId: otherCaseId });
      // Başka alanlarla birlikte gönderilen taşıma da bütünüyle reddedilir (kısmi yazım yok).
      await expectLocked(b, { caseId: otherCaseId, priority: "URGENT", status: "IN_PROGRESS", title: `B11 taşıma ${w.suffix}` });

      const paid = await pay(1000, "after-refused-move");
      expect([paid.status, paid.body.status]).toEqual([201, "PAID"]);
      await expectClosedByPayment(a);
      await expectClosedByPayment(b);
    });

    it("yalnız üretici anahtarıyla bağlı gerçek takip görevi (`taskId` yok) taşınamaz; tam ödemede kapanır", async () => {
      const a = await realFollowup();
      await expectLocked(a, { caseId: otherCaseId });
      const paid = await pay(1000, "followup-only");
      expect([paid.status, paid.body.status]).toEqual([201, "PAID"]);
      await expectClosedByPayment(a);
    });

    it("gerçek gönderim hatası görevi (EXPENSE_EMAIL_NOT_SENT) taşınamaz", async () => {
      await requests.recordOpeningExpenseEmailNotSent(w.tenantId, w.expenseRequestId);
      const task = await db.task.findUniqueOrThrow({ where: { dedupeKey: `EXPENSE_EMAIL_NOT_SENT:${w.expenseRequestId}` } });
      await expectLocked(task.id, { caseId: otherCaseId });
    });

    it.each(["EXPENSE_SENT_FOLLOWUP:<talep>", "EXPENSE_OVERDUE:<talep>:1", "EXPENSE_EMAIL_NOT_SENT:<talep>"])(
      "geçmiş kaydı olmayan, yalnız %s anahtarını taşıyan eski görev taşınamaz", async pattern => {
        const task = await db.task.create({ data: {
          tenantId: w.tenantId, caseId: w.caseId, title: "Sentetik görev", status: "PENDING", createdById: w.adminId,
          dedupeKey: pattern.replace("<talep>", w.expenseRequestId),
        } });
        await expectLocked(task.id, { caseId: otherCaseId });
      });

    it("anahtarsız, yalnız `taskId` ile bağlı elle görev taşınamaz", async () => {
      const id = await createTask({ title: `B11 yalnız taskId ${w.suffix}`, caseId: w.caseId });
      await db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: { taskId: id } });
      await expectLocked(id, { caseId: otherCaseId });
    });

    it("dosya bağını kaldırma (caseId boş) da reddedilir: `taskId` bağı ve yalnız anahtar bağı", async () => {
      const { a, b } = await realOverdue();
      await expectLocked(b, { caseId: null });
      await expectLocked(a, { caseId: null });
    });

    it("kapalı bağlı görev de taşınamaz: tam ödemeyle kapanan ve kullanıcının tamamladığı görev", async () => {
      const { a, b } = await realOverdue();
      expect((await put(b, { status: "COMPLETED" })).status).toBe(200);
      expect((await taskRow(b)).resolutionType).toBe("MANUAL");
      await expectLocked(b, { caseId: otherCaseId });
      expect((await pay(1000, "closed")).status).toBe(201);
      await expectClosedByPayment(a);
      await expectLocked(a, { caseId: otherCaseId });
      await expectLocked(a, { caseId: null });
    });

    it("başka büronun görev kimliği 404 kalır (bağ bilgisi sızmaz)", async () => {
      const foreign = await db.task.create({ data: { tenantId: w.foreignTenantId, title: "Sentetik yabancı görev", createdById: w.foreignAdminId } });
      try {
        const res = await put(foreign.id, { caseId: otherCaseId });
        expect(res.status).toBe(404);
        expect(JSON.stringify(res.body)).not.toContain(LOCKED);
        expect(await db.task.findUniqueOrThrow({ where: { id: foreign.id } })).toEqual(foreign);
      } finally {
        await db.task.deleteMany({ where: { tenantId: w.foreignTenantId } });
      }
    });
  });

  describe("yarış: taşıma ile tam ödeme ayrı bağlantılarda aynı görev satırını bekler", () => {
    /** İlgisiz kilit bekleyişi için danışma kilidi anahtarı: ürün kodunun `hashtext` (int4) anahtar aralığının dışında. */
    const STRANGER_LOCK_KEY = "7301406110001";
    it("taşıma 409 ile sonuçlanır, ödeme mevcut sözleşmeyle geçer; kısmi durum kalmaz", async () => {
      const { a, b } = await realOverdue();
      const holder = new PrismaClient({ datasources: { db: { url } } });
      let release!: () => void;
      const released = new Promise<void>(resolve => { release = resolve; });
      let locked!: () => void;
      const holding = new Promise<void>(resolve => { locked = resolve; });
      let holderPid = 0;
      const hold = holder.$transaction(async tx => {
        holderPid = (await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid;
        await tx.$queryRaw`SELECT "id" FROM "Task" WHERE "id" = ${b} FOR UPDATE`;
        locked();
        await released;
      }, { timeout: 60_000, maxWait: 20_000 });
      // Aynı veritabanında bu testle İLGİSİZ bir kilit bekleyişi: sayım yalnız bu testin kilit zincirini saymalıdır
      // (manifest ileride paralel koşarsa başka dosyanın bekleyen oturumu sayıyı bozmasın).
      const stranger = new PrismaClient({ datasources: { db: { url } } });
      let releaseStranger!: () => void;
      const strangerReleased = new Promise<void>(resolve => { releaseStranger = resolve; });
      let strangerLocked!: () => void;
      const strangerHolding = new Promise<void>(resolve => { strangerLocked = resolve; });
      let strangerPid = 0;
      const strangerHold = stranger.$transaction(async tx => {
        strangerPid = (await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${STRANGER_LOCK_KEY}::bigint)`;
        strangerLocked();
        await strangerReleased;
      }, { timeout: 60_000, maxWait: 20_000 });
      let strangerWait: Promise<unknown> = Promise.resolve();
      /**
       * `rootPid` oturumunun tuttuğu kilidi doğrudan ya da zincirleme (bekleyenin arkasında) bekleyen oturum sayısı.
       * Sayım kilit sahibine bağlıdır: aynı veritabanında başka bir kilidi bekleyen oturumlar sayılmaz.
       */
      const blockedBehind = async (rootPid: number) => Number((await db.$queryRaw<Array<{ n: bigint }>>`
        WITH RECURSIVE waiting AS (
          SELECT pid, pg_blocking_pids(pid) AS blockers FROM pg_stat_activity
          WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0
        ), chain(pid) AS (
          SELECT pid FROM waiting WHERE ${rootPid}::int = ANY(blockers)
          UNION
          SELECT waiting.pid FROM waiting JOIN chain ON chain.pid = ANY(waiting.blockers)
        )
        SELECT count(*) AS n FROM chain`)[0].n);
      const waitFor = async (rootPid: number, expected: number) => {
        let waiting = 0;
        for (let attempt = 0; attempt < 200 && waiting !== expected; attempt += 1) {
          waiting = await blockedBehind(rootPid);
          if (waiting !== expected) await new Promise(resolve => setTimeout(resolve, 50));
        }
        return waiting;
      };
      try {
        await holding;
        await strangerHolding;
        strangerWait = Promise.all([0, 1].map(() => stranger.$transaction(async tx => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(${STRANGER_LOCK_KEY}::bigint)`;
        }, { timeout: 60_000, maxWait: 20_000 })));
        expect(await waitFor(strangerPid, 2)).toBe(2); // ilgisiz iki bekleyiş gerçekten var
        // supertest isteği `then` çağrılınca gönderir. Önce taşıma kuyruğa girer, sonra ödeme.
        const moving = put(b, { caseId: otherCaseId }).then(res => res);
        expect(await waitFor(holderPid, 1)).toBe(1);
        const paying = pay(1000, "race").then(res => res);
        expect(await waitFor(holderPid, 2)).toBe(2);
        expect(await db.expensePayment.count({ where: { expenseRequestId: w.expenseRequestId } })).toBe(0);
        expect((await taskRow(b)).caseId).toBe(w.caseId);

        release();
        await hold;
        const [moved, paid] = await Promise.all([moving, paying]);
        // Sıra hangisi olursa olsun taşıma yazılmaz: önce taşıma → masraf bağı reddi; önce ödeme → "görev değişti" reddi.
        expect(moved.status).toBe(409);
        expect([paid.status, paid.body.status]).toEqual([201, "PAID"]);
      } finally {
        release();
        releaseStranger();
        await hold.catch(() => undefined);
        await strangerHold.catch(() => undefined);
        await strangerWait.catch(() => undefined);
        await holder.$disconnect();
        await stranger.$disconnect();
      }
      expect(await db.expensePayment.count({ where: { expenseRequestId: w.expenseRequestId } })).toBe(1);
      await expectClosedByPayment(a);
      await expectClosedByPayment(b);
      expect((await history(b)).some(event => event.eventType === "CASE_LINK_CHANGED")).toBe(false);
    });
  });
});
