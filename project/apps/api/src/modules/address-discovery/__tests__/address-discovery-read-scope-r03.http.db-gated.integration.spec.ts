// Modül grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import * as request from "supertest";
import { CaseKey, ScopeWorld, buildScopeApp, createScopeWorld, expectHiddenResponse, scopeFlag } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { AuditModule } from "../../audit/audit.module";
import { AddressDiscoveryModule } from "../address-discovery.module";

/**
 * FINAL-R03 F09 Y-19 (adres güven skoru iki okuma ucu) + Y-48 (çapraz dosya adres listesi / araştırma sayacı).
 *
 * Ölçütler:
 *  Y-19: kapsam ayarı açıkken adresin borçlusu okuyana görünen bir dosyada değilse yanıt var olmayan adresle AYNIDIR (404);
 *        dosyayı gören kişi bugünkü yanıtı alır.
 *  Y-48: okuyanın göremediği dosyanın adresi sayaca / öneriye girmez; görünmeyen dosyadaki tebligat "son kullanım" ve
 *        "tebliğ edildi" bilgisine (ve güven skoruna) yansımaz.
 *  Ayar kapalıyken davranış değişmez.
 * Gerçek HTTP + tek kullanımlık PostgreSQL; bütün veri sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Address discovery read scope requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("FINAL-R03 F09 Y-19 / Y-48 — adres araştırması okuma kapsamı (gerçek HTTP + PostgreSQL)", () => {
  jest.setTimeout(120_000);
  const flag = scopeFlag();
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  let serial = 0;

  const get = (actor: string, path: string) => request(app.getHttpServer()).get(`/address-discovery/${path}`).set("x-test-user-id", actor);
  const NOT_FOUND = { statusCode: 404, message: "Adres bulunamadı", error: "Not Found" };

  /** Borçlu + adresi, verilen dosyalara bağlı. `vkn` aynı olan borçlular "aynı kişi" sayılır (sentetik değer). */
  const debtor = async (cases: CaseKey[], vkn?: string) => {
    const n = ++serial;
    const tenantId = cases[0] === "b1" ? w.tB : w.tA;
    const { id } = await db.debtor.create({ data: { tenantId, type: "COMPANY", name: `GIZLI-BORCLU-${n}-${w.suffix}`, vkn } });
    const street = `GIZLI-SOKAK-${n}-${w.suffix}`;
    const addressId = (await db.debtorAddress.create({ data: { debtorId: id, street, city: "Ankara", fullText: `${street} Ankara`, source: "UYAP" } })).id;
    const link = {} as Record<CaseKey, string>;
    for (const k of cases) link[k] = (await db.caseDebtor.create({ data: { caseId: w.c[k], debtorId: id } })).id;
    return { id, addressId, link };
  };
  const service = (caseDebtorId: string, addressId: string, toStatus: "DELIVERED" | "RETURNED", day: string) =>
    db.serviceHistory.create({ data: { caseDebtorId, addressId, toStatus, actionDate: new Date(`${day}T09:00:00Z`) } });
  const vkn = () => String(1_000_000_000 + Math.floor(Math.random() * 8_999_999_999));

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL! } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AuditModule, AddressDiscoveryModule]);
    app.useLogger(false);
    w = await createScopeWorld(db, "adres-okuma");
  });
  beforeEach(() => flag.on());
  afterAll(async () => {
    flag.restore();
    await w?.cleanup(async (tenants) => {
      const where = { tenantId: { in: tenants } };
      await db.addressResearch.deleteMany({ where });
      await db.serviceHistory.deleteMany({ where: { caseDebtor: { case: where } } });
      await db.caseDebtor.deleteMany({ where: { case: where } });
      await db.debtorAddress.deleteMany({ where: { debtor: where } });
      await db.debtor.deleteMany({ where });
    });
    await app?.close();
    await db?.$disconnect();
  });

  describe.each([
    ["güven skoru", (id: string) => `confidence/${id}`, (body: any) => typeof body.score],
    ["güven skoru ayrıntısı", (id: string) => `confidence/${id}/breakdown`, (body: any) => typeof body.total],
  ] as const)("Y-19 %s", (_name, path, shape) => {
    it("kapsam dışı = var olmayan = başka büronun adresi: aynı 404", async () => {
      const outside = await debtor(["c6"]);
      const foreign = await debtor(["b1"]);
      for (const [actor, id] of [
        [w.u.nobody, outside.addressId],
        [w.u.admin, outside.addressId], // yönetici rolü tek başına dosya kapsamı vermez
        [w.u.link, outside.addressId],
        [w.u.noView, outside.addressId],
        [w.u.nobody, w.missing],
        [w.u.allow, foreign.addressId],
      ]) {
        expectHiddenResponse(await get(actor, path(id)), NOT_FOUND, [outside.id, foreign.id, w.suffix]);
      }
    });

    it("dosyayı gören (ilişki ya da büro geneli izin) skoru okur", async () => {
      const inside = await debtor(["c4"]);
      for (const actor of [w.u.link, w.u.allow]) {
        const res = await get(actor, path(inside.addressId));
        expect([res.status, shape(res.body)]).toEqual([200, "number"]);
      }
    });

    it("ayar kapalıyken büro içi okuma bugünkü gibidir; başka büro 404", async () => {
      flag.off();
      expect((await get(w.u.nobody, path((await debtor(["c6"])).addressId))).status).toBe(200);
      expect((await get(w.u.nobody, path((await debtor(["b1"])).addressId))).status).toBe(404);
    });
  });

  it("Y-48: görünmeyen dosyadaki tebligat güven skoruna ve ayrıntısına yansımaz", async () => {
    const both = await debtor(["c4", "c6"]);
    await service(both.link.c6, both.addressId, "DELIVERED", "2026-05-02");
    const seen = async (actor: string) => {
      const detail = (await get(actor, `confidence/${both.addressId}/breakdown`)).body;
      const { score } = (await get(actor, `confidence/${both.addressId}`)).body;
      expect(score).toBe(detail.total);
      return detail.factors.successRate;
    };
    expect(await seen(w.u.link)).toBeNull();
    expect(await seen(w.u.allow)).toBe(1);
    flag.off();
    expect(await seen(w.u.link)).toBe(1);
  });

  it("Y-48: adres listesi son kullanım ve tebliğ bilgisini yalnız görünen dosyadan alır", async () => {
    const no = vkn();
    const own = await debtor(["c4"], no);
    const other = await debtor(["c4", "c6"], no);
    await service(other.link.c4, other.addressId, "RETURNED", "2026-03-02");
    await service(other.link.c6, other.addressId, "DELIVERED", "2026-05-02");
    const list = async (actor: string) => {
      const res = await get(actor, `cross-file/${own.id}/addresses?currentCaseId=${w.c.c1}`).expect(200);
      expect(res.body).toHaveLength(1);
      return [res.body[0].addressId, res.body[0].lastUsedAt, res.body[0].notificationSuccess];
    };
    expect(await list(w.u.link)).toEqual([other.addressId, "2026-03-02T09:00:00.000Z", false]);
    expect(await list(w.u.allow)).toEqual([other.addressId, "2026-05-02T09:00:00.000Z", true]);
    flag.off();
    expect(await list(w.u.link)).toEqual([other.addressId, "2026-05-02T09:00:00.000Z", true]);
  });

  it("Y-48: yalnız görünmeyen dosyada tebligat varsa son kullanım hiç dönmez", async () => {
    const no = vkn();
    const own = await debtor(["c4"], no);
    const other = await debtor(["c4", "c6"], no);
    await service(other.link.c6, other.addressId, "DELIVERED", "2026-05-02");
    const res = await get(w.u.link, `cross-file/${own.id}/addresses?currentCaseId=${w.c.c1}`).expect(200);
    expect(res.body[0].lastUsedAt).toBeUndefined();
    expect(res.body[0].notificationSuccess).toBe(false);
  });

  it("Y-48: araştırma sayacı ve öneri, görünmeyen dosyanın adresini saymaz; gören kişide sayılır", async () => {
    const no = vkn();
    const own = await debtor(["c4"], no);
    await debtor(["c6"], no); // yalnız büro geneli görünümü olan görür
    const read = async (actor: string) => {
      const status = await get(actor, `research/${own.link.c4}`).expect(200);
      const suggestions = await get(actor, `research/${own.link.c4}/suggestions`).expect(200);
      return [status.body.statistics.crossFileAddresses, suggestions.body.some((s: any) => s.action === "CHECK_CROSS_FILE")];
    };
    expect(await read(w.u.link)).toEqual([0, false]);
    expect(await read(w.u.allow)).toEqual([1, true]);
    // Aynı kişi, okuyana görünen İKİNCİ bir dosyada (açık dosyanın kendi adresleri sayılmaz).
    await debtor(["c5"], no);
    await db.caseLawyer.create({ data: { caseId: w.c.c5, lawyerId: w.lawyer.link } });
    expect(await read(w.u.link)).toEqual([1, true]);
    flag.off();
    expect(await read(w.u.link)).toEqual([2, true]);
  });
});
