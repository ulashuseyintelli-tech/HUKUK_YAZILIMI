// Modül grafiği `pdf-poppler`'ı yükleyebilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import * as ExcelJS from "exceljs";
import * as request from "supertest";
import { ScopeWorld, buildScopeApp, createScopeWorld, scopeHttp } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { ClientInfoRequestService } from "../../address-discovery/client-info-request.service";
import { CaseModule } from "../../case/case.module";
import { ExportImportModule } from "../../export-import/export-import.module";
import { ClientModule } from "../client.module";

/**
 * R05 karar 47 — `POST /clients` adsız müvekkil açmaz: kişide ad ve soyad, kurumda kurum adı (web formlarının bugünkü şartı). Şart yalnız
 * bu HTTP ucundadır: aynı servisi kullanan dosya açılışı tek kelimelik adı meşru biçimde soyadsız yollar; içe aktarma kendi satır
 * denetimini yapar; düzenleme ucu değişmez. Gerçek HTTP + tek kullanımlık PostgreSQL; veri sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Client name requirement needs TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("POST /clients — ad zorunludur (gerçek HTTP + PostgreSQL)", () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const http = scopeHttp(() => app);
  const count = () => db.client.count({ where: { tenantId: w.tA } });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [CaseModule, ClientModule, ExportImportModule]);
    jest.spyOn(app.get(ClientInfoRequestService, { strict: false }), "sendAutoRequestOnCaseCreate").mockResolvedValue(undefined as never);
    w = await createScopeWorld(db, "cname");
  });
  afterAll(async () => {
    await app?.close();
    if (db && w) {
      await w.cleanup(async (tenants) => {
        await db.task.deleteMany({ where: { tenantId: { in: tenants } } }).catch(() => undefined);
      });
    }
    await db?.$disconnect();
  });

  const PERSON_MESSAGE = "Ad ve soyad zorunludur";
  const COMPANY_MESSAGE = "Kurum adı zorunludur";

  it.each([
    ["boş gövde", {}, PERSON_MESSAGE],
    ["yalnız tür: PERSON", { type: "PERSON" }, PERSON_MESSAGE],
    ["eski tür: INDIVIDUAL", { type: "INDIVIDUAL" }, PERSON_MESSAGE],
    ["yalnız boşluk", { type: "PERSON", firstName: "  ", lastName: "\t" }, PERSON_MESSAGE],
    ["soyad yok", { type: "PERSON", firstName: "Sentetik" }, PERSON_MESSAGE],
    ["ad null", { type: "PERSON", firstName: null, lastName: "Soyad" }, PERSON_MESSAGE],
    ["kişide yalnız kurum adı", { type: "PERSON", companyName: "Sentetik A.Ş." }, PERSON_MESSAGE],
    ["şirket, ad yok", { type: "COMPANY" }, COMPANY_MESSAGE],
    ["şirket, yalnız boşluk", { type: "COMPANY", companyName: "   " }, COMPANY_MESSAGE],
    ["kamu, kişi adı verilmiş", { type: "PUBLIC", firstName: "Sentetik", lastName: "Kişi" }, COMPANY_MESSAGE],
  ])("%s → 400; müvekkil, denetim kaydı ve görev oluşmaz", async (_label, body, message) => {
    const side = async () => [await count(), await db.auditLog.count({ where: { tenantId: w.tA, action: "CLIENT_CREATE" } }), await db.task.count({ where: { tenantId: w.tA } })];
    const before = await side();
    const res = await http.post(w.u.link, "/clients", body);
    expect([res.status, res.body.message]).toEqual([400, message]);
    expect(await side()).toEqual(before);
  });

  it("yetkisiz aktör ad eksikken de 403 alır (yetki kararı önce gelir)", async () => {
    expect((await http.post(w.u.viewer, "/clients", {})).status).toBe(403);
  });

  it.each([
    ["kişi", { type: "PERSON", firstName: "Sentetik", lastName: "Kişi" }, "Sentetik Kişi"],
    ["tür verilmemiş kişi", { firstName: "Sentetik", lastName: "Türsüz" }, "Sentetik Türsüz"],
    ["şirket (kimliksiz)", { type: "COMPANY", companyName: "Sentetik Şirket" }, "Sentetik Şirket"],
    ["kamu", { type: "PUBLIC", companyName: "Sentetik Kamu" }, "Sentetik Kamu"],
  ])("geçerli girdi açılır: %s", async (_label, body, displayName) => {
    const res = await http.post(w.u.link, "/clients", body);
    expect([res.status, res.body.data?.displayName]).toEqual([201, displayName]);
  });

  it("düzenleme ucu değişmez: ad göndermeyen düzenleme kaydedilir", async () => {
    const id = (await http.post(w.u.link, "/clients", { type: "PERSON", firstName: "Sentetik", lastName: "Düzenleme" })).body.data.id;
    const { version } = await db.client.findUniqueOrThrow({ where: { id }, select: { version: true } });
    const caseId = w.c.c4;
    await db.caseClient.create({ data: { caseId, clientId: id } });
    const res = await request(app.getHttpServer()).put(`/clients/${id}`).set("x-test-user-id", w.u.link).send({ notes: "sentetik not", expectedVersion: version });
    expect([res.status, res.body.message]).toEqual([200, undefined]);
    expect(await db.client.findUniqueOrThrow({ where: { id }, select: { notes: true, displayName: true } })).toEqual({ notes: "sentetik not", displayName: "Sentetik Düzenleme" });
  });

  // R06b S2: adsız müvekkil dosya açılışından ya da düzenlemeden de oluşmaz.
  it.each([["PERSON", "   "], ["COMPANY", " \t "], ["PUBLIC", "  "], ["PERSON", ""]])("dosya açılışı: adı boş satır içi alacaklı (%s, %j) → 400; dosya, müvekkil ve avukat kaydı oluşmaz", async (type, name) => {
    const side = async () => [await count(), await db.case.count({ where: { tenantId: w.tA } }), await db.lawyer.count({ where: { tenantId: w.tA } }), await db.auditLog.count({ where: { tenantId: w.tA } })];
    const before = await side();
    const res = await http.post(w.u.link, "/cases", {
      fileNumber: `R06AD-${w.suffix}`, type: "GENERAL_EXECUTION",
      creditors: [{ type: "PERSON", name: "Sentetik Geçerli" }, { type, name }],
      lawyers: [{ id: w.lawyer.link, name: "Av", surname: "P3" }],
      debtors: [{ type: "INDIVIDUAL", name: "Sentetik Borçlu" }],
    });
    expect([res.status, res.body.message]).toEqual([400, "Alacaklının adı zorunludur"]);
    expect(await side()).toEqual(before);
  });

  describe("düzenleme (yönetici)", () => {
    // Ad düzenlemesi ADMIN hesap ve müvekkilin dosyasında görev ister.
    beforeAll(async () => { await db.user.update({ where: { id: w.u.link }, data: { role: "ADMIN" } }); });
    afterAll(async () => { await db.user.update({ where: { id: w.u.link }, data: { role: "USER" } }); });
    const make = async (data: object) => {
      const client = await db.client.create({ data: { tenantId: w.tA, ...data } as never });
      await db.caseClient.create({ data: { caseId: w.c.c4, clientId: client.id } });
      return client;
    };
    const put = async (id: string, body: object) => {
      const { version } = await db.client.findUniqueOrThrow({ where: { id }, select: { version: true } });
      return request(app.getHttpServer()).put(`/clients/${id}`).set("x-test-user-id", w.u.link).send({ ...body, expectedVersion: version });
    };
    const row = (id: string) => db.client.findUniqueOrThrow({ where: { id } });
    const PERSON = { type: "PERSON", name: "Sentetik Ad", displayName: "Sentetik Ad", firstName: "Sentetik", lastName: "Ad" };
    const COMPANY = { type: "COMPANY", name: "Sentetik Kurum", displayName: "Sentetik Kurum", companyName: "Sentetik Kurum" };

    it.each([
      ["kişi, ad ve soyad boş", PERSON, { firstName: "", lastName: " " }],
      ["kişi, tür de gönderilmiş", PERSON, { type: "PERSON", firstName: " ", lastName: "" }],
      ["kurum, yalnız boşluk", COMPANY, { companyName: "   " }],
      ["kurum, boş", COMPANY, { companyName: "" }],
    ])("adı boşaltan düzenleme 400; kayıt değişmez: %s", async (_label, data, body) => {
      const { id } = await make(data);
      const before = await row(id);
      const res = await put(id, body);
      expect([res.status, res.body.message]).toEqual([400, "Müvekkilin adı boş bırakılamaz"]);
      expect(await row(id)).toEqual(before);
    });

    it("tek kelimelik ada düzenleme ve ad göndermeyen eski adsız kayıt düzenlemesi kabul edilir", async () => {
      const named = await make(PERSON);
      expect((await put(named.id, { firstName: "Tekad", lastName: "" })).status).toBe(200);
      expect((await row(named.id)).displayName).toBe("Tekad");
      const nameless = await make({ type: "PERSON", name: "", displayName: "" });
      expect((await put(nameless.id, { type: "PERSON", notes: "sentetik not" })).status).toBe(200);
      expect(await row(nameless.id)).toMatchObject({ notes: "sentetik not", displayName: "" });
    });

    it("ad parçaları boş eski kayıtta yalnız tür gönderilince görünen ad silinmez", async () => {
      const { id } = await make({ type: "PERSON", name: "Sentetik Eski", displayName: "Sentetik Eski" });
      expect((await put(id, { type: "PERSON", notes: "sentetik not" })).status).toBe(200);
      expect(await row(id)).toMatchObject({ name: "Sentetik Eski", displayName: "Sentetik Eski", notes: "sentetik not" });
    });
  });

  it("dosya açılışı: tek kelimelik kişi adı, kurum ve kamu alacaklısı eskisi gibi kabul edilir", async () => {
    const res = await http.post(w.u.link, "/cases", {
      fileNumber: `R05AD-${w.suffix}`, type: "GENERAL_EXECUTION",
      creditors: [
        { type: "PERSON", name: "Tekad" }, { type: "PERSON", name: "Sentetik İki Ad" },
        { type: "COMPANY", name: "Sentetik Açılış A.Ş." }, { type: "PUBLIC", name: "Sentetik Açılış Kurumu" },
      ],
      lawyers: [{ id: w.lawyer.link, name: "Av", surname: "P3" }],
      debtors: [{ type: "INDIVIDUAL", name: "Sentetik Borçlu" }],
    });
    expect([res.status, res.body.message]).toEqual([201, undefined]);
    const rows = await db.caseClient.findMany({ where: { caseId: res.body.id }, select: { client: { select: { name: true } } } });
    expect(rows.map((r) => r.client.name).sort()).toEqual(["Sentetik Açılış A.Ş.", "Sentetik Açılış Kurumu", "Sentetik İki Ad", "Tekad"].sort());
  });

  it("içe aktarma: geçerli satırlar yazılır, adsız satır kendi satır hatasını verir", async () => {
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet("Müvekkiller");
    const row = (type: string, first: string, last: string, company: string) => { const r: string[] = []; r[1] = type; r[2] = first; r[3] = last; r[9] = company; sheet.addRow(r); };
    row("Tür", "Ad", "Soyad", "Kurum");
    row("PERSON", "Sentetik", "Aktarım", "");
    row("COMPANY", "", "", "Sentetik Aktarım A.Ş.");
    row("PUBLIC", "", "", "Sentetik Aktarım Kurumu");
    row("PERSON", "Yalnızad", "", "");
    const before = await count();
    const res = await request(app.getHttpServer()).post("/export-import/clients/import").set("x-test-user-id", w.u.link)
      .attach("file", Buffer.from(await book.xlsx.writeBuffer()), "sentetik.xlsx");
    expect([res.status, res.body.errors]).toEqual([201, [{ row: 5, message: "Ad ve Soyad zorunlu" }]]);
    expect((await count()) - before).toBe(3);
  });
});
