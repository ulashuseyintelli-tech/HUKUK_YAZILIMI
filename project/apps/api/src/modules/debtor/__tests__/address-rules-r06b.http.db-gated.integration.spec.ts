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
import { AuditModule } from "../../audit/audit.module";
import { CaseModule } from "../../case/case.module";
import { TebligatModule } from "../../tebligat/tebligat.module";
import { deleteDebtorAddress } from "../address-edit";
import { DebtorModule } from "../debtor.module";

/** FINAL R06b S21 / S22 — adres kararı ve seçimi kuralları. Gerçek HTTP + tek kullanımlık PostgreSQL; bütün veri sentetiktir. */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Address rules (R06b) require TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("FINAL R06b — adres kuralları (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(180_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  const http = scopeHttp(() => app);
  const post = (path: string, body: object, user: string = w.u.link) => http.post(user, path, body);
  const get = (path: string, user: string = w.u.link) => http.get(user, path);
  const put = (path: string, body: object, user: string = w.u.link) => request(app.getHttpServer()).put(path).set("x-test-user-id", user).send(body);

  let sequence = 0;
  const debtor = async (type: DebtorType = "INDIVIDUAL", caseId = w.c.c4) => {
    const id = (await db.debtor.create({ data: { tenantId: w.tA, type, name: `Sentetik R06b ${++sequence}-${w.suffix}` } as never })).id;
    const link = (await db.caseDebtor.create({ data: { caseId, debtorId: id } as never })).id;
    return { id, link };
  };
  const address = async (debtorId: string, extra: object = {}) =>
    (await db.debtorAddress.create({ data: { debtorId, street: `Sentetik Sk. ${++sequence}`, city: "Ankara", type: "DECLARED", source: "CLIENT", ...extra } as never })).id;
  const row = (id: string) => db.debtorAddress.findUniqueOrThrow({ where: { id } });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AuditModule, DebtorModule, CaseModule, TebligatModule]);
    w = await createScopeWorld(db, "adresr06b");
    flag.off();
  });
  afterAll(async () => {
    flag.restore();
    await app?.close();
    await w?.cleanup(async (tenants) => {
      const where = { tenantId: { in: tenants } };
      const ofDebtor = { debtor: where };
      await db.debtorCrossCaseNotification.deleteMany({ where });
      await db.taskHistoryEvent.deleteMany({ where });
      await db.task.deleteMany({ where });
      await db.tebligat.deleteMany({ where });
      await db.caseDebtor.deleteMany({ where: ofDebtor });
      await db.debtorAddress.deleteMany({ where: ofDebtor });
      await db.debtor.deleteMany({ where });
    });
    await db?.$disconnect();
  });

  describe("S21 K5 — adresler tükendiğinde ilan / TK 35 yazılmaz", () => {
    it.each([
      ["COMPANY", "Adresler tükendi. Önce elektronik tebligat değerlendirilsin; yapılamıyorsa TK 35 incelemesini görevli avukat yapsın."], // soru 25/B
      ["INDIVIDUAL", "Adresler tükendi; sonraki tebligat yolunu avukat belirlesin."],
    ] as const)("%s: öneri ve zincir, sonraki yolu avukatın belirleyeceğini söyler", async (type, text) => {
      const d = await debtor(type);
      const id = await address(d.id, { type: type === "COMPANY" ? "LEGAL_CENTER" : "DECLARED" });
      const { body } = await post(`/addresses/${id}/suggest-next`, { debtorId: d.id, returnReason: "REFUSED" });
      expect([body.shouldAnnounce, body.suggestion]).toEqual([true, text]);
      const chain = (await get(`/debtors/${d.id}/notification-chain`)).body;
      expect(chain.chainStatus).toBe("EXHAUSTED");
      expect(chain.recommendation).toBe(text);
    });
  });

  it("S21 K8 — tereke ve kamu borçlusunda iade sonrası TK 21/2 önerilmez", async () => {
    const suggest = async (type: DebtorType) => {
      const d = await debtor(type);
      const id = await address(d.id, { type: "MERNIS", tk21_2Eligibility: "APPLICABLE", canApply21_2: true, eligibilityDecidedAt: new Date("2026-07-01") });
      const { body } = await post(`/addresses/${id}/suggest-next`, { debtorId: d.id, returnReason: "MOVED" });
      return [body.canApplyTK21_2, body.suggestion.includes("TK 21/2")];
    };
    expect(await suggest("INDIVIDUAL")).toEqual([true, true]);
    for (const type of ["ESTATE", "PUBLIC_INSTITUTION"] as const) expect(await suggest(type)).toEqual([false, false]);
  });

  describe("S21 K2 — tebligat elverişliliği / TK 21/2 kararını borçlunun dosyasında görevli avukat kaydeder", () => {
    const decide = async (id: string, user: string) =>
      put(`/addresses/${id}/eligibility`, { expectedUpdatedAt: (await row(id)).updatedAt.toISOString(), basis: "Sentetik gerekçe", tk21_2Eligibility: "APPLICABLE" }, user);
    const lawyerUser = async (rank: "LAWYER" | "INTERN", role: "ASSIGNED" | "ASSISTANT", isActive = true) => {
      const key = `r06b-${++sequence}-${w.suffix}`;
      const user = await db.user.create({ data: { tenantId: w.tA, email: `${key}@example.test`, name: key, surname: "P3" } });
      const lawyer = await db.lawyer.create({ data: { tenantId: w.tA, userId: user.id, name: "Av", surname: key, lawyerRank: rank, isActive } });
      await db.caseLawyer.create({ data: { caseId: w.c.c4, lawyerId: lawyer.id, role } });
      return user.id;
    };
    const cases: Array<[string, () => string | Promise<string>, "c1" | "c4" | "c5", boolean]> = [
      ["dosyaya atanmış avukat", () => w.u.link, "c4", true],
      ["dosya sorumlusu avukat", () => w.u.resp, "c1", true],
      ["başka dosyanın avukatı", () => w.u.resp, "c4", false],
      ["dosyada görevli personel", () => w.u.staff, "c5", false],
      ["avukat olmayan yönetici", () => w.u.admin, "c4", false],
      ["dosyadaki yardımcı rolü", () => lawyerUser("LAWYER", "ASSISTANT"), "c4", false],
      ["dosyadaki stajyer", () => lawyerUser("INTERN", "ASSIGNED"), "c4", false],
      ["pasif avukat", () => lawyerUser("LAWYER", "ASSIGNED", false), "c4", false],
    ];
    it.each(cases)("%s", async (_label, actor, caseKey, allowed) => {
      const d = await debtor("INDIVIDUAL", w.c[caseKey]);
      const id = await address(d.id, { type: "MERNIS", canApply21_2: true });
      const before = await row(id);
      const user = await actor();
      expect((await get(`/addresses/${id}/eligibility`, user)).body.canDecide).toBe(allowed); // karar penceresi düğmeyi buna göre gösterir
      const res = await decide(id, user);
      expect(res.status).toBe(allowed ? 200 : 403);
      if (allowed) return expect(await row(id)).toMatchObject({ tk21_2Eligibility: "APPLICABLE", eligibilityDecidedById: user });
      expect(res.body.message).toBe("Bu kararı yalnız borçlunun dosyasında görevli avukat kaydedebilir.");
      expect([await row(id), await db.debtorAddressHistory.count({ where: { addressId: id } })]).toEqual([before, 0]);
    });

    it("başka büronun kullanıcısı adresi hiç bulamaz", async () => {
      const id = await address((await debtor()).id);
      expect((await get(`/addresses/${id}/eligibility`, w.v.nobody)).status).toBe(404);
      expect((await decide(id, w.v.nobody)).status).toBe(404);
    });
  });

  describe("S22 — eski metne dönen adres önceki kararı canlandırmaz", () => {
    const decide = async (id: string, basis: string, tk21_2Eligibility = "APPLICABLE") =>
      put(`/addresses/${id}/eligibility`, { expectedUpdatedAt: (await row(id)).updatedAt.toISOString(), basis, tk21_2Eligibility });
    const edit = async (id: string, street: string) => expect((await put(`/addresses/${id}`, { street })).status).toBe(200);
    const previous = async (id: string) => (await get(`/addresses/${id}/eligibility`)).body.previousDecision;

    it("karar satırda boş kalır; geçmiş gerekçe gösterilir, yeni karar verilince kalkar", async () => {
      const d = await debtor();
      const id = await address(d.id, { type: "MERNIS", canApply21_2: true });
      const { street } = await row(id);
      expect(await previous(id)).toBeUndefined();
      expect((await decide(id, "İlk değerlendirme")).status).toBe(200);
      expect(await previous(id)).toBeUndefined(); // geçerli karar varken önceki aranmaz
      await edit(id, `${street} Yeni`);
      expect(await previous(id)).toBeUndefined(); // başka metnin kararı gösterilmez
      await edit(id, street);
      expect(await row(id)).toMatchObject({ tk21_2Eligibility: null, serviceEligibility: null, eligibilityBasis: null, eligibilityDecidedAt: null });
      expect(await previous(id)).toEqual({ serviceEligibility: null, tk21_2Eligibility: "APPLICABLE", basis: "İlk değerlendirme", decidedAt: expect.any(String) });
      expect((await decide(id, "Yeniden değerlendirme", "NOT_APPLICABLE")).status).toBe(200);
      expect(await previous(id)).toBeUndefined();
      await edit(id, `${street} Yeni`);
      await edit(id, street);
      expect(await previous(id)).toMatchObject({ tk21_2Eligibility: "NOT_APPLICABLE", basis: "Yeniden değerlendirme" }); // en son karar
    });

    it("silinip aynı metinle yeniden eklenen adreste de geçmiş gerekçe görünür; başka borçlunun kararı görünmez", async () => {
      const d = await debtor();
      const id = await address(d.id, { type: "MERNIS", canApply21_2: true });
      const { street } = await row(id);
      await decide(id, "Silinen adresin gerekçesi");
      await deleteDebtorAddress(db as never, w.tA, id, w.u.link);
      const again = await address(d.id, { type: "MERNIS", canApply21_2: true, street });
      expect(await previous(again)).toMatchObject({ basis: "Silinen adresin gerekçesi" });
      const other = await address((await debtor()).id, { type: "MERNIS", canApply21_2: true, street });
      expect(await previous(other)).toBeUndefined();
    });
  });

  describe("S21 K6 — borçluya ait sayılmayan adres gerekçe ve dayanakla seçilir", () => {
    const FOREIGN = { source: "UYAP", verifiedSource: "Borçluya ait sayılmayan yanıt: aile üyelerinin adresi (UYAP 13 - sentetik)" };
    const GIVEN = { addressReason: " Borçlu bu adreste oturuyor ", addressBasis: " Sentetik kolluk araştırması " };
    const REFUSED = "Bu adres borçluya ait sayılmıyor. Kullanmak için gerekçe ve dayanak yazın.";
    const open = (d: { id: string }, body: object) =>
      post("/cases", { fileNumber: `R06B-${++sequence}-${w.suffix}`, type: "GENERAL_EXECUTION", creditors: [{ type: "INDIVIDUAL", name: "Sentetik Alacaklı" }], lawyers: [{ name: `Sentetik${++sequence}`, surname: "Vekil", barNumber: `R06B-${sequence}-${w.suffix}` }], caseDebtors: [{ debtorId: d.id, role: "ASIL_BORCLU", ...body }] });
    /** Her giriş: isteği yapar, seçimin yazıldığı dosya borçlusunun kimliğini döner. */
    const entries: Array<[string, (d: { id: string; link: string }, addressId: string, given: object) => Promise<{ res: request.Response; link?: string }>]> = [
      ["aktif adres", async (d, addressId, given) => ({ res: await post(`/case-debtors/${d.link}/active-address`, { addressId, ...given }), link: d.link })],
      ["dosya borçlusu güncelleme", async (d, selectedAddressId, given) => ({ res: await put(`/case-debtors/${d.link}`, { selectedAddressId, ...given }), link: d.link })],
      ["yeni tebligat denemesi", async (d, newAddressId, given) => ({ res: await db.caseDebtor.update({ where: { id: d.link }, data: { serviceStatus: "RETURNED" } }) && await post(`/debtors/case/${w.c.c4}/${d.link}/service/retry`, { newAddressId, ...given }), link: d.link })],
      ["dosyaya borçlu ekleme", async (d, selectedAddressId, given) => {
        await db.caseDebtor.deleteMany({ where: { id: d.link } });
        const res = await post(`/cases/${w.c.c4}/debtors`, { debtorId: d.id, selectedAddressId, selectedAddressSource: "USER", ...given });
        return { res, link: res.body.id };
      }],
      ["dosya açılışı", async (d, selectedAddressId, given) => {
        const res = await open(d, { selectedAddressId, selectedAddressSource: "USER", ...given });
        return { res, link: (await db.caseDebtor.findFirst({ where: { debtorId: d.id, caseId: res.body.id ?? "yok" } }))?.id };
      }],
    ];
    const audits = (entityId: string) => db.auditLog.findMany({ where: { tenantId: w.tA, entityId, action: "FOREIGN_ADDRESS_SELECTED" } });

    it.each(entries)("%s: gerekçesiz ya da dayanaksız reddedilir; ikisi de varsa seçilir ve aynı işlemde kayda geçer", async (_label, act) => {
      const d = await debtor();
      const id = await address(d.id, FOREIGN);
      for (const missing of [{}, { addressReason: "Yalnız gerekçe" }, { addressReason: "Gerekçe", addressBasis: "  " }]) {
        const { res } = await act(d, id, missing);
        expect([res.status, res.body.message]).toEqual([400, REFUSED]);
      }
      expect(await db.caseDebtor.count({ where: { selectedAddressId: id } })).toBe(0);
      const { res, link } = await act(d, id, GIVEN);
      expect([res.status < 300, res.body.message]).toEqual([true, undefined]);
      expect((await db.caseDebtor.findUniqueOrThrow({ where: { id: link } })).selectedAddressId).toBe(id);
      const [audit, ...rest] = await audits(link!);
      expect(rest).toEqual([]);
      expect(audit).toMatchObject({
        entityType: "CASE_DEBTOR", userId: w.u.link,
        metadata: { addressId: id, addressReason: "Borçlu bu adreste oturuyor", addressBasis: "Sentetik kolluk araştırması", origin: "aile üyelerinin adresi" },
      });
    });

    it.each(entries)("%s: borçlunun kendi adresinde gerekçe istenmez", async (_label, act) => {
      const d = await debtor();
      const { res, link } = await act(d, await address(d.id), {});
      expect([res.status < 300, res.body.message]).toEqual([true, undefined]);
      expect(await audits(link!)).toEqual([]);
    });

    it("gerekçe ve dayanak dosya borçlusunun ayrıntısında görünür; aynı adresin geri gönderilmesi yeni gerekçe istemez", async () => {
      const d = await debtor();
      const id = await address(d.id, FOREIGN);
      await post(`/case-debtors/${d.link}/active-address`, { addressId: id, ...GIVEN });
      expect((await put(`/case-debtors/${d.link}`, { selectedAddressId: id, caseNote: "Sentetik" })).status).toBe(200);
      expect((await get(`/debtors/case/${w.c.c4}/${d.link}`)).body.selectedAddressJustification).toMatchObject({ addressReason: "Borçlu bu adreste oturuyor", addressBasis: "Sentetik kolluk araştırması" });
    });

    it("kayıt yazılamazsa seçim de yazılmaz", async () => {
      const d = await debtor();
      const id = await address(d.id, FOREIGN);
      const name = `r06b_ret_${d.link.replace(/\W/g, "")}`;
      await db.$executeRawUnsafe(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."entityId" = '${d.link}' THEN RAISE EXCEPTION 'sentetik ret'; END IF; RETURN NEW; END $$`);
      await db.$executeRawUnsafe(`CREATE TRIGGER ${name} BEFORE INSERT ON "AuditLog" FOR EACH ROW EXECUTE FUNCTION ${name}()`);
      try {
        expect((await post(`/case-debtors/${d.link}/active-address`, { addressId: id, ...GIVEN })).status).toBe(500);
      } finally {
        await db.$executeRawUnsafe(`DROP TRIGGER ${name} ON "AuditLog"`);
        await db.$executeRawUnsafe(`DROP FUNCTION ${name}()`);
      }
      expect((await db.caseDebtor.findUniqueOrThrow({ where: { id: d.link } })).selectedAddressId).toBeNull();
    });

    describe("tebligat oluşturma", () => {
      const send = (d: { link: string }, extra: object) =>
        post("/tebligat", { caseId: w.c.c4, caseDebtorId: d.link, tebligatType: "ODEME_EMRI", addressType: "BILINEN", addressText: "Sentetik Başka Metin 1, Ankara", recipientName: "Sentetik Borçlu", channel: "PTT", ...extra });
      const text = async (id: string) => `${(await row(id)).street}, Ankara`;

      it.each([
        ["adrese bağlı", async (id: string) => ({ addressId: id })],
        ["yalnız adres metniyle", async (id: string) => ({ addressText: await text(id) })],
      ])("%s: gerekçe ve dayanak ister, tebligatla birlikte kayda geçer", async (_label, target) => {
        const d = await debtor();
        const id = await address(d.id, FOREIGN);
        const refused = await send(d, await target(id));
        expect([refused.status, refused.body.message]).toEqual([400, REFUSED]);
        expect(await db.tebligat.count({ where: { caseDebtorId: d.link } })).toBe(0);
        const res = await send(d, { ...(await target(id)), ...GIVEN });
        expect([res.status, res.body.message]).toEqual([201, undefined]);
        expect(await audits(res.body.id)).toMatchObject([{ entityType: "TEBLIGAT", userId: w.u.link, metadata: { addressId: id, addressBasis: "Sentetik kolluk araştırması" } }]);
      });

      it("MERNİS tebligatı yolu da aynı kuralı uygular", async () => {
        const d = await debtor();
        const id = await address(d.id, FOREIGN);
        const first = (await send(d, {})).body.id;
        await db.tebligat.update({ where: { id: first }, data: { nextAction: "MERNIS_TEBLIGAT" } });
        const mernis = async (given: object) => post(`/tebligat/${first}/create-mernis`, { mernisAddress: await text(id), ...given });
        expect((await mernis({})).body.message).toBe(REFUSED);
        const res = await mernis(GIVEN);
        expect([res.status, res.body.message]).toEqual([201, undefined]);
        expect(await audits(res.body.id)).toHaveLength(1);
      });

      it("borçlunun kendi adresinde ve kayıtlı adresle eşleşmeyen metinde gerekçe istenmez", async () => {
        const d = await debtor();
        await address(d.id, FOREIGN);
        const own = await address(d.id);
        for (const extra of [{}, { addressId: own }, { addressText: await text(own) }]) expect((await send(d, extra)).status).toBe(201);
      });
    });
  });
});
