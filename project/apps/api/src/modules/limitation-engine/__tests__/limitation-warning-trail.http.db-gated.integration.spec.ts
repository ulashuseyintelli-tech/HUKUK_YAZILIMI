// Dosya modülü grafiği `pdf-poppler`'ı yükleyebilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({ convert: async () => { throw new Error("pdf-poppler is stubbed in unit tests"); } }));

import { randomUUID } from "node:crypto";
import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { buildScopeApp, createScopeWorld, scopeFlag, scopeHttp, ScopeWorld } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { LimitationEngineModule } from "../limitation-engine.module";

/**
 * R06 / S30 — zamanaşımı uyarısının oluşması, gösterilmesi ve avukatın "gördüm" işlemi AYRI kayıttır; hiçbiri risk kabulü
 * (`ackAction`) ya da görev tamamlama değildir; "gördüm" yoksa takip görevi açılır. Gerçek HTTP + tek kullanımlık PostgreSQL.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Limitation warning trail requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("R06 / S30 — zamanaşımı uyarısının izi (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  const http = scopeHttp(() => app);
  const EXPIRED = { caseType: "KAMBIYO", instrumentType: "CEK", startDate: "2010-01-15" };

  const create = (actor: string, warningId: string, body: object = EXPIRED) => http.post(actor, "/limitation-engine/warnings", { warningId, ...body });
  const event = (actor: string, warningId: string, name: string, caseId?: string) => http.post(actor, `/limitation-engine/warnings/${warningId}/events`, { event: name, caseId });
  const link = (actor: string, caseId: string, ...warningIds: string[]) => http.post(actor, `/limitation-engine/cases/${caseId}/warnings`, { warningIds });
  const list = async (actor: string, caseId: string) => (await http.get(actor, `/limitation-engine/cases/${caseId}/warnings`)).body;
  const rows = async (warningId: string) =>
    (await db.limitationRiskLog.findMany({ where: { metadata: { path: ["warningId"], equals: warningId } }, orderBy: { createdAt: "asc" } }));
  const trail = async (warningId: string) => (await rows(warningId)).map((row) => [(row.metadata as { event: string }).event, row.userId, row.caseId]);
  const tasks = (caseId: string) => db.task.findMany({ where: { tenantId: w.tA, caseId } });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    flag.on();
    app = await buildScopeApp(() => db, [LimitationEngineModule]);
    w = await createScopeWorld(db, "zamanasimi");
  });
  afterEach(async () => {
    const where = { tenantId: { in: [w.tA, w.tB] } };
    await db.limitationRiskLog.deleteMany({ where });
    await db.taskHistoryEvent.deleteMany({ where });
    await db.task.deleteMany({ where });
  });
  afterAll(async () => {
    flag.restore();
    await app?.close();
    await w?.cleanup();
    await db?.$disconnect();
  });

  it("üç olay ayrı satırdır, yinelenen olay satır üretmez, hiçbir satır risk kabulü taşımaz; düzeyi sunucu hesaplar", async () => {
    const id = randomUUID();
    const res = await create(w.u.link, id);
    expect([res.status, res.body]).toEqual([201, { recorded: true, canMarkSeen: true, seen: false }]);
    expect((await event(w.u.link, id, "SEEN")).body.code).toBe("LIMITATION_WARNING_NOT_SHOWN"); // gösterilmeden "gördüm" olmaz
    expect(await trail(id)).toEqual([["CREATED", w.u.link, null]]);

    await Promise.all([event(w.u.link, id, "SHOWN"), event(w.u.link, id, "SHOWN")]);
    expect(await trail(id)).toEqual([["CREATED", w.u.link, null], ["SHOWN", w.u.link, null]]);
    for (let i = 0; i < 2; i++) expect((await event(w.u.link, id, "SEEN")).status).toBe(201);
    await create(w.u.link, id);
    expect(await trail(id)).toEqual([["CREATED", w.u.link, null], ["SHOWN", w.u.link, null], ["SEEN", w.u.link, null]]);
    for (const row of await rows(id)) expect([row.level, row.ackAction, row.ackAt, row.tenantId]).toEqual(["RED", null, null, w.tA]);
  });

  it("uyarı gerektirmeyen tarih kaydedilmez; geçersiz tarih, kimlik ve olay 400'dür", async () => {
    const id = randomUUID();
    const today = new Date().toISOString().slice(0, 10);
    expect((await create(w.u.link, id, { ...EXPIRED, startDate: today })).body).toEqual({ recorded: false, canMarkSeen: false, seen: false });
    expect((await create(w.u.link, id, { ...EXPIRED, startDate: "15.01.2010" })).status).toBe(400);
    expect((await create(w.u.link, "kisa")).status).toBe(400);
    await create(w.u.link, id);
    for (const name of ["CREATED", "PROCEED", ""]) expect((await event(w.u.link, id, name)).status).toBe(400);
    expect(await trail(id)).toHaveLength(1);
  });

  it("'gördüm' yalnız avukatındır; salt okuma rolü hiçbir olay yazamaz; başkasının taslak uyarısı bulunamaz", async () => {
    const id = randomUUID();
    expect((await create(w.u.creator, id)).body.canMarkSeen).toBe(false);
    await event(w.u.creator, id, "SHOWN");
    const refused = await event(w.u.creator, id, "SEEN");
    expect([refused.status, refused.body.code]).toEqual([403, "LIMITATION_SEEN_LAWYER_REQUIRED"]);
    expect((await event(w.u.viewer, id, "SHOWN")).status).toBe(403);
    for (const stranger of [w.u.link, w.v.allow]) expect((await event(stranger, id, "SHOWN")).status).toBe(404);
    expect((await create(w.u.link, id)).status).toBe(404);
    expect(await trail(id)).toHaveLength(2);
  });

  it("dosyaya bağlanınca 'gördüm' yoksa sorumlu avukata tek takip görevi açılır; sonraki 'gördüm' görevi kapatmaz", async () => {
    const id = randomUUID();
    await create(w.u.resp, id);
    await event(w.u.resp, id, "SHOWN");
    expect((await link(w.u.resp, w.c.c1, id)).body).toEqual({ linked: 1, tasks: 1 });
    expect((await link(w.u.resp, w.c.c1, id)).body).toEqual({ linked: 0, tasks: 0 });
    expect(await tasks(w.c.c1)).toEqual([expect.objectContaining({ assigneeId: w.u.resp, status: "PENDING", title: "Zamanaşımı uyarısını inceleyin" })]);

    expect((await event(w.u.resp, id, "SEEN")).status).toBe(404); // artık dosyanın uyarısıdır
    expect(await list(w.u.resp, w.c.c1)).toMatchObject({ available: true, canMarkSeen: true, warnings: [{ warningId: id, level: "RED", firstShownAt: expect.any(String), seenBy: [], seenByMe: false }] });
    expect((await event(w.u.resp, id, "SEEN", w.c.c1)).status).toBe(201);
    expect((await list(w.u.resp, w.c.c1)).warnings[0]).toMatchObject({ seenByMe: true, seenBy: [{ name: "resp P3", at: expect.any(String) }] });
    expect((await tasks(w.c.c1)).map((task) => task.status)).toEqual(["PENDING"]);
  });

  it("taslakta 'gördüm' denmiş uyarı için görev açılmaz; sorumlu avukatı olmayan dosyada görev dosyayı açana gider", async () => {
    const [seen, unseen] = [randomUUID(), randomUUID()];
    for (const id of [seen, unseen]) { await create(w.u.link, id); await event(w.u.link, id, "SHOWN"); }
    await event(w.u.link, seen, "SEEN");
    expect((await link(w.u.link, w.c.c4, seen, unseen, seen)).body).toEqual({ linked: 2, tasks: 1 });
    expect((await tasks(w.c.c4)).map((task) => [task.assigneeId, task.dedupeKey])).toEqual([[w.u.link, `LIMITATION_WARNING:${unseen}`]]);
  });

  it("kapsam dışı dosya 404'tür: bağlanmaz, listelenmez, olay yazılmaz; listedeki tek yabancı uyarı bütün bağlamayı geri alır", async () => {
    const [mine, foreign] = [randomUUID(), randomUUID()];
    await create(w.u.link, mine);
    await create(w.u.resp, foreign);
    expect((await link(w.u.link, w.c.c1, mine)).status).toBe(404);
    expect((await http.get(w.u.link, `/limitation-engine/cases/${w.c.c1}/warnings`)).status).toBe(404);
    expect((await event(w.u.link, mine, "SHOWN", w.c.c1)).status).toBe(404);
    expect((await link(w.u.link, w.c.c4, mine, foreign)).status).toBe(404);
    expect([...(await trail(mine)), ...(await trail(foreign))].map((row) => row[2])).toEqual([null, null]);
    expect(await tasks(w.c.c4)).toEqual([]);
  });
});
