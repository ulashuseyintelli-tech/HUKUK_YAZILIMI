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
import {
  CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG,
  CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG,
} from '../client-financial-disclosure-activation';
import { PrismaService } from '../../../prisma/prisma.service';
import { proveTestIdentities } from '../../office-approval/__tests__/synthetic-tckn.fixture';
import { appointFinanceManager, appointSecondFinanceApprover, grantClientFinance } from '../../../../test/finance-access';

/**
 * Owner kararı 3 (24.12.2026) — PASİF MÜVEKKİLE MALİ BİLDİRİM GÖNDERİLMEZ. Gerçek HTTP + Nest bileşimi + PostgreSQL 16.
 *
 * Her taşıma adımı (yayın, bekleyen gönderim, yeniden deneme, portalda yayın) müvekkilin durumunu işlem anında okur.
 * Ret hiçbir kayıt yazmaz ve sağlayıcı çağrılmaz. Sahte olan tek şey sağlayıcının ağ çağrısıdır; veriler sentetiktir.
 */
describeDb('Owner kararı 3 — pasif müvekkile mali bildirim (HTTP + gerçek PG)', () => {
  const prisma = new PrismaClient();
  const sql = (q: string) => prisma.$executeRawUnsafe(q);

  const S = Math.random().toString(36).slice(2, 10);
  const tA = `ic-t-${S}`;
  const tB = `ic-tb-${S}`;
  const clA = `ic-cl-${S}`;
  const caseA = `ic-case-${S}`;
  const ccA = `ic-cc-${S}`;
  const puA = `ic-pu-${S}`;
  const uReq = `ic-req-${S}`;
  const uP1 = `ic-p1-${S}`;
  const uP2 = `ic-p2-${S}`;
  const uForeign = `ic-fp-${S}`;

  const CLIENT_INACTIVE = 'DISCLOSURE_PUBLICATION_CLIENT_INACTIVE';
  const INACTIVE_TEXT = /^Müvekkil pasif.*gönderilmedi.*etkinleştirin\. Etkinleştirme şu anda uygulama ekranlarından yapılamıyor\.$/;
  const setActive = (isActive: boolean) => prisma.client.update({ where: { id: clA }, data: { isActive } });

  const providerCalls: Array<{ to: string }> = [];
  const OK = (n: number) => ({ success: true, messageId: `smtp-ic-${n}`, provider: 'smtp', deliveryOutcome: 'ACCEPTED' });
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

  const colId = (key: string) => `ic-col-${key}-${S}`;
  const dispId = (key: string) => `ic-disp-${key}-${S}`;
  const recipient = (key: string) => `alici-${key}-${S}@example.test`;

  /** CONFIRMED tahsilat + POSTED dağıtım + iki kalem (sentetik tutarlar). */
  const seedSource = async (key: string) => {
    await prisma.clientContact.create({ data: { clientId: clA, type: 'EMAIL', value: recipient(key) } });
    await sql(`INSERT INTO "Collection"("id","tenantId","caseId","amount","currency","type","date","status","idempotencyKey","updatedAt")
      VALUES ('${colId(key)}','${tA}','${caseA}',1200.00,'TRY','TAHSILAT'::"CollectionType",'2026-03-01T09:30:00Z','CONFIRMED'::"CollectionStatus",'ic-idem-${key}-${S}',now())`);
    await sql(`INSERT INTO "CollectionDisposition"("id","tenantId","caseId","collectionId","beneficiaryScope","caseClientId","status","totalAmount","currency","postedAt","createdAt","updatedAt")
      VALUES ('${dispId(key)}','${tA}','${caseA}','${colId(key)}','SINGLE_CASE_CLIENT'::"CollectionDispositionBeneficiaryScope",
        '${ccA}','POSTED'::"CollectionDispositionStatus",1200.00,'TRY','2026-03-02T10:00:00Z',now(),now())`);
    await sql(`INSERT INTO "CollectionDispositionLine"("id","dispositionId","type","amount","createdAt") VALUES
      ('ic-dl-${key}-${S}-a','${dispId(key)}','CLIENT_PAYABLE'::"CollectionDispositionLineType",900.00,now()),
      ('ic-dl-${key}-${S}-b','${dispId(key)}','CONTRACTUAL_FEE_WITHHELD'::"CollectionDispositionLineType",300.00,now())`);
  };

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
      tenantId: tA, caseId: caseA, caseClientId: ccA, collectionDispositionId: dispId(key), sendIdempotencyKey: `ic-send-${key}-${S}`,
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
    await sql(`INSERT INTO "Tenant"("id","name","slug","createdAt","updatedAt") VALUES ('${tA}','IC-${S}','${tA}',now(),now()), ('${tB}','ICB-${S}','${tB}',now(),now())`);
    await sql(`INSERT INTO "Client"("id","tenantId","type","email","updatedAt") VALUES ('${clA}','${tA}','PERSON'::"ClientType",'muvekkil-${S}@example.test',now())`);
    await sql(`INSERT INTO "Case"("id","tenantId","fileNumber","type","updatedAt") VALUES ('${caseA}','${tA}','IC-${S}','GENERAL_EXECUTION'::"CaseType",now())`);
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
    await sql(`DELETE FROM "CollectionDispositionLine" WHERE id LIKE 'ic-dl-%${S}%'`);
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

  beforeEach(async () => {
    providerCalls.length = 0;
    await setActive(true);
  });

  const refused = (r: { body: { code?: string; message?: string } }) => {
    expect(r.body.code).toBe(CLIENT_INACTIVE);
    expect(r.body.message).toMatch(INACTIVE_TEXT);
  };

  /** Sağlayıcı kabul ettikten sonra: e-posta gitmiştir, engellenen yalnız portal yayımıdır. */
  const acceptedNotPublished = (r: { body: { code?: string; message?: string } }) => {
    expect(r.body.code).toBe('DISCLOSURE_PUBLICATION_ACCEPTED_CLIENT_INACTIVE');
    expect(r.body.message).toContain('E-posta sağlayıcı tarafından kabul edildi; müvekkil pasif olduğu için portalda yayımlanmadı.');
    expect(r.body.message).not.toContain('gönderilmedi');
  };

  it('yayın: iki onaydan sonra pasifleşen müvekkilde 409; hiçbir kayıt yazılmaz, sağlayıcı çağrılmaz, ekran nedeni alır', async () => {
    await withHttp(OK, async (ctx) => {
      const { id } = await advance(ctx, 'p1', 'CONTENT_APPROVED');
      await detail(ctx.http, id).expect(200).expect((r) => {
        expect(r.body.actions.canPublish).toBe(true);
        expect(r.body).not.toHaveProperty('clientInactive');
      });
      await setActive(false);
      const before = await persisted(id);
      await post(ctx.http, id, 'publish', uP1).expect(409).expect(refused);
      expect(await persisted(id)).toEqual(before);
      expect(before.version.status).toBe('CONTENT_APPROVED');
      expect(providerCalls).toHaveLength(0);
      await detail(ctx.http, id).expect(200).expect((r) => {
        expect(r.body.clientInactive).toBe(true);
        expect(r.body.actions.canPublish).toBe(false);
      });
    });
  });

  it('bekleyen gönderim: kalıcı gönderim niyetinden sonra pasifleşen müvekkil gönderim anında yeniden denetlenir', async () => {
    await withHttp(OK, async (ctx) => {
      const { id } = await advance(ctx, 'p2', 'SEND_PENDING');
      await setActive(false);
      const before = await persisted(id);
      await post(ctx.http, id, 'publish', uP1).expect(409).expect(refused);
      const after = await persisted(id);
      expect(after).toEqual(before);
      expect(after.version.sendRequestedAt).toBeNull();
      expect(providerCalls).toHaveLength(0);

      // Müvekkil yeniden etkinleşince aynı sürüm bir kez gönderilir.
      await setActive(true);
      await post(ctx.http, id, 'publish', uP1).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
      expect(providerCalls).toHaveLength(1);
    });
  });

  it('yeniden deneme: kesin retten sonra pasifleşen müvekkilde sahiplenme serbest bırakılmaz, ikinci e-posta gitmez', async () => {
    await withHttp((n) => (n === 1 ? REJECTED() : OK(n)), async (ctx) => {
      const { id } = await advance(ctx, 'p3', 'CONTENT_APPROVED');
      await post(ctx.http, id, 'publish', uP1).expect(201).expect((r) => expect(r.body.status).toBe('SEND_FAILED'));
      await setActive(false);
      const before = await persisted(id);
      await post(ctx.http, id, 'retry-publication', uP1).expect(409).expect(refused);
      const after = await persisted(id);
      expect(after).toEqual(before);
      expect(after.version.status).toBe('SEND_FAILED');
      expect(providerCalls).toHaveLength(1);
      await detail(ctx.http, id).expect(200).expect((r) => expect(r.body.actions.canRetryPublication).toBe(false));
    });
  });

  it('portal: sağlayıcı çağrısı sırasında pasifleşen müvekkilin portalında yayımlanmaz; kabul kanıtı kalır, e-posta yinelenmez', async () => {
    await withHttp(async (n) => { await setActive(false); return OK(n); }, async (ctx) => {
      const { id } = await advance(ctx, 'p4', 'CONTENT_APPROVED');
      await post(ctx.http, id, 'publish', uP1).expect(409).expect(acceptedNotPublished);
      const blocked = await persisted(id);
      expect(blocked.version).toMatchObject({ status: 'SEND_PENDING', publishedAt: null, providerMessageId: 'smtp-ic-1' });
      expect(blocked.audits.filter((a) => a.action === 'CLIENT_FINANCIAL_DISCLOSURE_SENT')).toHaveLength(1);
      await post(ctx.http, id, 'retry-publication', uP1).expect(409).expect(acceptedNotPublished);
      expect(await persisted(id)).toEqual(blocked);
      expect(providerCalls).toHaveLength(1);
      const projection = new ClientFinancialDisclosureProjectionService(ctx.module.get<PrismaClient>(PrismaService));
      await setActive(true);
      expect(JSON.stringify(await projection.getCurrentSurface({ tenantId: tA, portalUserId: puA }))).not.toContain(id);
      await post(ctx.http, id, 'retry-publication', uP1).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
      expect(providerCalls).toHaveLength(1);
    });
  });

  it('eşzamanlılık: tamamlanmamış pasifleştirme varken yayın bekler, pasifleştirme işlenince reddedilir', async () => {
    await withHttp(OK, async (ctx) => {
      const { id } = await advance(ctx, 'p5', 'SEND_PENDING');
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let locked!: () => void;
      const ready = new Promise<void>((resolve) => { locked = resolve; });
      const passivation = prisma.$transaction(async (tx) => {
        await tx.client.update({ where: { id: clA }, data: { isActive: false } });
        locked();
        await held;
      }, { timeout: 20_000 });
      await ready;
      let settled = false;
      const publish = post(ctx.http, id, 'publish', uP1).then((r) => { settled = true; return r; });
      let waiting = 0;
      for (let i = 0; i < 50 && waiting === 0 && !settled; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        waiting = Number((await prisma.$queryRaw<Array<{ n: bigint }>>`
          SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%FOR SHARE OF c%'`)[0].n);
      }
      const finishedBeforeCommit = settled;
      release();
      await passivation;
      const response = await publish;
      expect(waiting).toBe(1);
      expect(finishedBeforeCommit).toBe(false);
      expect(response.status).toBe(409);
      refused(response);
      expect(providerCalls).toHaveLength(0);
    });
  });
});
