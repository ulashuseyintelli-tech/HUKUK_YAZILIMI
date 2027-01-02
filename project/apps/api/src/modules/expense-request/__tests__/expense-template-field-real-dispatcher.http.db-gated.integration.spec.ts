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
import { CpeRequiredGuard } from '../../policy-engine';
import { OfficeApprovalService } from '../../office-approval/office-approval.service';
import { OfficeApprovalController } from '../../office-approval/office-approval.controller';
import { ExpenseSendApprovalService } from '../../client-notification/expense-send-approval.service';
import { ClientNotificationService } from '../../client-notification/client-notification.service';
import { NotificationDispatcherService } from '../../client-notification/notification-dispatcher.service';
import { MessageTemplateService } from '../../message-template/message-template.service';
import { WorkScopePermissionService } from '../../work-scope-permission/work-scope-permission.service';
import { ExpenseRequestController } from '../expense-request.controller';
import { ExpenseRequestService } from '../expense-request.service';
import { ExpenseNotificationService } from '../expense-notification.service';
import { ExpenseGateService } from '../expense-gate.service';
import { ExpenseViewService } from '../expense-view.service';
import { ExpenseCalculatorService } from '../expense-calculator.service';
import { appointFinanceManager, appointSecondFinanceApprover, grantClientFinance } from '../../../../test/finance-access';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('F07 R03 PR-9 template field evidence requires disposable TEST_DATABASE_URL');
const dbDescribe = url ? describe : describe.skip;

/**
 * F07 R03 PR-9 (PR-3'ten devreden kanıt; kabul 10) — çözülemeyen şablon alanının masraf gönderimine GERÇEK dağıtıcıyla
 * yansıması. PR-3 bu yansımayı yalnız İKAME dağıtıcı sonucuyla (saf test) kanıtlamıştı.
 *
 * Ölçülen katman: gerçek HTTP + controller + gerçek `ExpenseRequestService` / `ExpenseNotificationService` + GERÇEK
 * `NotificationDispatcherService` + gerçek `MessageTemplateService` ve veritabanındaki gerçek `MessageTemplate` satırı +
 * gerçek 3a iç onay kapısı + gerçek taşıma (`ClientNotificationService`) + tek kullanımlık PostgreSQL. E-posta taşıyıcısı
 * ikamedir: ileti yalnız bu testin açtığı yerel döngü (127.0.0.1) SMTP alıcısına gidebilir; dışarıya ileti çıkmaz. Kimlik
 * doğrulama test kimliğiyle, ilgisiz CPE kararı "izinli" ikamesiyle değiştirilir. Bütün kayıtlar sentetiktir.
 *
 * Karakterizasyon testidir: düzeltme gerektiren bir kusur göstermedi; mevcut davranışı gerçek katmanlarla sabitler.
 */
