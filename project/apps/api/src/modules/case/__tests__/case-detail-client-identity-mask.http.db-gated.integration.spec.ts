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
import { CaseService } from "../case.service";
import { CASE_VIEW_SCOPE_FLAG } from "../case-view-scope";

/**
 * F08 K13 (owner kararı: A) — dosya ayrıntısında müvekkilin kimlik / vergi numarası ve IBAN'ı, müvekkil ekranının iç
 * okuma kuralıyla (`presentInternalClient`) aynı biçimde maskelidir. Maske yalnız HTTP yanıtındadır: belge, UYAP ve
 * güncelleme yollarının kullandığı `CaseService.findOne` ham değeri vermeye devam eder.
 *
 * Ölçülen katman: gerçek HTTP (GET /cases/:id, PATCH /cases/:id, GET / PUT /clients/:id) + tek kullanımlık PostgreSQL.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("F08 K13 case detail client mask requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

/** Sentetik değerler; gerçek kişi / hesap değildir. */
const RAW = { tckn: "10000000146", vkn: "1234567890", staleTckn: "20000000046", ibanA: "TR330006100519786457841326", ibanB: "TR320010009999901234567890", note: "K13-IC-NOT" };

describeDb("F08 K13 — dosya ayrıntısında müvekkil kimliği ve IBAN maskesi (HTTP + PostgreSQL)", () => {
  jest.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const T = `test-k13-${suffix}`;
  const originalFlag = process.env[CASE_VIEW_SCOPE_FLAG];
  let db: PrismaService;
  let app: INestApplication;
  let actorId = "";
  let caseId = "";
  let person = "";
  let company = "";

  const http = (method: "get" | "patch" | "put", path: string) =>
    request(app.getHttpServer())[method](path).set("x-test-user-id", actorId);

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

    await db.tenant.create({ data: { id: T, slug: T, name: "Sentetik K13 bürosu" } });
    actorId = (await db.user.create({ data: { tenantId: T, role: "USER", email: `k13-${suffix}@example.test`, name: "Sentetik", surname: "Avukat" } })).id;
    const lawyerId = (await db.lawyer.create({ data: { tenantId: T, userId: actorId, name: "Sentetik", surname: "Avukat", lawyerRank: "LAWYER" } })).id;
    person = (await db.client.create({ data: {
      tenantId: T, type: "INDIVIDUAL", name: "Sentetik Kişi", firstName: "Sentetik", lastName: "Kişi", tckn: RAW.tckn, identityNo: RAW.tckn,
      phone: "+905551112233", email: "k13-kisi@example.test", notes: RAW.note,
      bankAccounts: { create: { bankName: "Sentetik Banka", branchName: "Merkez", iban: RAW.ibanA, accountHolder: "Sentetik Kişi", isPrimary: true } },
    } })).id;
    company = (await db.client.create({ data: {
      tenantId: T, type: "COMPANY", name: "Sentetik Şirket", companyName: "Sentetik Şirket", vkn: RAW.vkn, tckn: RAW.staleTckn, identityNo: RAW.vkn,
      bankAccounts: { create: { bankName: "Sentetik Banka", iban: RAW.ibanB, isPrimary: true } },
    } })).id;
    caseId = (await db.case.create({ data: {
      tenantId: T, fileNumber: `K13-${suffix}`, type: "GENERAL_EXECUTION", clientId: person, createdById: actorId,
      caseClients: { create: [{ clientId: person, role: "ALACAKLI" }, { clientId: company, role: "ORTAK_ALACAKLI" }] },
      lawyers: { create: { lawyerId } },
    } })).id;
  });

  afterAll(async () => {
    if (originalFlag === undefined) delete process.env[CASE_VIEW_SCOPE_FLAG];
    else process.env[CASE_VIEW_SCOPE_FLAG] = originalFlag;
    if (db) {
      await db.auditLog.deleteMany({ where: { tenantId: T } }).catch(() => undefined);
      await db.tenant.deleteMany({ where: { id: T } }).catch(() => undefined);
    }
    await app?.close();
  });

  const expectNoRaw = (body: unknown) => {
    const text = JSON.stringify(body);
    for (const raw of Object.values(RAW)) expect(text).not.toContain(raw);
  };

  it("aynı kullanıcı dosya ayrıntısında ve müvekkil ekranında aynı maskeli kimliği görür; ham değer yanıtta yok", async () => {
    const detail = await http("get", `/cases/${caseId}`);
    expect(detail.status).toBe(200);
    expectNoRaw(detail.body);
    const byId = Object.fromEntries(detail.body.caseClients.map((row: { client: { id: string } }) => [row.client.id, row.client]));
    for (const id of [person, company]) {
      const screen = await http("get", `/clients/${id}`);
      expect(screen.status).toBe(200);
      expect({ tckn: byId[id].tckn, vkn: byId[id].vkn }).toEqual({ tckn: screen.body.data.tckn, vkn: screen.body.data.vkn });
    }
    expect(byId[person].tckn).toBe("100****46");
    expect(byId[company].vkn).toBe("123****90");
    // Birincil müvekkil alanı da aynı kuraldadır; müvekkilin iç notu bu ekrana da verilmez.
    const primary = (await http("get", `/clients/${person}`)).body.data;
    expect(detail.body.client).toMatchObject({ id: person, tckn: primary.tckn, identityNo: primary.identityNo });
    expect(detail.body.client).not.toHaveProperty("notes");
  });

  it("IBAN maskelidir; banka, şube ve hesap sahibi ile telefon / e-posta değişmeden gelir", async () => {
    const { body } = await http("get", `/cases/${caseId}`);
    const row = body.caseClients.find((r: { client: { id: string } }) => r.client.id === person).client;
    expect(row.bankAccounts).toEqual([expect.objectContaining({
      bankName: "Sentetik Banka", branchName: "Merkez", accountHolder: "Sentetik Kişi", isPrimary: true, iban: "TR33****1326",
    })]);
    expect(row).toMatchObject({ phone: "+905551112233", email: "k13-kisi@example.test" });
  });

  it("tanınan alan taşımayan PATCH /cases/:id yanıtı da ham kimlik ve IBAN taşımaz", async () => {
    const res = await http("patch", `/cases/${caseId}`).send({ bilinmeyen: 1 });
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(caseId);
    expectNoRaw(res.body);
  });

  it("sunucu içi okuma (belge, UYAP, takip talebi yolları) ham değeri almaya devam eder", async () => {
    const inner = await app.get(CaseService).findOne(T, caseId);
    const own = inner.caseClients.find((row) => row.client.id === person)?.client;
    expect(inner.client?.tckn).toBe(RAW.tckn);
    expect(own?.tckn).toBe(RAW.tckn);
    expect(own?.bankAccounts[0].iban).toBe(RAW.ibanA);
  });

  it("dosya ayrıntısından alınan maskeli kimlik ya da IBAN müvekkile geri yazılamaz", async () => {
    const { body } = await http("get", `/cases/${caseId}`);
    const shown = body.caseClients.find((r: { client: { id: string } }) => r.client.id === person).client;
    expect(shown.tckn).toContain("****");
    expect((await http("put", `/clients/${person}`).send({ tckn: shown.tckn })).status).toBe(400);
    const account = await db.clientBankAccount.findFirstOrThrow({ where: { clientId: person } });
    const bank = await http("put", `/clients/${person}/bank-accounts/${account.id}`).send({ iban: shown.bankAccounts[0].iban });
    expect(bank.status).toBe(400);
    expect(await db.client.findUniqueOrThrow({ where: { id: person }, select: { tckn: true } })).toEqual({ tckn: RAW.tckn });
    expect((await db.clientBankAccount.findUniqueOrThrow({ where: { id: account.id } })).iban).toBe(RAW.ibanA);
  });
});
