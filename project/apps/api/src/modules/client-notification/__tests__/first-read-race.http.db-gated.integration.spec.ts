// Modül grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { buildScopeApp, scopeFlag, scopeHttp } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { AddressDiscoveryModule } from "../../address-discovery/address-discovery.module";
import { AuditModule } from "../../audit/audit.module";
import { ClientNotificationModule } from "../client-notification.module";

/**
 * FINAL-R03 Y-21 — satır henüz yokken aynı anda gelen ilk istekler 500 vermez.
 *
 * `GET /client-notifications/overview` büro satırını yoksa oluşturur; tekillik çakışmasında satır yeniden okunur.
 * Adres araştırmasının okuması satır AÇMAZ (FINAL-R04 Y-3); satırı `POST .../research/:caseDebtorId/start` açar ve yarış orada sınanır.
 * Gerçek HTTP + tek kullanımlık PostgreSQL; bütün veri sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("First read race requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("FINAL-R03 Y-21 — satır yokken gelen ilk isteklerde eşzamanlılık (gerçek HTTP + PostgreSQL)", () => {
  jest.setTimeout(120_000);
  const ROUNDS = 5;
  const PARALLEL = 4;
  const flag = scopeFlag();
  const http = scopeHttp(() => app);
  let db: PrismaClient;
  let app: INestApplication;
  const tenants: string[] = [];

  const emptyOffice = async () => {
    const id = `test-y21-${randomUUID().slice(0, 12)}`;
    await db.tenant.create({ data: { id, name: id, slug: id } });
    tenants.push(id);
    const admin = (await db.user.create({ data: { tenantId: id, email: `${id}@example.test`, name: "Sentetik", surname: "Yönetici", role: "ADMIN" } })).id;
    return { id, admin };
  };
  const together = (admin: string, path: string) => Promise.all(Array.from({ length: PARALLEL }, () => http.get(admin, path)));

  beforeAll(async () => {
    flag.off();
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL! } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AuditModule, ClientNotificationModule, AddressDiscoveryModule]);
    app.useLogger(false);
  });

  afterAll(async () => {
    flag.restore();
    await app?.close();
    for (const tenantId of tenants) {
      await db.case.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await db.debtor.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await db.user.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await db.tenant.deleteMany({ where: { id: tenantId } }).catch(() => undefined);
    }
    await db?.$disconnect();
  });

  it("GET /client-notifications/overview: boş büroda eşzamanlı istekler 200 alır, tek büro satırı ve tek havuz başlangıcı kalır", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const { id, admin } = await emptyOffice();
      const answers = await together(admin, "/client-notifications/overview");
      expect(answers.map((res) => res.status)).toEqual(Array(PARALLEL).fill(200));
      expect(await db.office.count({ where: { tenantId: id } })).toBe(1);
      const epochs = await db.officeWorkPoolEpoch.findMany({ where: { tenantId: id }, select: { poolKind: true } });
      expect(epochs.length).toBeGreaterThan(0);
      expect(new Set(epochs.map((epoch) => epoch.poolKind)).size).toBe(epochs.length);
    }
  });

  const caseDebtorWithoutResearch = async (tenantId: string) => {
    const caseId = (await db.case.create({ data: { tenantId, fileNumber: `Y21-${tenantId}`, type: "GENERAL_EXECUTION" } as never })).id;
    const debtorId = (await db.debtor.create({ data: { tenantId, type: "COMPANY", name: "Sentetik Borçlu" } })).id;
    return (await db.caseDebtor.create({ data: { caseId, debtorId } })).id;
  };
  const researchRows = (caseDebtorId: string) => db.addressResearch.findMany({ where: { caseDebtorId }, select: { tenantId: true, status: true } });

  it("GET /address-discovery/research/:caseDebtorId/suggestions: eşzamanlı ilk okumalar 200 ve aynı öneriyi alır, araştırma satırı açılmaz", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const { id, admin } = await emptyOffice();
      const caseDebtorId = await caseDebtorWithoutResearch(id);
      const answers = await together(admin, `/address-discovery/research/${caseDebtorId}/suggestions`);
      expect(answers.map((res) => res.status)).toEqual(Array(PARALLEL).fill(200));
      for (const res of answers) expect(res.body).toEqual(answers[0].body);
      expect(await researchRows(caseDebtorId)).toEqual([]);
    }
  });

  it("POST /address-discovery/research/:caseDebtorId/start: eşzamanlı ilk başlatmalar 500 vermez, tek araştırma satırı kalır", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const { id, admin } = await emptyOffice();
      const caseDebtorId = await caseDebtorWithoutResearch(id);
      const answers = await Promise.all(Array.from({ length: PARALLEL }, () => http.post(admin, `/address-discovery/research/${caseDebtorId}/start`)));
      expect(answers.map((res) => res.status)).toEqual(Array(PARALLEL).fill(201));
      expect(await researchRows(caseDebtorId)).toEqual([{ tenantId: id, status: "IN_PROGRESS" }]);
    }
  });
});
