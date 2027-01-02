jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('No renderer in F09 K1 send-closure acceptance'); } }));
// Hız sınırlayıcılar bu birimin konusu değil; gerçek modüllerin süreç düzeyindeki zamanlayıcıları kurulmasın.
jest.mock('../../auth/guards/login-rate-limit.guard', () => ({ PortalLoginRateLimitGuard: class { canActivate() { return true; } } }));
jest.mock('../../auth/guards/credential-recovery-rate-limit.guard', () => ({ CredentialRecoveryRateLimitGuard: class { canActivate() { return true; } } }));
import { Test, type TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { ForbiddenException, UnauthorizedException, ValidationPipe, type INestApplication } from '@nestjs/common';
import request = require('supertest');
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PrismaClient } from '@prisma/client';
import { describeDb } from '../../../../test/describe-db';
import { EmailProviderService } from '../../notification/email-provider.service';
import { PortalController } from '../../portal/portal.controller';
import { PortalService } from '../../portal/portal.service';
import { PortalAuthGuard } from '../../portal/portal-auth.guard';
import { ClientFinancialDisclosurePortalService } from '../../portal/client-financial-disclosure-portal.service';
import { ClientFinancialDisclosurePublicationService } from '../client-financial-disclosure-publication.service';
import { ClientFinancialDisclosureWriterService } from '../client-financial-disclosure-writer.service';
import { ClientFinancialDisclosureModule } from '../client-financial-disclosure.module';
import { assertOfficeDisclosureProjectionSafe } from '../client-financial-disclosure-office-contract';
import {
  CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG,
  CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG,
} from '../client-financial-disclosure-activation';
import { PrismaModule } from '../../../prisma/prisma.module';
import { PrismaService } from '../../../prisma/prisma.service';
import { scopeFlag } from '../../../../test/p3-scope-world';
import { APPROVAL_IDENTITY_PROOF_FLAG } from '../../../common/approval-identity';
import { syntheticTckn } from '../../office-approval/__tests__/synthetic-tckn.fixture';
import { proveTestIdentities } from '../../office-approval/__tests__/synthetic-tckn.fixture';
import { appointFinanceManager, appointSecondFinanceApprover, grantClientFinance } from '../../../../test/finance-access';

/**
 * F09 K1 (B) + K2 (A) — GÖNDERİMİ GEREKÇEYLE KAPATMA. GERÇEK HTTP + GERÇEK Nest bileşimi + GERÇEK PostgreSQL 16.
 *
 * K1 kabul ölçütü: belirsiz gönderim kapatılınca sağlayıcı çağrı sayısı artmaz, gönderim izleri ve eski denetim
 *   kayıtları değişmez, tek yeni denetim kaydı yazılır ve yeni bildirim eski onayı / alıcı mührünü kullanamaz. Kalıcı
 *   reddedilen adreste de aynı yol açılır.
 * K2 kabul ölçütü: kabul kanıtı hiçbir yolla silinmez, e-posta hiçbir komutla ikinci kez gitmez, kapılardan biri
 *   tutmuyorsa yayımlandı yazılmaz ve kabul kanıtlı bekleyen sürüm kapatma komutuyla kapatılamaz.
 *
 * Sahte olan TEK şey sağlayıcının ağ çağrısı ile kimlik bağdaştırıcılarıdır; gerçek e-posta gönderilmez. Bütün
 * veriler sentetiktir.
 */
