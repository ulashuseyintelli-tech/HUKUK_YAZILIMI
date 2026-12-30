// CaseLifecycleModule zincirinin çektiği pdf-poppler Linux'ta import anında çıkar; bu test PDF dönüştürmez.
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { DebtorType, PrismaClient, UyapQueryType } from "@prisma/client";
import { createHash } from "node:crypto";
import * as request from "supertest";
import { buildScopeApp, createScopeWorld, scopeFlag, scopeHttp, ScopeWorld } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { AddressDiscoveryModule } from "../../address-discovery/address-discovery.module";
import { CaseModule } from "../../case/case.module";
import { UYAP_QUERY_CODES } from "../../address-discovery/dto/uyap-query.dto";
import { AuditModule } from "../../audit/audit.module";
import { TemplateEngineModule } from "../../template-engine/template-engine.module";
import { TemplateEngineService } from "../../template-engine/template-engine.service";
import { UyapModule } from "../../uyap/uyap.module";
import { UyapXmlService } from "../../uyap/uyap-xml.service";
import { ValidationGateService } from "../../validation-gate/validation-gate.service";
import { caseAddressWarnings } from "../address-warning.interceptor";
import { DebtorModule } from "../debtor.module";
import { sentetikOranSatirlari, sentetikOranSil } from "../../../../test/sentetik-oran-satirlari";

