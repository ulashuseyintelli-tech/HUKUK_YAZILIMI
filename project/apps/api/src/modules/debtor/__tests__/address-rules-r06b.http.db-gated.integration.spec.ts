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
    app = await buildScopeApp(() => db, [AuditModule, DebtorModule]);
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
      await db.caseDebtor.deleteMany({ where: ofDebtor });
      await db.debtorAddress.deleteMany({ where: ofDebtor });
      await db.debtor.deleteMany({ where });
    });
    await db?.$disconnect();
  });

  describe("S21 K5 — adresler tükendiğinde ilan / TK 35 önerilmez", () => {
    it.each(["COMPANY", "INDIVIDUAL"] as const)("%s: öneri ve zincir, sonraki yolu avukatın belirleyeceğini söyler", async (type) => {
      const d = await debtor(type);
      const id = await address(d.id, { type: type === "COMPANY" ? "LEGAL_CENTER" : "DECLARED" });
      const { body } = await post(`/addresses/${id}/suggest-next`, { debtorId: d.id, returnReason: "REFUSED" });
      expect([body.shouldAnnounce, body.suggestion]).toEqual([true, "Adresler tükendi; sonraki tebligat yolunu avukat belirlesin."]);
      const chain = (await get(`/debtors/${d.id}/notification-chain`)).body;
      expect(chain.chainStatus).toBe("EXHAUSTED");
      expect(chain.recommendation).toBe("Adresler tükendi; sonraki tebligat yolunu avukat belirlesin.");
    });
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
});
