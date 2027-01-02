import { Test, type TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { ForbiddenException, ValidationPipe, type INestApplication } from '@nestjs/common';
import request = require('supertest');
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PrismaClient } from '@prisma/client';
import { describeDb } from '../../../../test/describe-db';
import { EmailProviderService } from '../../notification/email-provider.service';
import { ClientFinancialDisclosureProjectionService } from '../client-financial-disclosure-projection.service';
import { ClientFinancialDisclosurePublicationService } from '../client-financial-disclosure-publication.service';
import { ClientFinancialDisclosureWriterService } from '../client-financial-disclosure-writer.service';
import { ClientFinancialDisclosureModule } from '../client-financial-disclosure.module';
import { assertOfficeDisclosureProjectionSafe } from '../client-financial-disclosure-office-contract';
import {
  CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG,
  CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG,
} from '../client-financial-disclosure-activation';
import { PrismaService } from '../../../prisma/prisma.service';
import { proveTestIdentities } from '../../office-approval/__tests__/synthetic-tckn.fixture';
import { appointFinanceManager, appointSecondFinanceApprover, grantClientFinance } from '../../../../test/finance-access';

/**
 * F09 R03 PR-1 — GÜNCEL KAYNAK KAPISI (tercih 4 ve 5). GERÇEK HTTP + GERÇEK Nest bileşimi + GERÇEK PostgreSQL 16.
 *
 * Tercih 4: onay tamamlama ve yayın kapıları, dağıtımın POSTED ve tahsilatın CONFIRMED olduğunu ve kaynak
 *   parmak izini İŞLEM ANINDA kaynak kayıttan yeniden okur; tutmazsa 409 ile reddeder. Ret hiçbir kayıt
 *   yazmaz (sürüm, onay talebi, denetim kaydı ÖNCE = SONRA) ve e-posta sağlayıcısı çağrılmaz.
 * Tercih 5: yayından sonra kaynak değişirse YALNIZ ofis okumasında, okuma anında türetilen uyarı döner
 *   (`sourceStatus`). Portal işareti ve otomatik geri alma YOKTUR.
 *
 * Sahte olan TEK şey sağlayıcının ağ çağrısıdır; gerçek e-posta gönderilmez. Kaynağı bozmak için tahsilat /
 * dağıtım satırları testte doğrudan güncellenir (iptal servisleri başka fazın alanıdır, burada çağrılmaz).
 * Bütün veriler sentetiktir.
 */
