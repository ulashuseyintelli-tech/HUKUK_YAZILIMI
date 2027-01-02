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
 * Y-63 (owner kararı 15-A) — varsayılan şablonlar TEK listeden, TEK uçtan: `POST /message-templates/seed`. Boş büroda hata
 * vermez, yinelemede ve eşzamanlı istekte çoğaltmaz, büronun metnini ezmez, denetim kaydı bırakır; müvekkil şablon bildirimi
 * yüklenen metinlerle gönderilebilir. Eski `POST /client-notifications/templates/create-defaults` ucu yoktur.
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
  const loadDefaults = (actorId: string) => post('/message-templates/seed', actorId);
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

  it('boş büroda varsayılan liste yüklenir; müvekkil şablon bildiriminin iki şablonu etkin olarak kümededir', async () => {
    const { tenantId, actorId } = await createOffice('ayarlar');

    expect((await loadDefaults(actorId)).status).toBe(201);

    const active = (await templates(tenantId)).filter((row) => row.isActive).map((row) => row.code);
    expect(active).toEqual(expect.arrayContaining([...CLIENT_TEMPLATE_NOTIFICATION_CODES]));
  });

  it('kaldırılan eski uç yetkili kişiye de 404 verir; şablon ya da denetim kaydı yazmaz', async () => {
    const { tenantId, actorId } = await createOffice('eski-uc');

    expect((await post('/client-notifications/templates/create-defaults', actorId)).status).toBe(404);

    expect(await templates(tenantId)).toEqual([]);
    expect(await audits(tenantId)).toEqual([]);
  });

  it('yinelenen ve eşzamanlı istekler çoğaltmaz; her yükleme denetim kaydı bırakır', async () => {
    const { tenantId, actorId } = await createOffice('yaris');

    const responses = await Promise.all([loadDefaults(actorId), loadDefaults(actorId)]);
    expect(responses.map((response) => response.status)).toEqual([201, 201]);
    const first = await templates(tenantId);
    expect(first.length).toBeGreaterThan(0);
    expect(new Set(first.map((row) => row.code)).size).toBe(first.length);

    expect((await loadDefaults(actorId)).status).toBe(201);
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

    expect((await loadDefaults(actorId)).status).toBe(201);

    const after = await templates(tenantId);
    expect(after.filter((row) => row.code === 'GENEL_BILGILENDIRME')).toEqual(before);
    expect(after.length).toBeGreaterThan(1);
  });

  /** Büro + yüklü şablonlar + bir müvekkil; dosyalar isteğe göre aktöre atanır (K16: atanan dosya görünür dosyadır). */
  const createSender = async (key: string, cases: Array<{ visible: boolean; execution?: boolean }>) => {
    const { tenantId, actorId, lawyerId } = await createOffice(key);
    expect((await loadDefaults(actorId)).status).toBe(201);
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
  /** R06 / S29 (talimat tercihi): müvekkile giden metin birebir budur; kişi ve dosya bilgisi taşımaz. */
  const TEXT = {
    GENEL_BILGILENDIRME: {
      subject: 'Bilgilendirme',
      body: 'Sayın müvekkilimiz, büromuzda yürütülen işlemler hakkında bilgi almak için bizimle iletişime geçebilirsiniz. Saygılarımızla, Telli Hukuk.',
    },
    DOSYA_DURUMU: {
      subject: 'Dosya Bilgisi',
      body: 'Sayın müvekkilimiz, dosyanızla ilgili bir bilgilendirme bulunmaktadır. Ayrıntılar için büromuzla iletişime geçebilirsiniz. Saygılarımızla, Telli Hukuk.',
    },
  };
  /** Kuraldan önce kurulan bürodaki değiştirilmemiş metin. */
  const PREVIOUS = {
    subject: '{{caseFileNumber}} - Dosya Bilgisi',
    body: 'Sayın {{clientName}},\n\nDosyanızın büromuzdaki kayıt bilgileri aşağıdadır:\n\nDosya No: {{caseFileNumber}}\nİcra Dosya No: {{executionFileNumber}}\nİcra Dairesi: {{executionOfficeName}}\n\nDosyanızın güncel durumu için bizimle iletişime geçebilirsiniz.\n\nSaygılarımızla',
  };
  const setTemplate = (tenantId: string, code: string, data: { subject?: string; body?: string }) =>
    db.messageTemplate.updateMany({ where: { tenantId, code }, data });

  it.each([...CLIENT_TEMPLATE_NOTIFICATION_CODES])('yüklenen %s metni katalog hedefiyle, eksik alan kalmadan gönderilir', async (templateCode) => {
    const office = await createSender(`gonderim-${templateCode.toLowerCase()}`, [{ visible: true, execution: true }]);
    const action = await office.target();
    expect(action).toMatchObject({ enabled: true, target: { clientId: office.clientId, caseId: office.caseIds[0] } });

    const result = await office.send(templateCode, action.target?.caseId);

    expect(result.status).toBe('sent');
    expect(office.sent).toHaveLength(1);
    expect(office.sent[0]).toMatchObject(TEXT[templateCode]);
  });

  it.each([
    ['konusuna', 'GENEL_BILGILENDIRME', { subject: 'Bilgi {{clientName}}' }],
    ['gövdesine', 'DOSYA_DURUMU', { body: 'Dosyanız: {{ caseFileNumber }}' }],
    ['gövdesine tanınmayan', 'DOSYA_DURUMU', { body: 'Tutar: {{tutar-alani}}' }],
  ] as const)('R06 / S29 — büro şablonunun %s alan eklenmişse bildirim gönderilmez (400, nedeni yazar); alan kalkınca büronun metni gider', async (_where, code, data) => {
    const office = await createSender(`alan-${code.toLowerCase()}-${Object.keys(data)[0]}-${_where.length}`, [{ visible: true, execution: true }]);
    await setTemplate(office.tenantId, code, data);

    await expect(office.send(code, office.caseIds[0])).rejects.toMatchObject({
      status: 400, response: { code: 'TEMPLATE_FIELDS_NOT_ALLOWED', message: expect.stringContaining('kişi ya da dosya alanı kullanılamaz') },
    });
    const resent = await office.dispatcher.resendForActor(office.tenantId, office.actorId, {
      clientId: office.clientId, caseId: office.caseIds[0], templateCode: code, type: code, refType: 'Sentetik', refId: 's29', tokens: { clientName: 'X', caseFileNumber: 'Y' },
    });
    expect(resent).toMatchObject({ status: 'failed', failureCode: 'TEMPLATE_FIELDS_NOT_ALLOWED' });
    expect(office.sent).toEqual([]);

    await setTemplate(office.tenantId, code, { subject: 'Büronun konusu', body: 'Büronun alansız metni' });
    expect((await office.send(code, office.caseIds[0])).status).toBe('sent');
    expect(office.sent).toEqual([expect.objectContaining({ subject: 'Büronun konusu', body: 'Büronun alansız metni' })]);
  });

  it('R06 / S29 — önceki kurulumun değiştirilmemiş metni yerine yeni metin gider; kayıtlı şablon değişmez', async () => {
    const office = await createSender('onceki', [{ visible: true, execution: true }]);
    await setTemplate(office.tenantId, 'DOSYA_DURUMU', PREVIOUS);

    expect((await office.send('DOSYA_DURUMU', office.caseIds[0])).status).toBe('sent');

    expect(office.sent).toEqual([expect.objectContaining(TEXT.DOSYA_DURUMU)]);
    expect((await templates(office.tenantId)).find((row) => row.code === 'DOSYA_DURUMU')).toMatchObject(PREVIOUS);
  });

  it('R06 / S29 — alanlı metin kaydedilemez ve önizlenemez; öteki şablonlarda alan kullanılmaya devam eder', async () => {
    const { tenantId, actorId } = await createOffice('yazim');
    expect((await loadDefaults(actorId)).status).toBe(201);
    const before = await templates(tenantId);
    const id = (code: string) => before.find((row) => row.code === code)!.id;
    const put = (code: string, data: object) => new MessageTemplateService(prisma, audit).update(tenantId, id(code), data as never);
    const refused = { status: 400, response: { code: 'TEMPLATE_FIELDS_NOT_ALLOWED' } };

    await expect(put('GENEL_BILGILENDIRME', { body: 'Sayın {{clientName}}' })).rejects.toMatchObject(refused);
    await expect(put('DOSYA_DURUMU', { subject: '{{caseFileNumber}}' })).rejects.toMatchObject(refused);
    expect(await templates(tenantId)).toEqual(before);
    await put('CASE_OPENED', { body: 'Sayın {{clientName}}' });

    const bare = await createOffice('yazim-yeni');
    await expect(new MessageTemplateService(prisma, audit).create(bare.tenantId, {
      code: 'DOSYA_DURUMU', name: 'Özel', category: 'CLIENT_INFO', channel: 'EMAIL', body: 'Dosya {{caseFileNumber}}',
    })).rejects.toMatchObject(refused);
    expect(await templates(bare.tenantId)).toEqual([]);

    // Boş (null) konu, kayıtlı alanlı konuyu kaldırmaktır; eski konu yüzünden reddedilmez.
    await setTemplate(tenantId, 'DOSYA_DURUMU', { subject: '{{caseFileNumber}}', body: 'Büronun alansız metni' });
    await put('DOSYA_DURUMU', { subject: null });
    expect((await templates(tenantId)).find((row) => row.code === 'DOSYA_DURUMU')).toMatchObject({ subject: null, body: 'Büronun alansız metni' });

    await setTemplate(tenantId, 'DOSYA_DURUMU', { body: 'Dosya {{caseFileNumber}}' });
    expect((await post(`/message-templates/${id('DOSYA_DURUMU')}/render`, actorId)).status).toBe(400);
  });

  it('birden çok görünür dosyada katalog dosya seçmez; sunucu seçilmemiş dosya durumu bildirimini reddeder', async () => {
    const office = await createSender('cok-dosya', [{ visible: true, execution: true }, { visible: true, execution: true }]);
    expect((await office.target()).target).toEqual({ clientId: office.clientId });

    await expect(office.send('DOSYA_DURUMU')).rejects.toMatchObject({ status: 400, message: expect.stringContaining('dosya seçin') });
    expect(office.sent).toHaveLength(0);

    expect((await office.send('GENEL_BILGILENDIRME')).status).toBe('sent');
    expect((await office.send('DOSYA_DURUMU', office.caseIds[1])).status).toBe('sent');
    expect(office.sent[1]).toMatchObject({ caseId: office.caseIds[1], ...TEXT.DOSYA_DURUMU });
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
