import { CanActivate, ExecutionContext, INestApplication, Logger, UnauthorizedException } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { CLIENT_TEMPLATE_NOTIFICATION_CODES, ClientService } from '../../client/client.service';
import { MessageTemplateController } from '../../message-template/message-template.controller';
import { MessageTemplateService } from '../../message-template/message-template.service';
import { OfficeApprovalService } from '../../office-approval/office-approval.service';
import { ClientNotificationAuthorityAdapter } from '../client-notification-authority.adapter';
import { ClientNotificationHistoryAccessService } from '../client-notification-history-access.service';
import { ClientNotificationController } from '../client-notification.controller';
import { ClientNotificationService } from '../client-notification.service';
import { NotificationDispatcherService } from '../notification-dispatcher.service';

/**
 * Y-63 (owner kararı 15-A) — varsayılan şablonlar TEK listeden. `POST /client-notifications/templates/create-defaults` ile
 * `POST /message-templates/seed` aynı kümeyi yükler: boş büroda hata vermez, yinelemede ve eşzamanlı istekte çoğaltmaz,
 * büronun metnini ezmez, denetim kaydı bırakır; müvekkil şablon bildirimi yüklenen metinlerle gönderilebilir.
 *
 * Gerçek HTTP denetleyicileri, gerçek yazma kapısı ve atılabilir PostgreSQL. Dış gönderim yoktur (taşıyıcı yakalanır); veriler sentetiktir.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('DEFAULT_TEMPLATE_CATALOG_TEST_DATABASE_REQUIRED');
const dbDescribe = url ? describe : describe.skip;

dbDescribe('Y-63 — varsayılan bildirim şablonları tek listeden (HTTP + PostgreSQL)', () => {
  jest.setTimeout(60_000);
  const suffix = randomUUID().slice(0, 8);
  let db: PrismaClient;
  let app: INestApplication;
  let prisma: PrismaService;
  let audit: AuditService;
  const tenants: string[] = [];

  const post = (path: string, actorId: string) => request(app.getHttpServer()).post(path).set('x-test-user-id', actorId);
  const createDefaults = (actorId: string) => post('/client-notifications/templates/create-defaults', actorId);
  const templates = (tenantId: string) => db.messageTemplate.findMany({ where: { tenantId }, orderBy: { code: 'asc' } });
  const audits = (tenantId: string) => db.auditLog.findMany({
    where: { tenantId, entityType: 'MESSAGE_TEMPLATE' }, select: { action: true, userId: true, metadata: true },
  });

  const createOffice = async (key: string) => {
    const tenantId = (await db.tenant.create({ data: { name: `r04-y63-${key}-${suffix}`, slug: `r04-y63-${key}-${suffix}` } })).id;
    tenants.push(tenantId);
    const officeId = (await db.office.create({ data: { tenantId, name: `Sentetik Büro ${key}` } })).id;
    const user = await db.user.create({ data: { tenantId, email: `ortak-${key}-${suffix}@test.invalid`, name: 'Ortak', surname: 'Sentetik', role: 'ADMIN' } });
    const lawyer = await db.lawyer.create({ data: { tenantId, officeId, userId: user.id, name: 'Ortak', surname: 'Sentetik', lawyerRank: 'PARTNER' } });
    return { tenantId, actorId: user.id, lawyerId: lawyer.id };
  };

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    prisma = db as unknown as PrismaService;
    audit = new AuditService(prisma);
    const approval = new OfficeApprovalService(prisma, audit);
    const identity: CanActivate = {
      canActivate: async (context: ExecutionContext) => {
        const req = context.switchToHttp().getRequest();
        const user = await db.user.findUnique({ where: { id: String(req.headers['x-test-user-id']) } });
        if (!user?.isActive) throw new UnauthorizedException();
        req.user = user;
        return true;
      },
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [ClientNotificationController, MessageTemplateController],
      providers: [
        MessageTemplateService,
        { provide: PrismaService, useValue: prisma }, { provide: AuditService, useValue: audit },
        { provide: OfficeApprovalService, useValue: approval },
        { provide: ClientNotificationService, useValue: new ClientNotificationService(prisma, {} as never) },
        { provide: ClientNotificationAuthorityAdapter, useValue: {} }, { provide: ClientNotificationHistoryAccessService, useValue: {} },
      ],
    }).overrideGuard(JwtAuthGuard).useValue(identity).overrideGuard(AuthGuard('jwt')).useValue(identity).compile();
    app = moduleRef.createNestApplication();
    await app.listen(0, '127.0.0.1');
  });

  afterAll(async () => {
    await app?.close();
    await db?.auditLog.deleteMany({ where: { tenantId: { in: tenants } } });
    await db?.tenant.deleteMany({ where: { id: { in: tenants } } });
    await db?.$disconnect();
    jest.restoreAllMocks();
  });

  it('boş büroda iki uç aynı kümeyi yükler; müvekkil şablon bildiriminin iki şablonu kümededir', async () => {
    const viaNotifications = await createOffice('bildirim');
    const viaSettings = await createOffice('ayarlar');

    expect((await createDefaults(viaNotifications.actorId)).status).toBe(201);
    expect((await post('/message-templates/seed', viaSettings.actorId)).status).toBe(201);

    const content = async (tenantId: string) => (await templates(tenantId))
      .map(({ code, name, category, channel, subject, body, isActive, isSystem, availableTokens }) => ({ code, name, category, channel, subject, body, isActive, isSystem, availableTokens }));
    const loaded = await content(viaNotifications.tenantId);
    expect(loaded).toEqual(await content(viaSettings.tenantId));
    expect(loaded.map((row) => row.code)).toEqual(expect.arrayContaining([...CLIENT_TEMPLATE_NOTIFICATION_CODES]));
  });

  it('yinelenen ve eşzamanlı istekler çoğaltmaz; her yükleme denetim kaydı bırakır', async () => {
    const { tenantId, actorId } = await createOffice('yaris');

    const responses = await Promise.all([createDefaults(actorId), createDefaults(actorId)]);
    expect(responses.map((response) => response.status)).toEqual([201, 201]);
    const first = await templates(tenantId);
    expect(first.length).toBeGreaterThan(0);
    expect(new Set(first.map((row) => row.code)).size).toBe(first.length);

    expect((await createDefaults(actorId)).status).toBe(201);
    expect(await templates(tenantId)).toEqual(first);
    const log = await audits(tenantId);
    expect(log.map(({ action, userId }) => ({ action, userId }))).toEqual(Array(3).fill({ action: 'MESSAGE_TEMPLATE_DEFAULTS_LOADED', userId: actorId }));
    expect(log.flatMap((row) => (row.metadata as { addedCodes: string[] }).addedCodes).sort()).toEqual(first.map((row) => row.code).sort());
  });

  it('büronun değiştirdiği ve kapattığı şablon ezilmez', async () => {
    const { tenantId, actorId } = await createOffice('ozel');
    await db.messageTemplate.create({ data: {
      tenantId, code: 'GENEL_BILGILENDIRME', name: 'Büronun metni', category: 'OTHER', subject: 'Özel konu', body: 'Özel gövde', isActive: false,
    } });
    const before = await templates(tenantId);

    expect((await createDefaults(actorId)).status).toBe(201);

    const after = await templates(tenantId);
    expect(after.filter((row) => row.code === 'GENEL_BILGILENDIRME')).toEqual(before);
    expect(after.length).toBeGreaterThan(1);
  });

  /** Büro + yüklü şablonlar + bir müvekkil; dosyalar isteğe göre aktöre atanır (K16: atanan dosya görünür dosyadır). */
  const createSender = async (key: string, cases: Array<{ visible: boolean; execution?: boolean }>) => {
    const { tenantId, actorId, lawyerId } = await createOffice(key);
    expect((await createDefaults(actorId)).status).toBe(201);
    const clientId = (await db.client.create({ data: { tenantId, type: 'COMPANY', displayName: 'Sentetik Müvekkil', name: 'Sentetik Müvekkil', email: 'alici@test.invalid' } })).id;
    const caseIds: string[] = [];
    for (const [index, options] of cases.entries()) {
      const caseId = (await db.case.create({ data: {
        tenantId, fileNumber: `R04-Y63-${key}-${index}-${suffix}`, type: 'GENERAL_EXECUTION', clientId,
        ...(options.execution ? { executionFileNumber: `2026/${index + 1} Esas` } : {}),
      } })).id;
      await db.caseClient.create({ data: { caseId, clientId } });
      if (options.visible) await db.caseLawyer.create({ data: { caseId, lawyerId } });
      caseIds.push(caseId);
    }
    const sent: Array<{ subject: string; body: string }> = [];
    const transport = {
      claimNotificationSlot: async () => ({ kind: 'ACQUIRED', notificationId: 'sentetik' }),
      sendEmail: async (_tenant: string, _user: string, dto: { subject: string; body: string }) => { sent.push(dto); return { notificationId: 'sentetik' }; },
    };
    const dispatcher = new NotificationDispatcherService(prisma, transport as never, new MessageTemplateService(prisma, audit));
    const clients = new ClientService(prisma, audit, {} as never, undefined, dispatcher);
    // Ekranın gönderdiği hedef: işlem kataloğunun döndürdüğü `target` (test dosyayı elle vermez).
    const target = async () => (await clients.getActionCatalog(clientId, tenantId, 'ADMIN', actorId)).data
      .find((item) => item.key === 'notification.template.send')!;
    const send = (templateCode: (typeof CLIENT_TEMPLATE_NOTIFICATION_CODES)[number], caseId?: string) =>
      clients.sendTemplateNotification(clientId, tenantId, actorId, `y63-${key}-${suffix}`, { templateCode, ...(caseId ? { caseId } : {}) });
    return { tenantId, actorId, clientId, caseIds, sent, target, send, dispatcher };
  };
  /** Gövdede "Ad:" biçiminde değeri boş kalmış satır yok; konu dosya numarasıyla başlar. */
  const expectNoBlankField = (mail: { subject: string; body: string }) => {
    expect(mail.body).not.toMatch(/(No|Dairesi):[ \t]*$/m);
    expect(mail.subject).not.toMatch(/^\s*-/);
  };

  it.each([...CLIENT_TEMPLATE_NOTIFICATION_CODES])('yüklenen %s metni katalog hedefiyle, eksik alan kalmadan gönderilir', async (templateCode) => {
    const office = await createSender(`gonderim-${templateCode.toLowerCase()}`, [{ visible: true, execution: true }]);
    const action = await office.target();
    expect(action).toMatchObject({ enabled: true, target: { clientId: office.clientId, caseId: office.caseIds[0] } });

    const result = await office.send(templateCode, action.target?.caseId);

    expect(result.status).toBe('sent');
    expect(office.sent).toHaveLength(1);
    expect(office.sent[0].body).toContain('Sentetik Müvekkil');
    expect(`${office.sent[0].subject}${office.sent[0].body}`).not.toMatch(/{{|<p>/);
    expectNoBlankField(office.sent[0]);
    if (templateCode === 'DOSYA_DURUMU') {
      expect(office.sent[0].subject).toContain(`-0-${suffix}`);
      expect(office.sent[0].body).toContain('2026/1 Esas');
    }
  });

  it('dosyanın icra numarası ve dairesi kayıtlı değilse dosya durumu bildirimi boş satır taşımaz', async () => {
    const office = await createSender('icrasiz', [{ visible: true }]);

    expect((await office.send('DOSYA_DURUMU', office.caseIds[0])).status).toBe('sent');

    expectNoBlankField(office.sent[0]);
    expect(office.sent[0].body).toMatch(/İcra Dosya No: Henüz kayıtlı değil$/m);
    expect(office.sent[0].body).toMatch(/İcra Dairesi: Henüz kayıtlı değil$/m);
  });

  it('birden çok görünür dosyada katalog dosya seçmez; sunucu seçilmemiş dosya durumu bildirimini reddeder', async () => {
    const office = await createSender('cok-dosya', [{ visible: true, execution: true }, { visible: true, execution: true }]);
    expect((await office.target()).target).toEqual({ clientId: office.clientId });

    await expect(office.send('DOSYA_DURUMU')).rejects.toMatchObject({ status: 400, message: expect.stringContaining('dosya seçin') });
    expect(office.sent).toHaveLength(0);

    expect((await office.send('GENEL_BILGILENDIRME')).status).toBe('sent');
    expect((await office.send('DOSYA_DURUMU', office.caseIds[1])).status).toBe('sent');
    expect(office.sent[1].subject).toContain(`-1-${suffix}`);
  });

  it('görünmeyen ikinci dosya seçim istetmez: katalog görünür tek dosyayı verir', async () => {
    const office = await createSender('gorunmeyen', [{ visible: true, execution: true }, { visible: false, execution: true }]);

    expect((await office.target()).target).toEqual({ clientId: office.clientId, caseId: office.caseIds[0] });
    await expect(office.send('DOSYA_DURUMU', office.caseIds[1])).rejects.toMatchObject({ status: 404 });
    expect(office.sent).toHaveLength(0);
  });

  it('genel yeniden gönderim ucu da dosyasız ya da boş dosya alanlı dosya durumu bildirimini reddeder', async () => {
    const office = await createSender('yeniden', [{ visible: true, execution: true }]);
    const full = { clientName: 'Sentetik Müvekkil', caseFileNumber: 'R04-1', executionFileNumber: '2026/1', executionOfficeName: 'Sentetik Daire' };
    const resend = (caseId: string | undefined, tokens: Record<string, string>) => office.dispatcher.resendForActor(office.tenantId, office.actorId, {
      clientId: office.clientId, caseId, templateCode: 'DOSYA_DURUMU', type: 'DOSYA_DURUMU', refType: 'Sentetik', refId: 'y63', tokens,
    });

    await expect(resend(undefined, full)).rejects.toMatchObject({ status: 400 });
    await expect(resend(office.caseIds[0], { ...full, executionFileNumber: ' ' })).rejects.toMatchObject({ status: 400 });
    expect(office.sent).toHaveLength(0);
    expect((await resend(office.caseIds[0], full)).status).toBe('sent');
  });
});
