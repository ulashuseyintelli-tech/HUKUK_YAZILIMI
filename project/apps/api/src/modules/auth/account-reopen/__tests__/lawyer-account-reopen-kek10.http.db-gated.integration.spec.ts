jest.mock("pdf-poppler", () => ({ convert: async () => { throw new Error("Unexpected PDF conversion"); } }));
import { INestApplication, ValidationPipe } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { JwtService } from "@nestjs/jwt";
import { Test } from "@nestjs/testing";
import { Prisma, PrismaClient, UserRole } from "@prisma/client";
import * as bcrypt from "bcrypt";
import { randomUUID } from "node:crypto";
import * as request from "supertest";
import { resolveTestDatabaseUrl } from "../../../../../test/test-db-env";
import * as boundary from "../../../../common/f03-boundary";
import { StorageModule } from "../../../../common/storage/storage.module";
import { PrismaModule } from "../../../../prisma/prisma.module";
import { PrismaService } from "../../../../prisma/prisma.service";
import { AuditModule } from "../../../audit/audit.module";
import { K73_KEYS } from "../../../client/client-special-category-access";
import { ErrorLogModule } from "../../../error-log/error-log.module";
import { LawyerModule } from "../../../lawyer/lawyer.module";
import { MetricsRegistryModule } from "../../../metrics-registry/metrics-registry.module";
import { EmailProviderService, type EmailResult } from "../../../notification/email-provider.service";
import { OfficeLifecycleModule } from "../../../office-lifecycle/office-lifecycle.module";
import { AuthModule } from "../../auth.module";
import { LoginRateLimitGuard } from "../../guards/login-rate-limit.guard";
import { hashInviteToken } from "../../invite/user-invite-token.util";

