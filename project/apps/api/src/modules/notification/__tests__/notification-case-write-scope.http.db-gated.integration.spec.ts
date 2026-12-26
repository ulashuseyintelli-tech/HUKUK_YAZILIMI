// Dosya modülü grafiği `pdf-poppler`'ı yükleyebilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import * as request from "supertest";
import { buildScopeApp, CASE_NOT_FOUND, CaseKey, createScopeWorld, expectHiddenResponse, scopeFlag, ScopeWorld } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { NotificationModule } from "../notification.module";

/**
 * K-EK-09 (owner 23.12.2026) — tebligat / bildirim kuyruğunun YAZIM uçları (5) dosya kapsamı ister. Rota envanteri kapanışında ölçüldü:
 * dosyayı görmeyen kişi ödeme emri tebligatı, SMS ve e-posta kaydı açabiliyor, tebligatı "teslim edildi" yaparak dosyanın aşamasını
 * değiştirebiliyordu. Gerçek HTTP + tek kullanımlık PostgreSQL. Kapsam dışı = var olmayan = AYNI 404; hiçbir satır değişmez.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Notification write scope requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

type Op = readonly [name: string, method: "post" | "put", path: (id: string) => string, body: object];

describeDb("K-EK-09 — tebligat / bildirim yazım uçları dosya görünüm kapsamı (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  const NOTIFICATION_NOT_FOUND = { statusCode: 404, message: "Notification not found", error: "Not Found" };
  const CASE_OPS: readonly Op[] = [
    ["payment-order", "post", (id) => `/notifications/case/${id}/payment-order`, { tcNo: "SENTETIK", name: "Sentetik Borçlu" }],
    ["sms", "post", (id) => `/notifications/case/${id}/sms`, { phone: "05550000000", message: "sentetik" }],
    ["email", "post", (id) => `/notifications/case/${id}/email`, { email: "alici@example.test", subject: "sentetik", content: "sentetik" }],
  ];
  const DELIVER: Op = ["PUT :id/status", "put", (id) => `/notifications/${id}/status`, { status: "DELIVERED" }];
  const CHECK: Op = ["POST :id/check-status", "post", (id) => `/notifications/${id}/check-status`, {}];
  /** S32 / 45-b: ödeme emri tebligatı ucu kapalıdır; erişim denetimleri (404 / 403) kapanıştan ÖNCE çalışır. */
  const createdStatus = (op: Op) => (op[0] === "payment-order" ? 410 : 201);
  const run = (actor: string, [, method, path, body]: Op, id: string) => request(app.getHttpServer())[method](path(id)).set("x-test-user-id", actor).send(body);
  const queued = (k: CaseKey | null, tenantId?: string) =>
    db.notificationQueue.create({ data: { caseId: k ? w.c[k] : null, tenantId, type: "PAYMENT_ORDER", channel: "E_TEBLIGAT", recipient: `ALICI-${w.suffix}` } });
  const footprint = async () => ({
    queue: await db.notificationQueue.findMany({ where: { OR: [{ tenantId: { in: [w.tA, w.tB] } }, { case: { tenantId: { in: [w.tA, w.tB] } } }] }, orderBy: { id: "asc" } }),
    cases: await db.case.findMany({ where: { tenantId: { in: [w.tA, w.tB] } }, select: { id: true, workflowStage: true, updatedAt: true }, orderBy: { id: "asc" } }),
  });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [NotificationModule]);
    w = await createScopeWorld(db, "tebligat-yazim");
  });

  afterAll(async () => {
    flag.restore();
    await app?.close();
    await w?.cleanup(async (tenants) => void (await db.notificationQueue.deleteMany({ where: { OR: [{ tenantId: { in: tenants } }, { case: { tenantId: { in: tenants } } }] } })));
    await db?.$disconnect();
  });

  it("bayrak KAPALI: ilişkisiz kişinin bugünkü yanıtları değişmez", async () => {
    flag.off();
    for (const op of CASE_OPS) expect([op[0], (await run(w.u.nobody, op, w.c.c6)).status]).toEqual([op[0], createdStatus(op)]);
    const row = await queued("c6");
    expect((await run(w.u.nobody, CHECK, row.id)).body.id).toBe(row.id);
    expect((await run(w.u.nobody, DELIVER, row.id)).body.status).toBe("DELIVERED");
    for (const op of [CHECK, DELIVER]) expect((await run(w.u.nobody, op, w.missing)).body).toEqual(NOTIFICATION_NOT_FOUND);
  });

  it("geçersiz ya da eksik tebligat durumu 400 alır; kayıt ve dosya aşaması değişmez (KI-020)", async () => {
    flag.off();
    const row = await queued("c4");
    const before = await footprint();
    for (const body of [{ status: "TESLIM" }, {}]) {
      expect((await run(w.u.link, ["PUT :id/status", "put", DELIVER[2], body], row.id)).status).toBe(400);
    }
    expect(await footprint()).toEqual(before);
  });

  describe("S32 / 45-b: tebligat uçları dosyanın aşamasını yazmaz", () => {
    const at = async (stage: "SEIZURE" | "WAITING_RESPONSE") => {
      flag.off();
      return (await db.case.update({ where: { id: w.c.c4 }, data: { workflowStage: stage } })).id;
    };
    const lifecycles = () => db.caseLifecycle.count({ where: { caseId: w.c.c4 } });

    it("ödeme emri tebligatı ucu 410 döner: kuyruk kaydı, dosya hareketi ve aşama yazılmaz", async () => {
      const caseId = await at("SEIZURE");
      const before = { ...(await footprint()), lifecycles: await lifecycles() };

      const res = await run(w.u.link, CASE_OPS[0], caseId);

      expect([res.status, res.body.code]).toEqual([410, "NOTIFICATION_PAYMENT_ORDER_CLOSED"]);
      expect(res.body.message).toContain("Bu yoldan ödeme emri tebligatı oluşturulamaz");
      expect({ ...(await footprint()), lifecycles: await lifecycles() }).toEqual(before);
    });

    it("haciz aşamasındaki dosyada tebligat 'teslim edildi' yapılınca durum ve hareket yazılır, aşama GERİ DÖNMEZ", async () => {
      const caseId = await at("SEIZURE");
      const row = await queued("c4");

      const res = await run(w.u.link, ["PUT :id/status", "put", DELIVER[2], { status: "DELIVERED", deliveredAt: "2026-12-01T09:00:00.000Z" }], row.id);

      expect([res.status, res.body.status, res.body.deliveredAt]).toEqual([200, "DELIVERED", "2026-12-01T09:00:00.000Z"]);
      expect((await db.case.findUniqueOrThrow({ where: { id: caseId } })).workflowStage).toBe("SEIZURE");
      expect(await db.caseLifecycle.findFirstOrThrow({ where: { caseId }, orderBy: { createdAt: "desc" } })).toMatchObject({ stage: "SEIZURE", action: "Tebligat teslim edildi" });
    });
  });

  describe("bayrak AÇIK", () => {
    beforeAll(() => flag.on());

    it("kapsam dışı dosya = olmayan dosya = başka büronun dosyası = aynı 404; kayıt açılmaz", async () => {
      const before = await footprint();
      for (const actor of [w.u.nobody, w.u.noView, w.u.admin, w.u.link])
        for (const id of [w.c.c6, w.c.b1, w.missing]) for (const op of CASE_OPS) expectHiddenResponse(await run(actor, op, id), CASE_NOT_FOUND, [w.suffix]);
      expect(await footprint()).toEqual(before);
    });

    it("görünmeyen dosyanın / başka büronun tebligatı = olmayan tebligat; durum ve dosya aşaması değişmez", async () => {
      const rows = [await queued("c6"), await queued("b1"), await queued(null, w.tB)];
      const before = await footprint();
      for (const actor of [w.u.nobody, w.u.admin, w.u.link])
        for (const id of [...rows.map((r) => r.id), w.missing]) for (const op of [DELIVER, CHECK]) expectHiddenResponse(await run(actor, op, id), NOTIFICATION_NOT_FOUND, [w.suffix]);
      expect(await footprint()).toEqual(before);
    });

    it("dosyayı gören açık dört ucu kullanır, kapalı uç ona da 410 döner; dosyasız büro bildirimi mevcut yetkisinde kalır", async () => {
      for (const [, actor, keys] of w.visibility)
        for (const k of keys) {
          for (const op of CASE_OPS) {
            const res = await run(actor, op, w.c[k]);
            expect([op[0], res.status, res.body.caseId]).toEqual([op[0], createdStatus(op), createdStatus(op) === 201 ? w.c[k] : undefined]);
          }
          const row = await queued(k);
          expect((await run(actor, CHECK, row.id)).status).toBe(201);
          expect((await run(actor, DELIVER, row.id)).body).toMatchObject({ id: row.id, status: "DELIVERED" });
        }
      const office = await queued(null, w.tA);
      expect((await run(w.u.nobody, DELIVER, office.id)).body.status).toBe("DELIVERED");
    });

    it("VIEWER yazma reddi kapsamdan ÖNCE: ilişkili, kapsam dışı ve olmayan kimlikte aynı 403", async () => {
      const row = await queued("c4");
      for (const id of [w.c.c4, w.c.c6, w.missing]) for (const op of CASE_OPS) expect((await run(w.u.viewer, op, id)).body.code).toBe("VIEWER_WRITE_DENIED");
      for (const id of [row.id, w.missing]) for (const op of [DELIVER, CHECK]) expect((await run(w.u.viewer, op, id)).body.code).toBe("VIEWER_WRITE_DENIED");
    });
  });
});
