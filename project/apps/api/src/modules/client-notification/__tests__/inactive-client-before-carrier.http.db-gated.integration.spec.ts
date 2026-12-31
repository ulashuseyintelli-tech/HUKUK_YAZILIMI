jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('pdf-poppler is stubbed in tests'); } }));

import { CanActivate, ExecutionContext, INestApplication, Logger, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { PrismaService } from '../../../prisma/prisma.service';
import { AddressTaskService } from '../../address-task/address-task.service';
import { AuditService } from '../../audit/audit.service';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { CaseDebtorLifecycleGuardService } from '../../case-debtor-lifecycle-guard/case-debtor-lifecycle-guard.service';
import { TenantNotifier } from '../../escalation/tenant-notifier.service';
import { GreetingController } from '../../greeting/greeting.controller';
import { GreetingService } from '../../greeting/greeting.service';
import { MessageTemplateService } from '../../message-template/message-template.service';
import { startScriptedSmtpServer, type ScriptedSmtpServer } from '../../notification/__tests__/scripted-smtp-server.fixture';
import { OfficeApprovalService } from '../../office-approval/office-approval.service';
import { ClientNotificationAuthorityAdapter } from '../client-notification-authority.adapter';
import { ClientNotificationHistoryAccessService } from '../client-notification-history-access.service';
import { ClientNotificationController } from '../client-notification.controller';
import { ClientNotificationService } from '../client-notification.service';
import { CLIENT_INACTIVE, CLIENT_INACTIVE_REASON, PRE_SEND_CHECK_INCOMPLETE_MESSAGE, PRE_SEND_CHECK_INCOMPLETE_REASON } from '../inactive-client';
import { NotificationDispatchController } from '../notification-dispatch.controller';
import { NotificationDispatcherService } from '../notification-dispatcher.service';
import { grantClientFinance } from '../../../../test/finance-access';

/**
 * Owner kararı 3 (24.12.2026) + F09 K20 — etkinlik denetiminden SONRA, büronun SMTP / SMS ayarı okunurken pasifleşen müvekkil:
 * ileti taşıyıcıya verilmez, kayıt `client-inactive` nedeniyle FAILED olur ("belirsiz" / PENDING ya da SENT kalmaz).
 *
 * Gerçek HTTP denetleyicileri ve servisleri + atılabilir PostgreSQL. E-posta yalnız 127.0.0.1'deki sahte SMTP sunucusuna gider;
 * SMS sağlayıcısının ağ çağrısı (`fetch`) taklittir. Bütün veriler sentetiktir.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('INACTIVE_CLIENT_BEFORE_CARRIER_TEST_DATABASE_REQUIRED');
const dbDescribe = url ? describe : describe.skip;

dbDescribe('Pasif müvekkil — taşıyıcıdan hemen önceki son denetim (HTTP + PostgreSQL + yerel sahte SMTP)', () => {
  jest.setTimeout(90_000);
  const suffix = randomUUID().slice(0, 8);
  let db: PrismaClient;
  let app: INestApplication;
  let smtp: ScriptedSmtpServer;
  let fetchSpy: jest.SpyInstance;
  let transport: ClientNotificationService;
  let addressTasks: AddressTaskService;
  let staff: TenantNotifier;
  let tenantId: string;
  let actorId: string;
  let lawyerId: string;
  let caseId: string;
  let clientId: string;
  let clientEmail: string;
  let connectionsBefore = 0;
  /** Büronun gönderim ayarı okunurken bir kez çalışır: sendEmail / sendSms'in ilk etkinlik denetiminden sonra, taşıyıcıdan önce. */
  let whileReadingSettings: null | (() => Promise<unknown>) = null;

  const settingsRead = async () => { const work = whileReadingSettings; whileReadingSettings = null; await work?.(); };
  const setActive = (isActive: boolean) => db.client.update({ where: { id: clientId }, data: { isActive } });
  const deactivateMidSend = () => { whileReadingSettings = () => setActive(false); };
  const post = (path: string, body: object) => request(app.getHttpServer()).post(path).set('x-test-user-id', actorId).send(body);
  const outbound = () => ({ smtp: smtp.connections() - connectionsBefore, sms: fetchSpy.mock.calls.length });
  const NOTHING_LEFT = { smtp: 0, sms: 0 };
  const rows = () => db.clientNotification.findMany({
    where: { tenantId, clientId }, orderBy: { createdAt: 'asc' }, select: { channel: true, status: true, errorMessage: true, sentAt: true },
  });
  const refused = (channel: 'EMAIL' | 'SMS') => ({ channel, status: 'FAILED', errorMessage: CLIENT_INACTIVE_REASON, sentAt: null });
  const delivered = (channel: 'EMAIL' | 'SMS') => ({ channel, status: 'SENT', errorMessage: null, sentAt: expect.any(Date) });

  beforeAll(async () => {
    for (const level of ['warn', 'error', 'log'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    smtp = await startScriptedSmtpServer();
    fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async () => new Response('00 123456789'));

    tenantId = (await db.tenant.create({ data: { name: `r05-k3-${suffix}`, slug: `r05-k3-${suffix}` } })).id;
    actorId = (await db.user.create({ data: { tenantId, email: `yonetici-${suffix}@test.invalid`, name: 'Sentetik', surname: 'Yonetici', role: 'ADMIN' } })).id;
    lawyerId = (await db.lawyer.create({ data: { tenantId, userId: actorId, name: 'Sentetik', surname: 'Yonetici', tckn: '10000000146', lawyerRank: 'PARTNER' } })).id;
    await db.messageTemplate.create({ data: { tenantId, code: 'K3_GENEL', name: 'Genel', category: 'CLIENT_INFO', subject: 'Konu', body: 'Metin' } });

    const prisma = db as unknown as PrismaService;
    const audit = new AuditService(prisma);
    const approval = new OfficeApprovalService(prisma, audit);
    const office = {
      getFullSmtpSettings: async () => { await settingsRead(); return { smtpHost: '127.0.0.1', smtpPort: smtp.port, smtpUser: 'buro@test.invalid', smtpPass: 'sentetik', smtpSecure: false }; },
      getFullSmsSettings: async () => { await settingsRead(); return { smsProvider: 'NETGSM', smsApiKey: 'sentetik', smsApiSecret: 'sentetik', smsSender: 'BURO' }; },
    };
    transport = new ClientNotificationService(prisma, office as never);
    staff = new TenantNotifier(office as never);
    addressTasks = new AddressTaskService(prisma, transport, new CaseDebtorLifecycleGuardService(prisma));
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
        { provide: ClientNotificationService, useValue: transport },
        { provide: NotificationDispatcherService, useValue: new NotificationDispatcherService(prisma, transport, new MessageTemplateService(prisma)) },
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
    const key = randomUUID().slice(0, 8);
    clientEmail = `muvekkil-${key}@test.invalid`;
    clientId = (await db.client.create({ data: { tenantId, type: 'COMPANY', displayName: 'Sentetik Müvekkil', email: clientEmail, phone: '05550000001' } })).id;
    caseId = (await db.case.create({ data: { tenantId, fileNumber: `R05-K3-${key}`, type: 'GENERAL_EXECUTION', clientId } })).id;
    await db.caseClient.create({ data: { caseId, clientId } });
    await db.caseLawyer.create({ data: { caseId, lawyerId } });
    // Soru 17-B: şablonla gönderimde kişi, müvekkilin mali izniyle davranır; ölçülen ret pasiflikten gelir.
    await grantClientFinance(db, tenantId, actorId, clientId);
    whileReadingSettings = null;
    smtp.accepted.length = 0;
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

  const manual = () => ({ clientId, type: 'GENEL_BILGILENDIRME', body: 'Metin' });
  const byEmail = () => post('/client-notifications/send-email', { ...manual(), subject: 'Konu' });
  const greet = (channel: 'EMAIL' | 'SMS' | 'BOTH') => post('/greetings/send', { clientId, type: 'BIRTHDAY', channel });
  const bySms = () => post('/client-notifications/send-sms', manual());
  const resend = (force: boolean) => post('/client-notifications/resend', { clientId, templateCode: 'K3_GENEL', type: 'CLIENT_INFO', refType: 'Client', refId: clientId, force });
  // S34 (A): ödeme bildirimi avukat onayı bekler, kuyruktan gitmez; kuyruğun kendisi mali olmayan türle ölçülür.
  const queue = () => db.clientNotification.create({ data: {
    tenantId, clientId, caseId, channel: 'EMAIL', type: 'CLIENT_INFO', subject: 'Kuyrukta', body: 'Kuyrukta', status: 'QUEUED', sentById: actorId,
    dedupeKey: `K3_GENEL:Client:${clientId}:kuyruk`, metadata: { intent: 'EMAIL_TEMPLATE', templateCode: 'K3_GENEL', tokens: {} },
  } });
  const drain = () => post('/client-notifications/process-queued', {});

  describe('ayar okunurken pasifleşme: ileti çıkmaz, kayıt nedeniyle kapanır', () => {
    it.each([['e-posta', 'EMAIL', byEmail], ['SMS', 'SMS', bySms]] as const)('elle %s: neden yazan ret', async (_name, channel, send) => {
      deactivateMidSend();

      const response = await send();

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ code: 'CLIENT_INACTIVE', message: CLIENT_INACTIVE.message });
      expect(outbound()).toEqual(NOTHING_LEFT);
      expect(await rows()).toEqual([refused(channel)]);
    });

    it.each(['EMAIL', 'SMS'] as const)('gerçek test gönderimi (%s)', async (channel) => {
      deactivateMidSend();

      expect((await post('/client-notifications/test-send', { clientId, channel, confirm: true })).body)
        .toMatchObject({ success: false, data: { status: 'FAILED', errorMessage: CLIENT_INACTIVE.message } });
      expect(outbound()).toEqual(NOTHING_LEFT);
      expect(await rows()).toEqual([refused(channel)]);
    });

    it('kuyruktaki bildirim: gitmez ve kuyruk onu yeniden denemez', async () => {
      await queue();
      deactivateMidSend();

      expect((await drain()).body).toMatchObject({ processed: 1, sent: 0, failed: 1 });
      expect(await rows()).toEqual([refused('EMAIL')]);
      await setActive(true);
      expect((await drain()).body).toMatchObject({ processed: 0 });
      expect(outbound()).toEqual(NOTHING_LEFT);
    });

    it('şablonla gönderim ve yeniden gönderim: ikisi de durur; etkinleşince aynı satırla bir kez gider', async () => {
      for (const force of [false, true]) {
        await setActive(true);
        deactivateMidSend();
        expect((await resend(force)).body).toMatchObject({ status: 'failed', error: CLIENT_INACTIVE.message });
        expect(await rows()).toEqual([refused('EMAIL')]);
      }
      expect(outbound()).toEqual(NOTHING_LEFT);

      await setActive(true);
      expect((await resend(true)).body).toMatchObject({ status: 'sent' });
      expect((await resend(true)).body).toMatchObject({ status: 'skipped' });
      expect(await rows()).toEqual([delivered('EMAIL')]);
      expect(smtp.accepted.map(message => message.to)).toEqual([[clientEmail]]);
    });

    it('tebrik: e-posta ve SMS durur; kanal sonucu "doğrulanamadı" değil, nedenli FAILED döner', async () => {
      deactivateMidSend();

      expect((await post('/greetings/send', { clientId, type: 'BIRTHDAY', channel: 'BOTH' })).body).toEqual(
        ['EMAIL', 'SMS'].map(channel => expect.objectContaining({ channel, sent: false, success: false, status: 'FAILED', error: CLIENT_INACTIVE.message })));
      expect(outbound()).toEqual(NOTHING_LEFT);
      expect(await rows()).toEqual([refused('EMAIL'), refused('SMS')]);
    });

    it('tebrik, yalnız SMS ayarı okunurken pasifleşme: kanal satırı PENDING kalmaz', async () => {
      deactivateMidSend();

      expect((await post('/greetings/send', { clientId, type: 'BIRTHDAY', channel: 'SMS' })).body).toEqual([expect.objectContaining({ status: 'FAILED' })]);
      expect(outbound()).toEqual(NOTHING_LEFT);
      expect(await rows()).toEqual([refused('SMS')]);
    });

    it('tebrik: aynı gün etkinleşince aynı satırlarla gerçekten bir kez gider; sonraki istek yeniden göndermez', async () => {
      deactivateMidSend();
      await greet('EMAIL');
      await setActive(true);
      deactivateMidSend();
      await greet('SMS');
      expect(await rows()).toEqual([refused('EMAIL'), refused('SMS')]);
      expect((await greet('BOTH')).status).toBe(400);
      expect(outbound()).toEqual(NOTHING_LEFT);

      await setActive(true);
      expect((await greet('BOTH')).body).toEqual([expect.objectContaining({ status: 'SENT' }), expect.objectContaining({ status: 'SENT' })]);
      expect((await greet('BOTH')).body).toEqual([expect.objectContaining({ alreadySent: true }), expect.objectContaining({ alreadySent: true })]);
      expect(await rows()).toEqual([delivered('EMAIL'), delivered('SMS')]);
      expect(outbound()).toEqual({ smtp: 1, sms: 1 });
    });

    it('toplu e-posta: pasifleşen alıcı sayılarak reddedilir', async () => {
      deactivateMidSend();

      expect((await post('/client-notifications/bulk-email', { recipients: [clientId], subject: 'Konu', message: 'Metin', type: 'clients' })).body)
        .toMatchObject({ details: { sent: 0, failed: 1, rejectedInactive: 1 } });
      expect(outbound()).toEqual(NOTHING_LEFT);
    });
  });

  describe('adres görevi e-postaları', () => {
    const seedDebtor = async () => {
      const debtor = await db.debtor.create({ data: { tenantId, type: 'INDIVIDUAL', name: 'Sentetik Borçlu' } as never });
      await db.caseDebtor.create({ data: { caseId, debtorId: debtor.id } as never });
      return debtor.id;
    };
    const auditActions = async () => (await db.addressAuditLog.findMany({ where: { tenantId, caseId }, select: { action: true } })).map(row => row.action);

    it('dosya adres talebi: ileti çıkmaz, "gönderildi" izi yazılmaz; görev yine açılır', async () => {
      await seedDebtor();
      deactivateMidSend();

      expect(await addressTasks.triggerAddressWorkflowForCase(tenantId, caseId)).toMatchObject({ tasksCreated: 1, notificationSent: false });
      expect(outbound()).toEqual(NOTHING_LEFT);
      expect(await rows()).toEqual([refused('EMAIL')]);
      expect(await auditActions()).toContain('CLIENT_NOTIFICATION_FAILED');
      expect(await auditActions()).not.toContain('CLIENT_NOTIFICATION_SENT');
    });

    it('adres talebi ve hatırlatması: nedenle başarısız döner; görev "yanıt bekleniyor" olmaz', async () => {
      const task = await db.addressTask.create({ data: { tenantId, caseId, debtorId: await seedDebtor(), taskType: 'CLIENT_REQUEST_DEBTOR_ADDRESSES', title: 'Adres iste' } as never });
      for (const send of [
        () => addressTasks.sendAddressRequest(tenantId, task.id, clientId, ['Sentetik Borçlu'], 'R05'),
        () => addressTasks.sendReminder(tenantId, task.id, clientId, ['Sentetik Borçlu'], 'R05', 1),
      ]) {
        await setActive(true);
        deactivateMidSend();
        expect(await send()).toMatchObject({ success: false, error: CLIENT_INACTIVE.message });
      }
      expect(outbound()).toEqual(NOTHING_LEFT);
      expect(await rows()).toEqual([refused('EMAIL'), refused('EMAIL')]);
      expect((await db.addressTask.findUniqueOrThrow({ where: { id: task.id } })).status).toBe(task.status);
    });
  });

  describe('karşı örnekler', () => {
    it('etkin müvekkilde e-posta, SMS, kuyruk, tebrik ve adres talebi bugünkü gibi gider', async () => {
      await queue();
      expect((await byEmail()).body).toMatchObject({ success: true });
      expect((await bySms()).body).toMatchObject({ success: true });
      expect((await drain()).body).toMatchObject({ processed: 1, sent: 1 });
      expect((await post('/greetings/send', { clientId, type: 'BIRTHDAY', channel: 'BOTH' })).body).toEqual([expect.objectContaining({ status: 'SENT' }), expect.objectContaining({ status: 'SENT' })]);
      const debtor = await db.debtor.create({ data: { tenantId, type: 'INDIVIDUAL', name: 'Sentetik Borçlu' } as never });
      await db.caseDebtor.create({ data: { caseId, debtorId: debtor.id } as never });
      expect(await addressTasks.triggerAddressWorkflowForCase(tenantId, caseId)).toMatchObject({ notificationSent: true });

      expect(outbound()).toEqual({ smtp: 4, sms: 2 });
      expect((await rows()).map(row => row.status)).toEqual(Array(6).fill('SENT'));
    });

    it('personele ve borçluya giden iletiler müvekkilin pasifliğinden etkilenmez', async () => {
      const debtor = await db.debtor.create({ data: { tenantId, type: 'COMPANY', name: 'Sentetik Borçlu', email: `borclu-${suffix}@test.invalid` } as never });
      deactivateMidSend();
      expect(await staff.sendEmail(tenantId, `personel-${suffix}@test.invalid`, 'Konu', 'Metin')).toBe('SENT');
      expect((await db.client.findUniqueOrThrow({ where: { id: clientId } })).isActive).toBe(false);
      expect(await staff.sendSms(tenantId, '05550000002', 'Metin')).toBe('SENT');
      expect((await post('/client-notifications/bulk-email', { recipients: [debtor.id], subject: 'Konu', message: 'Metin', type: 'debtors' })).body)
        .toMatchObject({ details: { sent: 1, failed: 0 } });

      expect(smtp.accepted.map(message => message.to)).toEqual([[`personel-${suffix}@test.invalid`], [`borclu-${suffix}@test.invalid`]]);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('son denetim okunamazsa da ileti çıkmaz; kayıt PENDING kalmaz ve müvekkile "pasif" denmez', async () => {
      let read: jest.SpyInstance | undefined;
      whileReadingSettings = async () => { read = jest.spyOn(db.client, 'findFirst').mockRejectedValueOnce(new Error('sentetik okuma hatası')); };

      const response = await byEmail();
      read?.mockRestore();
      expect(response.status).toBe(500);
      expect(outbound()).toEqual(NOTHING_LEFT);
      expect(await rows()).toEqual([{ channel: 'EMAIL', status: 'FAILED', errorMessage: PRE_SEND_CHECK_INCOMPLETE_REASON, sentAt: null }]);
    });

    it.each(['EMAIL', 'SMS'] as const)('tebrik (%s), son denetim okunamazsa: sonuç "gönderilmedi"dir; eşzamanlı yeniden denemeler tek ileti çıkarır', async (channel) => {
      let read: jest.SpyInstance | undefined;
      whileReadingSettings = async () => { read = jest.spyOn(db.client, 'findFirst').mockRejectedValueOnce(new Error('sentetik okuma hatası')); };

      const first = await greet(channel);
      read?.mockRestore();
      expect(first.body).toEqual([expect.objectContaining({ channel, sent: false, success: false, status: 'FAILED', error: PRE_SEND_CHECK_INCOMPLETE_MESSAGE })]);
      expect(outbound()).toEqual(NOTHING_LEFT);
      expect(await rows()).toEqual([{ channel, status: 'FAILED', errorMessage: PRE_SEND_CHECK_INCOMPLETE_REASON, sentAt: null }]);

      await Promise.all([1, 2, 3].map(() => greet(channel)));
      expect(await rows()).toEqual([delivered(channel)]);
      expect(outbound()).toEqual(channel === 'EMAIL' ? { smtp: 1, sms: 0 } : { smtp: 0, sms: 1 });
    });

    it('tebrik: ret kaydı yazılamadıysa sonuç "gönderilmedi" denmez ve satır yeniden denenmez', async () => {
      const spies: jest.SpyInstance[] = [];
      whileReadingSettings = async () => {
        spies.push(jest.spyOn(db.client, 'findFirst').mockRejectedValueOnce(new Error('sentetik okuma hatası')),
          jest.spyOn(db.clientNotification, 'updateMany').mockRejectedValueOnce(new Error('sentetik yazma hatası')));
      };

      const first = await greet('EMAIL');
      spies.forEach(spy => spy.mockRestore());
      expect(first.body).toEqual([expect.objectContaining({ status: 'UNCONFIRMED' })]);
      expect((await greet('EMAIL')).body).toEqual([expect.objectContaining({ status: 'PENDING' })]);
      expect(outbound()).toEqual(NOTHING_LEFT);
    });

    it('taşıyıcı iletiyi aldıktan sonraki pasifleşme kaydı değiştirmez: SENT kalır', async () => {
      expect((await byEmail()).body).toMatchObject({ success: true });
      await setActive(false);
      expect(await rows()).toEqual([delivered('EMAIL')]);
      expect(smtp.accepted).toHaveLength(1);
    });
  });
});
