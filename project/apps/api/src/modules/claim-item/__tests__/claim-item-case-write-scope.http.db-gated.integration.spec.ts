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
import { bindScopeWorldClients } from "../../../../test/scope-world-finance";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { ClaimLiabilityModule } from "../../claim-liability/claim-liability.module";
import { ClaimItemModule } from "../claim-item.module";

/**
 * K-EK-09 (owner 23.12.2026): "yazma daima dosya kapsamı + işlem yetkisi ile sınırlı" — alacak kalemi ve borçlu sorumluluğu YAZIM uçları.
 * Gerçek HTTP (iki modül + ValidationPipe) + tek kullanımlık PostgreSQL; JWT yerine DB kimliği.
 *
 *  - İşlem yetkisi (kalem yazma kapısı: dosyada mali düzenleme) zaten vardı; dosya görünüm kapsamı YOKTU. İki sonucu ölçülür:
 *    dosyayı görme izni kapalı personel mali düzenleme satırıyla yazabiliyordu ve gizli dosyanın varlığı 403 / 404 farkından
 *    okunabiliyordu. Bayrak açıkken ikisi de kapanır: kapsam dışı = var olmayan = AYNI 404, hiçbir satır yazılmaz.
 *  - Kapsam işlem yetkisinin yerine GEÇMEZ: dosyayı görüp mali yetkisi olmayan kişi bugünkü 403'ü alır.
 *  - `claim-liability` önizleme / talep uçları zaten kapılıydı (karar günlüğü 2026-11-15); burada kapsam açıkken kanıtlanır.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Claim item case write scope requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

type Target = CaseKey | "missing";

describeDb("K-EK-09 — alacak kalemi ve borçlu sorumluluğu yazım uçları dosya görünüm kapsamı (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  const http = scopeHttp(() => app);
  const put = (actor: string, path: string, body: object) => request(app.getHttpServer()).put(path).set("x-test-user-id", actor).send(body);
  const del = (actor: string, path: string) => request(app.getHttpServer()).delete(path).set("x-test-user-id", actor);
  const ITEM_NOT_FOUND = { statusCode: 404, message: "Alacak kalemi bulunamadı", error: "Not Found" };
  const item = {} as Record<CaseKey, string>;
  const caseId = (k: Target) => (k === "missing" ? w.missing : w.c[k]);
  const itemId = (k: Target) => (k === "missing" ? w.missing : item[k]);
  const mark = (k: CaseKey) => `KALEM-${k}-${w.suffix}`;

  /** Dosyayı yolda ya da gövdede taşıyan yazım uçları (kapsam dışı yanıt: "Dosya bulunamadı"). */
  const CASE_WRITES: Array<[string, (actor: string, k: Target) => request.Test]> = [
    ["POST /claim-items", (a, k) => http.post(a, "/claim-items", { caseId: caseId(k), itemType: "EXPENSE", amount: 10 })],
    ["POST /claim-items/auto-generate", (a, k) => http.post(a, "/claim-items/auto-generate", { caseId: caseId(k), documentId: "belge-1", documentType: "SENET", totalAmount: 10 })],
    ["POST /claim-items/case/:caseId/add-interest", (a, k) => http.post(a, `/claim-items/case/${caseId(k)}/add-interest`, { interestType: "YASAL" })],
    ["POST /claim-items/case/:caseId/add-expense", (a, k) => http.post(a, `/claim-items/case/${caseId(k)}/add-expense`, { amount: 10, description: "masraf" })],
    ["POST /claim-items/case/:caseId/add-fee", (a, k) => http.post(a, `/claim-items/case/${caseId(k)}/add-fee`, { amount: 10, description: "harç" })],
    ["POST /claim-items/case/:caseId/add-attorney-fee", (a, k) => http.post(a, `/claim-items/case/${caseId(k)}/add-attorney-fee`, { amount: 10 })],
    ["POST /claim-items/case/:caseId/recalculate-interest", (a, k) => http.post(a, `/claim-items/case/${caseId(k)}/recalculate-interest`)],
    ["POST /claim-items/case/:caseId/generate-from-rules", (a, k) => http.post(a, `/claim-items/case/${caseId(k)}/generate-from-rules`, { subCategory: "FATURA", extractedData: {} })],
    ["POST /cases/:caseId/claim-liability/preview", (a, k) => http.post(a, `/cases/${caseId(k)}/claim-liability/preview`, { selections: [{ claimItemId: itemId(k), type: "UNDETERMINED", parties: [] }] })],
    ["POST /cases/:caseId/claim-liability/request", (a, k) => http.post(a, `/cases/${caseId(k)}/claim-liability/request`, { selections: [{ claimItemId: itemId(k), type: "UNDETERMINED", parties: [] }], onizlemeOzeti: "a".repeat(64) })],
  ];

  /** İki büronun kalem satırları + onay talepleri (yazım izi). */
  const footprint = async () => {
    const tenants = [w.tA, w.tB];
    return {
      items: await db.claimItem.findMany({ where: { tenantId: { in: tenants } }, orderBy: { id: "asc" } }),
      approvals: await db.officeApprovalRequest.count({ where: { tenantId: { in: tenants } } }),
      selections: await db.claimItemLiabilitySet.count({ where: { tenantId: { in: tenants } } }),
    };
  };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [ClaimItemModule, ClaimLiabilityModule]);
    w = await createScopeWorld(db, "kalemyaz");
    // Kalem değişikliği tahsilat bilgisini açar (soru 61-A). Konu dosya kapsamı ve mali düzenleme yetkisidir: ölçülen kişiler görme iznini taşır.
    const { admin, resp, creator, link, staff, noView, allow, deny, nobody } = w.u;
    await bindScopeWorldClients(db, w, [admin, resp, creator, link, staff, noView, allow, deny, nobody, w.v.allow]);
    for (const k of ["c1", "c3", "c4", "c5", "c6", "b1"] as CaseKey[]) {
      item[k] = (await db.claimItem.create({
        data: { tenantId: k === "b1" ? w.tB : w.tA, caseId: w.c[k], itemType: "PRINCIPAL", originalAmount: 1000, demandedAmount: 1000, amount: 1000, currency: "TRY", description: mark(k), interestAccrualStatus: "UNKNOWN" } as never,
      })).id;
    }
    // Mali düzenleme yetkisi (kalem yazma kapısının mevcut ölçütü): c4 avukatları + c5 personeli; c6'da GÖRÜNÜMÜ KAPALI personel.
    await db.caseLawyer.updateMany({ where: { caseId: w.c.c4 }, data: { casePermissions: { canEditFinance: true } } });
    await db.staffMember.updateMany({ where: { id: { in: [w.staff.staff, w.staff.noView] } }, data: { canSeeFinance: true } });
    await db.caseStaff.updateMany({ where: { caseId: { in: [w.c.c5, w.c.c6] } }, data: { canEdit: true } });
  });

  afterAll(async () => {
    flag.restore();
    await app?.close();
    await w?.cleanup(async (tenants) => {
      await db.officeApprovalRequest.deleteMany({ where: { tenantId: { in: tenants } } }).catch(() => undefined);
      await db.claimItem.deleteMany({ where: { tenantId: { in: tenants } } }).catch(() => undefined);
    });
    await db?.$disconnect();
  });

  describe("bayrak KAPALI (varsayılan) — bugünkü davranış (karakterizasyon)", () => {
    beforeAll(() => flag.off());

    it("dosyayı görme izni kapalı personel (canView=false) mali düzenleme satırıyla C6 kalemini değiştirir", async () => {
      const res = await put(w.u.noView, `/claim-items/${item.c6}`, { description: "degisti" });
      expect([res.status, res.body.data.applied]).toEqual([200, true]);
      expect((await db.claimItem.findUniqueOrThrow({ where: { id: item.c6 } })).description).toBe("degisti");
      await db.claimItem.update({ where: { id: item.c6 }, data: { description: mark("c6") } });
    });

    it("gizli dosyanın varlığı yanıt farkından okunur: var olan dosyada 403, olmayanda 404", async () => {
      const statuses = async (k: Target) => [
        (await http.post(w.u.nobody, "/claim-items", { caseId: caseId(k), itemType: "EXPENSE", amount: 10 })).status,
        (await put(w.u.nobody, `/claim-items/${itemId(k)}`, { description: "x" })).status,
        (await del(w.u.nobody, `/claim-items/${itemId(k)}`)).status,
      ];
      expect([await statuses("c6"), await statuses("missing")]).toEqual([[403, 403, 403], [404, 404, 404]]);
    });
  });

  describe("bayrak AÇIK — yazım dosya kapsamı ister", () => {
    beforeAll(() => flag.on());

    it.each(CASE_WRITES)("%s: kapsam dışı dosya = olmayan dosya = aynı 404; satır / onay talebi oluşmaz", async (_name, run) => {
      const before = await footprint();
      const leaks = [w.fileNo("c6"), w.c.c6, mark("c6")];
      for (const actor of [w.u.nobody, w.u.link, w.u.deny, w.u.noView, w.u.admin]) expectHiddenResponse(await run(actor, "c6"), CASE_NOT_FOUND, leaks);
      expectHiddenResponse(await run(w.u.allow, "missing"), CASE_NOT_FOUND, []);
      expectHiddenResponse(await run(w.v.allow, "c6"), CASE_NOT_FOUND, leaks); // öteki büronun büro geneli izni
      expectHiddenResponse(await run(w.u.link, "b1"), CASE_NOT_FOUND, [w.c.b1]); // karşı bürodaki uyuşmaz avukat satırı
      expect(await footprint()).toEqual(before);
    });

    it("dosya kimliği hiç yazılmamış oluşturma isteği de aynı 404'ü alır (doğrulama iletisi sızmaz)", async () => {
      expectHiddenResponse(await http.post(w.u.allow, "/claim-items", { itemType: "EXPENSE", amount: 10 }), CASE_NOT_FOUND, []);
      expectHiddenResponse(await http.post(w.u.allow, "/claim-items/auto-generate", { documentId: "belge-1", documentType: "SENET" }), CASE_NOT_FOUND, []);
    });

    it("kalem değiştirme / silme: kapsam dışı kalem = olmayan kalem = aynı 404; kalem değişmez, onay talebi açılmaz", async () => {
      const before = await footprint();
      const leaks = [w.fileNo("c6"), w.c.c6, mark("c6")];
      for (const actor of [w.u.nobody, w.u.link, w.u.deny, w.u.noView, w.u.admin, w.v.allow]) {
        for (const body of [{ description: "degisti" }, { amount: 5 }, { itemType: "TAX_KDV" }, {}]) expectHiddenResponse(await put(actor, `/claim-items/${item.c6}`, body), ITEM_NOT_FOUND, leaks);
        expectHiddenResponse(await del(actor, `/claim-items/${item.c6}`), ITEM_NOT_FOUND, leaks);
      }
      for (const [actor, id] of [[w.u.allow, w.missing], [w.u.link, item.b1]]) {
        expectHiddenResponse(await put(actor, `/claim-items/${id}`, { description: "degisti" }), ITEM_NOT_FOUND, [w.c.b1]);
        expectHiddenResponse(await del(actor, `/claim-items/${id}`), ITEM_NOT_FOUND, [w.c.b1]);
      }
      expect(await footprint()).toEqual(before);
    });

    it("gören ve mali yetkisi olan kişi yazar: açıklama hemen değişir, silme iki kişi onayına gider", async () => {
      for (const [actor, k] of [[w.u.link, "c4"], [w.u.deny, "c4"], [w.u.staff, "c5"]] as Array<[string, CaseKey]>) {
        const res = await put(actor, `/claim-items/${item[k]}`, { description: `yeni-${actor}` });
        expect([k, res.status, res.body.data.applied]).toEqual([k, 200, true]);
        expect((await db.claimItem.findUniqueOrThrow({ where: { id: item[k] } })).description).toBe(`yeni-${actor}`);
      }
      const removed = await del(w.u.link, `/claim-items/${item.c4}`);
      expect([removed.status, removed.body.data.applied, removed.body.data.approvalRequired]).toEqual([200, false, true]);
      expect(await db.officeApprovalRequest.count({ where: { tenantId: w.tA, targetRef: item.c4 } })).toBe(1);
      expect((await db.claimItem.findUniqueOrThrow({ where: { id: item.c4 } })).status).toBe("ACTIVE");
    });

    it("kapsam işlem yetkisinin yerine geçmez: dosyayı gören ama mali yetkisi olmayan kişi bugünkü 403'ü alır, yazamaz", async () => {
      const before = await footprint();
      for (const [actor, k] of [[w.u.resp, "c1"], [w.u.creator, "c3"], [w.u.allow, "c6"]] as Array<[string, CaseKey]>) {
        for (const res of [
          await http.post(actor, "/claim-items", { caseId: w.c[k], itemType: "EXPENSE", amount: 10 }),
          await put(actor, `/claim-items/${item[k]}`, { description: "degisti" }),
          await del(actor, `/claim-items/${item[k]}`),
        ]) {
          expect([k, res.status]).toEqual([k, 403]);
          expect(res.body.message).toMatch(/^ClaimItem write denied: /);
        }
      }
      expect(await footprint()).toEqual(before);
    });

    it.each(CASE_WRITES)("%s: görünen dosyada yanıt bayrak kapalıyken ile aynıdır", async (_name, run) => {
      const pick = (res: request.Response) => [res.status, res.body.code, res.body.message];
      flag.off();
      const today = pick(await run(w.u.staff, "c5"));
      flag.on();
      expect(pick(await run(w.u.staff, "c5"))).toEqual(today);
      expect(today[0]).not.toBe(404);
    });

    it("VIEWER yazma reddi kapsamdan ÖNCE: ilişkili dosyada, kapsam dışında ve olmayan kimlikte aynı 403", async () => {
      const before = await footprint();
      for (const [, run] of CASE_WRITES) for (const k of ["c4", "c6", "missing"] as Target[]) expect((await run(w.u.viewer, k)).body.code).toBe("VIEWER_WRITE_DENIED");
      for (const id of [item.c4, item.c6, w.missing]) {
        expect((await put(w.u.viewer, `/claim-items/${id}`, { description: "x" })).body.code).toBe("VIEWER_WRITE_DENIED");
        expect((await del(w.u.viewer, `/claim-items/${id}`)).body.code).toBe("VIEWER_WRITE_DENIED");
      }
      expect(await footprint()).toEqual(before);
    });

    it("saf hesap uçları dosyaya bağlı değildir: ilişkisiz kişiye açık kalır, satır yazmaz", async () => {
      const before = await footprint();
      const res = await http.post(w.u.nobody, "/claim-items/calculate-check-penalty", { principalAmount: 1000 });
      expect([res.status, res.body.data.amount]).toEqual([201, 100]);
      expect(await footprint()).toEqual(before);
    });
  });
});
