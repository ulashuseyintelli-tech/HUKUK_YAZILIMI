// TaskModule grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import * as request from "supertest";
import { ScopeWorld, buildScopeApp, createScopeWorld, scopeFlag, scopeHttp } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { AddressTaskModule } from "../../address-task/address-task.module";
import { CASE_VIEW_SCOPE_FLAG } from "../../case/case-view-scope";
import { TaskModule } from "../task.module";

/**
 * Owner kararı 27.12.2026, soru 5 (B) — dosyaya bağlı görev açma AYRI, kişi bazında verilen bir izindir.
 *  - İzin yoksa ya da açık ret varsa sunucu 403 verir; yönetici rolü izin yerine geçmez, varsayılan izin yoktur.
 *  - Dosyayı görmek yine şarttır ve ÖNCE aranır; izin hiçbir dosyayı görünür yapmaz.
 *  - Dosyasız görev, bağı değişmeyen görevin düzenlenmesi ve bağın kaldırılması izin istemez.
 *  - Adres görevi ve adres iş akışı da insan komutuyla dosyaya görev açar; aynı izni ister.
 * Gerçek HTTP + tek kullanımlık PostgreSQL.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Case task create permission spec requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

const REFUSED = {
  code: "CASE_TASK_CREATE_NOT_ALLOWED",
  message: "Dosyaya bağlı görev açma izniniz yok. Bu izni büro yöneticisi kişi kartınızdan verir.",
} as const;
const INVALID_CASE = "Geçersiz dosya: aynı ofise ait bir dosya değil.";

describeDb("dosyaya bağlı görev açma izni (owner kararı 27.12.2026, soru 5)", () => {
  jest.setTimeout(300_000);
  const caseFlag = scopeFlag(CASE_VIEW_SCOPE_FLAG);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const http = scopeHttp(() => app);
  const put = (actor: string, path: string, body: object) => request(app.getHttpServer()).put(path).set("x-test-user-id", actor).send(body);
  const permission = (effect: "ALLOW" | "DENY" | null) => effect
    ? http.post(w.u.admin, "/office/view-all-permissions", { personType: "lawyer", personId: w.lawyer.link, key: "office.case_tasks.create", effect })
    : http.post(w.u.admin, "/office/view-all-permissions/revoke", { personType: "lawyer", personId: w.lawyer.link, key: "office.case_tasks.create" });
  const count = (title: string) => db.task.count({ where: { tenantId: w.tA, title } });
  const refusal = (res: request.Response) => [res.status, { code: res.body.code, message: res.body.message }];

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [TaskModule, AddressTaskModule]);
    w = await createScopeWorld(db, "r06c5");
    caseFlag.on();
  });

  afterAll(async () => {
    caseFlag.restore();
    await app?.close();
    await w?.cleanup(async (tenants) => {
      await db.taskHistoryEvent.deleteMany({ where: { tenantId: { in: tenants } } });
      await db.task.deleteMany({ where: { tenantId: { in: tenants } } });
    });
    await db.$disconnect();
  });

  beforeEach(async () => {
    await db.permissionGrant.deleteMany({ where: { tenantId: w.tA, permissionKey: "office.case_tasks.create" } });
  });

  it("izin yokken dosyayı gören avukat dosyaya görev açamaz: 403, nedeni yazılı, satır yok", async () => {
    const res = await http.post(w.u.link, "/tasks", { title: "izinsiz", caseId: w.c.c4 });
    expect(refusal(res)).toEqual([403, REFUSED]);
    expect(await count("izinsiz")).toBe(0);
  });

  it("yönetici rolü ve büro geneli dosya görme izni bu iznin yerine geçmez", async () => {
    await db.caseLawyer.create({
      data: { caseId: w.c.c1, lawyerId: (await db.lawyer.create({ data: { tenantId: w.tA, userId: w.u.admin, name: "Yön", surname: "P3", isActive: true } })).id },
    });
    expect(refusal(await http.post(w.u.admin, "/tasks", { title: "yonetici", caseId: w.c.c1 }))).toEqual([403, REFUSED]);
    expect(refusal(await http.post(w.u.allow, "/tasks", { title: "genel", caseId: w.c.c6 }))).toEqual([403, REFUSED]);
    expect(await count("yonetici") + await count("genel")).toBe(0);
  });

  it("yönetici kişiye izin verir, kişi görevi açar; geri alınca ve açık rette yeniden 403", async () => {
    expect((await permission("ALLOW")).status).toBe(201);
    const created = await http.post(w.u.link, "/tasks", { title: "izinli", caseId: w.c.c4 });
    expect([created.status, created.body.caseId]).toEqual([201, w.c.c4]);
    expect((await permission(null)).body.revoked).toBe(1);
    expect(refusal(await http.post(w.u.link, "/tasks", { title: "geri-alindi", caseId: w.c.c4 }))).toEqual([403, REFUSED]);
    expect((await permission("DENY")).status).toBe(201);
    expect(refusal(await http.post(w.u.link, "/tasks", { title: "acik-ret", caseId: w.c.c4 }))).toEqual([403, REFUSED]);
    expect(await count("geri-alindi") + await count("acik-ret")).toBe(0);
  });

  it("izni yalnız yönetici verir; kişi kendine veremez", async () => {
    const res = await http.post(w.u.link, "/office/view-all-permissions", { personType: "lawyer", personId: w.lawyer.link, key: "office.case_tasks.create", effect: "ALLOW" });
    expect([res.status, res.body.code]).toEqual([403, "WORK_SCOPE_ADMIN_REQUIRED"]);
    expect(await db.permissionGrant.count({ where: { tenantId: w.tA, permissionKey: "office.case_tasks.create" } })).toBe(0);
  });

  it("izin görünümü genişletmez: görülmeyen dosya izinliyken de var olmayan dosyayla aynı 400; liste değişmez", async () => {
    expect((await permission("ALLOW")).status).toBe(201);
    const hidden = await http.post(w.u.link, "/tasks", { title: "gizli", caseId: w.c.c6 });
    const missing = await http.post(w.u.link, "/tasks", { title: "gizli", caseId: w.missing });
    expect([hidden.status, hidden.body.message]).toEqual([400, INVALID_CASE]);
    expect(hidden.body).toEqual(missing.body);
    expect((await http.get(w.u.link, `/tasks?caseId=${w.c.c6}`)).body.meta.total).toBe(0);
  });

  it("izinsiz kişi görmediği dosyanın varlığını ret nedeninden öğrenemez", async () => {
    const hidden = await http.post(w.u.link, "/tasks", { title: "gizli", caseId: w.c.c6 });
    const missing = await http.post(w.u.link, "/tasks", { title: "gizli", caseId: w.missing });
    expect(hidden.status).toBe(400);
    expect(hidden.body).toEqual(missing.body);
  });

  it("dosyasız görev izin istemez; sonradan dosyaya bağlamak ister", async () => {
    const free = await http.post(w.u.link, "/tasks", { title: "dosyasiz" });
    expect(free.status).toBe(201);
    expect(refusal(await put(w.u.link, `/tasks/${free.body.id}`, { caseId: w.c.c4 }))).toEqual([403, REFUSED]);
    expect((await db.task.findUniqueOrThrow({ where: { id: free.body.id } })).caseId).toBeNull();
    await permission("ALLOW");
    expect((await put(w.u.link, `/tasks/${free.body.id}`, { caseId: w.c.c4 })).status).toBe(200);
  });

  it("dosyaya bağlı mevcut görevin düzenlenmesi, tamamlanması ve bağının kaldırılması izin istemez", async () => {
    const task = await db.task.create({ data: { tenantId: w.tA, title: "mevcut", caseId: w.c.c4, createdById: w.u.link } });
    expect((await put(w.u.link, `/tasks/${task.id}`, { caseId: w.c.c4, priority: "HIGH" })).status).toBe(200);
    expect((await put(w.u.link, `/tasks/${task.id}`, { status: "COMPLETED" })).status).toBe(200);
    expect((await put(w.u.link, `/tasks/${task.id}`, { caseId: null })).status).toBe(200);
  });

  it("adres görevi açmak ve adres iş akışını başlatmak da aynı izni ister; görülmeyen dosya önce 404 alır", async () => {
    const create = (caseId: string) => http.post(w.u.link, "/address-tasks/create", { caseId, debtorId: "yok-borclu", taskType: "MANUAL_CLIENT_FOLLOWUP" });
    const start = (caseId: string) => http.post(w.u.link, `/address-tasks/case/${caseId}/trigger-address-workflow`);
    expect(refusal(await create(w.c.c4))).toEqual([403, REFUSED]);
    expect(refusal(await start(w.c.c4))).toEqual([403, REFUSED]);
    expect([(await create(w.c.c6)).status, (await start(w.c.c6)).status]).toEqual([404, 404]);
    await permission("ALLOW");
    expect((await create(w.c.c4)).status).toBe(400); // izin geçildi; borçlu bu dosyanın değil
    expect((await start(w.c.c4)).status).toBe(200);
  });

  it("GET /office/view-scope kişinin kendi iznini söyler", async () => {
    const own = async () => (await http.get(w.u.link, "/office/view-scope")).body.caseTaskCreate;
    expect(await own()).toEqual({ resolution: "NONE", allowed: false });
    await permission("ALLOW");
    expect(await own()).toEqual({ resolution: "ALLOW", allowed: true });
    await permission("DENY");
    expect(await own()).toEqual({ resolution: "DENY", allowed: false });
  });

  it("izin görev açılırken geri alınırsa sıra bozulmaz: kişi kilidi bekleyen geri alma, süren kayıttan sonra işler", async () => {
    await permission("ALLOW");
    const [created, revoked] = await Promise.all([
      http.post(w.u.link, "/tasks", { title: "yaris", caseId: w.c.c4 }),
      permission(null),
    ]);
    expect(revoked.status).toBe(201);
    expect([201, 403]).toContain(created.status);
    expect(await count("yaris")).toBe(created.status === 201 ? 1 : 0);
    expect((await http.post(w.u.link, "/tasks", { title: "yaris-sonra", caseId: w.c.c4 })).status).toBe(403);
  });
});
