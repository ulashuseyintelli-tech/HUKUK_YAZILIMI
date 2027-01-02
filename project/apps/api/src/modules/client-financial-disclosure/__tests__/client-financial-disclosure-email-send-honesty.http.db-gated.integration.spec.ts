import { Test, type TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { ForbiddenException, ValidationPipe, type INestApplication } from '@nestjs/common';
import request = require('supertest');
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PrismaClient } from '@prisma/client';
import { describeDb } from '../../../../test/describe-db';
import { EmailProviderService } from '../../notification/email-provider.service';
import { CLIENT_FINANCIAL_DISCLOSURE_NOTIFICATION_CONTENT_CONTRACT_VERSION } from '../client-financial-disclosure-approval.contract';
import { domainSeparatedHash } from '../client-financial-disclosure-canonical';
import { ClientFinancialDisclosurePublicationService } from '../client-financial-disclosure-publication.service';
import {
  parseClientFinancialDisclosureRenderOutput,
  serializeClientFinancialDisclosureRenderOutput,
} from '../client-financial-disclosure-renderer.contract';
import { ClientFinancialDisclosureWriterService } from '../client-financial-disclosure-writer.service';
import { ClientFinancialDisclosureModule } from '../client-financial-disclosure.module';
import {
  CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG,
  CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG,
} from '../client-financial-disclosure-activation';
import { CLIENT_FINANCIAL_DISCLOSURE_CHAIN_AUDIT_ACTIONS } from '../client-financial-disclosure-publication.contract';
import { PrismaService } from '../../../prisma/prisma.service';
import { proveTestIdentities } from '../../office-approval/__tests__/synthetic-tckn.fixture';
import { appointFinanceManager, appointSecondFinanceApprover, grantClientFinance } from '../../../../test/finance-access';

/**
 * F09 R03 PR-2 — E-POSTA METNİ VE GÖNDERİM DÜRÜSTLÜĞÜ (tercih 6). GERÇEK HTTP + GERÇEK Nest bileşimi + GERÇEK PostgreSQL 16.
 *
 * (A) Metin: "Yayın tarihi" satırı yoktur ("Henüz yayımlanmadı" e-postaya girmez). Düzeltme sürümünün e-postası
 *     KONUDA ve METİNDE "önceki bildirimin düzeltilmiş hâlidir" der; gerekçe metni e-postaya GİRMEZ.
 * (B) Mühür sözleşmesi değişmez: önceden mühürlenmiş (kalıcı metni olan) sürüm yeniden üretilmez; kapılar kalıcı
 *     metnin özetini doğrular ve ESKİ metin bayt bayt gider. Ofis önizlemesi ve içerik onayı talebinin yinelemesi
 *     de kalıcı metni kullanır.
 * (C) Kabul kanıtı (sağlayıcı ileti kimliği, kabul zamanı, SENT denetim kaydı) BAŞKA HİÇBİR KAPIDAN ÖNCE kalıcılaşır.
 *     Kapı düşerse yayın TAMAMLANMAZ, kanıt KALIR; kapı sonradan tutarsa aynı kanıtla tamamlanır. E-posta ikinci
 *     kez GİTMEZ. Gönderim sırasında mühürlü alıcı / metin değişmişse kanıt yine saklanır ama yayın KALICI bloklanır.
 * (D) Hatalı / eksik sağlayıcı sonucu (kanıtsız belirsizlik) ile kanıtlı kabul güvenle ayrışır.
 *
 * Sahte olan TEK şey sağlayıcının ağ çağrısıdır; gerçek e-posta gönderilmez. Bütün veriler sentetiktir.
 */
