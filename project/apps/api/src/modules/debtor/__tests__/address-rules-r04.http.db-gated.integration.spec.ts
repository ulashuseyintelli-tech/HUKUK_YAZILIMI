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
import { PrismaService } from "@/prisma/prisma.service";
import { TemplateEngineService } from "../../template-engine/template-engine.service";
import { UyapXmlService } from "../../uyap/uyap-xml.service";
import { ValidationGateService } from "../../validation-gate/validation-gate.service";
import { DebtorModule } from "../debtor.module";
import { sentetikOranSatirlari, sentetikOranSil } from "../../../../test/sentetik-oran-satirlari";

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
  const get = (path: string, user: string = w.u.link) => http.get(user, path);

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
    await sentetikOranSatirlari(db, w.tA); // belge, takip gününün doğrulanmış oranı olmadan üretilmez (soru 6-A)
    flag.off();
  });
  afterAll(async () => {
    flag.restore();
    await app?.close();
    await w?.cleanup(async (tenants) => {
      await sentetikOranSil(db, tenants);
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

  describe("ADR-1 — esaslı metin değişince doğrulama düşer, geçmiş korunur", () => {
    const AT = new Date("2026-01-05T10:00:00Z");
    const BASES: Array<[string, object]> = [
      ["saha", { source: "CLIENT", verifiedSource: "FIELD" }],
      ["elle", { source: "CONTRACT", verifiedSource: "MANUAL" }],
      ["kurum yanıtı", { source: "UYAP_AA", verifiedSource: "UYAP AA - sentetik" }],
      ["dayanaksız", { source: "CLIENT", verifiedSource: null }],
    ];
    const history = async (addressId: string) => (await get(`/addresses/${addressId}/changes`)).body as any[];

    describe.each(EDIT_PATHS)("%s", (_path, url) => {
      it.each(BASES)("%s dayanağı: sokak, il ya da ilçe değişince düşer; geçmişte kim, ne zaman, hangi dayanak ve eski metin durur", async (_label, basis: any) => {
        for (const change of [{ street: "Sentetik Yeni Sk. 9" }, { city: "İzmir" }, { district: "Mamak" }]) {
          const d = await debtor();
          const id = await address(d.id, { district: "Çankaya", verified: true, verifiedAt: AT, confidenceScore: 90, ...basis });
          const before = await row(id);
          expect((await put(url(d.id, id), change)).body).toMatchObject({ verified: false });
          expect(await row(id)).toMatchObject({ ...change, verified: false, verifiedAt: null });
          const events = await history(id);
          expect(events).toHaveLength(1);
          expect(events[0]).toMatchObject({
            event: "TEXT_CHANGED", verifiedAfter: false, actorUserId: w.u.link, street: before.street, city: before.city, district: before.district,
            verified: true, verifiedAt: AT.toISOString(), verifiedSource: basis.verifiedSource,
          });
          expect(Date.parse(events[0].createdAt)).toBeGreaterThan(Date.now() - 60_000);
        }
      });

      it("harf, boşluk, noktalama ve posta kodu farkı doğrulamayı düşürmez, geçmiş açmaz", async () => {
        const d = await debtor();
        const id = await address(d.id, { district: "Çankaya", verified: true, verifiedAt: AT, source: "CLIENT", verifiedSource: "FIELD" });
        const { street } = await row(id);
        expect((await put(url(d.id, id), { street: ` ${street.toLocaleUpperCase("tr")}. `, city: "ankara", postalCode: "06100" })).status).toBe(200);
        expect(await row(id)).toMatchObject({ verified: true, verifiedAt: AT, verifiedSource: "FIELD" });
        expect(await history(id)).toEqual([]);
      });

      it("tam metin ve tekilleştirme özeti yeni metne göre yenilenir; aynı adres ikinci satır açmaz (R03D-08)", async () => {
        const d = await debtor();
        const first = (await post(`/debtors/${d.id}/addresses`, { addressType: "TEBLIGAT", street: "Sentetik Eski Sk. 1", city: "Ankara" })).body.id;
        expect((await put(url(d.id, first), { street: "Sentetik Yeni Sk. 2" })).status).toBe(200);
        expect((await row(first)).fullText).toBe("Sentetik Yeni Sk. 2, Ankara");
        const add = async (street: string) => (await post(`/debtors/${d.id}/addresses`, { addressType: "TEBLIGAT", street, city: "Ankara" })).body.id;
        expect(await add("Sentetik Yeni Sk. 2")).toBe(first);
        expect(await add("Sentetik Eski Sk. 1")).not.toBe(first);
      });

      it("metin başka bir satırınkiyle aynı olursa istek düşmez; öteki satırın özeti korunur", async () => {
        const d = await debtor();
        const add = async (street: string) => (await post(`/debtors/${d.id}/addresses`, { addressType: "TEBLIGAT", street, city: "Ankara" })).body.id;
        const [one, two] = [await add("Sentetik Bir Sk. 1"), await add("Sentetik İki Sk. 2")];
        expect((await put(url(d.id, two), { street: "Sentetik Bir Sk. 1" })).status).toBe(200);
        expect([(await row(one)).addressHash === null, (await row(two)).addressHash]).toEqual([false, null]);
      });

      it.each(["saha teyidi", "kurum yanıtı"])("metin düzenlenirken araya giren %s eski metne aittir: yeni metin doğrulanmış kalmaz (R03D-29)", async (between) => {
        const d = await debtor();
        const id = await address(d.id, { district: "Çankaya", source: "CLIENT" });
        const { street } = await row(id);
        const queryId = await uyapQuery(d.link);
        const delegate = app.get(PrismaService, { strict: false }).debtorAddress as any;
        const read = delegate.findFirst;
        let entered = 0;
        delegate.findFirst = async (args: any) => {
          const found = await read.call(delegate, args);
          if (args?.where?.id === id && entered++ === 0) {
            if (between === "kurum yanıtı") await answer(queryId, { status: "COMPLETED", addresses: [{ fullAddress: street, city: "Ankara", district: "Çankaya" }] });
            else await post(`/debtors/${d.id}/intelligence`, { addressId: id, intelType: "ACTIVITY_CHECK", result: "VERIFIED_PRESENT" });
            expect((await row(id)).verified).toBe(true);
          }
          return found;
        };
        try {
          expect((await put(url(d.id, id), { street: "Sentetik Yarış Sk. 7" })).status).toBe(200);
        } finally {
          delegate.findFirst = read;
        }
        expect(entered).toBeGreaterThan(0);
        expect(await row(id)).toMatchObject({ street: "Sentetik Yarış Sk. 7", verified: false, verifiedAt: null });
        expect((await history(id)).find((e) => e.event === "TEXT_CHANGED")).toMatchObject({ street, verified: true });
      });
    });

    it("doğrulama kaldırılınca tarih de kalkar; kaldıran ve eski dayanak geçmişte durur (R03D-24)", async () => {
      const d = await debtor();
      const stored = { source: "CLIENT", verified: true, verifiedAt: AT, verifiedSource: "FIELD" };
      const byHand = await address(d.id, stored);
      expect((await put(`/addresses/${byHand}`, { verified: false })).body.verifiedAt).toBeUndefined();
      const byVisit = await address(d.id, stored);
      expect((await post(`/debtors/${d.id}/intelligence`, { addressId: byVisit, intelType: "ACTIVITY_CHECK", result: "VERIFIED_ABSENT" })).status).toBe(201);
      for (const id of [byHand, byVisit]) {
        expect(await row(id)).toMatchObject({ verified: false, verifiedAt: null });
        expect(await history(id)).toEqual([expect.objectContaining({ event: "VERIFICATION_REMOVED", actorUserId: w.u.link, verifiedAt: AT.toISOString(), verifiedSource: "FIELD" })]);
      }
    });

    it("elle, saha ve kurum doğrulaması tarihini ve geçmişini yazar; silinen adresin geçmişi kalır, başka büro göremez", async () => {
      const d = await debtor();
      const id = await address(d.id, { source: "CLIENT" });
      await put(`/addresses/${id}`, { verified: true });
      await post(`/debtors/${d.id}/intelligence`, { addressId: id, intelType: "ACTIVITY_CHECK", result: "VERIFIED_PRESENT" });
      const now = await row(id);
      expect([now.verifiedSource, now.verifiedAt instanceof Date]).toEqual(["FIELD", true]);
      const events = await history(id);
      expect(events.map((e) => [e.event, e.verified, e.verifiedAfter, e.verifiedSource])).toEqual([
        ["VERIFIED", true, true, "MANUAL"],
        ["VERIFIED", false, true, null],
      ]);
      expect((await get(`/addresses/${id}/changes`, w.v.nobody)).status).toBe(404);
      expect((await request(app.getHttpServer()).delete(`/debtors/${d.id}/addresses/${id}`).set("x-test-user-id", w.u.link)).status).toBe(200);
      // FINAL R04 ikinci tur: önceki iki kayıt korunur, silme olayı son hâliyle eklenir
      const kept = await db.debtorAddressHistory.findMany({ where: { addressId: id }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
      expect([kept.length, kept.at(-1)?.event]).toEqual([3, "DELETED"]);
    });

    it("dosya içinden ya da borçluyla birlikte eklenen adres de tam metinle yazılır", async () => {
      const d = await debtor();
      const added = (await post(`/debtors/${d.id}/addresses`, { addressType: "TEBLIGAT", street: "Sentetik Ek Sk. 4", district: "Mamak", city: "Ankara" })).body.id;
      expect((await row(added)).fullText).toBe("Sentetik Ek Sk. 4, Mamak, Ankara");
    });
  });

  it("R03D-08 — özeti eski düzenlemeden kalma satır başka adresi yutmaz; ülkesi yazılmış ve yazılmamış aynı adres tek satırdır", async () => {
    const d = await debtor();
    const add = async (street: string) => (await post(`/debtors/${d.id}/addresses`, { addressType: "TEBLIGAT", street, city: "Ankara" })).body.id;
    const stale = await add("Sentetik Eski Sk. 1");
    await db.debtorAddress.update({ where: { id: stale }, data: { street: "Sentetik Taşınan Sk. 8" } }); // R04 öncesi düzenleme: özet eski
    const added = await add("Sentetik Eski Sk. 1");
    expect([added === stale, (await row(added)).street, (await row(stale)).street]).toEqual([false, "Sentetik Eski Sk. 1", "Sentetik Taşınan Sk. 8"]);
    expect((await post(`/debtors/${d.id}/addresses`, { addressType: "TEBLIGAT", street: "sentetik eski sk 1", city: "ANKARA", country: "Türkiye" })).body.id).toBe(added);
  });

  describe("ADR-3 — kurum bilgisi, kendi adresi ve tebligata elverişlilik ayrıdır", () => {
    const UNDECIDED = { serviceEligibility: "UNDETERMINED", tk21_2Eligibility: "UNDETERMINED", canApply21_2: false };
    const legal = ({ ownAddress, serviceEligibility, tk21_2Eligibility, canApply21_2, tk21_2Candidate }: any) => ({ ownAddress, serviceEligibility, tk21_2Eligibility, canApply21_2, tk21_2Candidate });
    /** Borçlu kartı adresleri doğrudan, dosya borçluları iki yerde (borçlunun adresleri + seçili adres) döndürür. */
    const readers = async (d: { id: string; link: string }, id: string): Promise<Array<[string, any]>> => {
      const own = (list: any[]) => list.find((a) => a.id === id);
      const list = (await get(`/debtors?search=${encodeURIComponent((await db.debtor.findUniqueOrThrow({ where: { id: d.id } })).name)}`)).body;
      const card = (await get(`/debtors/${d.id}`)).body;
      const caseRows = ((await get(`/cases/${w.c.c4}/debtors`)).body as any[]).find((cd) => cd.id === d.link);
      return [
        ["adres listesi", own((await get(`/debtors/${d.id}/addresses`)).body)],
        ["sıralı liste", own((await get(`/debtors/${d.id}/addresses/sorted`)).body)],
        ["zincir", (await get(`/debtors/${d.id}/notification-chain`)).body.addresses.map((a: any) => a.address).find((a: any) => a.id === id)],
        ["borçlu listesi", own((list.data ?? list.debtors ?? list.items)[0].debtorAddresses)],
        ["borçlu kartı", own(card.debtorAddresses)],
        ["dosya borçlusu ayrıntısı", own((await get(`/debtors/case/${w.c.c4}/${d.link}`)).body.addresses)],
        ["dosyanın borçluları", own(caseRows.debtor.debtorAddresses)],
        ["dosyanın borçluları, seçili adres", caseRows.selectedAddress],
      ];
    };
    const decide = async (id: string, body: object) =>
      put(`/addresses/${id}/eligibility`, { expectedUpdatedAt: (await row(id)).updatedAt.toISOString(), basis: "Sentetik gerekçe", ...body });

    it("MERNİS yanıtı kendi adresini doğrular ama elverişliliği ve TK 21/2'yi belirlemez; bütün okuma yolları aynı sonucu verir", async () => {
      const d = await debtor();
      const id = await address(d.id, { type: "MERNIS", source: "MERNIS", canApply21_2: true, isPrimary: true });
      const { street } = await row(id);
      await db.caseDebtor.update({ where: { id: d.link }, data: { selectedAddressId: id } });
      expect((await answer(await uyapQuery(d.link), { status: "COMPLETED", addresses: [{ fullAddress: street, city: "Ankara" }] })).status).toBe(200);
      for (const [reader, seen] of await readers(d, id)) {
        expect([reader, legal(seen)]).toEqual([reader, { ownAddress: "CONFIRMED", ...UNDECIDED, tk21_2Candidate: true }]);
      }
      expect((await post(`/addresses/${id}/tk21-2`, { muhtarDeliveryDate: "2026-02-01", doorPostingDate: "2026-02-01", noticeDate: "2026-02-01" })).status).toBe(400);
      const suggestion = (await post(`/addresses/${id}/suggest-next`, { debtorId: d.id, returnReason: "MOVED" })).body;
      expect([suggestion.canApplyTK21_2, suggestion.suggestion]).toEqual([false, expect.stringContaining("TK 21/2 uygulanabilirliği bu adres için belirlenmedi")]);
    });

    it("karar yazılınca aynı sonuç bütün okuma yollarında görünür; karar veren, zaman ve gerekçe kayıtlıdır; TK 21/2 kaydı açılır", async () => {
      const d = await debtor();
      const id = await address(d.id, { type: "MERNIS", canApply21_2: true, isPrimary: true });
      await db.caseDebtor.update({ where: { id: d.link }, data: { selectedAddressId: id } });
      const res = await decide(id, { serviceEligibility: "ELIGIBLE", tk21_2Eligibility: "APPLICABLE" });
      expect([res.status, legal(res.body)]).toEqual([200, { ownAddress: "NOT_CONFIRMED", serviceEligibility: "ELIGIBLE", tk21_2Eligibility: "APPLICABLE", canApply21_2: true, tk21_2Candidate: true }]);
      for (const [reader, seen] of await readers(d, id)) expect([reader, legal(seen)]).toEqual([reader, legal(res.body)]);
      expect(await row(id)).toMatchObject({ eligibilityBasis: "Sentetik gerekçe", eligibilityDecidedById: w.u.link, eligibilityDecidedAt: expect.any(Date), verified: false });
      expect((await get(`/addresses/${id}/changes`)).body.map((e: any) => e.event)).toEqual(["ELIGIBILITY_DECIDED"]);
      expect((await post(`/addresses/${id}/suggest-next`, { debtorId: d.id, returnReason: "MOVED" })).body.canApplyTK21_2).toBe(true);
      expect((await post(`/addresses/${id}/tk21-2`, { muhtarDeliveryDate: "2026-02-01", doorPostingDate: "2026-02-01", noticeDate: "2026-02-01" })).status).toBe(201);
    });

    it.each([
      ["metin", { street: "Sentetik Değişen Sk. 3" }],
      ["tür", { type: "LEGAL_CENTER" }],
    ])("%s değişince karar düşer, eski karar geçmişte durur", async (_label, change) => {
      const d = await debtor();
      const id = await address(d.id, { type: "MERNIS", canApply21_2: true });
      await decide(id, { serviceEligibility: "ELIGIBLE", tk21_2Eligibility: "APPLICABLE" });
      expect(legal((await put(`/addresses/${id}`, change)).body)).toMatchObject(UNDECIDED);
      expect((await get(`/addresses/${id}/changes`)).body[0]).toMatchObject({ serviceEligibility: "ELIGIBLE", tk21_2Eligibility: "APPLICABLE", eligibilityBasis: "Sentetik gerekçe", eligibilityDecidedById: w.u.link });
    });

    it("karar reddedilir: gerekçesiz, geçersiz değer, görülen satır değişmiş, aday olmayan tür, başka büro, salt okuyan", async () => {
      const d = await debtor();
      const id = await address(d.id, { type: "MERNIS", canApply21_2: true });
      const declared = await address(d.id);
      const before = await row(id);
      expect((await decide(id, { serviceEligibility: "ELIGIBLE", basis: "  " })).status).toBe(400);
      expect((await decide(id, { serviceEligibility: "EVET" })).status).toBe(400);
      expect((await decide(id, {})).status).toBe(400);
      expect((await decide(id, { serviceEligibility: "ELIGIBLE", expectedUpdatedAt: OLD.toISOString() })).status).toBe(409);
      expect((await decide(declared, { tk21_2Eligibility: "APPLICABLE" })).status).toBe(400);
      for (const [user, status] of [[w.v.nobody, 404], [w.u.viewer, 403]] as const) {
        const res = await request(app.getHttpServer()).put(`/addresses/${id}/eligibility`).set("x-test-user-id", user)
          .send({ expectedUpdatedAt: before.updatedAt.toISOString(), basis: "Sentetik", serviceEligibility: "ELIGIBLE" });
        expect(res.status).toBe(status);
      }
      expect(await row(id)).toEqual(before);
    });

    const OTHERS: Array<[string, DebtorType, UyapQueryType]> = [["aile", "INDIVIDUAL", "AILE"], ["ortak", "COMPANY", "ORTAKLAR"], ["belirsiz", "INDIVIDUAL", "GUMRUK"], ["işveren", "INDIVIDUAL", "SGK"]];
    it.each(OTHERS)("%s adresi borçlunun doğrulanmış adresi olmaz: karar ve elle doğrulama reddedilir, varsayılan tebligat adresi seçilmez", async (_label, type, queryType) => {
      const d = await debtor(type);
      await answer(await uyapQuery(d.link, queryType), { status: "COMPLETED", addresses: [{ fullAddress: "Sentetik Yabancı Sk. 1", city: "Ankara" }] });
      const [{ id }] = await rows(d.id);
      const seen = (await get(`/debtors/${d.id}/addresses`)).body[0];
      expect(legal(seen)).toEqual({ ownAddress: "OTHER_OR_UNCLEAR", ...UNDECIDED, tk21_2Candidate: false });
      expect((await decide(id, { serviceEligibility: "ELIGIBLE" })).status).toBe(400);
      expect((await put(`/addresses/${id}`, { verified: true })).status).toBe(400);
      expect(await row(id)).toMatchObject({ verified: false, serviceEligibility: null });
      const detail = (await get(`/debtors/case/${w.c.c4}/${d.link}`)).body;
      expect([detail.address, detail.issues.map((i: any) => i.code)]).toEqual([undefined, expect.arrayContaining(["MISSING_ADDRESS"])]);
      await db.caseDebtor.delete({ where: { id: d.link } });
      expect((await post(`/cases/${w.c.c4}/debtors`, { debtorId: d.id })).body.selectedAddressId).toBeNull();
      const own = await address(d.id);
      await db.caseDebtor.deleteMany({ where: { debtorId: d.id } });
      expect((await post(`/cases/${w.c.c4}/debtors`, { debtorId: d.id })).body.selectedAddressId).toBe(own);
    });

    it.each(["adres ucu", "borçlu listesi ucu"])("yakının adresinin türü MERNİS yapılınca satır TK 21/2 adayı olmaz (%s); saha borçluya ait olduğunu doğrulayınca olur", async (path) => {
      const d = await debtor();
      await answer(await uyapQuery(d.link, "AILE"), { status: "COMPLETED", addresses: [{ fullAddress: "Sentetik Tür Sk. 1", city: "Ankara" }] });
      const [{ id }] = await rows(d.id);
      const [url, body] = path === "adres ucu" ? [`/addresses/${id}`, { type: "MERNIS" }] : [`/debtors/${d.id}/addresses/${id}`, { addressType: "MERNIS", isMernis: true }];
      expect((await put(url, body)).status).toBe(200);
      expect(await row(id)).toMatchObject({ type: "MERNIS", canApply21_2: false, verified: false });
      expect((await post(`/addresses/${id}/tk21-2`, { muhtarDeliveryDate: "2026-12-01", doorPostingDate: "2026-12-01", noticeDate: "2026-12-01" })).status).toBe(400);
      expect((await post(`/debtors/${d.id}/intelligence`, { addressId: id, caseId: w.c.c4, intelType: "LOCATION_VERIFICATION", result: "VERIFIED_PRESENT" })).status).toBe(201);
      expect(await row(id)).toMatchObject({ canApply21_2: true, verified: true, tk21_2Eligibility: null });
    });

    it("yetkili yazısı (ticaret sicili) da aynı kuraldadır", async () => {
      const d = await debtor("COMPANY");
      await respondLetter(await letter(d.link, "TICARET_SICILI", "YETKILI_SORGU"), { addresses: [{ fullAddress: "Sentetik Yetkili Sk. 1", city: "Ankara" }] });
      expect(legal((await get(`/debtors/${d.id}/addresses`)).body[0])).toMatchObject({ ownAddress: "OTHER_OR_UNCLEAR", ...UNDECIDED });
    });

    it("elverişsiz kararlaştırılmış adres ne önerilir ne varsayılan seçilir", async () => {
      const d = await debtor();
      const [current, refused, other] = [await address(d.id, { type: "BUSINESS_HQ" }), await address(d.id, { type: "MERNIS" }), await address(d.id, { type: "BUSINESS_BRANCH" })];
      expect((await decide(refused, { serviceEligibility: "NOT_ELIGIBLE" })).status).toBe(200);
      expect((await post(`/addresses/${current}/suggest-next`, { debtorId: d.id, returnReason: "MOVED" })).body.nextAddress.id).toBe(other);
    });

    it("eski satır: yeni alanlar boşken eski canApply21_2=true uygulanabilirlik sayılmaz, satır toplu değiştirilmez", async () => {
      const d = await debtor();
      const id = await address(d.id, { type: "LEGAL_CENTER", canApply21_2: true, verified: true, verifiedAt: OLD, verifiedSource: null });
      const before = await row(id);
      expect(legal((await get(`/debtors/${d.id}/addresses`)).body[0])).toEqual({ ownAddress: "NOT_CONFIRMED", ...UNDECIDED, tk21_2Candidate: false }); // merkez aday değildir (soru 25/B)
      expect(await row(id)).toEqual(before);
    });
  });

  describe("ADR-3 — belge, UYAP çıktısı ve haciz öncesi uyarı varsayılan adresi aynı kuraldan alır", () => {
    /** Yalnız veritabanını okuyan özel yöntemler çağrılır; belge dosyası üretilmez, UYAP çağrısı yoktur. */
    const service = (type: { prototype: object }): any => Object.assign(Object.create(type.prototype), { prisma: db, logger: { warn: () => undefined, log: () => undefined, error: () => undefined } });
    const outputs = async (d: { id: string; link: string }) => {
      const name = (await db.debtor.findUniqueOrThrow({ where: { id: d.id } })).name;
      const document = (await service(TemplateEngineService).getCaseData(w.c.c4, w.tA)).debtors.find((x: any) => x.name === name);
      const party = await db.caseDebtor.findUniqueOrThrow({ where: { id: d.link }, include: { debtor: { include: { debtorAddresses: true } }, selectedAddress: true } });
      const uyap = service(UyapXmlService).debtorToTaraf(party.debtor, party, "1");
      const warned = (await service(ValidationGateService).checkPreHacizIntelligence(w.tA, w.c.c4)).warnings.some((x: any) => x.id === "INTEL_NO_ADDRESS" && x.path === `debtor.${d.id}`);
      return [document.address, uyap.adres?.tamAdres, warned];
    };
    const foreign = { verifiedSource: "Borçluya ait sayılmayan yanıt: aile üyelerinin adresi (UYAP 13 - sentetik)" };

    it("borçlunun adresi varken yakının birincil adresi, elverişsiz adres geçmez; yalnız onlar varsa adres boş kalır ve uyarılır", async () => {
      const d = await debtor();
      await address(d.id, { street: "Sentetik Yakın Sk. 1", isPrimary: true, ...foreign });
      await address(d.id, { street: "Sentetik Elverişsiz Sk. 1", serviceEligibility: "NOT_ELIGIBLE" });
      expect(await outputs(d)).toEqual(["", undefined, true]);
      await address(d.id, { street: "Sentetik Kendi Sk. 1" });
      expect(await outputs(d)).toEqual(["Sentetik Kendi Sk. 1", "Sentetik Kendi Sk. 1", false]);
    });

    it("kullanıcının açıkça seçtiği adres değiştirilmez", async () => {
      const d = await debtor();
      const chosen = await address(d.id, { street: "Sentetik Seçilen Sk. 1", ...foreign });
      await address(d.id, { street: "Sentetik Öteki Sk. 1", isPrimary: true });
      await db.caseDebtor.update({ where: { id: d.link }, data: { selectedAddressId: chosen } });
      expect(await outputs(d)).toEqual(["Sentetik Seçilen Sk. 1", "Sentetik Seçilen Sk. 1", false]);
    });
  });

  describe("ADR-2 — tamamlanmış sorgu bilinçli yenilenir", () => {
    const create = (caseDebtorId: string, extra: object = {}) => post("/address-discovery/uyap-query", { caseDebtorId, queryType: "NUFUS_ADRES", ...extra });
    const queries = (caseDebtorId: string) => db.uyapQuery.findMany({ where: { caseDebtorId }, orderBy: { requestedAt: "asc" } });

    it("yalnız açık istekle: yeni kayıt açılır, eskisine bağlanır, eski kayıt değişmez", async () => {
      const d = await debtor();
      const first = await uyapQuery(d.link);
      await answer(first, { status: "COMPLETED", addresses: [{ fullAddress: "Sentetik Yenileme Sk. 1", city: "Ankara" }] });
      const [old] = await queries(d.link);
      const blind = await create(d.link);
      expect([blind.status, blind.body.message]).toEqual([400, expect.stringContaining("yenile")]);
      const renewed = await create(d.link, { renewsQueryId: first });
      expect([renewed.status, renewed.body.status, renewed.body.renewsQueryId]).toEqual([201, "PENDING", first]);
      expect((await queries(d.link))[0]).toEqual(old);
      expect(await rows(d.id)).toHaveLength(1);
    });

    it("eşzamanlı on istek tek kayıt açar: ilk sorguda ve yenilemede", async () => {
      const d = await debtor();
      const race = async (extra: object = {}) => (await Promise.all(Array.from({ length: 10 }, () => create(d.link, extra)))).map((r) => r.status).filter((s) => s === 201).length;
      expect([await race(), (await queries(d.link)).length]).toEqual([1, 1]);
      const [{ id }] = await queries(d.link);
      await answer(id, { status: "COMPLETED" });
      expect([await race({ renewsQueryId: id }), (await queries(d.link)).length]).toEqual([1, 2]);
    });

    it("sonucu gelmemiş sorgu varken yenilenmez; başarısız yenileme zinciri koparmaz, kendiliğinden yeni sorgu açılmaz", async () => {
      const d = await debtor();
      const first = await uyapQuery(d.link);
      await answer(first, { status: "COMPLETED" });
      const second = (await create(d.link, { renewsQueryId: first })).body.id;
      expect((await create(d.link, { renewsQueryId: first })).status).toBe(400);
      await answer(second, { status: "FAILED", errorMessage: "Sentetik" });
      expect((await queries(d.link)).length).toBe(2);
      expect((await create(d.link, { renewsQueryId: first })).status).toBe(409);
      expect((await create(d.link)).status).toBe(400);
      const third = await create(d.link, { renewsQueryId: second });
      expect([third.status, third.body.renewsQueryId]).toEqual([201, second]);
    });

    it("başka borçlunun, başka türün, başka büronun ya da olmayan sorgu yenileme dayanağı olamaz", async () => {
      const [d, other] = [await debtor(), await debtor()];
      await uyapQuery(d.link, "NUFUS_ADRES", "COMPLETED");
      const foreign = await uyapQuery(d.link, "NUFUS_ADRES", "COMPLETED");
      await db.uyapQuery.update({ where: { id: foreign }, data: { tenantId: w.tB } });
      for (const renewsQueryId of [await uyapQuery(other.link, "NUFUS_ADRES", "COMPLETED"), await uyapQuery(d.link, "GSM", "COMPLETED"), foreign, "yok"]) {
        expect((await create(d.link, { renewsQueryId })).status).toBe(409);
      }
      expect(await db.uyapQuery.count({ where: { caseDebtorId: d.link, status: "PENDING" } })).toBe(0);
    });

    it("liste hangi sorgunun yenilenebileceğini söyler", async () => {
      const d = await debtor();
      const first = await uyapQuery(d.link);
      const renewable = async () => (await get(`/address-discovery/uyap-query/debtor/${d.link}`)).body.map((q: any) => [q.id, q.canRenew]);
      expect(await renewable()).toEqual([[first, false]]);
      await answer(first, { status: "COMPLETED" });
      expect(await renewable()).toEqual([[first, true]]);
      const second = (await create(d.link, { renewsQueryId: first })).body.id;
      expect(await renewable()).toEqual([[second, false], [first, false]]);
      await answer(second, { status: "NO_RESULT" });
      expect(await renewable()).toEqual([[second, true], [first, false]]);
    });
  });

  describe("R03D-09 / R03D-10 — yanıt ve adresleri tek işlemdir", () => {
    const COMPLETED = { status: "COMPLETED", addresses: [{ fullAddress: "Sentetik Yanıt Sk. 1", city: "Ankara" }, { fullAddress: "Sentetik Yanıt Sk. 2", city: "Ankara" }] };
    const LETTER = { addresses: COMPLETED.addresses };
    /** İkinci adresin yazımı veritabanında reddedilir. */
    const refused = async (debtorId: string, run: () => Promise<void>) => {
      const name = `r04_adres_${debtorId.replace(/\W/g, "")}`;
      await db.$executeRawUnsafe(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."debtorId" = '${debtorId}' AND NEW."street" LIKE '%Yanıt Sk. 2' THEN RAISE EXCEPTION 'sentetik ret'; END IF; RETURN NEW; END $$`);
      await db.$executeRawUnsafe(`CREATE TRIGGER ${name} BEFORE INSERT ON "DebtorAddress" FOR EACH ROW EXECUTE FUNCTION ${name}()`);
      try { await run(); } finally {
        await db.$executeRawUnsafe(`DROP TRIGGER ${name} ON "DebtorAddress"`);
        await db.$executeRawUnsafe(`DROP FUNCTION ${name}()`);
      }
    };

    it("adres sayısı yanıttaki adres sayısıdır; aynı adresler yeniden işlenince 0'a düşmez, satır çoğalmaz", async () => {
      const d = await debtor();
      const id = await uyapQuery(d.link);
      expect((await answer(id, COMPLETED)).body.addressesFound).toBe(2);
      expect((await post(`/address-discovery/uyap-query/${id}/process-addresses`, { addresses: COMPLETED.addresses })).status).toBe(201);
      expect([(await db.uyapQuery.findUniqueOrThrow({ where: { id } })).addressesFound, (await rows(d.id)).length]).toEqual([2, 2]);
    });

    it.each(["UYAP", "kurum yazısı"])("%s: adres yazılamazsa ne durum ne öteki adres kalır; sonra yeniden kaydedilebilir", async (kind) => {
      const d = await debtor();
      const id = kind === "UYAP" ? await uyapQuery(d.link) : await letter(d.link, "NUFUS", "ADRES_SORGU");
      const send = () => (kind === "UYAP" ? answer(id, COMPLETED) : respondLetter(id, LETTER));
      const state = async () => (kind === "UYAP" ? db.uyapQuery.findUniqueOrThrow({ where: { id } }) : db.institutionLetter.findUniqueOrThrow({ where: { id } }));
      const before = await state();
      await refused(d.id, async () => { expect((await send()).status).toBe(500); });
      expect([await state(), await rows(d.id)]).toEqual([before, []]);
      expect([(await send()).status, (await rows(d.id)).length, (await state()).addressesFound]).toEqual([200, 2, 2]);
    });

    it.each(["UYAP", "kurum yazısı"])("%s: eşzamanlı iki yanıttan biri kaydedilir", async (kind) => {
      const d = await debtor();
      const id = kind === "UYAP" ? await uyapQuery(d.link) : await letter(d.link, "NUFUS", "ADRES_SORGU");
      const send = (no: number) => {
        const addresses = [{ fullAddress: `Sentetik Yarış Sk. ${no}`, city: "Ankara" }];
        return kind === "UYAP" ? answer(id, { status: "COMPLETED", addresses }) : respondLetter(id, { addresses });
      };
      const statuses = (await Promise.all([1, 2, 3, 4].map(send))).map((r) => r.status).sort();
      expect([statuses, (await rows(d.id)).length]).toEqual([[200, 400, 400, 400], 1]);
    });

    it("aynı borçluya aynı adresi bildiren eşzamanlı sorgu, yazı ve elle ekleme tek satırda birleşir", async () => {
      const d = await debtor();
      const addresses = [{ fullAddress: "Sentetik Ortak Sk. 1", city: "Ankara" }];
      const [q, l] = [await uyapQuery(d.link), await letter(d.link, "NUFUS", "ADRES_SORGU")];
      const results = await Promise.all([
        answer(q, { status: "COMPLETED", addresses }), respondLetter(l, { addresses }),
        ...Array.from({ length: 4 }, () => post(`/debtors/${d.id}/addresses`, { addressType: "TEBLIGAT", street: "Sentetik Ortak Sk. 1", city: "Ankara" })),
      ]);
      expect([results.map((r) => r.status), (await rows(d.id)).length]).toEqual([[200, 200, 201, 201, 201, 201], 1]);
    });
  });
});
