// DebtorModule grafiği `pdf-poppler`'ı yükleyebilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient, type TaskSubType } from "@prisma/client";
import { ScopeWorld, buildScopeApp, createScopeWorld, scopeHttp } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { DebtorModule } from "../debtor.module";

/**
 * FINAL R04 (R03D-06) — borçlu ayrıntısındaki "Yeni Adres" formu `type` / `source` gövdesi yollar. Aynı rota iki denetleyicide tanımlıydı;
 * çalışan uç yalnız `addressType` gövdesini kabul ettiği için form 400 alıyordu. Tek uç artık iki gövdeyi de kabul eder.
 * Gerçek HTTP (genel doğrulama borusuyla) + tek kullanımlık PostgreSQL. Veri sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Debtor address form create requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("R03D-06 — borçlu ayrıntısındaki Yeni Adres formu (HTTP + PostgreSQL)", () => {
  jest.setTimeout(180_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const http = scopeHttp(() => app);
  const debtor = async () => (await db.debtor.create({ data: { tenantId: w.tA, type: "INDIVIDUAL", firstName: "Sentetik", lastName: "Borçlu", name: "Sentetik Borçlu" } as never })).id;
  /** AddressFormModal'ın ilk hâli: boş metin alanları da gövdede gider. */
  const form = (over: object = {}) => ({ type: "BUSINESS_HQ", source: "CONTRACT", street: "Sentetik Cad. No:1", city: "Ankara", district: "", postalCode: "", notes: "", ...over });
  const rows = (debtorId: string) => db.debtorAddress.findMany({ where: { debtorId }, orderBy: { createdAt: "asc" } });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [DebtorModule]);
    w = await createScopeWorld(db, "adrform");
  });
  afterAll(async () => {
    await app?.close();
    if (db && w) await w.cleanup(async (tenants) => void (await db.task.deleteMany({ where: { tenantId: { in: tenants } } }).catch(() => undefined)));
    await db?.$disconnect();
  });

  it("form gövdesi 201 alır; seçilen tür ve kaynak yazılır, adres doğrulanmamış kalır, ilk adres birincil olur", async () => {
    const d = await debtor();
    const res = await http.post(w.u.link, `/debtors/${d}/addresses`, form({ notes: "Kapıcıya sorulacak" }));
    expect([res.status, res.body.type, res.body.source]).toEqual([201, "BUSINESS_HQ", "CONTRACT"]);
    await http.post(w.u.link, `/debtors/${d}/addresses`, form({ type: "DECLARED", source: "USER_INPUT", street: "Sentetik Cad. No:2" })).expect(201);
    expect((await rows(d)).map((r) => [r.type, r.source, r.street, r.verified, r.isPrimary, r.notes || null])).toEqual([
      ["BUSINESS_HQ", "CONTRACT", "Sentetik Cad. No:1", false, true, "Kapıcıya sorulacak"],
      ["DECLARED", "USER_INPUT", "Sentetik Cad. No:2", false, false, null],
    ]);
  });

  it("yeni adresin öteki yoldaki sonuçları formda da doğar: eksik bilgi görevi güncellenir, saha teyidi görevi bir kez açılır; aynı adres ikinci satır açmaz", async () => {
    const created = await http.post(w.u.link, "/debtors", { type: "INDIVIDUAL", firstName: "Sentetik", lastName: `Adressiz ${w.suffix}` });
    const d = created.body.id;
    const task = (taskSubType: TaskSubType) => db.task.findMany({ where: { tenantId: w.tA, debtorId: d, taskSubType }, select: { missingFields: true, status: true, addressId: true } });
    const before = (await task("DEBTOR_INFO"))[0].missingFields as string[];
    await http.post(w.u.link, `/debtors/${d}/addresses`, form()).expect(201);
    const [address] = await rows(d);
    expect(((await task("DEBTOR_INFO"))[0].missingFields as string[]).length).toBe(before.length - 1);
    expect(await task("DEBTOR_INTELLIGENCE")).toEqual([{ missingFields: null, status: "PENDING", addressId: address.id }]);
    await db.task.updateMany({ where: { debtorId: d, taskSubType: "DEBTOR_INTELLIGENCE" }, data: { status: "COMPLETED" } });
    await http.post(w.u.link, `/debtors/${d}/addresses`, form()).expect(201);
    expect([(await rows(d)).length, (await task("DEBTOR_INTELLIGENCE")).map((t) => t.status)]).toEqual([1, ["COMPLETED"]]);
  });

  it("borçlu listesindeki adres gövdesi (addressType) değişmeden çalışır", async () => {
    const d = await debtor();
    await http.post(w.u.link, `/debtors/${d}/addresses`, { addressType: "IS", street: "Sentetik Sk. 4", city: "Ankara", isPrimary: true }).expect(201);
    expect((await rows(d)).map((r) => [r.source, r.isPrimary])).toEqual([["USER_INPUT", true]]);
  });

  it("tür hiç verilmezse, tür ya da kaynak listede yoksa 400; satır yazılmaz", async () => {
    const d = await debtor();
    for (const body of [{ street: "x", city: "y" }, form({ type: "YOK" }), form({ source: "YOK" }), form({ source: undefined }), form({ street: 5 }), form({ verified: true })])
      expect([JSON.stringify(body), (await http.post(w.u.link, `/debtors/${d}/addresses`, body)).status]).toEqual([JSON.stringify(body), 400]);
    expect(await rows(d)).toEqual([]);
  });
});
