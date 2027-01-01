jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('No renderer in F09 exit-path acceptance'); } }));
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
import { CLIENT_FINANCIAL_DISCLOSURE_CHAIN_AUDIT_ACTIONS } from '../client-financial-disclosure-publication.contract';
import { PrismaModule } from '../../../prisma/prisma.module';
import { PrismaService } from '../../../prisma/prisma.service';
import { proveTestIdentities } from '../../office-approval/__tests__/synthetic-tckn.fixture';
import { appointFinanceManager, appointSecondFinanceApprover, grantClientFinance } from '../../../../test/finance-access';

/**
 * F09 R03 PR-3 — ÇIKIŞ YOLLARI (tercih 1, 2, 3). GERÇEK HTTP + GERÇEK Nest bileşimi + GERÇEK PostgreSQL 16.
 *
 * Tercih 1: gönderimi HİÇ sahiplenilmemiş sürüm zorunlu gerekçeyle iptal edilir (`CANCELLED`); bağlı bekleyen ofis
 *   onayı talebi AYNI işlemde kapanır; denetim kaydı kişi ve gerekçeyle yazılır; yarışta tek terminal sonuç, öteki 409.
 * Tercih 2: iptal ya da geri alma sonrası aynı dağıtım için aynı kökte yeni sürüm hazırlanır; iki onay ve alıcı
 *   seçimi baştan alınır; iptal edilen düzeltme taslağında önceki yayımlanmış sürüm güncel kalır.
 * Tercih 3: gönderimi sahiplenilmiş ya da kabul kanıtı olan sürüm iptal EDİLEMEZ (K1 / K2); e-posta ikinci kez gitmez.
 *
 * Sahte olan TEK şey sağlayıcının ağ çağrısı ile kimlik bağdaştırıcılarıdır; gerçek e-posta gönderilmez. Portal
 * listesi gerçek `PortalController` rotalarından okunur. Bütün veriler sentetiktir.
 */
