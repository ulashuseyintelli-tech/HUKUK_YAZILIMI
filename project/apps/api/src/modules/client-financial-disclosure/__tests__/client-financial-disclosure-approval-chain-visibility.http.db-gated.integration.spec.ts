jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('No renderer in F09 approval-chain acceptance'); } }));
import { Test, type TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { ForbiddenException, ValidationPipe, type INestApplication } from '@nestjs/common';
import request = require('supertest');
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PrismaClient } from '@prisma/client';
import { describeDb } from '../../../../test/describe-db';
import { EmailProviderService, type EmailOptions } from '../../notification/email-provider.service';
import { ClientFinancialDisclosureCommandService } from '../../client-settlement/client-financial-disclosure-command.service';
import type { DispositionPostingService } from '../../client-settlement/disposition-posting.service';
import { ClientFinancialDisclosurePublicationService } from '../client-financial-disclosure-publication.service';
import { ClientFinancialDisclosureWriterService } from '../client-financial-disclosure-writer.service';
import { ClientFinancialDisclosureModule } from '../client-financial-disclosure.module';
import { assertOfficeDisclosureProjectionSafe } from '../client-financial-disclosure-office-contract';
import { parseClientFinancialDisclosureRenderOutput } from '../client-financial-disclosure-renderer.contract';
import {
  CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG,
  CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG,
} from '../client-financial-disclosure-activation';
import { AuditService } from '../../audit/audit.service';
import { reopenSupersededFinanceApprovalsInTx } from '../../work-scope-permission/finance-authority-change';
import { PrismaModule } from '../../../prisma/prisma.module';
import { PrismaService } from '../../../prisma/prisma.service';
import { appointFinanceManager, appointSecondFinanceApprover, grantClientFinance } from '../../../../test/finance-access';

/**
 * F09 R03 PR-4 — ONAY ZİNCİRİ GÖRÜNÜRLÜĞÜ (tercih 7 ve 8). GERÇEK HTTP + GERÇEK Nest bileşimi + GERÇEK PostgreSQL 16.
 *
 * - MANAGER onaycı ofis onayını FD'nin kendi ucundan tamamlar: talep, sürüme bağlı kayıttan SUNUCUDA çözülür; talep
 *   kimliği hiçbir FD okuma yüzeyine çıkmaz ve genel Onay Kutusu'na gerek kalmaz.
 * - İlk sürüm üretimi, ofis onayı talebi, ofis onayı, içerik onayı talebi (alıcıyı seçen kişi) ve içerik onayı denetim
 *   kaydı yazar; yinelemede ve rette yazmaz; denetim kaydı yazılamazsa geçiş geri sarılır.
 * - Geri alma gerekçesi denetim kaydına yazılır; ezilen düzeltme gerekçesinin eski değeri denetim kaydında korunur.
 * - Müvekkile gösterilen gerekçe en çok 500 karakterdir (düzeltme + geri alma).
 * - Zaman çizelgesi sürümü / düzeltme taslağını açanı yalnız "büro kullanıcısı" sınıfıyla gösterir (KI-230: ad / kimlik yok).
 * - Bağımsız onaycı sayımı ofis onayı ve içerik onayı talebinde döner; sayım yalnız bilgidir, kural gevşemez.
 * - F09 K5: tutarı değişmeyen düzeltmede büro detayı bunu yayına kadar söyler; onay, yayın, e-posta ve mühür değişmez.
 *
 * Sahte olan TEK şey sağlayıcının ağ çağrısı ile kimlik bağdaştırıcısıdır; gerçek e-posta gönderilmez. Bütün veriler sentetiktir.
 */
