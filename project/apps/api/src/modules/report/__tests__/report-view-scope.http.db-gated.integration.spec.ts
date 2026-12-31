// Belge modülleri grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import * as request from "supertest";
import { A_CASE_KEYS, ACaseKey, CASE_NOT_FOUND, CaseKey, ScopeWorld, buildScopeApp, createScopeWorld, expectHiddenResponse, scopeFlag, scopeHttp } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { AiModule } from "../../ai/ai.module";
import { CaseModule } from "../../case/case.module";
import { CASE_VIEW_ALL_KEY } from "../../case/case-view-scope";
import { RiskModule } from "../../risk/risk.module";
import { ReportController } from "../report.controller";
import { ReportModule } from "../report.module";
import { ReportService } from "../report.service";
import { grantClientFinance } from '../../../../test/finance-access';

/**
 * FINAL R03 — K-EK-09 (seçenek 3 + owner talimatı R03 §3): raporlar ve sayaçlar aktörün görebildiği dosyalardan üretilir.
 *  · satır / dosya döndüren raporlar kapsam dışı dosyayı göstermez; tek dosya raporu kapsam dışında var olmayanla aynı 404'ü verir;
 *  · toplam döndüren uçlar da kapsamlıdır; büro geneli toplam yalnız `office.cases.view_all` ALLOW ile döner (ADMIN rolü tek
 *    başına açmaz, DENY baskındır);
 *  · bayrak kapalıyken bugünkü yanıt aynen sürer; bayrak açık + kapsam servisi yok → 403.
 * Gerçek HTTP + tek kullanımlık PostgreSQL; bütün veri sentetik. Her dosyanın tutarı ikinin kuvvetidir: toplam, hangi dosyaların
 * sayıldığını tek başına belirler. `sum(k)` beklenen toplamı, görünür küme `w.visibility` (test/p3-scope-world.ts) verir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Report view scope tests require TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

const ALL = [...A_CASE_KEYS, "b1"] as CaseKey[];
const AMOUNT: Record<CaseKey, number> = { c1: 100, c3: 200, c4: 400, c5: 800, c6: 1600, b1: 3200 };
const RISK_SCORE: Record<CaseKey, number> = { c1: 10, c3: 30, c4: 60, c5: 80, c6: 90, b1: 95 };
const CLOSED: CaseKey[] = ["c3", "c6"]; // HITAM + status CLOSED; diğerleri DERDEST + ACTIVE
const sum = (keys: CaseKey[]) => keys.reduce((total, k) => total + AMOUNT[k], 0);
const open = (keys: CaseKey[]) => keys.filter((k) => !CLOSED.includes(k));
const sorted = <T>(values: T[]) => [...values].sort();
/** Boş kümede satır hiç yoktur; aksi hâlde tek satır (bütün dosyalar aynı risk / etiket / aşamadadır). */
const one = <T>(keys: CaseKey[], row: T): T[] => (keys.length ? [row] : []);

