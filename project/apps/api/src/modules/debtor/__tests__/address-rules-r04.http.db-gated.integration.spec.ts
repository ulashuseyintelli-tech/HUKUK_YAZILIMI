// CaseLifecycleModule zincirinin çektiği pdf-poppler Linux'ta import anında çıkar; bu test PDF dönüştürmez.
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { DebtorType, InstitutionType, PrismaClient, UyapQueryType } from "@prisma/client";
import * as request from "supertest";
import { buildScopeApp, createScopeWorld, scopeFlag, scopeHttp, ScopeWorld } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { AddressDiscoveryModule } from "../../address-discovery/address-discovery.module";
import { UYAP_QUERY_CODES } from "../../address-discovery/dto/uyap-query.dto";
import { AuditModule } from "../../audit/audit.module";
import { DebtorModule } from "../debtor.module";

/**
 * FINAL R04 §3 — borçlu, adres, tebligat kuralları (R03D-22, R03D-23, R03D-27, ADR-1, ADR-2, ADR-3).
 * Gerçek HTTP + tek kullanımlık PostgreSQL; bütün veri sentetiktir, UYAP çağrısı yoktur.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Address rules (R04) require TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

const OLD = new Date("2026-01-01T00:00:00.000Z");

describeDb("FINAL R04 §3 — adres kuralları (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(180_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  const http = scopeHttp(() => app);
  const put = (path: string, body: object) => request(app.getHttpServer()).put(path).set("x-test-user-id", w.u.link).send(body);
  const post = (path: string, body: object) => http.post(w.u.link, path, body);
  const get = (path: string) => http.get(w.u.link, path);

  let sequence = 0;
  const debtor = async (type: DebtorType = "INDIVIDUAL") => {
    const id = (await db.debtor.create({ data: { tenantId: w.tA, type, name: `Sentetik R04 ${++sequence}-${w.suffix}` } as never })).id;
    const link = (await db.caseDebtor.create({ data: { caseId: w.c.c4, debtorId: id } as never })).id;
    return { id, link };
  };
  const address = async (debtorId: string, extra: object = {}) =>
    (await db.debtorAddress.create({ data: { debtorId, street: `Sentetik Sk. ${++sequence}`, city: "Ankara", type: "DECLARED", source: "CLIENT", ...extra } as never })).id;
  const row = (id: string) => db.debtorAddress.findUniqueOrThrow({ where: { id } });
  const rows = (debtorId: string) => db.debtorAddress.findMany({ where: { debtorId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  const letter = async (caseDebtorId: string, institution: InstitutionType, letterType: string) =>
    (await db.institutionLetter.create({ data: { tenantId: w.tA, caseDebtorId, institution, letterType, subject: "Sentetik", body: "Sentetik", status: "SENT" } })).id;
  const respondLetter = (id: string, body: object) => put(`/address-discovery/institution-letter/${id}/responded`, body);
  const uyapQuery = async (caseDebtorId: string, queryType: UyapQueryType = "NUFUS_ADRES", status: "PENDING" | "COMPLETED" | "FAILED" | "NO_RESULT" = "PENDING") =>
    (await db.uyapQuery.create({ data: { tenantId: w.tA, caseDebtorId, queryType, queryCode: UYAP_QUERY_CODES[queryType], requestedBy: w.u.link, status } })).id;
  const answer = (queryId: string, body: object) => put(`/address-discovery/uyap-query/${queryId}/response`, body);

  /** Adres düzenlemenin iki ucu: çekmece / form ve borçlu listesi. */
  const EDIT_PATHS = [
    ["adres ucu", (_d: string, id: string) => `/addresses/${id}`],
    ["borçlu listesi ucu", (d: string, id: string) => `/debtors/${d}/addresses/${id}`],
  ] as const;

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AuditModule, DebtorModule, AddressDiscoveryModule]);
    w = await createScopeWorld(db, "adresr04");
    flag.off();
  });
  afterAll(async () => {
    flag.restore();
    await app?.close();
    await w?.cleanup(async (tenants) => {
      const where = { tenantId: { in: tenants } };
      const ofDebtor = { debtor: where };
      await db.debtorIntelligence.deleteMany({ where });
      await db.debtorCrossCaseNotification.deleteMany({ where });
      await db.taskHistoryEvent.deleteMany({ where });
      await db.task.deleteMany({ where });
      await db.uyapQuery.deleteMany({ where });
      await db.institutionLetter.deleteMany({ where });
      await db.caseDebtor.deleteMany({ where: ofDebtor });
      await db.debtorAddress.deleteMany({ where: ofDebtor });
      await db.debtor.deleteMany({ where });
    });
    await db?.$disconnect();
  });

  describe("R03D-22 — adresli Tapu yanıtı", () => {
    it.each(["INDIVIDUAL", "COMPANY"] as const)("%s borçlu: yanıt kaydedilir, adres doğrulanmamış açılır ve başka bir kurumun etiketini almaz", async (type) => {
      const d = await debtor(type);
      const id = await letter(d.link, "TAPU", "GAYRIMENKUL_SORGU");
      const res = await respondLetter(id, { addresses: [{ fullAddress: "Sentetik Taşınmaz Sk. 1", city: "Ankara", district: "Mamak" }] });
      expect([res.status, res.body.status, res.body.addressesFound]).toEqual([200, "RESPONDED", 1]);
      expect(res.body.addressNotices).toEqual([expect.objectContaining({ code: "ADDED_UNVERIFIED", message: expect.stringContaining("taşınmazın adresi") })]);
      expect((await rows(d.id)).map((r) => [r.street, r.source, r.verified, r.verifiedAt, r.canApply21_2])).toEqual([["Sentetik Taşınmaz Sk. 1", "USER_INPUT", false, null, false]]);
      const [seen] = (await get(`/debtors/${d.id}/addresses`)).body;
      expect([seen.responseOrigin, seen.verificationBasis]).toEqual([expect.stringContaining("taşınmazın adresi"), undefined]);
    });

    it("kayıtlı adresle aynı metni bildiren Tapu yanıtı mevcut satırı doğrulamaz ve değiştirmez", async () => {
      const d = await debtor();
      const known = await address(d.id, { street: "Sentetik Taşınmaz Sk. 2" });
      const before = await row(known);
      const res = await respondLetter(await letter(d.link, "TAPU", "GAYRIMENKUL_SORGU"), { addresses: [{ fullAddress: "Sentetik Taşınmaz Sk. 2", city: "Ankara" }] });
      expect([res.status, res.body.addressNotices?.[0]?.code, await rows(d.id)]).toEqual([200, "NOT_DEBTOR_ADDRESS", [before]]);
    });
  });

  describe("R03D-23 — tür değişince TK 21/2 adaylığı ve hukuki öncelik yenilenir", () => {
    const derived = async (id: string) => {
      const { type, canApply21_2, legalPriority } = await row(id);
      return [type, canApply21_2, legalPriority];
    };
    /** İki uç türü farklı alanla alır. */
    const typeBody = { "adres ucu": (type: string) => ({ type }), "borçlu listesi ucu": (type: string) => ({ addressType: type === "MERNIS" ? "MERNIS" : "IS", isMernis: type === "MERNIS" }) };

    describe.each(EDIT_PATHS)("%s", (path, url) => {
      it("MERNİS'e ve MERNİS'ten: iki yönde de türe uyar, eski değer kalmaz", async () => {
        const d = await debtor();
        const id = await address(d.id);
        expect((await put(url(d.id, id), typeBody[path]("MERNIS"))).status).toBe(200);
        expect(await derived(id)).toEqual(["MERNIS", true, "HIGH"]);
        expect((await put(url(d.id, id), typeBody[path]("BUSINESS_HQ"))).status).toBe(200);
        expect(await derived(id)).toEqual(["BUSINESS_HQ", false, "MEDIUM"]);
      });

      it("tür değişmeyen düzenleme bu iki alanı değiştirmez", async () => {
        const d = await debtor();
        const id = await address(d.id, { legalPriority: "LOW" });
        expect((await put(url(d.id, id), { postalCode: "06100" })).status).toBe(200);
        expect(await derived(id)).toEqual(["DECLARED", false, "LOW"]);
      });
    });

    it("borçlu listesinden ekleme ve borçlu oluştururken toplu ekleme aynı değerleri yazar", async () => {
      const d = await debtor();
      expect((await post(`/debtors/${d.id}/addresses`, { addressType: "MERNIS", isMernis: true, street: "Sentetik Sk. 1", city: "Ankara" })).status).toBe(201);
      const bulk = await post("/debtors", {
        type: "INDIVIDUAL", firstName: "Sentetik", lastName: `R04 toplu ${w.suffix}`,
        addresses: [{ addressType: "MERNIS", isMernis: true, street: "Sentetik Sk. 1", city: "Ankara" }, { addressType: "KEP", street: "Sentetik Sk. 2", city: "Ankara" }],
      });
      expect(bulk.status).toBe(201);
      const values = async (debtorId: string) => (await rows(debtorId)).map((r) => [r.type, r.canApply21_2, r.legalPriority]).sort();
      expect(await values(d.id)).toEqual([["MERNIS", true, "HIGH"]]);
      expect(await values(bulk.body.id)).toEqual([["KEP", false, "LOW"], ["MERNIS", true, "HIGH"]]);
    });
  });

  describe("R03D-27 — iade sonrası öneride başka kişiye ait adres", () => {
    const FOREIGN = "Sentetik Yakın Sk. 5";
    const ORIGIN = "aile üyelerinin adresi";
    /** İade edilen adres + aile yanıtından gelen satır. */
    const returned = async (extra?: object) => {
      const d = await debtor();
      const current = await address(d.id, { isPrimary: true });
      expect((await answer(await uyapQuery(d.link, "AILE"), { status: "COMPLETED", addresses: [{ fullAddress: FOREIGN, city: "Ankara" }] })).status).toBe(200);
      const foreign = (await rows(d.id)).find((r) => r.street === FOREIGN)!.id;
      const own = extra ? await address(d.id, extra) : undefined;
      return { d, current, foreign, own };
    };
    const suggest = async (debtorId: string, addressId: string) => (await post(`/addresses/${addressId}/suggest-next`, { debtorId, returnReason: "MOVED" })).body;

    it("borçlunun başka adresi varsa sırası sonra gelse de o önerilir; uyarı yoktur", async () => {
      const { d, current, own } = await returned({ type: "BUSINESS_BRANCH", legalPriority: "LOW" });
      const res = await suggest(d.id, current);
      expect([res.nextAddress.id, res.warning]).toEqual([own, undefined]);
      const chain = (await get(`/debtors/${d.id}/notification-chain`)).body;
      expect(chain.addresses.filter((a: any) => a.nextInChain).map((a: any) => a.address.id)).toEqual([own]);
    });

    it("yalnız başka kişinin adresi kaldıysa öneri bunu açıkça söyler; zincir de aynı uyarıyı verir", async () => {
      const { d, current, foreign } = await returned();
      const res = await suggest(d.id, current);
      expect(res.nextAddress.id).toBe(foreign);
      expect(res.warning).toContain(ORIGIN);
      expect(res.suggestion).toContain(res.warning);
      const chain = (await get(`/debtors/${d.id}/notification-chain`)).body;
      expect(chain.recommendation).toContain(res.warning);
    });

    it("başarı sıralamasında başka kişinin adresi borçlununkilerden sonra gelir", async () => {
      const { d, foreign } = await returned({ type: "KEP", legalPriority: "LOW" });
      const sorted = (await get(`/debtors/${d.id}/addresses/sorted`)).body as any[];
      expect([sorted.length, sorted[2].id]).toEqual([3, foreign]);
    });
  });
});