describeDb('F09 R03 PR-2 — e-posta metni ve gönderim dürüstlüğü (HTTP + gerçek PG)', () => {
  const prisma = new PrismaClient();
  const sql = (q: string) => prisma.$executeRawUnsafe(q);

  const S = Math.random().toString(36).slice(2, 10);
  const tA = `eh-t-${S}`;
  const tB = `eh-tb-${S}`;
  const clA = `eh-cl-${S}`;
  const caseA = `eh-case-${S}`;
  const ccA = `eh-cc-${S}`;
  const uReq = `eh-req-${S}`;
  const uP1 = `eh-p1-${S}`;
  const uP2 = `eh-p2-${S}`;
  const uForeign = `eh-fp-${S}`;
  const FILE_NUMBER = `EH-${S}`;

  const CORRECTION_PHRASE = 'önceki bildirimin düzeltilmiş hâlidir';
  const CORRECTION_REASON = 'Sentetik gizli düzeltme gerekçesi';
  const OLD_LINE = 'Yayın tarihi: Henüz yayımlanmadı';
  const SENT = 'CLIENT_FINANCIAL_DISCLOSURE_SENT';
  const SEND_FAILED = 'CLIENT_FINANCIAL_DISCLOSURE_SEND_FAILED';
  const PUBLISHED = 'CLIENT_FINANCIAL_DISCLOSURE_PUBLISHED';

  // F09 R03 PR-4: onay zinciri adımları (talep / onay) artık kendi denetim kayıtlarını yazar. Bu dosyanın sınadığı
  // gönderim / yayın kayıtları, zincir kayıtları ayıklanarak eskisiyle AYNI beklentiyle karşılaştırılır.
  const CHAIN_ACTIONS: readonly string[] = Object.values(CLIENT_FINANCIAL_DISCLOSURE_CHAIN_AUDIT_ACTIONS);
  const withoutChain = <T extends { action: string }>(rows: readonly T[]): T[] => rows.filter((row) => !CHAIN_ACTIONS.includes(row.action));

  const providerCalls: Array<{ to: string; subject: string; text: string }> = [];
  /** Sağlayıcı çağrısı SÜRERKEN bir kez çalışır (başka bir kullanıcının o anda yaptığı değişikliğin benzetimi). */
  let duringSend: (() => Promise<void>) | null = null;
  const OK = (n: number) => ({ success: true, messageId: `smtp-eh-${S}-${n}`, provider: 'smtp', deliveryOutcome: 'ACCEPTED' });

  type Ctx = { module: TestingModule; http: INestApplication };

  /** Kaynak kapısı düzeneğiyle aynı kurulum: gerçek modül, gerçek PG; yalnız dış taşıma ve kimlik bağdaştırıcısı sentetik. */
  const withHttp = async (run: (ctx: Ctx) => Promise<void>, reply: (n: number) => unknown = OK) => {
    const write = process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG];
    process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG] = 'true';
    const client = new PrismaClient();
    const email = new EmailProviderService({
      get: (k: string) => (k === 'EMAIL_PROVIDER' ? 'smtp' : undefined),
    } as unknown as ConfigService);
    jest.spyOn(email, 'send').mockImplementation(async (o) => {
      providerCalls.push({ to: o.to, subject: o.subject, text: o.text ?? '' });
      if (duringSend) {
        const hook = duringSend;
        duringSend = null;
        await hook();
      }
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

  const colId = (key: string) => `eh-col-${key}-${S}`;
  const dispId = (key: string) => `eh-disp-${key}-${S}`;
  const recipient = (key: string) => `alici-${key}-${S}@example.test`;

  /** CONFIRMED tahsilat + POSTED dağıtım + iki kalem (sentetik tutarlar). */
  const seedSource = async (key: string) => {
    await prisma.clientContact.create({ data: { clientId: clA, type: 'EMAIL', value: recipient(key) } });
    await sql(`INSERT INTO "Collection"("id","tenantId","caseId","amount","currency","type","date","status","idempotencyKey","updatedAt")
      VALUES ('${colId(key)}','${tA}','${caseA}',1300.00,'TRY','TAHSILAT'::"CollectionType",'2026-04-01T09:30:00Z','CONFIRMED'::"CollectionStatus",'eh-idem-${key}-${S}',now())`);
    await sql(`INSERT INTO "CollectionDisposition"("id","tenantId","caseId","collectionId","beneficiaryScope","caseClientId","status","totalAmount","currency","postedAt","createdAt","updatedAt")
      VALUES ('${dispId(key)}','${tA}','${caseA}','${colId(key)}','SINGLE_CASE_CLIENT'::"CollectionDispositionBeneficiaryScope",
        '${ccA}','POSTED'::"CollectionDispositionStatus",1300.00,'TRY','2026-04-02T10:00:00Z',now(),now())`);
    await sql(`INSERT INTO "CollectionDispositionLine"("id","dispositionId","type","amount","createdAt") VALUES
      ('eh-dl-${key}-${S}-a','${dispId(key)}','CLIENT_PAYABLE'::"CollectionDispositionLineType",975.00,now()),
      ('eh-dl-${key}-${S}-b','${dispId(key)}','CONTRACTUAL_FEE_WITHHELD'::"CollectionDispositionLineType",325.00,now())`);
  };

  const post = (http: INestApplication, id: string, command: string, actor: string, body: object = {}) =>
    request(http.getHttpServer()).post(`/client-financial-disclosures/${id}/${command}`).set('x-test-user', actor).send(body);
  const detail = (http: INestApplication, id: string, actor = uP1) =>
    request(http.getHttpServer()).get(`/client-financial-disclosures/office/clients/${clA}/versions/${id}`).set('x-test-user', actor);
  const preview = (http: INestApplication, id: string, actor = uP1) =>
    request(http.getHttpServer()).get(`/client-financial-disclosures/office/clients/${clA}/versions/${id}/preview`).set('x-test-user', actor);

  type Stage = 'OFFICE_APPROVED' | 'CONTENT_APPROVAL_PENDING' | 'CONTENT_APPROVED' | 'SEND_PENDING';
  const STAGES: readonly Stage[] = ['OFFICE_APPROVED', 'CONTENT_APPROVAL_PENDING', 'CONTENT_APPROVED', 'SEND_PENDING'];

  /** Onay zincirini HTTP komutlarıyla istenen aşamaya taşır. */
  const approve = async ({ module, http }: Ctx, id: string, key: string, stage: Stage) => {
    const reached = (target: Stage) => STAGES.indexOf(stage) >= STAGES.indexOf(target);
    const approvalRequestId = (await post(http, id, 'request-office-approval', uReq).expect(201)).body.approvalRequestId;
    await post(http, id, 'complete-office-approval', uP1, { approvalRequestId }).expect(201);
    if (reached('CONTENT_APPROVAL_PENDING')) {
      await post(http, id, 'request-content-approval', uReq, { approvedRecipientEmail: recipient(key) }).expect(201);
    }
    if (reached('CONTENT_APPROVED')) await post(http, id, 'complete-content-approval', uP2).expect(201);
    if (reached('SEND_PENDING')) {
      await module.get(ClientFinancialDisclosurePublicationService).beginSend({ tenantId: tA, disclosureVersionId: id, actorUserId: uP1 });
    }
  };

  const advance = async (ctx: Ctx, key: string, stage: Stage): Promise<string> => {
    await seedSource(key);
    const created = await ctx.module.get(ClientFinancialDisclosureWriterService).createDisclosureVersion({
      tenantId: tA, caseId: caseA, caseClientId: ccA, collectionDispositionId: dispId(key), sendIdempotencyKey: `eh-send-${key}-${S}`,
    });
    await approve(ctx, created.versionId, key, stage);
    return created.versionId;
  };

  /** Yayımlanmış sürüm için düzeltme taslağı açar (gerekçe müvekkile ait OLMAYAN e-posta metnine girmemelidir). */
  const correctionDraft = async ({ http }: Ctx, publishedId: string): Promise<string> => {
    const created = await request(http.getHttpServer())
      .post(`/client-financial-disclosures/office/clients/${clA}/versions/${publishedId}/corrections`)
      .set('x-test-user', uP1).send({ correctionReason: CORRECTION_REASON }).expect(201);
    return created.body.disclosureVersionId as string;
  };

  const sealHash = (id: string, v: { snapshotHash: string; approvedRecipientEmail: string | null; approvedRecipientPortalUserId: string | null }, content: string, email = v.approvedRecipientEmail) =>
    domainSeparatedHash(CLIENT_FINANCIAL_DISCLOSURE_NOTIFICATION_CONTENT_CONTRACT_VERSION, {
      contractVersion: CLIENT_FINANCIAL_DISCLOSURE_NOTIFICATION_CONTENT_CONTRACT_VERSION,
      tenantId: tA, disclosureVersionId: id, snapshotHash: v.snapshotHash, notificationContent: content,
      approvedRecipientEmail: email, approvedRecipientPortalUserId: v.approvedRecipientPortalUserId,
    });

  /**
   * Bu PR'dan ÖNCE mühürlenmiş sürümün sentetik karşılığı: kalıcı metin eski biçimdedir ("Yayın tarihi: Henüz
   * yayımlanmadı" satırını taşır) ve özeti o metinle tutarlıdır. Sözleşme sürümü (V1) ve üç anahtarlı yük aynıdır.
   */
  const sealWithOldText = async (id: string) => {
    const v = await prisma.clientFinancialDisclosureVersion.findUniqueOrThrow({ where: { id } });
    const sealed = parseClientFinancialDisclosureRenderOutput(v.notificationContent as string);
    const lines = sealed.text.split('\n').filter((line) => !line.startsWith('Yayın tarihi:'));
    lines.splice(3, 0, OLD_LINE);
    const old = { ...sealed, text: lines.join('\n') };
    const content = serializeClientFinancialDisclosureRenderOutput(old);
    await prisma.clientFinancialDisclosureVersion.update({
      where: { id }, data: { notificationContent: content, notificationContentHash: sealHash(id, v, content) },
    });
    return { content, subject: old.subject, text: old.text };
  };

  const persisted = async (id: string) => ({
    version: await prisma.clientFinancialDisclosureVersion.findUniqueOrThrow({ where: { id } }),
    audits: await prisma.auditLog.findMany({ where: { tenantId: tA, entityId: id }, orderBy: { id: 'asc' } }),
  });
  const actions = (state: Awaited<ReturnType<typeof persisted>>, action: string) => state.audits.filter((a) => a.action === action);

  beforeAll(async () => {
    process.env[CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG] = 'true';
    await sql(`INSERT INTO "Tenant"("id","name","slug","createdAt","updatedAt") VALUES ('${tA}','EH-${S}','${tA}',now(),now()), ('${tB}','EHB-${S}','${tB}',now(),now())`);
    await sql(`INSERT INTO "Client"("id","tenantId","type","updatedAt") VALUES ('${clA}','${tA}','PERSON'::"ClientType",now())`);
    await sql(`INSERT INTO "Case"("id","tenantId","fileNumber","type","updatedAt") VALUES ('${caseA}','${tA}','${FILE_NUMBER}','GENERAL_EXECUTION'::"CaseType",now())`);
    await sql(`INSERT INTO "CaseClient"("id","caseId","clientId","updatedAt") VALUES ('${ccA}','${caseA}','${clA}',now())`);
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
    await sql(`UPDATE "ClientFinancialDisclosureVersion" SET "supersedesVersionId" = NULL WHERE "tenantId" = '${tA}'`);
    await sql(`DELETE FROM "ClientFinancialDisclosureVersion" WHERE "tenantId" = '${tA}'`);
    await sql(`DELETE FROM "ClientFinancialDisclosure" WHERE "tenantId" = '${tA}'`);
    await sql(`DELETE FROM "CollectionDispositionLine" WHERE id LIKE 'eh-dl-%${S}%'`);
    await sql(`DELETE FROM "CollectionDisposition" WHERE "tenantId" = '${tA}'`);
    await sql(`DELETE FROM "Collection" WHERE "tenantId" = '${tA}'`);
    await sql(`DELETE FROM "ClientContact" WHERE "clientId" = '${clA}'`);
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
    duringSend = null;
  });

  // ── (A) E-posta metni ──────────────────────────────────────────────────────────────────────────────
  it('A1 ilk sürüm: giden e-postada "Yayın tarihi" satırı ve "Henüz yayımlanmadı" yoktur; düzeltme ibaresi yoktur; mühür özeti kapılarda tutar', async () => {
    await withHttp(async (ctx) => {
      const key = 'a1';
      const id = await advance(ctx, key, 'CONTENT_APPROVED');
      const sealed = await persisted(id);
      // Mühür: özet = kalıcı metin + alıcı + snapshot (sözleşme değişmedi).
      expect(sealed.version.notificationContentHash).toBe(sealHash(id, sealed.version, sealed.version.notificationContent as string));
      const shown = (await preview(ctx.http, id).expect(200)).body.rendered;

      await post(ctx.http, id, 'publish', uP1).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
      expect(providerCalls).toHaveLength(1);
      const sent = providerCalls[0];
      expect(sent.to).toBe(recipient(key));
      expect(sent.text).not.toContain('Henüz yayımlanmadı');
      expect(sent.text).not.toContain('Yayın tarihi');
      expect(sent.subject).not.toContain('Yayın tarihi');
      expect(sent.subject).toBe(`Müvekkil finansal bilgilendirmesi — Büro dosya no: ${FILE_NUMBER}`);
      expect(`${sent.subject}\n${sent.text}`).not.toContain(CORRECTION_PHRASE);
      expect(sent.text).toContain(`Büro dosya no: ${FILE_NUMBER}`);
      // Onaycının ekranda gördüğü metin = giden metin = kalıcı metin.
      expect({ subject: sent.subject, text: sent.text }).toEqual({ subject: shown.subject, text: shown.text });
      const after = await persisted(id);
      expect(after.version.notificationContent).toBe(sealed.version.notificationContent);
      expect(after.version.notificationContentHash).toBe(sealed.version.notificationContentHash);
      // Yayından sonra da önizleme mühürlü metni gösterir (yayın tarihiyle yeniden üretilmez).
      await preview(ctx.http, id).expect(200).expect((r) => expect(r.body.rendered).toEqual(shown));
    });
  });

  it('A2 düzeltme sürümü: konu ve metin "önceki bildirimin düzeltilmiş hâlidir" der; gerekçe metni e-postaya girmez; mühür özeti kapılarda tutar', async () => {
    await withHttp(async (ctx) => {
      const key = 'a2';
      const first = await advance(ctx, key, 'CONTENT_APPROVED');
      await post(ctx.http, first, 'publish', uP1).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
      const next = await correctionDraft(ctx, first);
      // Taslak önizlemesi de (henüz mühürlenmemiş, canlı üretim) ibareyi taşır, gerekçeyi taşımaz.
      await preview(ctx.http, next).expect(200).expect((r) => {
        expect(r.body.rendered.subject).toContain(CORRECTION_PHRASE);
        expect(r.body.rendered.text).toContain(CORRECTION_PHRASE);
        expect(JSON.stringify(r.body)).not.toContain(CORRECTION_REASON);
      });
      await approve(ctx, next, key, 'CONTENT_APPROVED');
      const sealed = await persisted(next);
      expect(sealed.version.correctionReason).toBe(CORRECTION_REASON);
      expect(sealed.version.notificationContent).not.toContain(CORRECTION_REASON);
      expect(sealed.version.notificationContentHash).toBe(sealHash(next, sealed.version, sealed.version.notificationContent as string));

      await post(ctx.http, next, 'publish', uP2).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
      expect(providerCalls).toHaveLength(2);
      const sent = providerCalls[1];
      expect(sent.subject).toContain(CORRECTION_PHRASE);
      expect(sent.subject).toContain(`Büro dosya no: ${FILE_NUMBER}`);
      expect(sent.text).toContain(CORRECTION_PHRASE);
      expect(`${sent.subject}\n${sent.text}`).not.toContain(CORRECTION_REASON);
      expect(sent.text).not.toContain('Henüz yayımlanmadı');
      expect(sent.text).not.toContain('Yayın tarihi');
      // İlk sürümün e-postası düzeltme ibaresi taşımamıştı.
      expect(`${providerCalls[0].subject}\n${providerCalls[0].text}`).not.toContain(CORRECTION_PHRASE);
      expect((await persisted(first)).version.status).toBe('SUPERSEDED');
      expect((await persisted(next)).version.status).toBe('PUBLISHED');
    });
  });

  // ── (B) Mühür sözleşmesi: önceden mühürlenmiş sürüm yeniden üretilmez ───────────────────────────────
  it('B1 önceden mühürlenmiş CONTENT_APPROVED sürüm: özet kapılarda tutar, ESKİ metin bayt bayt gider, önizleme eski metni gösterir', async () => {
    await withHttp(async (ctx) => {
      const key = 'b1';
      const id = await advance(ctx, key, 'CONTENT_APPROVED');
      const old = await sealWithOldText(id);
      expect(old.text).toContain(OLD_LINE);
      await preview(ctx.http, id).expect(200)
        .expect((r) => expect(r.body.rendered).toMatchObject({ subject: old.subject, text: old.text }));

      await post(ctx.http, id, 'publish', uP1).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
      expect(providerCalls).toEqual([{ to: recipient(key), subject: old.subject, text: old.text }]);
      const after = await persisted(id);
      expect(after.version.notificationContent).toBe(old.content);
      // Yayından sonra da ekranda GİDEN (eski) metin görünür; canlı üretimle değiştirilmez.
      await preview(ctx.http, id).expect(200)
        .expect((r) => expect(r.body.rendered).toMatchObject({ subject: old.subject, text: old.text }));
    });
  });

  it('B2 önceden mühürlenmiş CONTENT_APPROVAL_PENDING sürüm: aynı alıcıyla yineleme kalıcı metni kullanır (replayed), farklı alıcı 409; onay ve yayın ESKİ metinle tamamlanır', async () => {
    await withHttp(async (ctx) => {
      const key = 'b2';
      const id = await advance(ctx, key, 'CONTENT_APPROVAL_PENDING');
      const old = await sealWithOldText(id);
      const before = await persisted(id);

      await post(ctx.http, id, 'request-content-approval', uReq, { approvedRecipientEmail: recipient(key) }).expect(201)
        .expect((r) => expect(r.body).toMatchObject({ status: 'CONTENT_APPROVAL_PENDING', replayed: true }));
      // Olumsuz: bağlı ama FARKLI bir alıcıyla yineleme mührü değiştiremez.
      const other = `diger-${key}-${S}@example.test`;
      await prisma.clientContact.create({ data: { clientId: clA, type: 'EMAIL', value: other } });
      await post(ctx.http, id, 'request-content-approval', uReq, { approvedRecipientEmail: other }).expect(409)
        .expect((r) => expect(r.body.code).toBe('DISCLOSURE_APPROVAL_STATUS_INVALID'));
      expect(await persisted(id)).toEqual(before);

      await post(ctx.http, id, 'complete-content-approval', uP2).expect(201);
      await post(ctx.http, id, 'publish', uP1).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
      expect(providerCalls).toEqual([{ to: recipient(key), subject: old.subject, text: old.text }]);
      expect((await persisted(id)).version.notificationContent).toBe(old.content);
    });
  });

  it('B3 kalıcı metni bozulmuş sürümde önizleme başka metin üretmez (fail-closed) ve yayın reddedilir', async () => {
    await withHttp(async (ctx) => {
      const id = await advance(ctx, 'b3', 'CONTENT_APPROVED');
      await prisma.clientFinancialDisclosureVersion.update({ where: { id }, data: { notificationContent: 'serbest metin' } });
      const before = await persisted(id);
      await preview(ctx.http, id).expect(403).expect((r) => {
        expect(r.body.code).toBe('DISCLOSURE_OFFICE_ACCESS_DENIED');
        expect(JSON.stringify(r.body)).not.toContain('serbest metin');
      });
      await post(ctx.http, id, 'publish', uP1).expect(409)
        .expect((r) => expect(r.body.code).toBe('DISCLOSURE_PUBLICATION_CONTENT_HASH_MISMATCH'));
      expect(await persisted(id)).toEqual(before);
      expect(providerCalls).toHaveLength(0);
    });
  });

  // ── (C) Kabul kanıtı başka hiçbir kapıdan önce kalıcılaşır ───────────────────────────────────────────
  it('C1 sağlayıcı kabulünden sonra alıcı kapısı düşerse kabul kanıtı SAKLANIR, yayın tamamlanmaz, e-posta ikinci kez gitmez; kapı tutunca aynı kanıtla tamamlanır', async () => {
    await withHttp(async (ctx) => {
      const key = 'c1';
      const id = await advance(ctx, key, 'CONTENT_APPROVED');
      // Sağlayıcı çağrısı sürerken alıcının iletişim kaydı silinir: e-posta fiilen kabul edilmiştir.
      duringSend = async () => { await prisma.clientContact.deleteMany({ where: { clientId: clA, value: recipient(key) } }); };
      await post(ctx.http, id, 'publish', uP1).expect(409)
        .expect((r) => expect(r.body.code).toBe('DISCLOSURE_RECIPIENT_NOT_LINKED'));

      const blocked = await persisted(id);
      expect(providerCalls).toHaveLength(1);
      expect(blocked.version.status).toBe('SEND_PENDING');
      expect(blocked.version.publishedAt).toBeNull();
      // Kabul kanıtı kalıcı: sağlayıcı ileti kimliği, kabul zamanı ve SYSTEM aktörlü SENT denetim kaydı.
      expect(blocked.version.providerMessageId).toBe(`smtp-eh-${S}-1`);
      expect(blocked.version.providerAcceptedAt).toBeInstanceOf(Date);
      expect(blocked.version.sendFailureCode).toBeNull();
      const sent = actions(blocked, SENT);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ actorType: 'SYSTEM', userId: null, decisionResult: 'ALLOWED' });
      expect(sent[0].metadata).toMatchObject({
        provider: 'smtp', providerMessageId: `smtp-eh-${S}-1`,
        providerAcceptedAt: blocked.version.providerAcceptedAt!.toISOString(),
        sendRequestedAt: blocked.version.sendRequestedAt!.toISOString(),
      });
      // Denetim metadatası alıcı adresi, tutar ya da özet taşımaz.
      const meta = JSON.stringify(blocked.audits.map((a) => a.metadata));
      for (const forbidden of ['@example.test', '975', '1300', blocked.version.snapshotHash, blocked.version.notificationContentHash as string]) {
        expect(meta).not.toContain(forbidden);
      }
      expect(actions(blocked, PUBLISHED)).toHaveLength(0);
      expect(actions(blocked, SEND_FAILED)).toHaveLength(0);
      // Ofis ekranı: sağlayıcı kabul etti, yayın tamamlanmadı (teslim / okundu iddiası yok).
      await detail(ctx.http, id).expect(200).expect((r) => {
        expect(r.body.status).not.toBe('PUBLISHED');
        expect(r.body.delivery.state).toBe('PROVIDER_ACCEPTED');
        expect(r.body.delivery.publishedAt).toBeNull();
      });

      // Kapı düşükken yinelenen komutlar yayını tamamlamaz ve yeniden GÖNDERMEZ.
      await post(ctx.http, id, 'publish', uP1).expect(409).expect((r) => expect(r.body.code).toBe('DISCLOSURE_RECIPIENT_NOT_LINKED'));
      await post(ctx.http, id, 'retry-publication', uP2).expect(409).expect((r) => expect(r.body.code).toBe('DISCLOSURE_RECIPIENT_NOT_LINKED'));
      // Alıcı kaydı BAŞKA bir adresle değiştirilmişse de yayın tamamlanmaz (mühürlü alıcı o adres değildir).
      const replacement = await prisma.clientContact.create({ data: { clientId: clA, type: 'EMAIL', value: `yeni-${key}-${S}@example.test` } });
      await post(ctx.http, id, 'retry-publication', uP1).expect(409).expect((r) => expect(r.body.code).toBe('DISCLOSURE_RECIPIENT_NOT_LINKED'));
      expect(await persisted(id)).toEqual(blocked);
      expect(providerCalls).toHaveLength(1);
      await prisma.clientContact.delete({ where: { id: replacement.id } });

      // Yetki ve kiracı kapsamı: kanıt saklı diye yetkisiz ya da başka kiracıdan kullanıcı yayını tamamlayamaz.
      await prisma.clientContact.create({ data: { clientId: clA, type: 'EMAIL', value: recipient(key) } });
      await post(ctx.http, id, 'retry-publication', uReq).expect(403)
        .expect((r) => expect(r.body.code).toBe('DISCLOSURE_PUBLICATION_NOT_ELIGIBLE'));
      const foreign = await post(ctx.http, id, 'retry-publication', uForeign);
      expect(foreign.status).toBeGreaterThanOrEqual(400);
      expect(foreign.status).toBeLessThan(500);
      expect(JSON.stringify(foreign.body)).not.toContain(`smtp-eh-${S}-1`);
      expect(await persisted(id)).toEqual(blocked);
      expect(providerCalls).toHaveLength(1);

      // Mühürlü alıcı yeniden bağlı: aynı kabul kanıtıyla yayın tamamlanır; e-posta yine tekrar gitmez.
      await post(ctx.http, id, 'retry-publication', uP2).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
      const published = await persisted(id);
      expect(published.version.status).toBe('PUBLISHED');
      expect(published.version.providerMessageId).toBe(blocked.version.providerMessageId);
      expect(published.version.providerAcceptedAt).toEqual(blocked.version.providerAcceptedAt);
      expect(published.version.sendRequestedAt).toEqual(blocked.version.sendRequestedAt);
      expect(actions(published, SENT)).toHaveLength(1);
      const publishedAudit = actions(published, PUBLISHED);
      expect(publishedAudit).toHaveLength(1);
      expect(publishedAudit[0]).toMatchObject({ actorType: 'USER', userId: uP2 });
      expect(providerCalls).toHaveLength(1);
    });
  });

  it('C2 kabul kanıtıyla bekleyen sürümde eşzamanlı iki tamamlama: tek yayın, tek PUBLISHED kaydı, e-posta yine tek', async () => {
    await withHttp(async (ctx) => {
      const key = 'c2';
      const id = await advance(ctx, key, 'CONTENT_APPROVED');
      duringSend = async () => { await prisma.clientContact.deleteMany({ where: { clientId: clA, value: recipient(key) } }); };
      await post(ctx.http, id, 'publish', uP1).expect(409);
      expect((await persisted(id)).version.providerMessageId).toBe(`smtp-eh-${S}-1`);
      await prisma.clientContact.create({ data: { clientId: clA, type: 'EMAIL', value: recipient(key) } });

      const settled = await Promise.all([
        post(ctx.http, id, 'retry-publication', uP1),
        post(ctx.http, id, 'retry-publication', uP2),
      ]);
      const fresh = settled.filter((r) => r.status === 201 && r.body.status === 'PUBLISHED' && r.body.replayed === false);
      expect(fresh).toHaveLength(1);
      for (const r of settled) expect([201, 409]).toContain(r.status);
      const done = await persisted(id);
      expect(done.version.status).toBe('PUBLISHED');
      expect(actions(done, PUBLISHED)).toHaveLength(1);
      expect(actions(done, SENT)).toHaveLength(1);
      expect(providerCalls).toHaveLength(1);
    });
  });

  it.each<['RECIPIENT' | 'CONTENT', string]>([
    ['RECIPIENT', 'DISCLOSURE_PUBLICATION_RECIPIENT_CHANGED'],
    ['CONTENT', 'DISCLOSURE_PUBLICATION_CONTENT_HASH_MISMATCH'],
  ])('C3 gönderim SIRASINDA mühürlü %s değişirse (özetiyle birlikte) kabul kanıtı saklanır ama yayın HİÇBİR denemede tamamlanmaz', async (kind, expectedCode) => {
    await withHttp(async (ctx) => {
      const key = `c3-${kind.toLowerCase()}`;
      const id = await advance(ctx, key, 'CONTENT_APPROVED');
      const hijacked = `baska-${key}-${S}@example.test`;
      duringSend = async () => {
        const v = await prisma.clientFinancialDisclosureVersion.findUniqueOrThrow({ where: { id } });
        if (kind === 'RECIPIENT') {
          // Bağlı ikinci bir adres dahi, gönderimi süren mühürlü alıcının yerine geçemez.
          await prisma.clientContact.create({ data: { clientId: clA, type: 'EMAIL', value: hijacked } });
          await prisma.clientFinancialDisclosureVersion.update({ where: { id }, data: {
            approvedRecipientEmail: hijacked,
            notificationContentHash: sealHash(id, v, v.notificationContent as string, hijacked),
          } });
        } else {
          const sealed = parseClientFinancialDisclosureRenderOutput(v.notificationContent as string);
          const changed = serializeClientFinancialDisclosureRenderOutput({ ...sealed, subject: `${sealed.subject} — değiştirildi` });
          await prisma.clientFinancialDisclosureVersion.update({ where: { id }, data: {
            notificationContent: changed, notificationContentHash: sealHash(id, v, changed),
          } });
        }
      };
      await post(ctx.http, id, 'publish', uP1).expect(409).expect((r) => expect(r.body.code).toBe(expectedCode));

      const blocked = await persisted(id);
      expect(providerCalls).toHaveLength(1);
      expect(providerCalls[0].to).toBe(recipient(key));
      // Gönderim olgusu kaybolmaz: ileti kimliği, kabul zamanı ve SENT denetim kaydı kalıcıdır.
      expect(blocked.version.providerMessageId).toBe(`smtp-eh-${S}-1`);
      expect(blocked.version.providerAcceptedAt).toBeInstanceOf(Date);
      expect(actions(blocked, SENT)).toHaveLength(1);
      expect(blocked.version.status).toBe('SEND_PENDING');
      expect(blocked.version.publishedAt).toBeNull();

      // Sonraki HİÇBİR komut, giden e-postayla tutmayan satırı yayımlayamaz ve yeniden gönderemez.
      for (const [command, actor] of [['publish', uP1], ['retry-publication', uP2], ['publish', uP2], ['retry-publication', uP1]] as const) {
        const response = await post(ctx.http, id, command, actor);
        expect(response.status).toBe(409);
      }
      const after = await persisted(id);
      expect(after).toEqual(blocked);
      expect(actions(after, PUBLISHED)).toHaveLength(0);
      expect(providerCalls).toHaveLength(1);
      await detail(ctx.http, id).expect(200).expect((r) => {
        expect(r.body.status).not.toBe('PUBLISHED');
        expect(r.body.delivery.state).toBe('RECONCILIATION_REQUIRED');
        expect(r.body.actions.canPublish).toBe(false);
        expect(r.body.actions.canRetryPublication).toBe(false);
      });
    });
  });

  // ── (D) Hatalı / eksik sağlayıcı sonucu ≠ kanıtlı kabul ──────────────────────────────────────────────
  it.each<[string, string, () => unknown, string]>([
    ['ileti kimliği olmayan "başarı"', 'd1a', () => ({ success: true, provider: 'smtp', deliveryOutcome: 'ACCEPTED' }), 'PROVIDER_MESSAGE_ID_MISSING'],
    ['boş ileti kimliği', 'd1b', () => ({ success: true, messageId: '   ', provider: 'smtp' }), 'PROVIDER_MESSAGE_ID_MISSING'],
    ['başka sağlayıcı kimliğiyle dönen sonuç', 'd1c', () => ({ success: true, messageId: 'mock-1', provider: 'mock', deliveryOutcome: 'ACCEPTED' }), 'DISCLOSURE_PROVIDER_IDENTITY_MISMATCH'],
    ['zaman aşımı (belirsiz)', 'd1d', () => ({ success: false, errorCode: 'ETIMEDOUT', provider: 'smtp', deliveryOutcome: 'INDETERMINATE' }), 'ETIMEDOUT'],
  ])('D1 %s: kabul kanıtı YAZILMAZ, yayın tamamlanmaz, yeniden gönderim açılmaz', async (_label, key, reply, failureCode) => {
    await withHttp(async (ctx) => {
      const id = await advance(ctx, key, 'CONTENT_APPROVED');
      await post(ctx.http, id, 'publish', uP1).expect(201).expect((r) => expect(r.body.status).toBe('SEND_FAILED'));
      const failed = await persisted(id);
      expect(providerCalls).toHaveLength(1);
      expect(failed.version.status).toBe('SEND_FAILED');
      expect(failed.version.sendFailureCode).toBe(failureCode);
      expect(failed.version.providerMessageId).toBeNull();
      expect(failed.version.providerAcceptedAt).toBeNull();
      expect(failed.version.publishedAt).toBeNull();
      expect(actions(failed, SENT)).toHaveLength(0);
      expect(actions(failed, PUBLISHED)).toHaveLength(0);
      const failure = actions(failed, SEND_FAILED);
      expect(failure).toHaveLength(1);
      expect(failure[0].metadata).toMatchObject({ deliveryOutcome: 'INDETERMINATE' });

      await detail(ctx.http, id).expect(200).expect((r) => {
        expect(r.body.delivery.state).toBe('RECONCILIATION_REQUIRED');
        expect(r.body.delivery.providerAcceptedAt).toBeNull();
        expect(r.body.actions.canRetryPublication).toBe(false);
        expect(r.body.actions.canPublish).toBe(false);
        expect(r.body.deliveryUnverified).toBe(true);
      });
      // F09 Y-37: liste de aynı ayrımı taşır; rozet "Gönderim başarısız" demez.
      await request(ctx.http.getHttpServer()).get(`/client-financial-disclosures/office/clients/${clA}`).set('x-test-user', uP1).expect(200)
        .expect((r) => expect(r.body.items.find((item: { versionId: string }) => item.versionId === id)).toMatchObject({
          status: 'SEND_FAILED', deliveryUnverified: true, actions: { canRetryPublication: false },
        }));
      await post(ctx.http, id, 'retry-publication', uP1).expect(409)
        .expect((r) => expect(r.body.code).toBe('DISCLOSURE_PUBLICATION_RECONCILIATION_REQUIRED'));
      await post(ctx.http, id, 'publish', uP1).expect(409);
      expect(await persisted(id)).toEqual(failed);
      expect(providerCalls).toHaveLength(1);
    }, reply);
  });

  it('D2 sağlayıcı çağrısı hata fırlatırsa: gönderim sahiplenmesi bırakılmaz, kabul kanıtı uydurulmaz, kör yeniden gönderim olmaz', async () => {
    await withHttp(async (ctx) => {
      const id = await advance(ctx, 'd2', 'CONTENT_APPROVED');
      const thrown = await post(ctx.http, id, 'publish', uP1);
      expect(thrown.status).toBeGreaterThanOrEqual(500);
      const claimed = await persisted(id);
      expect(providerCalls).toHaveLength(1);
      expect(claimed.version.status).toBe('SEND_PENDING');
      expect(claimed.version.sendRequestedAt).toBeInstanceOf(Date);
      expect(claimed.version.providerMessageId).toBeNull();
      expect(claimed.version.providerAcceptedAt).toBeNull();
      expect(withoutChain(claimed.audits)).toHaveLength(0);
      await detail(ctx.http, id).expect(200).expect((r) => expect(r.body.delivery.state).toBe('RECONCILIATION_REQUIRED'));
      await post(ctx.http, id, 'publish', uP1).expect(409)
        .expect((r) => expect(r.body.code).toBe('DISCLOSURE_PUBLICATION_SEND_ALREADY_CLAIMED'));
      await post(ctx.http, id, 'retry-publication', uP1).expect(409)
        .expect((r) => expect(r.body.code).toBe('DISCLOSURE_PUBLICATION_RECONCILIATION_REQUIRED'));
      expect(await persisted(id)).toEqual(claimed);
      expect(providerCalls).toHaveLength(1);
    }, () => { throw new Error('sentetik taşıma kesintisi'); });
  });

  it('D3 kanıtlı kesin ret: yeniden gönderim YALNIZ burada açılır ve tek kabul kanıtıyla yayımlanır', async () => {
    await withHttp(async (ctx) => {
      const id = await advance(ctx, 'd3', 'CONTENT_APPROVED');
      await post(ctx.http, id, 'publish', uP1).expect(201).expect((r) => expect(r.body.status).toBe('SEND_FAILED'));
      await detail(ctx.http, id).expect(200).expect((r) => {
        expect(r.body.delivery.state).toBe('FAILED_RETRY_AVAILABLE');
        expect(r.body.actions.canRetryPublication).toBe(true);
      });
      await post(ctx.http, id, 'retry-publication', uP2).expect(201).expect((r) => expect(r.body.status).toBe('PUBLISHED'));
      const done = await persisted(id);
      expect(providerCalls).toHaveLength(2);
      expect(done.version.providerMessageId).toBe(`smtp-eh-${S}-2`);
      expect(actions(done, SENT)).toHaveLength(1);
      expect(actions(done, PUBLISHED)).toHaveLength(1);
    }, (n) => (n === 1 ? { success: false, errorCode: 'SMTP_550', provider: 'smtp', deliveryOutcome: 'REJECTED' } : OK(n)));
  });
});