describeDb('F09 R03 PR-1 — güncel kaynak kapısı (HTTP + gerçek PG)', () => {
  const prisma = new PrismaClient();
  const sql = (q: string) => prisma.$executeRawUnsafe(q);

  const S = Math.random().toString(36).slice(2, 10);
  const tA = `sg-t-${S}`;
  const tB = `sg-tb-${S}`;
  const clA = `sg-cl-${S}`;
  const caseA = `sg-case-${S}`;
  const ccA = `sg-cc-${S}`;
  const puA = `sg-pu-${S}`;
  const uReq = `sg-req-${S}`;
  const uP1 = `sg-p1-${S}`;
  const uP2 = `sg-p2-${S}`;
  const uForeign = `sg-fp-${S}`;

  const APPROVAL_CHANGED = 'DISCLOSURE_APPROVAL_SOURCE_CHANGED';
  const PUBLICATION_CHANGED = 'DISCLOSURE_PUBLICATION_SOURCE_CHANGED';

  const providerCalls: Array<{ to: string }> = [];
  const OK = (n: number) => ({ success: true, messageId: `smtp-sg-${n}`, provider: 'smtp', deliveryOutcome: 'ACCEPTED' });
  const REJECTED = () => ({ success: false, errorCode: 'SMTP_550', provider: 'smtp', deliveryOutcome: 'REJECTED' });

  type Ctx = { module: TestingModule; http: INestApplication };

  /** e2e düzeneğiyle aynı kurulum: gerçek modül, gerçek PG, yalnız dış taşıma ve kimlik bağdaştırıcısı sentetik. */
  const withHttp = async (reply: (n: number) => unknown, run: (ctx: Ctx) => Promise<void>) => {
    const write = process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG];
    process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG] = 'true';
    const client = new PrismaClient();
    const email = new EmailProviderService({
      get: (k: string) => (k === 'EMAIL_PROVIDER' ? 'smtp' : undefined),
    } as unknown as ConfigService);
    jest.spyOn(email, 'send').mockImplementation(async (o) => {
      providerCalls.push({ to: o.to });
      return (await reply(providerCalls.length)) as never;
    });
    const module = await Test.createTestingModule({ imports: [ClientFinancialDisclosureModule] })
      .overrideProvider(PrismaService).useValue(client)
      .overrideProvider(EmailProviderService).useValue(email)
      .overrideGuard(JwtAuthGuard).useValue({
        canActivate: async (context: { switchToHttp: () => { getRequest: () => any } }) => {
          const req = context.switchToHttp().getRequest();
          const id = req.headers['x-test-user'];
          const user = typeof id === 'string' ? await client.user.findUnique({ where: { id } }) : null;
          if (!user?.isActive) throw new ForbiddenException();
          req.user = user;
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
      await client.$disconnect();
      if (write === undefined) delete process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG];
      else process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG] = write;
    }
  };

  const colId = (key: string) => `sg-col-${key}-${S}`;
  const dispId = (key: string) => `sg-disp-${key}-${S}`;
  const recipient = (key: string) => `alici-${key}-${S}@example.test`;

  /** CONFIRMED tahsilat + POSTED dağıtım + iki kalem (sentetik tutarlar). */
  const seedSource = async (key: string) => {
    await prisma.clientContact.create({ data: { clientId: clA, type: 'EMAIL', value: recipient(key) } });
    await sql(`INSERT INTO "Collection"("id","tenantId","caseId","amount","currency","type","date","status","idempotencyKey","updatedAt")
      VALUES ('${colId(key)}','${tA}','${caseA}',1200.00,'TRY','TAHSILAT'::"CollectionType",'2026-03-01T09:30:00Z','CONFIRMED'::"CollectionStatus",'sg-idem-${key}-${S}',now())`);
    await sql(`INSERT INTO "CollectionDisposition"("id","tenantId","caseId","collectionId","beneficiaryScope","caseClientId","status","totalAmount","currency","postedAt","createdAt","updatedAt")
      VALUES ('${dispId(key)}','${tA}','${caseA}','${colId(key)}','SINGLE_CASE_CLIENT'::"CollectionDispositionBeneficiaryScope",
        '${ccA}','POSTED'::"CollectionDispositionStatus",1200.00,'TRY','2026-03-02T10:00:00Z',now(),now())`);
    await sql(`INSERT INTO "CollectionDispositionLine"("id","dispositionId","type","amount","createdAt") VALUES
      ('sg-dl-${key}-${S}-a','${dispId(key)}','CLIENT_PAYABLE'::"CollectionDispositionLineType",900.00,now()),
      ('sg-dl-${key}-${S}-b','${dispId(key)}','CONTRACTUAL_FEE_WITHHELD'::"CollectionDispositionLineType",300.00,now())`);
  };

  /** Kaynağı bozan üç ayrı yol. `LINE` yolunda durumlar AYNI kalır: yalnız parmak izi değişir. */
  type Mutation = 'COLLECTION_CANCELLED' | 'DISPOSITION_REVERSED' | 'LINE_AMOUNTS';
  const mutateSource = async (key: string, mutation: Mutation = 'COLLECTION_CANCELLED') => {
    if (mutation === 'COLLECTION_CANCELLED') {
      await sql(`UPDATE "Collection" SET "status"='CANCELLED'::"CollectionStatus" WHERE "id"='${colId(key)}'`);
    } else if (mutation === 'DISPOSITION_REVERSED') {
      await sql(`UPDATE "CollectionDisposition" SET "status"='REVERSED'::"CollectionDispositionStatus" WHERE "id"='${dispId(key)}'`);
    } else {
      await sql(`UPDATE "CollectionDispositionLine" SET "amount"=850.00 WHERE "id"='sg-dl-${key}-${S}-a'`);
      await sql(`UPDATE "CollectionDispositionLine" SET "amount"=350.00 WHERE "id"='sg-dl-${key}-${S}-b'`);
    }
  };
  const restoreCollection = (key: string) =>
    sql(`UPDATE "Collection" SET "status"='CONFIRMED'::"CollectionStatus" WHERE "id"='${colId(key)}'`);

  const post = (http: INestApplication, id: string, command: string, actor: string, body: object = {}) =>
    request(http.getHttpServer()).post(`/client-financial-disclosures/${id}/${command}`).set('x-test-user', actor).send(body);
  const detail = (http: INestApplication, id: string, actor = uP1) =>
    request(http.getHttpServer()).get(`/client-financial-disclosures/office/clients/${clA}/versions/${id}`).set('x-test-user', actor);

  type Stage = 'DRAFT' | 'OFFICE_APPROVAL_PENDING' | 'OFFICE_APPROVED' | 'CONTENT_APPROVAL_PENDING' | 'CONTENT_APPROVED' | 'SEND_PENDING';
  const STAGES: readonly Stage[] = ['DRAFT', 'OFFICE_APPROVAL_PENDING', 'OFFICE_APPROVED', 'CONTENT_APPROVAL_PENDING', 'CONTENT_APPROVED', 'SEND_PENDING'];

  /** Sürümü istenen aşamaya HTTP komutlarıyla taşır (taslak üretimi ve kalıcı gönderim niyeti servis üzerinden). */
  const advance = async ({ module, http }: Ctx, key: string, stage: Stage): Promise<{ id: string; approvalRequestId: string | null }> => {
    await seedSource(key);
    const created = await module.get(ClientFinancialDisclosureWriterService).createDisclosureVersion({
      tenantId: tA, caseId: caseA, caseClientId: ccA, collectionDispositionId: dispId(key), sendIdempotencyKey: `sg-send-${key}-${S}`,
    });
    const id = created.versionId;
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
    return { id, approvalRequestId };
  };

  /** Ret atomikliği kanıtı: sürüm satırı, kiracının bütün onay talepleri ve denetim kayıtları. */
  const persisted = async (id: string) => ({
    version: await prisma.clientFinancialDisclosureVersion.findUniqueOrThrow({ where: { id } }),
    requests: await prisma.officeApprovalRequest.findMany({ where: { tenantId: tA, targetRef: id }, orderBy: { id: 'asc' } }),
    audits: await prisma.auditLog.findMany({ where: { tenantId: tA, entityId: id }, orderBy: { id: 'asc' } }),
  });

  beforeAll(async () => {
    process.env[CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG] = 'true';
    await sql(`INSERT INTO "Tenant"("id","name","slug","createdAt","updatedAt") VALUES ('${tA}','SG-${S}','${tA}',now(),now()), ('${tB}','SGB-${S}','${tB}',now(),now())`);
    await sql(`INSERT INTO "Client"("id","tenantId","type","email","updatedAt") VALUES ('${clA}','${tA}','PERSON'::"ClientType",'muvekkil-${S}@example.test',now())`);
    await sql(`INSERT INTO "Case"("id","tenantId","fileNumber","type","updatedAt") VALUES ('${caseA}','${tA}','SG-${S}','GENERAL_EXECUTION'::"CaseType",now())`);
    await sql(`INSERT INTO "CaseClient"("id","caseId","clientId","updatedAt") VALUES ('${ccA}','${caseA}','${clA}',now())`);
    await sql(`INSERT INTO "ClientPortalUser"("id","clientId","email","passwordHash","isActive","updatedAt") VALUES ('${puA}','${clA}','portal-${S}@example.test','x',true,now())`);
    const u = (id: string, tenant: string) => `('${id}','${tenant}','${id}@example.test','U','${id}',true,now())`;
    await sql(`INSERT INTO "User"("id","tenantId","email","name","surname","isActive","updatedAt") VALUES ${u(uReq, tA)}, ${u(uP1, tA)}, ${u(uP2, tA)}, ${u(uForeign, tB)}`);
    await sql(`INSERT INTO "Lawyer"("id","tenantId","userId","name","surname","lawyerRank","canApproveOfficeActions","updatedAt") VALUES
      ('lw-${uP1}','${tA}','${uP1}','L','A','PARTNER'::"LawyerRank",false,now()),
      ('lw-${uP2}','${tA}','${uP2}','L','B','PARTNER'::"LawyerRank",false,now()),
      ('lw-${uForeign}','${tB}','${uForeign}','L','C','PARTNER'::"LawyerRank",false,now())`);
    await proveTestIdentities(prisma, tA, [uReq, uP1, uP2]);
    // Owner kararı 27.12.2026: mali bilgi gören herkese müvekkil izni (soru 17-B), onaylayan iki kişiye mali yetki (soru 51-B) açıkça verilir.
    for (const id of [uReq, uP1, uP2]) await grantClientFinance(prisma, tA, id, clA);
    await appointFinanceManager(prisma, tA, uP1);
    await appointSecondFinanceApprover(prisma, tA, uP2);
  });

  afterAll(async () => {
    delete process.env[CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG];
    await sql(`DELETE FROM "AuditLog" WHERE "tenantId" IN ('${tA}','${tB}')`);
    await sql(`DELETE FROM "OfficeApprovalRequest" WHERE "tenantId" = '${tA}'`);
    await sql(`DELETE FROM "ClientFinancialDisclosureLine" WHERE "tenantId" = '${tA}'`);
    await sql(`UPDATE "ClientFinancialDisclosure" SET "currentVersionId" = NULL WHERE "tenantId" = '${tA}'`);
    await sql(`DELETE FROM "ClientFinancialDisclosureVersion" WHERE "tenantId" = '${tA}'`);
    await sql(`DELETE FROM "ClientFinancialDisclosure" WHERE "tenantId" = '${tA}'`);
    await sql(`DELETE FROM "CollectionDispositionLine" WHERE id LIKE 'sg-dl-%${S}%'`);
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

  // ── OLUMSUZ: onay tamamlama kapıları ───────────────────────────────────────────────────────────────
  it.each<[Mutation]>([['COLLECTION_CANCELLED'], ['DISPOSITION_REVERSED'], ['LINE_AMOUNTS']])(
    'N1 ofis onayı tamamlama: taslaktan sonra kaynak değişirse (%s) 409, sürüm ve talep yazılmaz',
    async (mutation) => {
      await withHttp(OK, async (ctx) => {
        const key = `n1-${mutation.toLowerCase().replace(/_/g, '')}`;
        const { id, approvalRequestId } = await advance(ctx, key, 'OFFICE_APPROVAL_PENDING');
        await mutateSource(key, mutation);
        const before = await persisted(id);
        await post(ctx.http, id, 'complete-office-approval', uP1, { approvalRequestId }).expect(409)
          .expect((r) => expect(r.body.code).toBe(APPROVAL_CHANGED));
        const after = await persisted(id);
        expect(after).toEqual(before);
        expect(after.version.status).toBe('OFFICE_APPROVAL_PENDING');
        expect(after.version.officeApprovedById).toBeNull();
        expect(after.requests).toHaveLength(1);
        expect(after.requests[0]).toMatchObject({ status: 'PENDING_APPROVAL', approverUserId: null, decidedAt: null });
        expect(providerCalls).toHaveLength(0);
      });
    },
  );

  it('N2 tüketilmiş ofis onayının kurtarılması: kaynak iptal edilmişse 409, kayıtlı karar bildirime taşınmaz', async () => {
    await withHttp(OK, async (ctx) => {
      const key = 'n2';
      const { id, approvalRequestId } = await advance(ctx, key, 'OFFICE_APPROVAL_PENDING');
      // Genel onay kutusunun geçmişte bıraktığı durumun sentetik karşılığı: talep APPROVED, sürüm ilerlememiş.
      await prisma.officeApprovalRequest.update({
        where: { id: approvalRequestId as string },
        data: { status: 'APPROVED', approverUserId: uP1, decidedAt: new Date('2026-03-03T08:00:00Z') },
      });
      await mutateSource(key);
      const before = await persisted(id);
      await post(ctx.http, id, 'reconcile-consumed-office-approval', uP1).expect(409)
        .expect((r) => expect(r.body.code).toBe(APPROVAL_CHANGED));
      const after = await persisted(id);
      expect(after).toEqual(before);
      expect(after.version.status).toBe('OFFICE_APPROVAL_PENDING');
      expect(after.version.officeApprovedById).toBeNull();
      expect(providerCalls).toHaveLength(0);
    });
  });

  it('N3 içerik onayı tamamlama: ofis onayından sonra kaynak iptal edilirse 409, içerik onayı yazılmaz', async () => {
    await withHttp(OK, async (ctx) => {
      const key = 'n3';
      const { id } = await advance(ctx, key, 'CONTENT_APPROVAL_PENDING');
      await mutateSource(key);
      const before = await persisted(id);
      await post(ctx.http, id, 'complete-content-approval', uP2).expect(409)
        .expect((r) => expect(r.body.code).toBe(APPROVAL_CHANGED));
      const after = await persisted(id);
      expect(after).toEqual(before);
      expect(after.version.status).toBe('CONTENT_APPROVAL_PENDING');
      expect(after.version.contentApprovedById).toBeNull();
      expect(providerCalls).toHaveLength(0);
    });
  });

  // ── OLUMSUZ: yayın kapıları ────────────────────────────────────────────────────────────────────────
  it.each<[Mutation]>([['COLLECTION_CANCELLED'], ['DISPOSITION_REVERSED'], ['LINE_AMOUNTS']])(
    'N4 yayın: iki onaydan sonra kaynak değişirse (%s) 409, gönderim niyeti yazılmaz, e-posta gitmez',
    async (mutation) => {
      await withHttp(OK, async (ctx) => {
        const key = `n4-${mutation.toLowerCase().replace(/_/g, '')}`;
        const { id } = await advance(ctx, key, 'CONTENT_APPROVED');
        await mutateSource(key, mutation);
        const before = await persisted(id);
        await post(ctx.http, id, 'publish', uP1).expect(409)
          .expect((r) => expect(r.body.code).toBe(PUBLICATION_CHANGED));
        const after = await persisted(id);
        expect(after).toEqual(before);
        expect(after.version.status).toBe('CONTENT_APPROVED');
        expect(after.version.sendRequestedAt).toBeNull();
        expect(after.version.publishedAt).toBeNull();
        expect(providerCalls).toHaveLength(0);
      });
    },
  );

  it('N5 gönderim sahiplenme: kalıcı gönderim niyetinden sonra kaynak iptal edilirse sahiplenilmez, sağlayıcı çağrılmaz', async () => {
    await withHttp(OK, async (ctx) => {
      const key = 'n5';
      const { id } = await advance(ctx, key, 'SEND_PENDING');
      await mutateSource(key);
      const before = await persisted(id);
      await post(ctx.http, id, 'publish', uP1).expect(409)
        .expect((r) => expect(r.body.code).toBe(PUBLICATION_CHANGED));
      const after = await persisted(id);
      expect(after).toEqual(before);
      expect(after.version.status).toBe('SEND_PENDING');
      expect(after.version.sendRequestedAt).toBeNull();
      expect(after.version.providerMessageId).toBeNull();
      expect(providerCalls).toHaveLength(0);
    });
  });

  it('N6 yeniden deneme: kanıtlı kesin retten sonra kaynak iptal edilirse sahiplenme serbest bırakılmaz, ikinci e-posta gitmez', async () => {
    await withHttp((n) => (n === 1 ? REJECTED() : OK(n)), async (ctx) => {
      const key = 'n6';
      const { id } = await advance(ctx, key, 'CONTENT_APPROVED');
      await post(ctx.http, id, 'publish', uP1).expect(201).expect((r) => expect(r.body.status).toBe('SEND_FAILED'));
      expect(providerCalls).toHaveLength(1);
      await detail(ctx.http, id).expect(200).expect((r) => expect(r.body.actions.canRetryPublication).toBe(true));
      await mutateSource(key);
      const before = await persisted(id);
      await post(ctx.http, id, 'retry-publication', uP1).expect(409)
        .expect((r) => expect(r.body.code).toBe(PUBLICATION_CHANGED));
      const after = await persisted(id);
      expect(after).toEqual(before);
      expect(after.version.status).toBe('SEND_FAILED');
      expect(after.version.sendRequestedAt).not.toBeNull();
      expect(providerCalls).toHaveLength(1);
    });
  });

  it('N7 yayın tamamlama: sağlayıcı kabulünden sonra kaynak tutmuyorsa kabul kanıtı saklanır, yayın tamamlanmaz, e-posta ikinci kez gitmez', async () => {
    const key = 'n7';
    // Tahsilat, sağlayıcı çağrısı SIRASINDA iptal edilir: sahiplenme kapısı geçilmiş, e-posta gitmiştir.
    await withHttp(async (n) => { await mutateSource(key); return OK(n); }, async (ctx) => {
      const { id } = await advance(ctx, key, 'CONTENT_APPROVED');
      await post(ctx.http, id, 'publish', uP1).expect(409)
        .expect((r) => expect(r.body.code).toBe(PUBLICATION_CHANGED));
      const blocked = await persisted(id);
      expect(blocked.version.status).toBe('SEND_PENDING');
      expect(blocked.version.publishedAt).toBeNull();
      // Kabul kanıtı kalıcı: sağlayıcı ileti kimliği, kabul zamanı ve SENT denetim kaydı.
      expect(blocked.version.providerMessageId).toBe('smtp-sg-1');
      expect(blocked.version.providerAcceptedAt).toBeInstanceOf(Date);
      expect(blocked.audits.filter((a) => a.action === 'CLIENT_FINANCIAL_DISCLOSURE_SENT')).toHaveLength(1);
      expect(blocked.audits.filter((a) => a.action === 'CLIENT_FINANCIAL_DISCLOSURE_PUBLISHED')).toHaveLength(0);
      expect(providerCalls).toHaveLength(1);

      // Yinelenen komutlar yayını tamamlamaz ve yeniden GÖNDERMEZ.
      await post(ctx.http, id, 'publish', uP1).expect(409).expect((r) => expect(r.body.code).toBe(PUBLICATION_CHANGED));
      await post(ctx.http, id, 'retry-publication', uP2).expect(409).expect((r) => expect(r.body.code).toBe(PUBLICATION_CHANGED));
      expect(await persisted(id)).toEqual(blocked);
      expect(providerCalls).toHaveLength(1);

      // Müvekkil yayımlanmamış sürümü görmez; ofis nedeni okur.
      const projection = new ClientFinancialDisclosureProjectionService(ctx.module.get<PrismaClient>(PrismaService));
      expect(JSON.stringify(await projection.getCurrentSurface({ tenantId: tA, portalUserId: puA }))).not.toContain(id);
      await detail(ctx.http, id).expect(200).expect((r) => {
        expect(r.body.sourceStatus).toBe('CHANGED');
        expect(r.body.delivery.state).toBe('PROVIDER_ACCEPTED');
      });

      // Kaynak yeniden tutarlı olursa aynı kabul kanıtıyla yayın tamamlanır; e-posta yine tekrar gitmez.
      await restoreCollection(key);
      await post(ctx.http, id, 'retry-publication', uP2).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
      const published = await persisted(id);
      expect(published.version.providerMessageId).toBe('smtp-sg-1');
      expect(published.version.providerAcceptedAt).toEqual(blocked.version.providerAcceptedAt);
      expect(published.audits.filter((a) => a.action === 'CLIENT_FINANCIAL_DISCLOSURE_SENT')).toHaveLength(1);
      expect(published.audits.filter((a) => a.action === 'CLIENT_FINANCIAL_DISCLOSURE_PUBLISHED')).toHaveLength(1);
      expect(providerCalls).toHaveLength(1);
    });
  });

  /** Yayımlanmış sürüm için düzeltme sürümü açar ve iki YENİ onayı HTTP komutlarıyla tamamlar (CONTENT_APPROVED). */
  const approvedCorrection = async ({ http }: Ctx, key: string, publishedId: string): Promise<string> => {
    const created = await request(http.getHttpServer())
      .post(`/client-financial-disclosures/office/clients/${clA}/versions/${publishedId}/corrections`)
      .set('x-test-user', uP1).send({ correctionReason: 'Sentetik düzeltme gerekçesi' }).expect(201);
    const next = created.body.disclosureVersionId as string;
    const approvalRequestId = (await post(http, next, 'request-office-approval', uReq).expect(201)).body.approvalRequestId;
    await post(http, next, 'complete-office-approval', uP1, { approvalRequestId }).expect(201);
    await post(http, next, 'request-content-approval', uReq, { approvedRecipientEmail: recipient(key) }).expect(201);
    await post(http, next, 'complete-content-approval', uP2).expect(201);
    return next;
  };

  /**
   * BİLİNEN SINIR (owner kararı, K1 / K2; PR-3 durum → çıkış yolu matrisine devredildi). Kaynak kapısı, gönderimi
   * bekleyen düzeltme sürümünü SEND_PENDING'de tutar. `reversePublishedVersion` içindeki MEVCUT kural (gönderimi
   * bekleyen düzeltmesi olan yayımlanmış sürüm geri alınamaz) bu yüzden önceki sürümün geri alınmasını da reddeder.
   * PR-1 bu kuralı GEVŞETMEZ ve yeni çıkış yolu AÇMAZ: kaynak yeniden tutarlı olursa zincir tamamlanabilir kalır
   * (aşağıda kanıtlanır); önceki sürüm geri alınmış olsaydı kabul edilmiş düzeltme e-postası yayınsız kalırdı.
   * Bu test gerçek davranışı kilitler; kural değişirse bilinçli güncellenmelidir.
   */
  it.each<[string, 'UNCLAIMED' | 'PROVIDER_ACCEPTED']>([
    ['gönderim sahiplenilmeden önce', 'UNCLAIMED'],
    ['sağlayıcı kabulünden sonra', 'PROVIDER_ACCEPTED'],
  ])('N9 düzeltme sürümü %s kaynak iptaliyle beklerse: düzeltme yayımlanmaz; önceki yayımlanmış sürüm güncel kalır ve geri alınamaz', async (_label, mode) => {
    const key = `n9-${mode === 'UNCLAIMED' ? 'sahipsiz' : 'kabul'}`;
    // İkinci sağlayıcı çağrısı düzeltme sürümünün e-postasıdır; kabul kipinde tahsilat o çağrı SIRASINDA iptal edilir.
    const reply = async (n: number) => {
      if (mode === 'PROVIDER_ACCEPTED' && n === 2) await mutateSource(key);
      return OK(n);
    };
    await withHttp(reply, async (ctx) => {
      const { id: v1 } = await advance(ctx, key, 'CONTENT_APPROVED');
      await post(ctx.http, v1, 'publish', uP1).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
      const v2 = await approvedCorrection(ctx, key, v1);
      if (mode === 'UNCLAIMED') {
        await ctx.module.get(ClientFinancialDisclosurePublicationService).beginSend({ tenantId: tA, disclosureVersionId: v2, actorUserId: uP1 });
        await mutateSource(key);
      }
      const expectedCalls = mode === 'UNCLAIMED' ? 1 : 2;

      await post(ctx.http, v2, 'publish', uP1).expect(409).expect((r) => expect(r.body.code).toBe(PUBLICATION_CHANGED));
      const stuck = { v1: await persisted(v1), v2: await persisted(v2) };
      expect(stuck.v1.version.status).toBe('PUBLISHED');
      expect(stuck.v2.version).toMatchObject({ status: 'SEND_PENDING', publishedAt: null, supersedesVersionId: v1 });
      if (mode === 'UNCLAIMED') {
        expect(stuck.v2.version).toMatchObject({ sendRequestedAt: null, providerMessageId: null });
      } else {
        expect(stuck.v2.version.providerMessageId).toBe('smtp-sg-2');
        expect(stuck.v2.audits.filter((a) => a.action === 'CLIENT_FINANCIAL_DISCLOSURE_SENT')).toHaveLength(1);
      }
      expect(providerCalls).toHaveLength(expectedCalls);

      // Önceki yayımlanmış sürümün geri alınması MEVCUT kuralla reddedilir; düzeltme komutları da yeniden göndermez.
      await post(ctx.http, v1, 'reverse', uP2, { correctionReason: 'Kaynak tahsilat iptal edildi' }).expect(409)
        .expect((r) => expect(r.body.code).toBe('DISCLOSURE_PUBLICATION_CONCURRENT_TRANSITION'));
      await post(ctx.http, v2, 'publish', uP1).expect(409).expect((r) => expect(r.body.code).toBe(PUBLICATION_CHANGED));
      await post(ctx.http, v2, 'retry-publication', uP2).expect(409);
      expect({ v1: await persisted(v1), v2: await persisted(v2) }).toEqual(stuck);
      expect(providerCalls).toHaveLength(expectedCalls);

      // Müvekkil yüzeyi: önceki sürüm güncel ve yayımlanmış kalır; düzeltme sürümü görünmez.
      const root = await prisma.clientFinancialDisclosure.findUniqueOrThrow({ where: { id: stuck.v1.version.disclosureId } });
      expect(root.currentVersionId).toBe(v1);
      const projection = new ClientFinancialDisclosureProjectionService(ctx.module.get<PrismaClient>(PrismaService));
      const surface = await projection.getCurrentSurface({ tenantId: tA, portalUserId: puA });
      expect(surface.items.find((entry) => entry.disclosureId === v1)?.remittanceStatus).toBe('PUBLISHED');
      expect(JSON.stringify(surface)).not.toContain(v2);

      // Ofis okuması iki sürümde de nedeni verir; önceki sürüm bekleyen düzeltmeyi gösterir (ekran uyarısı buna dayanır).
      await detail(ctx.http, v1).expect(200).expect((r) => {
        expect(r.body).toMatchObject({ status: 'PUBLISHED', sourceStatus: 'CHANGED', supersededByVersionId: v2 });
      });
      await detail(ctx.http, v2).expect(200).expect((r) => {
        expect(r.body).toMatchObject({ status: 'SEND_PENDING', sourceStatus: 'CHANGED', supersedesVersionId: v1 });
      });

      // Kaynak yeniden tutarlı olursa zincir tamamlanır: düzeltme yayımlanır, önceki sürüm atomik olarak yerini bırakır.
      await restoreCollection(key);
      await post(ctx.http, v2, mode === 'UNCLAIMED' ? 'publish' : 'retry-publication', uP1).expect(201)
        .expect((r) => expect(r.body.status).toBe('PUBLISHED'));
      expect((await persisted(v1)).version.status).toBe('SUPERSEDED');
      expect((await persisted(v2)).version.status).toBe('PUBLISHED');
      expect(providerCalls).toHaveLength(2);
    });
  });

  it('N8 kiracı sınırı: başka kiracının yetkili onaycısı kapıya ulaşamaz, uyarı okuyamaz; kayıt değişmez', async () => {
    await withHttp(OK, async (ctx) => {
      const key = 'n8';
      const { id, approvalRequestId } = await advance(ctx, key, 'OFFICE_APPROVAL_PENDING');
      const before = await persisted(id);
      await post(ctx.http, id, 'complete-office-approval', uForeign, { approvalRequestId }).expect(404) // F09 K10
        .expect((r) => expect(r.body.code).toBe('DISCLOSURE_APPROVAL_VERSION_NOT_FOUND'));
      await post(ctx.http, id, 'publish', uForeign).expect(404) // F09 K10
        .expect((r) => expect(r.body.code).toBe('DISCLOSURE_PUBLICATION_VERSION_NOT_FOUND'));
      await detail(ctx.http, id, uForeign).expect(404);
      // Kimliksiz istek kapıdan önce reddedilir.
      await request(ctx.http.getHttpServer()).post(`/client-financial-disclosures/${id}/complete-office-approval`).send({ approvalRequestId }).expect(403);
      expect(await persisted(id)).toEqual(before);
      expect(providerCalls).toHaveLength(0);
    });
  });

  // ── OLUMLU ─────────────────────────────────────────────────────────────────────────────────────────
  it('P1 kaynak değişmediyse zincir uçtan uca tamamlanır ve ofis okuması kaynağı güncel gösterir', async () => {
    await withHttp(OK, async (ctx) => {
      const key = 'p1';
      const { id } = await advance(ctx, key, 'CONTENT_APPROVED');
      await detail(ctx.http, id).expect(200).expect((r) => expect(r.body.sourceStatus).toBe('CURRENT'));
      await post(ctx.http, id, 'publish', uP1).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
      expect(providerCalls).toEqual([{ to: recipient(key) }]);
      const published = await detail(ctx.http, id).expect(200);
      expect(published.body.status).toBe('PUBLISHED');
      expect(published.body.sourceStatus).toBe('CURRENT');
    });
  });

  it('P2 idempotent tekrar: onaylanmış geçmiş karar kaynak sonradan iptal edilse de yeniden yargılanmaz ve yazım üretmez', async () => {
    await withHttp(OK, async (ctx) => {
      const key = 'p2';
      const { id, approvalRequestId } = await advance(ctx, key, 'OFFICE_APPROVED');
      await mutateSource(key);
      const before = await persisted(id);
      await post(ctx.http, id, 'complete-office-approval', uP1, { approvalRequestId }).expect(201)
        .expect((r) => expect(r.body).toMatchObject({ status: 'OFFICE_APPROVED', replayed: true }));
      expect(await persisted(id)).toEqual(before);
    });
  });

  it('P3 tercih 5: ofis okuması uyarıyı okuma anında türetir; taslakta ve yayından sonra; yasak alan sızmaz', async () => {
    await withHttp(OK, async (ctx) => {
      const draftKey = 'p3-taslak';
      const draft = await advance(ctx, draftKey, 'DRAFT');
      await detail(ctx.http, draft.id).expect(200).expect((r) => expect(r.body.sourceStatus).toBe('CURRENT'));
      await mutateSource(draftKey);
      const draftBefore = await persisted(draft.id);
      const changedDraft = await detail(ctx.http, draft.id, uReq).expect(200);
      expect(changedDraft.body.sourceStatus).toBe('CHANGED');
      expect(changedDraft.body.status).toBe('DRAFT');
      expect(() => assertOfficeDisclosureProjectionSafe(changedDraft.body)).not.toThrow();
      for (const leak of [colId(draftKey), dispId(draftKey), 'sourceFingerprint', 'CANCELLED']) {
        expect(JSON.stringify(changedDraft.body)).not.toContain(leak);
      }
      // Okuma türetmedir: hiçbir kayıt yazılmaz.
      expect(await persisted(draft.id)).toEqual(draftBefore);

      const key = 'p3-yayin';
      const { id } = await advance(ctx, key, 'CONTENT_APPROVED');
      await post(ctx.http, id, 'publish', uP1).expect(201);
      await mutateSource(key);
      const before = await persisted(id);
      const changed = await detail(ctx.http, id).expect(200);
      expect(changed.body.status).toBe('PUBLISHED');
      expect(changed.body.sourceStatus).toBe('CHANGED');
      expect(() => assertOfficeDisclosureProjectionSafe(changed.body)).not.toThrow();
      // Otomatik geri alma YOK: sürüm yayımlanmış kalır, kayıt değişmez, e-posta gitmez.
      expect(await persisted(id)).toEqual(before);
      expect(providerCalls).toHaveLength(1);
      // Portal işareti YOK: müvekkil projeksiyonu sürümü aynen gösterir, uyarı alanı taşımaz.
      const projection = new ClientFinancialDisclosureProjectionService(ctx.module.get<PrismaClient>(PrismaService));
      const surface = await projection.getCurrentSurface({ tenantId: tA, portalUserId: puA });
      const item = surface.items.find((entry) => entry.disclosureId === id);
      expect(item?.remittanceStatus).toBe('PUBLISHED');
      expect(JSON.stringify(surface)).not.toContain('sourceStatus');
      expect(JSON.stringify(surface)).not.toContain('CHANGED');
    });
  });

  // İstisna N9'da kilitli: gönderimi bekleyen düzeltme sürümü varken geri alma mevcut kuralla reddedilir.
  it('P4 çıkış yolu: düzeltme sürümü bulunmayan, yayından sonra kaynağı iptal edilen sürüm gerekçeyle geri alınabilir; kapanan sürümde uyarı hesaplanmaz', async () => {
    await withHttp(OK, async (ctx) => {
      const key = 'p4';
      const { id } = await advance(ctx, key, 'CONTENT_APPROVED');
      await post(ctx.http, id, 'publish', uP1).expect(201);
      await mutateSource(key);
      await post(ctx.http, id, 'reverse', uP2, { correctionReason: 'Kaynak tahsilat iptal edildi' }).expect(201)
        .expect((r) => expect(r.body.status).toBe('REVERSED'));
      const state = await persisted(id);
      expect(state.version.status).toBe('REVERSED');
      expect(state.audits.find((a) => a.action === 'CLIENT_FINANCIAL_DISCLOSURE_REVERSED')).toMatchObject({ actorType: 'USER', userId: uP2 });
      await detail(ctx.http, id).expect(200).expect((r) => {
        expect(r.body.status).toBe('REVERSED');
        expect(r.body.sourceStatus).toBeNull();
      });
      expect(providerCalls).toHaveLength(1);
    });
  });
});
