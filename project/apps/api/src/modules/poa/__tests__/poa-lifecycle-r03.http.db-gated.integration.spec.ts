// Modül grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import * as request from "supertest";
import { ScopeWorld, buildScopeApp, createScopeWorld } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { AuditModule } from "../../audit/audit.module";
import { ClientModule } from "../../client/client.module";
import { PoaModule } from "../poa.module";

/**
 * FINAL-R03 — vekâletin yaşam döngüsü kararları (gerçek HTTP + tek kullanımlık PostgreSQL; bütün veri sentetiktir).
 *
 * K-EK-17 (1), vekâlet kolu: "Pasif müvekkilde 409 ve 'önce etkinleştirin' iletisi." Yetki (403) ve nesne kapsamı (404)
 * aktiflikten ÖNCE gelir: kapsam dışı kullanıcı müvekkilin pasif olduğunu öğrenemez.
 *
 * K-28 (A): "İptal sonrası vekâlet geçersiz okunur, bağlı dosya listesi tarihçede kalır, yetkisiz kullanıcı reddedilir."
 * Süresi dolmuş vekâlet de açıkça iptal edilebilir; iptal kaydı, avukat ve dosya bağlarını, yüklenen belge bilgisini silmez.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("POA lifecycle (FINAL-R03) requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("FINAL-R03 — vekâlet yaşam döngüsü (gerçek HTTP + PostgreSQL)", () => {
  jest.setTimeout(240_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  let clientId: string;

  const agent = () => request(app.getHttpServer());
  const poaBody = (extra: object = {}) => ({
    clientId,
    notaryName: "Sentetik Noter",
    notaryCity: "Sentetik İl",
    journalNo: "100",
    dateIssued: "2026-03-02T00:00:00.000Z",
    lawyerIds: [w.lawyer.link],
    ...extra,
  });
  const create = (actor = w.u.link, extra: object = {}) => agent().post("/poa").set("x-test-user-id", actor).send(poaBody(extra));
  const setActive = (isActive: boolean) => db.client.update({ where: { id: clientId }, data: { isActive } });
  /** Vekâletin yazabildiği her satır; red sonrasında aynı kalmalıdır. */
  const state = async () => ({
    poas: await db.clientPowerOfAttorney.findMany({ where: { tenantId: w.tA }, orderBy: { createdAt: "asc" } }),
    lawyers: await db.poaLawyer.findMany({ where: { tenantId: w.tA }, orderBy: { id: "asc" } }),
    caseLinks: await db.poaCaseLink.findMany({ where: { tenantId: w.tA }, orderBy: { id: "asc" } }),
    audits: await db.auditLog.count({ where: { tenantId: w.tA } }),
  });

  const DATA_ROOT = realpathSync.native(mkdtempSync(join(tmpdir(), "poa-s31-")));
  const previousDataRoot = process.env.HUKUK_DATA_ROOT;
  beforeAll(async () => {
    process.env.HUKUK_DATA_ROOT = DATA_ROOT; // belgeler depoya değil geçici dizine yazılır
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL! } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AuditModule, ClientModule, PoaModule]);
    app.useLogger(false);
  });
  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
    if (previousDataRoot === undefined) delete process.env.HUKUK_DATA_ROOT;
    else process.env.HUKUK_DATA_ROOT = previousDataRoot;
    rmSync(DATA_ROOT, { recursive: true, force: true });
  });

  beforeEach(async () => {
    w = await createScopeWorld(db, "poar03");
    clientId = (await db.client.create({ data: { tenantId: w.tA, type: "INDIVIDUAL", name: "Sentetik Müvekkil", displayName: "Sentetik Müvekkil" } })).id;
    await db.caseClient.create({ data: { caseId: w.c.c4, clientId } });
    // İşlem yetkisi: c4'ün bağlı avukatı PARTNER kartı taşır.
    await db.lawyer.update({ where: { id: w.lawyer.link }, data: { lawyerRank: "PARTNER" } });
  });
  afterEach(async () => {
    await w.cleanup(async (tenants) => {
      for (const tenantId of tenants) {
        await db.taskHistoryEvent.deleteMany({ where: { tenantId } });
        await db.task.deleteMany({ where: { tenantId } });
        await db.poaCaseLink.deleteMany({ where: { tenantId } });
        await db.poaLawyer.deleteMany({ where: { tenantId } });
        await db.clientPowerOfAttorney.deleteMany({ where: { tenantId } });
        await db.caseClient.deleteMany({ where: { case: { tenantId } } });
        await db.client.deleteMany({ where: { tenantId } });
      }
    });
  });

  describe("K-EK-17 — pasif müvekkile vekâlet eklenmez", () => {
    it("pasif müvekkilde 409 ve 'önce müvekkili etkinleştirin' iletisi; vekâlet, avukat bağı ve denetim satırı yazılmaz", async () => {
      await setActive(false);
      const before = await state();
      const res = await create();
      expect([res.status, res.body]).toEqual([
        409,
        { message: "Pasif müvekkile vekalet eklenemez; önce müvekkili etkinleştirin. Etkinleştirme şu anda uygulama ekranlarından yapılamıyor.", reasonCode: "POA_CLIENT_INACTIVE" },
      ]);
      expect(await state()).toEqual(before);
    });

    it("aynı vekâletin yeniden taranması da reddedilir: mevcut kayıt zenginleşmez, avukat bağı eklenmez", async () => {
      expect((await create(w.u.link, { journalNo: undefined, lawyerIds: [] })).status).toBe(201);
      await setActive(false);
      const before = await state();
      const res = await create();
      expect([res.status, res.body.reasonCode]).toEqual([409, "POA_CLIENT_INACTIVE"]);
      expect(await state()).toEqual(before);
    });

    it("müvekkil yeniden etkinleştirilince aynı istek kaydı oluşturur", async () => {
      await setActive(false);
      expect((await create()).status).toBe(409);
      await setActive(true);
      const res = await create();
      expect([res.status, res.body.status, res.body.clientId]).toEqual([201, "ACTIVE", clientId]);
      expect((await state()).lawyers).toHaveLength(1);
    });

    it("kapsam dışındaki yetkili kullanıcı pasif müvekkili var olmayan müvekkilden ayıramaz (aynı 404)", async () => {
      await db.lawyer.update({ where: { id: w.lawyer.resp }, data: { lawyerRank: "PARTNER" } });
      await setActive(false);
      const before = await state();
      const hidden = await create(w.u.resp);
      const missing = await create(w.u.resp, { clientId: w.missing });
      expect([hidden.status, hidden.body]).toEqual([404, { statusCode: 404, message: "Müvekkil bulunamadı", error: "Not Found" }]);
      expect([missing.status, missing.body]).toEqual([hidden.status, hidden.body]);
      expect(await state()).toEqual(before);
    });

    it("işlem yetkisi olmayan dosya üyesi pasif müvekkilde de 403 alır", async () => {
      await setActive(false);
      const before = await state();
      expect((await create(w.u.deny)).status).toBe(403);
      expect(await state()).toEqual(before);
    });

    it("eşzamanlı pasifleştirme: süren pasifleştirme beklenir, kayıt pasif müvekkile yazılmaz", async () => {
      const before = await state();
      let pending!: Promise<request.Response>;
      await db.$transaction(async (tx) => {
        await tx.client.update({ where: { id: clientId }, data: { isActive: false } });
        pending = create().then((res) => res);
        // İstek müvekkil satırında bekler; işlem bitmeden sonuç dönmez.
        const early = await Promise.race([pending.then(() => "bitti"), new Promise((resolve) => setTimeout(() => resolve("bekliyor"), 1500))]);
        expect(early).toBe("bekliyor");
      }, { timeout: 20_000 });
      const res = await pending;
      expect([res.status, res.body.reasonCode]).toEqual([409, "POA_CLIENT_INACTIVE"]);
      expect(await state()).toEqual(before);
    });
  });

  describe("K-28 — süresi dolmuş vekâletin iptali", () => {
    const get = (path: string, actor = w.u.link) => agent().get(path).set("x-test-user-id", actor);
    /** R06 / S31: süresi dolmuş vekâletin iptali açık teyit ister. */
    const cancel = (id: string, actor = w.u.link) => agent().delete(`/poa/${id}?confirmExpired=true`).set("x-test-user-id", actor);
    const cancelUnconfirmed = (id: string) => agent().delete(`/poa/${id}`).set("x-test-user-id", w.u.link);

    /** Gece işinin bıraktığı hâl: süreli, bitiş tarihi geçmiş, durumu EXPIRED; c4'e bağlı ve belgesi yüklü. */
    async function expiredPoa() {
      const res = await create(w.u.link, { isLimited: true, validUntil: "2026-04-01T00:00:00.000Z" });
      expect(res.status).toBe(201);
      const row = await db.clientPowerOfAttorney.update({
        where: { id: res.body.id },
        data: { status: "EXPIRED", filePath: "sentetik/ic-yol.pdf", fileSize: 2048, mimeType: "application/pdf" },
      });
      await db.poaCaseLink.create({ data: { tenantId: w.tA, poaId: row.id, clientId, caseId: w.c.c4, sourcePoaUpdatedAt: row.updatedAt } });
      return row;
    }

    it.each([
      ["süresi dolmuş", {}],
      ["süresi geçmiş ama henüz işaretlenmemiş", { status: "ACTIVE" as const }],
    ])("%s vekâlet iptal edilir; kayıt, avukat bağı, dosya bağı ve belge bilgisi silinmez", async (_label, patch) => {
      const { id } = await expiredPoa();
      await db.clientPowerOfAttorney.update({ where: { id }, data: patch });
      const before = await state();

      const res = await cancel(id);
      expect([res.status, res.body]).toEqual([200, { success: true }]);

      const after = await state();
      expect(after.poas).toHaveLength(1);
      const { status, isActive, updatedAt: _updatedAt, ...kept } = after.poas[0];
      const { status: _status, isActive: _isActive, updatedAt: _before, ...original } = before.poas[0];
      expect([status, isActive]).toEqual(["REVOKED", false]);
      expect(kept).toEqual(original);
      expect(after.lawyers).toEqual(before.lawyers);
      expect(after.caseLinks).toEqual(before.caseLinks);
    });

    it("R06 / S31 — açık teyit olmadan iptal 409; hiçbir satır değişmez. Teyitli iptalin tekrarı başarı döner, iz çoğalmaz", async () => {
      const { id } = await expiredPoa();
      const before = await state();
      const refused = await cancelUnconfirmed(id);
      expect([refused.status, refused.body.code]).toEqual([409, "POA_EXPIRED_REVOKE_CONFIRMATION_REQUIRED"]);
      expect(await state()).toEqual(before);

      expect((await Promise.all([cancel(id), cancel(id)])).map((res) => res.status)).toEqual([200, 200]);
      const after = await state();
      const again = await cancelUnconfirmed(id);
      expect([again.status, again.body]).toEqual([200, { success: true }]);
      expect(await state()).toEqual(after);
      expect(await db.auditLog.count({ where: { tenantId: w.tA, action: "POA_REVOKE" } })).toBe(1);
    });

    it("iptal sonrası vekâlet geçersiz okunur; kayıt ve bağlı dosya listesi tarihçede görünür kalır", async () => {
      const { id } = await expiredPoa();
      const linked = (await get(`/poa/${id}/cases`)).body.data.map((row: { caseId: string; fileNumber: string }) => [row.caseId, row.fileNumber]);
      expect(linked).toEqual([[w.c.c4, w.fileNo("c4")]]);
      expect((await cancel(id)).status).toBe(200);

      const single = await get(`/poa/check/valid?clientId=${clientId}&lawyerId=${w.lawyer.link}`);
      expect([single.status, single.body.isValid]).toEqual([200, false]);
      const many = await agent().post("/poa/check/valid-for-lawyers").set("x-test-user-id", w.u.link).send({ clientId, lawyerIds: [w.lawyer.link] });
      expect([many.status, many.body.isValid]).toEqual([201, false]);

      const history = await get(`/poa/client/${clientId}`);
      expect(history.body.map((row: { id: string; status: string; hasFile: boolean }) => [row.id, row.status, row.hasFile])).toEqual([[id, "REVOKED", true]]);
      const links = await get(`/poa/${id}/cases`);
      expect(links.body.data.map((row: { caseId: string; fileNumber: string }) => [row.caseId, row.fileNumber])).toEqual(linked);
    });

    it("bitiş tarihi ileri olan vekâlette de iptal geçerliliği kapatır ve tek denetim kaydı önceki durumu taşır", async () => {
      const { id } = await expiredPoa();
      await db.clientPowerOfAttorney.update({ where: { id }, data: { status: "ACTIVE", validUntil: new Date(Date.now() + 86_400_000) } });
      const valid = () => get(`/poa/check/valid?clientId=${clientId}&lawyerId=${w.lawyer.link}`).then((res) => res.body.isValid);
      expect(await valid()).toBe(true);
      expect((await cancel(id)).status).toBe(200);
      expect(await valid()).toBe(false);
      const audits = await db.auditLog.findMany({ where: { tenantId: w.tA, action: "POA_REVOKE" } });
      expect(audits.map((row) => [row.entityId, row.userId, (row.oldValues as { status: string }).status, row.newValues])).toEqual([
        [id, w.u.link, "ACTIVE", { status: "REVOKED", isActive: false }],
      ]);
    });

    it("yetkisiz dosya üyesi ve salt okuma rolü reddedilir; hiçbir satır değişmez", async () => {
      const { id } = await expiredPoa();
      const before = await state();
      expect((await cancel(id, w.u.deny)).status).toBe(403);
      expect((await cancel(id, w.u.viewer)).status).toBe(403);
      expect((await cancel(id, w.v.allow)).status).toBe(404); // başka büro
      expect(await state()).toEqual(before);
    });
  });

  describe("R06 / S31 — sonradan gelen azil belgesi incelemeye alınır", () => {
    const PDF = Buffer.from("%PDF-1.4 sentetik azil");
    const receive = (id: string, options: { actor?: string; body?: Buffer; type?: string; fields?: Record<string, string> } = {}) => {
      const req = agent().post(`/poa/${id}/dismissal-documents`).set("x-test-user-id", options.actor ?? w.u.link);
      for (const [name, value] of Object.entries(options.fields ?? {})) req.field(name, value);
      return req.attach("file", options.body ?? PDF, { filename: "azil.pdf", contentType: options.type ?? "application/pdf" });
    };
    const list = (id: string, actor = w.u.link) => agent().get(`/poa/${id}/dismissal-documents`).set("x-test-user-id", actor);
    const received = () => db.auditLog.findMany({ where: { tenantId: w.tA, action: "POA_DISMISSAL_RECEIVED" } });
    const tasks = () => db.task.findMany({ where: { tenantId: w.tA, title: "Azil belgesini inceleyin" } });
    const NOTICE = { notaryName: "Sentetik 1. Noterliği", noticeDate: "2026-05-04", journalNo: "2026/77" };
    let id: string;
    beforeEach(async () => {
      id = (await create(w.u.link, { isLimited: true, validUntil: "2026-04-01T00:00:00.000Z" })).body.id;
      await db.clientPowerOfAttorney.update({ where: { id }, data: { status: "EXPIRED" } });
    });

    it("belge kaydı ve tek inceleme görevi oluşur; vekâletin hiçbir alanı değişmez; belge aynen indirilir", async () => {
      const before = await state();
      const res = await receive(id, { fields: NOTICE });
      expect([res.status, res.body.status]).toEqual([201, "RECEIVED"]);
      const { audits: _before, ...unchanged } = before;
      expect(await state()).toMatchObject(unchanged);
      expect(await tasks()).toEqual([expect.objectContaining({ id: res.body.taskId, clientId, assigneeId: w.u.link, status: "PENDING", priority: "HIGH" })]);
      expect((await received()).map((row) => [row.entityId, row.userId])).toEqual([[id, w.u.link]]);

      const rows = (await list(id)).body;
      expect(rows).toEqual([{ id: res.body.recordId, receivedAt: expect.any(String), ...NOTICE, fileName: "azil.pdf" }]);
      const file = await agent().get(`/poa/${id}/dismissal-documents/${rows[0].id}/download`).set("x-test-user-id", w.u.link).buffer(true).parse((r, cb) => {
        const parts: Buffer[] = []; r.on("data", (part: Buffer) => parts.push(part)); r.on("end", () => cb(null, Buffer.concat(parts)));
      });
      expect([file.status, (file.body as Buffer).equals(PDF)]).toEqual([200, true]);
    });

    it("aynı dosya ya da aynı noter + tarih + yevmiye ikinci kez kaydedilmez; eşzamanlı iki istekte de tek kayıt olur", async () => {
      const [a, b] = await Promise.all([receive(id, { fields: NOTICE }), receive(id, { fields: NOTICE })]);
      expect([a.status, b.status]).toEqual([201, 201]);
      expect([a.body.status, b.body.status].sort()).toEqual(["ALREADY_RECEIVED", "RECEIVED"]);
      expect(a.body.recordId).toBe(b.body.recordId);
      const rescanned = await receive(id, { body: Buffer.from("%PDF-1.4 baska tarama"), fields: { ...NOTICE, notaryName: "SENTETİK 1 NOTERLİĞİ", journalNo: " 2026 / 77 " } });
      expect(rescanned.body).toMatchObject({ status: "ALREADY_RECEIVED", recordId: a.body.recordId });
      expect([(await received()).length, (await tasks()).length]).toEqual([1, 1]);
    });

    it("noter, tarih ve yevmiye yazılmadan aynı dosya: ardışık ve eşzamanlı yüklemede tek kayıt ve tek görev", async () => {
      const first = await receive(id);
      const again = await receive(id);
      expect([first.status, first.body.status, again.status, again.body.status]).toEqual([201, "RECEIVED", 201, "ALREADY_RECEIVED"]);
      expect(again.body.recordId).toBe(first.body.recordId);
      expect([(await received()).length, (await tasks()).length]).toEqual([1, 1]);

      const body = Buffer.from("%PDF-1.4 bilgisiz ikinci belge");
      const both = await Promise.all([receive(id, { body }), receive(id, { body })]);
      expect(both.map((res) => res.status)).toEqual([201, 201]);
      expect(both.map((res) => res.body.status).sort()).toEqual(["ALREADY_RECEIVED", "RECEIVED"]);
      expect(both[0].body.recordId).toBe(both[1].body.recordId);
      expect([(await received()).length, (await tasks()).length]).toEqual([2, 2]);
    });

    it("numarasız farklı belge mükerrer sayılmaz: incelemeye alınır, görev önceki belgeyi haber verir", async () => {
      await receive(id, { fields: NOTICE });
      const other = await receive(id, { body: Buffer.from("%PDF-1.4 numarasiz"), fields: { noticeDate: NOTICE.noticeDate } });
      expect(other.body.status).toBe("RECEIVED");
      expect((await tasks()).find((task) => task.id === other.body.taskId)?.description).toContain("daha önce de azil belgesi alınmış");
      expect(await received()).toHaveLength(2);
    });

    it("kapsam dışı 404, yetkisiz ve salt okuma rolü 403, geçersiz dosya / tarih 400; hiçbir kayıt oluşmaz", async () => {
      const before = await state();
      expect((await receive(id, { actor: w.v.allow })).status).toBe(404);
      expect((await list(id, w.v.allow)).status).toBe(404);
      expect((await receive(id, { actor: w.u.deny })).status).toBe(403);
      expect((await receive(id, { actor: w.u.viewer })).status).toBe(403);
      expect((await receive(id, { type: "text/plain" })).status).toBe(400);
      for (const noticeDate of ["04.05.2026", "2026-13-45"]) expect((await receive(id, { fields: { noticeDate } })).status).toBe(400);
      expect(await state()).toEqual(before);
      expect(await tasks()).toEqual([]);
    });
  });
});
