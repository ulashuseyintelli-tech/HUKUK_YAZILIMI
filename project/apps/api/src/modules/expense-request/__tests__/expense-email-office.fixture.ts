import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import type { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import type { PrismaService } from '../../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { CaseBalanceService } from '../../case-balance/case-balance.service';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { ClientNotificationService } from '../../client-notification/client-notification.service';
import { ExpenseSendApprovalService } from '../../client-notification/expense-send-approval.service';
import { ExpenseSendClosureController } from '../../client-notification/expense-send-closure.controller';
import { ExpenseSendClosureService } from '../../client-notification/expense-send-closure.service';
import { NotificationDispatcherService } from '../../client-notification/notification-dispatcher.service';
import { MessageTemplateService } from '../../message-template/message-template.service';
import { appointFinanceManager, appointSecondFinanceApprover, grantClientFinance } from '../../../../test/finance-access';
import { startScriptedSmtpServer } from '../../notification/__tests__/scripted-smtp-server.fixture';
import { OfficeApprovalController } from '../../office-approval/office-approval.controller';
import { OfficeApprovalService } from '../../office-approval/office-approval.service';
import { CpeRequiredGuard } from '../../policy-engine';
import { WorkScopePermissionService } from '../../work-scope-permission/work-scope-permission.service';
import { ExpenseCalculatorService } from '../expense-calculator.service';
import { ExpenseGateService } from '../expense-gate.service';
import { ExpenseNotificationService } from '../expense-notification.service';
import { ExpenseRequestController } from '../expense-request.controller';
import { ExpenseRequestService } from '../expense-request.service';
import { ExpenseViewService } from '../expense-view.service';

/** Sağlama basamakları tutan sentetik kimlik numaraları: onaycı ayrılığı kişi düzeyinde denetlendiği için gerekir. */
const TCKN = { requester: '10000000146', approver: '20000000046', outsider: '30000000014' } as const;

/** Kurulu bürolarda bulunan varsayılan hatırlatma metninin alanları; para birimi şablonda sabit "TL" yazılıdır. */
const REMINDER_TEMPLATE = 'Sayın {{clientName}},\n\n{{executionFileNumber}} sayılı dosya için masraf henüz karşılanmadı.\n\nToplam Tutar: {{totalAmount}} TL\nSon Ödeme Tarihi: {{dueDate}}\n\nÖdeme Bilgileri:\n{{officeIban}}\n\n{{officeName}}';

export interface BankAccountSeed {
  bankName: string;
  branchName?: string;
  iban: string;
  accountName?: string;
  isDefault?: boolean;
}

export interface ExpenseEmailOffice {
  tenantId: string;
  officeId: string;
  clientId: string;
  caseId: string;
  /** Dosyaya bağlı, gönderimi isteyen avukat. */
  requesterId: string;
  /** Dosyaya bağlı, bağımsız onaycı ortak. */
  approverId: string;
  /** Aynı büroda ama dosyaya bağlı olmayan avukat. */
  outsiderId: string;
}

/**
 * Yalnız testlerde: masraf e-postasının GERÇEK hattı. HTTP denetleyici → ExpenseRequestService →
 * ExpenseNotificationService → dağıtıcı → 3a iç onayı → taşıma; veriler gerçek PostgreSQL'e yazılır, e-posta yalnız
 * 127.0.0.1 üzerindeki sahte SMTP sunucusuna gider. Kimlik doğrulama ve ilgisiz CPE kararı ikame edilir.
 * Bütün kayıtlar sentetiktir.
 */
export async function startExpenseEmailWorld(db: PrismaClient) {
  const smtp = await startScriptedSmtpServer();
  /** Genel ortam ayarları (`ConfigService`); büroya ait değildir. */
  const config: Record<string, string | undefined> = {};
  const tenants: string[] = [];
  /** `whileReadingSettings`: büronun SMTP ayarı okunurken bir kez çalışır (ilk denetimlerden sonra, onayın yürütmeye alınmasından önce). */
  const route: { smtpPort: number; whileReadingSettings?: () => Promise<unknown> } = { smtpPort: smtp.port };

  const prisma = db as unknown as PrismaService;
  const audit = new AuditService(prisma);
  const approval = new OfficeApprovalService(prisma, audit);
  const gate = new ExpenseSendApprovalService(prisma, approval, audit);
  const officeStub = {
    getFullSmtpSettings: async () => {
      const work = route.whileReadingSettings;
      route.whileReadingSettings = undefined;
      await work?.();
      return { smtpHost: '127.0.0.1', smtpPort: route.smtpPort, smtpUser: 'sentetik', smtpPass: 'sentetik', smtpSecure: false };
    },
  };
  const transport = new ClientNotificationService(prisma, officeStub as never, gate);
  const dispatcher = new NotificationDispatcherService(prisma, transport, new MessageTemplateService(prisma), gate);
  const notification = new ExpenseNotificationService(prisma, {} as never, { get: (key: string) => config[key] } as never, dispatcher);
  // Sentetik tarife: paket sınamalarının önerileri (615,40 / 0,10) bu tarifenin tutarlarıdır
  const tariff = { fixedFees: { application_fee: { amount: 615.4 } }, rateFees: {}, postage: { NORMAL: { amount: 0.1 } } };
  const calculator = new ExpenseCalculatorService({ getActiveSharedTariff: () => tariff, getTariff: () => tariff } as never);
  const expenses = new ExpenseRequestService(prisma, new CaseBalanceService(prisma), calculator, notification, dispatcher, officeStub as never,
    undefined, undefined, new WorkScopePermissionService(prisma, audit), approval, gate);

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
    controllers: [ExpenseRequestController, OfficeApprovalController, ExpenseSendClosureController],
    providers: [
      { provide: ExpenseRequestService, useValue: expenses }, { provide: ExpenseNotificationService, useValue: notification },
      { provide: ExpenseGateService, useValue: {} }, { provide: ExpenseViewService, useValue: {} }, { provide: ExpenseCalculatorService, useValue: {} },
      { provide: AuditService, useValue: audit }, { provide: OfficeApprovalService, useValue: approval },
      { provide: ExpenseSendClosureService, useValue: new ExpenseSendClosureService(prisma) },
    ],
  }).overrideGuard(JwtAuthGuard).useValue(identity).overrideGuard(AuthGuard('jwt')).useValue(identity)
    .overrideGuard(CpeRequiredGuard).useValue({ canActivate: () => true }).compile();
  const app: INestApplication = moduleRef.createNestApplication();
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  await app.listen(0, '127.0.0.1');

  const post = (actorId: string, path: string, body: object = {}) => request(app.getHttpServer()).post(path).set('x-test-user-id', actorId).send(body);
  const get = (actorId: string, path: string) => request(app.getHttpServer()).get(path).set('x-test-user-id', actorId);

  const world = {
    db, smtp, config, route, expenses, transport, dispatcher, gate, post, get,

    /** `reminderTemplateBody: null` → büroda masraf hatırlatma şablonu yoktur. */
    async createOffice(options: { bankAccounts?: BankAccountSeed[]; templateBody?: string; reminderTemplateBody?: string | null } = {}): Promise<ExpenseEmailOffice> {
      const sfx = randomUUID().slice(0, 8);
      const tenantId = (await db.tenant.create({ data: { name: `r03c-${sfx}`, slug: `r03c-${sfx}` } })).id;
      tenants.push(tenantId);
      const officeId = (await db.office.create({
        data: { tenantId, name: `Sentetik Büro ${sfx}`, bankAccounts: { create: options.bankAccounts ?? [] } },
      })).id;
      const clientId = (await db.client.create({
        data: { tenantId, type: 'COMPANY', displayName: 'Sentetik Müvekkil', email: 'muvekkil@test.invalid' },
      })).id;
      const caseId = (await db.case.create({ data: { tenantId, fileNumber: `R03C-${sfx}`, type: 'GENERAL_EXECUTION', clientId } })).id;
      await db.caseClient.create({ data: { caseId, clientId } });
      const lawyer = async (key: keyof typeof TCKN, rank: 'LAWYER' | 'PARTNER', onCase: boolean) => {
        const user = await db.user.create({ data: { tenantId, email: `${key}-${sfx}@test.invalid`, name: key, surname: 'Sentetik', role: 'USER' } });
        const card = await db.lawyer.create({ data: { tenantId, officeId, userId: user.id, name: key, surname: 'Sentetik', tckn: TCKN[key], lawyerRank: rank } });
        if (onCase) await db.caseLawyer.create({ data: { caseId, lawyerId: card.id } });
        return user.id;
      };
      const requesterId = await lawyer('requester', 'LAWYER', true);
      const approverId = await lawyer('approver', 'PARTNER', true);
      const outsiderId = await lawyer('outsider', 'LAWYER', false);
      await db.messageTemplate.create({
        data: {
          tenantId, code: 'EXPENSE_REQUEST', name: 'Masraf talebi', category: 'EXPENSE_REQUEST', subject: '{{caseFileNumber}} - Masraf',
          body: options.templateBody ?? '{{items}}\n{{totalAmount}}\n{{dueDate}}\nHesap sahibi: {{accountHolder}}\nIBAN: {{officeIban}}',
        },
      });
      if (options.reminderTemplateBody !== null) {
        await db.messageTemplate.create({
          data: {
            tenantId, code: 'EXPENSE_REMINDER', name: 'Masraf hatırlatma', category: 'EXPENSE_REMINDER',
            subject: '{{caseFileNumber}} - Masraf Hatırlatma', body: options.reminderTemplateBody ?? REMINDER_TEMPLATE,
          },
        });
      }
      return { tenantId, officeId, clientId, caseId, requesterId, approverId, outsiderId };
    },

    /**
     * Mali izinler (owner kararı 27.12.2026, soru 17-B / 51-B); test açıkça çağırır. Yalnız iki kişi bu büronun müvekkilini görür: gönderimi isteyen
     * mali yetki sahibi, bağımsız onaycı ikinci mali yetkilidir. Dosya dışındaki avukata izin YAZILMAZ.
     */
    async allowFinance<T extends ExpenseEmailOffice>(office: T): Promise<T> {
      for (const userId of [office.requesterId, office.approverId]) await grantClientFinance(db, office.tenantId, userId, office.clientId);
      await appointFinanceManager(db, office.tenantId, office.requesterId);
      await appointSecondFinanceApprover(db, office.tenantId, office.approverId);
      return office;
    },

    async createExpense(office: ExpenseEmailOffice, over: Record<string, unknown> = {}): Promise<string> {
      return (await db.expenseRequest.create({
        data: {
          tenantId: office.tenantId, caseId: office.caseId, clientId: office.clientId, createdById: office.requesterId,
          totalAmount: 1000, currency: 'TRY', gateType: 'NON_BLOCKING',
          requestItems: { create: { itemCode: 'TEBLIGAT', label: 'Tebligat gideri', suggestedAmount: 1000, finalAmount: 1000, sortOrder: 0 } },
          ...over,
        } as never,
      })).id;
    },

    send: (office: ExpenseEmailOffice, id: string, actorId = office.requesterId) => post(actorId, `/expense-requests/${id}/send-email`),
    remind: (office: ExpenseEmailOffice, id: string, actorId = office.requesterId) => post(actorId, `/expense-requests/${id}/send-reminder`),
    cancelExpense: (office: ExpenseEmailOffice, id: string) => post(office.approverId, `/expense-requests/${id}/cancel`, { reason: 'Sentetik iptal gerekçesi' }),
    pay: (office: ExpenseEmailOffice, id: string, amount: number) => post(office.approverId, `/expense-requests/${id}/payment`,
      { idempotencyKey: randomUUID(), amount, paymentDate: '2026-02-01T10:00:00.000Z', method: 'BANK_TRANSFER' }),
    /** Sonucu belirsiz gönderimlerin kapatma durumu ve kapatma (F07 K2). */
    sendClosure: (id: string, actorId: string) => get(actorId, `/expense-requests/${id}/send-closure`),
    closeSend: (id: string, body: object, actorId: string) => post(actorId, `/expense-requests/${id}/close-send`, body),

    async approve(office: ExpenseEmailOffice, approvalRequestId: string): Promise<void> {
      expect((await post(office.approverId, `/office-approvals/${approvalRequestId}/approve`)).status).toBe(201);
    },
    /** Onay Kutusu'ndaki karar uçları; `cancel` talep sahibinin geri çekmesidir, ötekiler onaycınındır. */
    decide: (office: ExpenseEmailOffice, approvalRequestId: string, action: 'approve' | 'reject' | 'request-revision' | 'cancel', body: object = {}) =>
      post(action === 'cancel' ? office.requesterId : office.approverId, `/office-approvals/${approvalRequestId}/${action}`, body),

    /** İç onayı ister ve bağımsız onaycıya onaylatır; henüz e-posta çıkmaz. */
    async requestAndApprove(office: ExpenseEmailOffice, id: string): Promise<string> {
      const asked = await world.send(office, id);
      expect(asked.body).toMatchObject({ approvalRequired: true, approvalStatus: 'PENDING_APPROVAL' });
      await world.approve(office, asked.body.approvalRequestId);
      return asked.body.approvalRequestId;
    },

    notifications: (id: string) => db.clientNotification.findMany({
      where: { dedupeKey: { contains: `:ExpenseRequest:${id}:` } }, orderBy: { createdAt: 'asc' },
      select: { status: true, errorMessage: true, dedupeKey: true },
    }),
    audits: (id: string) => db.expenseAuditLog.findMany({
      where: { expenseRequestId: id }, orderBy: { createdAt: 'asc' }, select: { action: true, details: true },
    }),
    approvals: (id: string) => db.officeApprovalRequest.findMany({
      where: { targetType: 'ExpenseRequest', targetRef: id }, orderBy: { createdAt: 'asc' }, select: { id: true, status: true, executionStatus: true },
    }),
    /** Talebin bütün onay kayıtlarının denetim izi (oluş sırasıyla). */
    approvalAudits: async (id: string) => db.auditLog.findMany({
      where: { entityType: 'OFFICE_APPROVAL', entityId: { in: (await world.approvals(id)).map(row => row.id) } },
      orderBy: { createdAt: 'asc' }, select: { action: true, entityId: true, userId: true, metadata: true },
    }),

    async close(): Promise<void> {
      await app.close();
      await smtp.close();
      await db.taskHistoryEvent.deleteMany({ where: { tenantId: { in: tenants } } });
      await db.auditLog.deleteMany({ where: { tenantId: { in: tenants } } });
      await db.permissionGrant.deleteMany({ where: { tenantId: { in: tenants } } });
      await db.clientIntakeLink.deleteMany({ where: { tenantId: { in: tenants } } });
      await db.tenant.deleteMany({ where: { id: { in: tenants } } });
    },
  };
  return world;
}

export type ExpenseEmailWorld = Awaited<ReturnType<typeof startExpenseEmailWorld>>;
