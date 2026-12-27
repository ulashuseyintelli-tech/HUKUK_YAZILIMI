// UyapExportModule grafiği kapsam modülünden `pdf-poppler`'ı yükleyebilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { KAPI } from '../../uyap/__tests__/uyap-ic-veri';
import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import * as request from "supertest";
import {
  A_CASE_KEYS,
  buildScopeApp,
  CASE_NOT_FOUND,
  CaseKey,
  createScopeWorld,
  expectHiddenResponse,
  scopeFlag,
  scopeHttp,
  ScopeWorld,
} from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { UyapExportModule } from "../uyap-export.module";

/**
 * K-EK-09 (owner 23.12.2026) — UYAP dışa aktarım uçları dosya görünüm kapsamını dolanamaz: gerçek HTTP (UyapExportModule +
 * ValidationPipe) + tek kullanımlık PostgreSQL; JWT yerine DB kimliği. Kabul kaynağı: F10 S02 adım 40 (ön doğrulama) ve
 * 41 (dışa aktarılabilir dosyalar) FAIL idi.
 *
 *  - `single`, `download/:caseId`, `validate/:caseId` → dosya kapsamı; kapsam dışı = var olmayan = AYNI 404 gövdesi;
 *  - `batch`, `batch/download` → gövdedeki dosyalardan biri bile görünmüyorsa aynı 404; hiçbir XML üretilmez, kaç dosyanın
 *    gizli olduğu söylenmez;
 *  - `exportable` → liste de toplam da yalnız görünür dosyalar (sınırdan ÖNCE süzülür).
 * Bayrak kapalı: bugünkü davranış aynen (karakterizasyon).
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("UYAP export case view scope requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("K-EK-09 — UYAP dışa aktarım uçları dosya görünüm kapsamı (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  const http = scopeHttp(() => app);
  const clientMark = (k: string) => `Muvekkil-${k}-${w.suffix} A.S.`;
  const debtorMark = (k: string) => `Borclu-${k}-${w.suffix} Ltd.`;
  /** Dosyayı ele veren işaretler: dosya no, kimlik, müvekkil ve borçlu adı. */
  const leaks = (k: CaseKey) => [w.fileNo(k), w.c[k], clientMark(k), debtorMark(k)];

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [UyapExportModule]);
    w = await createScopeWorld(db, "uyapexp");
    for (const k of [...A_CASE_KEYS, "b1"] as CaseKey[]) {
      const tenantId = k === "b1" ? w.tB : w.tA;
      const client = await db.client.create({
        data: { tenantId, type: "COMPANY", companyName: clientMark(k), displayName: clientMark(k), name: clientMark(k) } as never,
      });
      await db.caseClient.create({ data: { caseId: w.c[k], clientId: client.id } });
      const debtor = await db.debtor.create({ data: { tenantId, type: "COMPANY", name: debtorMark(k), companyName: debtorMark(k) } as never });
      await db.caseDebtor.create({ data: { caseId: w.c[k], debtorId: debtor.id } as never });
      await db.due.create({ data: { caseId: w.c[k], type: 'EXPENSE', amount: 777.43, currency: 'TRY', dueDate: new Date('2026-02-01'), accruesInterest: false } }); // 69-A: alacaksız dosyadan UYAP çıktısı yok
    }
  });

  afterAll(async () => {
    flag.restore();
    await app?.close();
    await w?.cleanup(async (tenants) => {
      for (const tenantId of tenants) {
        await db.caseDebtor.deleteMany({ where: { case: { tenantId } } }).catch(() => undefined);
        await db.caseClient.deleteMany({ where: { case: { tenantId } } }).catch(() => undefined);
        await db.debtor.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.client.deleteMany({ where: { tenantId } }).catch(() => undefined);
      }
    });
    await db?.$disconnect();
  });

  const text = (res: request.Response) => JSON.stringify(res.body ?? {}) + String(res.text ?? "");
  /** Tek dosyalık üç uç: [ad, çağrı]. */
  const SINGLE: Array<[string, (actor: string, caseId: string) => request.Test]> = [
    ["POST single", (a, id) => http.post(a, "/uyap-export/single", { caseId: id })],
    ["GET download/:caseId", (a, id) => http.get(a, `/uyap-export/download/${id}`)],
    ["GET validate/:caseId", (a, id) => http.get(a, `/uyap-export/validate/${id}`)],
  ];
  /** Kapsamı geçen istek: dosyaya ulaşılır, UYAP dosyasının verilmediği söylenir (kapsam yanıtı 404'tür). */
  const reached = (res: request.Response) => res.status !== 404 && res.body.code === KAPI && !res.body.xml;
  const BATCH: Array<[string, (actor: string, caseIds: string[]) => request.Test]> = [
    ["POST batch", (a, ids) => http.post(a, "/uyap-export/batch", { caseIds: ids })],
    ["POST batch/download", (a, ids) => http.post(a, "/uyap-export/batch/download", { caseIds: ids })],
  ];

  describe("bayrak KAPALI (varsayılan) — bugünkü davranış (karakterizasyon)", () => {
    beforeAll(() => flag.off());

    it.each(SINGLE)("%s: ilişkisiz kişi C6'yı dışa aktarır (kapı yok)", async (_name, call) => {
      const res = await call(w.u.nobody, w.c.c6);
      expect(reached(res)).toBe(true);
      expect(text(res)).not.toContain("CASE_VIEW_SCOPE");
    });

    it.each(BATCH)("%s: ilişkisiz kişi C4 + C6'yı toplu dışa aktarır; biri yoksa bugünkü 400", async (_name, call) => {
      const res = await call(w.u.nobody, [w.c.c4, w.c.c6]);
      expect(reached(res)).toBe(true);
      const missing = await call(w.u.nobody, [w.c.c4, w.missing]);
      expect([missing.status, missing.body.message]).toEqual([400, "1 dosya bulunamadı veya erişim yetkiniz yok"]);
    });

    it("dışa aktarılabilir dosyalar: ilişkisiz kişi büronun bütün dosyalarını ve büro toplamını görür", async () => {
      const res = await http.get(w.u.nobody, "/uyap-export/exportable");
      expect(res.status).toBe(200);
      expect([res.body.total, res.body.cases.length]).toEqual([A_CASE_KEYS.length, A_CASE_KEYS.length]);
      for (const k of A_CASE_KEYS) expect(text(res)).toContain(clientMark(k));
    });

    it("var olmayan dosya bugünkü yanıtı alır: ön doğrulama 200 + 'Dosya bulunamadı'; tek dışa aktarım 400", async () => {
      const v = await http.get(w.u.nobody, `/uyap-export/validate/${w.missing}`);
      expect([v.status, v.body.isValid, v.body.errors]).toEqual([200, false, ["Dosya bulunamadı"]]);
      const s = await http.post(w.u.nobody, "/uyap-export/single", { caseId: w.missing });
      expect([s.status, s.body.message]).toEqual([400, "Dosya bulunamadı"]);
    });
  });

  describe("bayrak AÇIK — dosya kapsamı dışa aktarımdan ÖNCE", () => {
    beforeAll(() => flag.on());

    it.each(SINGLE)("%s: kapsam dışı dosya var olmayanla aynı 404'ü alır (XML / müvekkil adı sızmaz)", async (_name, call) => {
      const hidden = await call(w.u.nobody, w.c.c6);
      expectHiddenResponse(hidden, CASE_NOT_FOUND, leaks("c6"));
      const missing = await call(w.u.nobody, w.missing);
      expect([missing.status, missing.body]).toEqual([hidden.status, hidden.body]);
      expect((await call(w.u.allow, w.missing)).body).toEqual(hidden.body);
    });

    it.each(SINGLE)("%s: D1 dallarının her biri yalnız kendi dosyalarında geçer", async (_name, call) => {
      for (const [label, actor, visible] of w.visibility) {
        for (const k of A_CASE_KEYS) {
          const res = await call(actor, w.c[k]);
          expect([label, k, visible.includes(k) ? reached(res) : res.status === 404]).toEqual([label, k, true]);
        }
      }
    });

    it.each(BATCH)("%s: listede tek bir kapsam dışı dosya bile varsa bütünü aynı 404; hiçbir XML üretilmez", async (_name, call) => {
      const mixed = await call(w.u.link, [w.c.c4, w.c.c6]);
      expectHiddenResponse(mixed, CASE_NOT_FOUND, [...leaks("c6"), ...leaks("c4"), "<"]);
      const missing = await call(w.u.link, [w.c.c4, w.missing]);
      expect([missing.status, missing.body]).toEqual([mixed.status, mixed.body]);
      expect((await call(w.u.allow, [w.c.c4, w.missing])).body).toEqual(mixed.body);
    });

    it.each(BATCH)("%s: bütün dosyalar görünürse çalışır; büro geneli izin bütün büroyu aktarır; DENY ilişkili dosyayla sınırlar", async (_name, call) => {
      const own = await call(w.u.link, [w.c.c4]);
      expect(reached(own)).toBe(true);
      const all = await call(w.u.allow, A_CASE_KEYS.map((k) => w.c[k]));
      expect(reached(all)).toBe(true);
      expectHiddenResponse(await call(w.u.deny, [w.c.c4, w.c.c5]), CASE_NOT_FOUND, leaks("c5"));
      expect(reached(await call(w.u.deny, [w.c.c4]))).toBe(true);
    });

    it("dışa aktarılabilir dosyalar: liste de toplam da yalnız görünür dosyalar (her D1 dalı)", async () => {
      for (const [label, actor, visible] of w.visibility) {
        const res = await http.get(actor, "/uyap-export/exportable");
        expect(res.status).toBe(200);
        expect([label, res.body.cases.map((c: { id: string }) => c.id).sort(), res.body.total]).toEqual([label, visible.map((k) => w.c[k]).sort(), visible.length]);
        for (const k of A_CASE_KEYS.filter((x) => !visible.includes(x))) for (const leak of leaks(k)) expect(text(res)).not.toContain(leak);
      }
    });

    it("süzme sınırdan ÖNCE: limit=1 olan ilişkili kişi kendi dosyasını görür (yeni kapsam dışı dosyalar yeri kapmaz)", async () => {
      const res = await http.get(w.u.link, "/uyap-export/exportable?limit=1");
      expect([res.body.cases.map((c: { id: string }) => c.id), res.body.total]).toEqual([[w.c.c4], 1]);
    });

    it("iki büro: büro B'nin büro geneli yetkilisi büro A dosyasına erişemez; kendi dosyasını görür", async () => {
      for (const [, call] of SINGLE) expectHiddenResponse(await call(w.v.allow, w.c.c4), CASE_NOT_FOUND, leaks("c4"));
      for (const [, call] of BATCH) expectHiddenResponse(await call(w.v.allow, [w.c.b1, w.c.c4]), CASE_NOT_FOUND, [...leaks("c4"), ...leaks("b1")]);
      const list = await http.get(w.v.allow, "/uyap-export/exportable");
      expect([list.body.cases.map((c: { id: string }) => c.id), list.body.total]).toEqual([[w.c.b1], 1]);
    });

    it("ilişki–dosya uyuşmazlığı: büro A kartının büro B dosyasındaki CaseLawyer satırı dışa aktarım yetkisi üretmez", async () => {
      for (const [, call] of SINGLE) expectHiddenResponse(await call(w.u.link, w.c.b1), CASE_NOT_FOUND, leaks("b1"));
      for (const [, call] of BATCH) expectHiddenResponse(await call(w.u.link, [w.c.b1]), CASE_NOT_FOUND, leaks("b1"));
    });

    it("salt okuyucu: bağlı olduğu dosyayı dışa aktarabilir, kapsam dışını aktaramaz (rol kapısı değişmedi)", async () => {
      for (const [, call] of SINGLE) {
        expect(reached(await call(w.u.viewer, w.c.c4))).toBe(true);
        expectHiddenResponse(await call(w.u.viewer, w.c.c6), CASE_NOT_FOUND, leaks("c6"));
      }
    });

    it("kimliksiz istek 401 (kapsam kapısı kimlik kapısının yerine geçmez)", async () => {
      expect((await http.anonymous("/uyap-export/exportable")).status).toBe(401);
    });
  });
});
