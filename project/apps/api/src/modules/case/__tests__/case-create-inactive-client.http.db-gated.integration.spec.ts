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
import { ClientInfoRequestService } from "../../address-discovery/client-info-request.service";
import { CASE_HISTORICAL_IMPORT_FLAG } from "../historical-import/case-historical-import";

/**
 * K-EK-17 (owner kararı: 1), dosya açma kolu — pasif müvekkille dosya açılamaz: 409 ve "önce müvekkili etkinleştirin".
 * Dosyaya müvekkil bağlayan tek yazma yolu dosya açılışıdır; var olan dosyanın müvekkil kümesini değiştiren uç yoktur
 * (son test bunu sabitler).
 *
 * Ölçülen katman: gerçek HTTP (POST /cases, POST /cases/historical-import) + tek kullanımlık PostgreSQL. Veri sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("K-EK-17 case opening requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;
const INACTIVE_TCKN = "20000000046";
const ACTIVATE_FIRST = "önce müvekkili etkinleştirin. Etkinleştirme şu anda uygulama ekranlarından yapılamıyor.";

describeDb("K-EK-17 — pasif müvekkille dosya açılışı (HTTP + PostgreSQL)", () => {
  jest.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const T = `test-kek17-${suffix}`;
  const originalFlag = process.env[CASE_HISTORICAL_IMPORT_FLAG];
  let db: PrismaService;
  let app: INestApplication;
  let actorId = "";
  let adminId = "";
  let lawyerId = "";
  let active = "";
  let passive = "";

  beforeAll(async () => {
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

    jest.spyOn(app.get(ClientInfoRequestService, { strict: false }), "sendAutoRequestOnCaseCreate").mockResolvedValue(undefined as never);
    await db.tenant.create({ data: { id: T, slug: T, name: "Sentetik K-EK-17 bürosu" } });
    const user = async (role: "USER" | "ADMIN") =>
      (await db.user.create({ data: { tenantId: T, role, email: `kek17-${role}-${suffix}@example.test`, name: "Sentetik", surname: role } })).id;
    actorId = await user("USER");
    adminId = await user("ADMIN");
    lawyerId = (await db.lawyer.create({ data: { tenantId: T, userId: actorId, name: "Sentetik", surname: "Avukat" } })).id;
    active = (await db.client.create({ data: { tenantId: T, type: "INDIVIDUAL", name: "Etkin Müvekkil" } })).id;
    passive = (await db.client.create({ data: {
      tenantId: T, type: "INDIVIDUAL", name: "Pasif Müvekkil", tckn: INACTIVE_TCKN, identityNo: INACTIVE_TCKN, isActive: false,
    } })).id;
    // Aktör pasif müvekkili eski bir dosyadan görür (satır içi kimlik eşleşmesinde "pasif" bilgisi kapsam ister).
    await db.case.create({ data: {
      tenantId: T, fileNumber: `KEK17-ESKI-${suffix}`, type: "GENERAL_EXECUTION", clientId: passive,
      caseClients: { create: { clientId: passive, role: "ALACAKLI" } }, lawyers: { create: { lawyerId } },
    } });
  });

  afterAll(async () => {
    if (originalFlag === undefined) delete process.env[CASE_HISTORICAL_IMPORT_FLAG];
    else process.env[CASE_HISTORICAL_IMPORT_FLAG] = originalFlag;
    if (db) {
      await db.auditLog.deleteMany({ where: { tenantId: T } }).catch(() => undefined);
      await db.tenant.deleteMany({ where: { id: T } }).catch(() => undefined);
    }
    await app?.close();
  });

  const body = (tag: string, creditors: object[]) => ({
    fileNumber: `KEK17-${tag}-${suffix}`,
    type: "GENERAL_EXECUTION",
    creditors,
    lawyers: [{ id: lawyerId, name: "Sentetik", surname: "Avukat" }],
  });
  const linked = (id: string) => ({ id, type: "INDIVIDUAL", name: "Kayıtlı Müvekkil" });
  const open = (payload: object, userId = actorId) => request(app.getHttpServer()).post("/cases").set("x-test-user-id", userId).send(payload);
  const rows = async () => ({
    cases: await db.case.count({ where: { tenantId: T } }),
    links: await db.caseClient.count({ where: { case: { tenantId: T } } }),
    clients: await db.client.count({ where: { tenantId: T } }),
    audits: await db.auditLog.count({ where: { tenantId: T, action: "CREATE", entityType: "CASE" } }),
  });
  const expectRefused = async (send: () => request.Test) => {
    const before = await rows();
    const res = await send();
    expect(res.status).toBe(409);
    expect(res.body.message).toContain(ACTIVATE_FIRST);
    expect(await rows()).toEqual(before);
    expect((await db.client.findUniqueOrThrow({ where: { id: passive } })).isActive).toBe(false);
    return res;
  };

  it("kayıtlı pasif müvekkil seçilirse 409; dosya, müvekkil bağı ve denetim satırı oluşmaz", async () => {
    const res = await expectRefused(() => open(body("TEK", [linked(passive)])));
    expect(res.body.code).toBe("CASE_CLIENT_INACTIVE");
  });

  it("ortak alacaklı pasifse de 409; aynı istekteki yeni müvekkil kaydı da geri alınır", async () => {
    await expectRefused(() => open(body("ORTAK", [linked(active), linked(passive)])));
    await expectRefused(() => open(body("YENI", [{ type: "INDIVIDUAL", name: "Yeni Sentetik" }, linked(passive)])));
  });

  it("kimlik numarasıyla bulunan pasif müvekkilde de ileti ne yapılacağını söyler", async () => {
    const res = await expectRefused(() => open(body("KIMLIK", [{ type: "INDIVIDUAL", name: "Pasif Müvekkil", identityNo: INACTIVE_TCKN }])));
    expect(res.body.code).toBe("DUPLICATE_IDENTITY_INACTIVE");
    expect(JSON.stringify(res.body)).not.toContain(INACTIVE_TCKN);
  });

  it("tarihsel aktarım yolu da pasif müvekkili reddeder", async () => {
    process.env[CASE_HISTORICAL_IMPORT_FLAG] = "true";
    await expectRefused(() => request(app.getHttpServer()).post("/cases/historical-import").set("x-test-user-id", adminId)
      .send({ sourceSystem: "MESE", sourceCaseRef: `ref-${suffix}`, case: body("TARIH", [linked(passive)]) }));
  });

  it("dosya açılırken eşzamanlı pasifleştirme önce tamamlanırsa dosya açılmaz", async () => {
    const racing = (await db.client.create({ data: { tenantId: T, type: "INDIVIDUAL", name: "Yarış Müvekkili" } })).id;
    const before = await rows();
    let pending!: Promise<request.Response>;
    await db.$transaction(async (tx) => {
      await tx.client.update({ where: { id: racing }, data: { isActive: false } });
      pending = open(body("YARIS", [linked(racing)])).then((r) => r);
      // Açılış, müvekkil satırının kilidinde beklemeli (pg_stat_activity işlem içinde donar; ayrı bağlantıdan okunur).
      for (let i = 0; i < 100; i++) {
        const [{ n }] = await db.$queryRaw<{ n: bigint }[]>`
          SELECT count(*) AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%"Client"%FOR SHARE%'`;
        if (Number(n) > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error("dosya açılışı müvekkil satırında beklemedi");
    }, { timeout: 20_000 });
    expect((await pending).status).toBe(409);
    expect(await rows()).toEqual(before);
  });

  it("etkinleştirildikten sonra aynı müvekkille dosya açılır; etkin müvekkilin davranışı aynıdır", async () => {
    expect((await open(body("ETKIN", [linked(active)]))).status).toBe(201);
    const later = (await db.client.create({ data: { tenantId: T, type: "INDIVIDUAL", name: "Sonradan Etkin", isActive: false } })).id;
    expect((await open(body("SONRA", [linked(later)]))).status).toBe(409);
    await db.client.update({ where: { id: later }, data: { isActive: true } });
    expect((await open(body("SONRA", [linked(later)]))).status).toBe(201);
  });

  it("var olan dosyaya genel güncellemeyle müvekkil eklenemez (PUT ve PATCH müvekkil kümesine yazmaz)", async () => {
    const target = await db.case.findFirstOrThrow({ where: { tenantId: T, fileNumber: `KEK17-ETKIN-${suffix}` } });
    const send = (method: "put" | "patch", payload: object) =>
      request(app.getHttpServer())[method](`/cases/${target.id}`).set("x-test-user-id", actorId).send(payload);
    for (const payload of [{ clientId: passive }, { creditors: [linked(passive)] }]) {
      expect((await send("put", payload)).status).toBe(400);
      await send("patch", payload);
    }
    expect(await db.caseClient.findMany({ where: { caseId: target.id }, select: { clientId: true } })).toEqual([{ clientId: active }]);
    expect((await db.case.findUniqueOrThrow({ where: { id: target.id } })).clientId).toBe(active);
  });
});