describeDb('F09 R03 PR-4 — onay zinciri görünürlüğü (HTTP + gerçek PG)', () => {
  jest.setTimeout(120_000);
  const prisma = new PrismaClient();
  const sql = (q: string) => prisma.$executeRawUnsafe(q);

  const S = Math.random().toString(36).slice(2, 10);
  const tA = `ac-t-${S}`;
  const tB = `ac-tb-${S}`;
  const clA = `ac-cl-${S}`;
  const clOther = `ac-cl2-${S}`;
  const caseA = `ac-case-${S}`;
  const ccA = `ac-cc-${S}`;
  const uPrep = `ac-prep-${S}`; // hazırlayan; LAWYER (onaycı değil)
  const uReq = `ac-req-${S}`; // ofis onayını isteyen; LAWYER (onaycı değil)
  const uSel = `ac-sel-${S}`; // alıcıyı seçen; avukat kaydı yok
  const uM = `ac-m-${S}`; // MANAGER, canApproveOfficeActions=false
  const uP1 = `ac-p1-${S}`; // PARTNER
  const uP2 = `ac-p2-${S}`; // PARTNER
  const uL = `ac-l-${S}`; // LAWYER: onaycı DEĞİL
  const uViewer = `ac-v-${S}`; // VIEWER rolü + PARTNER avukat
  const uForeign = `ac-fp-${S}`; // başka kiracının PARTNER'ı

  const A = {
    VERSION_CREATED: 'CLIENT_FINANCIAL_DISCLOSURE_VERSION_CREATED',
    CORRECTION_CREATED: 'CLIENT_FINANCIAL_DISCLOSURE_CORRECTION_CREATED',
    OFFICE_REQUESTED: 'CLIENT_FINANCIAL_DISCLOSURE_OFFICE_APPROVAL_REQUESTED',
    OFFICE_APPROVED: 'CLIENT_FINANCIAL_DISCLOSURE_OFFICE_APPROVED',
    CONTENT_REQUESTED: 'CLIENT_FINANCIAL_DISCLOSURE_CONTENT_APPROVAL_REQUESTED',
    CONTENT_APPROVED: 'CLIENT_FINANCIAL_DISCLOSURE_CONTENT_APPROVED',
    SENT: 'CLIENT_FINANCIAL_DISCLOSURE_SENT',
    PUBLISHED: 'CLIENT_FINANCIAL_DISCLOSURE_PUBLISHED',
    REVERSED: 'CLIENT_FINANCIAL_DISCLOSURE_REVERSED',
    SUPERSEDED: 'CLIENT_FINANCIAL_DISCLOSURE_SUPERSEDED',
  } as const;

  /** Sentetik, sağlama basamağı geçerli kimlik numarası (gerçek kişiye ait değildir; rastgele üretilir). */
  const syntheticIdentity = (): string => {
    const d = [1 + Math.floor(Math.random() * 9), ...Array.from({ length: 8 }, () => Math.floor(Math.random() * 10))];
    const d10 = ((((d[0] + d[2] + d[4] + d[6] + d[8]) * 7 - (d[1] + d[3] + d[5] + d[7])) % 10) + 10) % 10;
    const d11 = ([...d, d10].reduce((a, b) => a + b, 0)) % 10;
    return [...d, d10, d11].join('');
  };
  const distinctIdentities = (count: number): string[] => {
    const set = new Set<string>();
    while (set.size < count) set.add(syntheticIdentity());
    return [...set];
  };

  const providerCalls: Array<Pick<EmailOptions, 'to' | 'subject' | 'text'>> = [];

  type Ctx = { module: TestingModule; http: INestApplication; command: ClientFinancialDisclosureCommandService };
  type Options = { wrap?: (client: PrismaClient) => PrismaClient };

  const withHttp = async (run: (ctx: Ctx) => Promise<void>, options: Options = {}) => {
    const write = process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG];
    process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG] = 'true';
    const base = new PrismaClient();
    const client = options.wrap ? options.wrap(base) : base;
    const email = new EmailProviderService({
      get: (k: string) => (k === 'EMAIL_PROVIDER' ? 'smtp' : undefined),
    } as unknown as ConfigService);
    jest.spyOn(email, 'send').mockImplementation(async (o) => {
      providerCalls.push({ to: o.to, subject: o.subject, text: o.text });
      return { success: true, messageId: `smtp-ac-${providerCalls.length}-${S}`, provider: 'smtp', deliveryOutcome: 'ACCEPTED' } as never;
    });
    const module = await Test.createTestingModule({ imports: [ClientFinancialDisclosureModule, PrismaModule] })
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
      .compile();
    const http = module.createNestApplication();
    http.useLogger(false);
    http.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    // İlk sürüm üretimi gerçek komut servisi + gerçek yazar ile; hazırlama yeterliliği bu birimin konusu değil.
    const posting = { isPrepareEligible: async (userId: string, tenantId: string) => userId === uPrep && tenantId === tA } as unknown as DispositionPostingService;
    const command = new ClientFinancialDisclosureCommandService(client as never, module.get(ClientFinancialDisclosureWriterService), posting);
    try {
      await http.init();
      await run({ module, http, command });
    } finally {
      await http.close();
      await module.close();
      await base.$disconnect();
      if (write === undefined) delete process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG];
      else process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG] = write;
    }
  };

  const colId = (key: string) => `ac-col-${key}-${S}`;
  const dispId = (key: string) => `ac-disp-${key}-${S}`;
  const recipient = (key: string) => `alici-${key}-${S}@example.test`;

  /** CONFIRMED tahsilat + POSTED dağıtım + iki kalem (sentetik tutarlar). */
  const seedSource = async (key: string) => {
    await prisma.clientContact.create({ data: { clientId: clA, type: 'EMAIL', value: recipient(key) } });
    await sql(`INSERT INTO "Collection"("id","tenantId","caseId","amount","currency","type","date","status","idempotencyKey","updatedAt")
      VALUES ('${colId(key)}','${tA}','${caseA}',1200.00,'TRY','TAHSILAT'::"CollectionType",'2026-03-01T09:30:00Z','CONFIRMED'::"CollectionStatus",'ac-idem-${key}-${S}',now())`);
    await sql(`INSERT INTO "CollectionDisposition"("id","tenantId","caseId","collectionId","beneficiaryScope","caseClientId","status","totalAmount","currency","postedAt","createdAt","updatedAt")
      VALUES ('${dispId(key)}','${tA}','${caseA}','${colId(key)}','SINGLE_CASE_CLIENT'::"CollectionDispositionBeneficiaryScope",
        '${ccA}','POSTED'::"CollectionDispositionStatus",1200.00,'TRY','2026-03-02T10:00:00Z',now(),now())`);
    await sql(`INSERT INTO "CollectionDispositionLine"("id","dispositionId","type","amount","createdAt") VALUES
      ('ac-dl-${key}-${S}-a','${dispId(key)}','CLIENT_PAYABLE'::"CollectionDispositionLineType",900.00,now()),
      ('ac-dl-${key}-${S}-b','${dispId(key)}','CONTRACTUAL_FEE_WITHHELD'::"CollectionDispositionLineType",300.00,now())`);
  };

  const post = (http: INestApplication, id: string, commandName: string, actor: string, body?: object) => {
    const call = request(http.getHttpServer()).post(`/client-financial-disclosures/${id}/${commandName}`).set('x-test-user', actor);
    return body === undefined ? call : call.send(body);
  };
  const correction = (http: INestApplication, id: string, actor: string, correctionReason: unknown) =>
    request(http.getHttpServer()).post(`/client-financial-disclosures/office/clients/${clA}/versions/${id}/corrections`)
      .set('x-test-user', actor).send({ correctionReason: correctionReason as string });
  const read = (http: INestApplication, id: string, actor: string, surface: '' | '/timeline' | '/preview' | '/recipients' = '', clientId = clA) =>
    request(http.getHttpServer()).get(`/client-financial-disclosures/office/clients/${clientId}/versions/${id}${surface}`).set('x-test-user', actor);

  type Stage = 'DRAFT' | 'OFFICE_APPROVAL_PENDING' | 'OFFICE_APPROVED' | 'CONTENT_APPROVAL_PENDING' | 'CONTENT_APPROVED' | 'PUBLISHED';
  const STAGES: readonly Stage[] = ['DRAFT', 'OFFICE_APPROVAL_PENDING', 'OFFICE_APPROVED', 'CONTENT_APPROVAL_PENDING', 'CONTENT_APPROVED', 'PUBLISHED'];

  /** Var olan sürümü istenen aşamaya HTTP komutlarıyla taşır. Ofis onayı MANAGER tarafından, talep kimliği GÖNDERİLMEDEN tamamlanır. */
  const advanceExisting = async ({ http }: Ctx, id: string, key: string, stage: Stage) => {
    const reached = (target: Stage) => STAGES.indexOf(stage) >= STAGES.indexOf(target);
    if (reached('OFFICE_APPROVAL_PENDING')) await post(http, id, 'request-office-approval', uReq).expect(201);
    if (reached('OFFICE_APPROVED')) await post(http, id, 'complete-office-approval', uM, {}).expect(201);
    if (reached('CONTENT_APPROVAL_PENDING')) {
      await post(http, id, 'request-content-approval', uSel, { approvedRecipientEmail: recipient(key) }).expect(201);
    }
    if (reached('CONTENT_APPROVED')) await post(http, id, 'complete-content-approval', uP2).expect(201);
    if (reached('PUBLISHED')) await post(http, id, 'publish', uP1).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
  };

  /** Kaynağı kurar, ilk sürümü GERÇEK komut servisiyle (hazırlayan kişiyle) üretir ve istenen aşamaya taşır. */
  const advance = async (ctx: Ctx, key: string, stage: Stage): Promise<string> => {
    await seedSource(key);
    const created = await ctx.command.createFromDisposition(tA, dispId(key), { userId: uPrep });
    await advanceExisting(ctx, created.disclosureVersionId, key, stage);
    return created.disclosureVersionId;
  };

  const versionRow = (id: string) => prisma.clientFinancialDisclosureVersion.findUniqueOrThrow({ where: { id } });
  const audits = (id: string) => prisma.auditLog.findMany({ where: { tenantId: tA, entityId: id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
  const persisted = async (id: string) => ({
    version: await versionRow(id),
    requests: await prisma.officeApprovalRequest.findMany({ where: { tenantId: tA, targetRef: id }, orderBy: { id: 'asc' } }),
    audits: await audits(id),
  });
  const requestIdOf = async (id: string) => (await versionRow(id)).officeApprovalRequestId as string;

  /** Owner kararı 27.12.2026, soru 51-B: mali onayı yalnız mali yetki sahibi ile ikinci mali yetkili verir; vaka, onaylayacak iki kişiyi adıyla belirler. */
  const appointApprovers = async (manager: string, second: string) => {
    await appointFinanceManager(prisma, tA, manager);
    await appointSecondFinanceApprover(prisma, tA, second);
  };

  beforeAll(async () => {
    process.env[CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG] = 'true';
    await sql(`INSERT INTO "Tenant"("id","name","slug","createdAt","updatedAt") VALUES ('${tA}','AC-${S}','${tA}',now(),now()), ('${tB}','ACB-${S}','${tB}',now(),now())`);
    await sql(`INSERT INTO "Client"("id","tenantId","type","email","updatedAt") VALUES
      ('${clA}','${tA}','PERSON'::"ClientType",'muvekkil-${S}@example.test',now()),
      ('${clOther}','${tA}','PERSON'::"ClientType",'diger-${S}@example.test',now())`);
    await sql(`INSERT INTO "Case"("id","tenantId","fileNumber","type","updatedAt") VALUES ('${caseA}','${tA}','AC-${S}','GENERAL_EXECUTION'::"CaseType",now())`);
    await sql(`INSERT INTO "CaseClient"("id","caseId","clientId","updatedAt") VALUES ('${ccA}','${caseA}','${clA}',now())`);
    const u = (id: string, tenant: string, role = 'USER') => `('${id}','${tenant}','${id}@example.test','U','${id}','${role}'::"UserRole",true,now())`;
    await sql(`INSERT INTO "User"("id","tenantId","email","name","surname","role","isActive","updatedAt") VALUES
      ${u(uPrep, tA)}, ${u(uReq, tA)}, ${u(uSel, tA)}, ${u(uM, tA)}, ${u(uP1, tA)}, ${u(uP2, tA)}, ${u(uL, tA)}, ${u(uViewer, tA, 'VIEWER')}, ${u(uForeign, tB)}`);
    const [iPrep, iReq, iM, iP1, iP2, iL] = distinctIdentities(6);
    const l = (userId: string, tenant: string, rank: string, identity: string | null) =>
      `('lw-${userId}','${tenant}','${userId}','L','${rank}','${rank}'::"LawyerRank",false,${identity ? `'${identity}'` : 'NULL'},now())`;
    await sql(`INSERT INTO "Lawyer"("id","tenantId","userId","name","surname","lawyerRank","canApproveOfficeActions","tckn","updatedAt") VALUES
      ${l(uPrep, tA, 'LAWYER', iPrep)}, ${l(uReq, tA, 'LAWYER', iReq)}, ${l(uM, tA, 'MANAGER', iM)}, ${l(uP1, tA, 'PARTNER', iP1)},
      ${l(uP2, tA, 'PARTNER', iP2)}, ${l(uL, tA, 'LAWYER', iL)}, ${l(uViewer, tA, 'PARTNER', null)}, ${l(uForeign, tB, 'PARTNER', null)}`);
    // Owner kararı 27.12.2026, soru 17-B: mali bildirimi gören ve işleyen herkes müvekkil iznini açıkça taşır.
    for (const id of [uPrep, uReq, uSel, uM, uP1, uP2, uL, uViewer]) await grantClientFinance(prisma, tA, id, clA);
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
    await sql(`DELETE FROM "CollectionDispositionLine" WHERE id LIKE 'ac-dl-%${S}%'`);
    await sql(`DELETE FROM "CollectionDisposition" WHERE "tenantId" = '${tA}'`);
    await sql(`DELETE FROM "Collection" WHERE "tenantId" = '${tA}'`);
    await sql(`DELETE FROM "ClientContact" WHERE "clientId" = '${clA}'`);
    await sql(`DELETE FROM "Lawyer" WHERE "tenantId" IN ('${tA}','${tB}')`);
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
    await appointApprovers(uM, uP2);
  });

  it('S2 yetkisi biten kişinin onayı: ofis onayı geçersizse bildirim ofis onayına, yalnız içerik onayı geçersizse içerik onayına döner; gönderilmiş bildirime dokunulmaz', async () => {
    await withHttp(async (ctx) => {
      const [content, office, sent] = [await advance(ctx, 's2a', 'CONTENT_APPROVED'), await advance(ctx, 's2b', 'OFFICE_APPROVED'), await advance(ctx, 's2c', 'PUBLISHED')];
      const audit = ctx.module.get(AuditService, { strict: false });
      const reopen = () => prisma.$transaction((tx) => reopenSupersededFinanceApprovalsInTx(tx, audit, tA, uM));
      const published = await persisted(sent);
      expect(await reopen()).toBe(0);
      // İçeriği onaylayan kişi (uP2) değişir: metin ve alıcı aynı kalır.
      await appointApprovers(uM, uP1);
      expect(await reopen()).toBe(1);
      const sealed = await versionRow(content);
      expect(sealed).toMatchObject({ status: 'CONTENT_APPROVAL_PENDING', officeApprovedById: uM, contentApprovedById: null, contentApprovedAt: null, approvedRecipientEmail: recipient('s2a') });
      expect((await versionRow(office)).status).toBe('OFFICE_APPROVED');
      await post(ctx.http, content, 'complete-content-approval', uP1).expect(201);
      // Ofis onayını veren kişi (uM) değişir: iki sürüm de ofis onayına, talepleriyle birlikte döner.
      await appointApprovers(uP2, uP1);
      expect(await reopen()).toBe(2);
      for (const id of [content, office]) {
        const { version, requests, audits: rows } = await persisted(id);
        expect(version).toMatchObject({ status: 'OFFICE_APPROVAL_PENDING', officeApprovedById: null, officeApprovedAt: null, contentApprovedById: null, notificationContent: null, notificationContentHash: null, approvedRecipientEmail: null });
        expect(requests).toEqual([expect.objectContaining({ status: 'PENDING_APPROVAL', approverUserId: null, decidedAt: null, decisionNote: expect.stringMatching(/Yeniden onay gerekir/) })]);
        expect(rows.some((row) => row.action === 'CLIENT_FINANCIAL_DISCLOSURE_APPROVAL_REOPENED' && row.reasonCode === 'FINANCE_AUTHORITY_ENDED')).toBe(true);
      }
      expect(await persisted(sent)).toEqual(published);
      expect(await reopen()).toBe(0);
      // Zincir yeni yetkililerle baştan tamamlanır.
      await post(ctx.http, content, 'complete-office-approval', uP2, {}).expect(201);
      await post(ctx.http, content, 'request-content-approval', uSel, { approvedRecipientEmail: recipient('s2a') }).expect(201);
      await post(ctx.http, content, 'complete-content-approval', uP1).expect(201);
      expect((await versionRow(content)).status).toBe('CONTENT_APPROVED');
    });
  });

  // ── MANAGER onaycı ofis onayını FD ucundan tamamlar (ölçüm c) ─────────────────────────────────────────────
  it('M1 MANAGER onaycı ofis onayını talep kimliği taşımadan tamamlar; kimlik hiçbir FD okuma yüzeyine çıkmaz', async () => {
    await withHttp(async (ctx) => {
      const id = await advance(ctx, 'm1', 'OFFICE_APPROVAL_PENDING');
      const requestId = await requestIdOf(id);

      // Ekranın gördüğü yüzeyler: düğme görünür, talep kimliği hiçbir yanıtta yok.
      const detail = await read(ctx.http, id, uM).expect(200);
      expect(detail.body.actions.canCompleteOfficeApproval).toBe(true);
      const timeline = await read(ctx.http, id, uM, '/timeline').expect(200);
      const list = await request(ctx.http.getHttpServer()).get(`/client-financial-disclosures/office/clients/${clA}`).set('x-test-user', uM).expect(200);
      for (const body of [detail.body, timeline.body, list.body]) {
        expect(() => assertOfficeDisclosureProjectionSafe(body)).not.toThrow();
        expect(JSON.stringify(body)).not.toContain(requestId);
      }

      const response = await post(ctx.http, id, 'complete-office-approval', uM, {}).expect(201);
      expect(response.body).toMatchObject({ disclosureVersionId: id, previousStatus: 'OFFICE_APPROVAL_PENDING', status: 'OFFICE_APPROVED', replayed: false });

      const after = await persisted(id);
      expect(after.version).toMatchObject({ status: 'OFFICE_APPROVED', officeApprovedById: uM, officeApprovalRequestId: requestId });
      expect(after.requests).toHaveLength(1);
      expect(after.requests[0]).toMatchObject({ id: requestId, status: 'APPROVED', approverUserId: uM, requesterUserId: uReq });

      // Aynı kişinin yinelenen isteği ikinci geçiş / ikinci denetim kaydı üretmez.
      await post(ctx.http, id, 'complete-office-approval', uM, {}).expect(201).expect((r) => expect(r.body.replayed).toBe(true));
      expect(await persisted(id)).toEqual(after);
      expect(after.audits.filter((a) => a.action === A.OFFICE_APPROVED)).toHaveLength(1);
    });
  });

  it('M2 açık talep kimliği gönderen eski istemci aynen çalışır; yanlış / başka sürüme ait kimlik 409, biçimsiz kimlik 400', async () => {
    await withHttp(async (ctx) => {
      const id = await advance(ctx, 'm2a', 'OFFICE_APPROVAL_PENDING');
      const other = await advance(ctx, 'm2b', 'OFFICE_APPROVAL_PENDING');
      const before = await persisted(id);
      await post(ctx.http, id, 'complete-office-approval', uM, { approvalRequestId: await requestIdOf(other) }).expect(409)
        .expect((r) => expect(r.body.code).toBe('DISCLOSURE_APPROVAL_REQUEST_MISMATCH'));
      await post(ctx.http, id, 'complete-office-approval', uM, { approvalRequestId: `yok-${S}` }).expect(409)
        .expect((r) => expect(r.body.code).toBe('DISCLOSURE_APPROVAL_REQUEST_NOT_FOUND'));
      for (const approvalRequestId of ['', 42, null]) {
        await post(ctx.http, id, 'complete-office-approval', uM, { approvalRequestId }).expect(400);
      }
      // Yabancı alan (ör. onaycı ya da kiracı dayatması) reddedilir.
      await post(ctx.http, id, 'complete-office-approval', uM, { approverUserId: uP1 }).expect(400);
      expect(await persisted(id)).toEqual(before);

      await post(ctx.http, id, 'complete-office-approval', uM, { approvalRequestId: await requestIdOf(id) }).expect(201);
      expect((await versionRow(id)).officeApprovedById).toBe(uM);
    });
  });

  it('M3 kimliksiz tamamlama yetki ve ayrılık kurallarını gevşetmez: talep eden, onaycı olmayan avukat, VIEWER, başka kiracı ve kimliksiz istek reddedilir; kayıt değişmez', async () => {
    await withHttp(async (ctx) => {
      const id = await advance(ctx, 'm3', 'OFFICE_APPROVAL_PENDING');
      const before = await persisted(id);
      await read(ctx.http, id, uReq).expect(200).expect((r) => expect(r.body.actions.canCompleteOfficeApproval).toBe(false));
      await read(ctx.http, id, uL).expect(200).expect((r) => expect(r.body.actions.canCompleteOfficeApproval).toBe(false));

      await post(ctx.http, id, 'complete-office-approval', uReq, {}).expect(403)
        .expect((r) => expect(r.body.code).toBe('DISCLOSURE_APPROVAL_SELF_APPROVAL_FORBIDDEN'));
      await post(ctx.http, id, 'complete-office-approval', uL, {}).expect(403)
        .expect((r) => expect(r.body.code).toBe('DISCLOSURE_APPROVAL_NOT_ELIGIBLE'));
      await post(ctx.http, id, 'complete-office-approval', uViewer, {}).expect(403)
        .expect((r) => expect(r.body.code).toBe('VIEWER_WRITE_DENIED'));
      await post(ctx.http, id, 'complete-office-approval', uForeign, {}).expect(404) // F09 K10: varlık sızdırmayan ret
        .expect((r) => expect(r.body.code).toBe('DISCLOSURE_APPROVAL_VERSION_NOT_FOUND'));
      await request(ctx.http.getHttpServer()).post(`/client-financial-disclosures/${id}/complete-office-approval`).send({}).expect(403);
      // Başka müvekkil yolundan ayrıntı okunamaz.
      await read(ctx.http, id, uM, '', clOther).expect(404);
      expect(await persisted(id)).toEqual(before);
      expect(before.requests[0]).toMatchObject({ status: 'PENDING_APPROVAL' });
    });
  });

  it('M4 ofis onayı talebi olmayan taslakta kimliksiz tamamlama 409; eşzamanlı iki onaycıdan yalnız biri geçer ve tek denetim kaydı oluşur', async () => {
    await appointApprovers(uM, uP1); // bu vakada kararı uM ile uP1 verir
    await withHttp(async (ctx) => {
      const draft = await advance(ctx, 'm4a', 'DRAFT');
      const beforeDraft = await persisted(draft);
      await post(ctx.http, draft, 'complete-office-approval', uM, {}).expect(409)
        .expect((r) => expect(r.body.code).toBe('DISCLOSURE_APPROVAL_STATUS_INVALID'));
      expect(await persisted(draft)).toEqual(beforeDraft);

      const id = await advance(ctx, 'm4b', 'OFFICE_APPROVAL_PENDING');
      const [first, second] = await Promise.all([
        post(ctx.http, id, 'complete-office-approval', uM, {}),
        post(ctx.http, id, 'complete-office-approval', uP1, {}),
      ]);
      expect([first.status, second.status].sort()).toEqual([201, 409]);
      const winner = first.status === 201 ? uM : uP1;
      const after = await persisted(id);
      expect(after.version).toMatchObject({ status: 'OFFICE_APPROVED', officeApprovedById: winner });
      const approved = after.audits.filter((a) => a.action === A.OFFICE_APPROVED);
      expect(approved).toHaveLength(1);
      expect(approved[0]).toMatchObject({ actorType: 'USER', userId: winner });
    });
  });

  it('M5 kararı genel kutuda verilmiş talebin sürüme taşınması (kurtarma) da karar veren kişiyle denetim kaydı yazar; başkası taşıyamaz', async () => {
    await appointApprovers(uM, uP1); // bu vakada kararı uM ile uP1 verir
    await withHttp(async (ctx) => {
      const id = await advance(ctx, 'm5', 'OFFICE_APPROVAL_PENDING');
      const requestId = await requestIdOf(id);
      // Sentetik karşılık: talep genel onay yolunda onaylanmış, sürüm geçişi yapılmamış.
      await sql(`UPDATE "OfficeApprovalRequest" SET "status"='APPROVED'::"OfficeApprovalStatus","approverUserId"='${uP1}',"decidedAt"='2026-03-04T08:00:00Z' WHERE "id"='${requestId}'`);
      const before = await persisted(id);
      await post(ctx.http, id, 'reconcile-consumed-office-approval', uM).expect(403);
      expect(await persisted(id)).toEqual(before);

      await post(ctx.http, id, 'reconcile-consumed-office-approval', uP1).expect(201).expect((r) => expect(r.body).toMatchObject({ status: 'OFFICE_APPROVED', replayed: false }));
      const after = await persisted(id);
      expect(after.version).toMatchObject({ status: 'OFFICE_APPROVED', officeApprovedById: uP1 });
      const approved = after.audits.filter((a) => a.action === A.OFFICE_APPROVED);
      expect(approved).toHaveLength(1);
      expect(approved[0]).toMatchObject({ actorType: 'USER', userId: uP1, metadata: { version: 1, recovered: true } });
      await post(ctx.http, id, 'reconcile-consumed-office-approval', uP1).expect(201).expect((r) => expect(r.body.replayed).toBe(true));
      expect(await persisted(id)).toEqual(after);
    });
  });

  // ── Onay zinciri adımlarının denetim kayıtları ─────────────────────────────────────────────────────────────
  it('A1 zincirin her adımı kişi ile denetim kaydı yazar: ilk sürüm, ofis onayı talebi, ofis onayı, içerik onayı talebi (alıcıyı seçen), içerik onayı', async () => {
    await withHttp(async (ctx) => {
      const id = await advance(ctx, 'a1', 'PUBLISHED');
      const version = await versionRow(id);
      const rows = await audits(id);
      expect(rows.map((a) => [a.action, a.actorType, a.userId])).toEqual([
        [A.VERSION_CREATED, 'USER', uPrep],
        [A.OFFICE_REQUESTED, 'USER', uReq],
        [A.OFFICE_APPROVED, 'USER', uM],
        [A.CONTENT_REQUESTED, 'USER', uSel],
        [A.CONTENT_APPROVED, 'USER', uP2],
        [A.SENT, 'SYSTEM', null],
        [A.PUBLISHED, 'USER', uP1],
      ]);
      for (const row of rows) {
        expect(row).toMatchObject({ tenantId: tA, entityType: 'ClientFinancialDisclosureVersion', entityId: id, decisionResult: 'ALLOWED', reasonCode: row.action });
        expect(row.metadata).toMatchObject({ disclosureId: version.disclosureId, version: 1 });
      }
      // Denetim kaydı alıcı adresi, tutar, metin ya da özet TAŞIMAZ.
      const serialized = JSON.stringify(rows.map((a) => [a.metadata, a.oldValues, a.newValues]));
      for (const forbidden of ['@example.test', '1200.00', '900.00', version.snapshotHash, version.notificationContentHash, version.officeApprovalRequestId]) {
        expect(serialized).not.toContain(String(forbidden));
      }
      expect(providerCalls).toHaveLength(1);
    });
  });

  it('A2 yinelenen komutlar ikinci denetim kaydı yazmaz (ilk sürüm, ofis talebi, içerik talebi, içerik onayı); geçilmiş aşamanın komutu 409', async () => {
    await withHttp(async (ctx) => {
      const id = await advance(ctx, 'a2', 'CONTENT_APPROVED');
      const before = await persisted(id);
      await expect(ctx.command.createFromDisposition(tA, dispId('a2'), { userId: uPrep })).resolves.toMatchObject({ disclosureVersionId: id, replayed: true });
      // Sürüm ofis onayı aşamasını geçmiş: ofis onayı komutu yinelenemez (409) ve kayıt yazmaz. Ofis onayının kendi yinelemesi M1'dedir.
      await post(ctx.http, id, 'complete-office-approval', uM, {}).expect(409)
        .expect((r) => expect(r.body.code).toBe('DISCLOSURE_APPROVAL_STATUS_INVALID'));
      await post(ctx.http, id, 'complete-content-approval', uP2).expect(201).expect((r) => expect(r.body.replayed).toBe(true));
      expect(await persisted(id)).toEqual(before);

      const pending = await advance(ctx, 'a2b', 'CONTENT_APPROVAL_PENDING');
      const beforePending = await persisted(pending);
      await post(ctx.http, pending, 'request-content-approval', uSel, { approvedRecipientEmail: recipient('a2b') }).expect(201)
        .expect((r) => expect(r.body.replayed).toBe(true));
      expect(await persisted(pending)).toEqual(beforePending);

      const requested = await advance(ctx, 'a2c', 'OFFICE_APPROVAL_PENDING');
      const beforeRequested = await persisted(requested);
      await post(ctx.http, requested, 'request-office-approval', uReq).expect(201).expect((r) => expect(r.body.replayed).toBe(true));
      expect(await persisted(requested)).toEqual(beforeRequested);
      expect(beforeRequested.audits.map((a) => a.action)).toEqual([A.VERSION_CREATED, A.OFFICE_REQUESTED]);
    });
  });

  it('A3 reddedilen geçiş denetim kaydı yazmaz; üç ayrılık kuralı aynen çalışır (talep eden ≠ ofis onaycısı ≠ içerik onaycısı)', async () => {
    await withHttp(async (ctx) => {
      const id = await advance(ctx, 'a3', 'CONTENT_APPROVAL_PENDING');
      const before = await persisted(id);
      await post(ctx.http, id, 'complete-content-approval', uReq).expect(403)
        .expect((r) => expect(r.body.code).toBe('DISCLOSURE_APPROVAL_SELF_APPROVAL_FORBIDDEN'));
      await post(ctx.http, id, 'complete-content-approval', uM).expect(403)
        .expect((r) => expect(r.body.code).toBe('DISCLOSURE_APPROVAL_FOUR_EYES_VIOLATION'));
      await post(ctx.http, id, 'complete-content-approval', uL).expect(403)
        .expect((r) => expect(r.body.code).toBe('DISCLOSURE_APPROVAL_NOT_ELIGIBLE'));
      await post(ctx.http, id, 'request-content-approval', uSel, { approvedRecipientEmail: `kayitsiz-${S}@example.test` }).expect(409);
      await post(ctx.http, id, 'request-office-approval', uReq).expect(409);
      expect(await persisted(id)).toEqual(before);
      expect(before.audits.map((a) => a.action)).toEqual([A.VERSION_CREATED, A.OFFICE_REQUESTED, A.OFFICE_APPROVED, A.CONTENT_REQUESTED]);
    });
  });

  it.each<[string, string, Stage, (ctx: Ctx, id: string, key: string) => request.Test]>([
    ['ofis onayı talebi', A.OFFICE_REQUESTED, 'DRAFT', (ctx, id) => post(ctx.http, id, 'request-office-approval', uReq)],
    ['ofis onayı', A.OFFICE_APPROVED, 'OFFICE_APPROVAL_PENDING', (ctx, id) => post(ctx.http, id, 'complete-office-approval', uM, {})],
    ['içerik onayı talebi', A.CONTENT_REQUESTED, 'OFFICE_APPROVED', (ctx, id, key) => post(ctx.http, id, 'request-content-approval', uSel, { approvedRecipientEmail: recipient(key) })],
    ['içerik onayı', A.CONTENT_APPROVED, 'CONTENT_APPROVAL_PENDING', (ctx, id) => post(ctx.http, id, 'complete-content-approval', uP2)],
  ])('A4 denetim kaydı yazılamazsa %s bütünüyle geri sarılır', async (_label, action, stage, call) => {
    let failing = false;
    let attempts = 0;
    const wrap = (client: PrismaClient) => client.$extends({ query: { auditLog: { async create({ args, query }) {
      if (failing && (args.data as { action?: string }).action === action) { attempts += 1; throw new Error('isolated audit write fault'); }
      return query(args);
    } } } }) as unknown as PrismaClient;
    await withHttp(async (ctx) => {
      const key = `a4-${stage.toLowerCase().replace(/_/g, '')}`;
      const id = await advance(ctx, key, stage);
      const before = await persisted(id);
      failing = true;
      await call(ctx, id, key).expect(500);
      failing = false;
      expect(attempts).toBe(1);
      expect(await persisted(id)).toEqual(before);
      expect(before.version.status).toBe(stage);
      // Arıza kalkınca aynı komut geçer ve tek denetim kaydı yazar.
      await call(ctx, id, key).expect(201);
      expect((await audits(id)).filter((a) => a.action === action)).toHaveLength(1);
    }, { wrap });
  });

  it('A5 ilk sürüm denetim kaydı yazılamazsa kök ve sürüm oluşmaz; kişi verilmeyen eski çağrı denetim kaydı yazmaz', async () => {
    let failing = true;
    const wrap = (client: PrismaClient) => client.$extends({ query: { auditLog: { async create({ args, query }) {
      if (failing && (args.data as { action?: string }).action === A.VERSION_CREATED) throw new Error('isolated audit write fault');
      return query(args);
    } } } }) as unknown as PrismaClient;
    await withHttp(async (ctx) => {
      await seedSource('a5');
      await expect(ctx.command.createFromDisposition(tA, dispId('a5'), { userId: uPrep })).rejects.toThrow('isolated audit write fault');
      expect(await prisma.clientFinancialDisclosure.count({ where: { tenantId: tA, collectionDispositionId: dispId('a5') } })).toBe(0);
      failing = false;
      const created = await ctx.command.createFromDisposition(tA, dispId('a5'), { userId: uPrep });
      expect((await audits(created.disclosureVersionId)).map((a) => [a.action, a.userId])).toEqual([[A.VERSION_CREATED, uPrep]]);

      await seedSource('a5b');
      const legacy = await ctx.module.get(ClientFinancialDisclosureWriterService).createDisclosureVersion({
        tenantId: tA, caseId: caseA, caseClientId: ccA, collectionDispositionId: dispId('a5b'), sendIdempotencyKey: `client-financial-disclosure:${dispId('a5b')}`,
      });
      expect(await audits(legacy.versionId)).toHaveLength(0);
    }, { wrap });
  });

  // ── Gerekçe: denetim kaydı, eski değerin korunması, 500 karakter ───────────────────────────────────────────
  it('R1 geri alma gerekçesi denetim kaydına yazılır; düzeltme gerekçesi ezilirken eski değer denetim kaydında korunur (v1 → v2 → v3 ve v3 geri alma)', async () => {
    const REASON_V2 = 'Sentetik düzeltme gerekçesi iki';
    const REASON_V3 = 'Sentetik düzeltme gerekçesi üç';
    const REVERSE_V3 = 'Sentetik geri alma gerekçesi';
    await withHttp(async (ctx) => {
      const v1 = await advance(ctx, 'r1', 'PUBLISHED');
      const v2 = (await correction(ctx.http, v1, uPrep, REASON_V2).expect(201)).body.disclosureVersionId as string;
      await advanceExisting(ctx, v2, 'r1', 'PUBLISHED');
      // v1 yerine geçildi: v1'in eski gerekçesi yoktu → yalnız yeni değer.
      const supersededV1 = (await audits(v1)).filter((a) => a.action === A.SUPERSEDED);
      expect(supersededV1).toHaveLength(1);
      expect(supersededV1[0]).toMatchObject({ actorType: 'USER', userId: uP1, newValues: { correctionReason: REASON_V2 } });
      expect(supersededV1[0].oldValues).toBeNull();

      const v3 = (await correction(ctx.http, v2, uPrep, REASON_V3).expect(201)).body.disclosureVersionId as string;
      await advanceExisting(ctx, v3, 'r1', 'PUBLISHED');
      // v2 kendisi bir düzeltmeydi: kendi gerekçesi v3'ünkiyle ezildi, eski değer denetim kaydında.
      expect((await versionRow(v2)).correctionReason).toBe(REASON_V3);
      const supersededV2 = (await audits(v2)).filter((a) => a.action === A.SUPERSEDED);
      expect(supersededV2).toHaveLength(1);
      expect(supersededV2[0]).toMatchObject({
        actorType: 'USER', userId: uP1, oldValues: { correctionReason: REASON_V2 }, newValues: { correctionReason: REASON_V3 },
      });

      await post(ctx.http, v3, 'reverse', uP2, { correctionReason: `  ${REVERSE_V3}  ` }).expect(201);
      expect((await versionRow(v3)).correctionReason).toBe(REVERSE_V3);
      const reversed = (await audits(v3)).filter((a) => a.action === A.REVERSED);
      expect(reversed).toHaveLength(1);
      expect(reversed[0]).toMatchObject({
        actorType: 'USER', userId: uP2, oldValues: { correctionReason: REASON_V3 }, newValues: { correctionReason: REVERSE_V3 },
      });
      // Yinelenen geri alma ikinci kayıt yazmaz.
      await post(ctx.http, v3, 'reverse', uP2, { correctionReason: REVERSE_V3 }).expect(201).expect((r) => expect(r.body.replayed).toBe(true));
      expect((await audits(v3)).filter((a) => a.action === A.REVERSED)).toHaveLength(1);

      // Denetim sütunları ofis yüzeylerine taşınmaz.
      for (const id of [v1, v2, v3]) {
        const body = (await read(ctx.http, id, uP1, '/timeline').expect(200)).body;
        expect(() => assertOfficeDisclosureProjectionSafe(body)).not.toThrow();
        expect(JSON.stringify(body)).not.toContain('Sentetik');
      }
    });
  });

  it('R2 ilk sürümün geri alınması: gerekçe denetim kaydında, eski değer yok', async () => {
    await withHttp(async (ctx) => {
      const id = await advance(ctx, 'r2', 'PUBLISHED');
      await post(ctx.http, id, 'reverse', uM, { correctionReason: 'Sentetik geri alma' }).expect(201);
      const reversed = (await audits(id)).filter((a) => a.action === A.REVERSED);
      expect(reversed).toHaveLength(1);
      expect(reversed[0]).toMatchObject({ actorType: 'USER', userId: uM, newValues: { correctionReason: 'Sentetik geri alma' } });
      expect(reversed[0].oldValues).toBeNull();
    });
  });

  it('L1 müvekkile gösterilen gerekçe en çok 500 karakter: 501 karakter düzeltme ve geri almada 400, kayıt değişmez; 500 karakter kabul edilir', async () => {
    await withHttp(async (ctx) => {
      const id = await advance(ctx, 'l1', 'PUBLISHED');
      const before = await persisted(id);
      const countVersions = () => prisma.clientFinancialDisclosureVersion.count({ where: { tenantId: tA, disclosureId: before.version.disclosureId } });
      await correction(ctx.http, id, uPrep, 'g'.repeat(501)).expect(400);
      await post(ctx.http, id, 'reverse', uP1, { correctionReason: 'g'.repeat(501) }).expect(400);
      expect(await persisted(id)).toEqual(before);
      expect(await countVersions()).toBe(1);

      // Sunucu savunması HTTP doğrulamasından bağımsızdır: servis de sınırı uygular ve hiçbir şey yazmaz.
      await expect(ctx.module.get(ClientFinancialDisclosureWriterService).createCorrectionVersion({
        tenantId: tA, clientId: clA, actorUserId: uPrep, disclosureVersionId: id, correctionReason: 'g'.repeat(501),
      })).rejects.toMatchObject({ code: 'DISCLOSURE_SOURCE_STATE_INVALID' });
      await expect(ctx.module.get(ClientFinancialDisclosurePublicationService).reversePublishedVersion({
        tenantId: tA, disclosureVersionId: id, actorUserId: uP1, correctionReason: 'g'.repeat(501),
      })).rejects.toMatchObject({ code: 'DISCLOSURE_PUBLICATION_STATUS_INVALID' });
      expect(await persisted(id)).toEqual(before);
      expect(await countVersions()).toBe(1);

      const draft = (await correction(ctx.http, id, uPrep, 'd'.repeat(500)).expect(201)).body.disclosureVersionId as string;
      expect((await versionRow(draft)).correctionReason).toBe('d'.repeat(500));

      const other = await advance(ctx, 'l1b', 'PUBLISHED');
      await post(ctx.http, other, 'reverse', uP1, { correctionReason: 'r'.repeat(500) }).expect(201);
      expect((await versionRow(other)).correctionReason).toBe('r'.repeat(500));
    });
  });

  // ── Zaman çizelgesi (KI-230: yalnız kişi sınıfı) ──────────────────────────────────────────────────────────
  it('T1 zaman çizelgesi sürümü ve düzeltme taslağını açanı "büro kullanıcısı" sınıfıyla gösterir; kişi adı / kimliği yüzeye çıkmaz; her olay bir kez', async () => {
    await withHttp(async (ctx) => {
      const v1 = await advance(ctx, 't1', 'PUBLISHED');
      const first = (await read(ctx.http, v1, uP1, '/timeline').expect(200)).body;
      // Sıra karşılaştırılmaz: olay zamanlarının bir kısmı uygulama, bir kısmı veritabanı saatinden gelir.
      const types = (first.events as Array<{ type: string; actor: string }>).map((e) => e.type);
      expect([...types].sort()).toEqual([
        'VERSION_CREATED', 'OFFICE_APPROVAL_REQUESTED', 'OFFICE_APPROVED', 'CONTENT_APPROVAL_REQUESTED', 'CONTENT_APPROVED',
        'SEND_REQUESTED', 'PROVIDER_ACCEPTED', 'PUBLISHED',
      ].sort());
      const actorOf = (events: Array<{ type: string; actor: string }>, type: string) => events.filter((e) => e.type === type).map((e) => e.actor);
      expect(actorOf(first.events, 'VERSION_CREATED')).toEqual(['OFFICE_USER']);
      expect(actorOf(first.events, 'CONTENT_APPROVAL_REQUESTED')).toEqual(['OFFICE_USER']);

      const v2 = (await correction(ctx.http, v1, uPrep, 'Sentetik düzeltme').expect(201)).body.disclosureVersionId as string;
      const second = (await read(ctx.http, v2, uP1, '/timeline').expect(200)).body;
      expect((second.events as Array<{ type: string }>).map((e) => e.type)).toEqual(['CORRECTION_DRAFT_CREATED']);
      expect(actorOf(second.events, 'CORRECTION_DRAFT_CREATED')).toEqual(['OFFICE_USER']);
      expect(second.events[0].occurredAt).toBe((await versionRow(v2)).createdAt.toISOString());

      // Kişi kaydı olmayan (eski) sürüm bugünkü gibi "sistem" görünür.
      await seedSource('t1b');
      const legacy = await ctx.module.get(ClientFinancialDisclosureWriterService).createDisclosureVersion({
        tenantId: tA, caseId: caseA, caseClientId: ccA, collectionDispositionId: dispId('t1b'), sendIdempotencyKey: `client-financial-disclosure:${dispId('t1b')}`,
      });
      const third = (await read(ctx.http, legacy.versionId, uP1, '/timeline').expect(200)).body;
      expect(third.events).toEqual([{ type: 'VERSION_CREATED', actor: 'SYSTEM', occurredAt: (await versionRow(legacy.versionId)).createdAt.toISOString() }]);

      // KI-230: kişi adı / kimliği ve denetim sütunları hiçbir çizelgede yok.
      for (const body of [first, second, third]) {
        expect(() => assertOfficeDisclosureProjectionSafe(body)).not.toThrow();
        const serialized = JSON.stringify(body);
        for (const secret of [uPrep, uReq, uSel, uM, uP1, uP2, 'userId', 'userName', 'actorType', 'Sentetik']) {
          expect(serialized).not.toContain(secret);
        }
        for (const event of body.events as Array<Record<string, unknown>>) {
          expect(Object.keys(event).sort()).toEqual(['actor', 'occurredAt', 'type']);
        }
      }
    });
  });

  // ── Tercih 8 — bağımsız onaycı eşiği 2 (sayım bilgidir; kural gevşemez) ────────────────────────────────────
  it('E1 bağımsız onaycı sayımı ofis onayı ve içerik onayı talebinde döner (yinelemede de); sayım 2\'den az olsa da kural aynen uygulanır', async () => {
    const setLawyerActive = (userId: string, active: boolean) =>
      sql(`UPDATE "Lawyer" SET "isActive" = ${active ? 'true' : 'false'} WHERE "userId" = '${userId}'`);
    await withHttp(async (ctx) => {
      try {
        // Soru 51-B: yalnız mali yetki sahibi (uM) ve ikinci mali yetkili (uP2) sayılır; rütbece yeterli öteki ortak (uP1), VIEWER ve onaycı olmayan avukat sayılmaz.
        const full = await advance(ctx, 'e1a', 'DRAFT');
        await post(ctx.http, full, 'request-office-approval', uReq).expect(201).expect((r) => expect(r.body.independentApproverCount).toBe(2));
        await post(ctx.http, full, 'complete-office-approval', uM, {}).expect(201);
        const content = await post(ctx.http, full, 'request-content-approval', uSel, { approvedRecipientEmail: recipient('e1a') }).expect(201);
        expect(content.body).toMatchObject({ status: 'CONTENT_APPROVAL_PENDING', replayed: false, independentApproverCount: 2 });
        await post(ctx.http, full, 'request-content-approval', uSel, { approvedRecipientEmail: recipient('e1a') }).expect(201)
          .expect((r) => expect(r.body).toMatchObject({ replayed: true, independentApproverCount: 2 }));

        // Mali yetkili olmayan ortağın kartı pasifken de sayı aynıdır.
        await setLawyerActive(uP1, false);
        const two = await advance(ctx, 'e1b', 'DRAFT');
        await post(ctx.http, two, 'request-office-approval', uReq).expect(201).expect((r) => expect(r.body.independentApproverCount).toBe(2));

        // Eşiğin altı: tek bağımsız onaycı. Talep yine oluşur (bilgi), ama içerik onayı ikinci bir kişi olmadan TAMAMLANAMAZ.
        await setLawyerActive(uP2, false);
        const one = await advance(ctx, 'e1c', 'DRAFT');
        await post(ctx.http, one, 'request-office-approval', uReq).expect(201).expect((r) => expect(r.body.independentApproverCount).toBe(1));
        await post(ctx.http, one, 'complete-office-approval', uM, {}).expect(201);
        await post(ctx.http, one, 'request-content-approval', uSel, { approvedRecipientEmail: recipient('e1c') }).expect(201)
          .expect((r) => expect(r.body.independentApproverCount).toBe(1));
        const before = await persisted(one);
        await post(ctx.http, one, 'complete-content-approval', uM).expect(403)
          .expect((r) => expect(r.body.code).toBe('DISCLOSURE_APPROVAL_FOUR_EYES_VIOLATION'));
        await post(ctx.http, one, 'complete-content-approval', uReq).expect(403)
          .expect((r) => expect(r.body.code).toBe('DISCLOSURE_APPROVAL_SELF_APPROVAL_FORBIDDEN'));
        expect(await persisted(one)).toEqual(before);
        expect(before.version.status).toBe('CONTENT_APPROVAL_PENDING');
      } finally {
        await setLawyerActive(uP1, true);
        await setLawyerActive(uP2, true);
      }
    });
  });

  it('E2 ofis onayını isteyenin kişi kimliği kanıtsızsa içerik onayı talebi sayım VERMEZ (yanlış "onaycı yok" alarmı yok; yinelemede de); içerik onayı da verilmez, kart tamamlanınca sürer', async () => {
    await appointApprovers(uM, uP1); // bu vakada kararı uM ile uP1 verir
    const lawyerId = `lw-${uReq}`;
    const original = (await prisma.lawyer.findUniqueOrThrow({ where: { id: lawyerId }, select: { tckn: true } })).tckn;
    expect(original).toBeTruthy();
    await withHttp(async (ctx) => {
      try {
        // Ofis onayı verildikten sonra talep edenin kartındaki kimlik numarası silindi (onay kanıtsızken verilemez: R06 / S34).
        const id = await advance(ctx, 'e2', 'DRAFT');
        await post(ctx.http, id, 'request-office-approval', uReq).expect(201);
        await post(ctx.http, id, 'complete-office-approval', uM, {}).expect(201);
        await prisma.lawyer.update({ where: { id: lawyerId }, data: { tckn: null } });

        // Talep edenin kişi anahtarı yokken "bağımsız" sayılamaz: 0 uydurulmaz, alan hiç dönmez.
        const first = await post(ctx.http, id, 'request-content-approval', uSel, { approvedRecipientEmail: recipient('e2') }).expect(201);
        expect(first.body).toMatchObject({ status: 'CONTENT_APPROVAL_PENDING', replayed: false });
        expect(first.body).not.toHaveProperty('independentApproverCount');
        const replay = await post(ctx.http, id, 'request-content-approval', uSel, { approvedRecipientEmail: recipient('e2') }).expect(201);
        expect(replay.body).toMatchObject({ replayed: true });
        expect(replay.body).not.toHaveProperty('independentApproverCount');

        // Kural gevşemez: ofis onaycısı ve talep eden içerik onayını veremez; ikinci bir onaycı tamamlar.
        await post(ctx.http, id, 'complete-content-approval', uM).expect(403)
          .expect((r) => expect(r.body.code).toBe('DISCLOSURE_APPROVAL_FOUR_EYES_VIOLATION'));
        await post(ctx.http, id, 'complete-content-approval', uReq).expect(403)
          .expect((r) => expect(r.body.code).toBe('DISCLOSURE_APPROVAL_SELF_APPROVAL_FORBIDDEN'));
        await post(ctx.http, id, 'complete-content-approval', uP1).expect(403)
          .expect((r) => expect(r.body.code).toBe('DISCLOSURE_APPROVAL_IDENTITY_UNPROVEN'));
        await prisma.lawyer.update({ where: { id: lawyerId }, data: { tckn: original } });
        await post(ctx.http, id, 'complete-content-approval', uP1).expect(201)
          .expect((r) => expect(r.body.status).toBe('CONTENT_APPROVED'));
      } finally {
        await prisma.lawyer.update({ where: { id: lawyerId }, data: { tckn: original } });
      }
    });
  });

  // FINAL-R01 B03-a: ofis onayı TALEBİ de içerik onayı talebiyle (E2) aynı koşulu kullanır.
  it('E3 ofis onayını isteyenin kişi kimliği kanıtsızsa ofis onayı talebi sayım VERMEZ (yinelemede de); kanıtlıyken onaycı gerçekten yoksa 0 döner; kural aynen uygulanır', async () => {
    const lawyerId = `lw-${uReq}`;
    const original = (await prisma.lawyer.findUniqueOrThrow({ where: { id: lawyerId }, select: { tckn: true } })).tckn;
    expect(original).toBeTruthy();
    const setLawyerActive = (userId: string, active: boolean) =>
      sql(`UPDATE "Lawyer" SET "isActive" = ${active ? 'true' : 'false'} WHERE "userId" = '${userId}'`);
    await withHttp(async (ctx) => {
      try {
        // Kiracıda üç yeterli onaycı var; talep edenin kişi anahtarı yokken "ondan bağımsız" sayılamaz → alan hiç dönmez.
        await prisma.lawyer.update({ where: { id: lawyerId }, data: { tckn: null } });
        const unknown = await advance(ctx, 'e3a', 'DRAFT');
        const first = await post(ctx.http, unknown, 'request-office-approval', uReq).expect(201);
        expect(first.body).toMatchObject({ status: 'OFFICE_APPROVAL_PENDING', replayed: false });
        expect(first.body).not.toHaveProperty('independentApproverCount');
        const replay = await post(ctx.http, unknown, 'request-office-approval', uReq).expect(201);
        expect(replay.body).toMatchObject({ replayed: true, approvalRequestId: first.body.approvalRequestId });
        expect(replay.body).not.toHaveProperty('independentApproverCount');

        // Olumsuz: sayımın verilmemesi hiçbir kapıyı açmaz — talep eden ve yetkisiz avukat ofis onayını veremez.
        const before = await persisted(unknown);
        await post(ctx.http, unknown, 'complete-office-approval', uReq, {}).expect(403)
          .expect((r) => expect(r.body.code).toBe('DISCLOSURE_APPROVAL_SELF_APPROVAL_FORBIDDEN'));
        await post(ctx.http, unknown, 'complete-office-approval', uL, {}).expect(403)
          .expect((r) => expect(r.body.code).toBe('DISCLOSURE_APPROVAL_IDENTITY_UNPROVEN'));
        expect(await persisted(unknown)).toEqual(before);

        // Karşı örnek: talep eden kanıtlı ve yeterli onaycıların hiçbiri etkin değil → gerçek 0 (alan döner).
        await prisma.lawyer.update({ where: { id: lawyerId }, data: { tckn: original } });
        for (const approver of [uM, uP1, uP2]) await setLawyerActive(approver, false);
        const none = await advance(ctx, 'e3b', 'DRAFT');
        await post(ctx.http, none, 'request-office-approval', uReq).expect(201)
          .expect((r) => expect(r.body).toMatchObject({ replayed: false, independentApproverCount: 0 }));
        await post(ctx.http, none, 'request-office-approval', uReq).expect(201)
          .expect((r) => expect(r.body).toMatchObject({ replayed: true, independentApproverCount: 0 }));
      } finally {
        await prisma.lawyer.update({ where: { id: lawyerId }, data: { tckn: original } });
        for (const approver of [uM, uP1, uP2]) await setLawyerActive(approver, true);
      }
    });
  });

  // ── F09 K5 — tutarı değişmeyen düzeltme: engellemeyen büro uyarısı ─────────────────────────────────────────
  const amountsUnchanged = async (http: INestApplication, id: string) =>
    (await read(http, id, uP1).expect(200)).body.correctionAmountsUnchanged as unknown;

  it('K5-1 tutar aynı, gerekçe ya da yalnız alıcı farklı düzeltmede uyarı yayına kadar her aşamada görünür; onay ve yayın akışı engellenmez', async () => {
    const otherRecipient = `baska-alici-${S}@example.test`;
    await prisma.clientContact.create({ data: { clientId: clA, type: 'EMAIL', value: otherRecipient } });
    await withHttp(async (ctx) => {
      const v1 = await advance(ctx, 'k5a', 'PUBLISHED');
      expect(await amountsUnchanged(ctx.http, v1)).toBeNull(); // İlk bildirim düzeltme değildir.

      // İkinci sürümün yalnız gerekçesi, üçüncü sürümün yalnız alıcısı bir öncekinden farklıdır.
      let previous = v1;
      for (const [difference, to] of [['gerekçe', recipient('k5a')], ['alıcı', otherRecipient]] as const) {
        const id = (await correction(ctx.http, previous, uPrep, 'Sentetik gerekçe').expect(201)).body.disclosureVersionId as string;
        const seen: unknown[] = [['DRAFT', await amountsUnchanged(ctx.http, id)]];
        const steps: ReadonlyArray<() => request.Test> = [
          () => post(ctx.http, id, 'request-office-approval', uReq),
          () => post(ctx.http, id, 'complete-office-approval', uM, {}),
          () => post(ctx.http, id, 'request-content-approval', uSel, { approvedRecipientEmail: to }),
          () => post(ctx.http, id, 'complete-content-approval', uP2),
          () => post(ctx.http, id, 'publish', uP1),
        ];
        for (const step of steps) seen.push([(await step().expect(201)).body.status, await amountsUnchanged(ctx.http, id)]);
        expect([difference, ...seen]).toEqual([difference,
          ['DRAFT', true], ['OFFICE_APPROVAL_PENDING', true], ['OFFICE_APPROVED', true], ['CONTENT_APPROVAL_PENDING', true], ['CONTENT_APPROVED', true],
          ['PUBLISHED', null], // Yayımlanan sürümde verilecek karar kalmamıştır.
        ]);
        expect(await versionRow(id)).toMatchObject({ supersedesVersionId: previous, correctionReason: 'Sentetik gerekçe', approvedRecipientEmail: to });
        previous = id;
      }
      expect(providerCalls.map((c) => c.to)).toEqual([recipient('k5a'), recipient('k5a'), otherRecipient]);
    });
  });

  it.each([
    ['toplam ve müvekkil neti farklı', 'k5t', 1300, 1000, 300, 0, false],
    ['toplam aynı, müvekkil neti farklı', 'k5n', 1200, 850, 350, 0, false],
    ['toplam ve müvekkil neti aynı, kesinti kalemleri farklı', 'k5l', 1200, 900, 200, 100, false],
    ['tutarlar aynı, yalnız tahsilat tarihi farklı', 'k5d', 1200, 900, 300, 0, true],
  ] as const)('K5-2 %s: uyarı bilgisi doğru', async (_label, key, total, payable, fee, expense, expected) => {
    await withHttp(async (ctx) => {
      const v1 = await advance(ctx, key, 'PUBLISHED');
      await sql(`UPDATE "Collection" SET "amount"=${total}, "date"='2026-03-05T09:30:00Z' WHERE "id"='${colId(key)}'`);
      await sql(`UPDATE "CollectionDisposition" SET "totalAmount"=${total} WHERE "id"='${dispId(key)}'`);
      await sql(`UPDATE "CollectionDispositionLine" SET "amount"=${payable} WHERE "id"='ac-dl-${key}-${S}-a'`);
      await sql(`UPDATE "CollectionDispositionLine" SET "amount"=${fee} WHERE "id"='ac-dl-${key}-${S}-b'`);
      if (expense) {
        await sql(`INSERT INTO "CollectionDispositionLine"("id","dispositionId","type","amount","createdAt") VALUES
          ('ac-dl-${key}-${S}-c','${dispId(key)}','FIRM_EXPENSE_REIMBURSEMENT'::"CollectionDispositionLineType",${expense},now())`);
      }
      const v2 = (await correction(ctx.http, v1, uPrep, 'Sentetik gerekçe').expect(201)).body.disclosureVersionId as string;
      expect(await amountsUnchanged(ctx.http, v2)).toBe(expected);
    });
  });

  it('K5-3 uyarı önizlemeye, mühürlü metne ve e-postaya girmez: düzeltme e-postası, ilk e-postanın düzeltme ibaresi eklenmiş hâlidir', async () => {
    await withHttp(async (ctx) => {
      const v1 = await advance(ctx, 'k5m', 'PUBLISHED');
      const v2 = (await correction(ctx.http, v1, uPrep, 'Sentetik gerekçe').expect(201)).body.disclosureVersionId as string;
      await advanceExisting(ctx, v2, 'k5m', 'CONTENT_APPROVED');
      expect(await amountsUnchanged(ctx.http, v2)).toBe(true);
      const { rendered } = (await read(ctx.http, v2, uP1, '/preview').expect(200)).body;
      const sealed = (await versionRow(v2)).notificationContent as string;
      await post(ctx.http, v2, 'publish', uP1).expect(201);

      const [first, second] = providerCalls;
      const [greeting, ...rest] = first.text!.split('\n');
      expect(second).toEqual({
        to: first.to,
        subject: first.subject.replace(' — ', ' (önceki bildirimin düzeltilmiş hâlidir) — '),
        text: [greeting, 'Bu bildirim, önceki bildirimin düzeltilmiş hâlidir.', ...rest].join('\n'),
      });
      expect(parseClientFinancialDisclosureRenderOutput(sealed)).toEqual(rendered);
      expect(rendered).toMatchObject({ subject: second.subject, text: second.text });
      expect((await versionRow(v2)).notificationContent).toBe(sealed);
    });
  });

  it('K5-4 düzeltme olmayan yeni bildirimde uyarı yoktur; bilgi yalnız büro detayındadır', async () => {
    await withHttp(async (ctx) => {
      const v1 = await advance(ctx, 'k5r', 'PUBLISHED');
      const v2 = (await correction(ctx.http, v1, uPrep, 'Sentetik gerekçe').expect(201)).body.disclosureVersionId as string;
      const { disclosureId } = await versionRow(v2);
      const surfaces = [
        await read(ctx.http, v2, uP1, '/timeline').expect(200),
        await read(ctx.http, v2, uP1, '/preview').expect(200),
        await request(ctx.http.getHttpServer()).get(`/client-financial-disclosures/office/clients/${clA}`).set('x-test-user', uP1).expect(200),
        await request(ctx.http.getHttpServer()).get(`/client-financial-disclosures/office/clients/${clA}/disclosures/${disclosureId}/history`).set('x-test-user', uP1).expect(200),
      ];
      for (const surface of surfaces) expect(JSON.stringify(surface.body)).not.toContain('correctionAmountsUnchanged');

      // Taslak iptal edilir, yayımlanmış bildirim geri alınır; aynı tutarla hazırlanan yeni bildirim hiçbir sürümün yerine geçmez.
      await post(ctx.http, v2, 'cancel', uP1, { reason: 'Sentetik iptal', expectedStatus: 'DRAFT' }).expect(201);
      expect(await amountsUnchanged(ctx.http, v2)).toBeNull();
      await post(ctx.http, v1, 'reverse', uP1, { correctionReason: 'Sentetik geri alma' }).expect(201);
      const reissued = await request(ctx.http.getHttpServer())
        .post(`/client-financial-disclosures/office/clients/${clA}/versions/${v2}/reissue`).set('x-test-user', uPrep).expect(201);
      expect(await versionRow(reissued.body.disclosureVersionId)).toMatchObject({ version: 3, supersedesVersionId: null, clientNetAmount: (await versionRow(v1)).clientNetAmount });
      expect(await amountsUnchanged(ctx.http, reissued.body.disclosureVersionId)).toBeNull();
    });
  });
});
