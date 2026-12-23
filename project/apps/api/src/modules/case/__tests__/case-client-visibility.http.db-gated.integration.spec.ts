// CaseModule grafiği `pdf-poppler`'ı yükler; paket Linux'ta yükleme anında process.exit(1) verir.
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in tests");
  },
}));
jest.mock("../../auth/guards/login-rate-limit.guard", () => ({
  ...jest.requireActual("../../auth/guards/login-rate-limit.guard"),
  PortalLoginRateLimitGuard: class { canActivate() { return true; } },
}));
jest.mock("../../auth/guards/credential-recovery-rate-limit.guard", () => ({
  CredentialRecoveryRateLimitGuard: class { canActivate() { return true; } },
}));

import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException, ValidationPipe } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { JwtService } from "@nestjs/jwt";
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
import { PortalModule } from "../../portal/portal.module";
import { CaseService } from "../case.service";
import { CASE_VIEW_SCOPE_FLAG } from "../case-view-scope";

/**
 * F09 K16 (owner kararı: A) — dosyanın müvekkil portalında görünürlüğü (`Case.showToClient`).
 *  - değiştirme yalnız dosyayı gören VE dosya ekibinde etkin avukat kartı olan ya da büronun ortağı / yöneticisi olan
 *    kullanıcıya açıktır; öteki kullanıcı 403, dosyayı göremeyen 404 alır ve hiçbir satır yazılmaz;
 *  - değişiklik, eski ve yeni değeri taşıyan denetim satırıyla aynı işlemde yazılır;
 *  - gizli dosya portal dosya listesinde ve ayrıntısında yoktur, yayımlanmış mali bildirimi görünür kalır.
 *
 * Ölçülen katman: gerçek HTTP (CaseController + PortalController, gerçek portal oturum kapısı) + tek kullanımlık PostgreSQL.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("F09 K16 client visibility requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("F09 K16 — dosyayı müvekkile göster / gizle (HTTP + PostgreSQL)", () => {
  jest.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const T = `test-k16-${suffix}`;
  const F = `test-k16-yabanci-${suffix}`;
  const original = { flag: process.env[CASE_VIEW_SCOPE_FLAG], secret: process.env.JWT_SECRET };
  const user: Record<string, string> = {};
  let db: PrismaService;
  let app: INestApplication;
  let caseId = "";
  let clientId = "";
  let portalToken = "";
  let disclosureId = "";

  const detail = (who: string) => request(app.getHttpServer()).get(`/cases/${caseId}`).set("x-test-user-id", user[who]);
  const patch = (who: string, payload: object) =>
    request(app.getHttpServer()).patch(`/cases/${caseId}`).set("x-test-user-id", user[who]).send(payload);
  const portal = (path: string) => request(app.getHttpServer()).get(`/portal/${path}`).auth(portalToken, { type: "bearer" });
  const shown = async () => (await db.case.findUniqueOrThrow({ where: { id: caseId }, select: { showToClient: true } })).showToClient;
  const audits = () => db.auditLog.findMany({ where: { tenantId: T, action: "CASE_FLAGS_UPDATE", entityId: caseId }, orderBy: { createdAt: "asc" } });

  beforeAll(async () => {
    delete process.env[CASE_VIEW_SCOPE_FLAG];
    process.env.JWT_SECRET = `sentetik-k16-${randomUUID()}`;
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
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), StorageModule, ErrorLogModule, MetricsRegistryModule, CaseModule, PortalModule],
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

    for (const id of [T, F]) await db.tenant.create({ data: { id, slug: id, name: "Sentetik K16 bürosu" } });
    clientId = (await db.client.create({ data: { tenantId: T, type: "INDIVIDUAL", name: "Sentetik Müvekkil" } })).id;
    caseId = (await db.case.create({ data: { tenantId: T, fileNumber: `K16-${suffix}`, type: "GENERAL_EXECUTION", clientId, showToClient: false } })).id;
    const caseClientId = (await db.caseClient.create({ data: { caseId, clientId, role: "ALACAKLI" } })).id;

    type Card = { rank: "PARTNER" | "MANAGER" | "LAWYER" | "INTERN"; active?: boolean; onCase?: "ASSIGNED" | "INTERN" };
    const mk = async (key: string, card: Card | null, role: "USER" | "ADMIN" | "VIEWER" = "USER", tenantId = T) => {
      user[key] = (await db.user.create({ data: { tenantId, role, email: `k16-${key}-${suffix}@example.test`, name: "Sentetik", surname: key } })).id;
      if (!card) return;
      const lawyer = await db.lawyer.create({ data: { tenantId, userId: user[key], name: "Sentetik", surname: key, lawyerRank: card.rank, isActive: card.active ?? true } });
      if (card.onCase) await db.caseLawyer.create({ data: { caseId, lawyerId: lawyer.id, role: card.onCase } });
    };
    await mk("ekip", { rank: "LAWYER", onCase: "ASSIGNED" });
    await mk("ortak", { rank: "PARTNER" });
    await mk("yonetici", { rank: "MANAGER" });
    await mk("ekipDisi", { rank: "LAWYER" });
    await mk("pasifKart", { rank: "LAWYER", active: false, onCase: "ASSIGNED" });
    await mk("pasifOrtak", { rank: "PARTNER", active: false });
    await mk("stajyer", { rank: "INTERN", onCase: "INTERN" });
    await mk("kartsizAdmin", null, "ADMIN");
    await mk("izleyici", { rank: "PARTNER", onCase: "ASSIGNED" }, "VIEWER");
    await mk("yabanci", { rank: "PARTNER" }, "USER", F);
    await mk("personel", null);
    const staff = await db.staffMember.create({ data: { tenantId: T, userId: user.personel, firstName: "Sentetik", lastName: "Personel", staffType: "SEKRETER" } });
    await db.caseStaff.create({ data: { caseId, staffMemberId: staff.id, roleOnCase: "SEKRETER", canView: true, canEdit: true } });

    // Portal hesabı + yayımlanmış mali bildirim (yayım sonucu doğrudan yazılır; yayın akışının kendi testleri portal modülündedir).
    const portalUser = await db.clientPortalUser.create({ data: { clientId, email: `k16-portal-${suffix}@example.test`, passwordHash: "x", isActive: true } });
    portalToken = app.get(JwtService, { strict: false }).sign({ sub: portalUser.id, clientId, tenantId: T, type: "portal", tokenVersion: 0 }, { secret: process.env.JWT_SECRET });
    const sql = (q: string) => db.$executeRawUnsafe(q);
    const k = `k16-${suffix}`;
    await sql(`INSERT INTO "Collection"("id","tenantId","caseId","amount","currency","type","date","status","idempotencyKey","updatedAt")
      VALUES ('${k}-col','${T}','${caseId}',1000,'TRY','TAHSILAT'::"CollectionType",now(),'CONFIRMED'::"CollectionStatus",'${k}-idem',now())`);
    await sql(`INSERT INTO "CollectionDisposition"("id","tenantId","caseId","collectionId","beneficiaryScope","caseClientId","status","totalAmount","currency","postedAt","createdAt","updatedAt")
      VALUES ('${k}-disp','${T}','${caseId}','${k}-col','SINGLE_CASE_CLIENT'::"CollectionDispositionBeneficiaryScope",'${caseClientId}','POSTED'::"CollectionDispositionStatus",1000,'TRY',now(),now(),now())`);
    await sql(`INSERT INTO "CollectionDispositionLine"("id","dispositionId","type","amount","createdAt")
      VALUES ('${k}-line','${k}-disp','CLIENT_PAYABLE'::"CollectionDispositionLineType",1000,now())`);
    await sql(`INSERT INTO "ClientFinancialDisclosure"("id","tenantId","caseId","caseClientId","collectionDispositionId","currency","createdAt","updatedAt")
      VALUES ('${k}-root','${T}','${caseId}','${caseClientId}','${k}-disp','TRY',now(),now())`);
    disclosureId = `${k}-v1`;
    await sql(`INSERT INTO "ClientFinancialDisclosureVersion"
      ("id","tenantId","disclosureId","version","status","sourceCollectionId","sourceCollectionAmount","sourceCollectionDate","dispositionTotalAmount","dispositionPostedAt",
       "currency","totalCollected","clientNetAmount","snapshotHash","sourceFingerprint","sendIdempotencyKey","officeApprovedById","officeApprovedAt","contentApprovedById","contentApprovedAt",
       "notificationContent","notificationContentHash","approvedRecipientEmail","providerMessageId","providerAcceptedAt","publishedAt","createdAt","updatedAt")
      VALUES ('${disclosureId}','${T}','${k}-root',1,'PUBLISHED'::"ClientFinancialDisclosureStatus",'${k}-col',1000,now(),1000,now(),
       'TRY',1000,1000,'${"e".repeat(64)}','${"f".repeat(64)}','${k}-send','onay-1',now(),'onay-2',now(),
       'Sentetik','${"0".repeat(64)}','k16@example.test','saglayici',now(),now(),now(),now())`);
    await sql(`INSERT INTO "ClientFinancialDisclosureLine"("id","tenantId","disclosureVersionId","type","amount","sourceDispositionLineId","sortOrder","createdAt")
      VALUES ('${k}-fdl','${T}','${disclosureId}','CLIENT_PAYABLE'::"CollectionDispositionLineType",1000,'${k}-line',0,now())`);
    await sql(`UPDATE "ClientFinancialDisclosure" SET "currentVersionId" = '${disclosureId}' WHERE "id" = '${k}-root'`);
  });

  beforeEach(async () => {
    delete process.env[CASE_VIEW_SCOPE_FLAG];
    await db.case.update({ where: { id: caseId }, data: { showToClient: false } });
    await db.auditLog.deleteMany({ where: { tenantId: T } });
  });

  afterAll(async () => {
    if (original.flag === undefined) delete process.env[CASE_VIEW_SCOPE_FLAG];
    else process.env[CASE_VIEW_SCOPE_FLAG] = original.flag;
    if (original.secret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = original.secret;
    if (db) {
      await db.$executeRawUnsafe(`DELETE FROM "ClientFinancialDisclosureLine" WHERE "tenantId" = '${T}'`);
      await db.$executeRawUnsafe(`UPDATE "ClientFinancialDisclosure" SET "currentVersionId" = NULL WHERE "tenantId" = '${T}'`);
      await db.$executeRawUnsafe(`DELETE FROM "ClientFinancialDisclosureVersion" WHERE "tenantId" = '${T}'`);
      await db.$executeRawUnsafe(`DELETE FROM "ClientFinancialDisclosure" WHERE "tenantId" = '${T}'`);
      await db.auditLog.deleteMany({ where: { tenantId: { in: [T, F] } } }).catch(() => undefined);
      await db.tenant.deleteMany({ where: { id: { in: [T, F] } } }).catch(() => undefined);
    }
    await app?.close();
  });

  it.each(["ekip", "ortak", "yonetici"])("%s: ayrıntı değiştirme iznini bildirir; göster ve gizle kaydedilir, denetim eski ve yeni değeri taşır", async (who) => {
    expect((await detail(who)).body).toMatchObject({ showToClient: false, canChangeClientVisibility: true });
    expect((await patch(who, { showToClient: true })).status).toBe(200);
    expect(await shown()).toBe(true);
    expect((await patch(who, { showToClient: false })).status).toBe(200);
    expect(await shown()).toBe(false);
    expect((await audits()).map((a) => ({ by: a.userId, old: a.oldValues, new: a.newValues }))).toEqual([
      { by: user[who], old: { showToClient: false }, new: { showToClient: true } },
      { by: user[who], old: { showToClient: true }, new: { showToClient: false } },
    ]);
  });

  it.each(["ekipDisi", "pasifKart", "pasifOrtak", "stajyer", "kartsizAdmin", "personel", "izleyici"])(
    "%s dosyayı görse de değiştiremez: 403, hiçbir alan ve denetim satırı yazılmaz; ayrıntı izin bildirmez",
    async (who) => {
      const seen = await detail(who);
      expect(seen.status).toBe(200);
      expect(seen.body.canChangeClientVisibility).toBe(false);
      // Aynı istekteki öteki alan da yazılmaz.
      expect((await patch(who, { showToClient: true, notes: "K16 yazılmamalı" })).status).toBe(403);
      expect(await db.case.findUniqueOrThrow({ where: { id: caseId }, select: { showToClient: true, notes: true } })).toEqual({ showToClient: false, notes: null });
      expect(await audits()).toHaveLength(0);
    },
  );

  it("dosya kapsamı dışındaki kullanıcı ve başka büro 404 alır; hiçbir satır yazılmaz", async () => {
    process.env[CASE_VIEW_SCOPE_FLAG] = "true";
    // Ortak bile olsa dosyayı göremeyen değiştiremez.
    for (const who of ["ekipDisi", "ortak", "yabanci"]) {
      expect((await detail(who)).status).toBe(404);
      expect((await patch(who, { showToClient: true })).status).toBe(404);
    }
    expect((await patch("ekip", { showToClient: true })).status).toBe(200);
    delete process.env[CASE_VIEW_SCOPE_FLAG];
    expect((await patch("yabanci", { showToClient: false })).status).toBe(404);
    expect(await shown()).toBe(true);
    expect(await audits()).toHaveLength(1);
  });

  it("aktör kimliği taşımayan iç çağrı görünürlüğü değiştiremez; mantıksal olmayan değer 400", async () => {
    await expect(app.get(CaseService).patchFlags(T, caseId, { showToClient: true } as never)).rejects.toMatchObject({ status: 403 });
    for (const value of ["true", 1, null]) expect((await patch("ekip", { showToClient: value })).status).toBe(400);
    expect(await shown()).toBe(false);
  });

  it("değişmeyen değer yeni denetim satırı üretmez; öteki alanların yazımı bugünkü gibidir", async () => {
    expect((await patch("ekip", { showToClient: false })).status).toBe(200);
    expect(await audits()).toHaveLength(0);
    expect((await patch("ekipDisi", { notes: "K16 not" })).status).toBe(200);
    expect((await audits()).map((a) => a.newValues)).toEqual([{ notes: "K16 not" }]);
    await db.case.update({ where: { id: caseId }, data: { notes: null } });
  });

  it("denetim satırı yazılamazsa görünürlük de değişmez", async () => {
    const spy = jest.spyOn((app.get(CaseService) as never as { auditService: { logInTransaction: () => Promise<void> } }).auditService, "logInTransaction")
      .mockRejectedValueOnce(new Error("sentetik denetim hatası"));
    try {
      expect((await patch("ekip", { showToClient: true })).status).toBe(500);
    } finally {
      spy.mockRestore();
    }
    expect(await shown()).toBe(false);
  });

  it("dosyayı ekip satırlarından önce kilitleyen işlemle (hukuki sorumlu değişikliği) karşılıklı kilitlenmez", async () => {
    let pending!: Promise<{ status: number }>;
    await db.$transaction(async (tx) => {
      const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      await tx.$queryRaw`SELECT "id" FROM "Case" WHERE "id" = ${caseId} FOR UPDATE`;
      pending = patch("ekip", { showToClient: true }).then((res) => res);
      let waiting = 0;
      for (let i = 0; i < 100 && waiting === 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        [{ waiting }] = await db.$queryRaw<{ waiting: number }[]>`
          SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
      }
      expect(waiting).toBeGreaterThan(0); // istek dosya kilidini bekliyor
      await tx.$queryRaw`SELECT "id" FROM "CaseLawyer" WHERE "caseId" = ${caseId} FOR UPDATE`;
    }, { timeout: 15_000 });
    expect((await pending).status).toBe(200);
    expect(await shown()).toBe(true);
  });

  it("gizli dosya portal listesinde ve ayrıntısında yoktur, yayımlanmış mali bildirimi görünür; gösterilince liste dosyayı taşır", async () => {
    const listed = async () => (await portal("cases").expect(200)).body.map((c: { id: string }) => c.id);
    const disclosed = async () => (await portal("financial-disclosures").expect(200)).body.items.map((i: { disclosureId: string }) => i.disclosureId);
    expect(await listed()).toEqual([]);
    await portal(`cases/${caseId}`).expect(404);
    expect(await disclosed()).toEqual([disclosureId]);

    expect((await patch("ekip", { showToClient: true })).status).toBe(200);
    expect(await listed()).toEqual([caseId]);
    await portal(`cases/${caseId}`).expect(200);
    expect(await disclosed()).toEqual([disclosureId]);
  });
});
