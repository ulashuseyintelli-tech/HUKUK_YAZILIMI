// CaseLifecycleModule zincirinin çektiği pdf-poppler Linux'ta import anında çıkar; bu test PDF dönüştürmez.
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { DebtorType, PrismaClient } from "@prisma/client";
import * as request from "supertest";
import { buildScopeApp, createScopeWorld, scopeFlag, scopeHttp, ScopeWorld } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { turkeyCalendarDate, turkeyToday } from "../../../common/turkey-calendar";
import { AuditModule } from "../../audit/audit.module";
import { CaseModule } from "../../case/case.module";
import { DebtorModule } from "../../debtor/debtor.module";
import { contentHash } from "../../owner-confirmation/confirmation-record";
import { confirmedRegistryRows, registryRowContent, registryRowSubject, type ReviewedRegistryRow } from "../../owner-confirmation/legal-review";
import { AddressDiscoveryModule } from "../address-discovery.module";

/**
 * Owner kararı 27.12.2026, soru 24-B: nüfus adres yanıtı (tablonun yalnız 1. ve 29. satırı) elverişlilik ve TK 21/2 kararı üretebilir;
 * satır teyitsizken kapalıdır (S36: teyit yetkili kişinin ekrandan yazdığı kayıttır, ortam ayarı değildir), kaynak sistem adı ve sorgu tarihi yoksa uygulanmaz. Gerçek HTTP + PostgreSQL; veri sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Registry evidence (R06g) requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;
const AKS = "Adres Kayıt Sistemi";

describeDb("soru 24-B — nüfus adres yanıtından karar", () => {
  jest.setTimeout(180_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  const http = scopeHttp(() => app);
  const put = (path: string, body: object, user: string = w.u.link) => request(app.getHttpServer()).put(path).set("x-test-user-id", user).send(body);
  /** Teyit kaydı silinemez; son kayıt geçerlidir. */
  const decide = (row: ReviewedRegistryRow, decision = "CONFIRMED", hash = contentHash(registryRowContent(row)), tenantId = w.tA, decidedById = w.u.link) =>
    db.ownerConfirmation.create({ data: { tenantId, subject: registryRowSubject(row), contentHash: hash, content: {}, decision, decidedById } });
  const daysAgo = (n: number) => turkeyCalendarDate(new Date(Date.now() - n * 86_400_000));

  let sequence = 0;
  const debtor = async (type: DebtorType = "INDIVIDUAL") => {
    const id = (await db.debtor.create({ data: { tenantId: w.tA, type, name: `Sentetik R06g ${++sequence}-${w.suffix}` } as never })).id;
    return { id, link: (await db.caseDebtor.create({ data: { caseId: w.c.c4, debtorId: id } as never })).id };
  };
  const reported = (extra: object = {}) => ({ fullAddress: `Sentetik Kayıt Sk. ${++sequence}, Çankaya, Ankara`, street: `Sentetik Kayıt Sk. ${sequence}`, district: "Çankaya", city: "Ankara", ...extra });
  // Yazı yanıtı sokağı ayrı almaz
  const written = () => { const { street: _street, ...rest } = reported(); return rest; };
  const answer = async (link: string, body: object, queryType = "NUFUS_ADRES") => {
    const { id } = await db.uyapQuery.create({ data: { tenantId: w.tA, caseDebtorId: link, queryType, queryCode: "AA", requestedBy: w.u.link } as never });
    const res = await put(`/address-discovery/uyap-query/${id}/response`, { status: "COMPLETED", ...body });
    return { id, res };
  };
  const letter = async (link: string, body: object, letterType = "ADRES_SORGU") => {
    const { id } = await db.institutionLetter.create({
      data: { tenantId: w.tA, caseDebtorId: link, institution: "NUFUS", letterType, subject: "Sentetik", body: "Sentetik", status: "SENT", sentAt: new Date(), sentMethod: "Posta" } as never,
    });
    return { id, res: await put(`/address-discovery/institution-letter/${id}/responded`, body) };
  };
  const rows = (debtorId: string) => db.debtorAddress.findMany({ where: { debtorId }, orderBy: { createdAt: "asc" } });
  const evidence = () => ({ registrySource: AKS, registryQueriedAt: turkeyToday() });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AuditModule, DebtorModule, CaseModule, AddressDiscoveryModule]);
    w = await createScopeWorld(db, "adreskayit");
    flag.off();
  });
  beforeEach(async () => { await decide(1); await decide(29); });
  afterAll(async () => {
    flag.restore();
    await app?.close();
    await w?.cleanup(async (tenants) => {
      const where = { tenantId: { in: tenants } };
      await db.uyapQuery.deleteMany({ where });
      await db.institutionLetter.deleteMany({ where });
      await db.caseDebtor.deleteMany({ where: { debtor: where } });
      await db.debtorAddress.deleteMany({ where: { debtor: where } });
      await db.debtor.deleteMany({ where });
    });
    await db?.$disconnect();
  });

  it("teyit kaydı yokken, yalnız öteki satır ya da öteki büro teyitliyken ve eski ortam ayarı doluyken kapalıdır", async () => {
    const setting = "ADDRESS_REGISTRY_CONFIRMED_ROWS";
    process.env[setting] = "1,29";
    try {
      const fresh = (await db.tenant.create({ data: { id: `test-teyitsiz-${w.suffix}`, name: "Sentetik", slug: `test-teyitsiz-${w.suffix}` } })).id;
      expect([...(await confirmedRegistryRows(db, fresh))]).toEqual([]);
      // Kararı büronun kendi kişisi verir; başka büronun kişisini veritabanı kabul etmez
      const decider = await db.user.create({ data: { tenantId: fresh, email: `teyit-${w.suffix}@example.test`, name: "Sentetik", surname: "Kişi", passwordHash: "x" } });
      await decide(29, "CONFIRMED", undefined, fresh, decider.id);
      expect([...(await confirmedRegistryRows(db, fresh))]).toEqual([29]);
      await db.tenant.delete({ where: { id: fresh } });
    } finally {
      delete process.env[setting];
    }
  });

  it.each([
    ["teyit edilmedi", "REJECTED", undefined],
    ["teyit eski metne ait", "CONFIRMED", "0".repeat(64)],
  ])("%s: 1. satır karar üretmez, nedeni yazar; adres yine doğrulanır", async (_name, decision, hash) => {
    await decide(1, decision, hash);
    const d = await debtor();
    const { id, res } = await answer(d.link, { addresses: [reported()], ...evidence() });
    expect([res.status, res.body.registryDecision]).toEqual([200, { applied: false, message: expect.stringMatching(/hukukçu teyidi/) }]);
    expect(await rows(d.id)).toMatchObject([{ verified: true, type: "DECLARED", serviceEligibility: null, tk21_2Eligibility: null, eligibilityBasis: null }]);
    // Kaynak ve sorgu tarihi karar verilmese de yanıtla saklanır
    expect((await db.uyapQuery.findUniqueOrThrow({ where: { id } })).response).toMatchObject({ registrySource: AKS, registryQueriedAt: turkeyToday() });
  });

  it("satır açık, kaynak ve tarih yazılı: elverişli ve TK 21/2 uygulanabilir; dayanak kaynağı, tarihi ve satırı söyler, geçmiş kalır", async () => {
    const d = await debtor();
    const { res } = await answer(d.link, { addresses: [reported()], ...evidence() });
    expect([res.status, res.body.registryDecision.applied]).toEqual([200, true]);
    const [address] = await rows(d.id);
    expect(address).toMatchObject({ verified: true, type: "MERNIS", canApply21_2: true, legalPriority: "HIGH", serviceEligibility: "ELIGIBLE", tk21_2Eligibility: "APPLICABLE", eligibilityDecidedById: null });
    expect(address.eligibilityBasis).toMatch(/Adres Kayıt Sistemi/);
    expect(address.eligibilityBasis).toContain(turkeyToday().split("-").reverse().join("."));
    expect(address.eligibilityBasis).toMatch(/1\. satır/);
    expect(address.eligibilityBasis).toMatch(/bilinen adres/i);
    expect(await db.debtorAddressHistory.findMany({ where: { addressId: address.id, event: "ELIGIBILITY_DECIDED" } })).toMatchObject([{ actorUserId: w.u.link, serviceEligibility: null, tk21_2Eligibility: null }]);
  });

  it("29. satır (nüfus yazısı) aynı kurala bağlıdır", async () => {
    const d = await debtor();
    const { id, res } = await letter(d.link, { addresses: [written()], ...evidence() });
    expect([res.status, res.body.registryDecision?.applied]).toEqual([200, true]);
    const [address] = await rows(d.id);
    expect(address).toMatchObject({ type: "MERNIS", serviceEligibility: "ELIGIBLE", tk21_2Eligibility: "APPLICABLE" });
    expect(address.eligibilityBasis).toMatch(/29\. satır/);
    expect((await db.institutionLetter.findUniqueOrThrow({ where: { id } })).responseNotes).toContain(AKS);
    await decide(29, "REJECTED");
    const closed = await debtor();
    const other = await letter(closed.link, { addresses: [written()], ...evidence() });
    expect([other.res.status, other.res.body.registryDecision.applied]).toEqual([200, false]);
    expect(await rows(closed.id)).toMatchObject([{ serviceEligibility: null, tk21_2Eligibility: null }]);
  });

  it.each([
    ["kaynak yok", () => ({ registryQueriedAt: turkeyToday() }), /kaynak sistem/],
    ["kaynak boş", () => ({ registrySource: "  ", registryQueriedAt: turkeyToday() }), /kaynak sistem/],
    ["başka kaynak", () => ({ registrySource: "Nüfus kütüğü", registryQueriedAt: turkeyToday() }), /kaynak sistem/],
    ["tarih yok", () => ({ registrySource: AKS }), /sorgu tarihi/],
    ["ileri tarih", () => ({ registrySource: AKS, registryQueriedAt: daysAgo(-2) }), /sorgu tarihi/],
    ["bizim sorgumuzdan önceki tarih", () => ({ registrySource: AKS, registryQueriedAt: daysAgo(3) }), /sorgu tarihi/],
  ])("%s: karar yazılmaz, nedeni söylenir; yanıt kaydedilir", async (_name, extra, reason) => {
    const d = await debtor();
    const { res } = await answer(d.link, { addresses: [reported()], ...extra() });
    expect([res.status, res.body.registryDecision?.applied]).toEqual([200, false]);
    expect(res.body.registryDecision.message).toMatch(reason);
    expect(await rows(d.id)).toMatchObject([{ verified: true, serviceEligibility: null, tk21_2Eligibility: null }]);
  });

  it("geçersiz tarih biçimi 400: hiçbir şey yazılmaz", async () => {
    const d = await debtor();
    const { id, res } = await answer(d.link, { addresses: [reported()], registrySource: AKS, registryQueriedAt: "27.12.2026" });
    expect(res.status).toBe(400);
    expect((await db.uyapQuery.findUniqueOrThrow({ where: { id } })).status).toBe("PENDING");
    expect(await rows(d.id)).toEqual([]);
  });

  it("birden çok adres: hangisinin güncel yerleşim yeri olduğu belirsiz, karar yok", async () => {
    const d = await debtor();
    const { res } = await answer(d.link, { addresses: [reported(), reported()], ...evidence() });
    expect(res.body.registryDecision).toEqual({ applied: false, message: expect.stringMatching(/birden çok adres/) });
    expect((await rows(d.id)).map((a) => a.serviceEligibility)).toEqual([null, null]);
  });

  it.each(["COMPANY", "PUBLIC_INSTITUTION", "ESTATE"] as const)("%s: tabloda bu satır yok, karar üretilmez", async (type) => {
    const d = await debtor(type);
    const { res } = await answer(d.link, { addresses: [reported()], ...evidence() });
    expect([res.status, res.body.registryDecision]).toEqual([200, undefined]);
    expect(await rows(d.id)).toMatchObject([{ serviceEligibility: null, tk21_2Eligibility: null }]);
  });

  it.each([["VERGI_DAIRESI"], ["GSM"]])("öteki sorgular (%s) ayar açık olsa da karar üretmez", async (queryType) => {
    const d = await debtor();
    const { res } = await answer(d.link, { addresses: [reported()], ...evidence() }, queryType);
    expect([res.status, res.body.registryDecision]).toEqual([200, undefined]);
    expect(await rows(d.id)).toMatchObject([{ serviceEligibility: null, tk21_2Eligibility: null }]);
  });

  it("aile yazısı karar üretmez", async () => {
    const d = await debtor();
    const { res } = await letter(d.link, { addresses: [written()], ...evidence() }, "AILE_SORGU");
    expect([res.status, res.body.registryDecision]).toEqual([200, undefined]);
    expect(await rows(d.id)).toMatchObject([{ verified: false, serviceEligibility: null }]);
  });

  it("avukatın kararı ve müvekkilin bildirdiği adres değişmez", async () => {
    const d = await debtor();
    const text = reported();
    const [decided, contract] = [text, reported()];
    await db.debtorAddress.create({
      data: { debtorId: d.id, street: decided.street, district: decided.district, city: decided.city, type: "MERNIS", source: "UYAP_AA", serviceEligibility: "NOT_ELIGIBLE", eligibilityBasis: "Avukat incelemesi", eligibilityDecidedById: w.u.link, eligibilityDecidedAt: new Date() } as never,
    });
    const first = await answer(d.link, { addresses: [decided], ...evidence() });
    expect(first.res.body.registryDecision).toEqual({ applied: false, message: expect.stringMatching(/karar/) });
    expect(await rows(d.id)).toMatchObject([{ serviceEligibility: "NOT_ELIGIBLE", tk21_2Eligibility: null, eligibilityBasis: "Avukat incelemesi" }]);

    const c = await debtor();
    await db.debtorAddress.create({ data: { debtorId: c.id, street: contract.street, district: contract.district, city: contract.city, type: "DECLARED", source: "CONTRACT" } as never });
    const second = await answer(c.link, { addresses: [contract], ...evidence() });
    expect(second.res.body.registryDecision).toEqual({ applied: false, message: expect.stringMatching(/türü/) });
    expect(await rows(c.id)).toMatchObject([{ type: "DECLARED", source: "CONTRACT", verified: true, serviceEligibility: null, tk21_2Eligibility: null }]);
  });

  it("avukatın geri aldığı karar kendiliğinden yeniden yazılmaz", async () => {
    const d = await debtor();
    const text = reported();
    const { id: addressId } = await db.debtorAddress.create({ data: { debtorId: d.id, street: text.street, district: text.district, city: text.city, type: "MERNIS", source: "UYAP_AA" } as never });
    await db.debtorAddressHistory.create({ data: { tenantId: w.tA, debtorId: d.id, addressId, event: "ELIGIBILITY_CLEARED", verifiedAfter: false, type: "MERNIS", source: "UYAP_AA", street: text.street, city: text.city, district: text.district, country: "Türkiye", verified: false } as never });
    const { res } = await answer(d.link, { addresses: [text], ...evidence() });
    expect(res.body.registryDecision.applied).toBe(false);
    expect(await rows(d.id)).toMatchObject([{ serviceEligibility: null, tk21_2Eligibility: null }]);
  });

  it("sorgu ve yazı listesi bu yolun açık olup olmadığını önceden söyler", async () => {
    const d = await debtor();
    await db.uyapQuery.create({ data: { tenantId: w.tA, caseDebtorId: d.link, queryType: "NUFUS_ADRES", queryCode: "AA", requestedBy: w.u.link } as never });
    await db.uyapQuery.create({ data: { tenantId: w.tA, caseDebtorId: d.link, queryType: "GSM", queryCode: "AR", requestedBy: w.u.link } as never });
    await db.institutionLetter.create({ data: { tenantId: w.tA, caseDebtorId: d.link, institution: "NUFUS", letterType: "ADRES_SORGU", subject: "Sentetik", body: "Sentetik" } as never });
    const read = async () => {
      const queries = (await http.get(w.u.link, `/address-discovery/uyap-query/debtor/${d.link}`)).body;
      const letters = (await http.get(w.u.link, `/address-discovery/institution-letter/debtor/${d.link}`)).body;
      return [queries.find((q: any) => q.queryType === "NUFUS_ADRES").registryEvidence, queries.find((q: any) => q.queryType === "GSM").registryEvidence, letters[0].registryEvidence];
    };
    expect(await read()).toEqual([{ open: true, text: expect.any(String) }, undefined, { open: true, text: expect.any(String) }]);
    await decide(1, "REJECTED");
    await decide(29, "REJECTED");
    expect(await read()).toEqual([{ open: false, text: expect.stringMatching(/hukukçu teyidi/) }, undefined, { open: false, text: expect.stringMatching(/hukukçu teyidi/) }]);
  });
});
