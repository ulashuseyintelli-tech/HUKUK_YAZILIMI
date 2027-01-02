jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('pdf-poppler is stubbed in tests'); } }));

import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as net from 'node:net';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { MessageTemplateService } from '../../message-template/message-template.service';
import { OfficeApprovalService } from '../../office-approval/office-approval.service';
import { ClientNotificationAuthorityAdapter } from '../client-notification-authority.adapter';
import { ClientNotificationHistoryAccessService } from '../client-notification-history-access.service';
import { ClientNotificationController } from '../client-notification.controller';
import { ClientNotificationService } from '../client-notification.service';
import { NotificationDispatchController } from '../notification-dispatch.controller';
import { NotificationDispatcherService } from '../notification-dispatcher.service';
import { grantClientFinance } from '../../../../test/finance-access';

/**
 * F07 R03 PR-7 — şablonun ikinci yazım yolu + ekstre şablonunun genel yeniden gönderimi.
 *
 * Ölçülen katman: gerçek HTTP (ValidationPipe üretim seçenekleri) → gerçek denetleyiciler ve kapılar
 * (OfficeF01AuthorizationGuard, ViewerWriteDenyGuard, komut yetkisi adaptörü) → gerçek servisler →
 * atılabilir PostgreSQL 16. Test ikamesi: kimlik (başlıktaki kullanıcı DB'den okunur) ve yalnız
 * 127.0.0.1'de dinleyen sahte SMTP sayacı. Gerçek e-posta / dış servis yok; bütün veriler sentetik.
 *
 * 1) PUT /client-notifications/templates/:id — MessageTemplateService.update ile AYNI politika:
 *    sistem şablonunda ad / etkinlik sessizce düşer, konu / gövde yazılır; büro kapsamı korunur.
 * 2) POST /client-notifications/resend — ekstre şablonu (kod, tür, başvuru türü, kategori) kendi
 *    teslim kuralları dışında gönderilemez: 403 STATEMENT_SEND_DOMAIN_REQUIRED, satır / gönderim yok.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('F07-PR7 write paths: disposable TEST_DATABASE_URL is required in CI');
const dbDescribe = url ? describe : describe.skip;

dbDescribe('F07 PR-7 — şablon ikinci yazım yolu ve ekstre resend kapısı (HTTP + atılabilir DB + sahte SMTP)', () => {
  jest.setTimeout(120_000);
  let db: PrismaClient, app: INestApplication, templates: MessageTemplateService;
  let tenantId: string, otherTenantId: string, clientId: string, outsideClientId: string, caseId: string, port: number;
  let actorId: string;
  const suffix = randomUUID().slice(0, 8);
  const sockets = new Set<net.Socket>();
  let attempts = 0;
  const smtp = net.createServer(socket => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('error', () => undefined);
    let buffer = '', data = false, auth = 0;
    const reply = (s: string) => socket.write(s + '\r\n');
    reply('220 localhost ESMTP');
    socket.on('data', chunk => {
      buffer += chunk.toString();
      let end: number;
      while ((end = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 2); const upper = line.toUpperCase();
        if (data) { if (line === '.') { data = false; attempts++; reply('250 accepted'); } }
        else if (auth) { if (auth === 1) { auth = 2; reply('334 UGFzc3dvcmQ6'); } else { auth = 0; reply('235 authenticated'); } }
        else if (upper.startsWith('EHLO')) { socket.write('250-localhost\r\n250 AUTH PLAIN LOGIN\r\n'); }
        else if (upper.startsWith('AUTH PLAIN')) reply('235 authenticated');
        else if (upper.startsWith('AUTH LOGIN')) { auth = 1; reply('334 VXNlcm5hbWU6'); }
        else if (upper === 'DATA') { data = true; reply('354 send data'); }
        else if (upper === 'QUIT') { reply('221 bye'); socket.end(); }
        else reply('250 ok');
      }
    });
  });

  const http = () => request(app.getHttpServer());
  const put = (id: string, body: object) => http().put(`/client-notifications/templates/${id}`).set('x-test-user-id', actorId).send(body);
  const resend = (body: object) => http().post('/client-notifications/resend').set('x-test-user-id', actorId).send(body);
  const makeTemplate = (data: { code: string; category: string; isSystem: boolean; tenant?: string; subject?: string; body?: string }) =>
    db.messageTemplate.create({ data: {
      tenantId: data.tenant ?? tenantId, code: `${data.code}`, name: `Özgün ad ${data.code}`, category: data.category as never,
      channel: 'EMAIL', subject: data.subject ?? 'Özgün konu', body: data.body ?? 'Özgün gövde', isActive: true, isSystem: data.isSystem,
    } });
  const row = (id: string) => db.messageTemplate.findUniqueOrThrow({
    where: { id }, select: { tenantId: true, code: true, name: true, subject: true, body: true, isActive: true, isSystem: true, category: true },
  });
  const sideEffects = async () => ({
    notifications: await db.clientNotification.count({ where: { tenantId } }),
    commandAudits: await db.auditLog.count({ where: { tenantId, action: 'CLIENT_WORKSPACE_COMMAND' } }),
    attempts,
  });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url } } }); await db.$connect();
    port = await new Promise<number>(resolve => smtp.listen(0, '127.0.0.1', () => resolve((smtp.address() as net.AddressInfo).port)));
    tenantId = (await db.tenant.create({ data: { name: `f07p7-${suffix}`, slug: `f07p7-${suffix}` } })).id;
    otherTenantId = (await db.tenant.create({ data: { name: `f07p7-other-${suffix}`, slug: `f07p7-other-${suffix}` } })).id;
    const actor = await db.user.create({ data: { tenantId, email: `f07p7-admin-${suffix}@example.test`, name: 'Sentetik', surname: 'Yonetici', role: 'ADMIN' } });
    actorId = actor.id;
    const lawyer = await db.lawyer.create({ data: { tenantId, userId: actor.id, name: 'Sentetik', surname: 'Yonetici', tckn: '10000000146', lawyerRank: 'PARTNER' as never } });
    clientId = (await db.client.create({ data: { tenantId, type: 'COMPANY', displayName: 'Sentetik Muvekkil', email: `f07p7-alici-${suffix}@example.test` } })).id;
    outsideClientId = (await db.client.create({ data: { tenantId, type: 'COMPANY', displayName: 'Sentetik Kapsam Disi', email: `f07p7-disi-${suffix}@example.test` } })).id;
    caseId = (await db.case.create({ data: { tenantId, fileNumber: `f07p7-${suffix}`, type: 'GENERAL_EXECUTION', clientId } })).id;
    await db.caseClient.create({ data: { caseId, clientId } });
    await db.caseLawyer.create({ data: { caseId, lawyerId: lawyer.id } });
    // Soru 17-B: şablonla yeniden gönderim müvekkilin mali iznini ister; kapsam dışı müvekkile izin verilmez.
    await grantClientFinance(db, tenantId, actorId, clientId);

    const prisma = db as unknown as PrismaService;
    const audit = new AuditService(prisma);
    const approval = new OfficeApprovalService(prisma, audit);
    const office = { getFullSmtpSettings: async () => ({ smtpHost: '127.0.0.1', smtpPort: port, smtpUser: 'fixture@example.test', smtpPass: 'disposable-only', smtpSecure: false }) };
    const transport = new ClientNotificationService(prisma, office as never);
    templates = new MessageTemplateService(prisma);
    const dispatcher = new NotificationDispatcherService(prisma, transport, templates);
    const identity: CanActivate = { canActivate: async (ctx: ExecutionContext) => {
      const req = ctx.switchToHttp().getRequest(); const user = await db.user.findUnique({ where: { id: String(req.headers['x-test-user-id']) } });
      if (!user?.isActive) throw new UnauthorizedException(); req.user = user; return true;
    } };
    const module = await Test.createTestingModule({
      controllers: [ClientNotificationController, NotificationDispatchController],
      providers: [
        { provide: PrismaService, useValue: prisma }, { provide: AuditService, useValue: audit },
        { provide: OfficeApprovalService, useValue: approval }, { provide: ClientNotificationService, useValue: transport },
        { provide: NotificationDispatcherService, useValue: dispatcher },
        { provide: ClientNotificationHistoryAccessService, useValue: {} },
        { provide: ClientNotificationAuthorityAdapter, useValue: new ClientNotificationAuthorityAdapter(approval, audit) },
      ],
    }).overrideGuard(JwtAuthGuard).useValue(identity).overrideGuard(AuthGuard('jwt')).useValue(identity).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.listen(0, '127.0.0.1');
  });

  afterAll(async () => {
    await app?.close(); sockets.forEach(socket => socket.destroy()); await new Promise<void>(resolve => smtp.close(() => resolve()));
    const tenants = [tenantId, otherTenantId].filter(Boolean);
    await db?.auditLog.deleteMany({ where: { tenantId: { in: tenants } } });
    await db?.tenant.deleteMany({ where: { id: { in: tenants } } });
    await db?.$disconnect();
  });

  describe('PUT /client-notifications/templates/:id — sistem şablonu politikası', () => {
    const CHANGE = { isActive: false, name: 'Yeni ad', subject: 'Yeni konu', body: 'Yeni gövde' };

    it('sistem şablonu pasifleştirilemez / yeniden adlandırılamaz; konu ve gövde yazılır; gönderim şablonu bulmaya devam eder', async () => {
      const system = await makeTemplate({ code: `SYS_A_${suffix}`, category: 'CLIENT_INFO', isSystem: true });
      const before = await row(system.id);

      const response = await put(system.id, CHANGE);

      expect(response.status).toBe(200);
      expect(await row(system.id)).toEqual({ ...before, subject: 'Yeni konu', body: 'Yeni gövde' });
      expect(response.body).toMatchObject({ id: system.id, isActive: true, name: before.name, subject: 'Yeni konu', body: 'Yeni gövde' });
      await expect(templates.findByCode(tenantId, system.code)).resolves.toMatchObject({ id: system.id, isActive: true });
    });

    it.each([
      ['yalnız isActive:false', { isActive: false }],
      ['yalnız name', { name: 'Yeni ad' }],
      ['isActive:false + name', { isActive: false, name: 'Yeni ad' }],
    ])('sistem şablonunda %s → 200, satırın içeriği hiç değişmez', async (_label, body) => {
      const system = await makeTemplate({ code: `SYS_B_${randomUUID().slice(0, 6)}`, category: 'CLIENT_INFO', isSystem: true });
      const before = await row(system.id);
      const stamp = async () => (await db.messageTemplate.findUniqueOrThrow({ where: { id: system.id }, select: { updatedAt: true } })).updatedAt.getTime();
      const stampBefore = await stamp();

      const response = await put(system.id, body);

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ id: system.id, isActive: true, name: before.name });
      expect(await row(system.id)).toEqual(before);
      // Yazım hiç yapılmadı (yalnız düşen alanlar): güncelleme damgası da aynı.
      expect(await stamp()).toBe(stampBefore);
    });

    it('iki yazım yolu aynı sonucu verir: PUT ve MessageTemplateService.update', async () => {
      const viaHttp = await makeTemplate({ code: `SYS_C1_${suffix}`, category: 'CLIENT_INFO', isSystem: true });
      const viaService = await makeTemplate({ code: `SYS_C2_${suffix}`, category: 'CLIENT_INFO', isSystem: true });

      expect((await put(viaHttp.id, CHANGE)).status).toBe(200);
      await templates.update(tenantId, viaService.id, CHANGE as never);

      const pick = ({ subject, body, isActive, isSystem }: Awaited<ReturnType<typeof row>>) => ({ subject, body, isActive, isSystem });
      const [a, b] = [await row(viaHttp.id), await row(viaService.id)];
      expect(pick(a)).toEqual(pick(b));
      expect(a.name).toBe(`Özgün ad SYS_C1_${suffix}`);
      expect(b.name).toBe(`Özgün ad SYS_C2_${suffix}`);
    });

    it('özel (sistem olmayan) şablonda dört alan da değişir (mevcut davranış korunur)', async () => {
      const custom = await makeTemplate({ code: `OZEL_${suffix}`, category: 'CLIENT_INFO', isSystem: false });
      const before = await row(custom.id);

      const response = await put(custom.id, CHANGE);

      expect(response.status).toBe(200);
      expect(await row(custom.id)).toEqual({ ...before, ...CHANGE });
    });

    it('başka büronun şablonu (sistem ve özel) → 404, satır değişmez; var olmayan kimlikle aynı yanıt', async () => {
      const foreignSystem = await makeTemplate({ code: `SYS_X_${suffix}`, category: 'CLIENT_INFO', isSystem: true, tenant: otherTenantId });
      const foreignCustom = await makeTemplate({ code: `OZEL_X_${suffix}`, category: 'CLIENT_INFO', isSystem: false, tenant: otherTenantId });
      const before = [await row(foreignSystem.id), await row(foreignCustom.id)];

      const responses = [await put(foreignSystem.id, CHANGE), await put(foreignCustom.id, CHANGE), await put(`yok-${suffix}`, CHANGE)];

      expect(responses.map(r => r.status)).toEqual([404, 404, 404]);
      expect(responses[0].body).toEqual(responses[2].body);
      expect(responses[1].body).toEqual(responses[2].body);
      expect([await row(foreignSystem.id), await row(foreignCustom.id)]).toEqual(before);
    });

    // Yalnız düşen alan taşıyan istekte servis yazım yerine SAYIM yapar (count dalı). O sayımın da
    // büro kapsamlı olduğu gerçek veritabanında ölçülür: başka büronun sistem şablonu "var" sayılmaz.
    it.each([
      ['{ isActive: false }', { isActive: false }],
      ['{ name }', { name: 'Yeni ad' }],
    ])('başka büronun SİSTEM şablonuna yalnız düşen alan %s → 404, satır ve güncelleme damgası değişmez', async (_label, body) => {
      const foreign = await makeTemplate({ code: `SYS_Y_${randomUUID().slice(0, 6)}`, category: 'CLIENT_INFO', isSystem: true, tenant: otherTenantId });
      const snapshot = () => db.messageTemplate.findUniqueOrThrow({ where: { id: foreign.id } });
      const before = await snapshot();

      const [response, missing] = [await put(foreign.id, body), await put(`yok-${suffix}`, body)];

      expect(response.status).toBe(404);
      expect(response.body).toEqual(missing.body);
      const after = await snapshot();
      expect(after).toEqual(before);
      expect(after).toMatchObject({ tenantId: otherTenantId, isSystem: true, isActive: true, name: before.name });
    });
  });

  describe('R06 / S29 — iki genel bildirimin şablonuna kişi / dosya alanı yazılamaz', () => {
    const FIELDS = { subject: '{{caseFileNumber}}', body: 'Sayın {{clientName}}' };
    const REFUSED = [400, 'TEMPLATE_FIELDS_NOT_ALLOWED'];
    const create = (body: object) => http().post('/client-notifications/templates').set('x-test-user-id', actorId).send(body);
    const count = () => db.messageTemplate.count({ where: { tenantId } });
    afterEach(async () => { await db.messageTemplate.deleteMany({ where: { code: { in: ['GENEL_BILGILENDIRME', 'DOSYA_DURUMU'] }, tenantId: { in: [tenantId, otherTenantId] } } }); });

    it.each(['GENEL_BILGILENDIRME', 'DOSYA_DURUMU'])('POST %s: konuda ya da metinde alan → 400, satır oluşmaz; alansız metin ve öteki şablon yazılır', async (code) => {
      const base = { code, name: 'Sentetik', category: 'CLIENT_INFO', subject: 'Konu', body: 'Metin' };
      const before = await count();
      for (const over of [{ subject: FIELDS.subject }, { body: FIELDS.body }]) {
        const refused = await create({ ...base, ...over });
        expect([refused.status, refused.body.code]).toEqual(REFUSED);
      }
      expect(await count()).toBe(before);
      expect((await create(base)).status).toBe(201);
      expect((await create({ ...base, ...FIELDS, code: `ALANLI_${code}_${suffix}` })).status).toBe(201);
    });

    it.each([true, false])('PUT (sistem şablonu: %s): birleşik konu + metin denetlenir; satır değişmez', async (isSystem) => {
      const template = await makeTemplate({ code: 'DOSYA_DURUMU', category: 'CLIENT_INFO', isSystem });
      const before = await row(template.id);
      for (const body of [FIELDS, { subject: FIELDS.subject }, { body: FIELDS.body }]) {
        const refused = await put(template.id, body);
        expect([refused.status, refused.body.code]).toEqual(REFUSED);
      }
      expect(await row(template.id)).toEqual(before);
      expect((await put(template.id, { body: 'Yeni metin' })).status).toBe(200);
      expect(await row(template.id)).toEqual({ ...before, body: 'Yeni metin' });
    });

    it('PUT: kayıtlı eski metin alan taşıyorsa yalnız konuyu düzeltmek yetmez; pasifleştirme ve tam düzeltme yapılabilir', async () => {
      const template = await makeTemplate({ code: 'GENEL_BILGILENDIRME', category: 'CLIENT_INFO', isSystem: false, ...FIELDS });
      const refused = await put(template.id, { subject: 'Konu' });
      expect([refused.status, refused.body.code]).toEqual(REFUSED);
      for (const isActive of [false, true]) expect((await put(template.id, { isActive })).status).toBe(200);
      await templates.update(tenantId, template.id, { isActive: false } as never);
      expect((await row(template.id)).isActive).toBe(false);
      expect((await put(template.id, { subject: 'Konu', body: 'Metin' })).status).toBe(200);
    });

    it('başka büronun şablonu alanlı metinle de var olmayanla aynı 404 yanıtını alır', async () => {
      const foreign = await makeTemplate({ code: 'DOSYA_DURUMU', category: 'CLIENT_INFO', isSystem: true, tenant: otherTenantId });
      const before = await row(foreign.id);
      const [response, missing] = [await put(foreign.id, FIELDS), await put(`yok-${suffix}`, FIELDS)];
      expect([response.status, response.body]).toEqual([404, missing.body]);
      expect(await row(foreign.id)).toEqual(before);
    });

    describe('müvekkil ekranından e-posta', () => {
      const PREVIOUS = {
        subject: '{{caseFileNumber}} - Dosya Bilgisi',
        body: 'Sayın {{clientName}},\n\nDosyanızın büromuzdaki kayıt bilgileri aşağıdadır:\n\nDosya No: {{caseFileNumber}}\nİcra Dosya No: {{executionFileNumber}}\n'
          + 'İcra Dairesi: {{executionOfficeName}}\n\nDosyanızın güncel durumu için bizimle iletişime geçebilirsiniz.\n\nSaygılarımızla',
      };
      const list = async () => (await http().get('/client-notifications/templates').set('x-test-user-id', actorId)).body as Array<{ id: string; subject: string; body: string; unavailableReason?: string }>;
      const post = (path: string, body: object) => http().post(`/client-notifications/${path}`).set('x-test-user-id', actorId).send({ clientId, type: 'GENEL_BILGILENDIRME', ...body });

      it('şablon listesi değiştirilmemiş eski metni yeni metin olarak verir; alanlı büro şablonunu nedeniyle kullanılamaz gösterir; kayıt değişmez', async () => {
        const untouched = await makeTemplate({ code: 'DOSYA_DURUMU', category: 'CLIENT_INFO', isSystem: true, ...PREVIOUS });
        const edited = await makeTemplate({ code: 'GENEL_BILGILENDIRME', category: 'CLIENT_INFO', isSystem: true, ...FIELDS });
        const rows = await list();
        const shown = rows.find((item) => item.id === untouched.id)!;
        expect([shown.subject, shown.body.includes('{{'), shown.unavailableReason]).toEqual(['Dosya Bilgisi', false, undefined]);
        expect(rows.find((item) => item.id === edited.id)).toMatchObject({ unavailableReason: expect.stringContaining('alanı kullanılamaz') });
        expect(await row(untouched.id)).toMatchObject(PREVIOUS);
      });

      it('şablondan gönderim sunucunun metniyle yapılır: başka metin ve alanlı şablon 400, SMTP yok; aynı metin bir kez gider', async () => {
        const template = await makeTemplate({ code: 'DOSYA_DURUMU', category: 'CLIENT_INFO', isSystem: true, ...PREVIOUS });
        const edited = await makeTemplate({ code: 'GENEL_BILGILENDIRME', category: 'CLIENT_INFO', isSystem: true, ...FIELDS });
        const before = await sideEffects();
        // Eski açık sayfa: ad yerine konmuş ve dosya numarası elle yazılmış metin.
        const filled = { subject: 'f07p7 - Dosya Bilgisi', body: 'Sayın Sentetik Muvekkil, Dosya No: f07p7' };
        const changed = await post('send-email', { templateId: template.id, ...filled });
        expect([changed.status, changed.body.code]).toEqual([400, 'TEMPLATE_TEXT_CHANGED']);
        const unavailable = await post('send-email', { templateId: edited.id, ...filled });
        expect([unavailable.status, unavailable.body.code]).toEqual(REFUSED);
        expect(await sideEffects()).toMatchObject({ notifications: before.notifications, attempts: before.attempts });

        const { subject, body } = (await list()).find((item) => item.id === template.id)!;
        expect((await post('send-email', { templateId: template.id, subject, body: `${body}\r\n` })).status).toBe(201);
        expect(attempts).toBe(before.attempts + 1);
        // Şablonsuz serbest metin eskisi gibi gider (S29 yalnız iki genel bildirimin şablonunu kapsar).
        expect((await post('send-email', { subject: 'Konu', body: 'Elle yazılmış metin' })).status).toBe(201);
      });

      it('genel bilgilendirme türünde doldurulmamış alan taşıyan e-posta ve SMS gönderilmez', async () => {
        const before = await sideEffects();
        for (const [path, body] of [['send-email', PREVIOUS], ['send-email', { subject: 'Konu', body: FIELDS.body }], ['send-sms', { body: FIELDS.body }]] as const) {
          const refused = await post(path, body);
          expect([path, refused.status, refused.body.code]).toEqual([path, ...REFUSED]);
        }
        expect(await sideEffects()).toMatchObject({ notifications: before.notifications, attempts: before.attempts });
      });
    });
  });

  describe('POST /client-notifications/resend — ekstre şablonu', () => {
    let customStatementCode: string, infoCode: string;
    const base = () => ({ clientId, caseId, templateCode: infoCode, type: 'GENEL_BILGILENDIRME', refType: 'Other', refId: randomUUID(), tokens: {} });

    beforeAll(async () => {
      await makeTemplate({ code: 'STATEMENT_READY', category: 'STATEMENT_READY', isSystem: true, subject: 'Ekstre {{caseFileSuffix}}', body: 'Sentetik ekstre gövdesi {{clientName}}' });
      customStatementCode = (await makeTemplate({ code: `OZEL_EKSTRE_${suffix}`, category: 'STATEMENT_READY', isSystem: false, body: 'Sentetik özel ekstre gövdesi' })).code;
      infoCode = (await makeTemplate({ code: `BILGI_${suffix}`, category: 'CLIENT_INFO', isSystem: false, subject: 'Bilgi', body: 'Sentetik bilgi {{clientName}}' })).code;
      await makeTemplate({ code: 'EXPENSE_REQUEST', category: 'EXPENSE_REQUEST', isSystem: true, body: 'Sentetik masraf gövdesi' });
    });

    it.each([
      ['şablon kodu STATEMENT_READY', () => ({ templateCode: 'STATEMENT_READY', tokens: { caseFileSuffix: '', clientName: 'Sentetik' } })],
      ['şablon kodu STATEMENT_READY + force', () => ({ templateCode: 'STATEMENT_READY', force: true, tokens: { caseFileSuffix: '', clientName: 'Sentetik' } })],
      ['tür STATEMENT_READY', () => ({ type: 'STATEMENT_READY', tokens: { clientName: 'Sentetik' } })],
      ['başvuru türü ClientStatement', () => ({ refType: 'ClientStatement', tokens: { clientName: 'Sentetik' } })],
      ['başvuru türü ClientStatementNativeSet', () => ({ refType: 'ClientStatementNativeSet', tokens: { clientName: 'Sentetik' } })],
      ['nötr etiketler + kategorisi STATEMENT_READY olan özel kodlu şablon', () => ({ templateCode: customStatementCode })],
      ['şablon kodu STATEMENT_MONTHLY önekli (aylık teslim anahtarı biçimi)', () => ({ templateCode: `STATEMENT_MONTHLY:ClientStatement:${randomUUID()}` })],
      ['şablon kodu yalın STATEMENT_MONTHLY + force', () => ({ templateCode: 'STATEMENT_MONTHLY', force: true })],
    ])('%s → 403 STATEMENT_SEND_DOMAIN_REQUIRED; bildirim satırı, komut denetimi ve SMTP sayacı değişmez', async (_label, patch) => {
      const before = await sideEffects();

      const response = await resend({ ...base(), ...patch() });

      expect(response.status).toBe(403);
      expect(response.body).toEqual({ code: 'STATEMENT_SEND_DOMAIN_REQUIRED' });
      expect(await sideEffects()).toEqual(before);
    });

    it('kapsam dışı müvekkil için kategori reddi sızmaz: kapsam denetimi önce (404), yan etki yok', async () => {
      const before = await sideEffects();
      const response = await resend({ ...base(), clientId: outsideClientId, caseId: undefined, templateCode: customStatementCode });
      expect(response.status).toBe(404);
      expect(await sideEffects()).toEqual(before);
    });

    it('denetim: ekstre dışı (CLIENT_INFO) şablon hâlâ gönderilir', async () => {
      const before = await sideEffects();

      const response = await resend({ ...base(), tokens: { clientName: 'Sentetik' } });

      expect(response.status).toBe(201);
      expect(response.body.status).toBe('sent');
      const after = await sideEffects();
      expect(after.attempts - before.attempts).toBe(1);
      expect(after.notifications - before.notifications).toBe(1);
      expect(await db.clientNotification.findUniqueOrThrow({ where: { id: response.body.notificationId } })).toMatchObject({ status: 'SENT', clientId });
    });

    describe('karşılığı verilmeyen şablon alanı (gerçek zincir: HTTP → kapılar → dağıtıcı → render)', () => {
      const SECRET = 'Sentetik-Gizli-Deger-7Q';
      let fieldCode: string;
      const fieldRows = (refId: string) => db.clientNotification.findMany({
        where: { tenantId, dedupeKey: { contains: refId } }, select: { id: true, status: true },
      });

      beforeAll(async () => {
        fieldCode = (await makeTemplate({
          code: `ALANLI_${suffix}`, category: 'CLIENT_INFO', isSystem: false,
          subject: 'Bilgi {{ konuAlani }}', body: 'Sayın {{clientName}}, dosya {{dosyaAlani}} / {{ ekAlan }} / {{dosyaAlani}}',
        })).code;
      });

      it('alanlar eksik → failed + TEMPLATE_FIELD_UNRESOLVED + yalnız alan adları; bildirim satırı YOK, SMTP sayacı değişmez', async () => {
        const refId = randomUUID();
        const before = await sideEffects();

        const response = await resend({ ...base(), templateCode: fieldCode, refId, tokens: { clientName: SECRET } });

        expect(response.status).toBe(201);
        expect(response.body).toMatchObject({ status: 'failed', failureCode: 'TEMPLATE_FIELD_UNRESOLVED' });
        // Sıralı, tekil, yalnız ADLAR (konu + gövde; boşluklu biçim aynı alan).
        expect(response.body.unresolvedTokens).toEqual(['dosyaAlani', 'ekAlan', 'konuAlani']);
        expect(response.body.notificationId).toBeUndefined();
        // Verilen alanın DEĞERİ yanıta sızmaz.
        expect(JSON.stringify(response.body)).not.toContain(SECRET);
        // Bu gönderim için hiçbir durumda (SENT / PENDING / FAILED / QUEUED) satır oluşmadı.
        expect(await fieldRows(refId)).toEqual([]);
        const after = await sideEffects();
        expect(after.notifications).toBe(before.notifications);
        expect(after.attempts).toBe(before.attempts);
      });

      it('force:true ile de aynı sonuç: satır ve gönderim yok', async () => {
        const refId = randomUUID();
        const before = await sideEffects();

        const response = await resend({ ...base(), templateCode: fieldCode, refId, force: true, tokens: {} });

        expect(response.status).toBe(201);
        expect(response.body).toMatchObject({ status: 'failed', failureCode: 'TEMPLATE_FIELD_UNRESOLVED' });
        expect(response.body.unresolvedTokens).toEqual(['clientName', 'dosyaAlani', 'ekAlan', 'konuAlani']);
        expect(await fieldRows(refId)).toEqual([]);
        const after = await sideEffects();
        expect(after.notifications).toBe(before.notifications);
        expect(after.attempts).toBe(before.attempts);
      });

      it('denetim: aynı şablonda bütün alanlar verilince gönderilir (SENT, tek SMTP teslimi, değer düz metin)', async () => {
        const refId = randomUUID();
        const before = await sideEffects();

        const response = await resend({
          ...base(), templateCode: fieldCode, refId,
          tokens: { clientName: 'Sentetik', dosyaAlani: '{{ekAlan}}', ekAlan: 'EK', konuAlani: 'KONU' },
        });

        expect(response.status).toBe(201);
        expect(response.body.status).toBe('sent');
        expect(response.body.failureCode).toBeUndefined();
        expect(response.body.unresolvedTokens).toBeUndefined();
        const after = await sideEffects();
        expect(after.attempts - before.attempts).toBe(1);
        expect(after.notifications - before.notifications).toBe(1);
        expect(await fieldRows(refId)).toEqual([{ id: response.body.notificationId, status: 'SENT' }]);
        // Tek geçiş: değer içindeki {{ekAlan}} yeniden çözülmez, aynen kalır.
        expect(await db.clientNotification.findUniqueOrThrow({ where: { id: response.body.notificationId }, select: { subject: true, body: true } }))
          .toEqual({ subject: 'Bilgi KONU', body: 'Sayın Sentetik, dosya {{ekAlan}} / EK / {{ekAlan}}' });
      });

      it('denetim: eksik şablon bu kodu ALMAZ (failed, failureCode yok), satır / gönderim yok', async () => {
        const refId = randomUUID();
        const before = await sideEffects();

        const response = await resend({ ...base(), templateCode: `YOK_${suffix}`, refId });

        expect(response.status).toBe(201);
        expect(response.body.status).toBe('failed');
        expect(response.body.failureCode).toBeUndefined();
        expect(response.body.unresolvedTokens).toBeUndefined();
        expect(await fieldRows(refId)).toEqual([]);
        const after = await sideEffects();
        expect(after.notifications).toBe(before.notifications);
        expect(after.attempts).toBe(before.attempts);
      });
    });

    it('hatırlatma metninin kalanı istemciden kabul edilmez: tanınmayan alan 400, kayıt ve gönderim yok', async () => {
      const before = await sideEffects();
      const forged = await resend({ ...base(), renderedRemaining: '1.00' });
      expect(forged.status).toBe(400);
      expect(JSON.stringify(forged.body)).toContain('renderedRemaining');
      expect(await sideEffects()).toEqual(before);
    });

    it('denetim: masraf reddi değişmedi (EXPENSE_SEND_DOMAIN_REQUIRED) ve ekstre reddinden önce gelir', async () => {
      const before = await sideEffects();
      const plain = await resend({ ...base(), templateCode: 'EXPENSE_REQUEST' });
      const mixed = await resend({ ...base(), templateCode: 'EXPENSE_REQUEST', refType: 'ClientStatement' });
      expect([plain.status, mixed.status]).toEqual([403, 403]);
      expect(plain.body).toEqual({ code: 'EXPENSE_SEND_DOMAIN_REQUIRED' });
      expect(mixed.body).toEqual({ code: 'EXPENSE_SEND_DOMAIN_REQUIRED' });
      expect(await sideEffects()).toEqual(before);
    });
  });
});