/**
 * FINAL R04 §3 ikinci tur — adresin kime ait olduğu bilgisi kalıcıdır; dosya borçlusunun adresini sistemin mi kullanıcının mı seçtiği
 * ayrı kayıtlıdır; silinen adresin geçmişi okunur; ülke farkı eşlemeyi ayırır; bildirim zinciri elverişsiz adresi saymaz.
 * Gerçek HTTP + tek kullanımlık PostgreSQL; bütün veri sentetiktir, UYAP çağrısı yoktur.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Address selection / origin (R04) requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

const ORIGIN = "aile üyelerinin adresi";
const LEGACY_FOREIGN = { verifiedSource: `Borçluya ait sayılmayan yanıt: ${ORIGIN} (UYAP 13 - sentetik)` };

describeDb("FINAL R04 §3 — adres kökeni, seçim kaynağı, silme geçmişi (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(180_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  const http = scopeHttp(() => app);
  const put = (path: string, body: object) => request(app.getHttpServer()).put(path).set("x-test-user-id", w.u.link).send(body);
  const del = (path: string) => request(app.getHttpServer()).delete(path).set("x-test-user-id", w.u.link);
  const post = (path: string, body: object) => http.post(w.u.link, path, body);
  const get = (path: string, user: string = w.u.link) => http.get(user, path);

  let sequence = 0;
  const debtor = async (type: DebtorType = "INDIVIDUAL") => {
    const name = `Sentetik Secim ${++sequence}-${w.suffix}`;
    const id = (await db.debtor.create({ data: { tenantId: w.tA, type, name, firstName: name } as never })).id;
    const link = (await db.caseDebtor.create({ data: { caseId: w.c.c4, debtorId: id } as never })).id;
    return { id, link, name };
  };
  type D = Awaited<ReturnType<typeof debtor>>;
  const address = async (debtorId: string, extra: object = {}) =>
    (await db.debtorAddress.create({ data: { debtorId, street: `Sentetik Secim Sk. ${++sequence}`, city: "Ankara", type: "DECLARED", source: "CLIENT", ...extra } as never })).id;
  const row = (id: string): Promise<any> => db.debtorAddress.findUniqueOrThrow({ where: { id } });
  const link = (id: string): Promise<any> => db.caseDebtor.findUniqueOrThrow({ where: { id } });
  const seen = async (d: D, id: string) => ((await get(`/debtors/${d.id}/addresses`)).body as any[]).find((a) => a.id === id);
  const uyapQuery = async (caseDebtorId: string, queryType: UyapQueryType) =>
    (await db.uyapQuery.create({ data: { tenantId: w.tA, caseDebtorId, queryType, queryCode: UYAP_QUERY_CODES[queryType], requestedBy: w.u.link, status: "PENDING" } })).id;
  const answer = async (d: D, queryType: UyapQueryType, fullAddress: string) =>
    put(`/address-discovery/uyap-query/${await uyapQuery(d.link, queryType)}/response`, { status: "COMPLETED", addresses: [{ fullAddress, city: "Ankara" }] });
  const visit = (d: D, addressId: string, result: string) => post(`/debtors/${d.id}/intelligence`, { addressId, intelType: "ACTIVITY_CHECK", result });
  const decide = async (id: string, body: object) =>
    put(`/addresses/${id}/eligibility`, { expectedUpdatedAt: (await row(id)).updatedAt.toISOString(), basis: "Sentetik gerekçe", ...body });
  const relatives = async (type: DebtorType = "INDIVIDUAL") => {
    const d = await debtor(type);
    expect((await answer(d, "AILE", "Sentetik Yakın Sk. 5")).status).toBe(200);
    return { d, id: (await db.debtorAddress.findFirstOrThrow({ where: { debtorId: d.id } })).id };
  };

  /** Belge verisi, UYAP çıktısı ve haciz öncesi denetimin aynı borçlu için kullandığı adres ile uyarılar. */
  const service = (type: { prototype: object }): any =>
    Object.assign(Object.create(type.prototype), { prisma: db, logger: { warn: () => undefined, log: () => undefined, error: () => undefined } });
  const outputs = async (d: D) => {
    const caseData = await service(TemplateEngineService).getCaseData(w.c.c4, w.tA);
    // S19 faiz karşılaştırması gerçek belge verisiyle çalışır.
    const exchange = await Object.assign(service(UyapXmlService), { templateEngine: service(TemplateEngineService) }).getCaseDataForExchange(w.c.c4, w.tA);
    const gate = await service(ValidationGateService).checkPreHacizIntelligence(w.tA, w.c.c4);
    const detail = (await get(`/debtors/case/${w.c.c4}/${d.link}`)).body;
    return {
      document: caseData.debtors.find((x: any) => x.name === d.name).address,
      uyap: exchange.taraflar.find((t: any) => (t.kisi?.ad ?? t.kurum?.unvan) === d.name)?.adres?.adres,
      gate: gate.warnings.filter((x: any) => x.path === `debtor.${d.id}` && /SELECTION|NO_ADDRESS/.test(x.id)).map((x: any) => x.id),
      detail: detail.address?.split(",")[0],
      warning: detail.selectedAddressWarning,
      outputWarnings: (await caseAddressWarnings(db as any, w.c.c4, w.tA)).map((x) => x.message).filter((text) => text.includes(d.name)),
    };
  };
  const reattach = async (d: D, body: object = {}) => {
    await db.uyapQuery.deleteMany({ where: { caseDebtorId: d.link } });
    await db.caseDebtor.delete({ where: { id: d.link } });
    const res = await post(`/cases/${w.c.c4}/debtors`, { debtorId: d.id, ...body });
    expect([res.status, res.body.message]).toEqual([201, undefined]);
    d.link = res.body.id;
    return res.body;
  };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AuditModule, DebtorModule, AddressDiscoveryModule, CaseModule, TemplateEngineModule, UyapModule]);
    w = await createScopeWorld(db, "adressecim");
    await sentetikOranSatirlari(db, w.tA); // belge, takip gününün doğrulanmış oranı olmadan üretilmez (soru 6-A)
    // 69-A: alacaksız dosyadan belge ve UYAP çıktısı çıkmaz; faiz istenmeyen tek kalem
    await db.due.create({ data: { caseId: w.c.c4, type: "EXPENSE", amount: 777.43, currency: "TRY", dueDate: new Date("2026-02-01"), accruesInterest: false } });
    await db.claimItem.create({ data: { tenantId: w.tA, caseId: w.c.c4, itemType: "EXPENSE", description: "Sentetik masraf", originalAmount: 777.43, demandedAmount: 777.43, amount: 777.43, currency: "TRY", status: "ACTIVE", interestAccrualStatus: "NO_INTEREST", dueDate: new Date("2026-02-01") } as never });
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
      await db.caseDebtor.deleteMany({ where: ofDebtor });
      await db.debtorAddress.deleteMany({ where: ofDebtor });
      await db.debtor.deleteMany({ where });
    });
    await db?.$disconnect();
  });

  describe("adresin başkasına ait olduğu bilgisi doğrulamadan bağımsızdır", () => {
    /** Köken yeniden geçerliyken: görünür, belgeye kendiliğinden girmez, elle doğrulanamaz. */
    const expectForeign = async (d: D, id: string) => {
      expect(await seen(d, id)).toMatchObject({ verified: false, ownAddress: "OTHER_OR_UNCLEAR", responseOrigin: expect.stringContaining(ORIGIN), recordedOrigin: expect.stringContaining(ORIGIN) });
      expect((await put(`/addresses/${id}`, { verified: true })).status).toBe(400);
      expect(await outputs(d)).toMatchObject({ document: "", uyap: undefined, gate: ["INTEL_NO_ADDRESS"] });
    };

    it("saha 'bulundu' derken köken görünür kalır; sonra 'bulunamadı' denince köken geri gelir", async () => {
      const { d, id } = await relatives();
      expect((await visit(d, id, "VERIFIED_PRESENT")).status).toBe(201);
      expect(await seen(d, id)).toMatchObject({ verified: true, verificationBasis: "FIELD", ownAddress: "CONFIRMED", recordedOrigin: expect.stringContaining(ORIGIN) });
      expect((await visit(d, id, "VERIFIED_ABSENT")).status).toBe(201);
      expect((await row(id)).canApply21_2).toBe(false);
      await expectForeign(d, id);
    });

    it.each([
      ["adres ucu", (_d: D, id: string) => `/addresses/${id}`],
      ["borçlu listesi ucu", (d: D, id: string) => `/debtors/${d.id}/addresses/${id}`],
    ] as const)("saha teyidinden sonra metin değişince köken geri gelir (%s)", async (_label, url) => {
      const { d, id } = await relatives();
      await visit(d, id, "VERIFIED_PRESENT");
      expect((await put(url(d, id), { street: "Sentetik Yakın Sokağı No 5/A" })).status).toBe(200);
      expect((await seen(d, id)).responseOrigin).toContain("metni sonradan değiştirildi");
      await expectForeign(d, id);
    });

    it("saha teyitli satırda metin değişikliği ile elle doğrulama aynı istekte gelse de kabul edilmez", async () => {
      const d = await debtor();
      const id = await address(d.id, LEGACY_FOREIGN); // kaynağı kurum sorgusu değil: elle doğrulamayı yalnız köken engeller
      await visit(d, id, "VERIFIED_PRESENT");
      const before = await row(id);
      expect((await put(`/addresses/${id}`, { street: "Sentetik Başka Sk. 1", verified: true })).status).toBe(400);
      expect(await row(id)).toEqual(before);
    });

    it("borçlunun kendi adresini bildiren yanıt satırı doğrular ama kökeni silmez; doğrulama elle kaldırılınca köken geçerlidir", async () => {
      const { d, id } = await relatives();
      expect((await answer(d, "NUFUS_ADRES", "Sentetik Yakın Sk. 5")).status).toBe(200);
      expect(await seen(d, id)).toMatchObject({ verified: true, verificationBasis: "REGISTRY_RESPONSE", recordedOrigin: expect.stringContaining(ORIGIN) });
      expect((await put(`/addresses/${id}`, { verified: false })).status).toBe(200);
      await expectForeign(d, id);
    });

    it("saha teyitli yakın adresi başka borçluya kopyalanınca kökeni de geçer", async () => {
      const { d, id } = await relatives();
      await visit(d, id, "VERIFIED_PRESENT");
      const target = await debtor();
      const copied = await post("/address-discovery/cross-file/copy-address", { sourceAddressId: id, targetDebtorId: target.id });
      expect([copied.status, copied.body.success]).toEqual([201, true]);
      await expectForeign(target, copied.body.newAddressId);
    });

    it("sütunu boş eski satırda köken metinden okunur ve ilk yazımda taşınır; kökeni kayıtlı olmayan satıra uydurulmaz", async () => {
      const d = await debtor();
      const [old, own] = [await address(d.id, LEGACY_FOREIGN), await address(d.id)];
      expect((await seen(d, old)).recordedOrigin).toBe(ORIGIN);
      for (const id of [old, own]) for (const result of ["VERIFIED_PRESENT", "VERIFIED_ABSENT"]) await visit(d, id, result);
      expect([(await row(old)).recordedOrigin, (await row(own)).recordedOrigin]).toEqual([ORIGIN, null]);
      expect((await seen(d, own)).ownAddress).toBe("NOT_CONFIRMED");
    });
  });

  describe("sistemin seçtiği adres ile kullanıcının seçtiği adres ayrı kayıtlıdır", () => {
    it("seçim yolları kaynağı yazar; bildirilmeyen kaynak uydurulmaz", async () => {
      const d = await debtor();
      const [one, two] = [await address(d.id, { isPrimary: true }), await address(d.id)];
      const source = async () => { const cd = await link(d.link); return [cd.selectedAddressId, cd.selectedAddressSource]; };
      await reattach(d);
      expect(await source()).toEqual([one, "SYSTEM"]);
      expect((await put(`/case-debtors/${d.link}`, { selectedAddressId: one, caseNote: "Sentetik" })).status).toBe(200);
      expect(await source()).toEqual([one, "SYSTEM"]); // aynı adres geri gönderildi: seçim değişmedi
      expect((await put(`/case-debtors/${d.link}`, { selectedAddressId: two })).status).toBe(200);
      expect(await source()).toEqual([two, "USER"]);
      await reattach(d, { selectedAddressId: two, selectedAddressSource: "USER" });
      expect(await source()).toEqual([two, "USER"]);
      await reattach(d, { selectedAddressId: two });
      expect(await source()).toEqual([two, null]);
      expect((await post(`/case-debtors/${d.link}/active-address`, { addressId: one })).status).toBeLessThan(300);
      expect(await source()).toEqual([one, "USER"]);
      expect((await post(`/cases/${w.c.c4}/debtors`, { debtorId: d.id, selectedAddressId: one, selectedAddressSource: "SYSTEM" })).status).toBe(400);
    });

    /** Bir uygun, bir seçilen adres; seçilen sonradan elverişsiz bulunur. */
    const refusedLater = async (body: object = {}, source?: string) => {
      const d = await debtor();
      const chosen = await address(d.id, { street: `Sentetik Seçilen Sk. ${sequence}`, isPrimary: true });
      const other = await address(d.id, { street: `Sentetik Uygun Sk. ${sequence}` });
      if (source === "bilinmiyor") await db.caseDebtor.update({ where: { id: d.link }, data: { selectedAddressId: chosen } });
      else await reattach(d, body);
      expect((await decide(chosen, { serviceEligibility: "NOT_ELIGIBLE" })).status).toBe(200);
      return { d, chosen, other, chosenText: (await row(chosen)).street as string, otherText: (await row(other)).street as string };
    };
    const everywhere = (text: string) => ({ document: text, uyap: text, detail: text });
    const warned = (text: string) => ({ warning: expect.stringContaining(text), outputWarnings: [expect.stringContaining(text)] });

    it("sistemin seçtiği adres sonradan elverişsiz bulunursa hiçbir çıktıda kullanılmaz; yerine geçen adres ve nedeni görünür", async () => {
      const { d, otherText } = await refusedLater();
      expect(await outputs(d)).toMatchObject({ ...everywhere(otherText), ...warned("sistemin seçtiği"), gate: ["INTEL_ADDRESS_SYSTEM_SELECTION_REPLACED"] });
    });

    it("yerine geçecek adres yoksa adres boş kalır ve uyarılır", async () => {
      const { d, other } = await refusedLater();
      expect((await decide(other, { serviceEligibility: "NOT_ELIGIBLE" })).status).toBe(200);
      expect(await outputs(d)).toMatchObject({ document: "", uyap: undefined, detail: undefined, ...warned("sistemin seçtiği"), gate: expect.arrayContaining(["INTEL_NO_ADDRESS"]) });
    });

    it.each([
      ["hepsi elverişsiz", [{ serviceEligibility: "NOT_ELIGIBLE", isPrimary: true }, { serviceEligibility: "NOT_ELIGIBLE" }]],
      ["biri yakınının, öteki elverişsiz", [LEGACY_FOREIGN, { serviceEligibility: "NOT_ELIGIBLE" }]],
    ])("seçim yokken kullanılabilen adres de yoksa adres boş kalır ve bu, çıktıda söylenir: %s", async (_label, rows) => {
      const d = await debtor();
      for (const extra of rows) await address(d.id, extra);
      await reattach(d);
      expect(await link(d.link)).toMatchObject({ selectedAddressId: null, selectedAddressSource: null });
      expect(await outputs(d)).toMatchObject({ document: "", uyap: undefined, detail: undefined, ...warned("kullanılabilen adresi yok"), gate: ["INTEL_NO_ADDRESS"] });
      const gate = await service(ValidationGateService).checkPreHacizIntelligence(w.tA, w.c.c4);
      expect(gate.warnings.find((x: any) => x.path === `debtor.${d.id}` && x.id === "INTEL_NO_ADDRESS").message).not.toContain("kayıtlı adresi yok");
      expect((await get(`/uyap/xml/case/${w.c.c4}/download`)).headers["x-adres-uyari"]).toContain("NO_USABLE_ADDRESS");
      const second = await address(d.id);
      expect(await outputs(d)).toMatchObject({ document: (await row(second)).street, warning: undefined, outputWarnings: [], gate: [] });
    });

    it("kullanıcının açık seçimi engellenmez ve değiştirilmez; elverişsizliği her çıktıda uyarılır (K6)", async () => {
      const { d, chosen, chosenText } = await refusedLater();
      expect((await post(`/case-debtors/${d.link}/active-address`, { addressId: chosen })).status).toBeLessThan(300);
      expect(await outputs(d)).toMatchObject({ ...everywhere(chosenText), ...warned("kullanıcının seçtiği"), gate: ["INTEL_ADDRESS_SELECTION_NOT_USABLE"] });
    });

    it("belge ve UYAP uçlarının yanıtı uyarıyı taşır: JSON'da metin, indirmede yalnız kod; uyarısız dosyanın yanıtı değişmez", async () => {
      const { d, chosen } = await refusedLater();
      await post(`/case-debtors/${d.link}/active-address`, { addressId: chosen });
      // UYAP dosyası verilmez; adres uyarısı ret yanıtında da kodla söylenir
      const statusOf = (url: string) => (url.startsWith("/uyap/") ? 400 : 200);
      const urls = (caseId: string) => [`/template-engine/takip-talebi/case/${caseId}`, `/uyap/xml/case/${caseId}`, `/uyap/xml/case/${caseId}/download`];
      for (const url of urls(w.c.c4)) {
        const res = await get(url);
        expect([url, res.status, res.headers["x-adres-uyari"]]).toEqual([url, statusOf(url), expect.stringContaining("SELECTION_NOT_USABLE")]);
        expect(res.headers["x-adres-uyari"]).toMatch(/^[A-Z_,]+$/);
        if (res.status === 200) expect(res.body.addressWarnings).toContainEqual(`${d.name}: ${(await outputs(d)).warning}`);
      }
      const clean = await post("/cases", {
        fileNumber: `R04-TEMIZ-${w.suffix}`, type: "GENERAL_EXECUTION", creditors: [{ type: "INDIVIDUAL", name: "Sentetik Alacaklı" }], lawyers: [{ name: `Sentetik${++sequence}`, surname: "Vekil", barNumber: `R04-${sequence}-${w.suffix}` }], caseDebtors: [{ debtorId: (await debtor()).id, role: "ASIL_BORCLU" }],
        dues: [{ type: "EXPENSE", description: "Sentetik masraf", amount: 777.43, dueDate: "2026-01-15", interestAccrualStatus: "NO_INTEREST", noInterestReason: "Sentetik gerekçe" }],
      });
      expect([clean.status, clean.body.message]).toEqual([201, undefined]);
      for (const url of urls(clean.body.id)) {
        const res = await get(url);
        expect([url, res.status, res.headers["x-adres-uyari"], res.body.addressWarnings]).toEqual([url, statusOf(url), undefined, undefined]);
      }
    });

    it("dosya açılışı: adres gönderilmezse sunucu kendi kuralıyla seçer; kullanıcının seçimi ve bilinmeyen kaynak ayrı yazılır", async () => {
      const d = await debtor();
      await address(d.id, { isPrimary: true, ...LEGACY_FOREIGN });
      await address(d.id, { serviceEligibility: "NOT_ELIGIBLE" });
      const [own, chosen] = [await address(d.id), await address(d.id)];
      const open = async (body: object) => {
        const res = await post("/cases", { fileNumber: `R04-AC-${++sequence}-${w.suffix}`, type: "GENERAL_EXECUTION", creditors: [{ type: "INDIVIDUAL", name: "Sentetik Alacaklı" }], lawyers: [{ name: `Sentetik${++sequence}`, surname: "Vekil", barNumber: `R04-${sequence}-${w.suffix}` }], caseDebtors: [{ debtorId: d.id, role: "ASIL_BORCLU", ...body }] });
        expect([res.status, res.body.message]).toEqual([201, undefined]);
        const cd = await db.caseDebtor.findFirstOrThrow({ where: { caseId: res.body.id } });
        return [cd.selectedAddressId, cd.selectedAddressSource];
      };
      expect(await open({})).toEqual([own, "SYSTEM"]);
      expect(await open({ selectedAddressId: chosen, selectedAddressSource: "USER" })).toEqual([chosen, "USER"]);
      expect(await open({ selectedAddressId: chosen })).toEqual([chosen, null]);
    });

    it("R04 öncesi seçim: kaynağı bilinmiyor, adres korunur, bilinmediği söylenir; satır geriye dönük doldurulmaz", async () => {
      const { d, chosen, chosenText } = await refusedLater({}, "bilinmiyor");
      expect(await outputs(d)).toMatchObject({ ...everywhere(chosenText), ...warned("kimin seçtiği kayıtlı değil"), gate: ["INTEL_ADDRESS_SELECTION_SOURCE_UNKNOWN"] });
      expect((await get(`/debtors/case/${w.c.c4}/${d.link}`)).body.selectedAddressSource).toBe("UNKNOWN");
      expect(await link(d.link)).toMatchObject({ selectedAddressId: chosen, selectedAddressSource: null });
    });

    it("sistemin seçtiği yakın adresi: saha teyidi düşünce o da kullanılmaz", async () => {
      const { d, id } = await relatives();
      await visit(d, id, "VERIFIED_PRESENT");
      expect((await reattach(d)).selectedAddressId).toBe(id);
      const own = (await row(await address(d.id))).street;
      await visit(d, id, "VERIFIED_ABSENT");
      expect(await outputs(d)).toMatchObject({ ...everywhere(own), gate: ["INTEL_ADDRESS_SYSTEM_SELECTION_REPLACED"] });
    });

    it("yeni tebligat denemesinde verilen adres kullanıcı seçimidir; verilmezse kaynak değişmez", async () => {
      const d = await debtor();
      await address(d.id, { isPrimary: true });
      const two = await address(d.id);
      await reattach(d);
      const retry = async (body: object) => {
        await db.caseDebtor.update({ where: { id: d.link }, data: { serviceStatus: "RETURNED" } });
        expect((await post(`/debtors/case/${w.c.c4}/${d.link}/service/retry`, body)).status).toBeLessThan(300);
        return (await link(d.link)).selectedAddressSource;
      };
      expect([await retry({}), await retry({ newAddressId: two })]).toEqual(["SYSTEM", "USER"]);
    });

    it("sunucu, borçlu yanıtında kendi kuralıyla seçeceği adresi söyler", async () => {
      const d = await debtor();
      await address(d.id, { isPrimary: true, ...LEGACY_FOREIGN });
      await address(d.id, { serviceEligibility: "NOT_ELIGIBLE" });
      expect((await get(`/debtors/${d.id}`)).body.defaultAddressId).toBeUndefined();
      const own = await address(d.id);
      expect((await get(`/debtors/${d.id}`)).body.defaultAddressId).toBe(own);
    });
  });

  describe("ülke farkı ayrı adrestir", () => {
    const LEGACY_HASH = createHash("sha256").update("SENTETIK ULKE SK 1|ANKARA|TURKIYE").digest("hex");
    const abroad = async (extra: object) => {
      const d = await debtor();
      return { d, id: await address(d.id, { street: "Sentetik Ülke Sk. 1", country: "Almanya", ...extra }) };
    };

    it.each(["NUFUS_ADRES", "AILE"] as const)("eski Türkiye özetini taşıyan yurt dışı satırı yanıtı sonsuz çağrıya sokmaz (%s)", async (queryType) => {
      const { d, id } = await abroad({ addressHash: LEGACY_HASH });
      const res = await answer(d, queryType, "Sentetik Ülke Sk. 1");
      expect(res.status).toBe(200);
      const all = await db.debtorAddress.findMany({ where: { debtorId: d.id }, orderBy: { createdAt: "asc" } });
      expect(all.map((r) => [r.id === id, r.country, r.verified])).toEqual([[true, "Almanya", false], [false, "Türkiye", queryType === "NUFUS_ADRES"]]);
    });

    it("elle ekleme de yurt dışındaki aynı metinli satırı Türkiye'deki adres yerine vermez", async () => {
      const { d, id } = await abroad({ addressHash: LEGACY_HASH });
      const res = await post(`/debtors/${d.id}/addresses`, { addressType: "TEBLIGAT", street: "Sentetik Ülke Sk. 1", city: "Ankara" });
      expect([res.status, res.body.id === id, res.body.country]).toEqual([201, false, "Türkiye"]);
    });
  });

  describe("silinen adresin geçmişi", () => {
    it.each([
      ["adres ucu", (_d: D, id: string) => `/addresses/${id}`],
      ["borçlu listesi ucu", (d: D, id: string) => `/debtors/${d.id}/addresses/${id}`],
    ] as const)("son hâli, kararı ve sileni kalır; görünür dosyası olan okur, başka büro ve kapsam dışı kişi okuyamaz (%s)", async (_label, url) => {
      const { d, id } = await relatives();
      await address(d.id);
      expect((await decide(id, { serviceEligibility: "NOT_ELIGIBLE" })).status).toBe(200);
      const last = await row(id);
      expect((await get(`/debtors/${d.id}/deleted-addresses`)).body).toEqual([]);
      expect((await del(url(d, id))).status).toBe(200);
      const res = await get(`/debtors/${d.id}/deleted-addresses`);
      expect(res.status).toBe(200);
      expect(res.body.map((e: any) => [e.addressId, e.event])).toEqual([[id, "DELETED"], [id, "ELIGIBILITY_DECIDED"]]);
      expect(res.body[0]).toMatchObject({
        street: last.street, city: last.city, country: last.country, verified: false, verifiedAfter: false, actorUserId: w.u.link, actorName: expect.any(String),
        serviceEligibility: "NOT_ELIGIBLE", eligibilityBasis: "Sentetik gerekçe", eligibilityDecidedById: w.u.link, recordedOrigin: expect.stringContaining(ORIGIN),
      });
      expect((await get(`/debtors/${d.id}/deleted-addresses`, w.v.nobody)).status).toBe(404);
      flag.on();
      try {
        expect((await get(`/debtors/${d.id}/deleted-addresses`, w.u.nobody)).status).toBe(404);
        expect((await get(`/debtors/${d.id}/deleted-addresses`)).status).toBe(200);
      } finally {
        flag.off();
      }
    });

    it("geçmiş yazılamazsa adres silinmez; seçili adres silinemez ve geçmişte silinmiş görünmez", async () => {
      const d = await debtor();
      const id = await address(d.id);
      const name = `r04_sil_${id.replace(/\W/g, "")}`;
      await db.$executeRawUnsafe(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."addressId" = '${id}' THEN RAISE EXCEPTION 'sentetik ret'; END IF; RETURN NEW; END $$`);
      await db.$executeRawUnsafe(`CREATE TRIGGER ${name} BEFORE INSERT ON "DebtorAddressHistory" FOR EACH ROW EXECUTE FUNCTION ${name}()`);
      try {
        expect((await del(`/addresses/${id}`)).status).toBe(500);
      } finally {
        await db.$executeRawUnsafe(`DROP TRIGGER ${name} ON "DebtorAddressHistory"`);
        await db.$executeRawUnsafe(`DROP FUNCTION ${name}()`);
      }
      await post(`/case-debtors/${d.link}/active-address`, { addressId: id });
      expect((await del(`/addresses/${id}`)).status).toBe(400);
      expect([(await row(id)).id, (await get(`/debtors/${d.id}/deleted-addresses`)).body]).toEqual([id, []]);
    });
  });

  describe("bildirim zinciri elverişsiz adresi saymaz", () => {
    const chain = async (d: D) => (await get(`/debtors/${d.id}/notification-chain`)).body;

    it("yalnız elverişsiz adres varsa zincir tükenmiştir; süren tebligat varmış gibi yazmaz", async () => {
      const d = await debtor();
      const id = await address(d.id, { isPrimary: true });
      await decide(id, { serviceEligibility: "NOT_ELIGIBLE" });
      const res = await chain(d);
      expect([res.remainingCount, res.notEligibleCount, res.chainStatus]).toEqual([0, 1, "EXHAUSTED"]);
      expect(res.recommendation).toContain("1 adres tebligata elverişsiz kararı nedeniyle sayılmadı");
      expect(res.recommendation).not.toContain("devam ediyor");
    });

    it("seçili adres yokken kalan adres sıradaki adres olarak söylenir; elverişsiz olan sayıya girmez", async () => {
      const d = await debtor();
      await decide(await address(d.id, { type: "MERNIS" }), { serviceEligibility: "NOT_ELIGIBLE" });
      const own = await address(d.id);
      const res = await chain(d);
      expect([res.remainingCount, res.chainStatus, res.addresses.filter((a: any) => a.nextInChain).map((a: any) => a.address.id)]).toEqual([1, "ACTIVE", [own]]);
    });
  });
});
