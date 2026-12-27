// CaseModule zincirinin çektiği pdf-poppler Linux'ta import anında çıkar; bu test PDF dönüştürmez.
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import * as request from "supertest";
import { allowCaseTaskCreate } from "../../../../test/case-task-permission";
import { buildScopeApp, createScopeWorld, scopeFlag, scopeHttp, ScopeWorld } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { AddressDiscoveryModule } from "../../address-discovery/address-discovery.module";
import { CaseModule } from "../../case/case.module";
import { DebtorModule } from "../../debtor/debtor.module";
import { TaskModule } from "../../task/task.module";
import { TebligatModule } from "../tebligat.module";

/**
 * FINAL R04 ADR-3 — dosya borçlusunun satır kilidi öteki yazma yollarıyla karşılıklı beklemez.
 *
 * Aynı dosya ve borçluya yazan bütün uçlar gerçek HTTP ile aynı anda çağrılır: posta sonucu, elle durum, yeni deneme, UYAP sorgusu, adres
 * seçme / düzenleme / silme, dosyaya bağlı görev ve dosya numarası (dosya satırının en geniş kilidi). İstek 5xx dönmez, PostgreSQL
 * kilitlenme sayacı artmaz, geçmişteki her satırın önceki durumu bir önceki satırın sonucudur.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Service status lock (R04) requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("FINAL R04 ADR-3 — borçlu durum kilidi ve öteki yazma yolları (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  const http = scopeHttp(() => app);
  const post = (path: string, body: object = {}) => http.post(w.u.link, path, body);
  const put = (path: string, body: object) => request(app.getHttpServer()).put(path).set("x-test-user-id", w.u.link).send(body);
  const remove = (path: string) => request(app.getHttpServer()).delete(path).set("x-test-user-id", w.u.link);

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [CaseModule, TaskModule, TebligatModule, DebtorModule, AddressDiscoveryModule]);
    w = await createScopeWorld(db, "durumkilit");
    await allowCaseTaskCreate(db, w.tA, ...Object.values(w.u)); // soru 5: burada izin değil, sınanan öteki kural ölçülür
    flag.off();
  });
  afterAll(async () => {
    flag.restore();
    await app?.close();
    await db?.$disconnect(); // olgu kayıtları silinemez (tetikleyici); veri kendi bürosunda kalır
  });

  const deadlocks = async () => {
    await db.$executeRaw`SELECT pg_stat_clear_snapshot()`;
    const [row] = await db.$queryRaw<{ n: number }[]>`SELECT deadlocks::int AS n FROM pg_stat_database WHERE datname = current_database()`;
    return row.n;
  };

  it("on iki yazma yolu aynı anda çağrılır: 5xx yok, kilitlenme yok, geçmiş sıralı", async () => {
    const before = await deadlocks();
    const seen: Record<string, Record<number, number>> = {};
    const failures: string[] = [];
    for (let round = 0; round < 12; round++) {
      const debtorId = (await db.debtor.create({ data: { tenantId: w.tA, type: "INDIVIDUAL", name: `Sentetik Kilit ${round}-${w.suffix}` } as never })).id;
      const [a, b, c] = await Promise.all(
        [1, 2, 3].map(async (n) => (await db.debtorAddress.create({ data: { debtorId, street: `Sentetik Sk. ${n}`, city: "Ankara", type: "DECLARED", source: "CLIENT" } as never })).id),
      );
      const caseDebtorId = (await db.caseDebtor.create({ data: { caseId: w.c.c4, debtorId, selectedAddressId: a, serviceStatus: "RETURNED" } as never })).id; // yeni deneme iade durumundan başlar
      await db.serviceHistory.create({ data: { caseDebtorId, fromStatus: "NOT_STARTED", toStatus: "RETURNED", actionDate: new Date("2026-07-01") } });
      const tebligat = async (addressId: string) =>
        (await db.tebligat.create({ data: { tenantId: w.tA, caseId: w.c.c4, caseDebtorId, addressId, tebligatType: "ODEME_EMRI", addressType: "BILINEN", addressText: "Sentetik", recipientName: "Sentetik", channel: "PTT" } as never })).id;
      const [t1, t2, t3] = [await tebligat(a), await tebligat(b), await tebligat(c)]; // c aynı anda silinir
      const service = `/debtors/case/${w.c.c4}/${caseDebtorId}/service`;
      const calls: Record<string, () => request.Test> = {
        "posta sonucu (muhtar)": () => post(`/tebligat/${t1}/ptt-result`, { pttResult: "MUHTARLIGA_BIRAKILDI", pttResultDate: "2026-07-10", tk21Type: "TK_21_2", ilanDate: "2026-07-10", pttResultNote: "Sentetik gerekçe" }),
        "posta sonucu (iade)": () => post(`/tebligat/${t2}/ptt-result`, { pttResult: "TASINMIS", pttResultDate: "2026-07-12" }),
        "silinen adresin sonucu": () => post(`/tebligat/${t3}/ptt-result`, { pttResult: "TASINMIS", pttResultDate: "2026-07-14" }),
        "aynı tebligata ikinci sonuç": () => post(`/tebligat/${t1}/ptt-result`, { pttResult: "TESLIM_EDILDI", pttResultDate: "2026-07-11", pttResultNote: "Sentetik gerekçe" }),
        "elle durum": () => put(service, { status: "RETURNED", returnedAt: "2026-07-13", returnReason: "MOVED", directEntry: true }),
        "yeni deneme": () => post(`${service}/retry`, { newAddressId: b }),
        "UYAP sorgusu": () => post("/address-discovery/uyap-query", { caseDebtorId, queryType: "NUFUS_ADRES" }),
        "adres seçme": () => post(`/case-debtors/${caseDebtorId}/active-address`, { addressId: b }),
        "adres düzenleme": () => put(`/addresses/${a}`, { postalCode: "06100" }),
        "adres silme": () => remove(`/addresses/${c}`),
        "dosya görevi": () => post("/tasks", { title: `Sentetik görev ${round}`, caseId: w.c.c4 }),
        "dosya numarası": () => put(`/cases/${w.c.c4}`, { fileNumber: `P3-KILIT-${round}-${w.suffix}` }),
      };
      await Promise.all(
        [...Object.entries(calls), ...Object.entries(calls)].map(async ([name, call], index) => {
          await new Promise((resolve) => setTimeout(resolve, (index * round) % 7));
          const res = await call();
          (seen[name] ??= {})[res.status] = (seen[name][res.status] ?? 0) + 1;
          if (res.status >= 500) failures.push(`${name}: ${res.status} ${JSON.stringify(res.body).slice(0, 300)}`);
        }),
      );
      const history = await db.serviceHistory.findMany({ where: { caseDebtorId }, orderBy: { createdAt: "asc" } });
      expect(history.map((row) => row.fromStatus)).toEqual(["NOT_STARTED", ...history.slice(0, -1).map((row) => row.toStatus)]);
      expect((await db.caseDebtor.findUniqueOrThrow({ where: { id: caseDebtorId } })).serviceStatus).toBe(history[history.length - 1].toStatus);
    }
    if (process.env.R04_OLCUM) process.stdout.write(`OLCUM ${JSON.stringify(seen)}\n`);
    expect(failures).toEqual([]);
    // Ölçüm boş değil: her yol en az bir kez gerçekten yazmıştır.
    for (const [name, statuses] of Object.entries(seen)) expect([name, Object.keys(statuses).some((status) => Number(status) < 300)]).toEqual([name, true]);
    await new Promise((resolve) => setTimeout(resolve, 1500)); // sayaç gecikmeli yazılır
    expect((await deadlocks()) - before).toBe(0);
  });
});
