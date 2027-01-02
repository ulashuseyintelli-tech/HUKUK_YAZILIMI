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
import { TebligatModule } from "../../tebligat/tebligat.module";
import { DebtorModule } from "../debtor.module";

/**
 * Owner kararı 27.12.2026, soru 25 (B): özel hukuk tüzel kişisinin merkezine TK 21/2 kapalıdır; önce elektronik tebligat, olmazsa TK 35
 * incelemesi önerilir. Eski elle kararlar "belirlenmedi" görünür, kayıtları değişmez. Gerçek HTTP + tek kullanımlık PostgreSQL; veri
 * sentetiktir. Tebliğ olgusu silinemediği için dünya temizlenmez, adları tekildir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Company TK 21/2 closure (R06g) requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("FINAL R06g soru 25 — tüzel kişide TK 21/2 kapalı (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(180_000);
  const STEP = "Önce elektronik tebligat değerlendirilsin; yapılamıyorsa TK 35 incelemesini görevli avukat yapsın.";
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  const http = scopeHttp(() => app);
  const post = (path: string, body: object) => http.post(w.u.link, path, body);
  const get = (path: string) => http.get(w.u.link, path);
  let sequence = 0;
  const OLD = { tk21_2Eligibility: "APPLICABLE", canApply21_2: true, eligibilityBasis: "Eski elle karar", eligibilityDecidedAt: new Date("2026-06-01") };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AuditModule, DebtorModule, TebligatModule]);
    w = await createScopeWorld(db, "tuzel-r06g");
    flag.off();
  });
  afterAll(async () => {
    flag.restore();
    await app?.close();
    await db?.$disconnect();
  });

  const debtor = async (type: DebtorType = "COMPANY") => {
    const id = (await db.debtor.create({ data: { tenantId: w.tA, type, name: `Sentetik R06g ${++sequence}-${w.suffix}` } })).id;
    return { id, link: (await db.caseDebtor.create({ data: { caseId: w.c.c4, debtorId: id } })).id };
  };
  const address = (debtorId: string, extra: object = {}) =>
    db.debtorAddress.create({ data: { debtorId, street: `Sentetik Merkez Sk. ${++sequence}`, city: "Ankara", type: "LEGAL_CENTER", source: "TICARET_SICILI", ...extra } as never });
  const row = (id: string) => db.debtorAddress.findUniqueOrThrow({ where: { id } });
  const decide = async (id: string, body: object) =>
    request(app.getHttpServer()).put(`/addresses/${id}/eligibility`).set("x-test-user-id", w.u.link)
      .send({ expectedUpdatedAt: (await row(id)).updatedAt.toISOString(), basis: "Sentetik gerekçe", ...body });

  it.each([["merkez", "LEGAL_CENTER", "COMPANY"], ["MERNİS türünde yazılmış", "MERNIS", "COMPANY"], ["gerçek kişide merkez", "LEGAL_CENTER", "INDIVIDUAL"]] as const)(
    "%s adresine 'uygulanabilir' kararı yazılamaz, kayıt değişmez", async (_label, type, debtorType) => {
      const { id } = await address((await debtor(debtorType)).id, { type });
      const before = await row(id);
      const res = await decide(id, { tk21_2Eligibility: "APPLICABLE" });
      expect(res.status).toBe(400);
      expect(res.body.message).toBe(debtorType === "COMPANY" ? `Özel hukuk tüzel kişisine TK 21/2 uygulanmaz. ${STEP}` : "TK 21/2 yalnız MERNİS adresi türünde değerlendirilebilir.");
      expect([await row(id), await db.debtorAddressHistory.count({ where: { addressId: id } })]).toEqual([before, 0]);
    });

  it("gerçek kişinin MERNİS adresinde karar yolu açık kalır; tüzel kişide elverişlilik ve 'uygulanamaz' kararı yazılabilir", async () => {
    const own = await address((await debtor("INDIVIDUAL")).id, { type: "MERNIS" });
    expect((await decide(own.id, { tk21_2Eligibility: "APPLICABLE" })).body.canApply21_2).toBe(true);
    const center = await address((await debtor()).id);
    expect((await decide(center.id, { serviceEligibility: "ELIGIBLE", tk21_2Eligibility: "NOT_APPLICABLE" })).status).toBe(200);
  });

  it.each(["LEGAL_CENTER", "MERNIS"])("eski elle karar (%s): bütün okumalarda belirlenmedi görünür, satır değişmez, uygulama kaydı reddedilir", async (type) => {
    const d = await debtor();
    const { id } = await address(d.id, { type, ...OLD });
    const before = await row(id);
    const shown = { tk21_2Eligibility: "UNDETERMINED", tk21_2Candidate: false, canApply21_2: false, tk21_2Superseded: true };
    const listed = (await get(`/debtors/${d.id}/addresses`)).body;
    expect(listed).toMatchObject([shown]);
    expect((await get(`/debtors/${d.id}`)).body.debtorAddresses).toMatchObject([shown]);
    expect((await get(`/debtors/case/${w.c.c4}/${d.link}`)).body).toMatchObject({ debtorType: "COMPANY", addresses: [shown] });
    expect((await get(`/cases/${w.c.c4}/debtors`)).body.find((r: { id: string }) => r.id === d.link).debtor.debtorAddresses).toMatchObject([shown]);
    const applied = await post(`/addresses/${id}/tk21-2`, { muhtarDeliveryDate: "2026-07-01", doorPostingDate: "2026-07-01", noticeDate: "2026-07-01" });
    expect([applied.status, applied.body.message]).toEqual([400, `Özel hukuk tüzel kişisine TK 21/2 uygulanmaz. ${STEP}`]);
    expect(await row(id)).toEqual(before);
  });

  it("iade ve tükenme önerisi elektronik tebligatı, olmazsa TK 35 incelemesini söyler; gerçek kişide TK 35 önerilmez", async () => {
    const d = await debtor();
    const { id } = await address(d.id, OLD);
    const { body } = await post(`/addresses/${id}/suggest-next`, { debtorId: d.id, returnReason: "MOVED" });
    expect([body.canApplyTK21_2, body.shouldAnnounce, body.suggestion]).toEqual([false, true, `Adresler tükendi. ${STEP}`]);
    expect((await get(`/debtors/${d.id}/notification-chain`)).body.recommendation).toBe(`Adresler tükendi. ${STEP}`);
    const branch = await address(d.id, { type: "BUSINESS_BRANCH" });
    const next = (await post(`/addresses/${id}/suggest-next`, { debtorId: d.id, returnReason: "MOVED" })).body;
    expect(next.nextAddress.id).toBe(branch.id);
    expect(next.suggestion.endsWith(STEP)).toBe(true);
    const person = await debtor("INDIVIDUAL");
    const own = await address(person.id, { type: "DECLARED" });
    expect((await post(`/addresses/${own.id}/suggest-next`, { debtorId: person.id, returnReason: "MOVED" })).body.suggestion).toBe("Adresler tükendi; sonraki tebligat yolunu avukat belirlesin.");
  });

  describe("tebligat sonucu", () => {
    const sent = async (d: { link: string }, a: { id: string; street: string }, addressType: string) =>
      db.tebligat.create({
        data: { tenantId: w.tA, caseId: w.c.c4, caseDebtorId: d.link, tebligatType: "ODEME_EMRI", addressType, addressId: a.id, addressText: `${a.street}, Ankara`, recipientName: "Sentetik Şirket", channel: "PTT", status: "GONDERILDI" } as never,
      });

    it("eski 'uygulanabilir' kararı TK 21/2 rejimi yazdırmaz; inceleme metni doğru yolu söyler", async () => {
      const d = await debtor();
      const t = await sent(d, await address(d.id, OLD), "MERNIS");
      const { body } = await post(`/tebligat/${t.id}/ptt-result`, { pttResult: "MUHTARLIGA_BIRAKILDI", pttResultDate: "2026-07-22", ilanDate: "2026-07-20" });
      expect(body.reviewRequired).toBe(true);
      expect(body.message).toContain(`Özel hukuk tüzel kişisine TK 21/2 uygulanmaz. ${STEP}`);
      expect(await db.tebligat.findUniqueOrThrow({ where: { id: t.id } })).toMatchObject({ tk21Type: null, tebligSayilmaDate: null });
    });

    it("bilinen adresten iadede MERNİS / TK 21/2 yolu önerilmez ve açılmaz; bekleyen işlem listesinde kalır", async () => {
      const d = await debtor();
      const a = await address(d.id);
      const t = await sent(d, a, "BILINEN");
      const { body } = await post(`/tebligat/${t.id}/ptt-result`, { pttResult: "TASINMIS", pttResultDate: "2026-07-22" });
      expect(body.message).toBe(`Bilinen adrese tebligat başarısız oldu. ${STEP}`);
      expect((await db.tebligat.findUniqueOrThrow({ where: { id: t.id } })).nextAction).toBe("ILANEN_TEBLIGAT"); // ekranda "yolu avukat belirlesin"
      const check = (await get(`/tebligat/check-priority/${w.c.c4}?caseDebtorId=${d.link}`)).body;
      expect([check.canUseMernis, check.mustUseBilinen, check.message]).toEqual([false, false, `Bilinen adres başarısız. ${STEP}`]);
      await db.tebligat.update({ where: { id: t.id }, data: { nextAction: "MERNIS_TEBLIGAT" } }); // bu karardan önce yazılmış satır
      const refused = await post(`/tebligat/${t.id}/create-mernis`, { mernisAddress: "Sentetik Mernis Sk. 9, Ankara" });
      expect([refused.status, refused.body.message]).toEqual([400, `Özel hukuk tüzel kişisine TK 21/2 uygulanmaz. ${STEP}`]);
    });
  });
});
