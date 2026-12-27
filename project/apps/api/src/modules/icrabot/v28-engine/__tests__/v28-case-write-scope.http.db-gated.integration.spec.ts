import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import * as request from "supertest";
import { A_CASE_KEYS, ACaseKey, buildScopeApp, CASE_NOT_FOUND, CaseKey, createScopeWorld, expectHiddenResponse, scopeFlag, scopeHttp, ScopeWorld } from "../../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../../test/test-db-env";
import { lockCaseStatus } from "../../../case-status/pending-financial-close";
import { ActionHandlerService } from "../action-handler.service";
import { EngineRunService } from "../engine-run.service";
import { ICRABOT_V28_DEV_SURFACE_ENABLED, ICRABOT_V28_EXTERNAL_INGEST_ENABLED, ICRABOT_V28_UNSAFE_MUTATION_ENABLED } from "../outbox.constants";
import { OutboxService } from "../outbox.service";
import { V28EngineModule } from "../v28-engine.module";

/**
 * K-EK-09 (owner 23.12.2026): "yazma daima dosya kapsamı + işlem yetkisi ile sınırlı"; kimliği belirlenebilir dosya, geçmiş ve
 * varlık keşfi varsayılan kapalı — v28 motorunun yazma uçları ile dosya kimliği TAŞIMAYAN okumaları. Gerçek HTTP
 * (V28EngineModule + ValidationPipe) + tek kullanımlık PostgreSQL; JWT yerine DB kimliği.
 *
 *  - Dosya kimliği yolda / gövdede olan yazma: kapsam dışı = var olmayan = başka büro = AYNI 404; hiçbir satır yazılmaz.
 *  - Kuyruk, zaman çizelgesi, koşu ve işaretli dosya okumaları yalnız görünen dosyaların satırlarını verir; süzme sınırdan ÖNCEDİR.
 *  - Kuyruk işleme (yeniden deneme, toplu gönderim, elle işleme) görünmeyen dosyanın eylemini çalıştırmaz ve durumunu değiştirmez.
 *  - Kapsam işlem yetkisi üretmez: yüzey bayrakları, AdminGuard ve VIEWER reddi önce çalışır ve değişmedi.
 *  - Platform zamanlayıcısının kapsamı (`{kind:'platform'}`) kullanıcı kapsamından etkilenmez.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("v28 case write scope requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;
const SURFACES = [ICRABOT_V28_DEV_SURFACE_ENABLED, ICRABOT_V28_EXTERNAL_INGEST_ENABLED, ICRABOT_V28_UNSAFE_MUTATION_ENABLED];

describeDb("K-EK-09 — v28 yazma uçları ve dosya kimliksiz okumalar (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(300_000);
  const flag = scopeFlag();
  const surfaces = SURFACES.map((name) => scopeFlag(name));
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  /** ADMIN rolü + yalnız kendi oluşturduğu dosya (c7): kuyruk işleme uçları AdminGuard ister. */
  let adminOwner: string;
  let c7: string;
  const http = scopeHttp(() => app);
  const del = (actor: string, path: string, body: object = {}) => request(app.getHttpServer()).delete(path).set("x-test-user-id", actor).send(body);
  const ALL: CaseKey[] = [...A_CASE_KEYS, "b1"];
  const mark = (k: string) => `V28Y-${k}-${w.suffix}`;
  const FLAG_KEY = "K_EK_09_IZLI";
  type Row = { run: string; entry: string; pending: string; dead: string; done: string };
  const row = {} as Record<CaseKey, Row>;
  let seq = 0;

  const caseIds = () => [...ALL.map((k) => w.c[k]), c7];
  const tenantOf = (k: CaseKey) => (k === "b1" ? w.tB : w.tA);
  const mkAction = async (tenantId: string, caseId: string, data: Record<string, unknown>) =>
    (
      await db.icrabotOutboxAction.create({
        data: { tenantId, caseId, actionType: "send_notification", payload: { title: `BILDIRIM-${caseId}` }, idempotencyKey: `k-ek-09-${w.suffix}-${seq++}`, ...data } as never,
      })
    ).id;

  /** Zaman çizelgesi ve olgu denetim izi değiştirilemez kayıttır (DB tetikleyicisi silmeyi reddeder); bu satırlar silinmez. */
  const wipe = async () => {
    const where = { caseId: { in: caseIds() } };
    await db.icrabotOutboxAction.deleteMany({ where });
    await db.icrabotCaseFlag.deleteMany({ where });
    await db.icrabotCaseFact.deleteMany({ where });
    await db.icrabotNotification.deleteMany({ where });
  };
  /** Her dosyada aynı satırlar; ilişkisiz C6'nın satırları EN ESKİ (sınır süzmeden önce uygulansaydı yerini kapardı). */
  const seedRows = async () => {
    await wipe();
    let minute = 0;
    for (const k of ["c6", "b1", "c1", "c3", "c4", "c5"] as CaseKey[]) {
      const caseId = w.c[k];
      const tenantId = tenantOf(k);
      const at = new Date(Date.UTC(2026, 0, 1, 0, minute++));
      await db.icrabotCaseFact.create({ data: { caseId, key: "case.iz", value: mark(k) } });
      await db.icrabotCaseFlag.create({ data: { caseId, key: FLAG_KEY, value: true } });
      row[k] = {
        ...row[k],
        pending: await mkAction(tenantId, caseId, { status: "pending", payload: { title: mark(k) }, createdAt: at }),
        dead: await mkAction(tenantId, caseId, { status: "dead", payload: { title: mark(k) }, attemptCount: 8 }),
        done: await mkAction(tenantId, caseId, { status: "done", payload: { title: mark(k) } }),
      };
    }
  };

  /** Dosyada bırakılabilecek bütün v28 izleri + dosyanın kendi durumu. */
  const footprint = async (caseId: string) => ({
    facts: await db.icrabotCaseFact.findMany({ where: { caseId }, orderBy: { key: "asc" }, select: { key: true, value: true } }),
    flags: await db.icrabotCaseFlag.findMany({ where: { caseId }, orderBy: { key: "asc" }, select: { key: true, value: true } }),
    audits: await db.icrabotFactAudit.count({ where: { caseId } }),
    runs: await db.icrabotEngineRun.count({ where: { caseId } }),
    timeline: await db.icrabotTimelineEntry.count({ where: { caseId } }),
    actions: await db.icrabotOutboxAction.findMany({ where: { caseId }, orderBy: { id: "asc" }, select: { id: true, status: true, attemptCount: true } }),
    notifications: await db.icrabotNotification.count({ where: { caseId } }),
    status: (await db.case.findUnique({ where: { id: caseId }, select: { status: true } }))?.status ?? null,
  });
  const actionStatus = async (id: string) => (await db.icrabotOutboxAction.findUniqueOrThrow({ where: { id } })).status;
  const text = (res: { body: unknown; text?: string }) => JSON.stringify(res.body ?? {}) + String(res.text ?? "");
  const leaks = (k: CaseKey) => [mark(k), w.fileNo(k), w.c[k], row[k].run, row[k].entry];

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [V28EngineModule]);
    w = await createScopeWorld(db, "v28y");
    adminOwner = (await db.user.create({ data: { tenantId: w.tA, email: `v28y-adminowner-${w.suffix}@example.test`, name: "admin", surname: "owner", role: "ADMIN" } })).id;
    c7 = (await db.case.create({ data: { tenantId: w.tA, fileNumber: `P3-c7-${w.suffix}`, type: "GENERAL_EXECUTION", createdById: adminOwner } as never })).id;
    for (const k of ALL) {
      const caseId = w.c[k];
      const run = (await db.icrabotEngineRun.create({ data: { caseId, ruleId: mark(k), snapshotHash: "x", status: "succeeded" } })).id;
      const entry = (await db.icrabotTimelineEntry.create({ data: { caseId, tenantId: tenantOf(k), runId: run, type: "NOTE", title: mark(k), aggregateVersion: BigInt(1) } })).id;
      row[k] = { run, entry } as Row;
    }
  });

  beforeEach(async () => {
    for (const surface of surfaces) surface.on();
    await seedRows();
  });

  afterAll(async () => {
    flag.restore();
    for (const surface of surfaces) surface.restore();
    if (w) await wipe().catch(() => undefined);
    await w?.cleanup();
    await app?.close();
    await db?.$disconnect();
  });

  type Write = { name: string; run: (actor: string, caseId: string) => request.Test };
  /** Dosya kimliği yolda ya da gövdede olan bütün v28 yazmaları. */
  const WRITES: Write[] = [
    { name: "POST facts/:caseId/batch", run: (a, id) => http.post(a, `/icrabot/v28/facts/${id}/batch`, { facts: { "yazim.toplu": 1 }, flags: { YAZIM: true } }) },
    { name: "POST facts/:caseId/fact/:key", run: (a, id) => http.post(a, `/icrabot/v28/facts/${id}/fact/yazim.tek`, { value: 1 }) },
    { name: "POST facts/:caseId/flag/:key", run: (a, id) => http.post(a, `/icrabot/v28/facts/${id}/flag/YAZIM_TEK`, { value: true }) },
    { name: "POST facts/:caseId/increment/:key", run: (a, id) => http.post(a, `/icrabot/v28/facts/${id}/increment/yazim.sayac`, { delta: 1 }) },
    { name: "POST facts/:caseId/append/:key", run: (a, id) => http.post(a, `/icrabot/v28/facts/${id}/append/yazim.liste`, { item: 1 }) },
    { name: "POST facts/:caseId/clear", run: (a, id) => http.post(a, `/icrabot/v28/facts/${id}/clear`) },
    { name: "DELETE facts/:caseId", run: (a, id) => del(a, `/icrabot/v28/facts/${id}`) },
    { name: "POST outbox/execute-direct", run: (a, id) => http.post(a, "/icrabot/v28/outbox/execute-direct", { actionType: "update_case_status", payload: { status: "SUSPENDED" }, caseId: id }) },
    { name: "POST events", run: (a, id) => http.post(a, "/icrabot/v28/events", { event_id: "e1", case_id: id, type: "CASE_STATUS", status: "islemde" }) },
    { name: "POST feedback/callback", run: (a, id) => http.post(a, "/icrabot/v28/feedback/callback", { case_id: id, kind: "teslim" }) },
    { name: "POST seed/:caseId", run: (a, id) => http.post(a, `/icrabot/v28/seed/${id}`) },
    { name: "POST seed/:caseId/uyap-events", run: (a, id) => http.post(a, `/icrabot/v28/seed/${id}/uyap-events?count=1`) },
    { name: "POST scenarios/run-custom", run: (a, id) => http.post(a, "/icrabot/v28/scenarios/run-custom", { name: "ozel", events: [], caseId: id }) },
  ];
  const writes = WRITES.map((x) => [x.name, x] as const);

  describe("bayrak KAPALI (varsayılan) — bugünkü davranış (karakterizasyon)", () => {
    beforeEach(() => flag.off());

    it("ilişkisiz kişi gizli dosyaya olgu yazar, dosyanın statüsünü değiştirir ve kuyruğun tamamını okur", async () => {
      expect((await http.post(w.u.nobody, `/icrabot/v28/facts/${w.c.c6}/fact/yazim.tek`, { value: 1 })).status).toBe(200);
      expect((await WRITES.find((x) => x.name === "POST outbox/execute-direct")!.run(w.u.nobody, w.c.c6)).status).toBe(200);
      expect((await footprint(w.c.c6)).status).toBe("SUSPENDED");
      await db.case.update({ where: { id: w.c.c6 }, data: { status: "ACTIVE" } });
      const pending = await http.get(w.u.nobody, "/icrabot/v28/outbox/pending");
      expect([pending.status, text(pending).includes(mark("c6"))]).toEqual([200, true]);
    });

    it("okuma yanıtları bayrak kapalı ilişkisiz kişi ile bayrak açık büro geneli izinlide birebir aynı", async () => {
      const paths = ["outbox/stats", "outbox/pending", "outbox/pending?limit=2", "outbox/dead-letter", "outbox/handler-stats", "outbox/locks", `facts/by-flag/${FLAG_KEY}`, `runs/${row.c6.run}`, `timeline/entry/${row.c6.entry}`, `actions/${row.c6.pending}`];
      for (const path of paths) {
        flag.off();
        const before = await http.get(w.u.nobody, `/icrabot/v28/${path}`);
        flag.on();
        const after = await http.get(w.u.allow, `/icrabot/v28/${path}`);
        expect([path, before.status]).toEqual([path, 200]);
        expect([path, after.status, after.body]).toEqual([path, before.status, before.body]);
      }
    });
  });

  describe("bayrak AÇIK — dosya kimliği taşıyan yazmalar", () => {
    beforeEach(() => flag.on());

    it.each(writes)("%s: kapsam dışı dosya var olmayanla ve başka bürununkiyle aynı 404'ü alır; hiçbir satır yazılmaz", async (_name, write) => {
      const before = { c6: await footprint(w.c.c6), c4: await footprint(w.c.c4), b1: await footprint(w.c.b1), missing: await footprint(w.missing) };
      for (const actor of [w.u.nobody, w.u.link, w.u.deny, w.u.noView, w.u.admin]) expectHiddenResponse(await write.run(actor, w.c.c6), CASE_NOT_FOUND, leaks("c6"));
      expectHiddenResponse(await write.run(w.u.allow, w.missing), CASE_NOT_FOUND, []);
      expectHiddenResponse(await write.run(w.u.allow, w.c.b1), CASE_NOT_FOUND, leaks("b1"));
      expectHiddenResponse(await write.run(w.u.link, w.c.b1), CASE_NOT_FOUND, leaks("b1")); // ilişki–dosya büro uyuşmazlığı
      expectHiddenResponse(await write.run(w.v.allow, w.c.c4), CASE_NOT_FOUND, leaks("c4"));
      expect({ c6: await footprint(w.c.c6), c4: await footprint(w.c.c4), b1: await footprint(w.c.b1), missing: await footprint(w.missing) }).toEqual(before);
    });

    it.each(writes)("%s: dosyayı gören kişide bugünkü gibi çalışır (yalnız o dosyaya yazar)", async (_name, write) => {
      const before = { c5: await footprint(w.c.c5), c6: await footprint(w.c.c6) };
      const res = await write.run(w.u.staff, w.c.c5);
      expect([write.name, res.status < 300]).toEqual([write.name, true]);
      expect(await footprint(w.c.c5)).not.toEqual(before.c5);
      expect(await footprint(w.c.c6)).toEqual(before.c6);
      await db.case.update({ where: { id: w.c.c5 }, data: { status: "ACTIVE" } });
    });

    it("her görünürlük dalında yalnız görünen dosyaya yazılır (Dosya Sorumlusu, oluşturan, atama, izin; ADMIN rolü kapsam üretmez)", async () => {
      for (const [label, actor, visible] of w.visibility) {
        for (const k of A_CASE_KEYS) {
          const res = await http.post(actor, `/icrabot/v28/facts/${w.c[k]}/fact/yazim.dal`, { value: label });
          expect([label, k, res.status]).toEqual([label, k, (visible as ACaseKey[]).includes(k) ? 200 : 404]);
        }
      }
    });

    it("kapsam işlem yetkisi üretmez: yüzey bayrağı kapalıyken görünen, gizli ve olmayan dosya aynı 403'ü alır", async () => {
      for (const surface of surfaces) surface.off();
      const contained = WRITES.filter((x) => !/^POST facts\/:caseId\/(batch|fact|flag|increment|append)/.test(x.name));
      expect(contained).toHaveLength(8);
      for (const write of contained) {
        const bodies = [];
        for (const id of [w.c.c5, w.c.c6, w.missing]) {
          const res = await write.run(w.u.staff, id);
          expect([write.name, res.status]).toEqual([write.name, 403]);
          bodies.push(res.body);
        }
        expect(bodies[1]).toEqual(bodies[0]);
        expect(bodies[2]).toEqual(bodies[0]);
      }
    });

    it("VIEWER yazamaz: atanmış olduğu dosyada da 403 (kapsam sorusundan önce; varlık sızmaz)", async () => {
      for (const write of WRITES) {
        for (const id of [w.c.c4, w.c.c6, w.missing]) {
          const res = await write.run(w.u.viewer, id);
          expect([write.name, res.status, res.body.code]).toEqual([write.name, 403, "VIEWER_WRITE_DENIED"]);
        }
      }
    });

    it("dosya kimliği gövdede yoksa yazma kapıdan geçmez (404); dosyasız senaryo gerçek dosyaya dokunmaz", async () => {
      for (const [path, body] of [["outbox/execute-direct", { actionType: "send_notification", payload: {} }], ["events", { event_id: "e", type: "X" }], ["feedback/callback", { kind: "x" }]] as const) {
        const res = await http.post(w.u.staff, `/icrabot/v28/${path}`, body);
        expect([path, res.status, res.body]).toEqual([path, 404, CASE_NOT_FOUND]);
      }
      const before = await footprint(w.c.c5);
      const run = await http.post(w.u.staff, "/icrabot/v28/scenarios/run-custom", { name: "dosyasiz", events: [] });
      expect([run.status, run.body.passed]).toEqual([200, false]);
      expect(await footprint(w.c.c5)).toEqual(before);
    });

    it("POST events/batch: gizli ve başka büroya ait dosyanın olayı var olmayan dosyanınkiyle aynı sonucu verir ve yazmaz; görünen dosyanınki işlenir", async () => {
      const before = { c6: await footprint(w.c.c6), b1: await footprint(w.c.b1) };
      const event = (id: string, caseId: string) => ({ event_id: id, case_id: caseId, type: "CASE_STATUS", status: "islemde" });
      const res = await http.post(w.u.staff, "/icrabot/v28/events/batch", [event("e1", w.c.c6), event("e2", w.missing), event("e3", w.c.b1), event("e4", w.c.c5)]);
      const empty = (eventId: string, caseId: string) => ({ caseId, eventId, factsWritten: 0, flagsWritten: 0, rulesMatched: [] });
      expect([res.status, res.body.slice(0, 3)]).toEqual([200, [empty("e1", w.c.c6), empty("e2", w.missing), empty("e3", w.c.b1)]]);
      expect([res.body[3].caseId, res.body[3].factsWritten > 0]).toEqual([w.c.c5, true]);
      expect({ c6: await footprint(w.c.c6), b1: await footprint(w.c.b1) }).toEqual(before);
      expect(await db.icrabotCaseFact.count({ where: { caseId: w.c.c5, key: "case.status" } })).toBe(1);
    });
  });

  describe.each([["KAPALI", false], ["AÇIK", true]] as const)("Y-25 — dosya kapsamı bayrağı %s: dış olay, geri çağrı ve örnek veri uçları dosyanın bürosunu oturumla karşılaştırır", (_label, scoped) => {
    beforeEach(() => (scoped ? flag.on() : flag.off()));
    const EXTERNAL = WRITES.filter((x) => /^POST (events|feedback|seed)/.test(x.name)).map((x) => [x.name, x] as const);
    const event = (id: string, caseId: string) => ({ event_id: id, case_id: caseId, type: "CASE_STATUS", status: "islemde" });

    it("dört uç kapsanır", () => expect(EXTERNAL).toHaveLength(4));

    it.each(EXTERNAL)("%s: başka büronun dosyası var olmayan dosyayla aynı 404'ü alır; iki yönde de hiçbir satır yazılmaz", async (_name, write) => {
      const before = { c4: await footprint(w.c.c4), b1: await footprint(w.c.b1), missing: await footprint(w.missing) };
      const masked = (res: { status: number; body: unknown }, id: string) => [res.status, JSON.stringify(res.body).split(id).join("<dosya>")];
      const missing = masked(await write.run(w.u.allow, w.missing), w.missing);
      expect(missing[0]).toBe(404);
      for (const [actor, k] of [[w.u.allow, "b1"], [w.u.admin, "b1"], [w.u.link, "b1"], [w.v.allow, "c4"]] as const) {
        const res = await write.run(actor, w.c[k]);
        expect(masked(res, w.c[k])).toEqual(missing);
        for (const leak of [mark(k), w.fileNo(k), row[k].run, row[k].entry]) expect(text(res)).not.toContain(leak);
      }
      expect({ c4: await footprint(w.c.c4), b1: await footprint(w.c.b1), missing: await footprint(w.missing) }).toEqual(before);
    });

    it.each(EXTERNAL)("%s: kendi bürosunun görünen dosyasında bugünkü gibi yazar", async (_name, write) => {
      const before = await footprint(w.c.c4);
      const res = await write.run(w.u.allow, w.c.c4);
      expect([write.name, res.status < 300]).toEqual([write.name, true]);
      expect(await footprint(w.c.c4)).not.toEqual(before);
    });

    it("POST events/batch: başka büronun olayı var olmayanınkiyle aynı sonucu verir ve yazmaz; aynı istekteki kendi olayı işlenir", async () => {
      const before = await footprint(w.c.b1);
      const res = await http.post(w.u.allow, "/icrabot/v28/events/batch", [event("e1", w.c.b1), event("e2", w.missing), event("e3", w.c.c4)]);
      const empty = (eventId: string, caseId: string) => ({ caseId, eventId, factsWritten: 0, flagsWritten: 0, rulesMatched: [] });
      expect([res.status, res.body.slice(0, 2)]).toEqual([200, [empty("e1", w.c.b1), empty("e2", w.missing)]]);
      expect(res.body[2].factsWritten).toBeGreaterThan(0);
      expect(await footprint(w.c.b1)).toEqual(before);
    });

    it("POST scenarios/run-custom: başka büronun dosyası verilirse o dosyada hiçbir satır yazılmaz ve silinmez", async () => {
      const before = await footprint(w.c.b1);
      const res = await http.post(w.u.allow, "/icrabot/v28/scenarios/run-custom", { name: "ozel", events: [{ event_id: "e1", type: "CASE_STATUS", status: "islemde" }], caseId: w.c.b1 });
      if (scoped) expect(res.status).toBe(404);
      else expect(res.body.passed).toBe(false);
      expect(await footprint(w.c.b1)).toEqual(before);
    });
  });

  describe("bayrak AÇIK — dosya kimliği taşımayan okumalar", () => {
    beforeEach(() => flag.on());

    it("outbox/pending ve dead-letter: her aktör yalnız gördüğü dosyaların eylemlerini alır (S02 adım 42)", async () => {
      for (const [label, actor, visible] of w.visibility) {
        for (const path of ["pending", "dead-letter"]) {
          const res = await http.get(actor, `/icrabot/v28/outbox/${path}`);
          expect([label, path, res.status, res.body.map((a: { caseId: string }) => a.caseId).sort()]).toEqual([label, path, 200, visible.map((k) => w.c[k]).sort()]);
          for (const k of ALL) if (!(visible as CaseKey[]).includes(k)) expect(text(res)).not.toContain(mark(k));
        }
      }
    });

    it("sınır süzmeden sonra uygulanır: en eski satır gizli dosyanınken limit=1 görünen satırı verir", async () => {
      const res = await http.get(w.u.link, "/icrabot/v28/outbox/pending?limit=1");
      expect(res.body.map((a: { id: string }) => a.id)).toEqual([row.c4.pending]);
    });

    it("outbox/stats ve handler-stats: sayaçlar yalnız görünen dosyaların eylemlerini sayar", async () => {
      for (const [label, actor, visible] of w.visibility) {
        const n = visible.length;
        expect([label, (await http.get(actor, "/icrabot/v28/outbox/stats")).body]).toEqual([label, { pending: n, sent: 0, done: n, failed: 0, dead: n }]);
        expect([label, (await http.get(actor, "/icrabot/v28/outbox/handler-stats")).body.send_notification]).toEqual([label, { total: 3 * n, success: n, failed: n }]);
      }
    });

    it("outbox/locks: kilit listesi (anahtarı dosya kimliği taşır) yalnız görünen dosyaların kilitlerini verir", async () => {
      const ids = [];
      for (const k of ["c4", "c6"] as const) ids.push(await mkAction(w.tA, w.c[k], { actionType: "open_lock", payload: { key: "kilit", ttl_sec: 600 } }));
      expect((await http.post(w.u.allow, "/icrabot/v28/outbox/dispatch-batch", { actionIds: ids })).body.success).toBe(2);
      const keys = async (actor: string) => (await http.get(actor, "/icrabot/v28/outbox/locks")).body.locks.map((l: { key: string }) => l.key).sort();
      expect(await keys(w.u.link)).toEqual([`${w.c.c4}:kilit`]);
      expect(await keys(w.u.nobody)).toEqual([]);
      expect(await keys(w.v.allow)).toEqual([]);
      expect(await keys(w.u.allow)).toEqual([`${w.c.c4}:kilit`, `${w.c.c6}:kilit`].sort());
    });

    it("facts/by-flag ve bulk-snapshot: yalnız görünen dosyalar; istenen gizli kimlik var olmayanla aynı biçimde sonuçta yer almaz", async () => {
      for (const [label, actor, visible] of w.visibility) {
        const ids = visible.map((k) => w.c[k]).sort();
        const flagged = await http.get(actor, `/icrabot/v28/facts/by-flag/${FLAG_KEY}`);
        expect([label, flagged.status, [...flagged.body.caseIds].sort(), flagged.body.count]).toEqual([label, 200, ids, ids.length]);
        const bulk = await http.post(actor, "/icrabot/v28/facts/bulk-snapshot", { caseIds: [...ALL.map((k) => w.c[k]), w.missing] });
        expect([label, bulk.status, Object.keys(bulk.body).sort()]).toEqual([label, 200, ids]);
      }
      expect((await http.post(w.u.link, "/icrabot/v28/facts/bulk-snapshot", {})).body).toEqual({});
    });

    it("runs/:runId, timeline/entry/:entryId, actions/:actionId: gizli kayıt var olmayan kayıtla aynı 404; görünende içerik", async () => {
      const objects: Array<[string, keyof Row, string]> = [["runs", "run", "Engine run not found: "], ["timeline/entry", "entry", "Timeline entry not found: "], ["actions", "pending", "Action not found: "]];
      for (const [path, field, message] of objects) {
        const ask = (actor: string, id: string) => http.get(actor, `/icrabot/v28/${path}/${id}`);
        const notFound = (id: string) => ({ statusCode: 404, message: `${message}${id}`, error: "Not Found" });
        for (const [label, actor, visible] of w.visibility) {
          for (const k of A_CASE_KEYS) {
            const res = await ask(actor, row[k][field]);
            if ((visible as ACaseKey[]).includes(k)) expect([label, path, k, res.status, res.body.case_id]).toEqual([label, path, k, 200, w.c[k]]);
            else expect([label, path, k, res.status, res.body]).toEqual([label, path, k, 404, notFound(row[k][field])]);
          }
        }
        for (const [actor, id] of [[w.u.allow, w.missing], [w.u.allow, row.b1[field]], [w.u.link, row.b1[field]], [w.v.allow, row.c4[field]]]) {
          expect((await ask(actor, id)).body).toEqual(notFound(id));
        }
      }
    });

    it("timeline/run/:runId: gizli koşu var olmayan koşuyla aynı boş listeyi verir; görünen koşu kayıtlarını döner (Y-26)", async () => {
      const missing = await http.get(w.u.allow, `/icrabot/v28/timeline/run/${w.missing}`);
      expect([missing.status, missing.body]).toEqual([200, []]);
      for (const [actor, k] of [[w.u.nobody, "c6"], [w.u.link, "c6"], [w.u.admin, "c4"], [w.u.allow, "b1"], [w.u.link, "b1"], [w.v.allow, "c4"]] as const) {
        const res = await http.get(actor, `/icrabot/v28/timeline/run/${row[k].run}`);
        expect([k, res.status, res.body]).toEqual([k, 200, []]);
      }
      const seen = await http.get(w.u.link, `/icrabot/v28/timeline/run/${row.c4.run}`);
      const entry = await http.get(w.u.link, `/icrabot/v28/timeline/entry/${row.c4.entry}`);
      expect([seen.status, seen.body]).toEqual([200, [entry.body]]); // tek kayıt ucuyla aynı biçim
      expect(entry.body).toEqual(expect.objectContaining({ entry_id: row.c4.entry, case_id: w.c.c4, run_id: row.c4.run, title: mark("c4") }));
    });

    it("runs/stats bugün runs/:runId gölgesindedir (404); servis görünen dosya kümesi verildiğinde yalnız onları sayar", async () => {
      expect((await http.get(w.u.allow, "/icrabot/v28/runs/stats")).status).toBe(404);
      const engineRun = app.get(EngineRunService);
      const tenant = { kind: "tenant", tenantId: w.tA } as const;
      const inOffice = (ids: string[]) => db.icrabotEngineRun.count({ where: { caseId: { in: ids } } });
      expect((await engineRun.getStats(tenant)).total).toBe(await inOffice(caseIds().filter((id) => id !== w.c.b1)));
      expect((await engineRun.getStats({ ...tenant, visibleCaseIds: new Set([w.c.c4]) })).total).toBe(await inOffice([w.c.c4]));
      expect((await engineRun.getStats({ ...tenant, visibleCaseIds: new Set<string>() })).total).toBe(0);
    });

    it("dosyaya bağlı olmayan okumalar her kullanıcıya aynı (işleyici adları, kural paketleri, hesap motorları, senaryo adları)", async () => {
      for (const path of ["outbox/handlers", "rules/active", "rules/packs", "compute/engines", "scenarios"]) {
        const [a, b] = [await http.get(w.u.nobody, `/icrabot/v28/${path}`), await http.get(w.u.allow, `/icrabot/v28/${path}`)];
        expect([path, a.status, a.body]).toEqual([path, 200, b.body]);
      }
    });
  });

  describe("bayrak AÇIK — kuyruk işleme uçları", () => {
    beforeEach(() => flag.on());

    it("outbox/:actionId/retry: gizli dosyanın ölü eylemi var olmayanla aynı 404'ü alır ve ölü kalır; görünende kuyruğa döner", async () => {
      const retry = (actor: string, id: string) => http.post(actor, `/icrabot/v28/outbox/${id}/retry`);
      const missing = await retry(w.u.allow, w.missing);
      expect(missing.status).toBe(404);
      for (const [actor, k] of [[w.u.nobody, "c6"], [w.u.link, "c6"], [w.u.admin, "c4"], [w.u.allow, "b1"], [w.u.link, "b1"], [w.v.allow, "c4"]] as const) {
        const res = await retry(actor, row[k].dead);
        expect([k, res.status, res.body]).toEqual([k, 404, missing.body]);
        expect([k, await actionStatus(row[k].dead)]).toEqual([k, "dead"]);
      }
      expect((await retry(w.u.link, row.c4.dead)).status).toBe(200);
      expect(await actionStatus(row.c4.dead)).toBe("pending");
    });

    it("outbox/dispatch-batch: gizli dosyanın eylemi (dosya kapatma dahil) çalışmaz, var olmayan eylemle aynı sonucu verir; görünen dosyanınki işlenir", async () => {
      const close = await mkAction(w.tA, w.c.c6, { actionType: "update_case_status", payload: { status: "CLOSED" } });
      const before = { c6: await footprint(w.c.c6), b1: await footprint(w.c.b1) };
      const ids = [close, row.c6.pending, w.missing, row.b1.pending, row.c4.pending];
      const res = await http.post(w.u.link, "/icrabot/v28/outbox/dispatch-batch", { actionIds: ids });
      expect([res.status, res.body.processed, res.body.success, res.body.failed]).toEqual([200, 5, 1, 4]);
      for (const i of [0, 1, 2, 3]) expect(res.body.results[i]).toEqual({ success: false, actionId: ids[i], actionType: "unknown", error: `Action not found: ${ids[i]}` });
      expect(res.body.results[4]).toEqual(expect.objectContaining({ success: true, actionId: row.c4.pending, actionType: "send_notification" }));
      expect({ c6: await footprint(w.c.c6), b1: await footprint(w.c.b1) }).toEqual(before);
      expect(before.c6.status).toBe("ACTIVE");
    });

    it("update_case_status: mali kapanış onayı bekleyen dosyada reddedilir, statü değişmez, ret denetime yazılır ve eylem yeniden denenmez (Y-27)", async () => {
      const caseId = w.c.c4;
      const pendingClose = await db.officeApprovalRequest.create({
        data: { tenantId: w.tA, actionCode: "FINANCIAL_CASE_CLOSE", targetType: "LegalCase", targetRef: caseId, requesterUserId: w.u.link, savedIntent: { status: "HITAM" }, payloadHash: "y27" },
      });
      const lifecycle = () => db.caseLifecycle.count({ where: { caseId } });
      const refusals = () => db.auditLog.findMany({ where: { tenantId: w.tA, entityId: caseId, action: "CASE_STATUS_CHANGE_REFUSED" }, select: { userId: true, decisionResult: true, reasonCode: true, metadata: true } });
      const before = await lifecycle();
      try {
        const close = () => mkAction(w.tA, caseId, { actionType: "update_case_status", payload: { status: "CLOSED" } });
        const refused = await close();
        const res = await http.post(w.u.link, "/icrabot/v28/outbox/dispatch-batch", { actionIds: [refused] });
        expect(res.body.results[0]).toMatchObject({ success: false, deadLettered: true });
        expect((await footprint(caseId)).status).toBe("ACTIVE");
        expect([await lifecycle(), await actionStatus(refused)]).toEqual([before, "dead"]);
        expect(await refusals()).toEqual([
          { userId: null, decisionResult: "DENY", reasonCode: "CASE_STATUS_LOCKED_BY_PENDING_FINANCIAL_CLOSE", metadata: { approvalRequestId: pendingClose.id, refusedStatus: "CLOSED" } },
        ]);

        const direct = await http.post(w.u.link, "/icrabot/v28/outbox/execute-direct", { actionType: "update_case_status", payload: { status: "CLOSED" }, caseId });
        expect([direct.status, direct.body.code, (await footprint(caseId)).status]).toEqual([409, "CASE_STATUS_LOCKED_BY_PENDING_FINANCIAL_CLOSE", "ACTIVE"]);

        // Talep sonuçlandıktan sonra da otomatik eylem dosyayı onaysız kapatamaz; ret dosyanın mali durumunu söylemez (soru 19-A / 61-A).
        await db.officeApprovalRequest.update({ where: { id: pendingClose.id }, data: { status: "REJECTED", decidedAt: new Date() } });
        const second = await close();
        const review = await http.post(w.u.link, "/icrabot/v28/outbox/dispatch-batch", { actionIds: [second] });
        expect(review.body.results[0]).toMatchObject({ success: false, deadLettered: true });
        expect([(await footprint(caseId)).status, await lifecycle(), await actionStatus(second)]).toEqual(["ACTIVE", before, "dead"]);
        expect(JSON.stringify((await db.icrabotOutboxAction.findUniqueOrThrow({ where: { id: second } })).lastError)).toContain("CASE_CLOSE_FINANCE_SCOPE_REVIEW");
        // Kapanış dışındaki durum değişikliği bugünkü gibi çalışır.
        const suspend = await mkAction(w.tA, caseId, { actionType: "update_case_status", payload: { status: "SUSPENDED" } });
        const allowed = await http.post(w.u.link, "/icrabot/v28/outbox/dispatch-batch", { actionIds: [suspend] });
        expect(allowed.body.results[0]).toMatchObject({ success: true });
        expect([(await footprint(caseId)).status, await lifecycle()]).toEqual(["SUSPENDED", before + 1]);
      } finally {
        await db.officeApprovalRequest.delete({ where: { id: pendingClose.id } });
        await db.case.update({ where: { id: caseId }, data: { status: "ACTIVE" } });
      }
    });

    it("update_case_status: aynı anda açılan mali kapanış talebini bekler, sonra reddedilir (Y-27 yarışı)", async () => {
      const caseId = w.c.c4;
      const action = await mkAction(w.tA, caseId, { actionType: "update_case_status", payload: { status: "CLOSED" } });
      let settled = false;
      let res: Promise<request.Response> | undefined;
      let requestId = "";
      try {
        await db.$transaction(async (tx) => {
          await lockCaseStatus(tx, w.tA, caseId);
          res = http.post(w.u.link, "/icrabot/v28/outbox/dispatch-batch", { actionIds: [action] }).then((r) => { settled = true; return r; });
          await new Promise((done) => setTimeout(done, 700));
          expect(settled).toBe(false);
          requestId = (await tx.officeApprovalRequest.create({
            data: { tenantId: w.tA, actionCode: "FINANCIAL_CASE_CLOSE", targetType: "LegalCase", targetRef: caseId, requesterUserId: w.u.link, savedIntent: { status: "HITAM" }, payloadHash: "y27-yaris" },
          })).id;
        }, { timeout: 20_000 });
        expect((await res!).body.results[0]).toMatchObject({ success: false, deadLettered: true });
        expect((await footprint(caseId)).status).toBe("ACTIVE");
      } finally {
        await res;
        await db.officeApprovalRequest.deleteMany({ where: { id: requestId } });
        await db.case.update({ where: { id: caseId }, data: { status: "ACTIVE" } });
      }
    });

    it("outbox/process ve process-retryable: ADMIN yalnız gördüğü dosyaların eylemlerini işler; ilişkisiz ADMIN hiçbirini işlemez", async () => {
      const due = { status: "failed", attemptCount: 1, nextRetryAt: new Date(Date.UTC(2026, 0, 1)) };
      const own = { pending: await mkAction(w.tA, c7, {}), failed: await mkAction(w.tA, c7, due) };
      const hiddenFailed = await mkAction(w.tA, w.c.c6, due);
      const before = await footprint(w.c.c6);

      expect((await http.post(w.u.admin, "/icrabot/v28/outbox/process?limit=50")).body).toEqual({ processed: [] });
      expect((await http.post(w.u.admin, "/icrabot/v28/outbox/process-retryable?limit=50")).body).toEqual({ processed: 0, success: 0, failed: 0, results: [] });
      expect(await actionStatus(own.pending)).toBe("pending");

      const processed = await http.post(adminOwner, "/icrabot/v28/outbox/process?limit=50");
      expect(processed.body.processed.map((r: { actionId: string }) => r.actionId)).toEqual([own.pending]);
      const retried = await http.post(adminOwner, "/icrabot/v28/outbox/process-retryable?limit=50");
      expect([retried.body.processed, retried.body.results[0].actionId]).toEqual([1, own.failed]);
      expect([await actionStatus(own.pending), await actionStatus(own.failed), await actionStatus(hiddenFailed)]).toEqual(["done", "done", "failed"]);
      expect(await footprint(w.c.c6)).toEqual(before);
    });

    it("işlem yetkisi ayrı kalır: ADMIN olmayan, dosyayı görse de kuyruğu işletemez (403)", async () => {
      for (const path of ["process", "process-retryable"]) expect((await http.post(w.u.link, `/icrabot/v28/outbox/${path}`)).status).toBe(403);
      expect(await actionStatus(row.c4.pending)).toBe("pending");
    });

    it("platform zamanlayıcısının kapsamı daralmaz: bütün büroların bekleyen eylemleri görülür", async () => {
      const seen = (await app.get(OutboxService).getPendingActions({ kind: "platform" }, 10_000)).map((a: { id: string }) => a.id);
      for (const k of ALL) expect([k, seen.includes(row[k].pending)]).toEqual([k, true]);
      expect(app.get(ActionHandlerService).getActiveLocks({ kind: "platform" }).length).toBeGreaterThanOrEqual(0);
    });
  });
});
