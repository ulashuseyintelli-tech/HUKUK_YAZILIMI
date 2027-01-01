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
import { ClientSettlementReadService } from '../../client-settlement/client-settlement-read.service';
import { appointFinanceManager, appointSecondFinanceApprover, grantClientFinance } from '../../../../test/finance-access';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('F07 R03 PR-3 send / reminder result requires disposable TEST_DATABASE_URL');
const dbDescribe = url ? describe : describe.skip;

/**
 * F07 R03 PR-3 (§3.6, §3.7, kabul 07 ve 08) — masraf gönderimi ve hatırlatmanın GERÇEK sonucu.
 *
 * Ölçülen katman: gerçek HTTP + controller + rol koruması + gerçek `ExpenseRequestService` / `ExpenseNotificationService`
 * + gerçek dağıtıcı, gerçek 3a iç onay kapısı (`ExpenseSendApprovalService`) ve gerçek taşıma (`ClientNotificationService`)
 * + tek kullanımlık PostgreSQL. E-posta yalnız bu testin açtığı yerel döngü (127.0.0.1) SMTP alıcısına gider; dışarıya
 * hiçbir ileti çıkmaz. Kimlik doğrulama test kimliğiyle, ilgisiz CPE kararı "izinli" ikamesiyle değiştirilir. Kısmi ödeme
 * ve "kalan yok" durumu, ölçülen katman hatırlatma olduğu için talep satırına doğrudan yazılır (ödeme komutu ayrı
 * testlerde ölçülür). Bütün kayıtlar sentetiktir.
 *
 * Yarış testinde sıra denetlenir: SMTP alıcısı ilk iletiyi yanıtlamadan tutar, bildirim satırının PENDING olduğu
 * veritabanından doğrulanır, ikinci istek o sırada gönderilir, sonra ilk ileti serbest bırakılır ve son durum okunur.
 */
