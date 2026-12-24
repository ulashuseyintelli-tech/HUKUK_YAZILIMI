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

  it.each([...CLIENT_TEMPLATE_NOTIFICATION_CODES])('yüklenen %s metni müvekkil bildiriminde eksik alan kalmadan gönderilir', async (templateCode) => {
    const { tenantId, actorId, lawyerId } = await createOffice(`gonderim-${templateCode.toLowerCase()}`);
    expect((await createDefaults(actorId)).status).toBe(201);
    const clientId = (await db.client.create({ data: { tenantId, type: 'COMPANY', displayName: 'Sentetik Müvekkil', name: 'Sentetik Müvekkil', email: 'alici@test.invalid' } })).id;
    const caseId = (await db.case.create({ data: { tenantId, fileNumber: `R04-Y63-${suffix}`, type: 'GENERAL_EXECUTION', clientId } })).id;
    await db.caseClient.create({ data: { caseId, clientId } });
    await db.caseLawyer.create({ data: { caseId, lawyerId } });
    const sent: Array<{ subject: string; body: string }> = [];
    const transport = {
      claimNotificationSlot: async () => ({ kind: 'ACQUIRED', notificationId: 'sentetik' }),
      sendEmail: async (_tenant: string, _user: string, dto: { subject: string; body: string }) => { sent.push(dto); return { notificationId: 'sentetik' }; },
    };
    const dispatcher = new NotificationDispatcherService(prisma, transport as never, new MessageTemplateService(prisma, audit));
    const clients = new ClientService(prisma, audit, {} as never, undefined, dispatcher);

    const result = await clients.sendTemplateNotification(clientId, tenantId, actorId, `y63-${suffix}`, { templateCode, caseId });

    expect(result.status).toBe('sent');
    expect(sent).toHaveLength(1);
    expect(sent[0].body).toContain('Sentetik Müvekkil');
    expect(`${sent[0].subject}${sent[0].body}`).not.toMatch(/{{|<p>/);
    if (templateCode === 'DOSYA_DURUMU') expect(sent[0].body).toContain(`R04-Y63-${suffix}`);
  });
});