describeDb("K-EK-09 — raporlar ve sayaçlar dosya görünüm kapsamında (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(300_000);
  const flag = scopeFlag();
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  let group: { a: string; b: string };
  const client = {} as Record<CaseKey, { id: string; name: string }>;
  const http = scopeHttp(() => app);

  /** Uç → gövdeden okunan sayı / satır ve aynı değerin görünür kümeden beklenen karşılığı. */
  type Probe = { path: () => string; read: (body: any) => unknown; expected: (keys: ACaseKey[]) => unknown };
  const PROBES: Record<string, Probe> = {
    "GET /cases/stats": {
      path: () => "/cases/stats",
      read: (b) => b,
      expected: (k) => ({ total: k.length, active: open(k).length, closed: k.length - open(k).length, thisMonth: k.length, ownerless: k.filter((x) => x !== "c1" && x !== "c5").length, legalResponsibleMissing: k.includes("c5") ? 1 : 0 }),
    },
    "GET /risk/stats": {
      path: () => "/risk/stats",
      read: (b) => b,
      expected: (k) => {
        const scores = open(k).map((x) => RISK_SCORE[x]);
        const between = (lo: number, hi: number) => scores.filter((s) => s >= lo && s < hi).length;
        return {
          totalCases: scores.length,
          averageRiskScore: scores.length ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : null, // S30: puan yoksa 0 ortalama yazılmaz
          notCalculated: 0,
          distribution: { low: between(0, 25), medium: between(25, 50), high: between(50, 75), critical: between(75, 101) },
        };
      },
    },
    "GET /ai/stats": {
      path: () => "/ai/stats",
      read: (b) => ({ total: b.data.totalDecisions, ok: b.data.successfulDecisions }),
      expected: (k) => ({ total: k.length, ok: open(k).length }),
    },
    "GET /reports/dashboard": {
      path: () => "/reports/dashboard",
      read: ({ data: d }) => ({ total: d.totalCases, active: d.activeCases, closed: d.closedCases, collected: Number(d.totalCollection), types: d.byTakipTuru }),
      expected: (k) => ({ total: k.length, active: open(k).length, closed: k.length - open(k).length, collected: sum(k), types: one(k, { takipTuru: "İlamsız K09", count: k.length }) }),
    },
    "GET /reports/risk-summary": {
      path: () => "/reports/risk-summary",
      read: ({ data: d }) => ({ active: d.totalActive, high: d.summary.high, amount: d.distribution[0].totalAmount }),
      expected: (k) => ({ active: open(k).length, high: open(k).length, amount: sum(open(k)) }),
    },
    "GET /reports/collection-summary": {
      path: () => "/reports/collection-summary",
      read: ({ data: d }) => ({ count: d.periodCount, period: d.periodTotal, all: d.allTimeTotal, currency: d.currency }),
      expected: (k) => ({ count: k.length, period: sum(k), all: sum(k), currency: k.length ? "TRY" : null }),
    },
    "GET /reports/client": {
      path: () => "/reports/client",
      read: ({ data: d }) => ({ total: d.total, stages: d.byAsama.map((r: any) => [r.asama, r.count, Number(r.totalAmount)]), labels: d.byDurumEtiketi.map((r: any) => [r.durumEtiketi, r.count]), risks: d.byRisk.map((r: any) => [r.risk, r.count, Number(r.totalAmount)]) }),
      expected: (k) => ({ total: k.length, stages: one(k, ["Aşama K09", k.length, sum(k)]), labels: one(k, ["Etiket K09", k.length]), risks: one(k, ["Yüksek K09", k.length, sum(k)]) }),
    },
    "GET /reports/risk": {
      path: () => "/reports/risk",
      read: ({ data: d }) => ({ ids: sorted(d.cases.map((c: any) => c.id)), summary: d.summary.map((r: any) => [r.count, Number(r.totalAmount)]) }),
      expected: (k) => ({ ids: sorted(k.map((x) => w.c[x])), summary: one(k, [k.length, sum(k)]) }),
    },
    "GET /reports/durum-etiketi": {
      path: () => "/reports/durum-etiketi",
      read: ({ data }) => data.map((r: any) => ({ label: r.durumEtiketi, count: r.count, ids: sorted(r.cases.map((c: any) => c.id)) })),
      expected: (k) => one(k, { label: "Etiket K09", count: k.length, ids: sorted(k.map((x) => w.c[x])) }),
    },
    "GET /reports/cases-with-summary": {
      path: () => "/reports/cases-with-summary",
      read: ({ data }) => sorted(data.map((c: any) => c.fileNumber)),
      expected: (k) => sorted(k.map((x) => w.fileNo(x))),
    },
    "GET /reports/group/:groupId": {
      path: () => `/reports/group/${group.a}`,
      read: ({ data: d }) => ({ total: d.totalCases, amount: d.totalAmount, collected: d.totalCollection, stages: d.byAsama }),
      expected: (k) => ({ total: k.length, amount: sum(k), collected: sum(k), stages: one(k, { asama: "Aşama K09", count: k.length }) }),
    },
    "GET /reports/collection-history": {
      path: () => "/reports/collection-history",
      read: ({ data: d }) => ({ files: sorted(d.collections.map((c: any) => c.caseFileNumber)), total: d.summary.totalCollected, channels: d.byChannel.map((c: any) => c.count) }),
      expected: (k) => ({ files: sorted(k.map((x) => w.fileNo(x))), total: sum(k), channels: one(k, k.length) }),
    },
  };
  const PROBE_NAMES = Object.keys(PROBES);
  const SINGLE_CASE: Array<[string, (id: string) => string]> = [
    ["GET /reports/case-debt/:caseId", (id) => `/reports/case-debt/${id}`],
    ["GET /reports/debt-change/:caseId", (id) => `/reports/debt-change/${id}?from=2026-01-01`],
    ["GET /reports/interest/:caseId", (id) => `/reports/interest/${id}`],
  ];

  const okBody = async (actor: string, path: string) => {
    const res = await http.get(actor, path);
    if (res.status !== 200) throw new Error(`${path} → ${res.status} ${JSON.stringify(res.body)}`);
    return res;
  };
  /** Yanıtta görünmeyen dosyaların kimliği, numarası, müvekkili ve öteki büronun hiçbir işareti bulunmaz. */
  const expectNoLeak = (res: request.Response, visible: CaseKey[]) => {
    const text = JSON.stringify(res.body) + String(res.text ?? "");
    for (const k of ALL.filter((x) => !visible.includes(x))) for (const mark of [w.c[k], w.fileNo(k), client[k].id, client[k].name]) expect(text).not.toContain(mark);
  };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL! } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [CaseModule, ReportModule, RiskModule, AiModule]);
    w = await createScopeWorld(db, "kek09r");
    const now = new Date();
    const seedOffice = async (tenantId: string, keys: CaseKey[]) => {
      const takipTuruId = (await db.lookupTakipTuru.create({ data: { tenantId, code: "K09", name: "İlamsız K09" } })).id;
      const asamaId = (await db.lookupAsama.create({ data: { tenantId, code: "K09", name: "Aşama K09" } })).id;
      const riskId = (await db.lookupRisk.create({ data: { tenantId, code: "YUKSEK", name: "Yüksek K09" } })).id;
      const durumEtiketiId = (await db.lookupDurumEtiketi.create({ data: { tenantId, code: "K09", name: "Etiket K09" } })).id;
      const groupId = (await db.groupDefinition.create({ data: { tenantId, name: `Grup K09 ${tenantId}` } })).id;
      for (const k of keys) {
        const name = `Sentetik Müvekkil ${k} ${w.suffix}`;
        client[k] = { id: (await db.client.create({ data: { tenantId, name, displayName: name, type: "INDIVIDUAL" } as never })).id, name };
        await db.caseClient.create({ data: { caseId: w.c[k], clientId: client[k].id, role: "ALACAKLI" } });
        await db.caseGroup.create({ data: { caseId: w.c[k], groupId } });
        await db.collection.create({ data: { tenantId, caseId: w.c[k], amount: AMOUNT[k], currency: "TRY", type: "TAHSILAT", channel: "BANKA", status: "CONFIRMED", date: now, idempotencyKey: `kek09r-${k}-${w.suffix}` } as never });
        await db.decisionLog.create({ data: { caseId: w.c[k], decisionType: "NEXT_ACTION", decision: `KARAR-${k}-${w.suffix}`, isAutomatic: true, confidence: 80, outcome: CLOSED.includes(k) ? "FAILED" : "SUCCESS" } as never });
        await db.case.update({
          where: { id: w.c[k] },
          data: {
            clientId: client[k].id, principalAmount: AMOUNT[k], riskScore: RISK_SCORE[k], takipTuruId, asamaId, riskId, durumEtiketiId,
            ...(CLOSED.includes(k) ? { caseStatus: "HITAM", status: "CLOSED" } : {}),
            ...(k === "c5" ? { responsibleStaffId: w.staff.staff } : {}),
          },
        });
      }
      return groupId;
    };
    group = { a: await seedOffice(w.tA, [...A_CASE_KEYS]), b: await seedOffice(w.tB, ["b1"]) };
    // Soru 17-B: aktörler KENDİ bürolarının müvekkillerinde mali izinlidir; sonucu daraltan yalnız dosya görünüm kapsamıdır.
    for (const key of ["admin", "resp", "creator", "link", "staff", "noView", "allow", "deny", "nobody", "viewer"] as const) {
      await grantClientFinance(db, w.tA, w.u[key], ...A_CASE_KEYS.map((k) => client[k].id));
    }
    for (const key of ["allow", "nobody"] as const) await grantClientFinance(db, w.tB, w.v[key], client.b1.id);
  });

  afterEach(() => flag.restore());

  afterAll(async () => {
    flag.restore();
    await w?.cleanup(async (tenants) => {
      for (const tenantId of tenants) {
        await db.collection.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.case.updateMany({ where: { tenantId }, data: { clientId: null, takipTuruId: null, asamaId: null, riskId: null, durumEtiketiId: null, responsibleStaffId: null } }).catch(() => undefined);
        await db.caseClient.deleteMany({ where: { case: { tenantId } } }).catch(() => undefined);
        await db.client.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.groupDefinition.deleteMany({ where: { tenantId } }).catch(() => undefined);
        for (const model of [db.lookupTakipTuru, db.lookupAsama, db.lookupRisk, db.lookupDurumEtiketi]) await (model as any).deleteMany({ where: { tenantId } }).catch(() => undefined);
      }
    });
    await app?.close();
    await db?.$disconnect();
  });

  describe.each(PROBE_NAMES)("%s", (name) => {
    const probe = PROBES[name];

    it("bayrak kapalı: her rol bugünkü büro geneli sonucu alır (öteki büro hariç)", async () => {
      flag.off();
      for (const actor of [w.u.nobody, w.u.admin, w.u.viewer]) {
        const res = await okBody(actor, probe.path());
        expect(probe.read(res.body)).toEqual(probe.expected([...A_CASE_KEYS]));
        expectNoLeak(res, [...A_CASE_KEYS]);
      }
    });

    it("bayrak açık: sonuç yalnız aktörün görebildiği dosyalardan üretilir; büro geneli yalnız office.cases.view_all ALLOW ile", async () => {
      flag.on();
      for (const [label, actor, keys] of w.visibility) {
        const res = await okBody(actor, probe.path());
        expect([label, probe.read(res.body)]).toEqual([label, probe.expected(keys)]);
        expectNoLeak(res, keys);
      }
      const viewer = await okBody(w.u.viewer, probe.path());
      expect(probe.read(viewer.body)).toEqual(probe.expected(["c4"]));
      expectNoLeak(viewer, ["c4"]);
    });
  });

  it("dosya listesinin toplamı ile bütün dosya sayaçları aynıdır (aynı aktör, aynı kapsam)", async () => {
    flag.on();
    for (const [label, actor, keys] of w.visibility) {
      const [list, stats, dashboard, risk] = await Promise.all(["/cases", "/cases/stats", "/reports/dashboard", "/reports/risk-summary"].map((path) => okBody(actor, path)));
      expect([label, list.body.meta.total, stats.body.total, dashboard.body.data.totalCases]).toEqual([label, keys.length, keys.length, keys.length]);
      expect(risk.body.data.totalActive).toBe(stats.body.active);
    }
  });

  it("öteki büronun büro geneli izinli kullanıcısı yalnız kendi bürosunun toplamını görür", async () => {
    flag.on();
    const res = await okBody(w.v.allow, "/reports/dashboard");
    expect([res.body.data.totalCases, Number(res.body.data.totalCollection)]).toEqual([1, AMOUNT.b1]);
    expect((await okBody(w.v.nobody, "/reports/dashboard")).body.data.totalCases).toBe(0);
    expect((await okBody(w.v.allow, `/reports/group/${group.a}`)).body).toEqual((await okBody(w.v.allow, `/reports/group/${w.missing}`)).body);
  });

  describe.each(SINGLE_CASE)("%s", (_name, path) => {
    it("bayrak kapalı: büro içindeki her dosya 200 (bugünkü sonuç); öteki büro ve var olmayan aynı 404", async () => {
      flag.off();
      for (const k of A_CASE_KEYS) expect((await http.get(w.u.nobody, path(w.c[k]))).status).toBe(200);
      for (const id of [w.c.b1, w.missing]) expectHiddenResponse(await http.get(w.u.nobody, path(id)), CASE_NOT_FOUND, [w.fileNo("b1")]);
    });

    it("bayrak açık: görünür dosya 200, kapsam dışı ve öteki büro var olmayanla aynı 404", async () => {
      flag.on();
      for (const [, actor, keys] of w.visibility) {
        for (const k of A_CASE_KEYS) {
          const res = await http.get(actor, path(w.c[k]));
          if (keys.includes(k)) expect([res.status, res.body.data?.caseInfo?.id]).toEqual([200, w.c[k]]);
          else expectHiddenResponse(res, CASE_NOT_FOUND, [w.fileNo(k), w.c[k], client[k].name]);
        }
        for (const id of [w.c.b1, w.missing]) expectHiddenResponse(await http.get(actor, path(id)), CASE_NOT_FOUND, [w.fileNo("b1"), w.c.b1]);
      }
    });
  });

  describe("kullanıcının verdiği süzgeç kapsamı genişletmez ve kapsam dışı kaydın varlığını göstermez", () => {
    it("cases-with-summary: dosya no / müvekkil adı araması (OR süzgeci) yalnız görünen dosyada bulur", async () => {
      flag.on();
      const search = async (actor: string, text: string) => (await okBody(actor, `/reports/cases-with-summary?search=${encodeURIComponent(text)}`)).body.data.map((c: any) => c.id);
      for (const k of A_CASE_KEYS) {
        for (const text of [w.fileNo(k), client[k].name]) {
          expect(await search(w.u.link, text)).toEqual(k === "c4" ? [w.c.c4] : []);
          expect(await search(w.u.allow, text)).toEqual([w.c[k]]);
        }
      }
    });

    it("cases-with-summary?fileNo: rapor ekranı dosyayı büro ya da icra numarasından bulur; tam eşleşme ister, kapsam dışını var olmayandan ayırmaz (D09-4)", async () => {
      flag.on();
      const icraNo = `2026/${w.suffix}`;
      await db.case.updateMany({ where: { id: { in: [w.c.c1, w.c.c4, w.c.b1] } }, data: { executionFileNumber: icraNo } });
      const find = async (actor: string, text: string) => (await okBody(actor, `/reports/cases-with-summary?fileNo=${encodeURIComponent(text)}`)).body.data;
      try {
        for (const k of A_CASE_KEYS) {
          for (const text of [w.fileNo(k), w.c[k]]) {
            expect((await find(w.u.allow, ` ${text} `)).map((c: any) => c.id)).toEqual([w.c[k]]);
            expect((await find(w.u.link, text)).map((c: any) => c.id)).toEqual(k === "c4" ? [w.c.c4] : []);
          }
        }
        expect(sorted((await find(w.u.allow, icraNo.toUpperCase())).map((c: any) => c.id))).toEqual(sorted([w.c.c1, w.c.c4]));
        expect((await find(w.u.link, icraNo)).map((c: any) => [c.id, c.executionFileNumber])).toEqual([[w.c.c4, icraNo]]);
        expect(await find(w.u.allow, w.fileNo("c4").slice(0, -1))).toEqual([]);
      } finally {
        await db.case.updateMany({ where: { executionFileNumber: icraNo }, data: { executionFileNumber: null } });
      }
    });

    it("cases-with-summary?fileNo: % ve _ joker değildir; Türkçe büyük / küçük harf ayrımı aranmaz (D09-Y5, D09-Y6)", async () => {
      flag.on();
      const find = async (text: string) => (await okBody(w.u.allow, `/reports/cases-with-summary?fileNo=${encodeURIComponent(text)}`)).body.data.map((c: any) => c.id);
      const eski = await db.case.findUniqueOrThrow({ where: { id: w.c.c1 }, select: { fileNumber: true } });
      const no = `İŞ-ÇIĞ/${w.suffix}`;
      try {
        await db.case.update({ where: { id: w.c.c1 }, data: { fileNumber: no } });
        for (const text of [no, `iş-çığ/${w.suffix}`, `İş-Çığ/${w.suffix.toUpperCase()}`]) expect({ text, ids: await find(text) }).toEqual({ text, ids: [w.c.c1] });
        for (const text of ["%", "%%", "_", `İŞ_ÇIĞ/${w.suffix}`, `İŞ-Ç_Ğ/${w.suffix}`, `İŞ-%${w.suffix}`, "\\", `iz-çığ/${w.suffix}`]) expect({ text, ids: await find(text) }).toEqual({ text, ids: [] });
        await db.case.update({ where: { id: w.c.c1 }, data: { fileNumber: `A%B_C\\D-${w.suffix}` } });
        expect(await find(`a%b_c\\d-${w.suffix}`)).toEqual([w.c.c1]);
      } finally {
        await db.case.update({ where: { id: w.c.c1 }, data: { fileNumber: eski.fileNumber } });
      }
    });

    it("client: kapsam dışı müvekkil var olmayan müvekkille aynı gövdeyi alır (total 0)", async () => {
      flag.on();
      const report = async (actor: string, id: string) => (await okBody(actor, `/reports/client?clientId=${id}`)).body;
      const missing = await report(w.u.link, w.missing);
      expect(missing.data.total).toBe(0);
      for (const k of ["c1", "c3", "c5", "c6", "b1"] as CaseKey[]) expect(await report(w.u.link, client[k].id)).toEqual(missing);
      expect((await report(w.u.link, client.c4.id)).data.total).toBe(1);
      expect((await report(w.u.allow, client.c6.id)).data.total).toBe(1);
    });

    it("collection-history: kapsam dışı dosya kimliği var olmayan dosyayla aynı durum ve gövdeyi alır", async () => {
      flag.on();
      const history = async (id: string) => {
        const res = await okBody(w.u.link, `/reports/collection-history?caseId=${id}`);
        return { ...res.body.data, generatedAt: null };
      };
      const missing = await history(w.missing);
      expect(missing.collections).toEqual([]);
      for (const k of ["c1", "c6", "b1"] as CaseKey[]) expect(await history(w.c[k])).toEqual(missing);
      expect((await history(w.c.c4)).collections.map((c: any) => c.caseFileNumber)).toEqual([w.fileNo("c4")]);
    });

    it("tahsilat raporları: görünmeyen dosyadaki yabancı para tahsilatı ne 409 ne para birimi listesi üretir", async () => {
      const usd = await db.collection.create({ data: { tenantId: w.tA, caseId: w.c.c6, amount: 5, currency: "USD", type: "TAHSILAT", channel: "BANKA", status: "CONFIRMED", date: new Date(), idempotencyKey: `kek09r-usd-${w.suffix}` } as never });
      try {
        flag.on();
        for (const path of ["/reports/collection-history", "/reports/collection-summary"]) {
          const scoped = await okBody(w.u.link, path);
          expect(scoped.body.data.currency).toBe("TRY");
          const office = await http.get(w.u.allow, path);
          expect([office.status, office.body.code, office.body.currencies]).toEqual([409, "COLLECTION_CURRENCY_REQUIRED", ["TRY", "USD"]]);
        }
      } finally {
        await db.collection.delete({ where: { id: usd.id } });
      }
    });
  });

  describe("GET /reports/export/cases — dışa aktarma üyelik kuralı (K16) ∩ dosya kapsamı", () => {
    const exported = async (actor: string) => {
      const res = await okBody(actor, "/reports/export/cases");
      return A_CASE_KEYS.filter((k) => String(res.body.data).includes(w.fileNo(k)));
    };
    const MEMBER: Array<[string, () => string, ACaseKey[]]> = [
      ["CaseLawyer", () => w.u.link, ["c4"]],
      ["CaseStaff canView", () => w.u.staff, ["c5"]],
      ["CaseStaff canView=false", () => w.u.noView, []],
      ["oluşturan (üye değil)", () => w.u.creator, []],
      ["ilişkisiz", () => w.u.nobody, []],
      ["ADMIN rolü (üye değil)", () => w.u.admin, []],
      ["office.cases.view_all ALLOW (üye değil): görünüm izni dışa aktarma yetkisi vermez", () => w.u.allow, []],
      ["ALLOW + DENY (CaseLawyer)", () => w.u.deny, ["c4"]],
    ];
    it.each(MEMBER)("%s: bayrak açık ve kapalı aynı dar sonuç", async (_label, actor, keys) => {
      for (const set of [flag.off, flag.on]) {
        set();
        expect(await exported(actor())).toEqual(keys);
      }
    });
    it("kesişim: üyelik ile görünüm kapsamı birlikte aranır; yalnız birini sağlayan dosya dışa aktarılmaz", async () => {
      const service = app.get(ReportService, { strict: false });
      const csv = (keys: ACaseKey[]) => service.exportCasesAsCsv(w.tA, {}, w.u.link, { tenantId: w.tA, id: { in: keys.map((k) => w.c[k]) } });
      expect(await csv(["c1", "c5"])).not.toContain(w.suffix);
      const own = await csv(["c1", "c4"]);
      expect(own).toContain(w.fileNo("c4"));
      expect(own).not.toContain(w.fileNo("c1"));
    });
    it("VIEWER dışa aktaramaz (403, bugünkü gövde)", async () => {
      for (const set of [flag.off, flag.on]) {
        set();
        const res = await http.get(w.u.viewer, "/reports/export/cases");
        expect([res.status, res.body.code]).toEqual([403, "GENERIC_EXPORT_DENIED"]);
      }
    });
  });

  describe("GET /reports/pre-haciz-risk-distribution — ADMIN kapısı korunur, taranan dosyalar kapsamla sınırlanır", () => {
    const path = "/reports/pre-haciz-risk-distribution";
    const scanned = async (actor: string) => (await okBody(actor, path)).body.data.scannedCaseCount;

    it("ADMIN olmayan 403 alır (bayraktan bağımsız)", async () => {
      for (const set of [flag.off, flag.on]) {
        set();
        for (const actor of [w.u.allow, w.u.link, w.u.viewer]) expect((await http.get(actor, path)).status).toBe(403);
      }
    });

    it("bayrak kapalı büro geneli; açıkken ilişkisiz ADMIN 0, kendi dosyası 1, office.cases.view_all ALLOW ile büro geneli", async () => {
      flag.off();
      expect(await scanned(w.u.admin)).toBe(open([...A_CASE_KEYS]).length);
      flag.on();
      expect(await scanned(w.u.admin)).toBe(0);
      const own = await db.case.create({ data: { tenantId: w.tA, fileNumber: `K09-ADM-${w.suffix}`, type: "GENERAL_EXECUTION", createdById: w.u.admin } as never });
      try {
        expect(await scanned(w.u.admin)).toBe(1);
        const grant = await db.permissionGrant.create({ data: { tenantId: w.tA, subjectUserId: w.u.admin, permissionKey: CASE_VIEW_ALL_KEY, effect: "ALLOW", scope: "GLOBAL" } });
        try {
          expect(await scanned(w.u.admin)).toBe(open([...A_CASE_KEYS]).length + 1);
        } finally {
          await db.permissionGrant.delete({ where: { id: grant.id } });
        }
      } finally {
        await db.case.delete({ where: { id: own.id } });
      }
    });
  });

  it("bayrak açıkken toplamın kapsamı yanıtta yazar; kapalıyken yalnız mali izinle daralan tahsilat toplamı yazar", async () => {
    for (const path of ["/reports/dashboard", "/reports/collection-summary"]) {
      flag.off();
      const { semantics } = (await okBody(w.u.link, path)).body.data;
      // Soru 17-B: tahsilat toplamı dosya kapsamı kapalıyken de mali izinle sınırlıdır; yanıt bunu söyler.
      if (path === "/reports/collection-summary") expect(semantics.viewScope).toBe("VISIBLE_CASES");
      else expect(semantics).not.toHaveProperty("viewScope");
      flag.on();
      expect((await okBody(w.u.link, path)).body.data.semantics.viewScope).toBe("VISIBLE_CASES");
    }
  });

  it("bayrak açık + kapsam servisi yok: rapor üretilmez (403), servis hiç çağrılmaz", async () => {
    flag.on();
    const calls: string[] = [];
    const service = new Proxy({}, { get: (_t, key) => async () => void calls.push(String(key)) });
    const controller = new ReportController(service as never, { recordWouldDeny: async () => undefined } as never);
    const attempts: Array<() => Promise<unknown>> = [
      () => controller.getDashboard(w.tA, w.u.allow),
      () => controller.getClientReport(w.tA, w.u.allow),
      () => controller.getRiskReport(w.tA, w.u.allow),
      () => controller.getGroupReport(w.tA, w.u.allow, group.a),
      () => controller.getDurumEtiketiReport(w.tA, w.u.allow),
      () => controller.getCasesWithSummary(w.tA, w.u.allow),
      () => controller.getRiskSummary(w.tA, w.u.allow),
      () => controller.exportCases(w.tA, w.u.allow),
      () => controller.getCollectionHistoryReport(w.tA, w.u.allow),
      () => controller.getCollectionSummary(w.tA, w.u.allow),
      () => controller.getPreHacizRiskDistribution(w.tA, w.u.allow, "ADMIN"),
    ];
    for (const attempt of attempts) await expect(attempt()).rejects.toMatchObject({ status: 403, response: { code: "CASE_VIEW_SCOPE_UNRESOLVED" } });
    expect(calls).toEqual([]);
  });
});