describeDb('F09 K1 / K2 — gönderimi gerekçeyle kapatma (HTTP + gerçek PG)', () => {
  jest.setTimeout(120_000);
  const prisma = new PrismaClient();
  const sql = (q: string) => prisma.$executeRawUnsafe(q);

  const S = Math.random().toString(36).slice(2, 10);
  const tA = `sc-t-${S}`;
  const tB = `sc-tb-${S}`;
  const clA = `sc-cl-${S}`;
  const caseA = `sc-case-${S}`;
  const ccA = `sc-cc-${S}`;
  const puA = `sc-pu-${S}`;
  const uReq = `sc-req-${S}`; // talep eden; avukat kaydı yok
  const uP1 = `sc-p1-${S}`; // PARTNER
  const uP2 = `sc-p2-${S}`; // PARTNER
  const uL = `sc-l-${S}`; // LAWYER: hazırlamaya yetkili, onaycı DEĞİL
  const uViewer = `sc-v-${S}`; // VIEWER rolü + PARTNER avukat
  const uForeign = `sc-fp-${S}`; // başka kiracının PARTNER'ı

  const CLOSE_REASON = 'Sentetik kapatma gerekçesi: sağlayıcı yanıtı alınamadı';
  const REVERSE_REASON = 'Sentetik geri alma gerekçesi';
  const CORRECTION_REASON = 'Sentetik düzeltme gerekçesi';
  const CLOSE_NOT_ALLOWED = 'DISCLOSURE_PUBLICATION_SEND_CLOSE_NOT_ALLOWED';
  const IN_PROGRESS = 'DISCLOSURE_PUBLICATION_SEND_IN_PROGRESS';
  const CANCEL_NOT_ALLOWED = 'DISCLOSURE_PUBLICATION_CANCEL_NOT_ALLOWED';
  const TERMINAL = 'DISCLOSURE_PUBLICATION_VERSION_TERMINAL';
  const CONCURRENT = 'DISCLOSURE_PUBLICATION_CONCURRENT_TRANSITION';
  const RECONCILIATION_REQUIRED = 'DISCLOSURE_PUBLICATION_RECONCILIATION_REQUIRED';
  const REISSUE_NOT_ALLOWED = 'DISCLOSURE_REISSUE_NOT_ALLOWED';
  const AUDIT_CLOSED = 'CLIENT_FINANCIAL_DISCLOSURE_SEND_CLOSED';
  const AUDIT_SENT = 'CLIENT_FINANCIAL_DISCLOSURE_SENT';
  const AUDIT_FAILED = 'CLIENT_FINANCIAL_DISCLOSURE_SEND_FAILED';
  const MINUTE = 60_000;

  const providerCalls: Array<{ to: string }> = [];
  const OK = (n: number) => ({ success: true, messageId: `smtp-sc-${n}`, provider: 'smtp', deliveryOutcome: 'ACCEPTED' });
  /** Kalıcı reddedilen adres. */
  const REJECTED = () => ({ success: false, errorCode: 'SMTP_550', provider: 'smtp', deliveryOutcome: 'REJECTED', retryable: false });
  /** Bağlantı zaman aşımı: ulaşıp ulaşmadığı bilinmiyor. */
  const INDETERMINATE = () => ({ success: false, errorCode: 'ETIMEDOUT', provider: 'smtp', deliveryOutcome: 'INDETERMINATE' });
  const BROKEN = () => { throw new Error('isolated transport fault'); };

  type Ctx = { module: TestingModule; http: INestApplication };
  type Options = { wrap?: (client: PrismaClient) => PrismaClient };

  /** Çıkış yolları spec'iyle aynı kurulum; yalnız dış taşıma ve kimlik bağdaştırıcıları sentetik. */
  const withHttp = async (reply: (n: number, ctx: Ctx) => unknown, run: (ctx: Ctx) => Promise<void>, options: Options = {}) => {
    const write = process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG];
    process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG] = 'true';
    const base = new PrismaClient();
    const client = options.wrap ? options.wrap(base) : base;
    const email = new EmailProviderService({
      get: (k: string) => (k === 'EMAIL_PROVIDER' ? 'smtp' : undefined),
    } as unknown as ConfigService);
    let ctx!: Ctx;
    jest.spyOn(email, 'send').mockImplementation(async (o) => {
      providerCalls.push({ to: o.to });
      return (await reply(providerCalls.length, ctx)) as never;
    });
    const module = await Test.createTestingModule({
      imports: [ClientFinancialDisclosureModule, PrismaModule],
      controllers: [PortalController],
      providers: [{ provide: PortalService, useValue: {} }, ClientFinancialDisclosurePortalService],
    })
      .overrideProvider(PrismaService).useValue(client)
      .overrideProvider(EmailProviderService).useValue(email)
      .overrideGuard(JwtAuthGuard).useValue({
        canActivate: async (context: { switchToHttp: () => { getRequest: () => any } }) => {
          const req = context.switchToHttp().getRequest();
          const id = req.headers['x-test-user'];
          const user = typeof id === 'string' ? await base.user.findUnique({ where: { id } }) : null;
          if (!user?.isActive) throw new ForbiddenException();
          req.user = user;
          return true;
        },
      })
      .overrideGuard(PortalAuthGuard).useValue({
        canActivate: async (context: { switchToHttp: () => { getRequest: () => any } }) => {
          const req = context.switchToHttp().getRequest();
          const id = req.headers['x-test-portal-user'];
          const portalUser = typeof id === 'string'
            ? await base.clientPortalUser.findFirst({ where: { id, isActive: true }, select: { id: true, clientId: true, client: { select: { tenantId: true } } } })
            : null;
          if (!portalUser) throw new UnauthorizedException();
          req.portalUser = { sub: portalUser.id, clientId: portalUser.clientId, tenantId: portalUser.client.tenantId, type: 'portal' };
          return true;
        },
      })
      .compile();
    const http = module.createNestApplication();
    http.useLogger(false);
    http.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    ctx = { module, http };
    try {
      await http.init();
      await run(ctx);
    } finally {
      jest.restoreAllMocks();
      await http.close();
      await module.close();
      await base.$disconnect();
      if (write === undefined) delete process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG];
      else process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG] = write;
    }
  };

  /** Güvenlik süresini sınamak için yalnız `Date.now()` ileri alınır (kayıt damgaları gerçek kalır). */
  const atClock = async <T>(nowMs: number, run: () => PromiseLike<T>): Promise<T> => {
    const spy = jest.spyOn(Date, 'now').mockReturnValue(nowMs);
    try { return await run(); } finally { spy.mockRestore(); }
  };

  const colId = (key: string) => `sc-col-${key}-${S}`;
  const dispId = (key: string) => `sc-disp-${key}-${S}`;
  const recipient = (key: string) => `alici-${key}-${S}@example.test`;
  const addRecipient = (key: string) => prisma.clientContact.create({ data: { clientId: clA, type: 'EMAIL', value: recipient(key) } });

  /** CONFIRMED tahsilat + POSTED dağıtım + iki kalem (sentetik tutarlar). */
  const seedSource = async (key: string) => {
    await addRecipient(key);
    await sql(`INSERT INTO "Collection"("id","tenantId","caseId","amount","currency","type","date","status","idempotencyKey","updatedAt")
      VALUES ('${colId(key)}','${tA}','${caseA}',1200.00,'TRY','TAHSILAT'::"CollectionType",'2026-03-01T09:30:00Z','CONFIRMED'::"CollectionStatus",'sc-idem-${key}-${S}',now())`);
    await sql(`INSERT INTO "CollectionDisposition"("id","tenantId","caseId","collectionId","beneficiaryScope","caseClientId","status","totalAmount","currency","postedAt","createdAt","updatedAt")
      VALUES ('${dispId(key)}','${tA}','${caseA}','${colId(key)}','SINGLE_CASE_CLIENT'::"CollectionDispositionBeneficiaryScope",
        '${ccA}','POSTED'::"CollectionDispositionStatus",1200.00,'TRY','2026-03-02T10:00:00Z',now(),now())`);
    await sql(`INSERT INTO "CollectionDispositionLine"("id","dispositionId","type","amount","createdAt") VALUES
      ('sc-dl-${key}-${S}-a','${dispId(key)}','CLIENT_PAYABLE'::"CollectionDispositionLineType",900.00,now()),
      ('sc-dl-${key}-${S}-b','${dispId(key)}','CONTRACTUAL_FEE_WITHHELD'::"CollectionDispositionLineType",300.00,now())`);
  };
  const setCollection = (key: string, status: 'CANCELLED' | 'CONFIRMED') =>
    sql(`UPDATE "Collection" SET "status"='${status}'::"CollectionStatus" WHERE "id"='${colId(key)}'`);

  const post = (http: INestApplication, id: string, command: string, actor: string, body: object = {}) =>
    request(http.getHttpServer()).post(`/client-financial-disclosures/${id}/${command}`).set('x-test-user', actor).send(body);
  const closeSend = (http: INestApplication, id: string, actor: string, expectedStatus: string, reason: unknown = CLOSE_REASON) =>
    post(http, id, 'close-send', actor, { reason, expectedStatus });
  const officePost = (http: INestApplication, id: string, command: 'corrections' | 'reissue', actor: string, body: object = {}) =>
    request(http.getHttpServer()).post(`/client-financial-disclosures/office/clients/${clA}/versions/${id}/${command}`).set('x-test-user', actor).send(body);
  const officeGet = (http: INestApplication, path: string, actor = uP1) =>
    request(http.getHttpServer()).get(`/client-financial-disclosures/office/clients/${clA}${path}`).set('x-test-user', actor);
  const detail = (http: INestApplication, id: string, actor = uP1) => officeGet(http, `/versions/${id}`, actor);
  const timeline = (http: INestApplication, id: string) => officeGet(http, `/versions/${id}/timeline`);
  const portal = (http: INestApplication, surface: '' | '/history' = '') =>
    request(http.getHttpServer()).get(`/portal/financial-disclosures${surface}`).set('x-test-portal-user', puA);

  type Stage = 'DRAFT' | 'OFFICE_APPROVAL_PENDING' | 'OFFICE_APPROVED' | 'CONTENT_APPROVAL_PENDING' | 'CONTENT_APPROVED' | 'SEND_PENDING';
  const STAGES: readonly Stage[] = ['DRAFT', 'OFFICE_APPROVAL_PENDING', 'OFFICE_APPROVED', 'CONTENT_APPROVAL_PENDING', 'CONTENT_APPROVED', 'SEND_PENDING'];

  const advanceExisting = async ({ module, http }: Ctx, id: string, email: string, stage: Stage): Promise<string | null> => {
    const reached = (target: Stage) => STAGES.indexOf(stage) >= STAGES.indexOf(target);
    let approvalRequestId: string | null = null;
    if (reached('OFFICE_APPROVAL_PENDING')) {
      approvalRequestId = (await post(http, id, 'request-office-approval', uReq).expect(201)).body.approvalRequestId;
    }
    if (reached('OFFICE_APPROVED')) await post(http, id, 'complete-office-approval', uP1, { approvalRequestId }).expect(201);
    if (reached('CONTENT_APPROVAL_PENDING')) {
      await post(http, id, 'request-content-approval', uReq, { approvedRecipientEmail: email }).expect(201);
    }
    if (reached('CONTENT_APPROVED')) await post(http, id, 'complete-content-approval', uP2).expect(201);
    if (reached('SEND_PENDING')) {
      await module.get(ClientFinancialDisclosurePublicationService).beginSend({ tenantId: tA, disclosureVersionId: id, actorUserId: uP1 });
    }
    return approvalRequestId;
  };

  const advance = async (ctx: Ctx, key: string, stage: Stage): Promise<{ id: string; approvalRequestId: string | null }> => {
    await seedSource(key);
    const created = await ctx.module.get(ClientFinancialDisclosureWriterService).createDisclosureVersion({
      tenantId: tA, caseId: caseA, caseClientId: ccA, collectionDispositionId: dispId(key), sendIdempotencyKey: `client-financial-disclosure:${dispId(key)}`,
    });
    return { id: created.versionId, approvalRequestId: await advanceExisting(ctx, created.versionId, recipient(key), stage) };
  };

  const persisted = async (id: string) => ({
    version: await prisma.clientFinancialDisclosureVersion.findUniqueOrThrow({ where: { id }, include: { lines: { orderBy: { id: 'asc' } } } }),
    requests: await prisma.officeApprovalRequest.findMany({ where: { tenantId: tA, targetRef: id }, orderBy: { id: 'asc' } }),
    audits: await prisma.auditLog.findMany({ where: { tenantId: tA, entityId: id }, orderBy: { id: 'asc' } }),
  });
  const rootOf = async (versionId: string) => {
    const version = await prisma.clientFinancialDisclosureVersion.findUniqueOrThrow({ where: { id: versionId }, select: { disclosureId: true } });
    return {
      root: await prisma.clientFinancialDisclosure.findUniqueOrThrow({ where: { id: version.disclosureId } }),
      versions: await prisma.clientFinancialDisclosureVersion.findMany({ where: { tenantId: tA, disclosureId: version.disclosureId }, orderBy: { version: 'asc' } }),
    };
  };
  const auditCount = () => prisma.auditLog.count({ where: { tenantId: { in: [tA, tB] } } });
  /** Sahiplenmeyi güvenlik süresinin dışına taşır (yanıt vermeden kesilmiş eski deneme). */
  const ageClaim = (id: string, minutes = 20) =>
    sql(`UPDATE "ClientFinancialDisclosureVersion" SET "sendRequestedAt" = "sendRequestedAt" - interval '${minutes} minutes' WHERE id = '${id}' AND "sendRequestedAt" IS NOT NULL`);

  /** Çıkışsız kalan dört gönderim hâli. `RELEASED`: kesin retten sonra yeniden deneme için serbest bırakıldı, deneme başlamadı. */
  type Blocked = 'UNCERTAIN' | 'REJECTED' | 'CLAIMED' | 'RELEASED';
  const BLOCKED_REPLY: Record<Blocked, () => unknown> = { UNCERTAIN: INDETERMINATE, REJECTED, CLAIMED: BROKEN, RELEASED: REJECTED };
  const BLOCKED_STATUS: Record<Blocked, 'SEND_FAILED' | 'SEND_PENDING'> = {
    UNCERTAIN: 'SEND_FAILED', REJECTED: 'SEND_FAILED', CLAIMED: 'SEND_PENDING', RELEASED: 'SEND_PENDING',
  };
  /** İçerik onaylı sürümü yayımlamayı dener ve istenen çıkışsız hâlde bırakır (sağlayıcı yanıtı `reply` ile verilir). */
  const block = async (ctx: Ctx, id: string, kind: Blocked) => {
    if (kind === 'CLAIMED') {
      await post(ctx.http, id, 'publish', uP1).expect(500);
      await ageClaim(id);
    } else {
      await post(ctx.http, id, 'publish', uP1).expect(201).expect((r) => expect(r.body.status).toBe('SEND_FAILED'));
    }
    if (kind === 'RELEASED') {
      await ctx.module.get(ClientFinancialDisclosurePublicationService).retrySend({ tenantId: tA, disclosureVersionId: id, actorUserId: uP1 });
    }
    expect((await persisted(id)).version.status).toBe(BLOCKED_STATUS[kind]);
  };
  const blocked = async (ctx: Ctx, key: string, kind: Blocked) => {
    const { id, approvalRequestId } = await advance(ctx, key, 'CONTENT_APPROVED');
    await block(ctx, id, kind);
    return { id, approvalRequestId };
  };
  /** v1 PUBLISHED + ona bağlı, içerik onaylı düzeltme v2 (gönderilmemiş). */
  const publishedWithCorrection = async (ctx: Ctx, key: string) => {
    const { id: v1 } = await advance(ctx, key, 'CONTENT_APPROVED');
    await post(ctx.http, v1, 'publish', uP1).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
    const v2 = (await officePost(ctx.http, v1, 'corrections', uP1, { correctionReason: CORRECTION_REASON }).expect(201)).body.disclosureVersionId as string;
    await advanceExisting(ctx, v2, recipient(key), 'CONTENT_APPROVED');
    return { v1, v2 };
  };

  beforeAll(async () => {
    process.env[CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG] = 'true';
    await sql(`INSERT INTO "Tenant"("id","name","slug","createdAt","updatedAt") VALUES ('${tA}','SC-${S}','${tA}',now(),now()), ('${tB}','SCB-${S}','${tB}',now(),now())`);
    await sql(`INSERT INTO "Client"("id","tenantId","type","email","updatedAt") VALUES ('${clA}','${tA}','PERSON'::"ClientType",'muvekkil-${S}@example.test',now())`);
    await sql(`INSERT INTO "Case"("id","tenantId","fileNumber","type","updatedAt") VALUES ('${caseA}','${tA}','SC-${S}','GENERAL_EXECUTION'::"CaseType",now())`);
    await sql(`INSERT INTO "CaseClient"("id","caseId","clientId","updatedAt") VALUES ('${ccA}','${caseA}','${clA}',now())`);
    await sql(`INSERT INTO "ClientPortalUser"("id","clientId","email","passwordHash","isActive","updatedAt") VALUES ('${puA}','${clA}','portal-${S}@example.test','x',true,now())`);
    const u = (id: string, tenant: string, role = 'USER') => `('${id}','${tenant}','${id}@example.test','U','${id}','${role}'::"UserRole",true,now())`;
    await sql(`INSERT INTO "User"("id","tenantId","email","name","surname","role","isActive","updatedAt") VALUES
      ${u(uReq, tA)}, ${u(uP1, tA)}, ${u(uP2, tA)}, ${u(uL, tA)}, ${u(uViewer, tA, 'VIEWER')}, ${u(uForeign, tB)}`);
    const l = (userId: string, tenant: string, rank: string) => `('lw-${userId}','${tenant}','${userId}','L','${rank}','${rank}'::"LawyerRank",false,now())`;
    await sql(`INSERT INTO "Lawyer"("id","tenantId","userId","name","surname","lawyerRank","canApproveOfficeActions","updatedAt") VALUES
      ${l(uP1, tA, 'PARTNER')}, ${l(uP2, tA, 'PARTNER')}, ${l(uL, tA, 'LAWYER')}, ${l(uViewer, tA, 'PARTNER')}, ${l(uForeign, tB, 'PARTNER')}`);
    await proveTestIdentities(prisma, tA, [uReq, uP1, uP2, uL, uViewer]);
    // Owner kararı 27.12.2026: mali bilgi gören herkese müvekkil izni (soru 17-B), onaylayan iki kişiye mali yetki (soru 51-B) açıkça verilir.
    for (const id of [uReq, uP1, uP2, uL, uViewer]) await grantClientFinance(prisma, tA, id, clA);
    await appointFinanceManager(prisma, tA, uP1);
    await appointSecondFinanceApprover(prisma, tA, uP2);
  });

  afterAll(async () => {
    delete process.env[CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG];
    await sql(`DELETE FROM "AuditLog" WHERE "tenantId" IN ('${tA}','${tB}')`);
    await sql(`DELETE FROM "OfficeApprovalRequest" WHERE "tenantId" = '${tA}'`);
    await sql(`DELETE FROM "ClientFinancialDisclosureLine" WHERE "tenantId" = '${tA}'`);
    await sql(`UPDATE "ClientFinancialDisclosure" SET "currentVersionId" = NULL WHERE "tenantId" = '${tA}'`);
    await sql(`UPDATE "ClientFinancialDisclosureVersion" SET "supersedesVersionId" = NULL WHERE "tenantId" = '${tA}'`);
    await sql(`DELETE FROM "ClientFinancialDisclosureVersion" WHERE "tenantId" = '${tA}'`);
    await sql(`DELETE FROM "ClientFinancialDisclosure" WHERE "tenantId" = '${tA}'`);
    await sql(`DELETE FROM "CollectionDispositionLine" WHERE id LIKE 'sc-dl-%${S}%'`);
    await sql(`DELETE FROM "CollectionDisposition" WHERE "tenantId" = '${tA}'`);
    await sql(`DELETE FROM "Collection" WHERE "tenantId" = '${tA}'`);
    await sql(`DELETE FROM "ClientContact" WHERE "clientId" = '${clA}'`);
    await sql(`DELETE FROM "ClientPortalUser" WHERE id = '${puA}'`);
    await sql(`DELETE FROM "Lawyer" WHERE "tenantId" IN ('${tA}','${tB}')`);
    await sql(`DELETE FROM "StaffMember" WHERE "tenantId" IN ('${tA}','${tB}')`);
    await sql(`DELETE FROM "PermissionGrant" WHERE "tenantId" = '${tA}'`);
    await sql(`DELETE FROM "User" WHERE "tenantId" IN ('${tA}','${tB}')`);
    await sql(`DELETE FROM "CaseClient" WHERE id = '${ccA}'`);
    await sql(`DELETE FROM "Case" WHERE "tenantId" = '${tA}'`);
    await sql(`DELETE FROM "Client" WHERE "tenantId" = '${tA}'`);
    await sql(`DELETE FROM "Tenant" WHERE id IN ('${tA}','${tB}')`);
    await prisma.$disconnect();
  });

  beforeEach(() => {
    providerCalls.length = 0;
  });

  // ── K1 — OLUMLU ────────────────────────────────────────────────────────────────────────────────────────────
  it.each<[string, Blocked, 'UNKNOWN' | 'REJECTED']>([
    ['sonucu belirsiz (zaman aşımı) SEND_FAILED', 'UNCERTAIN', 'UNKNOWN'],
    ['kalıcı reddedilen adres: SEND_FAILED', 'REJECTED', 'REJECTED'],
    ['taşıma yanıt vermeden kesildi: sahiplenilmiş SEND_PENDING', 'CLAIMED', 'UNKNOWN'],
    ['kesin retten sonra yeniden deneme için serbest bırakılmış SEND_PENDING', 'RELEASED', 'REJECTED'],
  ])('K1-1 %s: gerekçeyle kapanır; sağlayıcı çağrılmaz, gönderim izleri ve eski denetim kayıtları aynı kalır, tek yeni denetim kaydı yazılır', async (_name, kind, deliveryEvidence) => {
    const status = BLOCKED_STATUS[kind];
    const mayHaveReachedClient = deliveryEvidence === 'UNKNOWN';
    await withHttp(BLOCKED_REPLY[kind], async (ctx) => {
      const { id } = await blocked(ctx, `k11-${kind.toLowerCase()}`, kind);
      const before = await persisted(id);
      const rootBefore = await rootOf(id);
      const auditsBefore = await auditCount();
      expect(providerCalls).toHaveLength(1);

      // Kapatmadan önceki kilit: iptal de yeni bildirim de reddedilir; belirsiz gönderim yeniden de gönderilemez.
      await post(ctx.http, id, 'cancel', uP1, { reason: 'Sentetik iptal', expectedStatus: 'SEND_PENDING' }).expect(409)
        .expect((r) => expect(r.body.code).toBe(CANCEL_NOT_ALLOWED));
      await officePost(ctx.http, id, 'reissue', uP1).expect(409).expect((r) => expect(r.body.code).toBe(REISSUE_NOT_ALLOWED));
      if (mayHaveReachedClient) {
        await post(ctx.http, id, 'retry-publication', uP1).expect(409).expect((r) => expect(r.body.code).toBe(RECONCILIATION_REQUIRED));
      }
      expect(await persisted(id)).toEqual(before);

      // Ekran: kapatma yalnız onaycıya gösterilir; iptal gösterilmez.
      await detail(ctx.http, id).expect(200).expect((r) => {
        expect(r.body.sendClosure).toEqual({ state: 'AVAILABLE', canClose: true, availableAt: null, mayHaveReachedClient });
        expect(r.body.actions).toMatchObject({ canCancel: false, canPrepareNew: false });
      });
      for (const actor of [uL, uReq]) {
        await detail(ctx.http, id, actor).expect(200).expect((r) => expect(r.body.sendClosure).toMatchObject({ state: 'AVAILABLE', canClose: false }));
      }

      const response = await closeSend(ctx.http, id, uP2, status, `  ${CLOSE_REASON}  `).expect(201);
      expect(response.body).toEqual({ disclosureVersionId: id, previousStatus: status, status: 'CANCELLED', replayed: false, mayHaveReachedClient });

      // Sürüm satırı: yalnız durum ve kapanış damgası değişti. Gönderim izleri, onaylar, alıcı ve mühürlü metin aynı.
      const after = await persisted(id);
      expect(after.version.cancelledAt).toBeInstanceOf(Date);
      expect(after.version).toEqual({ ...before.version, status: 'CANCELLED', cancelledAt: after.version.cancelledAt, updatedAt: after.version.updatedAt });
      expect(after.requests).toEqual(before.requests);
      expect(await rootOf(id)).toMatchObject({ root: rootBefore.root });
      // Eski denetim kayıtları birebir yerinde; bütün büroda TEK yeni kayıt var.
      const closedAudits = after.audits.filter((a) => a.action === AUDIT_CLOSED);
      expect(closedAudits).toHaveLength(1);
      expect(after.audits.filter((a) => a.action !== AUDIT_CLOSED)).toEqual(before.audits);
      expect(await auditCount()).toBe(auditsBefore + 1);
      expect(closedAudits[0]).toMatchObject({ tenantId: tA, actorType: 'USER', userId: uP2, decisionResult: 'ALLOWED', entityType: 'ClientFinancialDisclosureVersion' });
      // Kayıt kanıt sınıfını, "müvekkile ulaşmış olabilir" işaretini ve gerekçeyi taşır; tutar, adres ve metin taşımaz.
      expect(closedAudits[0].metadata).toEqual({
        disclosureId: before.version.disclosureId, version: 1, previousStatus: status, reason: CLOSE_REASON, deliveryEvidence, mayHaveReachedClient,
      });
      expect(providerCalls).toHaveLength(1);

      // Kapanış geri alınamaz: hiçbir komut sürümü yeniden açamaz, e-postayı yeniden gönderemez.
      await closeSend(ctx.http, id, uP1, status).expect(409).expect((r) => expect(r.body.code).toBe(TERMINAL));
      await post(ctx.http, id, 'cancel', uP1, { reason: 'Sentetik iptal', expectedStatus: 'SEND_PENDING' }).expect(409).expect((r) => expect(r.body.code).toBe(TERMINAL));
      await post(ctx.http, id, 'retry-publication', uP1).expect(409).expect((r) => expect(r.body.code).toBe(TERMINAL));
      await post(ctx.http, id, 'publish', uP1).expect(409).expect((r) => expect(r.body.code).toBe(TERMINAL));
      await post(ctx.http, id, 'reverse', uP1, { correctionReason: REVERSE_REASON }).expect(409).expect((r) => expect(r.body.code).toBe(TERMINAL));
      expect(await persisted(id)).toEqual(after);
      expect(providerCalls).toHaveLength(1);

      // Büro okuması: "hiç gönderilmedi" ile karışmaz; gerekçe ve iç alanlar yüzeye çıkmaz.
      const read = (await detail(ctx.http, id).expect(200)).body;
      expect(read).toMatchObject({ status: 'CANCELLED', sendClosed: true, isCurrentEffective: false, cancelledAt: after.version.cancelledAt!.toISOString() });
      expect(read.delivery).toMatchObject({ state: 'SEND_CLOSED', providerAcceptedAt: null, publishedAt: null });
      expect(read.sendClosure).toEqual({ state: 'CLOSED', canClose: false, availableAt: null, mayHaveReachedClient });
      const { canPrepareNew, ...otherActions } = read.actions as Record<string, boolean>;
      expect(canPrepareNew).toBe(true);
      expect(Object.values(otherActions)).not.toContain(true);
      const events = (await timeline(ctx.http, id).expect(200)).body.events as Array<{ type: string; actor: string }>;
      expect(events.filter((e) => e.type === 'SEND_CLOSED')).toEqual([expect.objectContaining({ actor: 'OFFICE_USER' })]);
      expect(events.filter((e) => e.type === 'CANCELLED')).toHaveLength(0);
      expect(events.filter((e) => e.type === 'SEND_FAILED')).toHaveLength(kind === 'CLAIMED' ? 0 : 1);
      const list = (await officeGet(ctx.http, '').expect(200)).body;
      expect(list.items.find((i: { versionId: string }) => i.versionId === id)).toMatchObject({ status: 'CANCELLED', sendClosed: true });
      const history = (await officeGet(ctx.http, `/disclosures/${before.version.disclosureId}/history`).expect(200)).body;
      expect(history.items).toEqual([expect.objectContaining({ versionId: id, status: 'CANCELLED', sendClosed: true })]);
      for (const body of [read, events, list, history]) {
        expect(() => assertOfficeDisclosureProjectionSafe(body)).not.toThrow();
        expect(JSON.stringify(body)).not.toContain('Sentetik kapatma');
      }
      // Müvekkil kapatılan sürümü hiçbir yüzeyde görmez.
      for (const surface of ['', '/history'] as const) {
        expect(JSON.stringify((await portal(ctx.http, surface).expect(200)).body)).not.toContain(id);
      }
    });
  });

  it('K1-2 kapatma → yeni bildirim: eski onay ve eski alıcı mührü kullanılamaz; iki yeni onay ve baştan seçilen alıcıyla tam bir kez gönderilir; müvekkil yalnız yenisini görür', async () => {
    const key = 'k12';
    await withHttp((n) => (n === 1 ? INDETERMINATE() : OK(n)), async (ctx) => {
      const { id: v1, approvalRequestId: oldRequestId } = await blocked(ctx, key, 'UNCERTAIN');
      await closeSend(ctx.http, v1, uP1, 'SEND_FAILED').expect(201);
      const closed = await persisted(v1);
      expect(closed.version.approvedRecipientEmail).toBe(recipient(key));

      const created = await officePost(ctx.http, v1, 'reissue', uL).expect(201);
      expect(created.body).toMatchObject({ disclosureId: closed.version.disclosureId, version: 2, status: 'DRAFT', replayed: false });
      const v2 = created.body.disclosureVersionId as string;
      const fresh = await persisted(v2);
      expect(fresh.version).toMatchObject({
        status: 'DRAFT', supersedesVersionId: null, correctionReason: null,
        officeApprovalRequestId: null, officeApprovedById: null, officeApprovedAt: null, contentApprovedById: null, contentApprovedAt: null,
        notificationContent: null, notificationContentHash: null, approvedRecipientEmail: null, approvedRecipientPortalUserId: null,
        sendRequestedAt: null, providerMessageId: null, providerAcceptedAt: null, sendFailureCode: null, publishedAt: null, cancelledAt: null,
      });
      expect(fresh.version.sendIdempotencyKey).not.toBe(closed.version.sendIdempotencyKey);
      expect(fresh.requests).toHaveLength(0);

      // Eski onay talebi, eski içerik onayı ve eski alıcı yeni sürümde iş görmez.
      await post(ctx.http, v2, 'publish', uP1).expect(409);
      await post(ctx.http, v2, 'complete-office-approval', uP1, { approvalRequestId: oldRequestId }).expect(409);
      await post(ctx.http, v2, 'request-content-approval', uReq, { approvedRecipientEmail: recipient(key) }).expect(409);
      await post(ctx.http, v2, 'complete-content-approval', uP2).expect(409);
      expect((await persisted(v2)).version).toEqual(fresh.version);
      expect(providerCalls).toHaveLength(1);

      // Birinci yeni onay: ofis. İçerik onayı alıcı yeniden seçilmeden tamamlanamaz.
      const newRequestId = (await post(ctx.http, v2, 'request-office-approval', uReq).expect(201)).body.approvalRequestId as string;
      expect(newRequestId).not.toBe(oldRequestId);
      await post(ctx.http, v2, 'complete-office-approval', uP1, { approvalRequestId: oldRequestId }).expect(409);
      await post(ctx.http, v2, 'complete-office-approval', uP1, { approvalRequestId: newRequestId }).expect(201);
      await post(ctx.http, v2, 'complete-content-approval', uP2).expect(409);
      expect((await persisted(v2)).version.approvedRecipientEmail).toBeNull();
      // İkinci yeni onay: içerik + baştan seçilen (farklı) alıcı.
      await addRecipient(`${key}-yeni`);
      await post(ctx.http, v2, 'request-content-approval', uReq, { approvedRecipientEmail: recipient(`${key}-yeni`) }).expect(201);
      await post(ctx.http, v2, 'complete-content-approval', uP2).expect(201);
      await post(ctx.http, v2, 'publish', uP1).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
      // Yeni bildirim tam bir kez, yalnız yeni alıcıya gitti; kapatılan sürüm yeniden gönderilmedi.
      expect(providerCalls).toEqual([{ to: recipient(key) }, { to: recipient(`${key}-yeni`) }]);
      await post(ctx.http, v2, 'publish', uP1).expect(409);
      await post(ctx.http, v2, 'retry-publication', uP1).expect(409);
      expect(providerCalls).toHaveLength(2);

      expect(await persisted(v1)).toEqual(closed);
      const { root, versions } = await rootOf(v1);
      expect(versions.map((v) => [v.version, v.status])).toEqual([[1, 'CANCELLED'], [2, 'PUBLISHED']]);
      expect(root.currentVersionId).toBe(v2);
      const current = (await portal(ctx.http).expect(200)).body;
      expect(current.items.find((i: { disclosureId: string }) => i.disclosureId === v2)).toMatchObject({ isCurrentEffective: true, remittanceStatus: 'PUBLISHED', version: 2 });
      for (const surface of [current, (await portal(ctx.http, '/history').expect(200)).body]) expect(JSON.stringify(surface)).not.toContain(v1);
    });
  });

  it.each<[Blocked]>([['UNCERTAIN'], ['REJECTED']])('K1-3 bağlı düzeltme (%s) kapatılınca önceki yayımlanmış bildirim güncel kalır; aynı bildirim için yeni düzeltme hazırlanıp yayımlanır', async (kind) => {
    const key = `k13-${kind.toLowerCase()}`;
    await withHttp((n) => (n === 2 ? BLOCKED_REPLY[kind]() : OK(n)), async (ctx) => {
      const { v1, v2 } = await publishedWithCorrection(ctx, key);
      await block(ctx, v2, kind);
      const live = await persisted(v1);
      const before = await persisted(v2);
      expect(before.version.supersedesVersionId).toBe(v1);
      await closeSend(ctx.http, v2, uP1, 'SEND_FAILED').expect(201);

      const after = await persisted(v2);
      expect(after.version).toEqual({ ...before.version, status: 'CANCELLED', supersedesVersionId: null, cancelledAt: after.version.cancelledAt, updatedAt: after.version.updatedAt });
      expect(after.audits.find((a) => a.action === AUDIT_CLOSED)!.metadata).toMatchObject({ releasedSupersedesVersionId: v1 });
      // Önceki bildirime hiçbir şey yazılmadı; müvekkil onu görmeye devam eder.
      expect(await persisted(v1)).toEqual(live);
      expect((await rootOf(v1)).root.currentVersionId).toBe(v1);
      const current = (await portal(ctx.http).expect(200)).body;
      expect(current.items.find((i: { disclosureId: string }) => i.disclosureId === v1)).toMatchObject({ isCurrentEffective: true });
      expect(JSON.stringify(current)).not.toContain(v2);

      await detail(ctx.http, v1).expect(200).expect((r) => expect(r.body.actions).toMatchObject({ canCreateCorrection: true, canReverse: true }));
      const v3 = (await officePost(ctx.http, v1, 'corrections', uP1, { correctionReason: 'Sentetik ikinci düzeltme' }).expect(201)).body.disclosureVersionId as string;
      expect(v3).not.toBe(v2);
      expect((await persisted(v3)).version).toMatchObject({ status: 'DRAFT', supersedesVersionId: v1, approvedRecipientEmail: null, officeApprovedById: null, contentApprovedById: null });
      await advanceExisting(ctx, v3, recipient(key), 'CONTENT_APPROVED');
      await post(ctx.http, v3, 'publish', uP1).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
      expect(providerCalls).toHaveLength(3);
      expect((await rootOf(v1)).versions.map((v) => [v.version, v.status])).toEqual([[1, 'SUPERSEDED'], [2, 'CANCELLED'], [3, 'PUBLISHED']]);
    });
  });

  it('K1-4 yanıt vermeden kesilen düzeltme gönderimi önceki bildirimin geri alınmasını kilitler; düzeltme kapatılınca kilit çözülür', async () => {
    const key = 'k14';
    await withHttp((n) => (n === 2 ? BROKEN() : OK(n)), async (ctx) => {
      const { v1, v2 } = await publishedWithCorrection(ctx, key);
      await block(ctx, v2, 'CLAIMED');
      await post(ctx.http, v1, 'reverse', uP2, { correctionReason: REVERSE_REASON }).expect(409).expect((r) => expect(r.body.code).toBe(CONCURRENT));
      await closeSend(ctx.http, v2, uP1, 'SEND_PENDING').expect(201).expect((r) => expect(r.body.mayHaveReachedClient).toBe(true));
      await post(ctx.http, v1, 'reverse', uP2, { correctionReason: REVERSE_REASON }).expect(201);
      expect((await rootOf(v1)).versions.map((v) => [v.version, v.status, v.supersedesVersionId])).toEqual([[1, 'REVERSED', null], [2, 'CANCELLED', null]]);
      // Kök ölmedi: son kapanmış sürümden yeni bildirim hazırlanır.
      await officePost(ctx.http, v2, 'reissue', uP1).expect(201).expect((r) => expect(r.body).toMatchObject({ version: 3, status: 'DRAFT' }));
      expect(providerCalls).toHaveLength(2);
    });
  });

  // ── K1 — SÜREN GÖNDERİM ────────────────────────────────────────────────────────────────────────────────────
  it('K1-5 sağlayıcı çağrısı hâlâ sürüyor olabilecekken (ilk 15 dakika) kapatılamaz; süre dolunca kapatılır', async () => {
    await withHttp(BROKEN, async (ctx) => {
      const { id } = await advance(ctx, 'k15', 'CONTENT_APPROVED');
      await post(ctx.http, id, 'publish', uP1).expect(500);
      const before = await persisted(id);
      const claimedAt = before.version.sendRequestedAt!.getTime();
      const availableAt = claimedAt + 15 * MINUTE;
      await detail(ctx.http, id).expect(200).expect((r) => expect(r.body.sendClosure).toEqual({
        state: 'SEND_IN_PROGRESS', canClose: false, availableAt: new Date(availableAt).toISOString(), mayHaveReachedClient: true,
      }));
      await closeSend(ctx.http, id, uP1, 'SEND_PENDING').expect(409).expect((r) => expect(r.body.code).toBe(IN_PROGRESS));
      await atClock(availableAt - 1, () => closeSend(ctx.http, id, uP1, 'SEND_PENDING').expect(409).expect((r) => expect(r.body.code).toBe(IN_PROGRESS)));
      expect(await persisted(id)).toEqual(before);
      await atClock(availableAt, () => closeSend(ctx.http, id, uP1, 'SEND_PENDING').expect(201));
      expect((await persisted(id)).version.status).toBe('CANCELLED');
      expect(providerCalls).toHaveLength(1);
    });
  });

  it.each<[string, (n: number) => unknown, string]>([
    ['kabul', OK, AUDIT_SENT],
    ['belirsiz hata', INDETERMINATE, AUDIT_FAILED],
    ['kesin ret', REJECTED, AUDIT_FAILED],
  ])('K1-6 sağlayıcının yanıtı (%s) kapatmadan SONRA gelirse kanıt kaybolmaz: yalnız denetim kaydı eklenir, kapatılmış satır ve durumu değişmez, sürüm yayımlanmaz', async (_name, late, action) => {
    let closedState: Awaited<ReturnType<typeof persisted>> | null = null;
    let id = '';
    await withHttp(async (n, ctx) => {
      const claimedAt = (await persisted(id)).version.sendRequestedAt!.getTime();
      await atClock(claimedAt + 16 * MINUTE, () => closeSend(ctx.http, id, uP2, 'SEND_PENDING').expect(201));
      closedState = await persisted(id);
      return late(n);
    }, async (ctx) => {
      ({ id } = await advance(ctx, `k16-${action === AUDIT_SENT ? 'kabul' : late === REJECTED ? 'ret' : 'hata'}`, 'CONTENT_APPROVED'));
      await post(ctx.http, id, 'publish', uP1).expect(409).expect((r) => expect(r.body.code).toBe(TERMINAL));
      const after = await persisted(id);
      expect(closedState!.version.status).toBe('CANCELLED');
      expect(after.version).toEqual(closedState!.version);
      const known = new Set(closedState!.audits.map((a) => a.id));
      expect(after.audits.filter((a) => known.has(a.id))).toEqual(closedState!.audits);
      const added = after.audits.filter((a) => !known.has(a.id));
      expect(added).toHaveLength(1);
      expect(added[0]).toMatchObject({ action, actorType: 'SYSTEM', userId: null, decisionResult: 'ALLOWED' });
      expect(added[0].metadata).toMatchObject({
        provider: 'smtp', sendRequestedAt: after.version.sendRequestedAt!.toISOString(),
        ...(action === AUDIT_SENT
          ? { providerMessageId: 'smtp-sc-1', providerAcceptedAt: expect.any(String) }
          : { deliveryOutcome: late === REJECTED ? 'REJECTED' : 'INDETERMINATE' }),
      });
      const events = (await timeline(ctx.http, id).expect(200)).body.events as Array<{ type: string }>;
      expect(events.filter((e) => ['SEND_CLOSED', 'PROVIDER_ACCEPTED', 'SEND_FAILED'].includes(e.type)).map((e) => e.type))
        .toEqual(['SEND_CLOSED', action === AUDIT_SENT ? 'PROVIDER_ACCEPTED' : 'SEND_FAILED']);
      await post(ctx.http, id, 'retry-publication', uP1).expect(409);
      await post(ctx.http, id, 'publish', uP1).expect(409);
      expect(await persisted(id)).toEqual(after);
      expect(providerCalls).toHaveLength(1);
    });
  });

  // ── K1 — OLUMSUZ ───────────────────────────────────────────────────────────────────────────────────────────
  it.each<[Stage]>(STAGES.map((stage): [Stage] => [stage]))('K1-7 hiç gönderilmemiş sürüm (%s) kapatma komutuyla kapanmaz; onun yolu iptaldir ve iptal kendi denetim eylemini yazar', async (stage) => {
    await withHttp(OK, async (ctx) => {
      const { id } = await advance(ctx, `k17-${stage.toLowerCase().replace(/_/g, '')}`, stage);
      const before = await persisted(id);
      await detail(ctx.http, id).expect(200).expect((r) => {
        expect(r.body.sendClosure).toBeNull();
        expect(r.body.actions.canCancel).toBe(true);
      });
      await closeSend(ctx.http, id, uP1, 'SEND_PENDING').expect(409).expect((r) => expect(r.body.code).toBe(CLOSE_NOT_ALLOWED));
      expect(await persisted(id)).toEqual(before);
      await post(ctx.http, id, 'cancel', uP1, { reason: 'Sentetik iptal', expectedStatus: stage }).expect(201);
      const cancelled = await persisted(id);
      expect(cancelled.audits.filter((a) => a.action === 'CLIENT_FINANCIAL_DISCLOSURE_CANCELLED')).toHaveLength(1);
      expect(cancelled.audits.filter((a) => a.action === AUDIT_CLOSED)).toHaveLength(0);
      await detail(ctx.http, id).expect(200).expect((r) => {
        expect(r.body.delivery.state).toBe('NOT_REQUESTED');
        expect(r.body.sendClosure).toBeNull();
        expect(r.body).not.toHaveProperty('sendClosed');
      });
      expect(providerCalls).toHaveLength(0);
    });
  });

  it('K1-8 yayımlanmış, yerine geçilmiş, geri alınmış ve iptal edilmiş sürüm kapatılamaz', async () => {
    await withHttp(OK, async (ctx) => {
      const refused = async (id: string, code: string) => {
        const before = await persisted(id);
        for (const expected of ['SEND_PENDING', 'SEND_FAILED']) {
          await closeSend(ctx.http, id, uP1, expected).expect(409).expect((r) => expect(r.body.code).toBe(code));
        }
        expect(await persisted(id)).toEqual(before);
        await detail(ctx.http, id).expect(200).expect((r) => expect(r.body.sendClosure).toBeNull());
      };
      const { v1, v2 } = await publishedWithCorrection(ctx, 'k18');
      await refused(v1, CLOSE_NOT_ALLOWED); // PUBLISHED
      await post(ctx.http, v2, 'publish', uP1).expect(201);
      await refused(v1, TERMINAL); // SUPERSEDED
      await post(ctx.http, v2, 'reverse', uP2, { correctionReason: REVERSE_REASON }).expect(201);
      await refused(v2, TERMINAL); // REVERSED
      const { id } = await advance(ctx, 'k18-iptal', 'DRAFT');
      await post(ctx.http, id, 'cancel', uP1, { reason: 'Sentetik iptal', expectedStatus: 'DRAFT' }).expect(201);
      await refused(id, TERMINAL); // CANCELLED
      expect(providerCalls).toHaveLength(2);
    });
  });

  it('K1-9 yetki ve girdi: onaycı olmayan, görüntüleyici, başka büro, oturumsuz; gerekçesiz / aşırı uzun gerekçe ve tutmayan durum reddedilir; hiçbir kayıt değişmez', async () => {
    await withHttp(INDETERMINATE, async (ctx) => {
      const { id } = await blocked(ctx, 'k19', 'UNCERTAIN');
      const before = await persisted(id);
      const audits = await auditCount();
      await closeSend(ctx.http, id, uL, 'SEND_FAILED').expect(403).expect((r) => expect(r.body.code).toBe('DISCLOSURE_PUBLICATION_NOT_ELIGIBLE'));
      await closeSend(ctx.http, id, uReq, 'SEND_FAILED').expect(403).expect((r) => expect(r.body.code).toBe('DISCLOSURE_PUBLICATION_NOT_ELIGIBLE'));
      await closeSend(ctx.http, id, uViewer, 'SEND_FAILED').expect(403).expect((r) => expect(r.body.code).toBe('VIEWER_WRITE_DENIED'));
      const foreign = await closeSend(ctx.http, id, uForeign, 'SEND_FAILED').expect(404);
      const missing = await closeSend(ctx.http, `yok-${S}`, uP1, 'SEND_FAILED').expect(404);
      expect(foreign.body).toEqual(missing.body);
      await request(ctx.http.getHttpServer()).post(`/client-financial-disclosures/${id}/close-send`).send({ reason: CLOSE_REASON, expectedStatus: 'SEND_FAILED' }).expect(403);
      for (const reason of ['', '   ', '\n\t', 'g'.repeat(501), undefined, 7, null]) {
        await post(ctx.http, id, 'close-send', uP1, { reason, expectedStatus: 'SEND_FAILED' }).expect(400);
      }
      for (const expectedStatus of ['DRAFT', 'CONTENT_APPROVED', 'PUBLISHED', 'CANCELLED', '', undefined]) {
        await post(ctx.http, id, 'close-send', uP1, { reason: CLOSE_REASON, expectedStatus }).expect(400);
      }
      await post(ctx.http, id, 'close-send', uP1, { reason: CLOSE_REASON, expectedStatus: 'SEND_FAILED', deliveryEvidence: 'REJECTED' }).expect(400);
      // Ekranın gördüğü durum kayıtla tutmuyor.
      await closeSend(ctx.http, id, uP1, 'SEND_PENDING').expect(409).expect((r) => expect(r.body.code).toBe(CONCURRENT));
      // Sunucu savunması HTTP doğrulamasından bağımsızdır: servis de gerekçesiz / aşırı uzun gerekçeyi reddeder.
      for (const reason of ['', '   ', 'g'.repeat(501), undefined as unknown as string]) {
        await expect(ctx.module.get(ClientFinancialDisclosurePublicationService).closeClaimedSend({
          tenantId: tA, disclosureVersionId: id, actorUserId: uP1, reason, expectedStatus: 'SEND_FAILED',
        })).rejects.toMatchObject({ code: 'DISCLOSURE_PUBLICATION_SEND_CLOSE_NOT_ALLOWED' });
      }
      expect(await persisted(id)).toEqual(before);
      expect(await auditCount()).toBe(audits);
      // 500 karakter kabul edilir.
      await closeSend(ctx.http, id, uP1, 'SEND_FAILED', 'g'.repeat(500)).expect(201);
      expect(providerCalls).toHaveLength(1);
    });
  });

  it('K1-10 yayın bayrağı kapalıyken çalışır (kapatma gönderim yapmaz); yazım bayrağı kapalıyken reddedilir ve ekranda gösterilmez', async () => {
    await withHttp(INDETERMINATE, async (ctx) => {
      const { id } = await blocked(ctx, 'k110', 'UNCERTAIN');
      const before = await persisted(id);
      process.env[CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG] = 'false';
      try {
        process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG] = 'false';
        await closeSend(ctx.http, id, uP1, 'SEND_FAILED').expect(403).expect((r) => expect(r.body.code).toBe('DISCLOSURE_WRITE_NOT_ENABLED'));
        await detail(ctx.http, id).expect(200).expect((r) => expect(r.body.sendClosure).toMatchObject({ state: 'AVAILABLE', canClose: false }));
        expect(await persisted(id)).toEqual(before);
        process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG] = 'true';
        await closeSend(ctx.http, id, uP1, 'SEND_FAILED').expect(201);
      } finally {
        process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG] = 'true';
        process.env[CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG] = 'true';
      }
      expect(providerCalls).toHaveLength(1);
    });
  });

  // ── K1 — EŞZAMANLILIK VE BÜTÜNLÜK ─────────────────────────────────────────────────────────────────────────
  it('K1-11 eşzamanlı iki kapatma: tam biri başarılı, öteki 409; tek denetim kaydı', async () => {
    await withHttp(INDETERMINATE, async (ctx) => {
      const { id } = await blocked(ctx, 'k111', 'UNCERTAIN');
      const results = await Promise.all([closeSend(ctx.http, id, uP1, 'SEND_FAILED'), closeSend(ctx.http, id, uP2, 'SEND_FAILED')]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
      const state = await persisted(id);
      expect(state.version.status).toBe('CANCELLED');
      expect(state.audits.filter((a) => a.action === AUDIT_CLOSED)).toHaveLength(1);
      expect(providerCalls).toHaveLength(1);
    });
  });

  it.each([1, 2, 3, 4])('K1-12 eşzamanlı kapatma + yeniden gönderim (tur %i): tek uç sonuç; ya kapanır ve e-posta yeniden gitmez ya bir kez gönderilip yayımlanır', async (round) => {
    await withHttp((n) => (n === 1 ? REJECTED() : OK(n)), async (ctx) => {
      const { id } = await blocked(ctx, `k112-${round}`, 'REJECTED');
      const calls = [
        () => closeSend(ctx.http, id, uP2, 'SEND_FAILED').then((r) => ({ name: 'close', status: r.status })),
        () => post(ctx.http, id, 'retry-publication', uP1).then((r) => ({ name: 'retry', status: r.status })),
      ];
      if (round % 2 === 1) calls.reverse();
      const results = await Promise.all(calls.map((call) => call()));
      const status = Object.fromEntries(results.map((r) => [r.name, r.status]));
      const state = await persisted(id);
      if (status.close === 201) {
        expect(status.retry).toBe(409);
        expect(state.version).toMatchObject({ status: 'CANCELLED', providerMessageId: null, publishedAt: null });
        expect(providerCalls).toHaveLength(1);
      } else {
        expect(status).toEqual({ close: 409, retry: 201 });
        expect(state.version.status).toBe('PUBLISHED');
        expect(providerCalls).toHaveLength(2);
      }
      expect(state.audits.filter((a) => a.action === AUDIT_CLOSED)).toHaveLength(status.close === 201 ? 1 : 0);
    });
  });

  it.each([1, 2, 3, 4])('K1-13 eşzamanlı kapatma + önceki bildirimin geri alınması (tur %i): iki işlem de tek kez ve tutarlı sonuçlanır; kilitlenme yok', async (round) => {
    await withHttp((n) => (n === 2 ? INDETERMINATE() : OK(n)), async (ctx) => {
      const { v1, v2 } = await publishedWithCorrection(ctx, `k113-${round}`);
      await block(ctx, v2, 'UNCERTAIN');
      const calls = [
        () => closeSend(ctx.http, v2, uP2, 'SEND_FAILED').then((r) => r.status),
        () => post(ctx.http, v1, 'reverse', uP1, { correctionReason: REVERSE_REASON }).then((r) => r.status),
      ];
      if (round % 2 === 1) calls.reverse();
      expect(await Promise.all(calls.map((call) => call()))).toEqual([201, 201]);
      const { root, versions } = await rootOf(v1);
      expect(versions.map((v) => [v.version, v.status, v.supersedesVersionId])).toEqual([[1, 'REVERSED', null], [2, 'CANCELLED', null]]);
      expect(root.currentVersionId).toBe(v1);
      expect((await persisted(v2)).audits.filter((a) => a.action === AUDIT_CLOSED)).toHaveLength(1);
      expect((await persisted(v1)).audits.filter((a) => a.action === 'CLIENT_FINANCIAL_DISCLOSURE_REVERSED')).toHaveLength(1);
      expect(providerCalls).toHaveLength(2);
    });
  });

  it('K1-14 denetim kaydı yazılamazsa kapatma bütünüyle geri sarılır', async () => {
    let attempts = 0;
    const wrap = (client: PrismaClient) => client.$extends({ query: { auditLog: { async create({ args, query }) {
      if ((args.data as { action?: string }).action === AUDIT_CLOSED) { attempts += 1; throw new Error('isolated audit write fault'); }
      return query(args);
    } } } }) as unknown as PrismaClient;
    await withHttp(INDETERMINATE, async (ctx) => {
      const { id } = await blocked(ctx, 'k114', 'UNCERTAIN');
      const before = await persisted(id);
      await closeSend(ctx.http, id, uP1, 'SEND_FAILED').expect(500);
      expect(attempts).toBe(1);
      expect(await persisted(id)).toEqual(before);
      expect(before.version.status).toBe('SEND_FAILED');
    }, { wrap });
  });

  // ── K2 — SAĞLAYICI KABUL KANITLI SÜRÜM ────────────────────────────────────────────────────────────────────
  it('K2-1 kabul edilmiş ama yayın kapısı düşmüş sürüm kapatılamaz: kanıt silinmez, e-posta ikinci kez gitmez, yayımlandı yazılmaz; kapı tutunca aynı kanıtla yayımlanır', async () => {
    const key = 'k21';
    await withHttp(async (n) => { await setCollection(key, 'CANCELLED'); return OK(n); }, async (ctx) => {
      const { id } = await advance(ctx, key, 'CONTENT_APPROVED');
      await post(ctx.http, id, 'publish', uP1).expect(409).expect((r) => expect(r.body.code).toBe('DISCLOSURE_PUBLICATION_SOURCE_CHANGED'));
      const before = await persisted(id);
      expect(before.version).toMatchObject({ status: 'SEND_PENDING', providerMessageId: 'smtp-sc-1', publishedAt: null });
      expect(before.version.providerAcceptedAt).toBeInstanceOf(Date);
      expect(before.audits.filter((a) => a.action === AUDIT_SENT)).toHaveLength(1);
      await detail(ctx.http, id).expect(200).expect((r) => {
        expect(r.body.delivery.state).toBe('PROVIDER_ACCEPTED');
        expect(r.body.sendClosure).toEqual({ state: 'PROVIDER_ACCEPTED', canClose: false, availableAt: null, mayHaveReachedClient: true });
      });

      // Hiçbir komut kanıtı silmez, e-postayı yeniden göndermez, kapı düşükken yayımlandı yazmaz. Süre geçmesi de değiştirmez.
      const later = before.version.sendRequestedAt!.getTime() + 24 * 60 * MINUTE;
      const attempts: Array<() => PromiseLike<{ status: number; body: { code?: string } }>> = [
        () => closeSend(ctx.http, id, uP1, 'SEND_PENDING'),
        () => atClock(later, () => closeSend(ctx.http, id, uP1, 'SEND_PENDING')),
        () => post(ctx.http, id, 'cancel', uP1, { reason: 'Sentetik iptal', expectedStatus: 'SEND_PENDING' }),
        () => post(ctx.http, id, 'publish', uP1),
        () => post(ctx.http, id, 'retry-publication', uP1),
        () => post(ctx.http, id, 'reverse', uP1, { correctionReason: REVERSE_REASON }),
        () => officePost(ctx.http, id, 'reissue', uP1),
      ];
      const codes: Array<string | undefined> = [];
      for (const attempt of attempts) {
        const response = await attempt();
        expect(response.status).toBe(409);
        codes.push(response.body.code);
        expect(await persisted(id)).toEqual(before);
      }
      expect(codes.slice(0, 2)).toEqual([CLOSE_NOT_ALLOWED, CLOSE_NOT_ALLOWED]);
      expect(providerCalls).toHaveLength(1);

      // Kapı yeniden tuttu: yayın AYNI kanıtla, yeni e-posta olmadan tamamlanır.
      await setCollection(key, 'CONFIRMED');
      await post(ctx.http, id, 'retry-publication', uP1).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
      const done = await persisted(id);
      expect(done.version).toMatchObject({ providerMessageId: 'smtp-sc-1', providerAcceptedAt: before.version.providerAcceptedAt, sendRequestedAt: before.version.sendRequestedAt });
      expect(done.audits.filter((a) => a.action === AUDIT_SENT)).toEqual(before.audits.filter((a) => a.action === AUDIT_SENT));
      expect(providerCalls).toHaveLength(1);
    });
  });

  it('K2-2 gönderim sırasında alıcı mührü değişmiş ama sağlayıcı kabul etmiş sürüm de kapatılamaz (kanıtı "belirsiz" görünse bile e-posta kabul edilmiştir)', async () => {
    const key = 'k22';
    let id = '';
    await withHttp(async (n) => {
      await sql(`UPDATE "ClientFinancialDisclosureVersion" SET "approvedRecipientEmail" = 'baska-${S}@example.test' WHERE id = '${id}'`);
      return OK(n);
    }, async (ctx) => {
      ({ id } = await advance(ctx, key, 'CONTENT_APPROVED'));
      await post(ctx.http, id, 'publish', uP1).expect(409).expect((r) => expect(r.body.code).toBe('DISCLOSURE_PUBLICATION_RECIPIENT_CHANGED'));
      await ageClaim(id);
      const before = await persisted(id);
      expect(before.version).toMatchObject({ status: 'SEND_PENDING', providerMessageId: 'smtp-sc-1', sendFailureCode: 'DISCLOSURE_SEND_SEAL_CHANGED' });
      await detail(ctx.http, id).expect(200).expect((r) => {
        expect(r.body.delivery.state).toBe('RECONCILIATION_REQUIRED');
        expect(r.body.sendClosure).toMatchObject({ state: 'PROVIDER_ACCEPTED', canClose: false });
      });
      await closeSend(ctx.http, id, uP1, 'SEND_PENDING').expect(409).expect((r) => expect(r.body.code).toBe(CLOSE_NOT_ALLOWED));
      expect(await persisted(id)).toEqual(before);
      expect(providerCalls).toHaveLength(1);
    });
  });

  it('K2-3 kabul kanıtı yalnız denetim kaydında kalmışsa da kapatılamaz (satırdaki alanlar boş olsa bile)', async () => {
    await withHttp(BROKEN, async (ctx) => {
      const { id } = await blocked(ctx, 'k23', 'CLAIMED');
      const { version } = await persisted(id);
      await prisma.auditLog.create({ data: {
        tenantId: tA, action: AUDIT_SENT, entityType: 'ClientFinancialDisclosureVersion', entityId: id, actorType: 'SYSTEM', decisionResult: 'ALLOWED',
        reasonCode: AUDIT_SENT, metadata: { disclosureId: version.disclosureId, version: 1, provider: 'smtp', providerMessageId: 'smtp-sentetik' },
      } });
      const before = await persisted(id);
      await detail(ctx.http, id).expect(200).expect((r) => expect(r.body.sendClosure).toMatchObject({ state: 'PROVIDER_ACCEPTED', canClose: false }));
      await closeSend(ctx.http, id, uP1, 'SEND_PENDING').expect(409).expect((r) => expect(r.body.code).toBe(CLOSE_NOT_ALLOWED));
      expect(await persisted(id)).toEqual(before);
    });
  });

  // ── OFF/OD-11 — ONAYLAR AYRI KİŞİLERDEN GELMİYORSA GÖNDERİM YOK ─────────────────────────────────────────────
  // Kayıt üç ayrı kişiyle gerçek komutlarla ilerler; kişi eşitliği (kart düzeltilince) sonradan belli olur. Bütün kimlikler sentetiktir.
  describe.each([['KAPALI', false], ['AÇIK', true]] as const)('OD-11 gönderimde kişi ayrılığı (kimlik kanıtı anahtarı %s)', (_label, required) => {
    const SAME_PERSON = 'DISCLOSURE_PUBLICATION_SAME_PERSON_APPROVAL';
    const flag = scopeFlag(APPROVAL_IDENTITY_PROOF_FLAG);
    const tag = required ? 'a' : 'k';
    /** [talep eden, ofis onaycısı, içerik onaycısı] kişi numaraları; `null` = kartta TCKN yok. */
    type People = readonly [number | null, number | null, number | null];
    const setPeople = async (people: People) => {
      for (const [index, userId] of [uReq, uP1, uP2].entries()) {
        const n = people[index];
        await prisma.lawyer.update({ where: { userId }, data: { tckn: n === null ? null : syntheticTckn(n) } });
      }
    };
    const reveal = async (people: People) => { await setPeople(people); if (required) flag.on(); };
    const SAME: ReadonlyArray<[string, People]> = [
      ['talep eden = ofis onaycısı', [1, 1, 2]],
      ['ofis onaycısı = içerik onaycısı', [1, 2, 2]],
      ['talep eden = içerik onaycısı', [1, 2, 1]],
      ['üçü aynı kişi', [1, 1, 1]],
    ];
    /** Üç ofis yüzeyi aynı sonucu gösterir. */
    const screen = async (ctx: Ctx, id: string) => {
      const { disclosureId } = (await persisted(id)).version;
      const read = (await detail(ctx.http, id).expect(200)).body;
      const listed = (await officeGet(ctx.http, '').expect(200)).body.items.find((i: { versionId: string }) => i.versionId === id);
      const past = (await officeGet(ctx.http, `/disclosures/${disclosureId}/history`).expect(200)).body.items.find((i: { versionId: string }) => i.versionId === id);
      for (const row of [listed, past]) {
        expect(row.actions).toMatchObject({ canPublish: read.actions.canPublish, canRetryPublication: read.actions.canRetryPublication });
      }
      return { canPublish: read.actions.canPublish, canRetryPublication: read.actions.canRetryPublication, samePersonApproval: read.samePersonApproval, approvalIdentityUnproven: read.approvalIdentityUnproven };
    };
    const refused = async (ctx: Ctx, id: string, command: 'publish' | 'retry-publication', code = SAME_PERSON) => {
      const before = await persisted(id);
      const calls = providerCalls.length;
      const response = await post(ctx.http, id, command, uP1);
      expect([response.status, response.body.code]).toEqual([403, code]);
      if (code === SAME_PERSON) expect(response.body.message).toContain('Gönderimi kapat');
      expect(await persisted(id)).toEqual(before);
      expect(providerCalls).toHaveLength(calls);
    };

    beforeAll(async () => {
      await prisma.lawyer.upsert({
        where: { userId: uReq }, update: {},
        create: { id: `lw-${uReq}`, tenantId: tA, userId: uReq, name: 'L', surname: 'LAWYER', lawyerRank: 'LAWYER' },
      });
      await prisma.staffMember.deleteMany({ where: { userId: uReq } }); // kişi numarası bundan sonra yalnız avukat kartındadır
    });
    beforeEach(async () => { flag.off(); await setPeople([1, 2, 3]); });
    afterAll(async () => { flag.restore(); await setPeople([1, 2, 3]); });

    it.each(SAME)('SP-1 %s: kesin reddedilmiş gönderim yeniden gönderilmez (403); kapatma ve yeni sürüm yolu çalışır', async (_name, people) => {
      await withHttp((n) => (n === 1 ? REJECTED() : OK(n)), async (ctx) => {
        const { id } = await blocked(ctx, `sp1${tag}${people.join('')}`, 'REJECTED');
        expect(await screen(ctx, id)).toEqual({ canPublish: false, canRetryPublication: true, samePersonApproval: undefined });
        await reveal(people);
        expect(await screen(ctx, id)).toEqual({ canPublish: false, canRetryPublication: false, samePersonApproval: true });
        await refused(ctx, id, 'retry-publication');
        await detail(ctx.http, id).expect(200).expect((r) => expect(r.body.sendClosure).toMatchObject({ state: 'AVAILABLE', canClose: true }));
        await closeSend(ctx.http, id, uP1, 'SEND_FAILED').expect(201);
        await officePost(ctx.http, id, 'reissue', uP1).expect(201).expect((r) => expect(r.body.status).toBe('DRAFT'));
        expect(providerCalls).toHaveLength(1);
      });
    });

    it.each(SAME)('SP-2 %s: ilk yayın da durur (403); hiç gönderilmemiş sürüm iptal edilir', async (_name, people) => {
      await withHttp(OK, async (ctx) => {
        const { id } = await advance(ctx, `sp2${tag}${people.join('')}`, 'CONTENT_APPROVED');
        expect((await screen(ctx, id)).canPublish).toBe(true);
        await reveal(people);
        expect(await screen(ctx, id)).toEqual({ canPublish: false, canRetryPublication: false, samePersonApproval: true });
        await refused(ctx, id, 'publish');
        await post(ctx.http, id, 'cancel', uP1, { reason: 'Sentetik iptal', expectedStatus: 'CONTENT_APPROVED' }).expect(201);
        expect(providerCalls).toHaveLength(0);
      });
    });

    it('SP-3 gönderim niyeti yazıldıktan sonra belli olan eşitlik de sağlayıcı çağrısından önce durur (hiç gönderilmemiş ve yeniden deneme için serbest bırakılmış SEND_PENDING)', async () => {
      await withHttp(REJECTED, async (ctx) => {
        const { id: unsent } = await advance(ctx, `sp3u${tag}`, 'SEND_PENDING');
        const { id: released } = await blocked(ctx, `sp3r${tag}`, 'RELEASED');
        await reveal([1, 1, 2]);
        for (const id of [unsent, released]) {
          expect(await screen(ctx, id)).toEqual({ canPublish: false, canRetryPublication: false, samePersonApproval: true });
          await refused(ctx, id, 'publish');
        }
        await post(ctx.http, unsent, 'cancel', uP1, { reason: 'Sentetik iptal', expectedStatus: 'SEND_PENDING' }).expect(201);
        await closeSend(ctx.http, released, uP1, 'SEND_PENDING').expect(201);
        expect(providerCalls).toHaveLength(1);
      });
    });

    // R06 / S34: onaylayanlardan birinin kişi kimliği kanıtsızsa "ayrı kişi" bilinemez; gönderim bekler, kart tamamlanınca sürer.
    it.each<[string, People]>([
      ['talep edenin', [null, 2, 3]],
      ['ofis onaylayıcısının', [1, null, 3]],
      ['hiçbirinin', [null, null, null]],
    ])('SP-4 %s kimliği kanıtlı değil: yeniden gönderim ve ilk yayın 403; ekran nedenini gösterir; kart tamamlanınca ikisi de çalışır', async (_name, people) => {
      await withHttp((n) => (n === 1 ? REJECTED() : OK(n)), async (ctx) => {
        const key = `sp4n${tag}${people.map((n) => n ?? 'x').join('')}`;
        const { id: failed } = await blocked(ctx, key, 'REJECTED');
        const { id: first } = await advance(ctx, `${key}b`, 'CONTENT_APPROVED');
        await reveal(people);
        for (const id of [failed, first]) {
          expect(await screen(ctx, id)).toEqual({ canPublish: false, canRetryPublication: false, approvalIdentityUnproven: true });
        }
        await refused(ctx, failed, 'retry-publication', 'DISCLOSURE_PUBLICATION_IDENTITY_UNPROVEN');
        await refused(ctx, first, 'publish', 'DISCLOSURE_PUBLICATION_IDENTITY_UNPROVEN');
        await setPeople([1, 2, 3]);
        await post(ctx.http, failed, 'retry-publication', uP1).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
        await post(ctx.http, first, 'publish', uP1).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
      });
    });

    it.each<[string, People]>([
      ['üç ayrı kişi', [1, 2, 3]],
    ])('SP-4 %s: yeniden gönderim ve ilk yayın çalışır', async (_name, people) => {
      await withHttp((n) => (n === 1 ? REJECTED() : OK(n)), async (ctx) => {
        const key = `sp4${tag}${people.map((n) => n ?? 'x').join('')}`;
        const { id: failed } = await blocked(ctx, key, 'REJECTED');
        const { id: first } = await advance(ctx, `${key}b`, 'CONTENT_APPROVED');
        await reveal(people);
        expect(await screen(ctx, failed)).toEqual({ canPublish: false, canRetryPublication: true, samePersonApproval: undefined });
        expect(await screen(ctx, first)).toEqual({ canPublish: true, canRetryPublication: false, samePersonApproval: undefined });
        await post(ctx.http, failed, 'retry-publication', uP1).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
        await post(ctx.http, first, 'publish', uP1).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
        expect(providerCalls).toHaveLength(3);
      });
    });

    it('SP-5 sonucu belirsiz gönderim 409 kalır; sağlayıcının kabul ettiği gönderimin yayını yeni e-posta olmadan tamamlanır (kapatılamadığı için tek çıkışı budur)', async () => {
      const key = `sp5${tag}`;
      await withHttp(async (n) => {
        if (n === 1) return INDETERMINATE();
        await setCollection(`${key}b`, 'CANCELLED');
        return OK(n);
      }, async (ctx) => {
        const { id: uncertain } = await blocked(ctx, key, 'UNCERTAIN');
        const { id: accepted } = await advance(ctx, `${key}b`, 'CONTENT_APPROVED');
        await post(ctx.http, accepted, 'publish', uP1).expect(409);
        await setCollection(`${key}b`, 'CONFIRMED');
        await reveal([1, 1, 1]);
        await post(ctx.http, uncertain, 'retry-publication', uP1).expect(409).expect((r) => expect(r.body.code).toBe(RECONCILIATION_REQUIRED));
        expect(await screen(ctx, uncertain)).toEqual({ canPublish: false, canRetryPublication: false, samePersonApproval: undefined });
        expect(await screen(ctx, accepted)).toEqual({ canPublish: false, canRetryPublication: true, samePersonApproval: undefined });
        await post(ctx.http, accepted, 'retry-publication', uP1).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
        expect(providerCalls).toHaveLength(2);
      });
    });
  });
});
