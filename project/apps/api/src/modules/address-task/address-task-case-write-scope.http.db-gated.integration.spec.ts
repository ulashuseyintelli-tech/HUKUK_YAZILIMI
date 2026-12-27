// Dosya modülü grafiği `pdf-poppler`'ı yükleyebilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { allowCaseTaskCreate } from "../../../test/case-task-permission";
import { A_CASE_KEYS, buildScopeApp, CASE_NOT_FOUND, CaseKey, createScopeWorld, expectHiddenResponse, scopeFlag, scopeHttp, ScopeWorld } from "../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../test/test-db-env";
import { AddressTaskModule } from "./address-task.module";

/**
 * K-EK-09 (owner 23.12.2026): adres görevi YAZIM uçları (8) dosya kapsamı ister. Oluşturmada dosya gövdeden; iş akışı ve "adres
 * geldi" bildiriminde yoldan; durum / tamamlama / iptal / başarısız / "zaten aldık" uçlarında GÖREVDEN çözülür. Gerçek HTTP +
 * tek kullanımlık PostgreSQL. Kapsam dışı = var olmayan = AYNI 404; görev, hatırlatma ve denetim satırı değişmez.
 * Dünyadaki dosyaların müvekkili yoktur: iş akışı hiçbir bildirim göndermez.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Address task write scope requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

type Op = readonly [name: string, path: (id: string) => string, body: object];

describeDb("K-EK-09 — adres görevi yazım uçları dosya görünüm kapsamı (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  const http = scopeHttp(() => app);
  const debtor = {} as Record<CaseKey, string>;
  const ROOT = "/address-tasks";
  const TASK_NOT_FOUND = { statusCode: 404, message: "Adres görevi bulunamadı", error: "Not Found" };
  const TASK_OPS: readonly Op[] = [
    ["status", (id) => `${ROOT}/${id}/status`, { status: "IN_PROGRESS" }],
    ["complete", (id) => `${ROOT}/${id}/complete`, { resultType: "POSITIVE" }],
    ["cancel", (id) => `${ROOT}/${id}/cancel`, { reason: "MANUAL_CANCEL" }],
    ["fail", (id) => `${ROOT}/${id}/fail`, { reason: "SYSTEM_ERROR" }],
    ["confirm-received", (id) => `${ROOT}/${id}/confirm-received`, {}],
  ];
  const keyOf = (caseId: string) => (Object.keys(w.c) as CaseKey[]).find((k) => w.c[k] === caseId);
  const create = (actor: string, caseId: unknown, body: object = {}) =>
    http.post(actor, `${ROOT}/create`, { caseId, debtorId: debtor[keyOf(caseId as string) ?? "c4"], taskType: "MANUAL_CLIENT_FOLLOWUP", ...body });
  const workflow = (actor: string, caseId: string) => http.post(actor, `${ROOT}/case/${caseId}/trigger-address-workflow`);
  const received = (actor: string, caseId: string) => http.post(actor, `${ROOT}/case/${caseId}/debtor/${debtor[keyOf(caseId) ?? "c4"]}/address-received`, { source: "MANUAL_ENTRY" });
  const task = (k: CaseKey, extra: object = {}) =>
    db.addressTask.create({ data: { tenantId: k === "b1" ? w.tB : w.tA, caseId: w.c[k], debtorId: debtor[k], taskType: "CLIENT_REQUEST_DEBTOR_ADDRESSES", status: "PENDING", title: `GOREV-${k}-${w.suffix}`, ...extra } as never });
  const footprint = async () => {
    const where = { tenantId: { in: [w.tA, w.tB] } };
    return { tasks: await db.addressTask.findMany({ where, orderBy: { id: "asc" } }), audits: await db.addressAuditLog.count({ where }) };
  };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AddressTaskModule]);
    w = await createScopeWorld(db, "adrgorev");
    await allowCaseTaskCreate(db, w.tA, ...Object.values(w.u)); // soru 5: burada izin değil, sınanan öteki kural ölçülür
    for (const k of [...A_CASE_KEYS, "b1"] as CaseKey[]) {
      debtor[k] = (await db.debtor.create({ data: { tenantId: k === "b1" ? w.tB : w.tA, type: "COMPANY", name: `BORCLU-${k}-${w.suffix}` } as never })).id;
      await db.caseDebtor.create({ data: { caseId: w.c[k], debtorId: debtor[k] } as never });
    }
  });

  afterAll(async () => {
    flag.restore();
    await app?.close();
    await w?.cleanup(async (tenants) => {
      const where = { tenantId: { in: tenants } };
      await db.addressAuditLog.deleteMany({ where }).catch(() => undefined);
      await db.addressTask.deleteMany({ where }).catch(() => undefined);
      await db.caseDebtor.deleteMany({ where: { case: where } }).catch(() => undefined);
      await db.debtor.deleteMany({ where }).catch(() => undefined);
    });
    await db?.$disconnect();
  });

  it("bayrak KAPALI (varsayılan): ilişkisiz kişi C6'da görev açar, iş akışı başlatır, görevleri değiştirir; olmayan dosya / görev bugünkü 404'ünü alır", async () => {
    flag.off();
    const opened = await create(w.u.nobody, w.c.c6);
    expect([opened.status, opened.body.created, opened.body.task.caseId]).toEqual([201, true, w.c.c6]);
    expect((await workflow(w.u.nobody, w.c.c6)).body).toMatchObject({ tasksCreated: 1, debtorsProcessed: 1, notificationSent: false });
    expect((await received(w.u.nobody, w.c.c6)).body).toEqual({ tasksCompleted: 1, tasksCancelled: 0 });
    for (const op of TASK_OPS) expect([op[0], (await http.post(w.u.nobody, op[1]((await task("c6")).id), op[2])).status]).toEqual([op[0], 200]);
    expect((await create(w.u.nobody, w.missing)).status).toBe(404);
    expect((await workflow(w.u.nobody, w.missing)).status).toBe(404);
    expect((await received(w.u.nobody, w.missing)).body).toEqual({ tasksCompleted: 0, tasksCancelled: 0 }); // bugün: olmayan dosyada sessiz sıfır
    for (const op of TASK_OPS) expect([op[0], (await http.post(w.u.nobody, op[1](w.missing), op[2])).body.message]).toEqual([op[0], `Adres görevi bulunamadı: ${w.missing}`]);
  });

  describe("bayrak AÇIK — yazım dosya kapsamı ister", () => {
    beforeAll(() => flag.on());

    it("dosya kimlikli 3 uç: kapsam dışı dosya = olmayan dosya = başka büronun dosyası = aynı 404; görev ve denetim satırı oluşmaz", async () => {
      await task("c6"); // "adres geldi" bildirimi bu görevi kapatabilirdi
      await task("c6", { taskType: "CLIENT_REMIND_DEBTOR_ADDRESSES" });
      const before = await footprint();
      const targets: Array<[string, string]> = [w.u.nobody, w.u.link, w.u.deny, w.u.noView, w.u.admin, w.v.allow].map((actor) => [actor, w.c.c6]);
      targets.push([w.u.link, w.c.b1], [w.u.allow, w.c.b1], [w.u.allow, w.missing]);
      for (const [actor, caseId] of targets) {
        for (const send of [create, workflow, received]) expectHiddenResponse(await send(actor, caseId), CASE_NOT_FOUND, [w.c.c6, w.c.b1, "BORCLU-", w.fileNo("c6")]);
      }
      for (const caseId of [undefined, null, "", { not: "" }, [w.c.c4]]) expectHiddenResponse(await create(w.u.link, caseId), CASE_NOT_FOUND, [w.c.c4]);
      expect(await footprint()).toEqual(before);
    });

    it("görev kimlikli 5 uç: görünmeyen dosyanın / başka büronun / uyuşmaz satırın görevi = olmayan görev = aynı 404; hiçbir satır değişmez", async () => {
      const hidden = await task("c6");
      const foreign = await task("b1");
      const mismatch = await task("b1", { tenantId: w.tA }); // satır büro A'da, dosya büro B'de
      const before = await footprint();
      const targets: Array<[string, string]> = [w.u.nobody, w.u.link, w.u.deny, w.u.noView, w.u.admin, w.v.allow].map((actor) => [actor, hidden.id]);
      targets.push([w.u.link, foreign.id], [w.u.link, mismatch.id], [w.u.allow, mismatch.id], [w.v.allow, mismatch.id], [w.u.allow, w.missing]);
      for (const [actor, id] of targets) for (const op of TASK_OPS) expectHiddenResponse(await http.post(actor, op[1](id), op[2]), TASK_NOT_FOUND, [w.c.c6, w.c.b1, "GOREV-", id]);
      expect(await footprint()).toEqual(before);
    });

    it("dosyayı gören bütün uçları kullanır; yazım aynı dosyada kalır (Dosya Sorumlusu / oluşturan / CaseLawyer / CaseStaff / DENY + ilişki / büro geneli izin)", async () => {
      for (const [actor, k] of [[w.u.resp, "c1"], [w.u.creator, "c3"], [w.u.link, "c4"], [w.u.staff, "c5"], [w.u.deny, "c4"], [w.u.allow, "c6"]] as Array<[string, CaseKey]>) {
        const others = await db.addressTask.count({ where: { tenantId: w.tA, caseId: { not: w.c[k] } } });
        const opened = await create(actor, w.c[k], { scopeKey: `anahtar-${actor}` });
        expect([k, opened.status, opened.body.task?.caseId]).toEqual([k, 201, w.c[k]]);
        expect([k, (await workflow(actor, w.c[k])).status]).toEqual([k, 200]);
        expect([k, (await received(actor, w.c[k])).status]).toEqual([k, 200]);
        for (const op of TASK_OPS) {
          const row = await task(k);
          const res = await http.post(actor, op[1](row.id), op[2]);
          expect([k, op[0], res.status, res.body.task?.caseId]).toEqual([k, op[0], 200, w.c[k]]);
          expect((await db.addressTask.findUniqueOrThrow({ where: { id: row.id } })).status).not.toBe("PENDING");
        }
        expect(await db.addressTask.count({ where: { tenantId: w.tA, caseId: { not: w.c[k] } } })).toBe(others);
      }
    });

    it("mevcut kurallar korunur: gövdedeki yabancı büro 403, dosyanın borçlusu olmayan 400", async () => {
      expect((await create(w.u.link, w.c.c4, { tenantId: w.tB })).status).toBe(403);
      expect((await create(w.u.link, w.c.c4, { debtorId: debtor.c5 })).body.message).toBe("Borçlu bu takibe ait değil");
    });

    it("VIEWER yazma reddi kapsamdan ÖNCE: ilişkili dosyada, kapsam dışında ve olmayan kimlikte aynı 403", async () => {
      const [own, hidden] = [await task("c4"), await task("c6")];
      const before = await footprint();
      for (const caseId of [w.c.c4, w.c.c6, w.missing]) for (const send of [create, workflow, received]) expect((await send(w.u.viewer, caseId)).body.code).toBe("VIEWER_WRITE_DENIED");
      for (const id of [own.id, hidden.id, w.missing]) for (const op of TASK_OPS) expect((await http.post(w.u.viewer, op[1](id), op[2])).body.code).toBe("VIEWER_WRITE_DENIED");
      expect(await footprint()).toEqual(before);
    });
  });
});
