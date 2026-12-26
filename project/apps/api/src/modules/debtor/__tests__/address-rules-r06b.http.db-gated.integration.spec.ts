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
      await put(`/addresses/${id}/eligibility`, { expectedUpdatedAt: (await row(id)).updatedAt.toISOString(), basis: "Sentetik", serviceEligibility: "NOT_ELIGIBLE" });
      const chain = (await get(`/debtors/${d.id}/notification-chain`)).body;
      expect(chain.chainStatus).toBe("EXHAUSTED");
      expect(chain.recommendation).toBe("Adresler tükendi; sonraki tebligat yolunu avukat belirlesin. 1 adres tebligata elverişsiz kararı nedeniyle sayılmadı.");
    });
  });
});