describeDb('F09 R03 PR-3 — çıkış yolları: gerekçeli iptal ve yeni bildirim (HTTP + gerçek PG)', () => {
  jest.setTimeout(120_000);
  const prisma = new PrismaClient();
  const sql = (q: string) => prisma.$executeRawUnsafe(q);

  const S = Math.random().toString(36).slice(2, 10);
  const tA = `ep-t-${S}`;
  const tB = `ep-tb-${S}`;
  const clA = `ep-cl-${S}`;
  const clOther = `ep-cl2-${S}`;
  const caseA = `ep-case-${S}`;
  const ccA = `ep-cc-${S}`;
  const puA = `ep-pu-${S}`;
  const uReq = `ep-req-${S}`; // talep eden; avukat kaydı yok
  const uP1 = `ep-p1-${S}`; // PARTNER
  const uP2 = `ep-p2-${S}`; // PARTNER
  const uL = `ep-l-${S}`; // LAWYER: hazırlamaya yetkili, onaycı DEĞİL
  const uViewer = `ep-v-${S}`; // VIEWER rolü + PARTNER avukat
  const uForeign = `ep-fp-${S}`; // başka kiracının PARTNER'ı

  const CANCEL_REASON = 'Sentetik iptal gerekçesi: alıcı seçimi yeniden yapılacak';
  const CANCEL_NOT_ALLOWED = 'DISCLOSURE_PUBLICATION_CANCEL_NOT_ALLOWED';
  const TERMINAL = 'DISCLOSURE_PUBLICATION_VERSION_TERMINAL';
  const CONCURRENT = 'DISCLOSURE_PUBLICATION_CONCURRENT_TRANSITION';
  const REISSUE_NOT_ALLOWED = 'DISCLOSURE_REISSUE_NOT_ALLOWED';
  const AUDIT_CANCELLED = 'CLIENT_FINANCIAL_DISCLOSURE_CANCELLED';
  const AUDIT_REISSUE = 'CLIENT_FINANCIAL_DISCLOSURE_REISSUE_CREATED';

  // F09 R03 PR-4: onay zinciri adımları (talep / onay) artık kendi denetim kayıtlarını yazar. Bu dosyanın sınadığı
  // gönderim / yayın / iptal kayıtları, zincir kayıtları ayıklanarak eskisiyle AYNI beklentiyle karşılaştırılır.
  const CHAIN_ACTIONS: readonly string[] = Object.values(CLIENT_FINANCIAL_DISCLOSURE_CHAIN_AUDIT_ACTIONS);
  const withoutChain = <T extends { action: string }>(rows: readonly T[]): T[] => rows.filter((row) => !CHAIN_ACTIONS.includes(row.action));

  const providerCalls: Array<{ to: string }> = [];
  const OK = (n: number) => ({ success: true, messageId: `smtp-ep-${n}`, provider: 'smtp', deliveryOutcome: 'ACCEPTED' });
  const REJECTED = () => ({ success: false, errorCode: 'SMTP_550', provider: 'smtp', deliveryOutcome: 'REJECTED' });

  type Ctx = { module: TestingModule; http: INestApplication };
  type Options = { wrap?: (client: PrismaClient) => PrismaClient };

  /** Kaynak kapısı düzeneğiyle aynı kurulum + gerçek portal rotaları; yalnız dış taşıma ve kimlik bağdaştırıcıları sentetik. */
  const withHttp = async (reply: (n: number) => unknown, run: (ctx: Ctx) => Promise<void>, options: Options = {}) => {
    const write = process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG];
    process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG] = 'true';
    const base = new PrismaClient();
    const client = options.wrap ? options.wrap(base) : base;
    const email = new EmailProviderService({
      get: (k: string) => (k === 'EMAIL_PROVIDER' ? 'smtp' : undefined),
    } as unknown as ConfigService);
    jest.spyOn(email, 'send').mockImplementation(async (o) => {
      providerCalls.push({ to: o.to });
      return (await reply(providerCalls.length)) as never;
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
    try {
      await http.init();
      await run({ module, http });
    } finally {
      await http.close();
      await module.close();
      await base.$disconnect();
      if (write === undefined) delete process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG];
      else process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG] = write;
    }
  };

  const colId = (key: string) => `ep-col-${key}-${S}`;
  const dispId = (key: string) => `ep-disp-${key}-${S}`;
  const recipient = (key: string) => `alici-${key}-${S}@example.test`;

  /** CONFIRMED tahsilat + POSTED dağıtım + iki kalem (sentetik tutarlar). */
  const seedSource = async (key: string) => {
    await prisma.clientContact.create({ data: { clientId: clA, type: 'EMAIL', value: recipient(key) } });
    await sql(`INSERT INTO "Collection"("id","tenantId","caseId","amount","currency","type","date","status","idempotencyKey","updatedAt")
      VALUES ('${colId(key)}','${tA}','${caseA}',1200.00,'TRY','TAHSILAT'::"CollectionType",'2026-03-01T09:30:00Z','CONFIRMED'::"CollectionStatus",'ep-idem-${key}-${S}',now())`);
    await sql(`INSERT INTO "CollectionDisposition"("id","tenantId","caseId","collectionId","beneficiaryScope","caseClientId","status","totalAmount","currency","postedAt","createdAt","updatedAt")
      VALUES ('${dispId(key)}','${tA}','${caseA}','${colId(key)}','SINGLE_CASE_CLIENT'::"CollectionDispositionBeneficiaryScope",
        '${ccA}','POSTED'::"CollectionDispositionStatus",1200.00,'TRY','2026-03-02T10:00:00Z',now(),now())`);
    await sql(`INSERT INTO "CollectionDispositionLine"("id","dispositionId","type","amount","createdAt") VALUES
      ('ep-dl-${key}-${S}-a','${dispId(key)}','CLIENT_PAYABLE'::"CollectionDispositionLineType",900.00,now()),
      ('ep-dl-${key}-${S}-b','${dispId(key)}','CONTRACTUAL_FEE_WITHHELD'::"CollectionDispositionLineType",300.00,now())`);
  };
  const cancelCollection = (key: string) =>
    sql(`UPDATE "Collection" SET "status"='CANCELLED'::"CollectionStatus" WHERE "id"='${colId(key)}'`);

  const post = (http: INestApplication, id: string, command: string, actor: string, body: object = {}) =>
    request(http.getHttpServer()).post(`/client-financial-disclosures/${id}/${command}`).set('x-test-user', actor).send(body);
  const closeSend = (http: INestApplication, id: string, actor: string, expectedStatus: string) =>
    post(http, id, 'close-send', actor, { reason: 'Sentetik kapatma gerekçesi', expectedStatus });
  const cancel = (http: INestApplication, id: string, actor: string, expectedStatus: string, reason: unknown = CANCEL_REASON) =>
    post(http, id, 'cancel', actor, { reason, expectedStatus });
  const officePost = (http: INestApplication, id: string, command: 'corrections' | 'reissue', actor: string, body: object = {}, clientId = clA) =>
    request(http.getHttpServer()).post(`/client-financial-disclosures/office/clients/${clientId}/versions/${id}/${command}`).set('x-test-user', actor).send(body);
  const detail = (http: INestApplication, id: string, actor = uP1) =>
    request(http.getHttpServer()).get(`/client-financial-disclosures/office/clients/${clA}/versions/${id}`).set('x-test-user', actor);
  const timeline = (http: INestApplication, id: string, actor = uP1) =>
    request(http.getHttpServer()).get(`/client-financial-disclosures/office/clients/${clA}/versions/${id}/timeline`).set('x-test-user', actor);
  const portal = (http: INestApplication, surface: '' | '/history' = '') =>
    request(http.getHttpServer()).get(`/portal/financial-disclosures${surface}`).set('x-test-portal-user', puA);

  type Stage = 'DRAFT' | 'OFFICE_APPROVAL_PENDING' | 'OFFICE_APPROVED' | 'CONTENT_APPROVAL_PENDING' | 'CONTENT_APPROVED' | 'SEND_PENDING';
  const STAGES: readonly Stage[] = ['DRAFT', 'OFFICE_APPROVAL_PENDING', 'OFFICE_APPROVED', 'CONTENT_APPROVAL_PENDING', 'CONTENT_APPROVED', 'SEND_PENDING'];

  /** Var olan sürümü istenen aşamaya HTTP komutlarıyla taşır (kalıcı gönderim niyeti servis üzerinden). */
  const advanceExisting = async ({ module, http }: Ctx, id: string, key: string, stage: Stage): Promise<string | null> => {
    const reached = (target: Stage) => STAGES.indexOf(stage) >= STAGES.indexOf(target);
    let approvalRequestId: string | null = null;
    if (reached('OFFICE_APPROVAL_PENDING')) {
      approvalRequestId = (await post(http, id, 'request-office-approval', uReq).expect(201)).body.approvalRequestId;
    }
    if (reached('OFFICE_APPROVED')) await post(http, id, 'complete-office-approval', uP1, { approvalRequestId }).expect(201);
    if (reached('CONTENT_APPROVAL_PENDING')) {
      await post(http, id, 'request-content-approval', uReq, { approvedRecipientEmail: recipient(key) }).expect(201);
    }
    if (reached('CONTENT_APPROVED')) await post(http, id, 'complete-content-approval', uP2).expect(201);
    if (reached('SEND_PENDING')) {
      await module.get(ClientFinancialDisclosurePublicationService).beginSend({ tenantId: tA, disclosureVersionId: id, actorUserId: uP1 });
    }
    return approvalRequestId;
  };

  /** Kaynağı kurar, ilk sürümü üretir ve istenen aşamaya taşır. */
  const advance = async (ctx: Ctx, key: string, stage: Stage): Promise<{ id: string; approvalRequestId: string | null }> => {
    await seedSource(key);
    const created = await ctx.module.get(ClientFinancialDisclosureWriterService).createDisclosureVersion({
      tenantId: tA, caseId: caseA, caseClientId: ccA, collectionDispositionId: dispId(key), sendIdempotencyKey: `client-financial-disclosure:${dispId(key)}`,
    });
    return { id: created.versionId, approvalRequestId: await advanceExisting(ctx, created.versionId, key, stage) };
  };

  const published = async (ctx: Ctx, key: string): Promise<string> => {
    const { id } = await advance(ctx, key, 'CONTENT_APPROVED');
    await post(ctx.http, id, 'publish', uP1).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
    return id;
  };

  /** Ret atomikliği kanıtı: sürüm satırı, sürümün onay talepleri ve denetim kayıtları. */
  const persisted = async (id: string) => ({
    version: await prisma.clientFinancialDisclosureVersion.findUniqueOrThrow({ where: { id } }),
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

  beforeAll(async () => {
    process.env[CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG] = 'true';
    await sql(`INSERT INTO "Tenant"("id","name","slug","createdAt","updatedAt") VALUES ('${tA}','EP-${S}','${tA}',now(),now()), ('${tB}','EPB-${S}','${tB}',now(),now())`);
    await sql(`INSERT INTO "Client"("id","tenantId","type","email","updatedAt") VALUES
      ('${clA}','${tA}','PERSON'::"ClientType",'muvekkil-${S}@example.test',now()),
      ('${clOther}','${tA}','PERSON'::"ClientType",'diger-${S}@example.test',now())`);
    await sql(`INSERT INTO "Case"("id","tenantId","fileNumber","type","updatedAt") VALUES ('${caseA}','${tA}','EP-${S}','GENERAL_EXECUTION'::"CaseType",now())`);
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
    await sql(`DELETE FROM "CollectionDispositionLine" WHERE id LIKE 'ep-dl-%${S}%'`);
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

  // ── TERCİH 1 — OLUMLU: gönderimi hiç sahiplenilmemiş sürümün gerekçeli iptali ─────────────────────────────
  it.each<[Stage]>(STAGES.map((stage): [Stage] => [stage]))(
    'C1 iptal: %s durumundaki sahiplenilmemiş sürüm gerekçeyle CANCELLED olur; bağlı bekleyen talep aynı işlemde kapanır; denetim kaydı kişi ve gerekçeyle yazılır',
    async (stage) => {
      await withHttp(OK, async (ctx) => {
        const key = `c1-${stage.toLowerCase().replace(/_/g, '')}`;
        const { id, approvalRequestId } = await advance(ctx, key, stage);
        const before = await persisted(id);
        await detail(ctx.http, id).expect(200).expect((r) => {
          expect(r.body.status).toBe(stage);
          expect(r.body.actions.canCancel).toBe(true);
        });
        // Onaycı yeterliliği olmayan hazırlayıcıya ve talep edene iptal yeteneği gösterilmez.
        await detail(ctx.http, id, uL).expect(200).expect((r) => expect(r.body.actions.canCancel).toBe(false));
        await detail(ctx.http, id, uReq).expect(200).expect((r) => expect(r.body.actions.canCancel).toBe(false));

        const response = await cancel(ctx.http, id, uP2, stage, `  ${CANCEL_REASON}  `).expect(201);
        expect(response.body).toEqual({ disclosureVersionId: id, previousStatus: stage, status: 'CANCELLED', replayed: false });

        const after = await persisted(id);
        expect(after.version.status).toBe('CANCELLED');
        expect(after.version.cancelledAt).toBeInstanceOf(Date);
        expect(after.version).toMatchObject({ sendRequestedAt: null, providerMessageId: null, providerAcceptedAt: null, publishedAt: null });
        // Müvekkile gösterilen gerekçe alanı iptal gerekçesiyle DOLDURULMAZ.
        expect(after.version.correctionReason).toBe(before.version.correctionReason);

        // Denetim kaydı: tek kayıt, kişi + gerekçe + önceki durum.
        const cancelAudits = after.audits.filter((a) => a.action === AUDIT_CANCELLED);
        expect(cancelAudits).toHaveLength(1);
        expect(cancelAudits[0]).toMatchObject({ actorType: 'USER', userId: uP2, decisionResult: 'ALLOWED', entityType: 'ClientFinancialDisclosureVersion' });
        expect(cancelAudits[0].metadata).toMatchObject({
          previousStatus: stage, reason: CANCEL_REASON, approvalRequestClosed: stage === 'OFFICE_APPROVAL_PENDING',
        });

        // Bağlı ofis onayı talebi: bekliyorsa AYNI işlemde kapanır; kararı verilmiş talebe dokunulmaz.
        if (stage === 'DRAFT') {
          expect(after.requests).toHaveLength(0);
        } else if (stage === 'OFFICE_APPROVAL_PENDING') {
          expect(after.requests).toHaveLength(1);
          expect(after.requests[0]).toMatchObject({ id: approvalRequestId, status: 'CANCELLED', approverUserId: null });
          expect(after.requests[0].decidedAt).toBeInstanceOf(Date);
        } else {
          expect(after.requests).toEqual(before.requests);
          expect(after.requests[0]).toMatchObject({ id: approvalRequestId, status: 'APPROVED', approverUserId: uP1 });
        }

        // İptal sonrası hiçbir ilerleme komutu çalışmaz; e-posta gitmez.
        await post(ctx.http, id, 'request-office-approval', uReq).expect(409);
        if (approvalRequestId) await post(ctx.http, id, 'complete-office-approval', uP1, { approvalRequestId }).expect(409);
        await post(ctx.http, id, 'request-content-approval', uReq, { approvedRecipientEmail: recipient(key) }).expect(409);
        await post(ctx.http, id, 'complete-content-approval', uP2).expect(409);
        await post(ctx.http, id, 'publish', uP1).expect(409).expect((r) => expect(r.body.code).toBe(TERMINAL));
        await post(ctx.http, id, 'retry-publication', uP1).expect(409);
        await cancel(ctx.http, id, uP1, stage).expect(409).expect((r) => expect(r.body.code).toBe(TERMINAL));
        expect(await persisted(id)).toEqual(after);
        expect(providerCalls).toHaveLength(0);

        // Ofis okuması: durum, tek iptal olayı; gerekçe ve iç alanlar yüzeye çıkmaz; müvekkil hiçbir yüzeyde görmez.
        const read = await detail(ctx.http, id).expect(200);
        expect(read.body).toMatchObject({ status: 'CANCELLED', isCurrentEffective: false, sourceStatus: null });
        expect(read.body.cancelledAt).toBe(after.version.cancelledAt!.toISOString());
        expect(read.body.actions).toMatchObject({
          canCancel: false, canPublish: false, canRetryPublication: false, canReverse: false, canCreateCorrection: false,
          canRequestOfficeApproval: false, canCompleteOfficeApproval: false, canRequestContentApproval: false, canCompleteContentApproval: false,
        });
        const events = (await timeline(ctx.http, id).expect(200)).body.events as Array<{ type: string; actor: string }>;
        expect(events.filter((e) => e.type === 'CANCELLED')).toEqual([expect.objectContaining({ actor: 'OFFICE_USER' })]);
        for (const body of [read.body, events]) {
          expect(() => assertOfficeDisclosureProjectionSafe(body)).not.toThrow();
          expect(JSON.stringify(body)).not.toContain('Sentetik iptal gerekçesi');
        }
        for (const surface of ['', '/history'] as const) {
          expect(JSON.stringify((await portal(ctx.http, surface).expect(200)).body)).not.toContain(id);
        }
      });
    },
  );

  it('C2 iptal: 500 karakterlik gerekçe kabul edilir; yayın bayrağı kapalıyken de çalışır (iptal gönderim yapmaz)', async () => {
    const publication = process.env[CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG];
    await withHttp(OK, async (ctx) => {
      const { id } = await advance(ctx, 'c2', 'OFFICE_APPROVED');
      process.env[CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG] = 'false';
      try {
        const reason = 'g'.repeat(500);
        await cancel(ctx.http, id, uP1, 'OFFICE_APPROVED', reason).expect(201).expect((r) => expect(r.body.status).toBe('CANCELLED'));
        const state = await persisted(id);
        expect(state.audits.find((a) => a.action === AUDIT_CANCELLED)?.metadata).toMatchObject({ reason });
      } finally {
        process.env[CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG] = publication;
      }
    });
  });

  // ── TERCİH 1 — OLUMSUZ ─────────────────────────────────────────────────────────────────────────────────
  it('C3 iptal yetkisi: onaycı olmayan hazırlayıcı, talep eden, VIEWER, başka kiracı ve kimliksiz istek reddedilir; hiçbir kayıt yazılmaz', async () => {
    await withHttp(OK, async (ctx) => {
      const { id } = await advance(ctx, 'c3', 'OFFICE_APPROVAL_PENDING');
      const before = await persisted(id);
      await cancel(ctx.http, id, uL, 'OFFICE_APPROVAL_PENDING').expect(403)
        .expect((r) => expect(r.body.code).toBe('DISCLOSURE_PUBLICATION_NOT_ELIGIBLE'));
      await cancel(ctx.http, id, uReq, 'OFFICE_APPROVAL_PENDING').expect(403)
        .expect((r) => expect(r.body.code).toBe('DISCLOSURE_PUBLICATION_NOT_ELIGIBLE'));
      await cancel(ctx.http, id, uViewer, 'OFFICE_APPROVAL_PENDING').expect(403)
        .expect((r) => expect(r.body.code).toBe('VIEWER_WRITE_DENIED'));
      await cancel(ctx.http, id, uForeign, 'OFFICE_APPROVAL_PENDING').expect(404) // F09 K10: varlık sızdırmayan ret
        .expect((r) => expect(r.body.code).toBe('DISCLOSURE_PUBLICATION_VERSION_NOT_FOUND'));
      await request(ctx.http.getHttpServer()).post(`/client-financial-disclosures/${id}/cancel`)
        .send({ reason: CANCEL_REASON, expectedStatus: 'OFFICE_APPROVAL_PENDING' }).expect(403);
      expect(await persisted(id)).toEqual(before);
      expect(before.requests[0]).toMatchObject({ status: 'PENDING_APPROVAL' });
    });
  });

  it('C4 iptal girdisi: gerekçe zorunlu (boş / yalnız boşluk / 501 karakter / eksik) ve beklenen durum zorunlu; uyuşmayan beklenen durum 409; kayıt değişmez', async () => {
    await withHttp(OK, async (ctx) => {
      const { id } = await advance(ctx, 'c4', 'OFFICE_APPROVAL_PENDING');
      const before = await persisted(id);
      for (const reason of ['', '   ', 'g'.repeat(501), 42]) {
        await cancel(ctx.http, id, uP1, 'OFFICE_APPROVAL_PENDING', reason).expect(400);
      }
      await post(ctx.http, id, 'cancel', uP1, { expectedStatus: 'OFFICE_APPROVAL_PENDING' }).expect(400);
      await post(ctx.http, id, 'cancel', uP1, { reason: CANCEL_REASON }).expect(400);
      await post(ctx.http, id, 'cancel', uP1, { reason: CANCEL_REASON, expectedStatus: 'PUBLISHED' }).expect(400);
      // Yabancı alan (ör. aktör ya da kiracı dayatması) reddedilir.
      await post(ctx.http, id, 'cancel', uP1, { reason: CANCEL_REASON, expectedStatus: 'OFFICE_APPROVAL_PENDING', actorUserId: uP2 }).expect(400);
      // Ekran eski durumu gösteriyorsa (taslak sanıyor) iptal çalışmaz.
      await cancel(ctx.http, id, uP1, 'DRAFT').expect(409).expect((r) => expect(r.body.code).toBe(CONCURRENT));
      expect(await persisted(id)).toEqual(before);
    });
  });

  it('C5 yazım bayrağı kapalıyken iptal ve yeni bildirim reddedilir; kayıt değişmez', async () => {
    await withHttp(OK, async (ctx) => {
      const { id } = await advance(ctx, 'c5', 'DRAFT');
      const before = await persisted(id);
      process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG] = 'false';
      try {
        await cancel(ctx.http, id, uP1, 'DRAFT').expect(403).expect((r) => expect(r.body.code).toBe('DISCLOSURE_WRITE_NOT_ENABLED'));
        await officePost(ctx.http, id, 'reissue', uP1).expect(403).expect((r) => expect(r.body.code).toBe('DISCLOSURE_WRITE_NOT_ENABLED'));
      } finally {
        process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG] = 'true';
      }
      expect(await persisted(id)).toEqual(before);
    });
  });

  // ── TERCİH 3 — gönderimi sahiplenilmiş / kabul kanıtı olan sürüm iptal EDİLEMEZ (K1 / K2) ─────────────────────
  it('C6 tercih 3: sahiplenilmiş SEND_PENDING (kanıtı belirsiz) iptal edilemez; kayıt değişmez, e-posta gitmez', async () => {
    await withHttp(OK, async (ctx) => {
      const { id } = await advance(ctx, 'c6', 'SEND_PENDING');
      // Gönderim hakkı alınmış, sağlayıcı sonucu kaydedilememiş sürümün sentetik karşılığı.
      await sql(`UPDATE "ClientFinancialDisclosureVersion" SET "sendRequestedAt"='2026-03-05T09:00:00Z' WHERE "id"='${id}'`);
      const before = await persisted(id);
      await detail(ctx.http, id).expect(200).expect((r) => {
        expect(r.body.delivery.state).toBe('RECONCILIATION_REQUIRED');
        expect(r.body.actions.canCancel).toBe(false);
      });
      await cancel(ctx.http, id, uP1, 'SEND_PENDING').expect(409).expect((r) => expect(r.body.code).toBe(CANCEL_NOT_ALLOWED));
      expect(await persisted(id)).toEqual(before);
      expect(providerCalls).toHaveLength(0);
    });
  });

  it('C7 tercih 3: sağlayıcının kabul ettiği ama yayımlanmamış sürüm iptal edilemez; kabul kanıtı korunur, e-posta ikinci kez gitmez', async () => {
    const key = 'c7';
    // Tahsilat sağlayıcı çağrısı SIRASINDA iptal edilir: e-posta kabul edilmiş, yayın kapısı düşmüştür.
    await withHttp(async (n) => { await cancelCollection(key); return OK(n); }, async (ctx) => {
      const { id } = await advance(ctx, key, 'CONTENT_APPROVED');
      await post(ctx.http, id, 'publish', uP1).expect(409);
      const before = await persisted(id);
      expect(before.version).toMatchObject({ status: 'SEND_PENDING', providerMessageId: 'smtp-ep-1', publishedAt: null });
      await detail(ctx.http, id).expect(200).expect((r) => expect(r.body.actions.canCancel).toBe(false));
      await cancel(ctx.http, id, uP1, 'SEND_PENDING').expect(409).expect((r) => expect(r.body.code).toBe(CANCEL_NOT_ALLOWED));
      await officePost(ctx.http, id, 'reissue', uP1).expect(409).expect((r) => expect(r.body.code).toBe(REISSUE_NOT_ALLOWED));
      expect(await persisted(id)).toEqual(before);
      expect(providerCalls).toHaveLength(1);
    });
  });

  it('C8 tercih 3: kesin retle SEND_FAILED olan ve sahiplenmesi yeniden deneme için serbest bırakılan sürüm iptal edilemez (bir kez sahiplenildi); çıkışı yeniden gönderim ya da gerekçeli kapatmadır (F09 K1)', async () => {
    await withHttp((n) => (n === 1 ? REJECTED() : OK(n)), async (ctx) => {
      const { id } = await advance(ctx, 'c8', 'CONTENT_APPROVED');
      await post(ctx.http, id, 'publish', uP1).expect(201).expect((r) => expect(r.body.status).toBe('SEND_FAILED'));
      const failed = await persisted(id);
      await detail(ctx.http, id).expect(200).expect((r) => expect(r.body.actions.canCancel).toBe(false));
      await cancel(ctx.http, id, uP1, 'SEND_FAILED').expect(400); // SEND_FAILED beklenen durum olarak hiç kabul edilmez.
      await cancel(ctx.http, id, uP1, 'SEND_PENDING').expect(409).expect((r) => expect(r.body.code).toBe(CANCEL_NOT_ALLOWED));
      expect(await persisted(id)).toEqual(failed);

      // Sahiplenme kanıtlı retle serbest bırakıldı: `sendRequestedAt` yeniden boş, ama sağlayıcı bir kez çağrıldı.
      await ctx.module.get(ClientFinancialDisclosurePublicationService).retrySend({ tenantId: tA, disclosureVersionId: id, actorUserId: uP1 });
      const released = await persisted(id);
      expect(released.version).toMatchObject({ status: 'SEND_PENDING', sendRequestedAt: null });
      await detail(ctx.http, id).expect(200).expect((r) => {
        expect(r.body.actions).toMatchObject({ canCancel: false, canPublish: true });
        expect(r.body.sendClosure).toMatchObject({ state: 'AVAILABLE', canClose: true, mayHaveReachedClient: false });
      });
      await cancel(ctx.http, id, uP1, 'SEND_PENDING').expect(409).expect((r) => expect(r.body.code).toBe(CANCEL_NOT_ALLOWED));
      expect(await persisted(id)).toEqual(released);
      expect(providerCalls).toHaveLength(1);

      // Mevcut çıkış yolu değişmedi: yeniden gönderim tamamlanır.
      await post(ctx.http, id, 'publish', uP1).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
      expect(providerCalls).toHaveLength(2);
    });
  });

  it('C9 yayımlanmış, geri alınmış ve yerine geçilmiş sürüm iptal edilemez', async () => {
    await withHttp(OK, async (ctx) => {
      const key = 'c9';
      const v1 = await published(ctx, key);
      const publishedState = await persisted(v1);
      await detail(ctx.http, v1).expect(200).expect((r) => expect(r.body.actions.canCancel).toBe(false));
      await cancel(ctx.http, v1, uP1, 'CONTENT_APPROVED').expect(409).expect((r) => expect(r.body.code).toBe(CANCEL_NOT_ALLOWED));
      expect(await persisted(v1)).toEqual(publishedState);

      // Düzeltme yayımlanır → v1 SUPERSEDED.
      const v2 = (await officePost(ctx.http, v1, 'corrections', uP1, { correctionReason: 'Sentetik düzeltme gerekçesi' }).expect(201)).body.disclosureVersionId as string;
      await advanceExisting(ctx, v2, key, 'CONTENT_APPROVED');
      await post(ctx.http, v2, 'publish', uP1).expect(201);
      const superseded = await persisted(v1);
      expect(superseded.version.status).toBe('SUPERSEDED');
      await cancel(ctx.http, v1, uP1, 'CONTENT_APPROVED').expect(409).expect((r) => expect(r.body.code).toBe(TERMINAL));
      expect(await persisted(v1)).toEqual(superseded);

      await post(ctx.http, v2, 'reverse', uP2, { correctionReason: 'Sentetik geri alma gerekçesi' }).expect(201);
      const reversed = await persisted(v2);
      await cancel(ctx.http, v2, uP1, 'CONTENT_APPROVED').expect(409).expect((r) => expect(r.body.code).toBe(TERMINAL));
      expect(await persisted(v2)).toEqual(reversed);
      expect(providerCalls).toHaveLength(2);
    });
  });

  // ── §7 test 2 — eşzamanlılık: tek terminal sonuç, öteki 409 ───────────────────────────────────────────────
  it('C10 eşzamanlı iki iptal: tam biri başarılı, öteki 409; tek denetim kaydı, talep bir kez kapanır', async () => {
    await withHttp(OK, async (ctx) => {
      const { id } = await advance(ctx, 'c10', 'OFFICE_APPROVAL_PENDING');
      const results = await Promise.all([
        cancel(ctx.http, id, uP1, 'OFFICE_APPROVAL_PENDING'),
        cancel(ctx.http, id, uP2, 'OFFICE_APPROVAL_PENDING'),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
      const state = await persisted(id);
      expect(state.version.status).toBe('CANCELLED');
      expect(state.audits.filter((a) => a.action === AUDIT_CANCELLED)).toHaveLength(1);
      expect(state.requests).toHaveLength(1);
      expect(state.requests[0].status).toBe('CANCELLED');
    });
  });

  it('C11 eşzamanlı iptal + ofis onayı: tek terminal sonuç; sürüm ve talep tutarlı çift olarak kalır', async () => {
    await withHttp(OK, async (ctx) => {
      for (let round = 0; round < 4; round += 1) {
        const { id, approvalRequestId } = await advance(ctx, `c11-${round}`, 'OFFICE_APPROVAL_PENDING');
        const calls = [
          () => cancel(ctx.http, id, uP2, 'OFFICE_APPROVAL_PENDING'),
          () => post(ctx.http, id, 'complete-office-approval', uP1, { approvalRequestId }),
        ];
        if (round % 2 === 1) calls.reverse();
        const results = await Promise.all(calls.map((call) => call()));
        expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
        const state = await persisted(id);
        expect(state.requests).toHaveLength(1);
        const pair = `${state.version.status}/${state.requests[0].status}`;
        expect(['CANCELLED/CANCELLED', 'OFFICE_APPROVED/APPROVED']).toContain(pair);
        expect(state.audits.filter((a) => a.action === AUDIT_CANCELLED)).toHaveLength(state.version.status === 'CANCELLED' ? 1 : 0);
        expect(state.version.officeApprovedById).toBe(state.version.status === 'CANCELLED' ? null : uP1);
      }
    });
  });

  it('C12 eşzamanlı iptal + yayın: ya iptal (e-posta gitmez) ya yayın (iptal 409); ikisi birden olmaz', async () => {
    await withHttp(OK, async (ctx) => {
      for (let round = 0; round < 4; round += 1) {
        providerCalls.length = 0;
        const { id } = await advance(ctx, `c12-${round}`, 'CONTENT_APPROVED');
        const calls = [
          () => cancel(ctx.http, id, uP2, 'CONTENT_APPROVED'),
          () => post(ctx.http, id, 'publish', uP1),
        ];
        if (round % 2 === 1) calls.reverse();
        const [first, second] = await Promise.all(calls.map((call) => call()));
        expect([first.status, second.status].sort()).toEqual([201, 409]);
        const state = await persisted(id);
        if (state.version.status === 'CANCELLED') {
          expect(providerCalls).toHaveLength(0);
          expect(state.version).toMatchObject({ sendRequestedAt: null, providerMessageId: null, publishedAt: null });
          expect(withoutChain(state.audits).map((a) => a.action)).toEqual([AUDIT_CANCELLED]);
        } else {
          expect(state.version.status).toBe('PUBLISHED');
          expect(providerCalls).toHaveLength(1);
          expect(state.audits.filter((a) => a.action === AUDIT_CANCELLED)).toHaveLength(0);
        }
      }
    });
  });

  it('C13 denetim kaydı yazılamazsa iptal bütünüyle geri sarılır: sürüm ve talep değişmez', async () => {
    let attempts = 0;
    const wrap = (client: PrismaClient) => client.$extends({ query: { auditLog: { async create({ args, query }) {
      if ((args.data as { action?: string }).action === AUDIT_CANCELLED) { attempts += 1; throw new Error('isolated audit write fault'); }
      return query(args);
    } } } }) as unknown as PrismaClient;
    await withHttp(OK, async (ctx) => {
      const { id } = await advance(ctx, 'c13', 'OFFICE_APPROVAL_PENDING');
      const before = await persisted(id);
      await cancel(ctx.http, id, uP1, 'OFFICE_APPROVAL_PENDING').expect(500);
      expect(attempts).toBe(1);
      expect(await persisted(id)).toEqual(before);
      expect(before.version.status).toBe('OFFICE_APPROVAL_PENDING');
      expect(before.requests[0].status).toBe('PENDING_APPROVAL');
    }, { wrap });
  });

  // ── TERCİH 2 — iptal sonrası yeni bildirim: iki onay ve alıcı baştan ───────────────────────────────────────
  it('R1 iptal → yeni bildirim hazırla → iki YENİ onay + alıcı → yayın: eski onay ve alıcı mührü kullanılamaz; üç ayrılık delinmez; portal yenisini güncel gösterir', async () => {
    await withHttp(OK, async (ctx) => {
      const key = 'r1';
      const { id: v1, approvalRequestId: oldRequestId } = await advance(ctx, key, 'CONTENT_APPROVED');
      const oldSeal = (await persisted(v1)).version;
      expect(oldSeal.approvedRecipientEmail).toBe(recipient(key));
      await cancel(ctx.http, v1, uP1, 'CONTENT_APPROVED').expect(201);

      // Yetenek: yalnız hazırlamaya yetkili kişiye, yalnız kapanmış son sürümde.
      await detail(ctx.http, v1, uL).expect(200).expect((r) => expect(r.body.actions.canPrepareNew).toBe(true));
      await detail(ctx.http, v1, uReq).expect(200).expect((r) => expect(r.body.actions.canPrepareNew).toBe(false));

      const created = await officePost(ctx.http, v1, 'reissue', uL).expect(201);
      expect(created.body).toEqual({
        disclosureId: oldSeal.disclosureId, disclosureVersionId: expect.any(String), version: 2, status: 'DRAFT', replayed: false,
      });
      const v2 = created.body.disclosureVersionId as string;
      expect(v2).not.toBe(v1);

      // Yeni sürüm tertemiz doğar: onay, alıcı, içerik, gönderim alanlarının tamamı boş; önceki sürüme BAĞLI DEĞİL.
      const fresh = await persisted(v2);
      expect(fresh.version).toMatchObject({
        status: 'DRAFT', version: 2, disclosureId: oldSeal.disclosureId, supersedesVersionId: null, correctionReason: null,
        officeApprovalRequestId: null, officeApprovedById: null, officeApprovedAt: null, contentApprovedById: null, contentApprovedAt: null,
        notificationContent: null, notificationContentHash: null, approvedRecipientEmail: null, approvedRecipientPortalUserId: null,
        sendRequestedAt: null, providerMessageId: null, providerAcceptedAt: null, publishedAt: null, cancelledAt: null,
      });
      expect(fresh.version.sendIdempotencyKey).not.toBe(oldSeal.sendIdempotencyKey);
      expect(fresh.requests).toHaveLength(0);
      const reissueAudit = fresh.audits.filter((a) => a.action === AUDIT_REISSUE);
      expect(reissueAudit).toHaveLength(1);
      expect(reissueAudit[0]).toMatchObject({ actorType: 'USER', userId: uL });
      expect(reissueAudit[0].metadata).toMatchObject({ version: 2, replacesVersionId: v1 });
      // İptal edilen sürüm değişmedi; kök işaretçisi yayına kadar taşınmaz.
      expect((await persisted(v1)).version).toMatchObject({ status: 'CANCELLED', approvedRecipientEmail: recipient(key) });
      expect((await rootOf(v1)).root.currentVersionId).toBe(v1);
      await detail(ctx.http, v1).expect(200).expect((r) => expect(r.body.actions.canPrepareNew).toBe(false));

      // Eski onay ve eski alıcı mührü yeni sürümde KULLANILAMAZ.
      await post(ctx.http, v2, 'publish', uP1).expect(409);
      await post(ctx.http, v2, 'complete-content-approval', uP2).expect(409);
      await post(ctx.http, v2, 'complete-office-approval', uP1, { approvalRequestId: oldRequestId }).expect(409);
      await post(ctx.http, v2, 'request-content-approval', uReq, { approvedRecipientEmail: recipient(key) }).expect(409);
      expect((await persisted(v2)).version).toEqual(fresh.version);
      expect(providerCalls).toHaveLength(0);

      // İki onay baştan; üç ayrılık (talep eden ≠ ofis onaycısı ≠ içerik onaycısı) aynen uygulanır.
      const requested = await post(ctx.http, v2, 'request-office-approval', uP1).expect(201);
      const newRequestId = requested.body.approvalRequestId as string;
      expect(newRequestId).not.toBe(oldRequestId);
      await post(ctx.http, v2, 'complete-office-approval', uP1, { approvalRequestId: oldRequestId }).expect(409);
      await post(ctx.http, v2, 'complete-office-approval', uP1, { approvalRequestId: newRequestId }).expect(403)
        .expect((r) => expect(r.body.code).toBe('DISCLOSURE_APPROVAL_SELF_APPROVAL_FORBIDDEN'));
      await post(ctx.http, v2, 'complete-office-approval', uP2, { approvalRequestId: newRequestId }).expect(201);
      await post(ctx.http, v2, 'request-content-approval', uReq, { approvedRecipientEmail: recipient(key) }).expect(201);
      await post(ctx.http, v2, 'complete-content-approval', uP2).expect(403)
        .expect((r) => expect(r.body.code).toBe('DISCLOSURE_APPROVAL_FOUR_EYES_VIOLATION'));
      await post(ctx.http, v2, 'complete-content-approval', uP1).expect(403)
        .expect((r) => expect(r.body.code).toBe('DISCLOSURE_APPROVAL_SELF_APPROVAL_FORBIDDEN'));
      // Üçüncü ayrı kişi olmadan içerik onayı tamamlanamaz: iptal kuralı gevşetmez.
      expect((await persisted(v2)).version.status).toBe('CONTENT_APPROVAL_PENDING');

      // Bu sürümü de iptal edip üç ayrı kişiyle (uReq talep, uP1 ofis, uP2 içerik) yenisini yayımla.
      await cancel(ctx.http, v2, uP1, 'CONTENT_APPROVAL_PENDING').expect(201);
      await officePost(ctx.http, v1, 'reissue', uP1).expect(409).expect((r) => expect(r.body.code).toBe(REISSUE_NOT_ALLOWED)); // v1 artık son sürüm değil
      const v3 = (await officePost(ctx.http, v2, 'reissue', uP1).expect(201)).body.disclosureVersionId as string;
      await advanceExisting(ctx, v3, key, 'CONTENT_APPROVED');
      await post(ctx.http, v3, 'publish', uP1).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
      expect(providerCalls).toEqual([{ to: recipient(key) }]);

      const { root, versions } = await rootOf(v1);
      expect(versions.map((v) => [v.version, v.status])).toEqual([[1, 'CANCELLED'], [2, 'CANCELLED'], [3, 'PUBLISHED']]);
      expect(root.currentVersionId).toBe(v3);
      await detail(ctx.http, v3).expect(200).expect((r) => expect(r.body).toMatchObject({ status: 'PUBLISHED', isCurrentEffective: true }));

      // Portal (gerçek rota): güncel yüzey yenisini taşır; iptal edilenler hiçbir yüzeyde yok.
      const current = (await portal(ctx.http).expect(200)).body;
      const history = (await portal(ctx.http, '/history').expect(200)).body;
      expect(current.items.find((i: { disclosureId: string }) => i.disclosureId === v3)).toMatchObject({ isCurrentEffective: true, remittanceStatus: 'PUBLISHED', version: 3 });
      for (const hidden of [v1, v2]) {
        expect(JSON.stringify(current)).not.toContain(hidden);
        expect(JSON.stringify(history)).not.toContain(hidden);
      }
    });
  });

  // ── TERCİH 2 / §7 test 4 — geri alma sonrası yeni sürüm; portal geçmişi geri alınanı, güncel yüzey yenisini gösterir ──
  it('R2 yayımla → geri al → yeni bildirim hazırla → iki onay → yayımla: kök işaretçisi yayında taşınır; portal güncel = yeni sürüm, geçmiş = geri alınan', async () => {
    await withHttp(OK, async (ctx) => {
      const key = 'r2';
      const v1 = await published(ctx, key);
      await post(ctx.http, v1, 'reverse', uP2, { correctionReason: 'Sentetik geri alma gerekçesi' }).expect(201);

      // Geri alınmış, yerine yenisi gelmemiş bildirim: güncel yüzeyde yok, geçmişte REVERSED.
      expect(JSON.stringify((await portal(ctx.http).expect(200)).body)).not.toContain(v1);
      expect((await portal(ctx.http, '/history').expect(200)).body.items.find((i: { disclosureId: string }) => i.disclosureId === v1))
        .toMatchObject({ remittanceStatus: 'REVERSED', isReversed: true, supersededByDisclosureId: null });
      await detail(ctx.http, v1).expect(200).expect((r) => {
        expect(r.body.actions.canPrepareNew).toBe(true);
        expect(r.body.actions.canCreateCorrection).toBe(false);
      });
      // Geri alınmış sürümden DÜZELTME açılamaz (mevcut kural); çıkış yolu yeni bildirimdir.
      await officePost(ctx.http, v1, 'corrections', uP1, { correctionReason: 'Sentetik düzeltme gerekçesi' }).expect(409);

      const v2 = (await officePost(ctx.http, v1, 'reissue', uP1).expect(201)).body.disclosureVersionId as string;
      // Taslak hazırlanırken müvekkil yüzeyi değişmez: işaretçi geri alınan sürümde kalır.
      expect((await rootOf(v1)).root.currentVersionId).toBe(v1);
      expect(JSON.stringify((await portal(ctx.http).expect(200)).body)).not.toContain(v2);
      expect(JSON.stringify((await portal(ctx.http, '/history').expect(200)).body)).not.toContain(v2);

      await advanceExisting(ctx, v2, key, 'CONTENT_APPROVED');
      await post(ctx.http, v2, 'publish', uP1).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
      expect(providerCalls).toHaveLength(2);

      const { root, versions } = await rootOf(v1);
      expect(versions.map((v) => [v.version, v.status, v.supersedesVersionId])).toEqual([[1, 'REVERSED', null], [2, 'PUBLISHED', null]]);
      expect(root.currentVersionId).toBe(v2);

      const current = (await portal(ctx.http).expect(200)).body;
      const history = (await portal(ctx.http, '/history').expect(200)).body;
      expect(current.surface).toBe('CURRENT');
      expect(current.items.filter((i: { fileNumber: string }) => i.fileNumber === `EP-${S}`).map((i: { disclosureId: string }) => i.disclosureId)).toContain(v2);
      expect(current.items.find((i: { disclosureId: string }) => i.disclosureId === v2)).toMatchObject({ isCurrentEffective: true, remittanceStatus: 'PUBLISHED', version: 2, isReversed: false });
      expect(JSON.stringify(current)).not.toContain(v1);
      expect(history.items.find((i: { disclosureId: string }) => i.disclosureId === v1)).toMatchObject({ remittanceStatus: 'REVERSED', isCurrentEffective: false });
      expect(JSON.stringify(history)).not.toContain(v2);

      // Ofis: yeni sürüm güncel geçerli; geçmişte iki sürüm.
      await detail(ctx.http, v2).expect(200).expect((r) => expect(r.body).toMatchObject({ status: 'PUBLISHED', isCurrentEffective: true }));
      await detail(ctx.http, v1).expect(200).expect((r) => expect(r.body.actions.canPrepareNew).toBe(false));

      // Yeni sürüm yayımlandıktan sonra zincir olağan biçimde sürer: düzeltme açılabilir.
      await detail(ctx.http, v2).expect(200).expect((r) => expect(r.body.actions.canCreateCorrection).toBe(true));
    });
  });

  // ── TERCİH 2 — iptal edilen düzeltme taslağı: önceki yayımlanmış sürüm güncel kalır; yeniden düzeltme açılır ──
  it('R3 düzeltme taslağını iptal: önceki PUBLISHED güncel kalır; aynı sürüm için yeni düzeltme taslağı açılır ve yayımlanınca öncekinin yerine geçer', async () => {
    await withHttp(OK, async (ctx) => {
      const key = 'r3';
      const v1 = await published(ctx, key);
      const reason = 'Sentetik düzeltme gerekçesi';
      const v2 = (await officePost(ctx.http, v1, 'corrections', uP1, { correctionReason: reason }).expect(201)).body.disclosureVersionId as string;
      await advanceExisting(ctx, v2, key, 'OFFICE_APPROVAL_PENDING');
      await cancel(ctx.http, v2, uP2, 'OFFICE_APPROVAL_PENDING').expect(201);

      const cancelled = await persisted(v2);
      // Bağ sürüm satırından kalkar (tekil dizin yeni taslağa yer açar); izi denetim kaydında kalır.
      expect(cancelled.version).toMatchObject({ status: 'CANCELLED', supersedesVersionId: null });
      expect(cancelled.audits.find((a) => a.action === AUDIT_CANCELLED)?.metadata).toMatchObject({ releasedSupersedesVersionId: v1 });
      expect((await persisted(v1)).version.status).toBe('PUBLISHED');
      expect((await rootOf(v1)).root.currentVersionId).toBe(v1);
      expect((await portal(ctx.http).expect(200)).body.items.find((i: { disclosureId: string }) => i.disclosureId === v1))
        .toMatchObject({ isCurrentEffective: true, remittanceStatus: 'PUBLISHED', supersededByDisclosureId: null });
      await detail(ctx.http, v1).expect(200).expect((r) => {
        expect(r.body).toMatchObject({ status: 'PUBLISHED', isCurrentEffective: true, supersededByVersionId: null });
        expect(r.body.actions.canCreateCorrection).toBe(true);
      });
      // Yayımlanmış sürüm dururken "yeni bildirim" açılmaz; yol düzeltmedir.
      await detail(ctx.http, v2).expect(200).expect((r) => expect(r.body.actions.canPrepareNew).toBe(false));
      await officePost(ctx.http, v2, 'reissue', uP1).expect(409).expect((r) => expect(r.body.code).toBe(REISSUE_NOT_ALLOWED));

      // AYNI gerekçeyle de yeni taslak açılır (iptal edilen taslağın tekrarı DÖNMEZ).
      const again = await officePost(ctx.http, v1, 'corrections', uP1, { correctionReason: reason }).expect(201);
      expect(again.body).toMatchObject({ version: 3, status: 'DRAFT', replayed: false });
      const v3 = again.body.disclosureVersionId as string;
      expect(v3).not.toBe(v2);
      expect((await persisted(v3)).version).toMatchObject({ supersedesVersionId: v1, officeApprovalRequestId: null, approvedRecipientEmail: null });
      // Açık taslak varken tekrar çağrı mevcut taslağı döndürür (bugünkü davranış korunur).
      await officePost(ctx.http, v1, 'corrections', uP1, { correctionReason: reason }).expect(201)
        .expect((r) => expect(r.body).toMatchObject({ disclosureVersionId: v3, replayed: true }));

      await advanceExisting(ctx, v3, key, 'CONTENT_APPROVED');
      await post(ctx.http, v3, 'publish', uP1).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
      const { root, versions } = await rootOf(v1);
      expect(versions.map((v) => [v.version, v.status])).toEqual([[1, 'SUPERSEDED'], [2, 'CANCELLED'], [3, 'PUBLISHED']]);
      expect(root.currentVersionId).toBe(v3);
      expect(providerCalls).toHaveLength(2);
    });
  });

  it('R4 ebeveyni geri alınmış düzeltme taslağı (bugün çıkışsız): iptal edilir, yeni bildirim hazırlanır ve yayımlanır', async () => {
    await withHttp(OK, async (ctx) => {
      const key = 'r4';
      const v1 = await published(ctx, key);
      const v2 = (await officePost(ctx.http, v1, 'corrections', uP1, { correctionReason: 'Sentetik düzeltme gerekçesi' }).expect(201)).body.disclosureVersionId as string;
      await advanceExisting(ctx, v2, key, 'CONTENT_APPROVED');
      await post(ctx.http, v1, 'reverse', uP2, { correctionReason: 'Sentetik geri alma gerekçesi' }).expect(201);
      await post(ctx.http, v2, 'publish', uP1).expect(409)
        .expect((r) => expect(r.body.code).toBe('DISCLOSURE_PUBLICATION_SUPERSESSION_INVALID'));
      await officePost(ctx.http, v1, 'reissue', uP1).expect(409); // açık taslak duruyor
      expect(providerCalls).toHaveLength(1);

      await cancel(ctx.http, v2, uP1, 'CONTENT_APPROVED').expect(201);
      const v3 = (await officePost(ctx.http, v2, 'reissue', uP1).expect(201)).body.disclosureVersionId as string;
      await advanceExisting(ctx, v3, key, 'CONTENT_APPROVED');
      await post(ctx.http, v3, 'publish', uP1).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
      const { root, versions } = await rootOf(v1);
      expect(versions.map((v) => [v.version, v.status])).toEqual([[1, 'REVERSED'], [2, 'CANCELLED'], [3, 'PUBLISHED']]);
      expect(root.currentVersionId).toBe(v3);
      expect((await portal(ctx.http).expect(200)).body.items.find((i: { disclosureId: string }) => i.disclosureId === v3))
        .toMatchObject({ isCurrentEffective: true });
      expect((await portal(ctx.http, '/history').expect(200)).body.items.find((i: { disclosureId: string }) => i.disclosureId === v1))
        .toMatchObject({ remittanceStatus: 'REVERSED' });
      expect(providerCalls).toHaveLength(2);
    });
  });

  // ── PR-1 N9 kilidi: sahiplenilmemiş kolda iptalle açılır; kabul kanıtlı kolda KAPALI kalır (K1 / K2) ─────────
  it('R5 N9 sahiplenilmemiş kol: kaynak kapısında SEND_PENDING kalan düzeltme iptal edilince önceki yayımlanmış sürüm geri alınabilir', async () => {
    await withHttp(OK, async (ctx) => {
      const key = 'r5';
      const v1 = await published(ctx, key);
      const v2 = (await officePost(ctx.http, v1, 'corrections', uP1, { correctionReason: 'Sentetik düzeltme gerekçesi' }).expect(201)).body.disclosureVersionId as string;
      await advanceExisting(ctx, v2, key, 'SEND_PENDING');
      await cancelCollection(key);
      await post(ctx.http, v2, 'publish', uP1).expect(409).expect((r) => expect(r.body.code).toBe('DISCLOSURE_PUBLICATION_SOURCE_CHANGED'));
      // Kilit (PR-1 N9): gönderimi bekleyen düzeltme varken önceki sürüm geri alınamaz.
      await post(ctx.http, v1, 'reverse', uP2, { correctionReason: 'Kaynak tahsilat iptal edildi' }).expect(409).expect((r) => expect(r.body.code).toBe(CONCURRENT));
      await detail(ctx.http, v2).expect(200).expect((r) => {
        expect(r.body).toMatchObject({ status: 'SEND_PENDING', sourceStatus: 'CHANGED' });
        expect(r.body.actions.canCancel).toBe(true);
      });

      await cancel(ctx.http, v2, uP1, 'SEND_PENDING').expect(201).expect((r) => expect(r.body.status).toBe('CANCELLED'));
      await post(ctx.http, v1, 'reverse', uP2, { correctionReason: 'Kaynak tahsilat iptal edildi' }).expect(201)
        .expect((r) => expect(r.body.status).toBe('REVERSED'));
      const { versions } = await rootOf(v1);
      expect(versions.map((v) => [v.version, v.status])).toEqual([[1, 'REVERSED'], [2, 'CANCELLED']]);
      expect(providerCalls).toHaveLength(1);

      // Kaynak tutmadıkça yeni bildirim de hazırlanamaz (yazarın mevcut kaynak kapısı); hiçbir sürüm oluşmaz.
      await officePost(ctx.http, v2, 'reissue', uP1).expect(409).expect((r) => expect(r.body.code).toBe('DISCLOSURE_SOURCE_STATE_INVALID'));
      expect((await rootOf(v1)).versions).toHaveLength(2);
    });
  });

  it('R6 N9 kabul kanıtlı kol (K1 / K2): sağlayıcının kabul ettiği düzeltme iptal edilemez; önceki sürüm geri alınamaz; e-posta yeniden gitmez', async () => {
    const key = 'r6';
    await withHttp(async (n) => { if (n === 2) await cancelCollection(key); return OK(n); }, async (ctx) => {
      const v1 = await published(ctx, key);
      const v2 = (await officePost(ctx.http, v1, 'corrections', uP1, { correctionReason: 'Sentetik düzeltme gerekçesi' }).expect(201)).body.disclosureVersionId as string;
      await advanceExisting(ctx, v2, key, 'CONTENT_APPROVED');
      await post(ctx.http, v2, 'publish', uP1).expect(409);
      const stuck = { v1: await persisted(v1), v2: await persisted(v2) };
      expect(stuck.v2.version).toMatchObject({ status: 'SEND_PENDING', providerMessageId: 'smtp-ep-2', supersedesVersionId: v1 });
      await cancel(ctx.http, v2, uP1, 'SEND_PENDING').expect(409).expect((r) => expect(r.body.code).toBe(CANCEL_NOT_ALLOWED));
      await post(ctx.http, v1, 'reverse', uP2, { correctionReason: 'Kaynak tahsilat iptal edildi' }).expect(409);
      await officePost(ctx.http, v2, 'reissue', uP1).expect(409);
      expect({ v1: await persisted(v1), v2: await persisted(v2) }).toEqual(stuck);
      expect(providerCalls).toHaveLength(2);
    });
  });

  // ── Başarısız gönderimli (SEND_FAILED) düzeltme varken geri alma: büro yanlış yayımlanmış bildirimi HER ZAMAN geri
  //    çekebilir; düzeltme aynı işlemde bağdan çözülür (kök ölmez). Yalnız gönderimi bekleyen (SEND_PENDING) düzeltme kilitler. ──
  const INDETERMINATE = () => ({ success: false, errorCode: 'ETIMEDOUT', provider: 'smtp', deliveryOutcome: 'INDETERMINATE' });
  const REVERSE_REASON = 'Sentetik geri alma gerekçesi';
  const RECONCILIATION_REQUIRED = 'DISCLOSURE_PUBLICATION_RECONCILIATION_REQUIRED';
  const SEALED_FIELDS = ['snapshotHash', 'notificationContent', 'notificationContentHash', 'approvedRecipientEmail', 'approvedRecipientPortalUserId',
    'correctionReason', 'officeApprovedById', 'contentApprovedById', 'sendIdempotencyKey'] as const;
  const sealOf = (version: Record<string, unknown>) => Object.fromEntries(SEALED_FIELDS.map((field) => [field, version[field]]));

  /** v1 PUBLISHED + ona bağlı düzeltme v2: ikinci sağlayıcı çağrısının yanıtı v2'nin gönderim sonucudur. */
  const publishedWithFailedCorrection = async (ctx: Ctx, key: string) => {
    const v1 = await published(ctx, key);
    const v2 = (await officePost(ctx.http, v1, 'corrections', uP1, { correctionReason: 'Sentetik düzeltme gerekçesi' }).expect(201)).body.disclosureVersionId as string;
    await advanceExisting(ctx, v2, key, 'CONTENT_APPROVED');
    await post(ctx.http, v2, 'publish', uP1).expect(201).expect((r) => expect(r.body.status).toBe('SEND_FAILED'));
    const failed = (await persisted(v2)).version;
    expect(failed).toMatchObject({ status: 'SEND_FAILED', supersedesVersionId: v1, providerMessageId: null, providerAcceptedAt: null, publishedAt: null });
    expect(failed.sendRequestedAt).toBeInstanceOf(Date);
    expect(providerCalls).toHaveLength(2);
    return { v1, v2, failed };
  };

  /** Geri alma kabul edilir: v1 REVERSED; v2 AYNI işlemde bağdan çözülür, başka hiçbir alanı değişmez; iz denetim kaydında. */
  const reverseAndAssertReleased = async (ctx: Ctx, v1: string, v2: string, failed: Record<string, unknown>) => {
    await detail(ctx.http, v1).expect(200).expect((r) => {
      expect(r.body).toMatchObject({ status: 'PUBLISHED', isCurrentEffective: true, supersededByVersionId: v2 });
      expect(r.body.actions).toMatchObject({ canReverse: true, canCreateCorrection: false });
    });
    await post(ctx.http, v1, 'reverse', uP2, { correctionReason: REVERSE_REASON }).expect(201)
      .expect((r) => expect(r.body).toMatchObject({ disclosureVersionId: v1, previousStatus: 'PUBLISHED', status: 'REVERSED', replayed: false }));
    const after = { v1: await persisted(v1), v2: await persisted(v2) };
    expect(after.v1.version).toMatchObject({ status: 'REVERSED', correctionReason: REVERSE_REASON });
    expect(after.v1.version.reversedAt).toBeInstanceOf(Date);
    // Düzeltme: yalnız bağ kalktı; durum, gönderim sahiplenmesi, ret kodu ve mühür alanları AYNI.
    expect(after.v2.version).toMatchObject({
      status: 'SEND_FAILED', supersedesVersionId: null, sendRequestedAt: failed.sendRequestedAt, sendFailureCode: failed.sendFailureCode,
      providerMessageId: null, providerAcceptedAt: null, publishedAt: null, cancelledAt: null, ...sealOf(failed),
    });
    const reversedAudits = after.v1.audits.filter((a) => a.action === 'CLIENT_FINANCIAL_DISCLOSURE_REVERSED');
    expect(reversedAudits).toHaveLength(1);
    expect(reversedAudits[0]).toMatchObject({ actorType: 'USER', userId: uP2, decisionResult: 'ALLOWED' });
    expect(reversedAudits[0].metadata).toMatchObject({ releasedCorrectionVersionId: v2 });
    // Kök işaretçisi geri almada TAŞINMAZ; müvekkil: güncel yüzeyde iki sürüm de yok, geçmişte geri alınan.
    expect((await rootOf(v1)).root.currentVersionId).toBe(v1);
    const current = JSON.stringify((await portal(ctx.http).expect(200)).body);
    expect(current).not.toContain(v1);
    expect(current).not.toContain(v2);
    const history = (await portal(ctx.http, '/history').expect(200)).body;
    expect(history.items.find((i: { disclosureId: string }) => i.disclosureId === v1)).toMatchObject({ remittanceStatus: 'REVERSED', isReversed: true, supersededByDisclosureId: null });
    expect(JSON.stringify(history)).not.toContain(v2);
    // Ofis bayrakları bağ kalktıktan sonra tutarlı: geri alınan sürümde hiçbir çıkış komutu gösterilmez.
    await detail(ctx.http, v1).expect(200).expect((r) => {
      expect(r.body).toMatchObject({ status: 'REVERSED', isCurrentEffective: false, supersededByVersionId: null });
      expect(r.body.actions).toMatchObject({ canReverse: false, canCreateCorrection: false, canPrepareNew: false });
    });
    // Aynı geri alma isteğinin tekrarı idempotent; ikinci kez bağ çözme / denetim kaydı YOK.
    await post(ctx.http, v1, 'reverse', uP2, { correctionReason: REVERSE_REASON }).expect(201).expect((r) => expect(r.body.replayed).toBe(true));
    expect({ v1: await persisted(v1), v2: await persisted(v2) }).toEqual(after);
    expect(providerCalls).toHaveLength(2);
    return after;
  };

  it('R10a kesin ret + geri al: v1 REVERSED, düzeltme bağsız SEND_FAILED kalır; sağlayıcı düzelince yeniden gönderim onu yayımlar, kök işaretçisi ona taşınır; sağlayıcı kabulü tam bir kez; mühürlü metin değişmez', async () => {
    const key = 'r10a';
    // 1: v1 kabul, 2: v2 KESİN RET, 3: v2 yeniden gönderim kabul.
    await withHttp((n) => (n === 2 ? REJECTED() : OK(n)), async (ctx) => {
      const { v1, v2, failed } = await publishedWithFailedCorrection(ctx, key);
      await detail(ctx.http, v2).expect(200).expect((r) => {
        expect(r.body.status).toBe('SEND_FAILED');
        expect(r.body.actions).toMatchObject({ canRetryPublication: true, canCancel: false });
      });
      await reverseAndAssertReleased(ctx, v1, v2, failed);

      // İptal kuralı DEĞİŞMEDİ (tercih 3); açık sürüm durduğu için yeni bildirim de hazırlanamaz.
      await detail(ctx.http, v2).expect(200).expect((r) => {
        expect(r.body).toMatchObject({ status: 'SEND_FAILED', supersedesVersionId: null });
        expect(r.body.actions).toMatchObject({ canRetryPublication: true, canCancel: false, canPrepareNew: false, canPublish: false });
      });
      await cancel(ctx.http, v2, uP1, 'SEND_PENDING').expect(409).expect((r) => expect(r.body.code).toBe(CANCEL_NOT_ALLOWED));
      await officePost(ctx.http, v1, 'reissue', uP1).expect(409).expect((r) => expect(r.body.code).toBe(REISSUE_NOT_ALLOWED));
      await officePost(ctx.http, v2, 'reissue', uP1).expect(409).expect((r) => expect(r.body.code).toBe(REISSUE_NOT_ALLOWED));
      expect(providerCalls).toHaveLength(2);

      // Sağlayıcı düzeldi: bağsız düzeltme bütün kapılardan (mühür, alıcı, güncel kaynak) geçerek yayımlanır.
      await post(ctx.http, v2, 'retry-publication', uP1).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
      const { root, versions } = await rootOf(v1);
      expect(versions.map((v) => [v.version, v.status, v.supersedesVersionId])).toEqual([[1, 'REVERSED', null], [2, 'PUBLISHED', null]]);
      expect(root.currentVersionId).toBe(v2);
      // Düzeltme e-postası TAM BİR KEZ kabul edildi (ret + kabul = iki çağrı; v1 ile toplam üç), hep mühürlü alıcıya.
      expect(providerCalls).toEqual([{ to: recipient(key) }, { to: recipient(key) }, { to: recipient(key) }]);
      const live = (await persisted(v2)).version;
      expect(live).toMatchObject({ status: 'PUBLISHED', providerMessageId: 'smtp-ep-3', supersedesVersionId: null, ...sealOf(failed) });
      // Mühürlü e-posta metni yeniden ÜRETİLMEDİ: düzeltme ibaresi yerinde.
      expect(live.notificationContent).toContain('önceki bildirimin düzeltilmiş hâlidir');
      // Geri alınan sürüm yerine geçilmiş SAYILMAZ.
      expect((await persisted(v1)).version).toMatchObject({ status: 'REVERSED', supersededAt: null });

      // Portal (gerçek rota): güncel = düzeltme, geçmiş = geri alınan.
      const current = (await portal(ctx.http).expect(200)).body;
      const history = (await portal(ctx.http, '/history').expect(200)).body;
      expect(current.items.find((i: { disclosureId: string }) => i.disclosureId === v2)).toMatchObject({ isCurrentEffective: true, remittanceStatus: 'PUBLISHED', version: 2, isReversed: false });
      expect(JSON.stringify(current)).not.toContain(v1);
      expect(history.items.find((i: { disclosureId: string }) => i.disclosureId === v1)).toMatchObject({ remittanceStatus: 'REVERSED', isCurrentEffective: false });
      expect(JSON.stringify(history)).not.toContain(v2);
      await detail(ctx.http, v2).expect(200).expect((r) => {
        expect(r.body).toMatchObject({ status: 'PUBLISHED', isCurrentEffective: true });
        expect(r.body.actions).toMatchObject({ canRetryPublication: false, canReverse: true, canCreateCorrection: true });
      });

      // Yinelenen yeniden gönderim e-postayı ikinci kez göndermez.
      await post(ctx.http, v2, 'retry-publication', uP1).expect(409);
      expect(providerCalls).toHaveLength(3);
    });
  });

  it('R10b belirsiz sonuç (zaman aşımı) + geri al: geri alma KABUL edilir; düzeltme için yeniden gönderim uzlaştırma ister, iptal ve yeni bildirim reddedilir; çıkışı gerekçeli kapatmadır, ardından yeni bildirim hazırlanır (F09 K1)', async () => {
    const key = 'r10b';
    await withHttp((n) => (n === 2 ? INDETERMINATE() : OK(n)), async (ctx) => {
      const { v1, v2, failed } = await publishedWithFailedCorrection(ctx, key);
      await detail(ctx.http, v2).expect(200).expect((r) => {
        expect(r.body.delivery.state).toBe('RECONCILIATION_REQUIRED');
        expect(r.body.actions).toMatchObject({ canRetryPublication: false, canCancel: false });
      });
      const after = await reverseAndAssertReleased(ctx, v1, v2, failed);

      // E-posta gitmiş olabilir: kör yeniden gönderim YOK, iptal YOK; açık sürüm durduğu için yeni bildirim YOK.
      await detail(ctx.http, v2).expect(200).expect((r) => {
        expect(r.body).toMatchObject({ status: 'SEND_FAILED', supersedesVersionId: null });
        expect(r.body.delivery.state).toBe('RECONCILIATION_REQUIRED');
        expect(r.body.actions).toMatchObject({ canRetryPublication: false, canPublish: false, canCancel: false, canPrepareNew: false });
      });
      await post(ctx.http, v2, 'retry-publication', uP1).expect(409).expect((r) => expect(r.body.code).toBe(RECONCILIATION_REQUIRED));
      await post(ctx.http, v2, 'publish', uP1).expect(409);
      await cancel(ctx.http, v2, uP1, 'SEND_PENDING').expect(409).expect((r) => expect(r.body.code).toBe(CANCEL_NOT_ALLOWED));
      await officePost(ctx.http, v1, 'reissue', uP1).expect(409).expect((r) => expect(r.body.code).toBe(REISSUE_NOT_ALLOWED));
      await officePost(ctx.http, v2, 'reissue', uP1).expect(409).expect((r) => expect(r.body.code).toBe(REISSUE_NOT_ALLOWED));
      expect({ v1: await persisted(v1), v2: await persisted(v2) }).toEqual(after);
      expect((await rootOf(v1)).versions.map((v) => [v.version, v.status])).toEqual([[1, 'REVERSED'], [2, 'SEND_FAILED']]);
      expect(providerCalls).toHaveLength(2);

      // F09 K1: gerekçeli kapatma kilidi açar; e-posta yeniden gitmez, geri alınan sürüm değişmez.
      await closeSend(ctx.http, v2, uP2, 'SEND_FAILED').expect(201).expect((r) => expect(r.body).toMatchObject({ status: 'CANCELLED', mayHaveReachedClient: true }));
      expect(await persisted(v1)).toEqual(after.v1);
      const v3 = await officePost(ctx.http, v2, 'reissue', uP1).expect(201);
      expect(v3.body).toMatchObject({ version: 3, status: 'DRAFT' });
      expect(providerCalls).toHaveLength(2);
    });
  });

  it('R10c kesin ret + kaynak değişimi + geri al: geri alma KABUL edilir (kaynağı tutmayan bildirim müvekkilden çekilir); düzeltme için yeniden gönderim kaynak kapısında düşer; çıkışı gerekçeli kapatmadır, yeni bildirim için kaynak yine aranır (F09 K1)', async () => {
    const key = 'r10c';
    await withHttp((n) => (n === 2 ? REJECTED() : OK(n)), async (ctx) => {
      const { v1, v2, failed } = await publishedWithFailedCorrection(ctx, key);
      await cancelCollection(key);
      // Geri almadan ÖNCE de yeniden gönderim kaynak kapısında düşer; kalıcıdır (sağlayıcının düzelmesi çözmez).
      await post(ctx.http, v2, 'retry-publication', uP1).expect(409).expect((r) => expect(r.body.code).toBe('DISCLOSURE_PUBLICATION_SOURCE_CHANGED'));
      expect((await persisted(v2)).version).toEqual(failed);
      const after = await reverseAndAssertReleased(ctx, v1, v2, failed);

      await post(ctx.http, v2, 'retry-publication', uP1).expect(409).expect((r) => expect(r.body.code).toBe('DISCLOSURE_PUBLICATION_SOURCE_CHANGED'));
      await cancel(ctx.http, v2, uP1, 'SEND_PENDING').expect(409).expect((r) => expect(r.body.code).toBe(CANCEL_NOT_ALLOWED));
      await officePost(ctx.http, v1, 'reissue', uP1).expect(409).expect((r) => expect(r.body.code).toBe(REISSUE_NOT_ALLOWED));
      await officePost(ctx.http, v2, 'reissue', uP1).expect(409).expect((r) => expect(r.body.code).toBe(REISSUE_NOT_ALLOWED));
      expect({ v1: await persisted(v1), v2: await persisted(v2) }).toEqual(after);
      expect((await rootOf(v1)).versions.map((v) => [v.version, v.status])).toEqual([[1, 'REVERSED'], [2, 'SEND_FAILED']]);
      expect(providerCalls).toHaveLength(2);

      // F09 K1: kapatma kaynağa bakmaz (gönderim yapmaz); yeni bildirimin kaynak kapısı gevşemez.
      await closeSend(ctx.http, v2, uP2, 'SEND_FAILED').expect(201).expect((r) => expect(r.body).toMatchObject({ status: 'CANCELLED', mayHaveReachedClient: false }));
      expect(await persisted(v1)).toEqual(after.v1);
      await officePost(ctx.http, v2, 'reissue', uP1).expect(409).expect((r) => expect(r.body.code).toBe('DISCLOSURE_SOURCE_STATE_INVALID'));
      expect((await rootOf(v1)).versions.map((v) => [v.version, v.status])).toEqual([[1, 'REVERSED'], [2, 'CANCELLED']]);
      expect(providerCalls).toHaveLength(2);
    });
  });

  it('R10d gerileme: gönderimi sahiplenilmiş, sonucu bilinmeyen SEND_PENDING düzeltme varken önceki sürüm HÂLÂ geri alınamaz (e-posta yolda olabilir); hiçbir kayıt değişmez', async () => {
    const key = 'r10d';
    // 2. çağrı: taşıma yanıt vermeden kesilir → sahiplenme kalır, sonuç kaydı yok.
    await withHttp((n) => { if (n === 2) throw new Error('isolated transport fault'); return OK(n); }, async (ctx) => {
      const v1 = await published(ctx, key);
      const v2 = (await officePost(ctx.http, v1, 'corrections', uP1, { correctionReason: 'Sentetik düzeltme gerekçesi' }).expect(201)).body.disclosureVersionId as string;
      await advanceExisting(ctx, v2, key, 'CONTENT_APPROVED');
      await post(ctx.http, v2, 'publish', uP1).expect(500);
      const stuck = { v1: await persisted(v1), v2: await persisted(v2) };
      expect(stuck.v2.version).toMatchObject({ status: 'SEND_PENDING', supersedesVersionId: v1, providerMessageId: null, publishedAt: null });
      expect(stuck.v2.version.sendRequestedAt).toBeInstanceOf(Date);
      expect(providerCalls).toHaveLength(2);

      await detail(ctx.http, v1).expect(200).expect((r) => {
        expect(r.body).toMatchObject({ status: 'PUBLISHED', isCurrentEffective: true });
        expect(r.body.actions.canReverse).toBe(false);
      });
      await post(ctx.http, v1, 'reverse', uP2, { correctionReason: REVERSE_REASON }).expect(409).expect((r) => expect(r.body.code).toBe(CONCURRENT));
      await cancel(ctx.http, v2, uP1, 'SEND_PENDING').expect(409).expect((r) => expect(r.body.code).toBe(CANCEL_NOT_ALLOWED));
      await post(ctx.http, v2, 'retry-publication', uP1).expect(409).expect((r) => expect(r.body.code).toBe(RECONCILIATION_REQUIRED));
      expect({ v1: await persisted(v1), v2: await persisted(v2) }).toEqual(stuck);
      expect((await rootOf(v1)).root.currentVersionId).toBe(v1);
      expect(providerCalls).toHaveLength(2);
    });
  });

  it('R10e yetki ve girdi: SEND_FAILED düzeltme varken geri alma onaycı olmayan kişi, başka kiracı ve gerekçesiz istek için reddedilir; düzeltmenin bağı ÇÖZÜLMEZ', async () => {
    const key = 'r10e';
    await withHttp((n) => (n === 2 ? REJECTED() : OK(n)), async (ctx) => {
      const { v1, v2 } = await publishedWithFailedCorrection(ctx, key);
      const before = { v1: await persisted(v1), v2: await persisted(v2) };
      await post(ctx.http, v1, 'reverse', uL, { correctionReason: REVERSE_REASON }).expect(403);
      await post(ctx.http, v1, 'reverse', uReq, { correctionReason: REVERSE_REASON }).expect(403);
      await post(ctx.http, v1, 'reverse', uViewer, { correctionReason: REVERSE_REASON }).expect(403);
      await post(ctx.http, v1, 'reverse', uForeign, { correctionReason: REVERSE_REASON }).expect(404) // F09 K10
        .expect((r) => expect(r.body.code).toBe('DISCLOSURE_PUBLICATION_VERSION_NOT_FOUND'));
      expect((await post(ctx.http, v1, 'reverse', uP2, { correctionReason: '   ' })).status).toBeGreaterThanOrEqual(400);
      // Düzeltme sürümünün kendisi geri alınamaz (yayımlanmadı).
      await post(ctx.http, v2, 'reverse', uP2, { correctionReason: REVERSE_REASON }).expect(409);
      expect({ v1: await persisted(v1), v2: await persisted(v2) }).toEqual(before);
      expect(before.v2.version.supersedesVersionId).toBe(v1);
    });
  });

  it('R10f denetim kaydı yazılamazsa geri alma bütünüyle geri sarılır: v1 PUBLISHED kalır, düzeltmenin bağı yerinde', async () => {
    let attempts = 0;
    const wrap = (client: PrismaClient) => client.$extends({ query: { auditLog: { async create({ args, query }) {
      if ((args.data as { action?: string }).action === 'CLIENT_FINANCIAL_DISCLOSURE_REVERSED') { attempts += 1; throw new Error('isolated audit write fault'); }
      return query(args);
    } } } }) as unknown as PrismaClient;
    await withHttp((n) => (n === 2 ? REJECTED() : OK(n)), async (ctx) => {
      const { v1, v2 } = await publishedWithFailedCorrection(ctx, 'r10f');
      const before = { v1: await persisted(v1), v2: await persisted(v2) };
      await post(ctx.http, v1, 'reverse', uP2, { correctionReason: REVERSE_REASON }).expect(500);
      expect(attempts).toBe(1);
      expect({ v1: await persisted(v1), v2: await persisted(v2) }).toEqual(before);
      expect(before.v1.version.status).toBe('PUBLISHED');
      expect(before.v2.version).toMatchObject({ status: 'SEND_FAILED', supersedesVersionId: v1 });
    }, { wrap });
  });

  it.each([1, 2, 3, 4])('R10g eşzamanlı geri alma + yeniden gönderim (tur %i): tek tutarlı sonuç; düzeltme tam bir kez kabul edilir ve güncel olur; kilitlenme yok', async (round) => {
    const key = `r10g${round}`;
    await withHttp((n) => (n === 2 ? REJECTED() : OK(n)), async (ctx) => {
      const { v1, v2 } = await publishedWithFailedCorrection(ctx, key);
      // İsteklerin çıkış sırası turdan tura değişir (tek tur: önce geri alma; çift tur: önce yeniden gönderim).
      const reverseFirst = round % 2 === 1;
      const calls = {
        reverse: () => post(ctx.http, v1, 'reverse', uP2, { correctionReason: REVERSE_REASON }).then((response) => response),
        retry: () => post(ctx.http, v2, 'retry-publication', uP1).then((response) => response),
      };
      const [first, second] = await Promise.all(reverseFirst ? [calls.reverse(), calls.retry()] : [calls.retry(), calls.reverse()]);
      const [reversed, retried] = reverseFirst ? [first, second] : [second, first];
      // Yeniden gönderim her iki sırada da tamamlanır: önce geri alma girdiyse bağsız, sonra girdiyse bağlı yayımlanır.
      expect(retried.status).toBe(201);
      expect(retried.body.status).toBe('PUBLISHED');
      expect([201, 409]).toContain(reversed.status);
      const { root, versions } = await rootOf(v1);
      expect(root.currentVersionId).toBe(v2);
      expect(versions.map((v) => [v.version, v.status, v.supersedesVersionId])).toEqual(
        reversed.status === 201 ? [[1, 'REVERSED', null], [2, 'PUBLISHED', null]] : [[1, 'SUPERSEDED', null], [2, 'PUBLISHED', v1]],
      );
      const reversedAudits = (await persisted(v1)).audits.filter((a) => a.action === 'CLIENT_FINANCIAL_DISCLOSURE_REVERSED');
      expect(reversedAudits).toHaveLength(reversed.status === 201 ? 1 : 0);
      if (reversed.status === 201) expect(reversedAudits[0].metadata).toMatchObject({ releasedCorrectionVersionId: v2 });
      expect(providerCalls).toHaveLength(3);
      expect((await persisted(v2)).version.providerMessageId).toBe('smtp-ep-3');
      // Müvekkil tek güncel bildirim görür: düzeltme.
      const current = (await portal(ctx.http).expect(200)).body;
      expect(current.items.find((i: { disclosureId: string }) => i.disclosureId === v2)).toMatchObject({ isCurrentEffective: true, remittanceStatus: 'PUBLISHED' });
      expect(current.items.find((i: { disclosureId: string }) => i.disclosureId === v1)).toBeUndefined();
      const history = (await portal(ctx.http, '/history').expect(200)).body;
      expect(history.items.find((i: { disclosureId: string }) => i.disclosureId === v1))
        .toMatchObject({ remittanceStatus: reversed.status === 201 ? 'REVERSED' : 'CORRECTED', isCurrentEffective: false });
    });
  });

  /**
   * Bu düzeltmeden ÖNCE oluşmuş kayıt: önceki kural SEND_FAILED düzeltme varken geri almaya izin veriyor ama bağı
   * çözmüyordu → v1 REVERSED, v2 hâlâ v1'e bağlı SEND_FAILED. Bu durum yeni akışta oluşmaz; test onu doğrudan yazar.
   */
  const legacyReversedWithLinkedFailedCorrection = async (ctx: Ctx, key: string) => {
    const { v1, v2, failed } = await publishedWithFailedCorrection(ctx, key);
    await prisma.clientFinancialDisclosureVersion.update({
      where: { id: v1 }, data: { status: 'REVERSED', reversedAt: new Date(), correctionReason: REVERSE_REASON },
    });
    await prisma.auditLog.create({ data: {
      tenantId: tA, action: 'CLIENT_FINANCIAL_DISCLOSURE_REVERSED', entityType: 'ClientFinancialDisclosureVersion', entityId: v1,
      actorType: 'USER', userId: uP2, decisionResult: 'ALLOWED', reasonCode: 'CLIENT_FINANCIAL_DISCLOSURE_REVERSED', metadata: { provider: 'smtp' },
    } });
    expect((await persisted(v2)).version).toEqual(failed);
    return { v1, v2, failed };
  };
  const RELEASED_AUDIT = 'CLIENT_FINANCIAL_DISCLOSURE_CORRECTION_RELEASED';

  it('R10h önceden oluşmuş kayıt (v1 REVERSED + hâlâ bağlı kesin retli SEND_FAILED düzeltme): geri alma isteğinin tekrarı düzeltmeyi bağdan çözer (ayrı denetim kaydı, tam bir kez); ardından yeniden gönderim onu yayımlar', async () => {
    const key = 'r10h';
    await withHttp((n) => (n === 2 ? REJECTED() : OK(n)), async (ctx) => {
      const { v1, v2, failed } = await legacyReversedWithLinkedFailedCorrection(ctx, key);
      // Onarımdan önce kök çıkışsız: yeniden gönderim zincir kapısında düşer (ebeveyn PUBLISHED değil).
      await post(ctx.http, v2, 'retry-publication', uP1).expect(409).expect((r) => expect(r.body.code).toBe('DISCLOSURE_PUBLICATION_SUPERSESSION_INVALID'));
      const legacy = { v1: await persisted(v1), v2: await persisted(v2) };

      // Yetkisiz kişi / başka kiracı onarımı tetikleyemez; kayıt değişmez.
      await post(ctx.http, v1, 'reverse', uL, { correctionReason: REVERSE_REASON }).expect(403);
      await post(ctx.http, v1, 'reverse', uForeign, { correctionReason: REVERSE_REASON }).expect(404); // F09 K10
      expect({ v1: await persisted(v1), v2: await persisted(v2) }).toEqual(legacy);

      await post(ctx.http, v1, 'reverse', uP2, { correctionReason: REVERSE_REASON }).expect(201)
        .expect((r) => expect(r.body).toMatchObject({ disclosureVersionId: v1, status: 'REVERSED', replayed: true }));
      const healed = { v1: await persisted(v1), v2: await persisted(v2) };
      // v1 satırı AYNI (ikinci geri alma damgası / gerekçe yazımı yok); ikinci REVERSED denetim kaydı YOK (zaman çizelgesi çiftlenmez).
      expect(healed.v1.version).toEqual(legacy.v1.version);
      expect(healed.v1.audits.filter((a) => a.action === 'CLIENT_FINANCIAL_DISCLOSURE_REVERSED')).toHaveLength(1);
      const released = healed.v1.audits.filter((a) => a.action === RELEASED_AUDIT);
      expect(released).toHaveLength(1);
      expect(released[0]).toMatchObject({ actorType: 'USER', userId: uP2, decisionResult: 'ALLOWED' });
      expect(released[0].metadata).toMatchObject({ releasedCorrectionVersionId: v2 });
      // Düzeltme: yalnız bağ kalktı (satırın güncellenme damgası dışında başka hiçbir alan değişmedi).
      expect(healed.v2.version).toEqual({ ...failed, supersedesVersionId: null, updatedAt: healed.v2.version.updatedAt });

      // Tekrar: ikinci kez bağ çözme / denetim kaydı YOK.
      await post(ctx.http, v1, 'reverse', uP2, { correctionReason: REVERSE_REASON }).expect(201).expect((r) => expect(r.body.replayed).toBe(true));
      expect({ v1: await persisted(v1), v2: await persisted(v2) }).toEqual(healed);
      expect(providerCalls).toHaveLength(2);

      // Çıkış açıldı: R10a ile aynı yol.
      await post(ctx.http, v2, 'retry-publication', uP1).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
      const { root, versions } = await rootOf(v1);
      expect(versions.map((v) => [v.version, v.status, v.supersedesVersionId])).toEqual([[1, 'REVERSED', null], [2, 'PUBLISHED', null]]);
      expect(root.currentVersionId).toBe(v2);
      expect(providerCalls).toHaveLength(3);
      expect((await persisted(v2)).version).toMatchObject({ providerMessageId: 'smtp-ep-3', ...sealOf(failed) });
    });
  });

  it('R10i önceden oluşmuş kayıt, onarım sınırları: denetim kaydı yazılamazsa bağ çözme geri sarılır; SEND_FAILED dışındaki bağlı düzeltmeye (taslak) dokunulmaz', async () => {
    let attempts = 0;
    let failAudit = true;
    const wrap = (client: PrismaClient) => client.$extends({ query: { auditLog: { async create({ args, query }) {
      if (failAudit && (args.data as { action?: string }).action === RELEASED_AUDIT) { attempts += 1; throw new Error('isolated audit write fault'); }
      return query(args);
    } } } }) as unknown as PrismaClient;
    await withHttp((n) => (n === 2 ? REJECTED() : OK(n)), async (ctx) => {
      const { v1, v2 } = await legacyReversedWithLinkedFailedCorrection(ctx, 'r10i');
      const legacy = { v1: await persisted(v1), v2: await persisted(v2) };
      await post(ctx.http, v1, 'reverse', uP2, { correctionReason: REVERSE_REASON }).expect(500);
      expect(attempts).toBe(1);
      expect({ v1: await persisted(v1), v2: await persisted(v2) }).toEqual(legacy);

      // Bağlı düzeltme SEND_FAILED değilse (R4: ebeveyni geri alınmış taslak; çıkışı iptal + yeni bildirim) tekrar hiçbir şey yazmaz.
      failAudit = false;
      await prisma.clientFinancialDisclosureVersion.update({ where: { id: v2 }, data: { status: 'DRAFT' } });
      const draft = { v1: await persisted(v1), v2: await persisted(v2) };
      await post(ctx.http, v1, 'reverse', uP2, { correctionReason: REVERSE_REASON }).expect(201).expect((r) => expect(r.body.replayed).toBe(true));
      expect({ v1: await persisted(v1), v2: await persisted(v2) }).toEqual(draft);
      expect(draft.v2.version.supersedesVersionId).toBe(v1);
    }, { wrap });
  });

  // ── Yeni bildirim — OLUMSUZ ─────────────────────────────────────────────────────────────────────────────
  it('R7 yeni bildirim yalnız kapanmış son sürümden hazırlanır: açık sürüm, yayımlanmış sürüm, yetkisiz kişi, başka müvekkil / kiracı reddedilir; sürüm oluşmaz', async () => {
    await withHttp(OK, async (ctx) => {
      const draft = await advance(ctx, 'r7-taslak', 'OFFICE_APPROVED');
      await detail(ctx.http, draft.id).expect(200).expect((r) => expect(r.body.actions.canPrepareNew).toBe(false));
      await officePost(ctx.http, draft.id, 'reissue', uP1).expect(409).expect((r) => expect(r.body.code).toBe(REISSUE_NOT_ALLOWED));
      expect((await rootOf(draft.id)).versions).toHaveLength(1);

      const live = await published(ctx, 'r7-yayin');
      await officePost(ctx.http, live, 'reissue', uP1).expect(409).expect((r) => expect(r.body.code).toBe(REISSUE_NOT_ALLOWED));
      expect((await rootOf(live)).versions).toHaveLength(1);

      const { id } = await advance(ctx, 'r7-iptal', 'DRAFT');
      await cancel(ctx.http, id, uP1, 'DRAFT').expect(201);
      const before = await rootOf(id);
      await officePost(ctx.http, id, 'reissue', uReq).expect(403); // hazırlamaya yetkili değil
      await officePost(ctx.http, id, 'reissue', uViewer).expect(403).expect((r) => expect(r.body.code).toBe('VIEWER_WRITE_DENIED'));
      await officePost(ctx.http, id, 'reissue', uForeign).expect(404); // başka kiracı: sürüm o kiracının kapsamında yok
      await officePost(ctx.http, id, 'reissue', uP1, {}, clOther).expect(404); // başka müvekkil kapsamı
      await officePost(ctx.http, `yok-${S}`, 'reissue', uP1).expect(404);
      await request(ctx.http.getHttpServer()).post(`/client-financial-disclosures/office/clients/${clA}/versions/${id}/reissue`).expect(403);
      expect(await rootOf(id)).toEqual(before);
      expect(await prisma.auditLog.count({ where: { tenantId: tA, action: AUDIT_REISSUE, metadata: { path: ['disclosureId'], equals: before.root.id } } })).toBe(0);
    });
  });

  it('R8 eşzamanlı iki yeni bildirim: tam biri başarılı, öteki 409; sürüm sayısı yalnız bir artar', async () => {
    await withHttp(OK, async (ctx) => {
      const { id } = await advance(ctx, 'r8', 'DRAFT');
      await cancel(ctx.http, id, uP1, 'DRAFT').expect(201);
      const results = await Promise.all([officePost(ctx.http, id, 'reissue', uP1), officePost(ctx.http, id, 'reissue', uL)]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
      const { versions } = await rootOf(id);
      expect(versions.map((v) => [v.version, v.status])).toEqual([[1, 'CANCELLED'], [2, 'DRAFT']]);
      // Açık taslak varken ikinci kez hazırlanamaz.
      await officePost(ctx.http, id, 'reissue', uP1).expect(409);
      await officePost(ctx.http, versions[1].id, 'reissue', uP1).expect(409);
      expect((await rootOf(id)).versions).toHaveLength(2);
    });
  });

  it('R9 denetim kaydı yazılamazsa yeni bildirim bütünüyle geri sarılır: sürüm ve kalem oluşmaz', async () => {
    let attempts = 0;
    const wrap = (client: PrismaClient) => client.$extends({ query: { auditLog: { async create({ args, query }) {
      if ((args.data as { action?: string }).action === AUDIT_REISSUE) { attempts += 1; throw new Error('isolated audit write fault'); }
      return query(args);
    } } } }) as unknown as PrismaClient;
    await withHttp(OK, async (ctx) => {
      const { id } = await advance(ctx, 'r9', 'DRAFT');
      await cancel(ctx.http, id, uP1, 'DRAFT').expect(201);
      const before = await rootOf(id);
      await officePost(ctx.http, id, 'reissue', uP1).expect(500);
      expect(attempts).toBe(1);
      expect(await rootOf(id)).toEqual(before);
      expect(await prisma.clientFinancialDisclosureLine.count({ where: { tenantId: tA, disclosureVersion: { disclosureId: before.root.id } } })).toBe(2);
    }, { wrap });
  });

  describe('S34 (A) — iki onaydan en az birini stajyer olmayan etkin avukat vermiş olmalı', () => {
    const rank = (ids: string[], lawyerRank: 'INTERN' | 'PARTNER') =>
      prisma.lawyer.updateMany({ where: { userId: { in: ids } }, data: { lawyerRank, canApproveOfficeActions: lawyerRank === 'INTERN' } });
    let original: Array<{ id: string; lawyerRank: any; canApproveOfficeActions: boolean }>;
    beforeAll(async () => {
      original = await prisma.lawyer.findMany({ where: { userId: { in: [uP1, uP2] } }, select: { id: true, lawyerRank: true, canApproveOfficeActions: true } });
    });
    afterEach(async () => {
      for (const { id, ...data } of original) await prisma.lawyer.update({ where: { id }, data });
    });

    it('L1 iki onaylayan da stajyerse içerik onayı verilmez; yayın yapılamaz, e-posta gitmez', async () => {
      await withHttp(OK, async (ctx) => {
        await rank([uP1, uP2], 'INTERN');
        const { id } = await advance(ctx, 'l1', 'CONTENT_APPROVAL_PENDING');
        await post(ctx.http, id, 'complete-content-approval', uP2).expect(403)
          .expect((r) => expect(r.body.code).toBe('DISCLOSURE_APPROVAL_LAWYER_REQUIRED'));
        await post(ctx.http, id, 'publish', uP1).expect(409);
        expect((await persisted(id)).version).toMatchObject({ status: 'CONTENT_APPROVAL_PENDING', contentApprovedById: null });
        expect(providerCalls).toHaveLength(0);
      });
    });

    it('L2 onaylardan sonra ikisi de stajyere düşürülürse gönderim ve yayın 403 alır; neden ekrana gider, yayın düğmesi çıkmaz', async () => {
      await withHttp(OK, async (ctx) => {
        const { id } = await advance(ctx, 'l2', 'CONTENT_APPROVED');
        await rank([uP1, uP2], 'INTERN');
        await post(ctx.http, id, 'publish', uP1).expect(403)
          .expect((r) => expect(r.body.code).toBe('DISCLOSURE_PUBLICATION_LAWYER_REQUIRED'));
        expect(providerCalls).toHaveLength(0);
        expect((await persisted(id)).version.publishedAt).toBeNull();
        await detail(ctx.http, id).expect(200).expect((r) => {
          expect(r.body.approvalLawyerMissing).toBe(true);
          expect(r.body.actions).toMatchObject({ canPublish: false, canCancel: true });
        });
      });
    });

    it.each([['ofis', 'l3', () => uP1], ['içerik', 'l4', () => uP2]] as const)('L3 yalnız %s onayını veren stajyerse öteki avukatın onayı yeter; bildirim yayımlanır', async (_name, key, intern) => {
      await withHttp(OK, async (ctx) => {
        await rank([intern()], 'INTERN');
        const id = await published(ctx, key);
        await detail(ctx.http, id).expect(200).expect((r) => expect(r.body).not.toHaveProperty('approvalLawyerMissing'));
        expect(providerCalls).toHaveLength(1);
      });
    });
  });
});