dbDescribe('F07 R03 PR-9 — çözülemeyen şablon alanı: gerçek dağıtıcı + gerçek şablon satırı (HTTP + PostgreSQL + yerel SMTP)', () => {
  jest.setTimeout(180_000);
  const BODY_MARKER = 'SENTETIK-GOVDE-ISARETI';
  const IBAN = 'TR000000000000000000000001';
  const RECIPIENT = 'recipient@example.test';
  const CLIENT_NAME = 'Synthetic client';
  const VALID = { subject: '{{caseFileNumber}} - Masraf', body: `${BODY_MARKER}\n{{clientName}}\n{{items}}\n{{totalAmount}}\n{{dueDate}}\n{{officeIban}}` };
  // Konu ve gövdede karşılığı olmayan alan; aynı alan iki biçimde (boşluklu / boşluksuz) yinelenir.
  const BROKEN = { subject: `${VALID.subject} {{ikinci_alan}}`, body: `${VALID.body}\n{{bilinmeyen_alan}} {{ bilinmeyen_alan }}` };
  let db: PrismaClient, app: INestApplication;
  let tenantId: string, caseId: string, clientId: string, templateId: string, port: number;
  const ids: Record<string, string> = {};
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

  const post = (actor: string, path: string) => request(app.getHttpServer()).post(path).set('x-test-user-id', ids[actor]).send({});
  const send = (id: string) => post('REQUESTER', `/expense-requests/${id}/send-email`);
  const makeExpense = async (over: Record<string, unknown> = {}) => (await db.expenseRequest.create({ data: {
    tenantId, caseId, clientId, createdById: ids.REQUESTER, totalAmount: 1000, currency: 'TRY', gateType: 'NON_BLOCKING',
    requestItems: { create: { itemCode: 'TEBLIGAT', label: 'Tebligat gideri', suggestedAmount: 1000, finalAmount: 1000, sortOrder: 0 } },
    ...over,
  } as never })).id;
  const setTemplate = (content: { subject: string; body: string }, isActive = true) =>
    db.messageTemplate.update({ where: { id: templateId }, data: { ...content, isActive } });
  const row = (id: string) => db.expenseRequest.findUniqueOrThrow({ where: { id } });
  const audits = (id: string, action?: string) => db.expenseAuditLog.findMany({ where: { expenseRequestId: id, ...(action ? { action } : {}) }, orderBy: { createdAt: 'asc' } });
  /** Gönderimin bırakabileceği bütün yan etkiler: taşıyıcı çağrısı, bildirim satırı, iç onay işi, görev. */
  const sideEffects = async (id: string) => ({
    smtp: attempts,
    notifications: await db.clientNotification.count({ where: { tenantId } }),
    approvals: await db.officeApprovalRequest.count({ where: { tenantId, targetRef: id } }),
    tasks: await db.task.count({ where: { tenantId } }),
  });
  const UNRESOLVED_DETAILS = { via: 'dispatcher', outcome: 'delivery-not-confirmed', reason: 'TEMPLATE_FIELD_UNRESOLVED', unresolvedTokens: ['bilinmeyen_alan', 'ikinci_alan'] };
  const expectNoContentLeak = (value: unknown) => {
    const text = JSON.stringify(value);
    for (const secret of [BODY_MARKER, IBAN, RECIPIENT, CLIENT_NAME, 'Tebligat gideri']) expect(text).not.toContain(secret);
  };
  const expectNotSent = async (id: string, status = 'PENDING') => {
    const after = await row(id);
    expect({ status: after.status, sentAt: after.sentAt, sentVia: after.sentVia, notificationId: after.notificationId, reminderCount: after.reminderCount, renderedBody: after.renderedBody })
      .toEqual({ status, sentAt: null, sentVia: null, notificationId: null, reminderCount: 0, renderedBody: null });
    expect(await audits(id, 'EMAIL_SENT')).toHaveLength(0);
  };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url } } }); await db.$connect();
    port = await new Promise<number>(resolve => smtp.listen(0, '127.0.0.1', () => resolve((smtp.address() as net.AddressInfo).port)));
    tenantId = (await db.tenant.create({ data: { name: `f07p9-${suffix}`, slug: `f07p9-${suffix}` } })).id;
    const account = async (key: string, tckn: string, rank: string) => {
      const user = await db.user.create({ data: { tenantId, email: `${key}-${suffix}@example.test`, name: key, surname: 'f07p9', role: 'USER' } }); ids[key] = user.id;
      await db.lawyer.create({ data: { tenantId, userId: user.id, name: key, surname: 'f07p9', tckn, lawyerRank: rank as never } });
    };
    await account('REQUESTER', '10000000146', 'LAWYER');
    await account('APPROVER', '20000000046', 'PARTNER');
    clientId = (await db.client.create({ data: { tenantId, type: 'COMPANY', displayName: CLIENT_NAME, email: RECIPIENT } })).id;
    // Soru 17 (B): isteyen ve onaylayan müvekkili görür. Soru 51 (B): onayı APPROVER verir.
    for (const key of ['REQUESTER', 'APPROVER']) await grantClientFinance(db, tenantId, ids[key], clientId);
    await appointFinanceManager(db, tenantId, ids.APPROVER);
    await appointSecondFinanceApprover(db, tenantId, ids.REQUESTER);
    caseId = (await db.case.create({ data: { tenantId, fileNumber: `f07p9-${suffix}`, type: 'GENERAL_EXECUTION', clientId } })).id;
    await db.caseClient.create({ data: { caseId, clientId } });
    for (const key of ['REQUESTER', 'APPROVER']) {
      const lawyer = await db.lawyer.findUniqueOrThrow({ where: { userId: ids[key] } });
      await db.caseLawyer.create({ data: { caseId, lawyerId: lawyer.id } });
    }
    // F07 K1: masraf e-postası yalnız büronun kendi varsayılan hesabıyla gider.
    const { id: officeId } = await db.office.create({ data: { tenantId, name: 'Synthetic Office',
      bankAccounts: { create: { bankName: 'Synthetic Bank', branchName: 'Test', iban: IBAN, accountName: 'Synthetic Office', isDefault: true } } } });
    await db.lawyer.updateMany({ where: { tenantId }, data: { officeId } });
    templateId = (await db.messageTemplate.create({ data: { tenantId, code: 'EXPENSE_REQUEST', name: 'f07p9', category: 'EXPENSE_REQUEST', ...BROKEN } })).id;
    const prisma = db as unknown as PrismaService;
    const audit = new AuditService(prisma);
    const approval = new OfficeApprovalService(prisma, audit);
    const gate = new ExpenseSendApprovalService(prisma, approval, audit);
    const office = { getFullSmtpSettings: async () => ({ smtpHost: '127.0.0.1', smtpPort: port, smtpUser: 'fixture@example.test', smtpPass: 'disposable-only', smtpSecure: false }) };
    const transport = new ClientNotificationService(prisma, office as never, gate);
    // İkame YOK: dağıtıcı ve şablon servisi üretimdeki sınıflardır; şablon veritabanındaki satırdan okunur.
    const dispatcher = new NotificationDispatcherService(prisma, transport, new MessageTemplateService(prisma), gate);
    const notification = new ExpenseNotificationService(prisma, {} as never, { get: () => undefined } as never, dispatcher);
    const expenses = new ExpenseRequestService(prisma, {} as never, { calculateOpeningExpenses: () => [] } as never, notification, dispatcher, office as never, undefined, undefined,
      new WorkScopePermissionService(prisma, audit), approval, gate);
    const identity: CanActivate = { canActivate: async (ctx: ExecutionContext) => {
      const req = ctx.switchToHttp().getRequest(); const user = await db.user.findUnique({ where: { id: String(req.headers['x-test-user-id']) } });
      if (!user?.isActive) throw new UnauthorizedException(); req.user = user; return true;
    } };
    const module = await Test.createTestingModule({
      controllers: [ExpenseRequestController, OfficeApprovalController],
      providers: [
        { provide: ExpenseRequestService, useValue: expenses }, { provide: ExpenseNotificationService, useValue: notification },
        { provide: ExpenseGateService, useValue: {} }, { provide: ExpenseViewService, useValue: {} }, { provide: ExpenseCalculatorService, useValue: {} },
        { provide: AuditService, useValue: audit }, { provide: OfficeApprovalService, useValue: approval }, { provide: PrismaService, useValue: prisma },
      ],
    }).overrideGuard(JwtAuthGuard).useValue(identity).overrideGuard(AuthGuard('jwt')).useValue(identity)
      .overrideGuard(CpeRequiredGuard).useValue({ canActivate: () => true }).compile();
    app = module.createNestApplication(); app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.listen(0, '127.0.0.1');
  });
  beforeEach(async () => { await setTemplate(BROKEN); });
  afterAll(async () => {
    await app?.close(); sockets.forEach(socket => socket.destroy()); await new Promise<void>(resolve => smtp.close(() => resolve()));
    if (tenantId) {
      await db?.auditLog.deleteMany({ where: { tenantId } });
      await db?.taskHistoryEvent.deleteMany({ where: { tenantId } });
      await db?.tenant.deleteMany({ where: { id: tenantId } });
    }
    await db?.$disconnect();
  });

  it('gönderim engellenir: ayrı neden koduyla tek EMAIL_FAILED kaydı düşer (yalnız alan ADLARI); talep SENT olmaz, sayaç / bildirim / onay / görev / taşıyıcı çağrısı oluşmaz', async () => {
    const id = await makeExpense();
    const before = await sideEffects(id);
    const response = await send(id);

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({ success: false, reason: 'TEMPLATE_FIELD_UNRESOLVED', status: 'EMAIL_NOT_SENT', reasonCode: 'TEMPLATE_FIELD_UNRESOLVED', retryable: true });
    expect(response.body.message).toContain('karşılığı bulunmayan alan');
    expectNoContentLeak(response.body);

    const failed = await audits(id);
    expect(failed.map(a => [a.action, a.userId])).toEqual([['EMAIL_FAILED', ids.REQUESTER]]);
    // Tam eşitlik: kayıtta neden + alan adları dışında hiçbir alan (gövde, konu, değer, ham hata metni) yoktur.
    expect(failed[0].details).toEqual(UNRESOLVED_DETAILS);
    expectNoContentLeak(failed);
    expectNoContentLeak(await db.auditLog.findMany({ where: { tenantId } }));

    await expectNotSent(id);
    expect(await sideEffects(id)).toEqual(before);
  });

  it('aynı çağrı yinelenirse yine engellenir: her deneme kendi kaydını bırakır, hiçbiri gönderim ya da onay işi üretmez', async () => {
    const id = await makeExpense();
    const before = await sideEffects(id);
    for (let i = 0; i < 2; i++) expect((await send(id)).body).toMatchObject({ success: false, reasonCode: 'TEMPLATE_FIELD_UNRESOLVED' });
    expect((await audits(id)).map(a => [a.action, a.details])).toEqual([['EMAIL_FAILED', UNRESOLVED_DETAILS], ['EMAIL_FAILED', UNRESOLVED_DETAILS]]);
    await expectNotSent(id);
    expect(await sideEffects(id)).toEqual(before);
  });

  it('açılış talebinde dosya ekranının okuduğu son deneme sonucu aynı kodu taşır (GET opening-status)', async () => {
    const id = await makeExpense({ stageCode: 'OPENING' });
    expect((await send(id)).body).toMatchObject({ success: false, reasonCode: 'TEMPLATE_FIELD_UNRESOLVED' });
    const status = await request(app.getHttpServer()).get(`/expense-requests/case/${caseId}/opening-status`).set('x-test-user-id', ids.REQUESTER);
    expect(status.status).toBe(200);
    expect(status.body.openingRequestEmail).toMatchObject({ status: 'NOT_SENT', reasonCode: 'TEMPLATE_FIELD_UNRESOLVED' });
    expect(status.body.openingRequestEmail.message).toContain('karşılığı bulunmayan alan');
    expectNoContentLeak(status.body);
    await db.expenseRequest.update({ where: { id }, data: { status: 'CANCELLED' } });
  });

  it('eksik (pasif) şablon ayrı kodla kalır: TEMPLATE_MISSING, alan adı listesi yazılmaz', async () => {
    await setTemplate(BROKEN, false);
    const id = await makeExpense();
    const before = await sideEffects(id);
    expect((await send(id)).body).toMatchObject({ success: false, reasonCode: 'TEMPLATE_MISSING', retryable: true });
    expect((await audits(id)).map(a => [a.action, a.details])).toEqual([['EMAIL_FAILED', { via: 'dispatcher', outcome: 'delivery-not-confirmed', reason: 'TEMPLATE_MISSING' }]]);
    await expectNotSent(id);
    expect(await sideEffects(id)).toEqual(before);
  });

  it('onaydan SONRA şablona bilinmeyen alan eklenirse onaylı içerik de gönderilmez; şablon düzeltilince aynı talep gönderilir', async () => {
    await setTemplate(VALID);
    const id = await makeExpense();
    const asked = await send(id);
    expect([asked.status, asked.body.approvalRequired]).toEqual([201, true]);
    expect((await post('APPROVER', `/office-approvals/${asked.body.approvalRequestId}/approve`)).status).toBe(201);

    await setTemplate(BROKEN);
    const before = await sideEffects(id);
    expect((await send(id)).body).toMatchObject({ success: false, reasonCode: 'TEMPLATE_FIELD_UNRESOLVED' });
    expect((await audits(id, 'EMAIL_FAILED')).map(a => a.details)).toEqual([UNRESOLVED_DETAILS]);
    await expectNotSent(id);
    expect(await sideEffects(id)).toEqual(before);

    // Engelin tek nedeni şablon alanıdır: alan kaldırılınca onaylı içerik gerçek yoldan gider (yerel SMTP bir ileti alır).
    await setTemplate(VALID);
    const sent = await send(id);
    expect(sent.body).toMatchObject({ success: true, newlySent: true, status: 'EMAIL_ACCEPTED' });
    expect(attempts).toBe(before.smtp + 1);
    const after = await row(id);
    expect([after.status, after.notificationId]).toEqual(['SENT', sent.body.notificationId]);
    expect((await audits(id)).map(a => a.action)).toEqual(['EMAIL_FAILED', 'EMAIL_SENT']);
  });
});
