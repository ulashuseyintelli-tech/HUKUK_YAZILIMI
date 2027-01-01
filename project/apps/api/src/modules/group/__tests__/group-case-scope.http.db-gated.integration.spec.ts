// Dosya modülü grafiği `pdf-poppler`'ı yükleyebilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import * as request from "supertest";
import { buildScopeApp, CASE_NOT_FOUND, CaseKey, createScopeWorld, expectHiddenResponse, scopeFlag, scopeHttp, ScopeWorld } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { GroupModule } from "../group.module";

/**
 * K-EK-09 (owner 23.12.2026): dosyaya grup atama / kaldırma dosya kapsamı ister; grup tanımının içine gömülen DOSYA satırları
 * (büro dosya no + icra dosya no) yalnız aktöre görünen dosyalardan gelir. Gerçek HTTP + tek kullanımlık PostgreSQL.
 *
 * Grup TANIMLARI büro düzeyidir (owner kapsam dışı kararı): tanım listesi, tanımın adı ve dosya SAYISI herkese aynıdır; tanım
 * oluşturma / değiştirme / kapatma dosyaya bağlı değildir. Kimliği belli dosya satırı o istisnanın parçası değildir (R03 §3).
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Group case scope requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

type Target = CaseKey | "missing";

describeDb("K-EK-09 — dosya grubu atama ve grup tanımındaki dosya satırları (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  let groupId: string;
  let otherGroupId: string;
  const flag = scopeFlag();
  const http = scopeHttp(() => app);
  const send = (method: "post" | "delete" | "put", actor: string, path: string, body: object = {}) => request(app.getHttpServer())[method](path).set("x-test-user-id", actor).send(body);
  const link = (k: Target, id = otherGroupId) => `/cases/${k === "missing" ? w.missing : w.c[k]}/groups/${id}`;
  const links = () => db.caseGroup.findMany({ where: { case: { tenantId: { in: [w.tA, w.tB] } } }, orderBy: { id: "asc" } });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [GroupModule]);
    w = await createScopeWorld(db, "grup");
    groupId = (await db.groupDefinition.create({ data: { tenantId: w.tA, name: `Grup ${w.suffix}` } })).id;
    otherGroupId = (await db.groupDefinition.create({ data: { tenantId: w.tA, name: `Grup iki ${w.suffix}` } })).id;
    for (const k of ["c1", "c4", "c6"] as CaseKey[]) {
      await db.case.update({ where: { id: w.c[k] }, data: { executionFileNumber: `ICRA-${k}-${w.suffix}` } });
      await db.caseGroup.create({ data: { caseId: w.c[k], groupId } });
    }
  });

  afterAll(async () => {
    flag.restore();
    await app?.close();
    await w?.cleanup(async (tenants) => {
      await db.caseGroup.deleteMany({ where: { case: { tenantId: { in: tenants } } } });
      await db.groupDefinition.deleteMany({ where: { tenantId: { in: tenants } } });
    });
    await db?.$disconnect();
  });

  it("bayrak KAPALI (varsayılan): ilişkisiz kişi C6'ya grup atar ve kaldırır; tanım yanıtı bütün dosyaları gösterir", async () => {
    flag.off();
    expect((await send("post", w.u.nobody, link("c6"))).status).toBe(201);
    expect((await send("delete", w.u.nobody, link("c6"))).status).toBe(200);
    expect((await send("post", w.u.nobody, link("missing"))).status).toBe(404);
    const seen = (await http.get(w.u.nobody, `/groups/${groupId}`)).body.data;
    expect(seen.caseGroups.map((row: { case: { id: string } }) => row.case.id).sort()).toEqual([w.c.c1, w.c.c4, w.c.c6].sort());
  });

  describe("bayrak AÇIK", () => {
    beforeAll(() => flag.on());

    it("atama / kaldırma: kapsam dışı dosya = olmayan dosya = aynı 404 (grup var ya da yok); bağ satırı değişmez", async () => {
      const before = await links();
      const leaks = [w.fileNo("c6"), w.c.c6];
      for (const actor of [w.u.nobody, w.u.link, w.u.deny, w.u.noView, w.u.admin, w.v.allow]) {
        for (const id of [groupId, otherGroupId, w.missing]) {
          expectHiddenResponse(await send("post", actor, link("c6", id)), CASE_NOT_FOUND, leaks);
          expectHiddenResponse(await send("delete", actor, link("c6", id)), CASE_NOT_FOUND, leaks);
        }
      }
      for (const [actor, k] of [[w.u.allow, "missing"], [w.u.link, "b1"]] as Array<[string, Target]>) {
        expectHiddenResponse(await send("post", actor, link(k)), CASE_NOT_FOUND, [w.c.b1]);
        expectHiddenResponse(await send("delete", actor, link(k)), CASE_NOT_FOUND, [w.c.b1]);
      }
      expect(await links()).toEqual(before);
    });

    it("dosyayı gören atar ve kaldırır (Dosya Sorumlusu / oluşturan / CaseLawyer / CaseStaff / DENY + ilişki / büro geneli izin)", async () => {
      for (const [actor, k] of [[w.u.resp, "c1"], [w.u.creator, "c3"], [w.u.link, "c4"], [w.u.staff, "c5"], [w.u.deny, "c4"], [w.u.allow, "c6"]] as Array<[string, CaseKey]>) {
        expect([k, (await send("post", actor, link(k))).status]).toEqual([k, 201]);
        expect(await db.caseGroup.count({ where: { caseId: w.c[k], groupId: otherGroupId } })).toBe(1);
        expect([k, (await send("delete", actor, link(k))).status]).toEqual([k, 200]);
        expect(await db.caseGroup.count({ where: { caseId: w.c[k], groupId: otherGroupId } })).toBe(0);
      }
    });

    it("GET /groups/:id: gömülü dosya satırları yalnız görünen dosyalardan; dosya sayısı (toplulaştırılmış) ve tanım değişmez", async () => {
      const seen = async (actor: string) => (await http.get(actor, `/groups/${groupId}`)).body.data;
      for (const [actor, keys] of [[w.u.nobody, []], [w.u.admin, []], [w.u.noView, []], [w.u.link, ["c4"]], [w.u.deny, ["c4"]], [w.u.resp, ["c1"]], [w.u.allow, ["c1", "c4", "c6"]]] as Array<[string, CaseKey[]]>) {
        const data = await seen(actor);
        expect(data.caseGroups.map((row: { case: { id: string } }) => row.case.id).sort()).toEqual(keys.map((k) => w.c[k]).sort());
        expect([data.name, data._count.caseGroups]).toEqual([`Grup ${w.suffix}`, 3]);
        for (const k of (["c1", "c4", "c6"] as CaseKey[]).filter((key) => !keys.includes(key))) for (const leak of [w.fileNo(k), w.c[k], `ICRA-${k}-${w.suffix}`]) expect(JSON.stringify(data)).not.toContain(leak);
      }
      expect((await http.get(w.v.allow, `/groups/${groupId}`)).body.message).toBe("Grup bulunamadı");
    });

    it("VIEWER atama / kaldırma yapamaz: ilişkili dosyada, kapsam dışında ve olmayan dosyada aynı 403", async () => {
      const before = await links();
      for (const k of ["c4", "c6", "missing"] as Target[]) for (const method of ["post", "delete"] as const) expect((await send(method, w.u.viewer, link(k))).body.code).toBe("VIEWER_WRITE_DENIED");
      expect(await links()).toEqual(before);
    });

    it("grup TANIMI yazımı büro düzeyidir: ilişkisiz kişi oluşturur, değiştirir, kapatır; dosya bağı ve dosya bilgisi üretmez", async () => {
      const before = await links();
      const created = await send("post", w.u.nobody, "/groups", { name: "Yeni", caseIds: [w.c.c6], caseId: w.c.c6 });
      expect(created.status).toBe(201);
      const updated = await send("put", w.u.nobody, `/groups/${created.body.data.id}`, { name: "Yeni ad" });
      const closed = await send("delete", w.u.nobody, `/groups/${groupId}`);
      expect([updated.body.data.name, closed.body]).toEqual(["Yeni ad", { success: true, message: "Grup silindi" }]);
      for (const res of [created, updated, closed]) expect(JSON.stringify(res.body)).not.toContain(w.fileNo("c6"));
      expect(await links()).toEqual(before);
    });
  });

  describe("grup tanımına müvekkil bağlama: görülmeyen müvekkil var olmayanla aynı yanıtı alır", () => {
    const CLIENT_NOT_FOUND = "Müvekkil bulunamadı";
    let seen: string, hidden: string, inactive: string, foreign: string;
    const definitions = () => db.groupDefinition.findMany({ where: { tenantId: { in: [w.tA, w.tB] } }, orderBy: { id: "asc" } });
    beforeAll(async () => {
      const mk = async (key: string, caseKey: CaseKey, tenantId = w.tA, isActive = true) => {
        const { id } = await db.client.create({ data: { tenantId, type: "COMPANY", companyName: `${key}-${w.suffix}`, displayName: `${key}-${w.suffix}`, isActive } });
        await db.caseClient.create({ data: { caseId: w.c[caseKey], clientId: id } });
        return id;
      };
      seen = await mk("gorulen", "c4"); hidden = await mk("gorulmeyen", "c1"); inactive = await mk("pasif", "c4", w.tA, false); foreign = await mk("yabanci", "b1", w.tB);
    });

    it.each(["KAPALI", "AÇIK"] as const)("dosya kapsamı bayrağı %s: POST / PUT ayrım yapmaz ve müvekkili bağlamaz", async (state) => {
      if (state === "AÇIK") flag.on(); else flag.off();
      const before = await definitions();
      for (const [method, path] of [["post", "/groups"], ["put", `/groups/${groupId}`], ["put", `/groups/${w.missing}`]] as const) {
        const call = (actor: string, clientId: string) => send(method, actor, path, { name: "Bağlanamaz", clientId });
        const absent = await call(w.u.link, w.missing);
        expect([absent.status, absent.body.message]).toEqual([404, CLIENT_NOT_FOUND]);
        for (const [actor, clientId] of [[w.u.link, hidden], [w.u.link, inactive], [w.u.link, foreign], [w.u.nobody, seen], [w.u.admin, seen]]) {
          const response = await call(actor, clientId);
          expect([response.status, response.body]).toEqual([absent.status, absent.body]);
        }
      }
      expect(await definitions()).toEqual(before);
    });

    it("müvekkili gören kişi bağlar ve değiştirir; müvekkilsiz gövde ve bağı kaldırma herkese açık kalır", async () => {
      const created = await send("post", w.u.link, "/groups", { name: `Bağlı ${w.suffix}`, clientId: seen });
      expect([created.status, created.body.data.clientId]).toEqual([201, seen]);
      const path = `/groups/${created.body.data.id}`;
      expect((await send("put", w.u.link, path, { name: "Yeni ad", clientId: seen })).body.data).toMatchObject({ name: "Yeni ad", clientId: seen });
      const renamed = (await send("put", w.u.nobody, path, { name: "Öteki ad" })).body.data;
      expect(renamed.name).toBe("Öteki ad");
      expect(renamed).not.toHaveProperty("clientId");
      expect((await db.groupDefinition.findUnique({ where: { id: created.body.data.id } }))?.clientId).toBe(seen);
      expect((await send("put", w.u.nobody, path, { clientId: null })).body.data).toMatchObject({ clientId: null });
      expect((await send("post", w.u.nobody, "/groups", { name: `Genel ${w.suffix}` })).status).toBe(201);
    });

    it.each(["KAPALI", "AÇIK"] as const)("dosya kapsamı bayrağı %s: okuma uçları görülmeyen müvekkili vermez; süzgeç onu var olmayandan ayırmaz", async (state) => {
      if (state === "AÇIK") flag.on(); else flag.off();
      const ids: string[] = [];
      try {
        const own: Record<string, string> = {};
        for (const [key, clientId] of Object.entries({ seen, hidden, inactive })) {
          for (const isGlobal of [true, false]) {
            const { id } = await db.groupDefinition.create({ data: { tenantId: w.tA, name: `Okuma ${key} ${isGlobal}`, clientId, isGlobal } });
            ids.push(id); if (!isGlobal) own[key] = id;
          }
        }
        const list = async (actor: string, query = "") => { const r = await http.get(actor, `/groups${query}`); expect(r.status).toBe(200); return r.body.data as Array<{ id: string; clientId?: string | null }>; };
        for (const actor of [w.u.link, w.u.nobody, w.u.admin, w.u.viewer]) {
          const sees = actor === w.u.link;
          const rows = await list(actor);
          // Tanım satırı büro düzeyidir ve kalır; yalnız görülmeyen müvekkilin kimliği çıkar.
          expect(ids.every((id) => rows.some((row) => row.id === id))).toBe(true);
          for (const leak of [hidden, inactive, ...(sees ? [] : [seen])]) expect(JSON.stringify(rows)).not.toContain(leak);
          expect(rows.find((row) => row.id === own.seen)?.clientId).toBe(sees ? seen : undefined);
          expect(rows.find((row) => row.id === groupId || row.id === otherGroupId)).toMatchObject({ clientId: null });
          const absent = await list(actor, `?clientId=${w.missing}`);
          for (const clientId of [hidden, inactive, foreign, ...(sees ? [] : [seen])]) expect(await list(actor, `?clientId=${clientId}`)).toEqual(absent);
          expect((await list(actor, `?clientId=${seen}`)).some((row) => row.id === own.seen)).toBe(sees);
          const detail = await http.get(actor, `/groups/${own.hidden}`);
          expect([detail.status, detail.body.data.id]).toEqual([200, own.hidden]);
          expect(JSON.stringify(detail.body)).not.toContain(hidden);
          expect((await http.get(actor, `/groups/${own.seen}`)).body.data.clientId).toBe(sees ? seen : undefined);
          // Süzgeç yalnız düz kimlik alır; nesne / dizi biçimi sorgu işlecine dönüşmez.
          for (const query of [`?clientId[equals]=${hidden}`, `?clientId[not]=${w.missing}`, `?clientId=${hidden}&clientId=${w.missing}`]) {
            const bad = await http.get(actor, `/groups${query}`);
            expect([bad.status, bad.body.message]).toEqual([400, "Geçersiz müvekkil"]);
          }
        }
      } finally {
        await db.groupDefinition.deleteMany({ where: { id: { in: ids } } });
      }
    });
  });
});
