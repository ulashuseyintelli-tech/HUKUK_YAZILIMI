// CaseLifecycleModule zincirinin çektiği pdf-poppler Linux'ta import anında çıkar; bu test PDF dönüştürmez.
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { AddressSource, DebtorType, InstitutionType, PrismaClient, UyapQueryType } from "@prisma/client";
import * as request from "supertest";
import { buildScopeApp, createScopeWorld, scopeFlag, scopeHttp, ScopeWorld } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { PrismaService } from "../../../prisma/prisma.service";
import { AddressDiscoveryModule } from "../../address-discovery/address-discovery.module";
import { INSTITUTION_LETTER_TEMPLATES } from "../../address-discovery/dto/institution-letter.dto";
import { UYAP_QUERY_CODES } from "../../address-discovery/dto/uyap-query.dto";
import { AuditModule } from "../../audit/audit.module";
import { ValidationGateService } from "../../validation-gate/validation-gate.service";
import { AddressService } from "../address.service";
import { DebtorModule } from "../debtor.module";
import { DebtorService } from "../debtor.service";

/**
 * FINAL R03 düzeltmesi 2-C (Y-30), ikinci tur: kullanıcının yazdığı kaynak etiketi (MERNIS, MERSIS, UYAP) kurum yanıtı değildir.
 * Ekleme, toplu ekleme ve düzenleme bu etiketten verified / verifiedAt türetmez; düzenleme doğrulama durumunu değiştirmez.
 * Açık `verified: true`, saha istihbaratı, kurum yazısı ve UYAP sorgu yanıtı ayrı yollardır ve sürer. Üçüncü tur: UYAP adresi yalnız
 * COMPLETED yanıtlı sorgudan yazılır; elle doğrulama dayanağını (MANUAL) taşır ve kurum etiketiyle birleşmez. Dördüncü tur: doğrulanmış
 * satır başka bir kurum etiketine çevrilemez, kurum dayanaklı satırın adresi değişince doğrulama düşer, yanıtlar dayanağı taşır. Beşinci
 * tur: kural bütün kurum etiketlerini kapsar (kaynak × dayanak × verified tablosu) ve yeni kurum yanıtı, metni aynı olan doğrulanmamış
 * satırı doğrular. Altıncı tur: yanıt yalnız borçlunun kendi adresini bildiriyorsa doğrular (bütün sorgu ve yazı türleri tabloda);
 * doğrulama yazılmazsa nedeni yanıt gövdesindedir; ülke değişikliği de kurum doğrulamasını düşürür. Gerçek HTTP + tek kullanımlık PostgreSQL.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Address source verification requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

const REGISTRY: AddressSource[] = ["MERNIS", "MERSIS", "UYAP"];
// Beklenen kümeler burada ayrıca yazılıdır: ürün kodundaki sınıflama değişirse tablo kırılır.
const NON_INSTITUTION: AddressSource[] = ["CONTRACT", "USER_INPUT", "CLIENT", "CROSS_FILE"];
const NO_MANUAL: AddressSource[] = ["MERNIS", "MERSIS", "UYAP", "UYAP_AA", "UYAP_AB", "UYAP_AF", "UYAP_AJ", "UYAP_AR"];
const LETTERS: AddressSource[] = ["SGK_LETTER", "VERGI_LETTER", "TICARET_SICILI_LETTER", "BELEDIYE_LETTER"];
const INSTITUTION: AddressSource[] = [...NO_MANUAL, "TICARET_SICILI", ...LETTERS];
const ALL_SOURCES = [...INSTITUTION, ...NON_INSTITUTION];
const OLD = new Date("2026-01-01T00:00:00.000Z");

describeDb("2-C — kaynak etiketinden doğrulama türetilmez (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(180_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  const http = scopeHttp(() => app);

  let sequence = 0;
  const debtor = async (type: DebtorType = "INDIVIDUAL") => {
    const id = (await db.debtor.create({ data: { tenantId: w.tA, type, name: `Sentetik ${++sequence}-${w.suffix}` } as never })).id;
    const link = (await db.caseDebtor.create({ data: { caseId: w.c.c4, debtorId: id } as never })).id;
    return { id, link };
  };
  const address = async (debtorId: string, extra: object) =>
    (await db.debtorAddress.create({ data: { debtorId, street: `Sentetik Sk. ${++sequence}`, city: "Ankara", type: "MERNIS", source: "USER_INPUT", ...extra } as never })).id;
  const row = (id: string) => db.debtorAddress.findUniqueOrThrow({ where: { id } });
  const state = async (id: string) => {
    const { type, source, verified, verifiedAt, verifiedSource, confidenceScore } = await row(id);
    return { type, source, verified, verifiedAt, verifiedSource, confidenceScore };
  };
  const uyapQuery = async (caseDebtorId: string, status: "PENDING" | "COMPLETED" | "FAILED" | "NO_RESULT" = "PENDING", queryType: UyapQueryType = "NUFUS_ADRES") =>
    (await db.uyapQuery.create({ data: { tenantId: w.tA, caseDebtorId, queryType, queryCode: UYAP_QUERY_CODES[queryType], requestedBy: w.u.link, status } })).id;
  const answer = (queryId: string, body: object) => put(`/address-discovery/uyap-query/${queryId}/response`, body);
  const processAddresses = (queryId: string, addresses: object[]) => http.post(w.u.link, `/address-discovery/uyap-query/${queryId}/process-addresses`, { addresses });
  const put = (path: string, body: object) => request(app.getHttpServer()).put(path).set("x-test-user-id", w.u.link).send(body);

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AuditModule, DebtorModule, AddressDiscoveryModule]);
    w = await createScopeWorld(db, "kaynaketiket");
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

  it.each(REGISTRY)("ekleme (adres servisi): kaynak %s seçilse de adres doğrulanmamış yazılır; etiket korunur", async (source) => {
    const d = await debtor();
    const created = await app.get(AddressService, { strict: false }).create(w.tA, d.id, { type: "MERNIS", source, street: "Sentetik Sk. 9", city: "Ankara" });
    expect({ dto: [created.verified, created.verificationStatus], row: await state(created.id) }).toMatchObject({
      dto: [false, "NOT_VERIFIED"],
      row: { source, verified: false, verifiedAt: null },
    });
  });

  it("borçlu yolundan ekleme ve borçlu oluşturmada toplu ekleme: MERNİS işaretli adres doğrulanmamış yazılır", async () => {
    const d = await debtor();
    const added = await http.post(w.u.link, `/debtors/${d.id}/addresses`, { addressType: "MERNIS", isMernis: true, street: "Sentetik Sk. 1", city: "Ankara" });
    expect(added.status).toBe(201);
    const bulk = await http.post(w.u.link, "/debtors", {
      type: "INDIVIDUAL", firstName: "Sentetik", lastName: `Toplu ${w.suffix}`,
      addresses: [
        { addressType: "MERNIS", isMernis: true, street: "Sentetik Sk. 2", city: "Ankara" },
        { addressType: "EV", isMernis: true, street: "Sentetik Sk. 3", city: "Ankara" },
        { addressType: "IS", street: "Sentetik Sk. 4", city: "Ankara" },
      ],
    });
    expect(bulk.status).toBe(201);
    const rows = await db.debtorAddress.findMany({ where: { debtorId: { in: [d.id, bulk.body.id] } }, orderBy: { street: "asc" } });
    expect(rows.map((r) => [r.source, r.verified, r.verifiedAt])).toEqual([
      ["MERNIS", false, null],
      ["MERNIS", false, null],
      ["MERNIS", false, null],
      ["USER_INPUT", false, null],
    ]);
  });

  it("adres formunun ekleme gövdesi, yanıt ne olursa olsun doğrulanmış satır bırakmaz", async () => {
    const d = await debtor();
    for (const source of REGISTRY) await http.post(w.u.link, `/debtors/${d.id}/addresses`, { type: "MERNIS", source, street: `Sentetik Sk. ${source}`, city: "Ankara" });
    expect(await db.debtorAddress.count({ where: { debtorId: d.id, OR: [{ verified: true }, { verifiedAt: { not: null } }] } })).toBe(0);
  });

  it.each(REGISTRY)("düzenleme: kaynağı %s yapmak doğrulanmamış adresi doğrulamaz", async (source) => {
    const id = await address((await debtor()).id, {});
    const res = await put(`/addresses/${id}`, { source });
    expect([res.status, res.body.source, res.body.verified]).toEqual([200, source, false]);
    expect(await state(id)).toMatchObject({ source, verified: false, verifiedAt: null });
  });

  it("saha teyidiyle doğrulaması düşmüş MERNİS kaynaklı adresin posta kodu düzeltilince durum, tarih ve güven puanı aynı kalır", async () => {
    const d = await debtor();
    const id = await address(d.id, { source: "MERNIS", verified: true, verifiedAt: OLD, confidenceScore: 100 });
    expect((await http.post(w.u.link, `/debtors/${d.id}/intelligence`, { addressId: id, intelType: "ACTIVITY_CHECK", result: "VERIFIED_ABSENT" })).status).toBe(201);
    const before = await state(id);
    expect(before).toMatchObject({ verified: false, confidenceScore: 20 });
    const { street, city } = await row(id);
    // Eski istemcinin gönderdiği gövde: değişmeyen kaynak da içinde.
    const res = await put(`/addresses/${id}`, { type: "MERNIS", source: "MERNIS", street, city, postalCode: "06100" });
    expect([res.status, res.body.verified]).toEqual([200, false]);
    expect(await state(id)).toEqual(before);
    expect((await row(id)).postalCode).toBe("06100");
  });

  it("düzenleme doğrulanmış adresin doğrulamasını da kendiliğinden kaldırmaz", async () => {
    const id = await address((await debtor()).id, { source: "USER_INPUT", verified: true, verifiedAt: OLD, verifiedSource: "FIELD" });
    expect((await put(`/addresses/${id}`, { source: "CONTRACT" })).status).toBe(200);
    expect(await state(id)).toMatchObject({ source: "CONTRACT", verified: true, verifiedAt: OLD, verifiedSource: "FIELD" });
  });

  // Beklenti DEĞİŞTİ (FINAL R04 ADR-1, owner kararı): metin değişince kurum dışı kaynaktaki dayanaksız doğrulama da düşer.
  // Beklenti DEĞİŞTİ (dördüncü tur): UYAP satırı da sokak değişince doğrulanmış kalıyordu; kurumun bildirmediği adres onun
  // yanıtıyla doğrulanmış görünürdü. Kaynağın yeniden yazılmaması beklentisi üç satırda da aynıdır.
  it.each([
    ["MERNİS türü, kaynağı müvekkil beyanı", { type: "MERNIS", source: "CLIENT" }, { addressType: "MERNIS", isMernis: true }, { verified: false, verifiedAt: null, confidenceScore: 45 }],
    ["şube, kaynağı sözleşme", { type: "BUSINESS_BRANCH", source: "CONTRACT" }, { addressType: "IS", isMernis: false }, { verified: false, verifiedAt: null, confidenceScore: 53 }],
    ["bildirilen adres, kaynağı UYAP", { type: "DECLARED", source: "UYAP_AA" }, { addressType: "TEBLIGAT", isMernis: false }, { verified: false, verifiedAt: null, confidenceScore: 63 }],
  ])("borçlu listesi düzenlemesi, sınıf değişmiyorsa kaynağı yeniden yazmaz: %s", async (_label, stored, form, changed) => {
    const d = await debtor();
    const id = await address(d.id, { ...stored, verified: true, verifiedAt: OLD });
    const before = await state(id);
    const res = await put(`/debtors/${d.id}/addresses/${id}`, { ...form, street: "Sentetik Sk. düzeltme", city: "Ankara", isPrimary: false });
    expect(res.status).toBe(200);
    expect(await state(id)).toEqual({ ...before, ...changed });
    expect((await row(id)).street).toBe("Sentetik Sk. düzeltme");
  });

  it("borçlu listesinde sınıf gerçekten değişirse tür ve kaynak yine güncellenir; doğrulama yazılmaz", async () => {
    const d = await debtor();
    const id = await address(d.id, { type: "DECLARED", source: "CLIENT" });
    expect((await put(`/debtors/${d.id}/addresses/${id}`, { addressType: "MERNIS", isMernis: true })).status).toBe(200);
    expect(await state(id)).toMatchObject({ type: "MERNIS", source: "MERNIS", verified: false, verifiedAt: null });
  });

  it("meşru yollar sürer: açık verified=true, UYAP sorgu yanıtı ve kurum yazısı yanıtı adresi doğrular", async () => {
    const d = await debtor();
    const manual = await address(d.id, {});
    const res = await put(`/addresses/${manual}`, { verified: true, source: "CONTRACT" });
    expect([res.status, res.body.verified, res.body.verificationStatus]).toEqual([200, true, "VERIFIED"]);

    const queryId = await uyapQuery(d.link);
    expect((await answer(queryId, { status: "COMPLETED" })).status).toBe(200);
    expect((await processAddresses(queryId, [{ fullAddress: "Sentetik Sorgu Sk. 1 Ankara", city: "Ankara" }])).status).toBe(201);

    const letter = await db.institutionLetter.create({ data: { tenantId: w.tA, caseDebtorId: d.link, institution: "SGK", letterType: "ADRES_SORGU", subject: "Sentetik", body: "Sentetik", status: "SENT" } as never });
    const answered = await put(`/address-discovery/institution-letter/${letter.id}/responded`, { responseNotes: "Sentetik", addresses: [{ fullAddress: "Sentetik Yazı Sk. 1 Ankara", city: "Ankara" }] });
    expect(answered.status).toBe(200);

    const rows = await db.debtorAddress.findMany({ where: { debtorId: d.id, id: { not: manual } }, orderBy: { street: "asc" } });
    expect(rows.map((r) => [r.verified, r.verifiedAt instanceof Date, r.verifiedSource?.split(" ")[0]])).toEqual([[true, true, "UYAP"], [true, true, "Kurum"]]);
  });

  // Beklenti DEĞİŞTİ (beşinci tur): yanıt aynı metinle ikinci bir satır açıyordu. Artık metni aynı olan doğrulanmamış satırı doğrular; elle
  // yazılmış kurum etiketi yanıt veren kurumunkiyle değişir, mükerrer satır oluşmaz.
  it("elle MERNİS etiketiyle girilmiş adres sonradan gelen UYAP sorgu yanıtını engellemez: aynı satır yanıtla doğrulanır, etiketi yanıt veren kurum olur", async () => {
    const d = await debtor();
    await app.get(AddressService, { strict: false }).create(w.tA, d.id, { type: "MERNIS", source: "MERNIS", street: "Sentetik Aynı Sk. 1", city: "Ankara" });
    const queryId = await uyapQuery(d.link);
    expect((await answer(queryId, { status: "COMPLETED" })).status).toBe(200);
    const res = await processAddresses(queryId, [{ fullAddress: "Sentetik Aynı Sk. 1 Ankara", street: "Sentetik Aynı Sk. 1", city: "Ankara" }]);
    const rows = await db.debtorAddress.findMany({ where: { debtorId: d.id } });
    expect([res.status, rows.map((r) => [r.source, r.verified]).sort()]).toEqual([201, [["UYAP_AA", true]]]);
  });

  it("tüketici etkisi: haciz öncesi uyarı aynı kalır, doğrulanmamış MERNİS adresi tebligat adresi seçilebilir", async () => {
    const gate = new ValidationGateService(db as never);
    const ids = async () => (await gate.checkPreHacizIntelligence(w.tA, caseId)).warnings.map((x: { id: string }) => x.id).sort();
    const caseId = (await db.case.create({ data: { tenantId: w.tA, fileNumber: `ETKI-${w.suffix}`, type: "GENERAL_EXECUTION" } as never })).id;
    await db.caseLawyer.create({ data: { caseId, lawyerId: w.lawyer.link } });
    const d = await debtor();
    const link = (await db.caseDebtor.create({ data: { caseId, debtorId: d.id } as never })).id;
    // Düzeltme öncesi satırın hâli: kaynak etiketinden türetilmiş doğrulama, saha teyidi yok.
    const id = await address(d.id, { source: "MERNIS", canApply21_2: true, legalPriority: "HIGH", verified: true, verifiedAt: new Date() });
    expect((await http.post(w.u.link, `/case-debtors/${link}/active-address`, { addressId: id })).status).toBe(201);
    const derived = await ids();
    await db.caseDebtor.update({ where: { id: link }, data: { selectedAddressId: null } });
    await db.debtorAddress.update({ where: { id }, data: { verified: false, verifiedAt: null } });
    expect((await http.post(w.u.link, `/case-debtors/${link}/active-address`, { addressId: id })).status).toBe(201);
    expect({ warnings: await ids(), tk21: (await row(id)).canApply21_2 }).toEqual({ warnings: derived, tk21: true });
    expect(derived).toContain("INTEL_ADDRESS_UNVERIFIED");
  });

  describe("UYAP sorgu adresleri yalnız COMPLETED yanıttan yazılır", () => {
    const FOUND = [{ fullAddress: "Sentetik Uydurma Sk. 1 Ankara", city: "Ankara" }];
    const snapshot = async (debtorId: string, queryId: string) => ({
      query: await db.uyapQuery.findUniqueOrThrow({ where: { id: queryId } }),
      addresses: await db.debtorAddress.findMany({ where: { debtorId } }),
    });

    it.each(["PENDING", "FAILED", "NO_RESULT"] as const)("process-addresses: %s sorguda 400; sorgu ve adres satırı değişmez", async (status) => {
      const d = await debtor();
      const queryId = await uyapQuery(d.link, status);
      const before = await snapshot(d.id, queryId);
      const res = await processAddresses(queryId, FOUND);
      expect({ status: res.status, after: await snapshot(d.id, queryId) }).toEqual({ status: 400, after: before });
      expect(before.addresses).toEqual([]);
    });

    it.each(["FAILED", "NO_RESULT"] as const)("yanıt kaydı: %s ile adres gelirse 400 ve sorgu PENDING kalır; adressiz aynı yanıt kaydedilir", async (status) => {
      const d = await debtor();
      const queryId = await uyapQuery(d.link);
      const before = await snapshot(d.id, queryId);
      const res = await answer(queryId, { status, addresses: FOUND });
      expect({ status: res.status, after: await snapshot(d.id, queryId) }).toEqual({ status: 400, after: before });
      expect([before.query.status, before.query.respondedAt]).toEqual(["PENDING", null]);
      // Ekranın bu durumlarda gönderdiği gövde: adres alanı yok.
      expect((await answer(queryId, { status, errorMessage: "Sentetik" })).status).toBe(200);
      expect(await snapshot(d.id, queryId)).toMatchObject({ query: { status }, addresses: [] });
    });

    it("ekran akışı: COMPLETED yanıt adresle kaydedilir, ardından aynı adresler işlenir; tek doğrulanmış satır kalır", async () => {
      const d = await debtor();
      const queryId = await uyapQuery(d.link);
      expect((await answer(queryId, { status: "COMPLETED", addresses: FOUND })).status).toBe(200);
      expect((await processAddresses(queryId, FOUND)).status).toBe(201);
      const { query, addresses } = await snapshot(d.id, queryId);
      expect(query.status).toBe("COMPLETED");
      expect(addresses.map((r) => [r.source, r.verified, r.verifiedSource])).toEqual([["UYAP_AA", true, `UYAP AA - ${queryId}`]]);
    });

    it.each(["DRAFT", "NO_RESPONSE", "RESPONDED"] as const)("kurum yazısı: %s yazıya adresli yanıt 400; yazı ve adres satırı değişmez", async (status) => {
      const d = await debtor();
      const { id } = await db.institutionLetter.create({ data: { tenantId: w.tA, caseDebtorId: d.link, institution: "NUFUS", letterType: "ADRES_SORGU", subject: "Sentetik", body: "Sentetik", status } });
      const before = await db.institutionLetter.findUniqueOrThrow({ where: { id } });
      expect((await put(`/address-discovery/institution-letter/${id}/responded`, { addresses: FOUND })).status).toBe(400);
      expect(await db.institutionLetter.findUniqueOrThrow({ where: { id } })).toEqual(before);
      expect(await db.debtorAddress.count({ where: { debtorId: d.id } })).toBe(0);
    });
  });

  describe("elle doğrulama kurum doğrulamasından ayrıdır", () => {
    const LABELS: AddressSource[] = [...REGISTRY, "UYAP_AA", "UYAP_AR"];

    it.each(LABELS)("verified=true, sonuç kaynağı %s ise 400: kaynak aynı istekte gelse de satırda dursa da yazım 0", async (source) => {
      const d = await debtor();
      const cases: Array<[string, object]> = [
        [await address(d.id, {}), { verified: true, source }],
        [await address(d.id, { source }), { verified: true }],
        [await address(d.id, { verified: true, verifiedAt: OLD, verifiedSource: "FIELD" }), { verified: true, source }],
      ];
      for (const [id, body] of cases) {
        const before = await row(id);
        expect([(await put(`/addresses/${id}`, body)).status, await row(id)]).toEqual([400, before]);
      }
    });

    it("kurum dışı kaynakta elle doğrulama MANUAL dayanağı yazar; eski dayanağı (saha) devralmaz ve haciz öncesi uyarıyı susturmaz", async () => {
      const d = await debtor();
      const id = await address(d.id, { source: "CLIENT", isPrimary: true, verified: false, verifiedSource: "FIELD" });
      const res = await put(`/addresses/${id}`, { verified: true, source: "CONTRACT" });
      expect([res.status, res.body.verified]).toEqual([200, true]);
      expect(await state(id)).toMatchObject({ source: "CONTRACT", verified: true, verifiedAt: expect.any(Date), verifiedSource: "MANUAL" });
      const { warnings } = await new ValidationGateService(db as never).checkPreHacizIntelligence(w.tA, w.c.c4);
      const name = (await db.debtor.findUniqueOrThrow({ where: { id: d.id } })).name;
      expect(warnings.filter((x) => x.message.startsWith(`${name}:`)).map((x) => x.id)).toContain("INTEL_ADDRESS_UNVERIFIED");
    });

    it("saha sonucu 'adreste bulunamadı' elle doğrulamayı düşürür", async () => {
      const d = await debtor();
      const id = await address(d.id, {});
      expect((await put(`/addresses/${id}`, { verified: true })).status).toBe(200);
      expect((await http.post(w.u.link, `/debtors/${d.id}/intelligence`, { addressId: id, intelType: "ACTIVITY_CHECK", result: "VERIFIED_ABSENT" })).status).toBe(201);
      expect(await state(id)).toMatchObject({ verified: false, confidenceScore: 20 });
    });

    it("elle doğrulanmış adres ikinci istekle de kurum etiketine çevrilemez; doğrulama kaldırılırsa çevrilir", async () => {
      const id = await address((await debtor()).id, {});
      expect((await put(`/addresses/${id}`, { verified: true })).status).toBe(200);
      const before = await row(id);
      expect([(await put(`/addresses/${id}`, { source: "MERNIS" })).status, await row(id)]).toEqual([400, before]);
      expect((await put(`/addresses/${id}`, { source: "MERNIS", verified: false })).status).toBe(200);
      expect(await state(id)).toMatchObject({ source: "MERNIS", verified: false });
    });

    it("zaten doğrulanmış satıra değişmeyen verified=true ve kaynak gönderilirse kayıt durumu aynı kalır", async () => {
      const id = await address((await debtor()).id, { source: "UYAP_AA", verified: true, verifiedAt: OLD, verifiedSource: "UYAP AA - sentetik", confidenceScore: 98 });
      const before = await state(id);
      expect((await put(`/addresses/${id}`, { verified: true, source: "UYAP_AA", postalCode: "06100" })).status).toBe(200);
      expect(await state(id)).toEqual(before);
    });
  });

  describe("kaynak kurum etiketinden kurum dışına çevrilince dayanaksız doğrulama düşer", () => {
    it.each(REGISTRY)("%s → USER_INPUT, dayanak boş: doğrulama ve tarih temizlenir, güven puanı düşer", async (source) => {
      const id = await address((await debtor()).id, { source, verified: true, verifiedAt: OLD, confidenceScore: 100 });
      const res = await put(`/addresses/${id}`, { source: "USER_INPUT" });
      expect([res.status, res.body.verified]).toEqual([200, false]);
      expect(await state(id)).toMatchObject({ source: "USER_INPUT", verified: false, verifiedAt: null, verifiedSource: null, confidenceScore: 35 });
    });

    // Beklenti DEĞİŞTİ (beşinci tur): kurum yanıtına dayanan satır da burada kaynağını bırakabiliyordu. Artık her kaynak değişikliği 400
    // (aşağıdaki tablo).
    it("dayanak saha: doğrulama, tarih ve dayanak korunur", async () => {
      const id = await address((await debtor()).id, { source: "UYAP_AA", verified: true, verifiedAt: OLD, verifiedSource: "FIELD" });
      expect((await put(`/addresses/${id}`, { source: "USER_INPUT" })).status).toBe(200);
      expect(await state(id)).toMatchObject({ source: "USER_INPUT", verified: true, verifiedAt: OLD, verifiedSource: "FIELD" });
    });

    // Beklenti DEĞİŞTİ (dördüncü tur): MERNIS → UYAP geçişi de burada serbestti; yanıt vermemiş kurumun adıyla doğrulanmış satır
    // üretiyordu. Artık aşağıdaki "doğrulanmış satır kurum etiketine çevrilemez" takımında reddi sınanıyor.
    it("kurum dışı kaynaklar arasında değişiklik doğrulamayı değiştirmez", async () => {
      const id = await address((await debtor()).id, { source: "CLIENT", verified: true, verifiedAt: OLD });
      expect((await put(`/addresses/${id}`, { source: "CONTRACT" })).status).toBe(200);
      expect(await state(id)).toMatchObject({ source: "CONTRACT", verified: true, verifiedAt: OLD, verifiedSource: null });
    });

    it("aynı istekte açık verified=true varsa bu yeni bir elle doğrulamadır: tarih yenilenir, dayanak MANUAL olur", async () => {
      const id = await address((await debtor()).id, { source: "MERNIS", verified: true, verifiedAt: OLD });
      expect((await put(`/addresses/${id}`, { source: "CONTRACT", verified: true })).status).toBe(200);
      const after = await state(id);
      expect(after).toMatchObject({ source: "CONTRACT", verified: true, verifiedSource: "MANUAL" });
      expect(after.verifiedAt!.getTime()).toBeGreaterThan(OLD.getTime());
    });

    it("borçlu listesinde tür MERNİS'ten çıkarılınca da aynı kural: dayanaksız doğrulama düşer, dayanaklı olan korunur", async () => {
      const d = await debtor();
      const bare = await address(d.id, { source: "MERNIS", verified: true, verifiedAt: OLD, confidenceScore: 100 });
      const field = await address(d.id, { source: "MERNIS", verified: true, verifiedAt: OLD, verifiedSource: "FIELD", confidenceScore: 100 });
      for (const id of [bare, field]) expect((await put(`/debtors/${d.id}/addresses/${id}`, { addressType: "IS", isMernis: false })).status).toBe(200);
      expect(await state(bare)).toMatchObject({ source: "USER_INPUT", verified: false, verifiedAt: null, confidenceScore: 35 });
      expect(await state(field)).toMatchObject({ source: "USER_INPUT", verified: true, verifiedAt: OLD, verifiedSource: "FIELD", confidenceScore: 100 });
    });
  });

  it.each([["saha", "FIELD"], ["elle", "MANUAL"], ["dayanaksız", null]])(
    "borçlu listesinde tür MERNİS'e çevrilirken doğrulanmış satırın kaynağı korunur (%s)",
    async (_label, verifiedSource) => {
      const d = await debtor();
      const id = await address(d.id, { type: "DECLARED", source: "CLIENT", verified: true, verifiedAt: OLD, verifiedSource, confidenceScore: 80 });
      const before = await state(id);
      expect((await put(`/debtors/${d.id}/addresses/${id}`, { addressType: "MERNIS", isMernis: true })).status).toBe(200);
      expect(await state(id)).toEqual({ ...before, type: "MERNIS" });
    },
  );

  describe("doğrulanmış satır kurum etiketine çevrilemez", () => {
    const INSTITUTION = ["UYAP AA - sentetik", "Kurum Yazısı - sentetik"];

    it.each([
      ...["FIELD", null, "MANUAL"].flatMap((basis) => (["CLIENT", "CONTRACT"] as AddressSource[]).map((from) => [basis, from] as const)),
      ...["FIELD", null, ...INSTITUTION].flatMap((basis) => (["MERNIS", "UYAP_AA", "SGK_LETTER"] as AddressSource[]).map((from) => [basis, from] as const)),
    ])("dayanak %s, kaynak %s: verified gönderilsin gönderilmesin 400 ve yazım 0", async (verifiedSource, source) => {
      const id = await address((await debtor()).id, { source, verified: true, verifiedAt: OLD, verifiedSource });
      const before = await row(id);
      for (const target of ["MERNIS", "MERSIS", "UYAP", "UYAP_AR"].filter((t) => t !== source)) {
        for (const extra of [{}, { verified: true }]) {
          const res = await put(`/addresses/${id}`, { source: target, notes: "Sentetik", ...extra });
          expect([target, res.status, await row(id)]).toEqual([target, 400, before]);
        }
      }
    });

    it.each(["FIELD", null, "MANUAL", ...INSTITUTION])("aynı istekte verified=false ile etiket çevrilir (dayanak %s)", async (verifiedSource) => {
      const id = await address((await debtor()).id, { source: "CLIENT", verified: true, verifiedAt: OLD, verifiedSource });
      expect((await put(`/addresses/${id}`, { source: "MERNIS", verified: false })).status).toBe(200);
      expect(await state(id)).toMatchObject({ source: "MERNIS", verified: false });
    });

    it("elle doğrulama + saha teyidi sırası da kurum etiketine götürmez", async () => {
      const d = await debtor();
      const id = await address(d.id, {});
      expect((await put(`/addresses/${id}`, { verified: true })).status).toBe(200);
      expect((await http.post(w.u.link, `/debtors/${d.id}/intelligence`, { addressId: id, intelType: "ACTIVITY_CHECK", result: "VERIFIED_PRESENT" })).status).toBe(201);
      const before = await row(id);
      expect(before.verifiedSource).toBe("FIELD");
      expect([(await put(`/addresses/${id}`, { source: "MERNIS" })).status, await row(id)]).toEqual([400, before]);
    });
  });

  describe("doğrulanmış satırda adres metni değişirse doğrulama her dayanakta düşer", () => {
    const TEXT = { street: "Sentetik Işık Sk. No:5/3", city: "İstanbul", district: "Şişli", postalCode: "34000" };
    const PATHS = [
      ["adres servisi", (_d: string, id: string) => `/addresses/${id}`],
      ["borçlu listesi", (d: string, id: string) => `/debtors/${d}/addresses/${id}`],
    ] as const;
    const BACKED: Array<[string, object]> = [
      ["UYAP yanıtı", { source: "UYAP_AA", verifiedSource: "UYAP AA - sentetik" }],
      ["kurum yazısı", { source: "SGK_LETTER", verifiedSource: "Kurum Yazısı - sentetik" }],
      ["kurum yanıtı, etiketi sonradan elle", { source: "USER_INPUT", verifiedSource: "UYAP AA - sentetik" }],
      ["kurum kaynağı, dayanak boş", { source: "MERNIS", verifiedSource: null }],
    ];
    const stored = (extra: object) => ({ type: "DECLARED", ...TEXT, verified: true, verifiedAt: OLD, confidenceScore: 98, ...extra });

    describe.each(PATHS)("%s", (_path, url) => {
      it.each(BACKED)("%s: sokak, il, ilçe ya da ülke değişince verified ve verifiedAt düşer; kaynak ve dayanak kaydı kalır", async (_label, basis) => {
        const d = await debtor();
        for (const change of [{ street: "Sentetik Işık Sk. No:53" }, { city: "İzmir" }, { district: "Beşiktaş" }, { country: "Almanya" }]) {
          const id = await address(d.id, stored(basis));
          const res = await put(url(d.id, id), change);
          expect([res.status, res.body.verified]).toEqual([200, false]);
          const after = await row(id);
          expect(after).toMatchObject({ ...TEXT, ...basis, ...change, verified: false, verifiedAt: null });
          expect(after.confidenceScore).toBeLessThan(98);
          await db.debtorAddress.delete({ where: { id } });
        }
      });

      it.each(BACKED)("%s: büyük/küçük harf, boşluk, posta kodu ve değişmeyen alan doğrulamayı düşürmez", async (_label, basis) => {
        const d = await debtor();
        const id = await address(d.id, stored(basis));
        const before = await state(id);
        for (const same of [
          { street: "  SENTETİK  IŞIK SK.  NO:5/3 ", city: "istanbul", district: " ŞİŞLİ" },
          { ...TEXT, postalCode: "34360" },
          { postalCode: "34361" },
          { country: " TÜRKİYE " },
        ]) {
          expect((await put(url(d.id, id), same)).status).toBe(200);
          expect(await state(id)).toEqual(before);
        }
      });

      // Beklenti DEĞİŞTİ (FINAL R04 ADR-1, owner kararı): saha, elle ve dayanaksız doğrulama da metin değişince düşer; kaynak ve dayanak kaydı kalır.
      it.each([["FIELD", "CLIENT"], ["MANUAL", "CONTRACT"], ["FIELD", "MERNIS"], [null, "CLIENT"]])(
        "kurum dışı dayanak (%s, kaynak %s): adres metni değişince doğrulama düşer",
        async (verifiedSource, source) => {
          const d = await debtor();
          const id = await address(d.id, stored({ source, verifiedSource }));
          const before = await state(id);
          expect((await put(url(d.id, id), { street: "Sentetik Başka Sk. 9", city: "İzmir" })).status).toBe(200);
          const after = await state(id);
          expect(after).toEqual({ ...before, verified: false, verifiedAt: null, confidenceScore: after.confidenceScore });
          expect(after.confidenceScore).toBeLessThan(98);
        },
      );
    });

    it("not farkı düşürmez; doğrulanmamış satırda yalnız metin yazılır", async () => {
      const d = await debtor();
      const id = await address(d.id, stored({ source: "UYAP_AA", verifiedSource: "UYAP AA - sentetik" }));
      const before = await state(id);
      expect((await put(`/addresses/${id}`, { notes: "Sentetik not" })).status).toBe(200);
      expect(await state(id)).toEqual(before);
      const plain = await address(d.id, stored({ source: "MERNIS", verified: false, verifiedAt: null, confidenceScore: 20 }));
      expect((await put(`/addresses/${plain}`, { city: "İzmir" })).status).toBe(200);
      expect(await state(plain)).toMatchObject({ source: "MERNIS", verified: false, confidenceScore: 20 });
    });

    it("metin değişirken verified=true gönderilirse kurum kaynağıyla elle doğrulama sayılır: 400, yazım 0", async () => {
      const id = await address((await debtor()).id, stored({ source: "UYAP_AA", verifiedSource: "UYAP AA - sentetik" }));
      const before = await row(id);
      expect([(await put(`/addresses/${id}`, { street: "Sentetik Başka Sk. 9", verified: true })).status, await row(id)]).toEqual([400, before]);
    });
  });

  describe("tablo: doğrulanmış kalan satır, dayandığından başka bir kurumu ima edemez", () => {
    const BASES = ["UYAP AA - sentetik", "Kurum Yazısı - sentetik", "FIELD", "MANUAL", null, "tanınmayan"];
    const byResponse = (basis: string | null) => !!basis && /^(UYAP |Kurum Yazısı - )/.test(basis);
    type Outcome = { status: number; source: AddressSource; verified: boolean; basis: string | null };

    it("tablo enum'un bütün kaynaklarını kapsar", () => {
      expect([...ALL_SOURCES].sort()).toEqual(Object.values(AddressSource).sort());
    });

    const run = async (
      cells: Array<{ label: string; stored: { type?: string; source: AddressSource; verified: boolean; verifiedSource: string | null }; body: object; expected: Outcome }>,
      url: (debtorId: string, id: string) => string,
    ) => {
      if (!app.getHttpServer().listening) await app.listen(0, "127.0.0.1"); // istek başına sunucu açılmasın
      const d = await debtor();
      const wrong: string[] = [];
      const queue = [...cells];
      const lane = async () => {
        const id = await address(d.id, {});
        for (let cell = queue.shift(); cell; cell = queue.shift()) await check(id, cell);
      };
      const check = async (id: string, { label, stored, body, expected }: (typeof cells)[number]) => {
        await db.debtorAddress.update({ where: { id }, data: { type: "DECLARED", ...stored, verifiedAt: stored.verified ? OLD : null } as never });
        const res = await put(url(d.id, id), body);
        const after = await row(id);
        const got: Outcome = { status: res.status, source: after.source, verified: after.verified, basis: after.verifiedSource };
        if (JSON.stringify(got) !== JSON.stringify(expected) || (expected.verified && !after.verifiedAt)) wrong.push(`${label}: ${JSON.stringify(got)} != ${JSON.stringify(expected)}`);
        // Kuralın kendisi: doğrulanmış kalan satırda kaynak ya değişmemiştir ya da yanıta dayanmayan satır kurum dışına geçmiştir.
        if (after.verified && stored.verified && after.source !== stored.source && (INSTITUTION.includes(after.source) || byResponse(after.verifiedSource))) wrong.push(`${label}: kural`);
      };
      await Promise.all(Array.from({ length: 6 }, lane));
      return { count: cells.length, wrong };
    };

    it.each(BASES.flatMap((basis) => [true, false].map((verified) => [basis, verified] as const)))(
      "adres ucu — dayanak %s, satır doğrulanmış %s: 17 kaynak × 17 hedef × verified yok / true / false",
      async (basis, verified) => {
        const cells = ALL_SOURCES.flatMap((source) => ALL_SOURCES.flatMap((target) => [undefined, true, false].map((sent) => {
          const same: Outcome = { status: 400, source, verified, basis };
          const expected = ((): Outcome => {
            if (sent === false) return { status: 200, source: target, verified: false, basis };
            if (!verified) {
              if (!sent) return { status: 200, source: target, verified: false, basis };
              return NO_MANUAL.includes(target) ? same : { status: 200, source: target, verified: true, basis: "MANUAL" };
            }
            if (source === target) return { ...same, status: 200 };
            if (byResponse(basis) || INSTITUTION.includes(target)) return same;
            if (basis === null && INSTITUTION.includes(source)) return { status: 200, source: target, verified: !!sent, basis: sent ? "MANUAL" : null };
            return { status: 200, source: target, verified: true, basis };
          })();
          return { label: `${source} → ${target}, verified ${sent}`, stored: { source, verified, verifiedSource: basis }, body: { source: target, ...(sent === undefined ? {} : { verified: sent }) }, expected };
        })));
        expect(await run(cells, (_d, id) => `/addresses/${id}`)).toEqual({ count: 867, wrong: [] });
      },
    );

    it.each(BASES)("borçlu listesi ucu — dayanak %s: 17 kaynak × doğrulanmış mı × tür geçişi; kaynak ve verified gönderilirse 400", async (basis) => {
      const cells = ALL_SOURCES.flatMap((source) => [true, false].flatMap((verified) => {
        const kept: Outcome = { status: 200, source, verified, basis };
        const toOther = ((): Outcome => {
          if (!verified) return { ...kept, source: "USER_INPUT" };
          if (byResponse(basis)) return kept;
          return { ...kept, source: "USER_INPUT", verified: !(basis === null && INSTITUTION.includes(source)) };
        })();
        const cell = (type: string, body: object, expected: Outcome) => ({ label: `${type}/${source}/${verified} ${JSON.stringify(body)}`, stored: { type, source, verified, verifiedSource: basis }, body, expected });
        return [
          cell("DECLARED", { addressType: "MERNIS", isMernis: true }, verified ? kept : { ...kept, source: "MERNIS" }),
          cell("DECLARED", { addressType: "TEBLIGAT", isMernis: false }, kept),
          cell("DECLARED", { addressType: "IS", isMernis: false }, toOther),
          cell("MERNIS", { addressType: "IS", isMernis: false }, toOther),
          cell("MERNIS", { addressType: "MERNIS", isMernis: true }, kept),
          ...ALL_SOURCES.map((target) => cell("DECLARED", { source: target }, { ...kept, status: 400 })),
          ...[true, false].map((sent) => cell("DECLARED", { verified: sent }, { ...kept, status: 400 })),
        ];
      }));
      expect(await run(cells, (d, id) => `/debtors/${d}/addresses/${id}`)).toEqual({ count: 17 * 2 * 24, wrong: [] });
    });
  });

  it("MERNİS türü yasak değildir: kurum yazısıyla doğrulanmış satır iki uçta da MERNIS türü alır; kaynak ve dayanak kalır, TK 21/2 yalnız adres ucunda hesaplanır", async () => {
    const d = await debtor();
    const stored = { type: "DECLARED", source: "SGK_LETTER", verified: true, verifiedAt: OLD, verifiedSource: "Kurum Yazısı - sentetik" };
    const [one, two] = [await address(d.id, stored), await address(d.id, stored)];
    const responses = [await put(`/addresses/${one}`, { type: "MERNIS" }), await put(`/debtors/${d.id}/addresses/${two}`, { addressType: "MERNIS", isMernis: true })];
    expect(responses.map((r) => [r.status, r.body.type, r.body.source, r.body.verificationBasis])).toEqual([
      [200, "MERNIS", "SGK_LETTER", "REGISTRY_RESPONSE"],
      [200, "MERNIS", "SGK_LETTER", "REGISTRY_RESPONSE"],
    ]);
    expect((await row(one)).canApply21_2).toBe(true);
  });

  describe("yeni kurum yanıtı, metni aynı olan doğrulanmamış satırı yeniden doğrular", () => {
    const TEXT = { street: "Sentetik Yanıt Sk. No:5", city: "Ankara", district: "Çankaya" };
    const reported = (over: object = {}) => ({ fullAddress: "Sentetik Yanıt Sk. No:5 Çankaya Ankara", ...TEXT, ...over });
    const uyap = async (link: string, addresses: object[] = [reported()]) => {
      const id = await uyapQuery(link);
      expect((await answer(id, { status: "COMPLETED", addresses })).status).toBe(200);
      return id;
    };
    const letter = async (link: string, city?: string) => {
      const { id } = await db.institutionLetter.create({ data: { tenantId: w.tA, caseDebtorId: link, institution: "SGK", letterType: "ADRES_SORGU", subject: "Sentetik", body: "Sentetik", status: "SENT" } as never });
      expect((await put(`/address-discovery/institution-letter/${id}/responded`, { addresses: [{ fullAddress: TEXT.street, city: city ?? TEXT.city, district: TEXT.district }] })).status).toBe(200);
      return id;
    };
    const rows = async (debtorId: string) => db.debtorAddress.findMany({ where: { debtorId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
    const brief = async (debtorId: string) => (await rows(debtorId)).map((r) => [r.street, r.source, r.verified, r.verifiedSource]);
    const absent = async (debtorId: string, addressId: string) =>
      expect((await http.post(w.u.link, `/debtors/${debtorId}/intelligence`, { addressId, intelType: "ACTIVITY_CHECK", result: "VERIFIED_ABSENT" })).status).toBe(201);

    it.each(["adres ucu", "borçlu listesi ucu"])("sokak yanlış yazılıp geri alınır (%s): yeni yanıt aynı satırı yeni dayanakla doğrular, ikinci satır açılmaz", async (path) => {
      const d = await debtor();
      await uyap(d.link);
      const [{ id }] = await rows(d.id);
      const url = path === "adres ucu" ? `/addresses/${id}` : `/debtors/${d.id}/addresses/${id}`;
      for (const street of ["Sentetik Yanlış Sk. 9", TEXT.street]) expect((await put(url, { street })).body.verified).toBe(false);
      const before = Date.now();
      const query = await uyap(d.link);
      const [after, ...others] = await rows(d.id);
      expect(others).toEqual([]);
      expect(after).toMatchObject({ id, ...TEXT, source: "UYAP_AA", verified: true, verifiedSource: `UYAP AA - ${query}`, confidenceScore: 98 });
      expect(after.verifiedAt!.getTime()).toBeGreaterThanOrEqual(before - 1000);
      expect((await db.uyapQuery.findUniqueOrThrow({ where: { id: query } })).addressesFound).toBe(1);
    });

    it("kurum yazısı yanıtı da aynı kuralla doğrular ve kurum etiketi yanıt veren kurumunki olur", async () => {
      const d = await debtor();
      await uyap(d.link);
      const [{ id }] = await rows(d.id);
      expect((await put(`/addresses/${id}`, { verified: false })).status).toBe(200);
      const letterId = await letter(d.link);
      expect(await brief(d.id)).toEqual([[TEXT.street, "SGK_LETTER", true, `Kurum Yazısı - ${letterId}`]]);
    });

    it("kurum dışı kaynak (sözleşme) yanıtla doğrulanınca da korunur; tür ve notlar değişmez", async () => {
      const d = await debtor();
      const id = await address(d.id, { ...TEXT, type: "BUSINESS_HQ", source: "CONTRACT", notes: "Sentetik not" });
      const query = await uyap(d.link);
      expect(await brief(d.id)).toEqual([[TEXT.street, "CONTRACT", true, `UYAP AA - ${query}`]]);
      expect(await row(id)).toMatchObject({ type: "BUSINESS_HQ", notes: "Sentetik not" });
    });

    it("eski özete bakılmaz: metni değiştirilmiş satır kurumun bildirdiği adres sayılmaz; yanıt kendi satırını açar", async () => {
      const d = await debtor();
      await uyap(d.link);
      const [{ id }] = await rows(d.id);
      expect((await put(`/addresses/${id}`, { street: "Sentetik Başka Sk. 9" })).status).toBe(200);
      const query = await uyap(d.link);
      expect(await brief(d.id)).toEqual([
        ["Sentetik Başka Sk. 9", "UYAP_AA", false, expect.any(String)],
        [TEXT.street, "UYAP_AA", true, `UYAP AA - ${query}`],
      ]);
      // Aynı yanıt yinelenince üçüncü satır açılmaz, değiştirilmiş satır doğrulanmaz.
      await uyap(d.link);
      expect((await brief(d.id)).map((r) => r[2])).toEqual([false, true]);
    });

    it("kurumun boş bıraktığı alan doldurulunca doğrulama düşer; aynı eksik yanıt ne satırı doğrular ne mükerrer açar, tam yanıt doğrular", async () => {
      for (const missing of [{ district: undefined }, { city: undefined }]) {
        const d = await debtor();
        await uyap(d.link, [reported(missing)]);
        const [{ id }] = await rows(d.id);
        const field = Object.keys(missing)[0] as "district" | "city";
        expect((await put(`/addresses/${id}`, { [field]: TEXT[field] })).body.verified).toBe(false);
        await uyap(d.link, [reported(missing)]);
        expect((await rows(d.id)).map((r) => [r.id, r.verified])).toEqual([[id, false]]);
        await uyap(d.link);
        expect((await rows(d.id)).map((r) => [r.id, r.verified])).toEqual([[id, true]]);
      }
    });

    it("başka satırla çakışma: aynı metinli doğrulanmış satır varsa ne ikinci doğrulama ne yeni satır yazılır", async () => {
      const d = await debtor();
      await uyap(d.link);
      const [first] = await rows(d.id);
      const twin = await address(d.id, { street: "Sentetik İkiz Sk. 1", city: "Ankara" });
      expect((await put(`/addresses/${twin}`, { street: TEXT.street, district: TEXT.district })).status).toBe(200);
      const before = await rows(d.id);
      await uyap(d.link);
      await letter(d.link);
      expect(await rows(d.id)).toEqual(before);
      expect(before.map((r) => [r.id, r.verified])).toEqual([[first.id, true], [twin, false]]);
    });

    it("aynı metinli iki doğrulanmamış satırdan yalnız biri (birincil olan) doğrulanır", async () => {
      const d = await debtor();
      const plain = await address(d.id, { ...TEXT });
      const primary = await address(d.id, { ...TEXT, isPrimary: true });
      await uyap(d.link);
      expect(Object.fromEntries((await rows(d.id)).map((r) => [r.id, r.verified]))).toEqual({ [plain]: false, [primary]: true });
    });

    it.each(["elle", "kurum yanıtıyla (metni değişip geri alınmış)"])("saha sonucu 'bulunamadı' olan satır (%s) yeni kurum yanıtıyla doğrulanmaz, mükerrer satır da açılmaz; sonraki 'adreste' sonucu doğrular", async (kind) => {
      const d = await debtor();
      if (kind === "elle") await address(d.id, { ...TEXT, source: "CLIENT" });
      else await uyap(d.link);
      const [{ id }] = await rows(d.id);
      await absent(d.id, id);
      if (kind !== "elle") for (const street of ["Sentetik Yanlış Sk. 9", TEXT.street]) await put(`/addresses/${id}`, { street });
      const before = await rows(d.id);
      expect(before.map((r) => [r.verified, r.riskFlags])).toEqual([[false, ["ADDRESS_SUSPECT"]]]);
      await uyap(d.link);
      await letter(d.link);
      expect(await rows(d.id)).toEqual(before);
      expect((await http.post(w.u.link, `/debtors/${d.id}/intelligence`, { addressId: id, intelType: "ACTIVITY_CHECK", result: "VERIFIED_PRESENT" })).status).toBe(201);
      expect(await row(id)).toMatchObject({ verified: true, verifiedSource: "FIELD" });
    });

    it("mevcut kural sürer: kurum yanıtıyla doğrulanmış satırı saha 'bulunamadı' sonucu düşürmez", async () => {
      const d = await debtor();
      await uyap(d.link);
      const [{ id }] = await rows(d.id);
      await absent(d.id, id);
      expect(await row(id)).toMatchObject({ verified: true, confidenceScore: 20, riskFlags: ["ADDRESS_SUSPECT"] });
    });

    it("eski yanıtın yeniden işlenmesi yeni yanıt değildir: doğrulaması sonradan kaldırılmış satır doğrulanmaz", async () => {
      const d = await debtor();
      const query = await uyap(d.link);
      const [{ id }] = await rows(d.id);
      expect((await put(`/addresses/${id}`, { verified: false })).status).toBe(200);
      const before = await rows(d.id);
      expect((await processAddresses(query, [reported()])).status).toBe(201);
      expect(await rows(d.id)).toEqual(before);
    });

    it("başka borçlunun aynı metinli satırına dokunulmaz", async () => {
      const [mine, other] = [await debtor(), await debtor()];
      const id = await address(other.id, { ...TEXT });
      const before = await row(id);
      await uyap(mine.link);
      expect([await row(id), (await rows(mine.id)).length]).toEqual([before, 1]);
    });

    it("aynı anda gelen iki yanıt tek doğrulanmış satır bırakır", async () => {
      const d = await debtor();
      const id = await address(d.id, { ...TEXT });
      const queries = [await uyapQuery(d.link), await uyapQuery(d.link)];
      const done = await Promise.all(queries.map((q) => answer(q, { status: "COMPLETED", addresses: [reported()] })));
      expect(done.map((r) => r.status)).toEqual([200, 200]);
      expect((await rows(d.id)).map((r) => [r.id, r.verified])).toEqual([[id, true]]);
    });
  });

  describe("kurum yanıtı yalnız borçlunun kendi adresini bildiriyorsa doğrular", () => {
    // Beklenen sınıflar burada ayrıca yazılıdır: [gerçek kişi, tüzel kişi] için yanıt borçlunun kendi adresini bildirir mi?
    const QUERIES: Record<UyapQueryType, [boolean, boolean]> = {
      NUFUS_ADRES: [true, false],
      SGK: [false, true],
      TICARET_ODASI: [false, true],
      VERGI_DAIRESI: [true, true],
      GSM: [true, false],
      GUMRUK: [false, false],
      ORTAKLAR: [false, false],
      AILE: [false, false],
      ORTAK_DETAY: [false, false],
    };
    const LETTER_TYPES: Record<InstitutionType, Record<string, [boolean, boolean]>> = {
      SGK: { ADRES_SORGU: [true, true], ISYERI_SORGU: [false, false], EMEKLI_SORGU: [false, false] },
      VERGI_DAIRESI: { ADRES_SORGU: [true, true], MUKELLEFIYET_SORGU: [true, true] },
      TICARET_SICILI: { ADRES_SORGU: [false, true], ORTAK_SORGU: [false, false], YETKILI_SORGU: [false, false] },
      BELEDIYE: { ADRES_SORGU: [true, true], EMLAK_SORGU: [false, false] },
      TAPU: { GAYRIMENKUL_SORGU: [false, false] },
      NUFUS: { ADRES_SORGU: [true, false], AILE_SORGU: [false, false] },
    };
    const TYPES: Array<[DebtorType, 0 | 1]> = [["INDIVIDUAL", 0], ["ESTATE", 0], ["COMPANY", 1], ["PUBLIC_INSTITUTION", 1]];
    const KNOWN = { street: "Sentetik Kayıtlı Sk. 1", city: "Ankara", district: "Çankaya" };
    const REPORTED = [
      { fullAddress: KNOWN.street, city: KNOWN.city, district: KNOWN.district },
      { fullAddress: "Sentetik Yeni Sk. 2", city: "Ankara", district: "Çankaya" },
    ];
    const respond = async (link: string, institution: InstitutionType, letterType: string, addresses: object[] = REPORTED) => {
      const { id } = await db.institutionLetter.create({ data: { tenantId: w.tA, caseDebtorId: link, institution, letterType, subject: "Sentetik", body: "Sentetik", status: "SENT" } });
      return put(`/address-discovery/institution-letter/${id}/responded`, { addresses });
    };
    const ask = async (link: string, queryType: UyapQueryType, addresses: object[] = REPORTED) => answer(await uyapQuery(link, "PENDING", queryType), { status: "COMPLETED", addresses });
    const seen = async (debtorId: string) => {
      const list = (await http.get(w.u.link, `/debtors/${debtorId}/addresses`)).body as any[];
      return Object.fromEntries(list.map((r) => [r.street, [r.verified, r.verificationBasis, r.responseOrigin]]));
    };
    const codes = (res: request.Response) => (res.body.addressNotices as any[] | undefined)?.map((n) => [n.address, n.code]);

    it("tablolar bütün UYAP sorgu türlerini ve kurumların bütün yazı türlerini kapsar", () => {
      expect(Object.keys(QUERIES).sort()).toEqual(Object.values(UyapQueryType).sort());
      expect(Object.keys(LETTER_TYPES).sort()).toEqual(Object.values(InstitutionType).sort());
      for (const [institution, types] of Object.entries(LETTER_TYPES)) expect(Object.keys(types).sort()).toEqual([...INSTITUTION_LETTER_TEMPLATES[institution as InstitutionType].letterTypes].sort());
    });

    const check = async (debtorId: string, res: request.Response, own: boolean) => {
      expect(res.status).toBe(200);
      const list = await seen(debtorId);
      if (own) {
        expect(list).toEqual({ [KNOWN.street]: [true, "REGISTRY_RESPONSE", undefined], "Sentetik Yeni Sk. 2": [true, "REGISTRY_RESPONSE", undefined] });
        expect(codes(res)).toEqual([]);
      } else {
        expect(list).toEqual({ [KNOWN.street]: [false, undefined, undefined], "Sentetik Yeni Sk. 2": [false, undefined, expect.stringMatching(/\S{3}/)] });
        expect(codes(res)).toEqual([[KNOWN.street, "NOT_DEBTOR_ADDRESS"], ["Sentetik Yeni Sk. 2", "ADDED_UNVERIFIED"]]);
        for (const notice of res.body.addressNotices) expect(notice.message).toContain(list["Sentetik Yeni Sk. 2"][2]);
        const added = await db.debtorAddress.findFirstOrThrow({ where: { debtorId, street: "Sentetik Yeni Sk. 2" } });
        expect(added).toMatchObject({ verified: false, verifiedAt: null });
      }
    };

    it.each(TYPES.flatMap(([type, side]) => Object.entries(QUERIES).map(([query, own]) => [type, query as UyapQueryType, own[side]] as const)))(
      "UYAP — %s borçlu, %s sorgusu: borçlunun kendi adresi mi → %s",
      async (type, query, own) => {
        const d = await debtor(type);
        const known = await address(d.id, { ...KNOWN, type: "DECLARED", source: "CLIENT" });
        const before = await row(known);
        const res = await ask(d.link, query);
        await check(d.id, res, own);
        if (!own) expect(await row(known)).toEqual(before);
      },
    );

    it.each(TYPES.flatMap(([type, side]) => Object.entries(LETTER_TYPES).flatMap(([institution, types]) =>
      Object.entries(types).map(([letterType, own]) => [type, institution as InstitutionType, letterType, own[side]] as const))))(
      "kurum yazısı — %s borçlu, %s / %s: borçlunun kendi adresi mi → %s",
      async (type, institution, letterType, own) => {
        const d = await debtor(type);
        // İnceleme senaryosu: türü ve etiketi MERNİS olan doğrulanmamış satır.
        const known = await address(d.id, { ...KNOWN, type: "MERNIS", source: "MERNIS" });
        const before = await row(known);
        const res = await respond(d.link, institution, letterType);
        await check(d.id, res, own);
        if (!own) expect(await row(known)).toEqual(before);
      },
    );

    it("tanınmayan yazı türü belirsiz sayılır: doğrulamaz", async () => {
      const d = await debtor();
      const res = await respond(d.link, "SGK", "ESKI_TUR", [REPORTED[1]]);
      expect([res.status, codes(res)]).toEqual([200, [["Sentetik Yeni Sk. 2", "ADDED_UNVERIFIED"]]]);
      expect((await seen(d.id))["Sentetik Yeni Sk. 2"][0]).toBe(false);
    });

    it("bekleyen sorgu listesi uyarıyı taşır: yalnız borçlunun kendi adresini bildirmeyen türlerde, borçlu türüne göre", async () => {
      for (const [type, side] of [["INDIVIDUAL", 0], ["COMPANY", 1]] as const) {
        const d = await debtor(type);
        for (const query of Object.keys(QUERIES) as UyapQueryType[]) await uyapQuery(d.link, "PENDING", query);
        const list = (await http.get(w.u.link, `/address-discovery/uyap-query/debtor/${d.link}`)).body as any[];
        expect(Object.fromEntries(list.map((q) => [q.queryType, !q.addressNotice]))).toEqual(Object.fromEntries(Object.entries(QUERIES).map(([q, own]) => [q, own[side]])));
        expect(list.find((q) => q.queryType === "AILE").addressNotice).toMatch(/aile üyelerinin adresi.*borçluya ait doğrulanmış adres sayılmaz/);
      }
    });

    it("ekran akışı (aynı adres iki uçtan): tek doğrulanmamış satır kalır, iki yanıt da nedeni söyler", async () => {
      const d = await debtor();
      const id = await uyapQuery(d.link, "PENDING", "AILE");
      expect(codes(await answer(id, { status: "COMPLETED", addresses: [REPORTED[1]] }))).toEqual([["Sentetik Yeni Sk. 2", "ADDED_UNVERIFIED"]]);
      const again = await processAddresses(id, [REPORTED[1]]);
      expect([again.status, again.body.addresses, codes(again)]).toEqual([201, [], [["Sentetik Yeni Sk. 2", "NOT_DEBTOR_ADDRESS"]]]);
      expect(await db.debtorAddress.count({ where: { debtorId: d.id } })).toBe(1);
    });

    it("sonradan borçlunun kendi adresini bildiren yanıt aynı satırı doğrular; başka kişi kaydı kalkar. Başka kişi yanıtı doğrulanmış satıra dokunmaz", async () => {
      const d = await debtor();
      await ask(d.link, "AILE", [REPORTED[1]]);
      expect((await seen(d.id))["Sentetik Yeni Sk. 2"]).toEqual([false, undefined, expect.stringContaining("aile üyelerinin adresi")]);
      expect(codes(await ask(d.link, "NUFUS_ADRES", [REPORTED[1]]))).toEqual([]);
      expect(await seen(d.id)).toEqual({ "Sentetik Yeni Sk. 2": [true, "REGISTRY_RESPONSE", undefined] });
      const before = await db.debtorAddress.findMany({ where: { debtorId: d.id } });
      expect(codes(await ask(d.link, "ORTAKLAR", [REPORTED[1]]))).toEqual([]);
      expect(await db.debtorAddress.findMany({ where: { debtorId: d.id } })).toEqual(before);
    });

    it.each(["adres ucu", "borçlu listesi ucu"])("başka kişiye ait satırın metni sonradan değişince (%s) kayıt bunu söyler; harf ve boşluk farkı değişiklik sayılmaz", async (path) => {
      const d = await debtor();
      await ask(d.link, "AILE", [REPORTED[1]]);
      const [{ id }] = await db.debtorAddress.findMany({ where: { debtorId: d.id } });
      const edit = (body: object) => put(path === "adres ucu" ? `/addresses/${id}` : `/debtors/${d.id}/addresses/${id}`, body);
      const ORIGIN = "aile üyelerinin adresi";
      const EDITED = `${ORIGIN}, metni sonradan değiştirildi`;
      expect((await edit({ street: "sentetik  yeni sk. 2", postalCode: "06100" })).body.responseOrigin).toBe(ORIGIN);
      const changed = await edit({ street: "Sentetik Başka Sk. 3" });
      expect([changed.status, changed.body.verified, changed.body.responseOrigin]).toEqual([200, false, EDITED]);
      expect((await edit({ district: "Mamak" })).body.responseOrigin).toBe(EDITED); // ek yinelenmez
      expect((await db.debtorAddress.findUniqueOrThrow({ where: { id } })).verifiedSource).toMatch(/ \(UYAP AN - [^()]+\)$/); // yanıtın referansı kalır
    });

    it.each(["kurum yanıtı", "saha teyidi"])("borçlu listesi ucu posta kodu düzeltirken araya giren %s kendi dayanağıyla kalır", async (between) => {
      const d = await debtor();
      await ask(d.link, "AILE", [REPORTED[1]]);
      const [{ id }] = await db.debtorAddress.findMany({ where: { debtorId: d.id } });
      const queryId = await uyapQuery(d.link);
      const delegate = app.get(PrismaService, { strict: false }).debtorAddress as any;
      const read = delegate.findFirst;
      let entered = 0;
      // Düzenleme satırı okudu, henüz yazmadı: doğrulama tam bu arada kaydedilir.
      delegate.findFirst = async (args: any) => {
        const found = await read.call(delegate, args);
        if (args?.where?.id === id && args?.where?.debtorId === d.id && entered++ === 0) {
          if (between === "kurum yanıtı") await answer(queryId, { status: "COMPLETED", addresses: [REPORTED[1]] });
          else await http.post(w.u.link, `/debtors/${d.id}/intelligence`, { addressId: id, intelType: "ACTIVITY_CHECK", result: "VERIFIED_PRESENT" });
        }
        return found;
      };
      try {
        expect((await put(`/debtors/${d.id}/addresses/${id}`, { postalCode: "06100" })).status).toBe(200);
      } finally {
        delegate.findFirst = read;
      }
      expect(entered).toBeGreaterThan(0);
      const after = await row(id);
      expect([after.postalCode, after.verified, after.verifiedSource]).toEqual(["06100", true, between === "kurum yanıtı" ? `UYAP ${UYAP_QUERY_CODES.NUFUS_ADRES} - ${queryId}` : "FIELD"]);
    });

    it("SGK işyeri yazısı tüzel kişide 'çalıştığı işyeri' demez", async () => {
      const d = await debtor("COMPANY");
      await respond(d.link, "SGK", "ISYERI_SORGU", [REPORTED[1]]);
      expect((await seen(d.id))["Sentetik Yeni Sk. 2"]).toEqual([false, undefined, "SGK işyeri kaydındaki adres, borçluya ait olduğu yazıdan anlaşılmıyor"]);
    });

    it("yanıtın kime ait olduğu bütün okuma yollarında ve başka dosyaya kopyada görünür; ham dayanak metni listeye çıkmaz", async () => {
      const tckn = String(Date.now() + 7).slice(-11).padStart(11, "2");
      const d = await debtor();
      const twin = (await db.debtor.create({ data: { tenantId: w.tA, type: "INDIVIDUAL", name: `Sentetik ikiz-aile-${w.suffix}`, tckn } as never })).id;
      await db.caseDebtor.create({ data: { caseId: w.c.c1, debtorId: twin } as never });
      await db.debtor.update({ where: { id: d.id }, data: { tckn } });
      await ask(d.link, "AILE", [REPORTED[1]]);
      const origin = expect.stringContaining("aile üyelerinin adresi");
      const [{ id }] = await db.debtorAddress.findMany({ where: { debtorId: d.id } });
      const raw = (await http.get(w.u.link, `/debtors/${d.id}/addresses`)).body;
      expect(JSON.stringify(raw)).not.toMatch(/verifiedSource|UYAP AN - /);
      expect((await http.get(w.u.link, `/debtors/${d.id}`)).body.debtorAddresses[0].responseOrigin).toEqual(origin);
      expect((await app.get(DebtorService, { strict: false }).getCaseDebtorDetail(w.tA, w.c.c4, d.link)).addresses![0].responseOrigin).toEqual(origin);
      expect((await put(`/debtors/${d.id}/addresses/${id}`, { postalCode: "06100" })).body.responseOrigin).toEqual(origin);
      expect((await put(`/addresses/${id}`, { notes: "" })).body.responseOrigin).toEqual(origin);
      const cross = (await http.get(w.u.link, `/address-discovery/cross-file/${twin}/addresses?currentCaseId=${w.c.c1}`)).body;
      expect(cross[0].responseOrigin).toEqual(origin);
      expect((await http.post(w.u.link, "/address-discovery/cross-file/copy-address", { sourceAddressId: id, targetDebtorId: twin })).status).toBe(201);
      expect((await seen(twin))["Sentetik Yeni Sk. 2"]).toEqual([false, undefined, origin]);
      // Saha teyidi kendi dayanağını yazar.
      expect((await http.post(w.u.link, `/debtors/${d.id}/intelligence`, { addressId: id, intelType: "ACTIVITY_CHECK", result: "VERIFIED_PRESENT" })).status).toBe(201);
      expect((await seen(d.id))["Sentetik Yeni Sk. 2"]).toEqual([true, "FIELD", undefined]);
    });

    describe("doğrulama yazılmadıysa nedeni yanıt gövdesindedir", () => {
      const ONE = [REPORTED[0]];

      it("son saha sonucu 'bulunamadı': UYAP yanıtı, adres işleme ve kurum yazısı aynı nedeni verir; satır değişmez", async () => {
        const d = await debtor();
        const id = await address(d.id, { ...KNOWN, source: "CLIENT" });
        expect((await http.post(w.u.link, `/debtors/${d.id}/intelligence`, { addressId: id, intelType: "ACTIVITY_CHECK", result: "VERIFIED_ABSENT" })).status).toBe(201);
        const before = await db.debtorAddress.findMany({ where: { debtorId: d.id } });
        const queryId = await uyapQuery(d.link);
        const responses = [await answer(queryId, { status: "COMPLETED", addresses: ONE }), await processAddresses(queryId, ONE), await respond(d.link, "SGK", "ADRES_SORGU", ONE)];
        expect(responses.map((r) => [r.status, codes(r)])).toEqual([200, 201, 200].map((status) => [status, [[KNOWN.street, "FIELD_VISIT_ABSENT"]]]));
        expect(responses[0].body.addressNotices[0].message).toMatch(/saha sonucu/);
        expect(await db.debtorAddress.findMany({ where: { debtorId: d.id } })).toEqual(before);
      });

      it("yanıttan sonra değişen satır ve kurumun eksik bıraktığı alan da sessiz kalmaz", async () => {
        const d = await debtor();
        const queryId = await uyapQuery(d.link);
        await answer(queryId, { status: "COMPLETED", addresses: ONE });
        const [{ id }] = await db.debtorAddress.findMany({ where: { debtorId: d.id } });
        expect((await put(`/addresses/${id}`, { verified: false })).status).toBe(200);
        expect(codes(await processAddresses(queryId, ONE))).toEqual([[KNOWN.street, "STALE_RESPONSE"]]);

        const other = await debtor();
        const partial = [{ ...REPORTED[0], district: undefined }];
        await ask(other.link, "NUFUS_ADRES", partial);
        const [row] = await db.debtorAddress.findMany({ where: { debtorId: other.id } });
        expect((await put(`/addresses/${row.id}`, { district: KNOWN.district })).status).toBe(200);
        expect(codes(await ask(other.link, "NUFUS_ADRES", partial))).toEqual([[KNOWN.street, "INCOMPLETE_RESPONSE"]]);
      });

      it("adressiz yanıt ve zaten doğrulanmış adres uyarı üretmez", async () => {
        const d = await debtor();
        expect(codes(await ask(d.link, "NUFUS_ADRES", []))).toEqual([]);
        expect(codes(await ask(d.link, "NUFUS_ADRES", ONE))).toEqual([]);
        expect(codes(await respond(d.link, "SGK", "ADRES_SORGU", ONE))).toEqual([]);
      });
    });

    it.each(["adres ucu", "borçlu listesi ucu"])("ülkesi değiştirilen satır (%s) Türkiye'deki adresi bildiren yanıtla doğrulanmaz; yanıt kendi satırını açar", async (path) => {
      const d = await debtor();
      await ask(d.link, "NUFUS_ADRES", [REPORTED[0]]);
      const [{ id }] = await db.debtorAddress.findMany({ where: { debtorId: d.id } });
      const changed = await put(path === "adres ucu" ? `/addresses/${id}` : `/debtors/${d.id}/addresses/${id}`, { country: "Almanya" });
      expect([changed.status, changed.body.verified]).toEqual([200, false]);
      expect(codes(await ask(d.link, "NUFUS_ADRES", [REPORTED[0]]))).toEqual([]);
      const rows = await db.debtorAddress.findMany({ where: { debtorId: d.id }, orderBy: { country: "asc" } });
      expect(rows.map((r) => [r.country, r.verified])).toEqual([["Almanya", false], ["Türkiye", true]]);
    });
  });

  describe("adres yanıtları doğrulamanın dayanağını sabit kodla taşır", () => {
    const EXPECTED: Array<[string | null, string]> = [
      ["UYAP AA - sentetik", "REGISTRY_RESPONSE"],
      ["Kurum Yazısı - sentetik", "REGISTRY_RESPONSE"],
      ["FIELD", "FIELD"],
      ["MANUAL", "MANUAL"],
      [null, "UNKNOWN"],
      ["tanınmayan", "UNKNOWN"],
    ];

    it("adres listesi, borçlu listesi / kartı / kayıt yanıtı, dosya borçlusu ayrıntısı ve diğer dosya adresleri aynı kodu verir", async () => {
      const tckn = String(Date.now()).slice(-11).padStart(11, "1");
      const d = await debtor();
      const twin = (await db.debtor.create({ data: { tenantId: w.tA, type: "INDIVIDUAL", name: `Sentetik ikiz-${w.suffix}`, tckn } as never })).id;
      await db.caseDebtor.create({ data: { caseId: w.c.c1, debtorId: twin } as never });
      await db.debtor.update({ where: { id: d.id }, data: { tckn } });
      const expected: Record<string, string | undefined> = {};
      for (const [verifiedSource, code] of EXPECTED) expected[await address(d.id, { source: "MERNIS", verified: true, verifiedAt: OLD, verifiedSource })] = code;
      // Doğrulanmamış satırda dayanak yok (eski dayanak metni kalsa da).
      expected[await address(d.id, { source: "MERNIS", verifiedSource: "UYAP AA - sentetik" })] = undefined;
      const codes = (rows: any[], key = "id") => Object.fromEntries(rows.map((r) => [r[key], r.verificationBasis]));

      const list = (await http.get(w.u.link, `/debtors/${d.id}/addresses`)).body;
      expect(codes(list)).toEqual(expected);
      expect(JSON.stringify(list)).not.toContain("verifiedSource");
      const name = (await db.debtor.findUniqueOrThrow({ where: { id: d.id } })).name;
      const page = (await http.get(w.u.link, `/debtors?search=${encodeURIComponent(name)}`)).body;
      expect(codes(page.data.find((x: any) => x.id === d.id).debtorAddresses)).toEqual(expected);
      expect(codes((await http.get(w.u.link, `/debtors/${d.id}`)).body.debtorAddresses)).toEqual(expected);
      flag.on();
      const scoped = await http.get(w.u.link, `/debtors/${d.id}`);
      flag.off();
      expect([scoped.status, codes(scoped.body.debtorAddresses)]).toEqual([200, expected]);
      const saved = await put(`/debtors/${d.id}`, { phone: "03120000000" });
      expect([saved.status, codes(saved.body.debtorAddresses)]).toEqual([200, expected]);

      const detail = await app.get(DebtorService, { strict: false }).getCaseDebtorDetail(w.tA, w.c.c4, d.link);
      expect(codes(detail.addresses!)).toEqual(expected);
      expect(JSON.stringify(detail.addresses)).not.toContain("verifiedSource");

      const cross = (await http.get(w.u.link, `/address-discovery/cross-file/${twin}/addresses?currentCaseId=${w.c.c1}`)).body;
      expect(codes(cross, "addressId")).toEqual(expected);
      expect(JSON.stringify(cross)).not.toContain("verifiedSource");
    });

    it("düzenleme yanıtları da dayanağı verir", async () => {
      const d = await debtor();
      const id = await address(d.id, { source: "CLIENT" });
      expect((await put(`/addresses/${id}`, { verified: true })).body.verificationBasis).toBe("MANUAL");
      expect((await put(`/debtors/${d.id}/addresses/${id}`, { postalCode: "06100" })).body.verificationBasis).toBe("MANUAL");
    });

    it("elle MERNİS etiketli adres saha teyidi alınca saha dayanağıyla görünür, kurum yanıtıyla değil", async () => {
      const d = await debtor();
      const id = await address(d.id, { source: "MERNIS" });
      expect((await http.post(w.u.link, `/debtors/${d.id}/intelligence`, { addressId: id, intelType: "ACTIVITY_CHECK", result: "VERIFIED_PRESENT" })).status).toBe(201);
      const [seen] = (await http.get(w.u.link, `/debtors/${d.id}/addresses`)).body;
      expect([seen.source, seen.verified, seen.verificationBasis]).toEqual(["MERNIS", true, "FIELD"]);
    });
  });
});
