import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { ScopeWorld, buildScopeApp, createScopeWorld, scopeHttp } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { AddressDiscoveryModule } from "../address-discovery.module";

/**
 * FINAL R04 Y-3 — adres araştırması durumunu ve önerilerini OKUMAK satır yazmaz; araştırma satırını yalnız yazma ucu (`start`) açar.
 * Gerçek HTTP + tek kullanımlık PostgreSQL. Veri sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Address research read without write requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("Y-3 — adres araştırması okuması yazmaz (HTTP + PostgreSQL)", () => {
  jest.setTimeout(180_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  let cd = "";
  const http = scopeHttp(() => app);
  const rows = () => db.addressResearch.findMany({ where: { caseDebtorId: cd } });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AddressDiscoveryModule]);
    w = await createScopeWorld(db, "adrarast");
    const debtor = await db.debtor.create({ data: { tenantId: w.tA, type: "INDIVIDUAL", name: "Sentetik Borçlu" } as never });
    cd = (await db.caseDebtor.create({ data: { caseId: w.c.c4, debtorId: debtor.id } as never })).id;
  });
  afterAll(async () => {
    await app?.close();
    await w?.cleanup();
    await db?.$disconnect();
  });

  it("durum ve öneri okumaları (salt okuma rolü dahil) satır açmaz; yanıt başlamamış araştırmayı gösterir", async () => {
    for (const actor of [w.u.link, w.u.viewer]) {
      const status = await http.get(actor, `/address-discovery/research/${cd}`);
      expect([status.status, status.body]).toMatchObject([200, {
        id: null, caseDebtorId: cd, status: "NOT_STARTED", clientInfoRequested: false, uyapQueriesCompleted: false, crossFileChecked: false,
        institutionLettersSent: false, totalAddressesFound: 0, failedNotifications: 0, startedAt: null, completedAt: null,
      }]);
      const suggestions = await http.get(actor, `/address-discovery/research/${cd}/suggestions`);
      expect([suggestions.status, suggestions.body.length > 0]).toEqual([200, true]);
      expect(await rows()).toEqual([]);
    }
  });

  it("aynı anda gelen okumalar da satır açmaz", async () => {
    const all = await Promise.all(Array.from({ length: 6 }, () => http.get(w.u.link, `/address-discovery/research/${cd}`)));
    expect(all.map((r) => r.status)).toEqual(Array(6).fill(200));
    expect(await rows()).toEqual([]);
  });

  it("başlatma satırı açar; sonraki okuma o satırı döner ve değiştirmez", async () => {
    expect((await http.post(w.u.link, `/address-discovery/research/${cd}/start`)).status).toBe(201);
    const [row] = await rows();
    expect(row.status).toBe("IN_PROGRESS");
    const read = await http.get(w.u.link, `/address-discovery/research/${cd}`);
    expect([read.body.id, read.body.status]).toEqual([row.id, "IN_PROGRESS"]);
    expect(await rows()).toEqual([row]);
  });
});