/**
 * FINAL-R01 K-EK-10 — geri dönen avukatın parolası olan kapalı hesabını yeniden açma.
 * Gerçek HTTP + gerçek JWT doğrulaması + PostgreSQL. Avukat gerçek uçlarla ayrılır ve kartı yeniden etkinleştirilir; hesabı
 * yönetici gerekçeyle yeniden açar, hesap ancak avukat yeni parolasını belirleyince etkinleşir. Yalnız e-posta taşıyıcısı
 * taklittir. Bütün kişiler, adresler ve parolalar sentetiktir.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error("Lawyer account reopen tests require TEST_DATABASE_URL.");
const describeDb = url ? describe : describe.skip;
const FLAG = "LOGIN_INVITE_PROVISIONING_ENABLED";
const OLD = "Sentetik-Eski-Parola-1", RENEWED = "Sentetik-Yeni-Parola-2", REASON = "Avukat 1 Ocakta büroya döndü.";

describeDb("K-EK-10 — geri dönen avukatın hesabını yeniden açma", () => {
  jest.setTimeout(120000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const previousFlag = process.env[FLAG];
  let app: INestApplication, jwt: JwtService;
  let passwordHash: string;
  let tenantId: string, slug: string, foreign: string, officeId: string;
  let admin: string, partner: string, foreignAdmin: string;
  let lawyerId: string, userId: string, email: string;
  let sent: { to: string; subject: string; text?: string; html?: string }[];
  let outcome: EmailResult;

  const api = () => request(app.getHttpServer());
  const token = async (id: string) => {
    const user = await db.user.findUniqueOrThrow({ where: { id } });
    return jwt.sign({ sub: user.id, tenantId: user.tenantId, email: user.email, role: user.role, tokenVersion: user.tokenVersion });
  };
  const get = async (actor: string, path: string) => api().get(path).set("Authorization", "Bearer " + await token(actor));
  const send = async (actor: string, method: "post" | "delete", path: string, body: object = {}) =>
    api()[method](path).set("Authorization", "Bearer " + await token(actor)).send(body);
  const review = (actor: string, id = lawyerId) => get(actor, `/lawyers/${id}/account-reopen-review`);
  const reopen = async (actor: string, body: object = {}, id = lawyerId) =>
    send(actor, "post", `/lawyers/${id}/account-reopen`, { reason: REASON, reviewFingerprint: (await review(admin)).body.reviewFingerprint, ...body });
  const login = (password: string) => api().post("/auth/login").send({ email, password, tenantSlug: slug });
  const accept = (raw: string, password = RENEWED) => api().post("/auth/accept-invite").send({ token: raw, password });
  const session = (bearer: string) => api().get("/auth/me").set("Authorization", "Bearer " + bearer);
  const link = (index = sent.length - 1) => decodeURIComponent(sent[index].text!.match(/#token=(\S+)/)![1]);

  const user = async (tenant: string, role: UserRole, data: Partial<Prisma.UserUncheckedCreateInput> = {}) => (await db.user.create({ data: {
    tenantId: tenant, role, email: randomUUID() + "@example.test", name: "KEK10", surname: "Test", passwordHash, ...data,
  } })).id;
  const card = async (tenant: string, account: string | null, lawyerRank: "LAWYER" | "PARTNER" = "LAWYER", data: object = {}) => (await db.lawyer.create({ data: {
    tenantId: tenant, userId: account, name: "Sentetik", surname: "Avukat", lawyerRank, ...(tenant === tenantId ? { officeId } : {}), ...data,
  } })).id;

  /** Avukat gerçek uçlarla ayrılır; kartı sonra gerçek dönüş incelemesiyle etkinleşir, hesabı kapalı kalır. */
  async function departAndReturn() {
    expect((await send(admin, "delete", `/lawyers/${lawyerId}`)).status).toBe(200);
    const back = await send(admin, "post", `/lawyers/${lawyerId}/reactivate`);
    expect(back.status).toBe(201);
    expect(back.body).toMatchObject({ isActive: true, accountOpened: false });
  }
  const state = async () => ({
    account: await db.user.findUniqueOrThrow({ where: { id: userId }, select: { isActive: true, passwordHash: true, tokenVersion: true, role: true } }),
    card: await db.lawyer.findUniqueOrThrow({ where: { id: lawyerId } }),
    invites: await db.userInvite.findMany({ where: { tenantId }, orderBy: { id: "asc" } }),
    audit: await db.auditLog.count({ where: { tenantId } }),
    sent: sent.length,
  });
  const openLinks = () => db.userInvite.count({ where: { tenantId, userId, consumedAt: null, revokedAt: null } });

  beforeAll(async () => {
    process.env[FLAG] = "true";
    const secret = process.env.JWT_SECRET || randomUUID();
    const module = await Test.createTestingModule({ imports: [
      ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [() => ({ JWT_SECRET: secret, WEB_BASE_URL: "https://web.example.test" })] }),
      PrismaModule, AuditModule, StorageModule, ErrorLogModule, MetricsRegistryModule, AuthModule, LawyerModule, OfficeLifecycleModule,
    ] })
      .overrideProvider(PrismaService).useValue(db)
      .overrideProvider(EmailProviderService).useValue({ send: async (mail: (typeof sent)[number]) => { sent.push(mail); return outcome; } })
      .overrideGuard(LoginRateLimitGuard).useValue({ canActivate: () => true })
      .compile();
    app = module.createNestApplication();
    app.useLogger(false);
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    await app.listen(0, "127.0.0.1");
    jwt = module.get(JwtService, { strict: false });
    passwordHash = await bcrypt.hash(OLD, 4);
  });
  afterAll(async () => {
    if (previousFlag === undefined) delete process.env[FLAG]; else process.env[FLAG] = previousFlag;
    await app?.close();
    await db.$disconnect();
  });
  beforeEach(async () => {
    sent = [];
    outcome = { success: true, provider: "test", deliveryOutcome: "ACCEPTED" };
    slug = "test-kek10-" + randomUUID();
    tenantId = (await db.tenant.create({ data: { name: "KEK10", slug } })).id;
    foreign = (await db.tenant.create({ data: { name: "KEK10 öbür", slug: "test-kek10-" + randomUUID() } })).id;
    officeId = (await db.office.create({ data: { tenantId, name: "KEK10" } })).id;
    admin = await user(tenantId, "ADMIN");
    await card(tenantId, admin, "PARTNER");
    partner = await user(tenantId, "USER");
    await card(tenantId, partner, "PARTNER");
    foreignAdmin = await user(foreign, "ADMIN");
    email = "donen-" + randomUUID() + "@example.test";
    userId = await user(tenantId, "USER", { email });
    lawyerId = await card(tenantId, userId, "LAWYER", { email });
  });
  afterEach(async () => {
    const where = { tenantId: { in: [tenantId, foreign] } };
    await db.clientSpecialCategoryGrantScope.deleteMany({ where });
    await db.permissionGrant.deleteMany({ where });
    await db.client.deleteMany({ where });
    await db.auditLog.deleteMany({ where });
    await db.lawyer.deleteMany({ where });
    await db.staffMember.deleteMany({ where });
    await db.user.deleteMany({ where });
    await db.office.deleteMany({ where });
    await db.tenant.deleteMany({ where: { id: where.tenantId } });
  });

  it("yönetici gerekçeyle yeniden açar: eski oturum ve eski parola çalışmaz, hesap yeni parola belirlenince açılır, iz yazılır", async () => {
    const oldSession = (await login(OLD)).body.token;
    expect((await session(oldSession)).status).toBe(200);
    await departAndReturn();
    // Bugünkü çıkmaz: davet yolu parolası olan ve karta bağlı hesaba kapalıdır.
    expect((await send(admin, "post", "/auth/invites", { email, lawyerId })).status).toBe(409);

    const before = await state();
    const shown = await review(admin);
    expect(shown.status).toBe(200);
    expect(shown.body).toEqual({
      lawyerId, reopenable: true, reason: null, account: { role: "USER", email: "do***@example.test", differsFromCardEmail: false },
      endingGrantCount: 0, pendingLink: null, reviewFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(await state()).toEqual(before); // inceleme yazmaz

    const opened = await reopen(admin);
    expect(opened.status).toBe(201);
    expect(opened.body).toEqual({ lawyerId, email: "do***@example.test", expiresAt: expect.any(String), delivery: "ACCEPTED" });
    // Yöneticinin işlemi hesabı tek başına açmaz: önce yeni parola gerekir.
    expect((await state()).account).toEqual({ ...before.account, tokenVersion: before.account.tokenVersion + 1 });
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe(email);
    expect(sent[0].text).toContain("https://web.example.test/auth/accept-invite#token=");
    expect(sent[0].text).toContain("Eski parolanız");
    expect((await login(OLD)).status).toBe(401);
    expect((await session(oldSession)).status).toBe(401);

    // Parola yenileme zorunlu: eski parola yeniden belirlenemez.
    const same = await accept(link(), OLD);
    expect(same.status).toBe(400);
    expect(same.body.message).toBe("Yeni parola eski parolanızdan farklı olmalıdır.");
    expect((await state()).account.isActive).toBe(false);
    expect((await accept(link())).status).toBe(201);

    expect((await session(oldSession)).status).toBe(401);
    expect((await login(OLD)).status).toBe(401);
    const fresh = await login(RENEWED);
    expect(fresh.status).toBe(201);
    expect((await session(fresh.body.token)).status).toBe(200);
    expect((await accept(link(), "Sentetik-Ucuncu-3")).status).toBe(400); // bağlantı tek kullanımlık

    const invite = await db.userInvite.findFirstOrThrow({ where: { tenantId, userId } });
    const trail = await db.auditLog.findFirstOrThrow({ where: { tenantId, action: "LAWYER_ACCOUNT_REOPEN" } });
    expect(trail).toMatchObject({
      userId: admin, actorType: "USER", entityType: "USER", entityId: userId, decisionResult: "SUCCESS",
      oldValues: { isActive: false, tokenVersion: before.account.tokenVersion },
      newValues: { isActive: false, tokenVersion: before.account.tokenVersion + 1, passwordRenewalRequired: true },
      metadata: { lawyerId, reason: REASON, actorRole: "ADMIN", accountRole: "USER", inviteId: invite.id, sessionsInvalidated: true },
    });
    expect(trail.requestId).toEqual(expect.any(String));
    const accepted = await db.auditLog.findFirstOrThrow({ where: { tenantId, action: "USER_INVITE_ACCEPTED" } });
    expect(accepted).toMatchObject({ userId, metadata: { inviteId: invite.id, accountReopened: true } });
    const everything = JSON.stringify(await db.auditLog.findMany({ where: { tenantId } }));
    for (const secret of [link(), hashInviteToken(link()), OLD, RENEWED, passwordHash, email]) expect(everything).not.toContain(secret);
  });

  it("yalnız yönetici açar: ortak avukat, görüntüleyici, personel ve personel kartlı yönetici 403 alır; başka büro var olmayan kartla aynı yanıtı alır", async () => {
    await departAndReturn();
    const viewer = await user(tenantId, "VIEWER"), clerk = await user(tenantId, "USER"), staffAdmin = await user(tenantId, "ADMIN");
    for (const id of [clerk, staffAdmin]) {
      await db.staffMember.create({ data: { tenantId, officeId, userId: id, firstName: "Sentetik", lastName: "Personel", staffType: "SEKRETER" } });
    }
    const before = await state();
    for (const actor of [partner, viewer, clerk, staffAdmin]) {
      const read = await review(actor);
      expect(read.status).toBe(403);
      expect(read.body.reviewFingerprint).toBeUndefined();
      expect((await reopen(actor)).status).toBe(403);
    }
    expect((await api().post(`/lawyers/${lawyerId}/account-reopen`).send({ reason: REASON })).status).toBe(401);
    const unknown = randomUUID();
    const answers = [await review(foreignAdmin), await review(admin, unknown), await reopen(foreignAdmin), await reopen(admin, {}, unknown)];
    for (const answer of answers) {
      expect(answer.status).toBe(404);
      expect(answer.body.message).toBe("Avukat bulunamadı.");
    }
    expect(await state()).toEqual(before);
  });

  it("gerekçe zorunludur: boş, yalnız boşluk ya da çok uzun gerekçe ve eksik inceleme 400 alır, hiçbir şey yazılmaz", async () => {
    await departAndReturn();
    const before = await state();
    for (const body of [{ reason: undefined }, { reason: "" }, { reason: "   " }, { reason: "x".repeat(1001) }, { reason: 5 }, { reviewFingerprint: undefined }, { reviewFingerprint: "x" }]) {
      expect((await reopen(admin, body)).status).toBe(400);
    }
    expect(await state()).toEqual(before);
  });

  // Owner kararı 10-B: bağlantı yalnız hesapta kayıtlı adrese gider; istek başka adres veremez.
  it("istekle başka e-posta verilemez: 400, hiçbir şey yazılmaz ve hiçbir adrese bağlantı gitmez", async () => {
    await departAndReturn();
    const before = await state();
    const sentBefore = sent.length;
    for (const field of ["email", "newEmail", "to"]) {
      expect((await reopen(admin, { [field]: "yeni-adres@example.test" })).status).toBe(400);
    }
    expect(await state()).toEqual(before);
    expect(sent.length).toBe(sentBefore);
  });

  it("açılamayacak hesapta neden gösterilir ve istek hiçbir şey yazmadan 409 alır", async () => {
    const check = async (reason: string) => {
      const before = await state();
      const shown = await review(admin);
      expect(shown.body).toMatchObject({ reopenable: false, reason, reviewFingerprint: null });
      const refused = await reopen(admin, { reviewFingerprint: "a".repeat(64) });
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({ code: "LAWYER_ACCOUNT_REOPEN_NOT_APPLICABLE", reason });
      expect(await state()).toEqual(before);
    };
    await check("ACCOUNT_ALREADY_ACTIVE");
    expect((await send(admin, "delete", `/lawyers/${lawyerId}`)).status).toBe(200);
    await check("LAWYER_INACTIVE");
    expect((await send(admin, "post", `/lawyers/${lawyerId}/reactivate`)).status).toBe(201);
    process.env[FLAG] = "false";
    try { await check("LINK_SENDING_DISABLED"); } finally { process.env[FLAG] = "true"; }
    // Hiç kullanılmamış hesabın yolu davettir.
    await db.user.update({ where: { id: userId }, data: { passwordHash: null } });
    await check("ACCOUNT_PENDING_INVITE");
    await db.user.update({ where: { id: userId }, data: { passwordHash } });
    await db.auditLog.create({ data: {
      tenantId, entityId: lawyerId, entityType: "LAWYER", action: "OFFICE_ACCESS_FROZEN", decisionResult: "SUCCESS", userId: admin, actorType: "USER",
    } });
    await check("OFFBOARDING_IN_PROGRESS");
    await db.lawyer.update({ where: { id: lawyerId }, data: { userId: null } });
    await check("NO_LINKED_ACCOUNT");
  });

  it("kısıtlı profilde hesap yeniden açılamaz; inceleme de bunu gösterir", async () => {
    await departAndReturn();
    const { reviewFingerprint } = (await review(admin)).body;
    const before = await state();
    const limited = jest.replaceProperty(boundary, "limited", true);
    try {
      expect((await review(admin)).body).toMatchObject({ reopenable: false, reason: "LINK_SENDING_DISABLED" });
      expect((await reopen(admin, { reviewFingerprint })).status).toBe(403);
    } finally {
      limited.restore();
    }
    expect(await state()).toEqual(before);
  });

  it("personel kartına da bağlı hesap yeniden açılamaz", async () => {
    await departAndReturn();
    const { reviewFingerprint } = (await review(admin)).body;
    await db.staffMember.create({ data: { tenantId, officeId, userId, firstName: "Sentetik", lastName: "Personel", staffType: "SEKRETER" } });
    const before = await state();
    expect((await review(admin)).status).toBe(409);
    expect((await reopen(admin, { reviewFingerprint })).status).toBe(409);
    expect(await state()).toEqual(before);
  });

  it("incelemeden sonra değişen hesap 409 alır; eşzamanlı iki istekten yalnız biri bağlantı üretir", async () => {
    await departAndReturn();
    const { reviewFingerprint } = (await review(admin)).body;
    await db.user.update({ where: { id: userId }, data: { role: "ADMIN" } });
    const stale = await reopen(admin, { reviewFingerprint });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe("LAWYER_ACCOUNT_REVIEW_STALE");
    expect(sent).toHaveLength(0);

    // Bağlantı kartın değil hesabın adresine gider; yönetici farkı göndermeden önce görür.
    await db.lawyer.update({ where: { id: lawyerId }, data: { email: "kart-" + randomUUID() + "@example.test" } });
    const current = (await review(admin)).body;
    expect(current.account).toEqual({ role: "ADMIN", email: "do***@example.test", differsFromCardEmail: true });
    const answers = await Promise.all([1, 2].map(() => reopen(admin, { reviewFingerprint: current.reviewFingerprint })));
    expect(answers.map(answer => answer.status).sort()).toEqual([201, 409]);
    expect(await openLinks()).toBe(1);
    expect(sent).toHaveLength(1);
    expect(await db.auditLog.count({ where: { tenantId, action: "LAWYER_ACCOUNT_REOPEN" } })).toBe(1);
  });

  it("kilit beklerken yöneticiliği alınan kişi hesabı açamaz", async () => {
    await departAndReturn();
    const second = await user(tenantId, "ADMIN");
    const { reviewFingerprint } = (await review(second)).body;
    const before = await state();
    let release!: () => void, holding!: () => void;
    const released = new Promise<void>(done => { release = done; }), held = new Promise<void>(done => { holding = done; });
    const demotion = db.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" IN (${second}, ${userId}) ORDER BY "id" FOR UPDATE`;
      await tx.user.update({ where: { id: second }, data: { role: "USER" } });
      holding();
      await released;
    }, { timeout: 30000 });
    await held;
    const bearer = jwt.sign({ sub: second, tenantId, role: "ADMIN", tokenVersion: 0 });
    const waiting = api().post(`/lawyers/${lawyerId}/account-reopen`).set("Authorization", "Bearer " + bearer).send({ reason: REASON, reviewFingerprint }).then(answer => answer);
    for (let tries = 0; ; tries++) {
      const [{ count }] = await db.$queryRaw<{ count: number }[]>`
        SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%FOR UPDATE%'`;
      if (count) break;
      if (tries > 200) throw new Error("İstek kilit beklemedi");
      await new Promise(done => setTimeout(done, 25));
    }
    release();
    await demotion;
    expect((await waiting).status).toBe(403);
    expect(await state()).toEqual(before);
  });

  it("eski yetki geri gelmez: kalan izinler, açık sıfırlama bağlantısı ve önceki davet sona erer", async () => {
    await departAndReturn();
    const allow = (permissionKey: string, effect: "ALLOW" | "DENY" = "ALLOW") => db.permissionGrant.create({ data: {
      tenantId, subjectUserId: userId, permissionKey, scope: "GLOBAL", effect, grantedByUserId: admin,
    } });
    await allow("office.tasks.view_all");
    await allow("office.cases.view_all", "DENY");
    // Ayrılışta iptal edilmiş özel nitelikli veri izni zaten bitmiştir; yeniden "sona erecek" diye sayılmaz.
    const client = await db.client.create({ data: { tenantId, name: "Sentetik", type: "PERSON" } });
    const special = await allow(K73_KEYS.READ);
    await db.clientSpecialCategoryGrantScope.create({ data: { tenantId, permissionGrantId: special.id, clientId: client.id, revokedAt: new Date() } });
    await db.passwordResetToken.create({ data: { tenantId, userId, tokenHash: randomUUID(), expiresAt: new Date(Date.now() + 3600_000) } });
    expect((await review(admin)).body.endingGrantCount).toBe(1);
    expect((await reopen(admin)).status).toBe(201);
    const valid = { OR: [{ validUntil: null }, { validUntil: { gt: new Date() } }], specialCategoryScope: { is: null } };
    expect(await db.permissionGrant.findMany({ where: { tenantId, subjectUserId: userId, ...valid }, select: { effect: true } })).toEqual([{ effect: "DENY" }]);
    expect(await db.passwordResetToken.count({ where: { tenantId, userId, revokedAt: null } })).toBe(0);
  });

  it("yenilenen bağlantı öncekini geçersiz kılar; iptal kart bağını korur ve hesap yeniden açılabilir kalır", async () => {
    await departAndReturn();
    expect((await reopen(admin)).status).toBe(201);
    const listed = (await get(admin, "/auth/invites?status=all")).body;
    expect(listed).toEqual([expect.objectContaining({ userId, accountHasPassword: true, consumed: false, revoked: false })]);
    expect((await review(admin)).body).toMatchObject({ reopenable: true, pendingLink: { inviteId: listed[0].inviteId, expiresAt: expect.any(String) } });
    // Sıradan "tekrar gönder" gerekçesiz ikinci bir yol açmaz.
    const resent = await send(admin, "post", `/auth/invites/${listed[0].inviteId}/resend`);
    expect(resent.status).toBe(409);
    expect(resent.body.message).toContain("Giriş hesabını yeniden aç");

    expect((await reopen(admin)).status).toBe(201);
    expect(await openLinks()).toBe(1);
    expect((await accept(link(0))).status).toBe(400);

    const open = await db.userInvite.findFirstOrThrow({ where: { tenantId, userId, revokedAt: null } });
    expect((await send(admin, "post", `/auth/invites/${open.id}/revoke`)).status).toBe(201);
    expect((await accept(link())).status).toBe(400);
    expect((await state()).account).toMatchObject({ isActive: false, passwordHash });
    expect((await state()).card.userId).toBe(userId);
    expect((await review(admin)).body).toMatchObject({ reopenable: true, pendingLink: null });

    // Ayrılış ve dönüş yinelense de hesap karttan ayrılmaz; aynı yol yeniden çalışır.
    await departAndReturn();
    expect((await reopen(admin)).status).toBe(201);
    expect((await accept(link())).status).toBe(201);
    expect((await login(RENEWED)).status).toBe(201);
  });

  it("sıradan davet bağlantısı parolası olan kapalı hesabı açamaz", async () => {
    await departAndReturn();
    const raw = randomUUID();
    await db.userInvite.create({ data: { tenantId, userId, email, tokenHash: hashInviteToken(raw), expiresAt: new Date(Date.now() + 3600_000) } });
    expect((await accept(raw)).status).toBe(400);
    expect((await state()).account).toMatchObject({ isActive: false, passwordHash });
  });

  it("bağlantı gönderildikten sonra kart pasifleşirse hesap açılmaz", async () => {
    await departAndReturn();
    expect((await reopen(admin)).status).toBe(201);
    await db.lawyer.update({ where: { id: lawyerId }, data: { isActive: false } });
    expect((await accept(link())).status).toBe(400);
    expect((await state()).account.isActive).toBe(false);
  });

  it("e-posta kesin gönderilemezse bağlantı kapatılır; sonuç belirsizse bağlantı açık kalır ve yeniden gönderilmez", async () => {
    await departAndReturn();
    outcome = { success: false, provider: "test", errorCode: "SMTP_ERROR", deliveryOutcome: "REJECTED" };
    expect((await reopen(admin)).body).toMatchObject({ delivery: "REJECTED" });
    expect(await openLinks()).toBe(0);
    expect((await review(admin)).body).toMatchObject({ reopenable: true, pendingLink: null });

    outcome = { success: false, provider: "test", errorCode: "TIMEOUT" };
    expect((await reopen(admin)).body).toMatchObject({ delivery: "INDETERMINATE" });
    expect(await openLinks()).toBe(1);
    expect(sent).toHaveLength(2);
    const outcomes = await db.auditLog.findMany({ where: { tenantId, action: "LAWYER_ACCOUNT_REOPEN_EMAIL" }, orderBy: { createdAt: "asc" } });
    expect(outcomes.map(row => (row.metadata as Prisma.JsonObject).delivery)).toEqual(["REJECTED", "INDETERMINATE"]);
  });
});
