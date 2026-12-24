// CaseLifecycleModule zincirinin çektiği pdf-poppler Linux'ta import anında çıkar; bu test PDF dönüştürmez.
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as request from "supertest";
import { buildScopeApp, createScopeWorld, scopeFlag, scopeHttp, ScopeWorld } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { DebtorModule } from "../debtor.module";

/**
 * FINAL R03 düzeltmesi 2-C (Y-30, karar 11'in dar kısmı): gerçek kurum yanıtı yokken MERNİS / MERSİS doğrulaması
 * hiçbir şey yazmaz ve açık kodla durur. Gerçek HTTP + tek kullanımlık PostgreSQL.
 *
 * KUSUR (düzeltme öncesi): iki uç da `Math.random()` ile "doğrulandı" kararı verip adrese verified / verifiedAt / source yazıyordu.
 * Bu takım `Math.random`u o kararın "başarılı" kalacağı değere sabitler: eski kodda her çağrı satırı kesin olarak değiştirir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Address registry verification requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

const NOT_CONNECTED = {
  statusCode: 503,
  error: "Service Unavailable",
  code: "REGISTRY_CONNECTION_NOT_ESTABLISHED",
  message: "Kurum bağlantısı kurulu değil. Adres doğrulanmadı ve kayıt değiştirilmedi.",
};
const TCKN = "10000000146";
const VKN = "1234567890";

describeDb("2-C — kurum bağlantısı yokken adres doğrulaması yazmaz (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(180_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  const http = scopeHttp(() => app);
  const nodeEnv = process.env.NODE_ENV;

  type Kind = "INDIVIDUAL" | "COMPANY";
  type Side = { debtor: string; registry: string; stale: string; other: string };
  const KINDS: ReadonlyArray<readonly [label: string, kind: Kind, path: "mernis" | "mersis", body: object]> = [
    ["gerçek kişi (TCKN)", "INDIVIDUAL", "mernis", { tckn: TCKN }],
    ["şirket (VKN)", "COMPANY", "mersis", { vkn: VKN }],
  ];

  let sequence = 0;
  /** Borçlu + doğrulanmamış kurum adresi + eskimiş doğrulaması olan kurum adresi + beyan adresi; `caseId` dosyasına bağlı. */
  const side = async (kind: Kind, tenantId = w.tA, caseId = w.c.c4): Promise<Side> => {
    const n = ++sequence;
    const identity = kind === "INDIVIDUAL" ? { tckn: TCKN, firstName: "Sentetik", lastName: `Kişi ${n}` } : { vkn: VKN, companyName: `Sentetik Şirket ${n}` };
    const debtor = (await db.debtor.create({ data: { tenantId, type: kind, name: `Sentetik ${n}-${w.suffix}`, ...identity } as never })).id;
    const type = kind === "INDIVIDUAL" ? "MERNIS" : "LEGAL_CENTER";
    const address = async (street: string, extra: object) =>
      (await db.debtorAddress.create({ data: { debtorId: debtor, street, city: "Ankara", district: "Sentetik", ...extra } as never })).id;
    const registry = await address(`Bir Sk. ${n}`, { type, source: "USER_INPUT" });
    const stale = await address(`İki Sk. ${n}`, { type, source: "CONTRACT", verified: true, verifiedAt: new Date("2026-01-01T00:00:00.000Z"), verifiedSource: "Sentetik kaynak" });
    const other = await address(`Üç Sk. ${n}`, { type: "DECLARED", source: "CLIENT" });
    const link = await db.caseDebtor.create({ data: { caseId, debtorId: debtor, selectedAddressId: registry } as never });
    await db.serviceHistory.create({ data: { caseDebtorId: link.id, addressId: registry, toStatus: "RETURNED", actionDate: new Date("2026-02-01T00:00:00.000Z") } as never });
    return { debtor, registry, stale, other };
  };

  /** İki büronun satırları veritabanının kendi metniyle (updatedAt dahil bütün sütunlar) + denetim / geçmiş / bildirim / istihbarat sayıları. */
  const snapshot = async () => {
    const rows = async (sql: string) => (await db.$queryRawUnsafe<Array<{ row: string }>>(sql, w.tA, w.tB)).map((r) => r.row);
    const where = { tenantId: { in: [w.tA, w.tB] } };
    return {
      addresses: await rows(`SELECT to_jsonb(a)::text AS row FROM "DebtorAddress" a JOIN "Debtor" d ON d."id" = a."debtorId" WHERE d."tenantId" IN ($1, $2) ORDER BY a."id"`),
      debtors: await rows(`SELECT to_jsonb(d)::text AS row FROM "Debtor" d WHERE d."tenantId" IN ($1, $2) ORDER BY d."id"`),
      links: await rows(`SELECT to_jsonb(l)::text AS row FROM "CaseDebtor" l JOIN "Debtor" d ON d."id" = l."debtorId" WHERE d."tenantId" IN ($1, $2) ORDER BY l."id"`),
      history: await rows(`SELECT to_jsonb(h)::text AS row FROM "ServiceHistory" h JOIN "CaseDebtor" l ON l."id" = h."caseDebtorId" JOIN "Debtor" d ON d."id" = l."debtorId" WHERE d."tenantId" IN ($1, $2) ORDER BY h."id"`),
      counts: {
        audit: await db.auditLog.count({ where }),
        notices: await db.debtorCrossCaseNotification.count({ where }),
        intelligence: await db.debtorIntelligence.count({ where }),
        tasks: await db.task.count({ where }),
      },
    };
  };
  const single = (actor: string, id: string, path: string, body: object) => http.post(actor, `/addresses/${id}/verify/${path}`, body);
  const bulk = (actor: string, id: string) => http.post(actor, `/debtors/${id}/addresses/verify-all`);

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [DebtorModule]);
    w = await createScopeWorld(db, "kurumadres");
  });
  beforeEach(() => {
    flag.off();
    jest.spyOn(Math, "random").mockReturnValue(0.99);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    process.env.NODE_ENV = nodeEnv;
  });
  afterAll(async () => {
    flag.restore();
    await app?.close();
    await w?.cleanup(async (tenants) => {
      const where = { tenantId: { in: tenants } };
      const ofDebtor = { debtor: where };
      await db.debtorIntelligence.deleteMany({ where });
      await db.debtorCrossCaseNotification.deleteMany({ where });
      await db.serviceHistory.deleteMany({ where: { caseDebtor: ofDebtor } });
      await db.caseDebtor.deleteMany({ where: ofDebtor });
      await db.debtorAddress.deleteMany({ where: ofDebtor });
      await db.debtor.deleteMany({ where });
    });
    await db?.$disconnect();
  });

  it.each(KINDS)("%s — tekil: 503 + açık kod; satırlar bayt bayt aynı, denetim ve geçmiş satırı eklenmez", async (_label, kind, path, body) => {
    const s = await side(kind);
    const before = await snapshot();
    const responses = [await single(w.u.link, s.registry, path, body), await single(w.u.link, s.stale, path, body)];
    expect({ rows: await snapshot(), bodies: responses.map((r) => [r.status, r.body]) }).toEqual({
      rows: before,
      bodies: [[503, NOT_CONNECTED], [503, NOT_CONNECTED]],
    });
  });

  it.each(KINDS)("%s — toplu: 503 + açık kod; satırlar bayt bayt aynı, denetim ve geçmiş satırı eklenmez", async (_label, kind) => {
    const s = await side(kind);
    const before = await snapshot();
    const res = await bulk(w.u.link, s.debtor);
    expect({ rows: await snapshot(), body: [res.status, res.body] }).toEqual({ rows: before, body: [503, NOT_CONNECTED] });
  });

  it("ortam değişkeni başarı taklidini açamaz: geliştirme / test / üretim kipinde aynı yanıt; serviste rastgele sonuç yok", async () => {
    const s = await side("INDIVIDUAL");
    const before = await snapshot();
    for (const mode of ["development", "test", "production"]) {
      process.env.NODE_ENV = mode;
      expect([mode, (await single(w.u.link, s.registry, "mernis", { tckn: TCKN })).body]).toEqual([mode, NOT_CONNECTED]);
      expect([mode, (await bulk(w.u.link, s.debtor)).body]).toEqual([mode, NOT_CONNECTED]);
    }
    expect(await snapshot()).toEqual(before);
    const source = readFileSync(join(__dirname, "..", "address.service.ts"), "utf8");
    expect(source).not.toMatch(/Math\.random|process\.env/);
  });

  it("yetki, büro sınırı, dosya kapsamı ve girdi denetimleri bağlantı yanıtından ÖNCE ve aynı", async () => {
    const [person, company] = [await side("INDIVIDUAL"), await side("COMPANY")];
    const foreign = await side("INDIVIDUAL", w.tB, w.c.b1);
    const hidden = await side("INDIVIDUAL", w.tA, w.c.c6);
    const before = await snapshot();
    const addressMissing = { statusCode: 404, message: "Adres bulunamadı", error: "Not Found" };
    const debtorMissing = { statusCode: 404, message: "Borçlu bulunamadı", error: "Not Found" };

    for (const id of [foreign.registry, w.missing]) {
      expect((await single(w.u.link, id, "mernis", { tckn: TCKN })).body).toEqual(addressMissing);
      expect((await single(w.u.link, id, "mernis", {})).body).toEqual(addressMissing); // girdi hatası, kaydın varlığını sızdırmaz
      expect((await single(w.u.link, id, "mersis", { vkn: VKN })).body).toEqual(addressMissing);
    }
    for (const id of [foreign.debtor, w.missing]) expect((await bulk(w.u.link, id)).body).toEqual(debtorMissing);

    const message = async (id: string, path: string, body: object) => {
      const res = await single(w.u.link, id, path, body);
      return [res.status, res.body.message];
    };
    expect(await message(company.registry, "mernis", { tckn: TCKN })).toEqual([400, "MERNİS sorgusu sadece gerçek kişiler için yapılabilir"]);
    expect(await message(person.registry, "mersis", { vkn: VKN })).toEqual([400, "MERSİS sorgusu sadece tüzel kişiler için yapılabilir"]);
    for (const tckn of [undefined, "", "123"]) expect(await message(person.registry, "mernis", { tckn })).toEqual([400, "Geçerli bir TCKN gereklidir"]);
    for (const vkn of [undefined, "", "123"]) expect(await message(company.registry, "mersis", { vkn })).toEqual([400, "Geçerli bir VKN gereklidir"]);

    expect((await single(w.u.viewer, person.registry, "mernis", { tckn: TCKN })).body.code).toBe("VIEWER_WRITE_DENIED");
    expect((await bulk(w.u.viewer, person.debtor)).body.code).toBe("VIEWER_WRITE_DENIED");

    flag.on();
    expect((await single(w.u.link, hidden.registry, "mernis", { tckn: TCKN })).body).toEqual(addressMissing);
    expect((await bulk(w.u.link, hidden.debtor)).body).toEqual(debtorMissing);
    expect((await single(w.u.link, person.registry, "mernis", { tckn: TCKN })).body).toEqual(NOT_CONNECTED);
    expect(await snapshot()).toEqual(before);
  });

  it("elle doğrulama yolları sürer: adres güncellemesi ve saha istihbaratı sonucu adresi doğrular", async () => {
    const s = await side("INDIVIDUAL");
    const put = await request(app.getHttpServer()).put(`/addresses/${s.registry}`).set("x-test-user-id", w.u.link).send({ verified: true });
    expect([put.status, put.body.verified]).toEqual([200, true]);
    const intel = await http.post(w.u.link, `/debtors/${s.debtor}/intelligence`, { addressId: s.other, intelType: "ACTIVITY_CHECK", result: "VERIFIED_PRESENT" });
    expect(intel.status).toBe(201);
    const rows = await db.debtorAddress.findMany({ where: { id: { in: [s.registry, s.other] } }, select: { id: true, verified: true, source: true, verifiedSource: true } });
    expect(rows.find((r) => r.id === s.registry)).toMatchObject({ verified: true, source: "USER_INPUT" });
    expect(rows.find((r) => r.id === s.other)).toMatchObject({ verified: true, verifiedSource: "FIELD" });
  });
});
