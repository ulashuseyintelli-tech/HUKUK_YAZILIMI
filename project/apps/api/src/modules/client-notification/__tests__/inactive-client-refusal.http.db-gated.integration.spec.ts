jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('pdf-poppler is stubbed in tests'); } }));

import { CanActivate, ExecutionContext, INestApplication, Logger, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { GreetingController } from '../../greeting/greeting.controller';
import { GreetingService } from '../../greeting/greeting.service';
import { MessageTemplateService } from '../../message-template/message-template.service';
import { startScriptedSmtpServer, type ScriptedSmtpServer } from '../../notification/__tests__/scripted-smtp-server.fixture';
import { OfficeApprovalService } from '../../office-approval/office-approval.service';
import { ClientNotificationAuthorityAdapter } from '../client-notification-authority.adapter';
import { ClientNotificationHistoryAccessService } from '../client-notification-history-access.service';
import { ClientNotificationController } from '../client-notification.controller';
import { ClientNotificationService } from '../client-notification.service';
import { NotificationDispatchController } from '../notification-dispatch.controller';
import { NotificationDispatcherService } from '../notification-dispatcher.service';
import { grantClientFinance } from '../../../../test/finance-access';

/**
 * F09 K20 — pasif müvekkile elle ve toplu gönderim yapılmaz: ret nedeniyle görünür ve sayılır, aktif alıcı etkilenmez.
 *
 * Gerçek HTTP denetleyicileri ve servisleri + atılabilir PostgreSQL. E-posta yalnız 127.0.0.1'deki sahte SMTP sunucusuna
 * gider; SMS sağlayıcısının ağ çağrısı (`fetch`) taklittir. Dış sağlayıcıya çıkış yoktur; bütün veriler sentetiktir.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('INACTIVE_CLIENT_REFUSAL_TEST_DATABASE_REQUIRED');
const dbDescribe = url ? describe : describe.skip;

const INACTIVE_TEXT = /^Müvekkil pasif.*gönderilmedi.*etkinleştirin\. Etkinleştirme şu anda uygulama ekranlarından yapılamıyor\.$/;

dbDescribe('F09 K20 — pasif müvekkile gönderim reddi (HTTP + PostgreSQL + yerel sahte SMTP)', () => {
  jest.setTimeout(90_000);
  const suffix = randomUUID().slice(0, 8);
  const ACTIVE_EMAIL = `aktif-${suffix}@test.invalid`;
  const PASSIVE_EMAIL = `pasif-${suffix}@test.invalid`;
  let db: PrismaClient;
  let app: INestApplication;
  let smtp: ScriptedSmtpServer;
  let fetchSpy: jest.SpyInstance;
  let tenantId: string;
  let actorId: string;
  let caseId: string;
  let activeId: string;
  let passiveId: string;
  let passiveWithoutEmailId: string;
  let outsidePassiveId: string;
  let connectionsBefore = 0;

  const post = (path: string, body: object) => request(app.getHttpServer()).post(path).set('x-test-user-id', actorId).send(body);
  const outboundCalls = () => ({ smtp: smtp.connections() - connectionsBefore, sms: fetchSpy.mock.calls.length });
  const NO_CALLS = { smtp: 0, sms: 0 };
  const rows = (clientId: string) => db.clientNotification.findMany({
    where: { tenantId, clientId }, orderBy: { createdAt: 'asc' }, select: { channel: true, status: true, errorMessage: true },
  });
  const makeClient = async (over: Record<string, unknown>, onCase = true) => {
    const id = (await db.client.create({ data: { tenantId, type: 'COMPANY', phone: '05550000001', ...over } as never })).id;
    if (onCase) await db.caseClient.create({ data: { caseId, clientId: id } });
    return id;
  };

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    smtp = await startScriptedSmtpServer();
    fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async () => new Response('00 123456789'));

    tenantId = (await db.tenant.create({ data: { name: `r03c-k20-${suffix}`, slug: `r03c-k20-${suffix}` } })).id;
    actorId = (await db.user.create({ data: { tenantId, email: `yonetici-${suffix}@test.invalid`, name: 'Sentetik', surname: 'Yonetici', role: 'ADMIN' } })).id;
    const lawyer = await db.lawyer.create({ data: { tenantId, userId: actorId, name: 'Sentetik', surname: 'Yonetici', tckn: '10000000146', lawyerRank: 'PARTNER' } });
    const primaryId = (await db.client.create({ data: { tenantId, type: 'COMPANY', displayName: 'Dosya Müvekkili' } })).id;
    caseId = (await db.case.create({ data: { tenantId, fileNumber: `R03C-K20-${suffix}`, type: 'GENERAL_EXECUTION', clientId: primaryId } })).id;
    await db.caseLawyer.create({ data: { caseId, lawyerId: lawyer.id } });
    activeId = await makeClient({ displayName: 'Aktif Müvekkil', email: ACTIVE_EMAIL });
    passiveId = await makeClient({ displayName: 'Pasif Müvekkil', email: PASSIVE_EMAIL, isActive: false });
    passiveWithoutEmailId = await makeClient({ displayName: 'E-postasız Pasif', isActive: false });
    outsidePassiveId = await makeClient({ displayName: 'Kapsam Dışı Pasif', email: `disi-${suffix}@test.invalid`, isActive: false }, false);
    // Soru 17-B: şablonla gönderimde kişi, müvekkilin mali izniyle davranır; ölçülen ret pasiflikten gelir.
    await grantClientFinance(db, tenantId, actorId, activeId, passiveId);
    await db.messageTemplate.create({ data: { tenantId, code: 'K20_GENEL', name: 'Genel', category: 'CLIENT_INFO', subject: 'Konu', body: 'Metin' } });

    const prisma = db as unknown as PrismaService;
    const audit = new AuditService(prisma);
    const approval = new OfficeApprovalService(prisma, audit);
    const office = {
      getFullSmtpSettings: async () => ({ smtpHost: '127.0.0.1', smtpPort: smtp.port, smtpUser: 'buro@test.invalid', smtpPass: 'sentetik', smtpSecure: false }),
      getFullSmsSettings: async () => ({ smsProvider: 'NETGSM', smsApiKey: 'sentetik', smsApiSecret: 'sentetik', smsSender: 'BURO' }),
    };
    const transport = new ClientNotificationService(prisma, office as never);
    const dispatcher = new NotificationDispatcherService(prisma, transport, new MessageTemplateService(prisma));
    const identity: CanActivate = { canActivate: async (context: ExecutionContext) => {
      const req = context.switchToHttp().getRequest();
      const user = await db.user.findUnique({ where: { id: String(req.headers['x-test-user-id']) } });
      if (!user?.isActive) throw new UnauthorizedException();
      req.user = user;
      return true;
    } };
    const moduleRef = await Test.createTestingModule({
      controllers: [ClientNotificationController, NotificationDispatchController, GreetingController],
      providers: [
        { provide: PrismaService, useValue: prisma }, { provide: AuditService, useValue: audit }, { provide: OfficeApprovalService, useValue: approval },
        { provide: ClientNotificationService, useValue: transport }, { provide: NotificationDispatcherService, useValue: dispatcher },
        { provide: GreetingService, useValue: new GreetingService(prisma, transport, { report: async () => undefined } as never) },
        { provide: ClientNotificationHistoryAccessService, useValue: {} },
        { provide: ClientNotificationAuthorityAdapter, useValue: new ClientNotificationAuthorityAdapter(approval, audit) },
      ],
    }).overrideGuard(JwtAuthGuard).useValue(identity).overrideGuard(AuthGuard('jwt')).useValue(identity).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.listen(0, '127.0.0.1');
  });

  beforeEach(async () => {
    await db.clientNotification.deleteMany({ where: { tenantId } });
    await db.auditLog.deleteMany({ where: { tenantId } });
    smtp.accepted.length = 0;
    smtp.received.length = 0;
    fetchSpy.mockClear();
    connectionsBefore = smtp.connections();
  });

  afterAll(async () => {
    await app?.close();
    await smtp?.close();
    if (tenantId) {
      await db.auditLog.deleteMany({ where: { tenantId } });
      await db.tenant.deleteMany({ where: { id: tenantId } });
    }
    await db?.$disconnect();
    jest.restoreAllMocks();
  });

  describe('elle gönderim', () => {
    const email = (clientId: string) => post('/client-notifications/send-email', { clientId, type: 'GENEL_BILGILENDIRME', subject: 'Konu', body: 'Metin' });
    const sms = (clientId: string) => post('/client-notifications/send-sms', { clientId, type: 'GENEL_BILGILENDIRME', body: 'Metin' });

    it.each([['e-posta', email], ['SMS', sms]])('%s: pasif müvekkilde neden yazan ret; sağlayıcı çağrılmaz, kayıt açılmaz', async (_channel, send) => {
      const response = await send(passiveId);

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ code: 'CLIENT_INACTIVE', message: expect.stringMatching(INACTIVE_TEXT) });
      expect(outboundCalls()).toEqual(NO_CALLS);
      expect(await rows(passiveId)).toEqual([]);
    });

    it('aktif müvekkilde e-posta ve SMS bugünkü gibi gider', async () => {
      expect((await email(activeId)).body).toMatchObject({ success: true });
      expect((await sms(activeId)).body).toMatchObject({ success: true });

      expect(outboundCalls()).toEqual({ smtp: 1, sms: 1 });
      expect(smtp.accepted.map((message) => message.to)).toEqual([[ACTIVE_EMAIL]]);
      expect(await rows(activeId)).toEqual([
        { channel: 'EMAIL', status: 'SENT', errorMessage: null }, { channel: 'SMS', status: 'SENT', errorMessage: null },
      ]);
    });

    it.each(['EMAIL', 'SMS'])('gerçek test gönderimi (%s): pasif müvekkilde başarısız ve nedenli, aktifte başarılı', async (channel) => {
      const test = (clientId: string) => post('/client-notifications/test-send', { clientId, channel, confirm: true });

      expect((await test(passiveId)).body).toMatchObject({ success: false, data: { status: 'FAILED', errorMessage: expect.stringMatching(INACTIVE_TEXT) } });
      expect(outboundCalls()).toEqual(NO_CALLS);
      expect((await test(activeId)).body).toMatchObject({ success: true, data: { status: 'SENT' } });
    });

    it('yeniden gönderim: pasif müvekkilin başarısız kaydı yeniden denenince de çıkmaz; kayıt nedeni taşır', async () => {
      const resend = (clientId: string, force: boolean) => post('/client-notifications/resend', {
        clientId, templateCode: 'K20_GENEL', type: 'CLIENT_INFO', refType: 'Client', refId: clientId, force,
      });

      for (const force of [false, true]) {
        expect((await resend(passiveId, force)).body).toMatchObject({ status: 'failed', error: expect.stringMatching(INACTIVE_TEXT) });
        expect(await rows(passiveId)).toEqual([{ channel: 'EMAIL', status: 'FAILED', errorMessage: 'client-inactive' }]);
      }
      expect(outboundCalls()).toEqual(NO_CALLS);
      expect((await resend(activeId, false)).body).toMatchObject({ status: 'sent' });
    });

    it('tebrik: pasif müvekkile hiçbir kanaldan gitmez ve günün hakkı tüketilmez; etkinleşince iki kanal da gider', async () => {
      const greet = (clientId: string) => post('/greetings/send', { clientId, type: 'BIRTHDAY', channel: 'BOTH' });

      const refused = await greet(passiveId);
      expect(refused.status).toBe(400);
      expect(refused.body).toMatchObject({ code: 'CLIENT_INACTIVE', message: expect.stringMatching(INACTIVE_TEXT) });
      expect(outboundCalls()).toEqual(NO_CALLS);
      expect(await rows(passiveId)).toEqual([]);

      const sent = await greet(activeId);
      expect(sent.body).toEqual([expect.objectContaining({ channel: 'EMAIL', sent: true }), expect.objectContaining({ channel: 'SMS', sent: true })]);
      expect(outboundCalls()).toEqual({ smtp: 1, sms: 1 });
    });

    it('kapsam dışındaki pasif müvekkil, var olmayanla aynı yanıtı alır; pasif olduğu söylenmez', async () => {
      for (const send of [email, sms]) {
        const [outside, missing] = [await send(outsidePassiveId), await send(`yok-${suffix}`)];
        expect([outside.status, missing.status]).toEqual([404, 404]);
        expect(outside.body).toEqual(missing.body);
        expect(JSON.stringify(outside.body)).not.toMatch(/pasif|INACTIVE/i);
      }
      expect(outboundCalls()).toEqual(NO_CALLS);
    });
  });

  describe('toplu e-posta', () => {
    const bulk = (recipients: string[], type = 'clients') => post('/client-notifications/bulk-email', { recipients, subject: 'Konu', message: 'Metin', type });

    it('karışık liste: pasif alıcı reddedilir ve nedeniyle sayılır, aktif alıcı e-postasını alır; denetim kaydı sayıyı taşır', async () => {
      const response = await bulk([passiveId, activeId]);

      expect(response.status).toBe(201);
      expect(response.body).toMatchObject({
        success: true,
        message: '1 e-posta gönderildi, 1 başarısız (1 pasif müvekkile gönderilmedi)',
        details: { sent: 1, failed: 1, rejectedInactive: 1 },
      });
      expect(response.body.details.errors).toHaveLength(1);
      expect(response.body.details.errors[0].startsWith(`${PASSIVE_EMAIL}: Müvekkil pasif`)).toBe(true);
      expect(smtp.accepted.map((message) => message.to)).toEqual([[ACTIVE_EMAIL]]);
      expect(outboundCalls().smtp).toBe(1);
      expect(await rows(activeId)).toEqual([{ channel: 'EMAIL', status: 'SENT', errorMessage: null }]);
      expect(await rows(passiveId)).toEqual([]);
      const audit = await db.auditLog.findFirstOrThrow({ where: { tenantId, action: 'CLIENT_WORKSPACE_COMMAND' } });
      expect(audit.metadata).toMatchObject({ status: 'failed', recipientCount: 2, sentCount: 1, failedCount: 1, inactiveCount: 1 });
    });

    it('listenin tamamı pasif: tek e-posta çıkmaz, sonuç sayılıdır (e-posta adresi olmayan pasif müvekkil dahil)', async () => {
      const response = await bulk([passiveId, passiveWithoutEmailId]);

      expect(response.status).toBe(201);
      expect(response.body.details).toMatchObject({ sent: 0, failed: 2, rejectedInactive: 2 });
      expect(response.body.details.errors).toHaveLength(2);
      expect(outboundCalls()).toEqual(NO_CALLS);
    });

    it('yalnız aktif alıcılarda sonuç bugünkü gibidir; borçlu alıcıları bu kuraldan etkilenmez', async () => {
      const onlyActive = await bulk([activeId]);
      expect(onlyActive.body).toMatchObject({ message: '1 e-posta gönderildi, 0 başarısız', details: { sent: 1, failed: 0, errors: [] } });

      const debtorEmail = `borclu-${suffix}@test.invalid`;
      const debtor = await db.debtor.create({ data: { tenantId, type: 'COMPANY', name: 'Sentetik Borçlu', email: debtorEmail } as never });
      const toDebtor = await bulk([debtor.id], 'debtors');
      expect(toDebtor.body).toMatchObject({ message: '1 e-posta gönderildi, 0 başarısız', details: { sent: 1, failed: 0 } });
      expect(smtp.accepted.map((message) => message.to)).toEqual([[ACTIVE_EMAIL], [debtorEmail]]);
    });
  });

  it('kuyrukta bekleyen otomatik bildirim pasif müvekkile gitmez; kayıt nedenle başarısız olur ve yeniden denenmez', async () => {
    // S34 (A): ödeme bildirimi avukat onayı bekler, kuyruktan gitmez; kuyruğun kendisi mali olmayan türle ölçülür.
    const queue = (clientId: string) => db.clientNotification.create({ data: {
      tenantId, clientId, caseId, channel: 'EMAIL', type: 'CLIENT_INFO', subject: 'Kuyrukta', body: 'Kuyrukta', status: 'QUEUED', sentById: actorId,
      dedupeKey: `K20_GENEL:Client:${clientId}:kuyruk`, metadata: { intent: 'EMAIL_TEMPLATE', templateCode: 'K20_GENEL', tokens: {} },
    } });
    await queue(passiveId);
    await queue(activeId);

    expect((await post('/client-notifications/process-queued', {})).body).toMatchObject({ processed: 2, sent: 1, failed: 1 });
    expect(await rows(passiveId)).toEqual([{ channel: 'EMAIL', status: 'FAILED', errorMessage: 'client-inactive' }]);
    expect((await post('/client-notifications/process-queued', {})).body).toMatchObject({ processed: 0 });
    expect(smtp.accepted.map((message) => message.to)).toEqual([[ACTIVE_EMAIL]]);
  });
});
