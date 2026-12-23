// CaseModule grafiği `pdf-poppler`'ı yükler; paket Linux'ta yükleme anında process.exit(1) verir.
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in tests");
  },
}));

import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException, ValidationPipe } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { Test } from "@nestjs/testing";
import { randomUUID } from "node:crypto";
import * as request from "supertest";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { StorageModule } from "../../../common/storage/storage.module";
import { PrismaService } from "../../../prisma/prisma.service";
import { JwtAuthGuard } from "../../auth/guards/jwt-auth.guard";
import { ErrorLogModule } from "../../error-log/error-log.module";
import { MetricsRegistryModule } from "../../metrics-registry/metrics-registry.module";
import { CaseModule } from "../case.module";
import { CASE_VIEW_SCOPE_FLAG } from "../case-view-scope";

/**
 * FINAL R01 D05-4 (owner kararı: B, "HEPSİ") — dosya listesinin vekâlet durumu (`hasValidPoa`) bütün alacaklı müvekkilleri
 * okur. Önceden yalnız `Case.clientId`'ye bakılıyordu: ortak alacaklının eksik vekâleti görünmüyor, birincil müvekkili boş
 * dosya da "geçerli" sayılıyordu.
 *
 * Ölçülen katman: gerçek HTTP (CaseModule + CaseController) + tek kullanımlık PostgreSQL. Bütün veri sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("D05-4 case list power of attorney requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("FINAL R01 D05-4 — GET /cases vekâlet durumu: bütün alacaklı müvekkiller (HTTP + PostgreSQL)", () => {
  jest.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const T = `test-d054-${suffix}`;
  const DAY = 86_400_000;
  const originalFlag = process.env[CASE_VIEW_SCOPE_FLAG];
  let db: PrismaService;
  let app: INestApplication;
  let actorId = "";

  const listed = async () => {
    const res = await request(app.getHttpServer()).get("/cases?limit=100").set("x-test-user-id", actorId);
    expect(res.status).toBe(200);
    const rows = res.body.data as Array<{ fileNumber: string; hasValidPoa: boolean }>;
    return Object.fromEntries(rows.map((row) => [row.fileNumber.replace(`-${suffix}`, ""), row.hasValidPoa]));
  };

  beforeAll(async () => {
    delete process.env[CASE_VIEW_SCOPE_FLAG];
    class Identity implements CanActivate {
      async canActivate(context: ExecutionContext) {
        const req = context.switchToHttp().getRequest();
        const user = await db.user.findUnique({ where: { id: String(req.headers["x-test-user-id"] ?? "") } });
        if (!user?.isActive) throw new UnauthorizedException();
        req.user = user;
        return true;
      }
    }
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), StorageModule, ErrorLogModule, MetricsRegistryModule, CaseModule],
    })
      .overrideProvider(PrismaService)
      .useValue(new PrismaService({ datasources: { db: { url: TEST_DB_URL } } }))
      .overrideGuard(JwtAuthGuard)
      .useValue(new Identity())
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    db = app.get(PrismaService);

    await db.tenant.create({ data: { id: T, slug: T, name: "Sentetik D05-4 bürosu" } });
    actorId = (await db.user.create({ data: { tenantId: T, role: "USER", email: `d054-${suffix}@example.test`, name: "Sentetik", surname: "Kullanıcı" } })).id;

    const lawyer = async (name: string) => (await db.lawyer.create({ data: { tenantId: T, name, surname: "D054" } })).id;
    const L = { one: await lawyer("Bir"), two: await lawyer("İki"), outside: await lawyer("Dosya dışı") };

    /** Müvekkil + isteğe bağlı vekâlet kaydı (verilen avukatla). */
    const client = async (key: string, poa?: { lawyerId: string } & Record<string, unknown>) => {
      const { id } = await db.client.create({ data: { tenantId: T, type: "INDIVIDUAL", name: `D054 ${key} ${suffix}` } });
      if (poa) {
        const { lawyerId, ...data } = poa;
        await db.clientPowerOfAttorney.create({ data: { tenantId: T, clientId: id, ...data, lawyers: { create: [{ lawyer: { connect: { id: lawyerId } }, tenant: { connect: { id: T } } }] } } as never });
      }
      return id;
    };
    const C = {
      valid: await client("geçerli", { lawyerId: L.one }),
      validOther: await client("geçerli-ikinci-avukat", { lawyerId: L.two }),
      limited: await client("süreli-geçerli", { lawyerId: L.one, isLimited: true, validUntil: new Date(Date.now() + 5 * DAY) }),
      none: await client("vekâletsiz"),
      expired: await client("süresi-dolmuş", { lawyerId: L.one, isLimited: true, validUntil: new Date(Date.now() - 5 * DAY) }),
      revoked: await client("iptal", { lawyerId: L.one, status: "REVOKED" }),
      passive: await client("pasif", { lawyerId: L.one, isActive: false }),
      outside: await client("dosya-dışı-avukat", { lawyerId: L.outside }),
    };

    const mkCase = async (
      key: string,
      primary: string | null,
      links: Array<[string, "ALACAKLI" | "ORTAK_ALACAKLI" | "MUDAHIL"]>,
      lawyers: string[] = [L.one, L.two],
    ) => {
      const { id } = await db.case.create({ data: { tenantId: T, fileNumber: `${key}-${suffix}`, type: "GENERAL_EXECUTION", clientId: primary } });
      for (const [clientId, role] of links) await db.caseClient.create({ data: { caseId: id, clientId, role } });
      for (const lawyerId of lawyers) await db.caseLawyer.create({ data: { caseId: id, lawyerId } });
    };
    // Çok alacaklı dosyalar
    await mkCase("iki-biri-vekaletsiz", C.valid, [[C.valid, "ALACAKLI"], [C.none, "ORTAK_ALACAKLI"]]);
    await mkCase("iki-birincil-vekaletsiz", C.none, [[C.none, "ALACAKLI"], [C.valid, "ORTAK_ALACAKLI"]]);
    await mkCase("iki-ikisi-gecerli", C.valid, [[C.valid, "ALACAKLI"], [C.validOther, "ORTAK_ALACAKLI"]]);
    await mkCase("iki-ikincisi-suresi-dolmus", C.valid, [[C.valid, "ALACAKLI"], [C.expired, "ORTAK_ALACAKLI"]]);
    await mkCase("iki-ikincisi-sureli-gecerli", C.valid, [[C.valid, "ALACAKLI"], [C.limited, "ORTAK_ALACAKLI"]]);
    await mkCase("bos-birincil-biri-vekaletsiz", null, [[C.valid, "ORTAK_ALACAKLI"], [C.none, "ORTAK_ALACAKLI"]]);
    await mkCase("bos-birincil-tek-vekaletsiz", null, [[C.none, "ORTAK_ALACAKLI"]]);
    await mkCase("bos-birincil-hepsi-gecerli", null, [[C.valid, "ORTAK_ALACAKLI"], [C.validOther, "ORTAK_ALACAKLI"]]);
    // Tek alacaklı dosyalar (bugünkü sonuç korunur)
    await mkCase("tek-gecerli", C.valid, [[C.valid, "ALACAKLI"]]);
    await mkCase("tek-yalniz-birincil-alan", C.valid, []);
    await mkCase("tek-vekaletsiz", C.none, [[C.none, "ALACAKLI"]]);
    await mkCase("tek-suresi-dolmus", C.expired, [[C.expired, "ALACAKLI"]]);
    await mkCase("tek-iptal", C.revoked, [[C.revoked, "ALACAKLI"]]);
    await mkCase("tek-pasif", C.passive, [[C.passive, "ALACAKLI"]]);
    await mkCase("tek-dosya-disi-avukat", C.outside, [[C.outside, "ALACAKLI"]]);
    await mkCase("tek-ucuncu-kisi-vekaletsiz", C.valid, [[C.valid, "ALACAKLI"], [C.none, "MUDAHIL"]]);
    // Alacaklısı ya da avukatı olmayan dosyalar (bugünkü değer korunur)
    await mkCase("avukatsiz-tek", C.none, [[C.none, "ALACAKLI"]], []);
    await mkCase("avukatsiz-iki", C.none, [[C.none, "ALACAKLI"], [C.expired, "ORTAK_ALACAKLI"]], []);
    await mkCase("alacaklisiz", null, []);
    await mkCase("yalniz-ucuncu-kisi", null, [[C.none, "MUDAHIL"]]);
  });

  afterAll(async () => {
    if (originalFlag === undefined) delete process.env[CASE_VIEW_SCOPE_FLAG];
    else process.env[CASE_VIEW_SCOPE_FLAG] = originalFlag;
    if (db) {
      await db.case.deleteMany({ where: { tenantId: T } }).catch(() => undefined);
      await db.client.deleteMany({ where: { tenantId: T } }).catch(() => undefined);
      await db.lawyer.deleteMany({ where: { tenantId: T } }).catch(() => undefined);
      await db.tenant.deleteMany({ where: { id: T } }).catch(() => undefined);
    }
    await app?.close();
  });

  it("iki alacaklıdan biri vekâletsiz ya da vekâleti geçersizse dosya OLUMSUZ; hangisinin birincil olduğu sonucu değiştirmez", async () => {
    const rows = await listed();
    expect(rows).toMatchObject({
      "iki-biri-vekaletsiz": false,
      "iki-birincil-vekaletsiz": false,
      "iki-ikincisi-suresi-dolmus": false,
    });
  });

  it("birincil müvekkil alanı boş dosya kendiliğinden geçerli sayılmaz: ortak alacaklıların hepsi aranır", async () => {
    const rows = await listed();
    expect(rows).toMatchObject({
      "bos-birincil-biri-vekaletsiz": false,
      "bos-birincil-tek-vekaletsiz": false,
      "bos-birincil-hepsi-gecerli": true,
    });
  });

  it("alacaklıların ikisinin de geçerli vekâleti varsa OLUMLU (farklı dosya avukatlarıyla ve süresi dolmamış süreli vekâletle de)", async () => {
    const rows = await listed();
    expect(rows).toMatchObject({ "iki-ikisi-gecerli": true, "iki-ikincisi-sureli-gecerli": true });
  });

  it("tek alacaklı dosyada sonuç bugünküyle aynı; alacaklı olmayan taraf aranmaz", async () => {
    const rows = await listed();
    expect(rows).toMatchObject({
      "tek-gecerli": true,
      "tek-yalniz-birincil-alan": true,
      "tek-vekaletsiz": false,
      "tek-suresi-dolmus": false,
      "tek-iptal": false,
      "tek-pasif": false,
      "tek-dosya-disi-avukat": false,
      "tek-ucuncu-kisi-vekaletsiz": true,
    });
  });

  it("alacaklısı ya da avukatı olmayan dosyada bugünkü değer korunur", async () => {
    const rows = await listed();
    expect(rows).toMatchObject({ "avukatsiz-tek": true, "avukatsiz-iki": true, alacaklisiz: true, "yalniz-ucuncu-kisi": true });
  });

  it("dosya sayısından bağımsız: vekâletler liste başına TEK sorguyla okunur", async () => {
    const many = jest.spyOn(db.clientPowerOfAttorney, "findMany");
    const first = jest.spyOn(db.clientPowerOfAttorney, "findFirst");
    try {
      expect(Object.keys(await listed())).toHaveLength(20);
      expect(many).toHaveBeenCalledTimes(1);
      expect(first).not.toHaveBeenCalled();
    } finally {
      many.mockRestore();
      first.mockRestore();
    }
  });
});
