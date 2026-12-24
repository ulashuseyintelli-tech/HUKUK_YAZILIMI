// CaseLifecycleModule zincirinin çektiği pdf-poppler Linux'ta import anında çıkar; bu test PDF dönüştürmez.
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { AddressSource, PrismaClient } from "@prisma/client";
import * as request from "supertest";
import { buildScopeApp, createScopeWorld, scopeFlag, scopeHttp, ScopeWorld } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { AddressDiscoveryModule } from "../../address-discovery/address-discovery.module";
import { AuditModule } from "../../audit/audit.module";
import { ValidationGateService } from "../../validation-gate/validation-gate.service";
import { AddressService } from "../address.service";
import { DebtorModule } from "../debtor.module";

/**
 * FINAL R03 düzeltmesi 2-C (Y-30), ikinci tur: kullanıcının yazdığı kaynak etiketi (MERNIS, MERSIS, UYAP) kurum yanıtı değildir.
 * Ekleme, toplu ekleme ve düzenleme bu etiketten verified / verifiedAt türetmez; düzenleme doğrulama durumunu değiştirmez.
 * Açık `verified: true`, saha istihbaratı, kurum yazısı ve UYAP sorgu yanıtı ayrı yollardır ve sürer. Gerçek HTTP + tek kullanımlık PostgreSQL.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Address source verification requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

const REGISTRY: AddressSource[] = ["MERNIS", "MERSIS", "UYAP"];
const OLD = new Date("2026-01-01T00:00:00.000Z");

describeDb("2-C — kaynak etiketinden doğrulama türetilmez (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(180_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  const http = scopeHttp(() => app);

  let sequence = 0;
  const debtor = async () => {
    const id = (await db.debtor.create({ data: { tenantId: w.tA, type: "INDIVIDUAL", name: `Sentetik ${++sequence}-${w.suffix}` } as never })).id;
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

  it.each([
    ["MERNİS türü, kaynağı müvekkil beyanı", { type: "MERNIS", source: "CLIENT" }, { addressType: "MERNIS", isMernis: true }],
    ["şube, kaynağı sözleşme", { type: "BUSINESS_BRANCH", source: "CONTRACT" }, { addressType: "IS", isMernis: false }],
    ["bildirilen adres, kaynağı UYAP sorgu yanıtı", { type: "DECLARED", source: "UYAP_AA" }, { addressType: "TEBLIGAT", isMernis: false }],
  ])("borçlu listesi düzenlemesi, sınıf değişmiyorsa kaynağı yeniden yazmaz: %s", async (_label, stored, form) => {
    const d = await debtor();
    const id = await address(d.id, { ...stored, verified: true, verifiedAt: OLD });
    const before = await state(id);
    const res = await put(`/debtors/${d.id}/addresses/${id}`, { ...form, street: "Sentetik Sk. düzeltme", city: "Ankara", isPrimary: false });
    expect(res.status).toBe(200);
    expect(await state(id)).toEqual(before);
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

    const query = await db.uyapQuery.create({ data: { tenantId: w.tA, caseDebtorId: d.link, queryType: "NUFUS_ADRES", queryCode: "AA", requestedBy: w.u.link } as never });
    const processed = await http.post(w.u.link, `/address-discovery/uyap-query/${query.id}/process-addresses`, { addresses: [{ fullAddress: "Sentetik Sorgu Sk. 1 Ankara", city: "Ankara" }] });
    expect(processed.status).toBe(201);

    const letter = await db.institutionLetter.create({ data: { tenantId: w.tA, caseDebtorId: d.link, institution: "SGK", letterType: "ADRES", subject: "Sentetik", body: "Sentetik", status: "SENT" } as never });
    const answered = await put(`/address-discovery/institution-letter/${letter.id}/responded`, { responseNotes: "Sentetik", addresses: [{ fullAddress: "Sentetik Yazı Sk. 1 Ankara", city: "Ankara" }] });
    expect(answered.status).toBe(200);

    const rows = await db.debtorAddress.findMany({ where: { debtorId: d.id, id: { not: manual } }, orderBy: { street: "asc" } });
    expect(rows.map((r) => [r.verified, r.verifiedAt instanceof Date, r.verifiedSource?.split(" ")[0]])).toEqual([[true, true, "UYAP"], [true, true, "Kurum"]]);
  });

  it("elle MERNİS etiketiyle girilmiş adres sonradan gelen UYAP sorgu yanıtını engellemez: yanıt doğrulanmış yazılır, elle girilen doğrulanmamış kalır", async () => {
    const d = await debtor();
    await app.get(AddressService, { strict: false }).create(w.tA, d.id, { type: "MERNIS", source: "MERNIS", street: "Sentetik Aynı Sk. 1", city: "Ankara" });
    const query = await db.uyapQuery.create({ data: { tenantId: w.tA, caseDebtorId: d.link, queryType: "NUFUS_ADRES", queryCode: "AA", requestedBy: w.u.link } });
    const res = await http.post(w.u.link, `/address-discovery/uyap-query/${query.id}/process-addresses`, { addresses: [{ fullAddress: "Sentetik Aynı Sk. 1 Ankara", street: "Sentetik Aynı Sk. 1", city: "Ankara" }] });
    const rows = await db.debtorAddress.findMany({ where: { debtorId: d.id } });
    expect([res.status, rows.map((r) => [r.source, r.verified]).sort()]).toEqual([201, [["MERNIS", false], ["UYAP_AA", true]]]);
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
});