dbDescribe('F07 R03 PR-3 — gönderim ve hatırlatma sonucu (HTTP + PostgreSQL + yerel SMTP)', () => {
  jest.setTimeout(180_000);
  const FLAG = 'OFFICE_EXPENSE_VIEW_SCOPE_ENABLED';
  const originalFlag = process.env[FLAG];
  let db: PrismaClient, app: INestApplication;
  let tenantId: string, otherTenantId: string, caseId: string, clientId: string, port: number;
  const ids: Record<string, string> = {};
  const suffix = randomUUID().slice(0, 8);
  const sockets = new Set<net.Socket>();
  /** F07 K1: masraf e-postası yalnız büronun kendi varsayılan hesabını okur; `false` büroyu varsayılan hesapsız bırakır. */
  const setDefaultAccount = (isDefault: boolean) => db.officeBankAccount.updateMany({ where: { office: { tenantId } }, data: { isDefault } });
  let smtpMode: 'accept' | 'reject' | 'uncertain' | 'hold' = 'accept';
  let attempts = 0;
  const held: Array<() => void> = [];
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
        if (data) {
          if (line === '.') {
            data = false; attempts++;
            if (smtpMode === 'uncertain') socket.destroy();
            else if (smtpMode === 'hold') held.push(() => reply('250 accepted'));
            else reply('250 accepted');
          }
        } else if (auth) { if (auth === 1) { auth = 2; reply('334 UGFzc3dvcmQ6'); } else { auth = 0; reply('235 authenticated'); } }
        else if (upper.startsWith('EHLO')) { socket.write('250-localhost\r\n250 AUTH PLAIN LOGIN\r\n'); }
        else if (upper.startsWith('AUTH PLAIN')) reply('235 authenticated');
        else if (upper.startsWith('AUTH LOGIN')) { auth = 1; reply('334 VXNlcm5hbWU6'); }
        else if (upper.startsWith('RCPT TO:') && smtpMode === 'reject') reply('550 rejected (isolated test)');
        else if (upper === 'DATA') { data = true; reply('354 send data'); }
        else if (upper === 'QUIT') { reply('221 bye'); socket.end(); }
        else reply('250 ok');
      }
    });
  });

  const post = (actor: string, path: string, body: object = {}) => request(app.getHttpServer()).post(path).set('x-test-user-id', ids[actor] ?? actor).send(body);
  const makeExpense = async (over: Record<string, unknown> = {}, withItem = true) => (await db.expenseRequest.create({ data: {
    tenantId, caseId, clientId, createdById: ids.REQUESTER, totalAmount: 1000, currency: 'TRY', gateType: 'NON_BLOCKING',
    ...(withItem ? { requestItems: { create: { itemCode: 'TEBLIGAT', label: 'Tebligat gideri', suggestedAmount: 1000, finalAmount: 1000, sortOrder: 0 } } } : {}),
    ...over,
  } as never })).id;
  const send = (id: string, actor = 'REQUESTER') => post(actor, `/expense-requests/${id}/send-email`);
  const remind = (id: string, actor = 'REQUESTER') => post(actor, `/expense-requests/${id}/send-reminder`);
  const approve = async (approvalId: string) => { expect((await post('APPROVER', `/office-approvals/${approvalId}/approve`)).status).toBe(201); };
  /** Gerçek ilk gönderim: iç onay istenir, bağımsız onaycı onaylar, aynı kullanıcı gönderir (yerel SMTP kabul eder). */
  const firstSend = async (id: string) => {
    const asked = await send(id); expect([asked.status, asked.body.approvalRequired]).toEqual([201, true]);
    await approve(asked.body.approvalRequestId);
    const sent = await send(id); expect([sent.status, sent.body.success]).toEqual([201, true]);
    return sent;
  };
  /** Hatırlatma içeriği için iç onay istenir ve onaylanır; gönderim çağrısı çağırana bırakılır. */
  const approveReminder = async (id: string) => {
    const asked = await remind(id); expect([asked.status, asked.body.approvalRequired]).toEqual([201, true]);
    await approve(asked.body.approvalRequestId);
  };
  const row = (id: string) => db.expenseRequest.findUniqueOrThrow({ where: { id } });
  const audits = async (id: string, action: string) => db.expenseAuditLog.findMany({ where: { expenseRequestId: id, action }, orderBy: { createdAt: 'asc' } });
  const reminderRows = (id: string) => db.clientNotification.findMany({ where: { tenantId, dedupeKey: { startsWith: `EXPENSE_REMINDER:ExpenseRequest:${id}:` } }, orderBy: { createdAt: 'asc' } });
  const approvals = (id: string) => db.officeApprovalRequest.count({ where: { tenantId, targetRef: id } });
  const tasks = () => db.task.count({ where: { tenantId } });
  const until = async (check: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 400; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 25)); }
    throw new Error('beklenen durum oluşmadı');
  };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url } } }); await db.$connect();
    port = await new Promise<number>(resolve => smtp.listen(0, '127.0.0.1', () => resolve((smtp.address() as net.AddressInfo).port)));
    tenantId = (await db.tenant.create({ data: { name: `f07p3-${suffix}`, slug: `f07p3-${suffix}` } })).id;
    otherTenantId = (await db.tenant.create({ data: { name: `f07p3-other-${suffix}`, slug: `f07p3-other-${suffix}` } })).id;
    const account = async (key: string, role: 'ADMIN' | 'USER', tckn?: string, rank = 'LAWYER', tenant = tenantId) => {
      const user = await db.user.create({ data: { tenantId: tenant, email: `${key}-${suffix}@example.test`, name: key, surname: 'f07p3', role } }); ids[key] = user.id;
      if (tckn) await db.lawyer.create({ data: { tenantId: tenant, userId: user.id, name: key, surname: 'f07p3', tckn, lawyerRank: rank as never } });
    };
    await account('REQUESTER', 'USER', '10000000146');
    await account('APPROVER', 'USER', '20000000046', 'PARTNER');
    await account('UNRELATED', 'USER', '30000000014');
    await account('ADMIN', 'ADMIN');
    await account('FOREIGN', 'USER', '40000000082', 'PARTNER', otherTenantId);
    clientId = (await db.client.create({ data: { tenantId, type: 'COMPANY', displayName: 'Synthetic client', email: 'recipient@example.test' } })).id;
    // Soru 17 (B): hesaplar müvekkili görür; ret yalnız dosya bağı, rol ya da büro kuralındandır. Soru 51 (B): onayı APPROVER verir.
    for (const key of ['REQUESTER', 'APPROVER', 'UNRELATED', 'ADMIN']) await grantClientFinance(db, tenantId, ids[key], clientId);
    await grantClientFinance(db, otherTenantId, ids.FOREIGN, clientId);
    await appointFinanceManager(db, tenantId, ids.APPROVER);
    await appointSecondFinanceApprover(db, tenantId, ids.REQUESTER);
    caseId = (await db.case.create({ data: { tenantId, fileNumber: `f07p3-${suffix}`, type: 'GENERAL_EXECUTION', clientId } })).id;
    await db.caseClient.create({ data: { caseId, clientId } });
    for (const key of ['REQUESTER', 'APPROVER']) {
      const lawyer = await db.lawyer.findUniqueOrThrow({ where: { userId: ids[key] } });
      await db.caseLawyer.create({ data: { caseId, lawyerId: lawyer.id } });
    }
    const { id: officeId } = await db.office.create({ data: { tenantId, name: 'Synthetic Office',
      bankAccounts: { create: { bankName: 'Synthetic Bank', branchName: 'Test', iban: 'TR000000000000000000000001', accountName: 'Synthetic Office', isDefault: true } } } });
    await db.messageTemplate.create({ data: { tenantId, code: 'EXPENSE_REQUEST', name: 'f07p3', category: 'EXPENSE_REQUEST', subject: '{{caseFileNumber}} - Masraf', body: '{{items}}\n{{totalAmount}}\n{{dueDate}}\n{{officeIban}}' } });
    // F07 K10: hatırlatma metni büronun şablonundan gelir; kurulu bürolardaki varsayılan metin "TL" etiketini sabit yazar.
    await db.messageTemplate.create({ data: { tenantId, code: 'EXPENSE_REMINDER', name: 'f07p3', category: 'EXPENSE_REMINDER', subject: '{{caseFileNumber}} - Masraf Hatırlatma', body: 'Toplam Tutar: {{totalAmount}} TL\n{{dueDate}}\n{{officeIban}}' } });
    await db.lawyer.updateMany({ where: { tenantId }, data: { officeId } });
    const prisma = db as unknown as PrismaService;
    const audit = new AuditService(prisma);
    const approval = new OfficeApprovalService(prisma, audit);
    const gate = new ExpenseSendApprovalService(prisma, approval, audit);
    const office = { getFullSmtpSettings: async () => ({ smtpHost: '127.0.0.1', smtpPort: port, smtpUser: 'fixture@example.test', smtpPass: 'disposable-only', smtpSecure: false }) };
    const transport = new ClientNotificationService(prisma, office as never, gate);
    const dispatcher = new NotificationDispatcherService(prisma, transport, new MessageTemplateService(prisma), gate);
    const notification = new ExpenseNotificationService(prisma, {} as never, { get: () => undefined } as never, dispatcher);
    const expenses = new ExpenseRequestService(prisma, {} as never, {} as never, notification, dispatcher, office as never, undefined, undefined,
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
  beforeEach(async () => {
    delete process.env[FLAG];
    smtpMode = 'accept';
    await setDefaultAccount(true);
  });
  afterEach(() => { while (held.length) held.shift()!(); });
  afterAll(async () => {
    if (originalFlag === undefined) delete process.env[FLAG]; else process.env[FLAG] = originalFlag;
    await app?.close(); sockets.forEach(socket => socket.destroy()); await new Promise<void>(resolve => smtp.close(() => resolve()));
    await db?.taskHistoryEvent.deleteMany({ where: { tenantId: { in: [tenantId, otherTenantId].filter(Boolean) } } });
    await db?.auditLog.deleteMany({ where: { tenantId: { in: [tenantId, otherTenantId].filter(Boolean) } } });
    await db?.tenant.deleteMany({ where: { id: { in: [tenantId, otherTenantId].filter(Boolean) } } }); await db?.$disconnect();
  });

  describe('kapsam ön denetimi: kapsam dışı kullanıcı hiçbir iz bırakamaz (kabul 08)', () => {
    const NOT_FOUND = { statusCode: 404, message: 'Masraf talebi bulunamadı', error: 'Not Found' };
    const untouched = async (id: string, call: () => Promise<{ status: number; body: unknown }>) => {
      const before = { audits: await db.expenseAuditLog.count({ where: { expenseRequestId: id } }), approvals: await approvals(id), attempts, notifications: await db.clientNotification.count({ where: { tenantId } }) };
      const response = await call();
      expect([response.status, response.body]).toEqual([404, NOT_FOUND]);
      expect({ audits: await db.expenseAuditLog.count({ where: { expenseRequestId: id } }), approvals: await approvals(id), attempts, notifications: await db.clientNotification.count({ where: { tenantId } }) }).toEqual(before);
    };

    it.each(['UNRELATED', 'ADMIN', 'FOREIGN'])('kalemsiz talebe gönderim: dosyaya bağlı olmayan %s 404 alır; EMAIL_FAILED kaydı ve neden üretilmez', async actor => {
      const id = await makeExpense({}, false);
      await untouched(id, () => send(id, actor));
    });

    it('ödeme hesabı geçersiz büroda gönderim: kapsam dışı kullanıcı 404 alır; kapı sonucu ona açıklanmaz', async () => {
      await setDefaultAccount(false);
      const id = await makeExpense();
      await untouched(id, () => send(id, 'UNRELATED'));
    });

    it.each(['UNRELATED', 'ADMIN', 'FOREIGN'])('hatırlatma: dosyaya bağlı olmayan %s 404 alır (müvekkilin e-postası olup olmadığı açıklanmaz)', async actor => {
      const id = await makeExpense();
      await db.client.update({ where: { id: clientId }, data: { email: null } });
      try { await untouched(id, () => remind(id, actor)); } finally { await db.client.update({ where: { id: clientId }, data: { email: 'recipient@example.test' } }); }
    });

    it('görünüm kapsamı bayrağı açıkken de kapsam dışı kullanıcı 404 alır; dosyaya bağlı kullanıcı akışına devam eder', async () => {
      process.env[FLAG] = 'true';
      const id = await makeExpense({}, false);
      await untouched(id, () => send(id, 'UNRELATED'));
      await untouched(id, () => remind(id, 'UNRELATED'));
      const own = await send(id);
      // F06 kalemsiz paket engeli korunur: kapsam içindeki kullanıcı gerçek nedeni ve denetim kaydını alır.
      expect([own.status, own.body.success, own.body.reasonCode]).toEqual([201, false, 'REQUEST_ITEMS_INVALID']);
      expect((await audits(id, 'EMAIL_FAILED')).map(a => a.userId)).toEqual([ids.REQUESTER]);
    });
  });

  describe('gönderim: yeni gönderim ile "Yeniden gönderilmedi" ayrımı (§3.6, kabul 07)', () => {
    it('ilk gönderim yeni başarıdır; aynı içerikle tekrar çağrı "Yeniden gönderilmedi" döner: SMTP, denetim, görev ve onay artmaz', async () => {
      const creationCount = () => db.taskHistoryEvent.count({
        where: { tenantId, eventType: 'CREATED', actorType: 'SYSTEM', authoritySource: 'SYSTEM_PRODUCER',
          details: { path: ['producer'], equals: 'EXPENSE_SENT_FOLLOWUP' } },
      });
      const eventsBefore = await creationCount();
      const id = await makeExpense(), before = attempts, tasksBefore = await tasks();
      const sent = await firstSend(id);
      expect(sent.body).toMatchObject({ success: true, newlySent: true, status: 'EMAIL_ACCEPTED', deliveryConfirmed: false });
      expect(attempts - before).toBe(1);
      const after = { approvals: await approvals(id), tasks: await tasks() };
      expect(await creationCount()).toBe(eventsBefore + 1);
      expect(after.tasks).toBe(tasksBefore + 1);
      for (let i = 0; i < 2; i++) {
        const again = await send(id);
        expect(again.status).toBe(201);
        expect(again.body).toMatchObject({ success: true, newlySent: false, status: 'EMAIL_ALREADY_SENT', resent: false, deliveryConfirmed: false });
        expect(again.body.message).toMatch(/^Yeniden gönderilmedi/);
        expect(again.body.notificationId).toBe(sent.body.notificationId);
      }
      expect(attempts - before).toBe(1);
      expect(await audits(id, 'EMAIL_SENT')).toHaveLength(1);
      expect(await audits(id, 'EMAIL_FAILED')).toHaveLength(0);
      expect(await creationCount()).toBe(eventsBefore + 1);
      expect({ approvals: await approvals(id), tasks: await tasks() }).toEqual(after);
      expect((await row(id)).status).toBe('SENT');
    });

    it.each(['OVERDUE', 'LAWYER_PAID'])('gönderim %s durumunu ezmez: e-posta gider, gönderim izi yazılır, durum aynı kalır; ilk gönderimin takip görevi yine açılır', async status => {
      const id = await makeExpense({ status }), before = attempts, tasksBefore = await tasks();
      const sent = await firstSend(id);
      expect(sent.body).toMatchObject({ success: true, newlySent: true });
      expect(attempts - before).toBe(1);
      // Durum korunması takip görevini düşürmez (durum korunmadan önce de bu taleplerde açılıyordu); tekrar çağrı ikinci görev açmaz.
      expect(await tasks()).toBe(tasksBefore + 1);
      expect((await send(id)).body).toMatchObject({ success: true, newlySent: false });
      expect(await tasks()).toBe(tasksBefore + 1);
      const after = await row(id);
      expect(after.status).toBe(status);
      expect(after.sentAt).toBeInstanceOf(Date);
      expect(after.notificationId).toBe(sent.body.notificationId);
      expect(await audits(id, 'EMAIL_SENT')).toHaveLength(1);
    });
  });

  describe('hatırlatma: gerçek ilk gönderim, kanonik kalan, para birimi ve sayaç (§3.7, kabul 07 ve 08)', () => {
    it('hiç gönderilmemiş talep: hatırlatma iç onay açmadan reddedilir — 409 EXPENSE_REMINDER_FIRST_SEND_REQUIRED (F07 EK-8)', async () => {
      const id = await makeExpense(), before = attempts;
      const refused = await remind(id);
      expect([refused.status, refused.body.code]).toEqual([409, 'EXPENSE_REMINDER_FIRST_SEND_REQUIRED']);
      expect([attempts, await approvals(id)]).toEqual([before, 0]);
      expect(await reminderRows(id)).toHaveLength(0);
      const after = await row(id);
      expect([after.status, after.reminderCount, after.lastReminderAt]).toEqual(['PENDING', 0, null]);
      expect(await audits(id, 'REMINDER_SENT')).toHaveLength(0);
    });

    it('hiç gönderilmemiş talep: önceden kalmış bekleyen hatırlatma onayı varken çağrı 409 alır; onay o çağrı sırasında verilse de e-posta çıkmaz', async () => {
      const id = await makeExpense(), before = attempts;
      // F07 EK-8 sonrası kanıtsız talepte hatırlatma onayı açılamaz; karardan önce açılmış kayıt geçici bir gönderim kanıtıyla kurulur.
      const evidence = await db.clientNotification.create({ data: { tenantId, clientId, caseId, channel: 'EMAIL', type: 'MASRAF_ISTEK', subject: 'Synthetic', body: 'Synthetic',
        status: 'SENT', sentById: ids.REQUESTER, dedupeKey: `EXPENSE_REQUEST:ExpenseRequest:${id}:synthetic` } });
      const asked = await remind(id); expect([asked.status, asked.body.approvalRequired]).toEqual([201, true]);
      await db.clientNotification.delete({ where: { id: evidence.id } });
      const approvalsBefore = await approvals(id);
      // Denetlenen sıra: onay, ilk gönderim denetiminden SONRA ve dağıtıcıdan ÖNCE (kalan hesabı sırasında) verilir.
      const original = ClientSettlementReadService.prototype.computeExpenseRemaining;
      const spy = jest.spyOn(ClientSettlementReadService.prototype, 'computeExpenseRemaining').mockImplementation(async function (this: ClientSettlementReadService, ...args: Parameters<typeof original>) {
        await approve(asked.body.approvalRequestId);
        return original.apply(this, args);
      });
      try {
        const refused = await remind(id);
        expect([refused.status, refused.body.code]).toEqual([409, 'EXPENSE_REMINDER_FIRST_SEND_REQUIRED']);
      } finally { spy.mockRestore(); }
      expect([attempts, await approvals(id)]).toEqual([before, approvalsBefore]);
      expect(await reminderRows(id)).toHaveLength(0);
      const after = await row(id);
      expect([after.status, after.sentAt, after.reminderCount, after.lastReminderAt]).toEqual(['PENDING', null, 0, null]);
      expect(await audits(id, 'REMINDER_SENT')).toHaveLength(0);
    });

    it('ilk gönderimi bekleyen onayda olan talep: hatırlatma 409 ile reddedilir, hatırlatma için ayrı onay açılmaz', async () => {
      const id = await makeExpense(), before = attempts;
      const asked = await send(id); expect(asked.body.approvalRequired).toBe(true);
      const approvalsBefore = await approvals(id);
      const refused = await remind(id);
      expect([refused.status, refused.body.code]).toEqual([409, 'EXPENSE_REMINDER_FIRST_SEND_REQUIRED']);
      expect([attempts, await approvals(id)]).toEqual([before, approvalsBefore]);
    });

    it('ilk gönderimi onaylanmış ama gönderilmemiş talep: hatırlatma 409 ile reddedilir, yeni onay açılmaz', async () => {
      const id = await makeExpense(), before = attempts;
      const asked = await send(id); await approve(asked.body.approvalRequestId);
      const approvalsBefore = await approvals(id);
      const refused = await remind(id);
      expect([refused.status, refused.body.code]).toEqual([409, 'EXPENSE_REMINDER_FIRST_SEND_REQUIRED']);
      expect([attempts, await approvals(id)]).toEqual([before, approvalsBefore]);
    });

    it('kısmi ödemede hatırlatma tutar yazmadan gider; durum PARTIAL kalır, sayaç bir kez artar; tekrar "Yeniden gönderilmedi"', async () => {
      const id = await makeExpense(); await firstSend(id);
      await db.expenseRequest.update({ where: { id }, data: { paidTotal: 400, status: 'PARTIAL' } });
      const before = attempts, tasksBefore = await tasks();
      await approveReminder(id);
      const sent = await remind(id);
      expect(sent.status).toBe(201);
      expect(sent.body).toMatchObject({ success: true, newlySent: true, status: 'EMAIL_ACCEPTED' });
      expect(attempts - before).toBe(1);
      const [notification] = await reminderRows(id);
      expect(notification.status).toBe('SENT');
      expect(notification.body).toContain('Tutar ve ayrıntılar için büromuzla iletişime geçebilirsiniz.');
      expect(notification.body).not.toMatch(/600,00|1\.000,00/);
      const after = await row(id);
      expect([after.status, after.reminderCount, after.paidTotal.toFixed(2)]).toEqual(['PARTIAL', 1, '400.00']);
      expect(after.lastReminderAt).toBeInstanceOf(Date);
      expect(await audits(id, 'REMINDER_SENT')).toHaveLength(1);

      const again = await remind(id);
      expect(again.status).toBe(201);
      expect(again.body).toMatchObject({ success: true, newlySent: false, status: 'EMAIL_ALREADY_SENT', resent: false });
      expect(again.body.message).toMatch(/^Yeniden gönderilmedi/);
      expect(attempts - before).toBe(1);
      expect((await row(id)).reminderCount).toBe(1);
      expect(await audits(id, 'REMINDER_SENT')).toHaveLength(1);
      expect(await reminderRows(id)).toHaveLength(1);
      expect(await tasks()).toBe(tasksBefore);
    });

    it('dövizli talepte de hatırlatmada tutar ve para birimi yazmaz; ödenmemiş talepte durum REMINDED olur', async () => {
      const id = await makeExpense({ currency: 'USD' }); await firstSend(id);
      await approveReminder(id);
      expect((await remind(id)).body).toMatchObject({ success: true, newlySent: true });
      const [notification] = await reminderRows(id);
      expect(notification.body).not.toMatch(/1\.000,00|USD|\bTL\b/);
      const after = await row(id);
      expect([after.status, after.reminderCount]).toEqual(['REMINDED', 1]);
    });

    it.each(['OVERDUE', 'LAWYER_PAID'])('hatırlatma %s durumunu ezmez; sayaç artar', async status => {
      const id = await makeExpense(); await firstSend(id);
      await db.expenseRequest.update({ where: { id }, data: { status: status as never } });
      await approveReminder(id);
      expect((await remind(id)).body).toMatchObject({ success: true, newlySent: true });
      const after = await row(id);
      expect([after.status, after.reminderCount]).toEqual([status, 1]);
      expect(await audits(id, 'REMINDER_SENT')).toHaveLength(1);
    });

    it('kalanı bulunmayan talep: 409 EXPENSE_REMINDER_NOTHING_DUE; onay açılmaz, e-posta gitmez', async () => {
      const id = await makeExpense(); await firstSend(id);
      await db.expenseRequest.update({ where: { id }, data: { paidTotal: 1000 } });
      const before = { attempts, approvals: await approvals(id) };
      const refused = await remind(id);
      expect([refused.status, refused.body.code]).toEqual([409, 'EXPENSE_REMINDER_NOTHING_DUE']);
      expect({ attempts, approvals: await approvals(id) }).toEqual(before);
      expect((await row(id)).reminderCount).toBe(0);
    });

    it('ilk gönderimin kapıları hatırlatmada da işler: ödeme hesabı geçersizse onay açılmaz, e-posta gitmez, neden denetime yazılır', async () => {
      const id = await makeExpense(); await firstSend(id);
      await setDefaultAccount(false);
      const before = { attempts, approvals: await approvals(id) };
      const refused = await remind(id);
      expect(refused.status).toBe(201);
      expect(refused.body).toMatchObject({ success: false, status: 'EMAIL_NOT_SENT', reasonCode: 'PAYMENT_ACCOUNT_MISSING' });
      expect(refused.body.message).toMatch(/^Hatırlatma gönderilmedi\. /);
      expect({ attempts, approvals: await approvals(id) }).toEqual(before);
      const failures = await audits(id, 'REMINDER_FAILED');
      expect(failures.map(a => (a.details as { outcome?: string }).outcome)).toEqual(['default-account-missing']);
      expect(failures[0].userId).toBe(ids.REQUESTER);
      // Açılış / pencere sonucu SON `EMAIL_*` kaydını okur: hatırlatma hatası o kaydı değiştirmez.
      expect(await audits(id, 'EMAIL_FAILED')).toHaveLength(0);
      expect((await row(id)).reminderCount).toBe(0);
    });

    it('alıcı ilk gönderimle aynı kuralla çözülür: yalnız birincil olmayan e-posta kişisi olan müvekkile hatırlatma 404 vermez', async () => {
      const id = await makeExpense(); await firstSend(id);
      await db.client.update({ where: { id: clientId }, data: { email: null } });
      const contact = await db.clientContact.create({ data: { clientId, type: 'EMAIL', value: 'secondary@example.test', isPrimary: false } as never });
      try {
        const asked = await remind(id);
        expect([asked.status, asked.body.approvalRequired]).toEqual([201, true]);
      } finally {
        await db.clientContact.delete({ where: { id: contact.id } });
        await db.client.update({ where: { id: clientId }, data: { email: 'recipient@example.test' } });
      }
    });

    it('SMTP reddi: gerçek neden döner ve REMINDER_FAILED yazılır, sayaç artmaz; sonraki çağrı tek yeniden deneme yapar', async () => {
      const id = await makeExpense(); await firstSend(id);
      await approveReminder(id);
      const before = attempts; smtpMode = 'reject';
      const failed = await remind(id);
      expect(failed.status).toBe(201);
      expect(failed.body).toMatchObject({ success: false, status: 'EMAIL_NOT_SENT', reasonCode: 'DELIVERY_REJECTED', retryable: true });
      expect((await row(id)).reminderCount).toBe(0);
      expect(await audits(id, 'REMINDER_SENT')).toHaveLength(0);
      const failures = await audits(id, 'REMINDER_FAILED');
      expect(failures.map(a => (a.details as { reason?: string }).reason)).toEqual(['DELIVERY_REJECTED']);
      expect(JSON.stringify(failures[0].details)).not.toMatch(/isolated test|SMTP|550[ :)]/); // sunucunun ham yanıtı kayda geçmez
      smtpMode = 'accept';
      expect((await remind(id)).body).toMatchObject({ success: true, newlySent: true });
      expect(attempts - before).toBe(1);
      const after = await row(id);
      expect([after.status, after.reminderCount]).toEqual(['REMINDED', 1]);
      expect(await reminderRows(id)).toHaveLength(1);
      expect(await audits(id, 'REMINDER_SENT')).toHaveLength(1);
    });

    it('SMTP yanıtsız (belirsiz sonuç): yeni gönderim yapılmaz, belirsiz kod döner, sayaç artmaz', async () => {
      const id = await makeExpense(); await firstSend(id);
      await approveReminder(id);
      smtpMode = 'uncertain';
      const first = await remind(id);
      expect(first.body).toMatchObject({ success: false, reasonCode: 'DELIVERY_UNCERTAIN', retryable: false });
      const afterAttempt = attempts;
      smtpMode = 'accept';
      const second = await remind(id);
      expect(second.body).toMatchObject({ success: false, reasonCode: 'DELIVERY_UNCERTAIN', retryable: false });
      expect(attempts).toBe(afterAttempt);
      expect((await reminderRows(id)).map(n => n.status)).toEqual(['PENDING']);
      const after = await row(id);
      expect([after.status, after.reminderCount]).toEqual(['SENT', 0]);
      expect(await audits(id, 'REMINDER_SENT')).toHaveLength(0);
    });

    it('yarış (denetlenen sıra): süren gönderim varken ikinci çağrı e-posta göndermez; sonuçta tek SMTP, tek sayaç, tek REMINDER_SENT', async () => {
      const id = await makeExpense(); await firstSend(id);
      await approveReminder(id);
      const before = attempts; smtpMode = 'hold';
      const inFlight = remind(id).then(response => response);
      await until(() => held.length === 1);
      expect((await reminderRows(id)).map(n => n.status)).toEqual(['PENDING']);
      const concurrent = await remind(id);
      expect(concurrent.body).toMatchObject({ success: false, reasonCode: 'DELIVERY_UNCERTAIN' });
      expect(attempts - before).toBe(1);
      expect((await row(id)).reminderCount).toBe(0);
      smtpMode = 'accept'; held.shift()!();
      expect((await inFlight).body).toMatchObject({ success: true, newlySent: true });
      const later = await remind(id);
      expect(later.body).toMatchObject({ success: true, newlySent: false, status: 'EMAIL_ALREADY_SENT' });
      expect(attempts - before).toBe(1);
      expect((await row(id)).reminderCount).toBe(1);
      expect(await audits(id, 'REMINDER_SENT')).toHaveLength(1);
      expect((await reminderRows(id)).map(n => n.status)).toEqual(['SENT']);
    });
  });

  describe('S34 (A): gönderen ya da onaylayan, stajyer olmayan etkin bir avukat değilse mali ileti çıkmaz', () => {
    const approveAs = async (actor: string, approvalId: string) => expect((await post(actor, `/office-approvals/${approvalId}/approve`)).status).toBe(201);
    const ask = async (call: () => ReturnType<typeof post>) => {
      const asked = await call(); expect([asked.status, asked.body.approvalRequired]).toEqual([201, true]);
      return asked.body.approvalRequestId as string;
    };
    const refusedWithoutSend = async (call: () => ReturnType<typeof post>, approvalId: string) => {
      const before = attempts, refused = await call();
      expect([refused.status, refused.body.code]).toEqual([403, 'FINANCE_MESSAGE_LAWYER_REQUIRED']);
      expect(refused.body.message).toMatch(/gönderilmedi.*avukat/);
      expect(attempts).toBe(before);
      expect(await db.officeApprovalRequest.findUniqueOrThrow({ where: { id: approvalId } })).toMatchObject({ status: 'APPROVED', executionStatus: 'NOT_RUN' });
    };

    beforeAll(async () => {
      const user = (key: string) => db.user.create({ data: { tenantId, email: `${key}-${suffix}@example.test`, name: key, surname: 'f07p3', role: 'USER' } });
      ids.CLERK = (await user('CLERK')).id; ids.INTERN = (await user('INTERN')).id;
      const clerk = await db.staffMember.create({ data: { tenantId, userId: ids.CLERK, firstName: 'CLERK', lastName: 'f07p3', staffType: 'SEKRETER', tckn: '50000000050' } });
      await db.caseStaff.create({ data: { caseId, staffMemberId: clerk.id, roleOnCase: 'OPERATION', canView: true } });
      const intern = await db.lawyer.create({ data: { tenantId, userId: ids.INTERN, name: 'INTERN', surname: 'f07p3', tckn: '60000000028', lawyerRank: 'INTERN', canApproveOfficeActions: true } });
      await db.caseLawyer.create({ data: { caseId, lawyerId: intern.id } });
      for (const key of ['CLERK', 'INTERN']) await grantClientFinance(db, tenantId, ids[key], clientId);
    });
    afterEach(() => appointFinanceManager(db, tenantId, ids.APPROVER));

    it('ilk gönderim: katip isteyip stajyer onayladıysa katibin gönderimi 403 alır; aynı onayla avukat gönderir', async () => {
      await appointFinanceManager(db, tenantId, ids.INTERN);
      const id = await makeExpense(), approvalId = await ask(() => send(id, 'CLERK'));
      await approveAs('INTERN', approvalId);
      await refusedWithoutSend(() => send(id, 'CLERK'), approvalId);
      expect((await row(id)).status).toBe('PENDING');
      const before = attempts, sent = await send(id, 'REQUESTER');
      expect([sent.status, sent.body.success, attempts - before]).toEqual([201, true, 1]);
    });

    it('hatırlatma: katip isteyip stajyer onayladıysa katibin gönderimi 403 alır; aynı onayla avukat gönderir', async () => {
      const id = await makeExpense(); await firstSend(id);
      await appointFinanceManager(db, tenantId, ids.INTERN);
      const approvalId = await ask(() => remind(id, 'CLERK'));
      await approveAs('INTERN', approvalId);
      await refusedWithoutSend(() => remind(id, 'CLERK'), approvalId);
      expect((await row(id)).reminderCount).toBe(0);
      const before = attempts, sent = await remind(id, 'REQUESTER');
      expect([sent.status, sent.body.success, attempts - before]).toEqual([201, true, 1]);
    });

    it('avukat onayladıysa katibin ilk gönderimi ve hatırlatması gider', async () => {
      const id = await makeExpense(), before = attempts;
      for (const call of [() => send(id, 'CLERK'), () => remind(id, 'CLERK')]) {
        await approveAs('APPROVER', await ask(call));
        const sent = await call(); expect([sent.status, sent.body.success]).toEqual([201, true]);
      }
      expect(attempts - before).toBe(2);
    });

    it('onaylayan avukat gönderimden önce stajyere düşürülürse onayı yetmez', async () => {
      const id = await makeExpense(), approvalId = await ask(() => send(id, 'CLERK'));
      await approveAs('APPROVER', approvalId);
      await db.lawyer.update({ where: { userId: ids.APPROVER }, data: { lawyerRank: 'INTERN', canApproveOfficeActions: true } });
      try { await refusedWithoutSend(() => send(id, 'CLERK'), approvalId); }
      finally { await db.lawyer.update({ where: { userId: ids.APPROVER }, data: { lawyerRank: 'PARTNER', canApproveOfficeActions: false } }); }
    });
  });
});
