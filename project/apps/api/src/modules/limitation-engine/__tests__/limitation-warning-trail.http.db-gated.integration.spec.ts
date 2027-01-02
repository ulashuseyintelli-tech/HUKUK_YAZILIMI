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
  const linkBody = (actor: string, caseId: string, body: object) => http.post(actor, `/limitation-engine/cases/${caseId}/warnings`, body);
  const linkUnchecked = (actor: string, caseId: string, item: object) => linkBody(actor, caseId, { warningIds: [], unchecked: [item] });
  const unchecked = (warningId: string) => ({ warningId, ...EXPIRED });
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

  it("dosyaya bağlanınca sorumlu avukata tek takip görevi açılır; sonraki 'gördüm' görevi kapatmaz", async () => {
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

  it("taslakta 'gördüm' denmiş uyarı için de görev açılır (soru 30); sorumlu avukatı olmayan dosyada görev dosyayı açana gider", async () => {
    const [seen, unseen] = [randomUUID(), randomUUID()];
    for (const id of [seen, unseen]) { await create(w.u.link, id); await event(w.u.link, id, "SHOWN"); }
    await event(w.u.link, seen, "SEEN");
    expect((await link(w.u.link, w.c.c4, seen, unseen, seen)).body).toEqual({ linked: 2, tasks: 2 });
    const opened = await tasks(w.c.c4);
    expect(opened.map((task) => [task.assigneeId, task.dedupeKey]).sort()).toEqual([seen, unseen].sort().map((id) => [w.u.link, `LIMITATION_WARNING:${id}`]));
    const about = (id: string) => opened.find((task) => task.dedupeKey === `LIMITATION_WARNING:${id}`)!.description;
    expect(about(seen)).toContain("Avukat uyarıyı gördü; bu yeterli değildir.");
    expect(about(unseen)).toContain('"gördüm" kaydı yok');
  });

  it("kapsam dışı dosya 404'tür: bağlanmaz, listelenmez, olay yazılmaz", async () => {
    const mine = randomUUID();
    await create(w.u.link, mine);
    expect((await link(w.u.link, w.c.c1, mine)).status).toBe(404);
    expect((await http.get(w.u.link, `/limitation-engine/cases/${w.c.c1}/warnings`)).status).toBe(404);
    expect((await event(w.u.link, mine, "SHOWN", w.c.c1)).status).toBe(404);
    expect((await linkUnchecked(w.u.link, w.c.c1, unchecked(randomUUID()))).status).toBe(404);
    expect((await trail(mine)).map((row) => row[2])).toEqual([null]);
    expect(await tasks(w.c.c1)).toEqual([]);
  });

  it("listedeki tek yabancı uyarı bütün bağlamayı geri alır; nedeni ayrılmaz (yok, başka kullanıcının, başka büronun, başka dosyanın aynı 404) — owner kararı 27.12.2026, soru 4 (satır 87 onaylanmadı)", async () => {
    const [mine, colleague, office, elsewhere, absent] = Array.from({ length: 5 }, () => randomUUID());
    for (const id of [mine, elsewhere]) await create(w.u.link, id);
    await create(w.u.resp, colleague);
    expect((await create(w.v.allow, office)).status).toBe(201);
    await db.limitationRiskLog.updateMany({ where: { metadata: { path: ["warningId"], equals: elsewhere } }, data: { caseId: w.c.c1 } });

    const answers = new Set<string>();
    for (const foreign of [absent, colleague, office, elsewhere]) {
      const res = await link(w.u.link, w.c.c4, mine, foreign);
      expect(res.status).toBe(404);
      answers.add(JSON.stringify(res.body));
    }
    expect(answers.size).toBe(1);
    expect([...answers][0]).not.toContain("missing");
    expect((await trail(mine)).map((row) => row[2])).toEqual([null]);
    for (const [id, caseId] of [[colleague, null], [office, null], [elsewhere, w.c.c1]] as const) expect((await trail(id)).map((row) => row[2])).toEqual([caseId]);
    expect(await trail(absent)).toEqual([]);
    expect(await tasks(w.c.c4)).toEqual([]);
    expect((await link(w.u.link, w.c.c4, mine)).body).toEqual({ linked: 1, tasks: 1 }); // yabancı kimlik çıkınca bağlanır
  });

  it("denetlenemeyen kalem dosyada kalır ve tek takip görevi açılır; başkasının kimliğiyle yazılmaz", async () => {
    const [known, lost, foreign] = [randomUUID(), randomUUID(), randomUUID()];
    await create(w.u.resp, known);
    await create(w.u.link, foreign);
    expect((await linkBody(w.u.resp, w.c.c1, { warningIds: [known], unchecked: [unchecked(lost), unchecked(foreign)] })).status).toBe(404);
    expect([await rows(lost), await tasks(w.c.c1), (await trail(known)).map((row) => row[2])]).toEqual([[], [], [null]]); // hiçbiri yazılmaz
    const body = { warningIds: [known], unchecked: [unchecked(lost)] };
    expect((await linkBody(w.u.resp, w.c.c1, body)).body).toEqual({ linked: 2, tasks: 2 });
    expect((await linkBody(w.u.resp, w.c.c1, body)).body).toEqual({ linked: 0, tasks: 0 }); // yinelenen istek
    expect(await rows(lost)).toEqual([expect.objectContaining({
      tenantId: w.tA, userId: w.u.resp, caseId: w.c.c1, level: "UNKNOWN", startDateInput: new Date("2010-01-15"), expiryDate: null, daysLeft: null, ackAction: null,
    })]);
    const shown = (await list(w.u.resp, w.c.c1)).warnings.find((row: { warningId: string }) => row.warningId === lost);
    expect(shown).toMatchObject({ level: "UNKNOWN", message: expect.stringContaining("15.01.2010 tarihli alacak kaleminin zamanaşımı denetlenemedi"), seenBy: [] });
    const task = (await tasks(w.c.c1)).find((row) => row.dedupeKey === `LIMITATION_WARNING:${lost}`);
    expect(task).toMatchObject({ assigneeId: w.u.resp, status: "PENDING", description: expect.stringContaining("denetlenemedi") });
  });

  it("denetlenemeyen kalemin gövdesi denetlenir; salt okuma rolü yazamaz", async () => {
    for (const bad of [{ warningId: "kisa" }, { startDate: "15.01.2010" }, { startDate: undefined }, { caseType: undefined }, { level: "GREEN" }]) {
      expect((await linkUnchecked(w.u.link, w.c.c4, { ...unchecked(randomUUID()), ...bad })).status).toBe(400);
    }
    expect((await linkUnchecked(w.u.viewer, w.c.c4, unchecked(randomUUID()))).status).toBe(403);
    expect(await tasks(w.c.c4)).toEqual([]);
  });
});
