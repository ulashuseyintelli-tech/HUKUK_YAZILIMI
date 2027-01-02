// UyapModule grafiği dolaylı olarak `pdf-poppler` yükleyebilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { KAPI } from './uyap-ic-veri';
import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import * as request from "supertest";
import { ACaseKey, buildScopeApp, CASE_NOT_FOUND, CaseKey, createScopeWorld, expectHiddenResponse, scopeFlag, scopeHttp, ScopeWorld } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { UyapModule } from "../uyap.module";

/**
 * K-EK-09 (owner 23.12.2026): "yazma daima dosya kapsamı + işlem yetkisi ile sınırlı"; kimliği belirlenebilir dosya, içerik,
 * dışa aktarım ve varlık keşfi varsayılan kapalı — UYAP uçları. Gerçek HTTP (UyapModule + ValidationPipe) + tek kullanımlık
 * PostgreSQL; JWT yerine DB kimliği. Gerçek UYAP taşıması YOK (yerel simülasyon).
 *
 *  - Dosya kimliği yolda ya da gövdede olan her uç dosyayı kapsamla doğrular: kapsam dışı = var olmayan = AYNI 404; politika
 *    kararı, UYAP istek kaydı ve belge üretilmez.
 *  - Sayaçlar yalnız görünen dosyaların isteklerini sayar; dosyaya bağlanamayan istek yalnız büro geneli izinle sayılır.
 *  - Müvekkil düzeyi vekâlet sorusu, görünen dosyası olmayan müvekkilde "vekâlet yok" ile aynı yanıtı verir.
 *  - Kapsam işlem yetkisi ÜRETMEZ: dosyayı gören ama vekâleti / ataması olmayan kişi politika kapısında kalır.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("UYAP case scope requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

const TEBLIGAT_NOT_FOUND = { statusCode: 404, message: "Tebligat bulunamadı", error: "Not Found" } as const;

describeDb("K-EK-09 — UYAP uçları dosya görünüm kapsamı (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  const http = scopeHttp(() => app);
  const previousUyapAvailable = process.env.UYAP_AVAILABLE;
  const client = {} as Record<"c4" | "c6" | "none" | "b1", string>;
  const debtorRow = {} as Record<"c4" | "c6", string>;
  const teb = {} as Record<"c4" | "c6" | "b1", string>;
  const partyName = (k: string) => `UYAP-MUVEKKIL-${k}-${w.suffix}`;

  beforeAll(async () => {
    process.env.UYAP_AVAILABLE = "true";
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [UyapModule]);
    w = await createScopeWorld(db, "uyap");

    // Müvekkil + vekâlet: `link` avukatı üç müvekkilin de vekilidir (kapsam farkı vekâletten değil, dosyadan gelsin).
    const mkClient = async (key: "c4" | "c6" | "none", caseKey?: CaseKey) => {
      const created = await db.client.create({ data: { tenantId: w.tA, type: "COMPANY", companyName: partyName(key), displayName: partyName(key) } as never });
      client[key] = created.id;
      const poa = await db.clientPowerOfAttorney.create({
        data: { tenantId: w.tA, clientId: created.id, dateIssued: new Date("2026-01-10"), status: "ACTIVE", isActive: true, isLimited: false, scopeType: "GENEL" } as never,
      });
      // C4'te üç avukat atanmıştır; dosya düzeyi vekâlet kapısı hepsinin vekâletini arar.
      for (const lawyerId of key === "c4" ? [w.lawyer.link, w.lawyer.deny, w.lawyer.viewer] : [w.lawyer.link]) {
        await db.poaLawyer.create({ data: { tenantId: w.tA, poaId: poa.id, lawyerId, isPrimary: lawyerId === w.lawyer.link } });
      }
      if (caseKey) await db.caseClient.create({ data: { caseId: w.c[caseKey], clientId: created.id } });
    };
    await mkClient("c4", "c4");
    await mkClient("c6", "c6");
    await mkClient("none");
    client.b1 = (await db.client.create({ data: { tenantId: w.tB, type: "COMPANY", companyName: partyName("b1"), displayName: partyName("b1") } as never })).id;
    await db.caseClient.create({ data: { caseId: w.c.b1, clientId: client.b1 } });

    // XML üretimi aktif borçlu + alacak kalemi ister; faiz istenmeyen masraf kalemi S19 farkına takılmaz: iki dosya da AYNI kurulumla (gizli dosya da üretilebilir durumda).
    for (const k of ["c4", "c6"] as const) {
      const debtor = await db.debtor.create({ data: { tenantId: w.tA, type: "COMPANY", name: `UYAP-BORCLU-${k}-${w.suffix}` } as never });
      debtorRow[k] = (await db.caseDebtor.create({ data: { caseId: w.c[k], debtorId: debtor.id, role: "ASIL_BORCLU" } as never })).id;
      await db.case.update({ where: { id: w.c[k] }, data: { startDate: new Date("2026-01-05") } });
      await db.claimItem.create({
        data: { tenantId: w.tA, caseId: w.c[k], itemType: "EXPENSE", originalAmount: 100, demandedAmount: 100, amount: 100, currency: "TRY", interestAccrualStatus: "NO_INTEREST" } as never,
      });
    }
    const mkTebligat = async (k: "c4" | "c6" | "b1") => {
      teb[k] = (
        await db.tebligat.create({
          data: { tenantId: k === "b1" ? w.tB : w.tA, caseId: w.c[k], tebligatType: "ODEME_EMRI", addressType: "BILINEN", addressText: "SENTETIK", recipientName: "SENTETIK", channel: "PTT" } as never,
        })
      ).id;
    };
    for (const k of ["c4", "c6", "b1"] as const) await mkTebligat(k);

    // Sayaç satırları: görünen / gizli dosya, dosyasız ve öteki büro.
    const log = (tenantId: string, caseId: string | null, status: string) => db.uyapRequestLog.create({ data: { tenantId, caseId, requestType: "sentetik", status } as never });
    await log(w.tA, w.c.c4, "SUCCESS");
    await log(w.tA, w.c.c4, "PENDING");
    await log(w.tA, w.c.c6, "FAILED");
    await log(w.tA, w.c.c6, "SUCCESS");
    await log(w.tA, w.c.c1, "PENDING");
    await log(w.tA, null, "SUCCESS");
    await log(w.tB, w.c.b1, "SUCCESS");
  });

  afterAll(async () => {
    if (previousUyapAvailable === undefined) delete process.env.UYAP_AVAILABLE;
    else process.env.UYAP_AVAILABLE = previousUyapAvailable;
    flag.restore();
    await app?.close();
    await w?.cleanup(async (tenants) => {
      for (const tenantId of tenants) {
        await db.uyapRequestLog.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.cpeDecisionLog.deleteMany({ where: { case: { tenantId } } as never }).catch(() => undefined);
        await db.tebligat.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.claimItem.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.caseDebtor.deleteMany({ where: { case: { tenantId } } }).catch(() => undefined);
        await db.debtor.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.caseClient.deleteMany({ where: { case: { tenantId } } }).catch(() => undefined);
        await db.poaLawyer.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.clientPowerOfAttorney.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.client.deleteMany({ where: { tenantId } }).catch(() => undefined);
      }
    });
    await db?.$disconnect();
  });

  type Call = { name: string; viewerWrite?: true; run: (actor: string, caseId: string) => request.Test };
  const lawsuit = (caseId: string) => ({
    caseId,
    lawsuitType: "KARSILIKSIZ_CEK",
    uyapDavaTuru: "X",
    courtType: "ASLIYE",
    documentContent: "ZG9j",
    documentName: "dava.pdf",
    complainant: { name: "A" },
    suspect: { name: "B" },
    plaintiff: { name: "A" },
    defendant: { name: "B" },
  });
  /** Dosya kimliği yolda / gövdede olan bütün UYAP uçları (okuma + yazma). */
  const CALLS: Call[] = [
    { name: "GET poa/validate/case/:caseId", run: (a, id) => http.get(a, `/uyap/poa/validate/case/${id}`) },
    { name: "GET case/:caseId/status", run: (a, id) => http.get(a, `/uyap/case/${id}/status`) },
    { name: "GET xml/case/:caseId", run: (a, id) => http.get(a, `/uyap/xml/case/${id}`) },
    { name: "GET xml/case/:caseId/download", run: (a, id) => http.get(a, `/uyap/xml/case/${id}/download`) },
    { name: "POST debtor/assets", run: (a, id) => http.post(a, "/uyap/debtor/assets", { debtorIdentityNo: "11111111110", caseId: id }) },
    { name: "POST document/submit", viewerWrite: true, run: (a, id) => http.post(a, "/uyap/document/submit", { caseId: id, documentType: "DILEKCE", documentContent: "ZG9j", documentName: "d.pdf" }) },
    { name: "POST xml/submit/:caseId", viewerWrite: true, run: (a, id) => http.post(a, `/uyap/xml/submit/${id}`) },
    {
      name: "POST haciz",
      viewerWrite: true,
      run: (a, id) => http.post(a, "/uyap/haciz", { caseId: id, caseDebtorId: id === w.c.c6 ? debtorRow.c6 : debtorRow.c4, targetType: "BANK", targetDetails: {}, amount: 1 }),
    },
    { name: "POST lawsuit/criminal", viewerWrite: true, run: (a, id) => http.post(a, "/uyap/lawsuit/criminal", lawsuit(id)) },
    { name: "POST lawsuit/civil", viewerWrite: true, run: (a, id) => http.post(a, "/uyap/lawsuit/civil", lawsuit(id)) },
    { name: "POST test/payment-order", viewerWrite: true, run: (a, id) => http.post(a, "/uyap/test/payment-order", { caseId: id }) },
  ];
  const byName = (name: string) => CALLS.find((c) => c.name === name)!;
  const NAMES = CALLS.map((c) => [c.name] as const);

  /** Dosyada bırakılabilecek izler: UYAP istek kaydı, politika kararı, denetim kaydı. */
  const traces = async (caseId: string) => ({
    logs: await db.uyapRequestLog.count({ where: { caseId } }),
    decisions: await db.cpeDecisionLog.count({ where: { caseId } }),
    audits: await db.auditLog.count({ where: { entityId: caseId } }),
  });
  const statsOf = async (tenantId: string, where: object) => {
    // Yerel simülasyon başarı, yapılmamış sorgu başarısızlık sayılmaz; kural satırlardan bağımsız yeniden hesaplanır.
    const rows = await db.uyapRequestLog.findMany({ where: { tenantId, ...where }, select: { status: true, errorMessage: true, responseData: true } });
    const count = (status: string) => rows.filter((r) => r.status === status && !(r.responseData as any)?.data?.simulated && !r.errorMessage?.includes("UYAP bağlantısı kurulu değil")).length;
    return { total: rows.length, pending: count("PENDING"), success: count("SUCCESS"), failed: count("FAILED") };
  };

  describe("bayrak KAPALI (varsayılan) — bugünkü davranış (karakterizasyon)", () => {
    beforeAll(() => flag.off());

    it("ilişkisiz kişi C6'nın XML ucuna, durumuna ve vekâlet özetine ulaşır (kapsam kapısı yok)", async () => {
      const xml = await http.get(w.u.nobody, `/uyap/xml/case/${w.c.c6}`);
      expect([xml.status, xml.body.code]).toEqual([400, KAPI]); // kapsam 404'ü değil; UYAP dosyası kimseye verilmez
      expect((await http.get(w.u.nobody, `/uyap/case/${w.c.c6}/status`)).body.data.localStatus).not.toBe("UNKNOWN");
      expect((await http.get(w.u.nobody, `/uyap/poa/validate/case/${w.c.c6}`)).status).toBe(200);
      expect((await http.get(w.u.nobody, `/uyap/poa/validate?clientId=${client.c6}&lawyerId=${w.lawyer.link}`)).body.isValid).toBe(true);
    });

    it("sayaçlar büro genelidir; var olmayan tebligat sorgusu 200 taslak döner; olmayan dosya için 200 / 400 karışık yanıt", async () => {
      expect((await http.get(w.u.nobody, "/uyap/stats")).body).toEqual(await statsOf(w.tA, {}));
      expect((await http.get(w.u.nobody, `/uyap/tebligat/${w.missing}`)).status).toBe(200);
      expect((await http.get(w.u.nobody, `/uyap/case/${w.missing}/status`)).body.data.localStatus).toBe("UNKNOWN");
      expect((await http.post(w.u.nobody, "/uyap/document/submit", { caseId: w.missing, documentType: "DILEKCE", documentContent: "ZG9j", documentName: "d.pdf" })).status).toBe(400);
    });
  });

  describe("bayrak AÇIK — dosya kimliği taşıyan uçlar", () => {
    beforeAll(() => flag.on());

    it.each(NAMES)("%s: kapsam dışı dosya var olmayanla aynı 404'ü alır; istek kaydı / politika kararı / denetim izi oluşmaz", async (name) => {
      const call = byName(name);
      const before = { hidden: await traces(w.c.c6), missing: await traces(w.missing) };
      for (const actor of [w.u.nobody, w.u.link, w.u.deny, w.u.noView, w.u.admin]) {
        expectHiddenResponse(await call.run(actor, w.c.c6), CASE_NOT_FOUND, [w.fileNo("c6"), w.c.c6, partyName("c6")]);
      }
      const missing = await call.run(w.u.allow, w.missing);
      expect([missing.status, missing.body]).toEqual([404, CASE_NOT_FOUND]);
      expect({ hidden: await traces(w.c.c6), missing: await traces(w.missing) }).toEqual(before);
    });

    it.each(NAMES)("%s: dosyayı gören kişi ucun kendi kuralına ulaşır (kapsam 404'ü değil)", async (name) => {
      const call = byName(name);
      const reached: Array<[string, ACaseKey]> = [[w.u.link, "c4"], [w.u.deny, "c4"], [w.u.allow, "c6"], [w.u.resp, "c1"], [w.u.creator, "c3"], [w.u.staff, "c5"]];
      for (const [actor, k] of reached) {
        const res = await call.run(actor, w.c[k]);
        expect([name, k, res.status < 500, res.body?.message === CASE_NOT_FOUND.message]).toEqual([name, k, true, false]);
      }
    });

    it("dosya kimliği gövdede yoksa kapı geçirmez (404) — ödeme emri test ucunun `test-case` varsayılanı da kapalı", async () => {
      for (const path of ["/uyap/test/payment-order", "/uyap/document/submit", "/uyap/debtor/assets", "/uyap/lawsuit/criminal", "/uyap/lawsuit/civil"]) {
        const res = await http.post(w.u.link, path, {});
        expect([path, res.status, res.body]).toEqual([path, 404, CASE_NOT_FOUND]);
      }
      expect(await db.uyapRequestLog.count({ where: { caseId: "test-case" } })).toBe(0);
    });

    it("okuma: görünen dosyada kapsam geçer; XML ve indirme UYAP dosyası verilmediğini söyler, durum gelir", async () => {
      const xml = await http.get(w.u.link, `/uyap/xml/case/${w.c.c4}`);
      expect([xml.status, xml.body.code]).toEqual([400, KAPI]);
      const file = await http.get(w.u.link, `/uyap/xml/case/${w.c.c4}/download`);
      expect([file.status, file.body.code, file.headers["content-disposition"]]).toEqual([400, KAPI, undefined]);
      expect((await http.get(w.u.link, `/uyap/case/${w.c.c4}/status`)).body.data.localStatus).not.toBe("UNKNOWN");
    });

    it("kapsam işlem yetkisi üretmez: büro geneli görünümlü (vekâletsiz) kişi C6'da reddedilir; vekâletli ve atanmış avukat C4'te yerel simülasyon alır", async () => {
      const before = await db.uyapRequestLog.count({ where: { caseId: w.c.c6 } });
      const denied = await byName("POST document/submit").run(w.u.allow, w.c.c6);
      expect([denied.status, ["CPE_GATE_BLOCKED", "UYAP_LEGAL_AUTHORITY_DENIED"].includes(denied.body.code)]).toEqual([400, true]);
      expect(await db.uyapRequestLog.count({ where: { caseId: w.c.c6 } })).toBe(before);
      const sent = await byName("POST document/submit").run(w.u.link, w.c.c4);
      expect([sent.status, sent.body.code, sent.body.success, sent.body.data?.dispatched]).toEqual([201, undefined, true, false]);
    });

    it("iki büro: büro B'nin büro geneli yetkilisi büro A dosyasını okuyamaz / işlem yapamaz; ilişki–dosya uyuşmazlığı yetki üretmez", async () => {
      const before = { c4: await traces(w.c.c4), b1: await traces(w.c.b1) };
      for (const call of CALLS) {
        expectHiddenResponse(await call.run(w.v.allow, w.c.c4), CASE_NOT_FOUND, [w.c.c4, partyName("c4")]);
        expectHiddenResponse(await call.run(w.u.link, w.c.b1), CASE_NOT_FOUND, [w.c.b1, partyName("b1")]);
      }
      expect({ c4: await traces(w.c.c4), b1: await traces(w.c.b1) }).toEqual(before);
    });

    it("VIEWER: yazma 403 (kapsam sorusundan önce; varlık sızmaz), okuma nitelikli uçlar yalnız görünen dosyada", async () => {
      for (const call of CALLS) {
        for (const id of [w.c.c4, w.c.c6, w.missing]) {
          const res = await call.run(w.u.viewer, id);
          if (call.viewerWrite) expect([call.name, res.status, res.body.code]).toEqual([call.name, 403, "VIEWER_WRITE_DENIED"]);
          else if (id === w.c.c4) expect([call.name, call.name.startsWith("GET xml/") ? res.body.code === KAPI : res.status < 300]).toEqual([call.name, true]);
          else expectHiddenResponse(res, CASE_NOT_FOUND, [w.c.c6]);
        }
      }
    });

    it("GET tebligat/:id: kapsam dışı tebligat var olmayanla aynı 404; istek kaydı yazılmaz; görünen dosyada 200", async () => {
      const before = await db.uyapRequestLog.count({ where: { tenantId: w.tA, requestType: "checkTebligatStatus" } });
      for (const [actor, id] of [[w.u.link, teb.c6], [w.u.nobody, teb.c4], [w.u.link, teb.b1], [w.v.allow, teb.c4], [w.u.allow, w.missing]]) {
        expectHiddenResponse(await http.get(actor, `/uyap/tebligat/${id}`), TEBLIGAT_NOT_FOUND, [w.c.c6]);
      }
      expect(await db.uyapRequestLog.count({ where: { tenantId: w.tA, requestType: "checkTebligatStatus" } })).toBe(before);
      expect((await http.get(w.u.link, `/uyap/tebligat/${teb.c4}`)).status).toBe(200);
      expect((await http.get(w.u.allow, `/uyap/tebligat/${teb.c6}`)).status).toBe(200);
    });
  });

  describe("bayrak AÇIK — dosya kimliği taşımayan okumalar", () => {
    beforeAll(() => flag.on());

    it("GET stats / status: her aktör yalnız gördüğü dosyaların isteklerini sayar; dosyasız istek yalnız büro geneli izinle", async () => {
      const office = await statsOf(w.tA, {});
      for (const [label, actor, keys] of w.visibility) {
        const expected = actor === w.u.allow ? office : await statsOf(w.tA, { caseId: { in: keys.map((k) => w.c[k]) } });
        const stats = await http.get(actor, "/uyap/stats");
        expect([label, stats.status, stats.body]).toEqual([label, 200, expected]);
        expect([label, (await http.get(actor, "/uyap/status")).body.stats]).toEqual([label, expected]);
      }
      // Boşa geçmesin: dar kapsam gerçekten daha az sayar, dosyasız istek dar kapsamda sayılmaz.
      const link = (await http.get(w.u.link, "/uyap/stats")).body;
      expect(link.total).toBeGreaterThan(0);
      expect(link.total).toBeLessThan(office.total);
      expect((await http.get(w.u.nobody, "/uyap/stats")).body).toEqual({ total: 0, pending: 0, success: 0, failed: 0 });
    });

    it("sayaçlar büroya özgü kalır (büro B yalnız kendi isteklerini sayar)", async () => {
      expect((await http.get(w.v.allow, "/uyap/stats")).body).toEqual(await statsOf(w.tB, {}));
      expect((await http.get(w.v.nobody, "/uyap/stats")).body.total).toBe(0);
    });

    it("GET poa/validate: görünen dosyası olmayan müvekkil, olmayan müvekkille aynı yanıtı verir (vekâlet varlığı sızmaz)", async () => {
      const ask = (actor: string, clientId: string) => http.get(actor, `/uyap/poa/validate?clientId=${clientId}&lawyerId=${w.lawyer.link}`);
      const missing = await ask(w.u.link, w.missing);
      expect([missing.status, missing.body.isValid, missing.body.message]).toEqual([200, false, "Geçerli vekalet bulunamadı"]);
      for (const [actor, clientId] of [[w.u.link, client.c6], [w.u.link, client.none], [w.u.nobody, client.c4], [w.u.admin, client.c4], [w.v.allow, client.c4], [w.u.allow, client.b1]]) {
        const res = await ask(actor, clientId);
        expect([res.status, res.body]).toEqual([200, missing.body]);
      }
      expect((await ask(w.u.link, client.c4)).body).toEqual(expect.objectContaining({ isValid: true, canProceedToUyap: true }));
      for (const clientId of [client.c4, client.c6, client.none]) expect((await ask(w.u.allow, clientId)).body.isValid).toBe(true);
    });

    it("dosyaya bağlanmayan uçlar aynı: geçmiş ve yeniden deneme 503, saf XML doğrulama 201", async () => {
      expect((await http.get(w.u.nobody, `/uyap/history?caseId=${w.c.c6}`)).status).toBe(503);
      expect((await http.post(w.u.nobody, "/uyap/retry-failed")).status).toBe(503);
      expect((await http.post(w.u.nobody, "/uyap/xml/validate", { xml: "<x/>" })).status).toBe(201);
    });
  });
});
