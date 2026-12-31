import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import * as nodemailer from 'nodemailer';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { addPostedPayable, createTenantWithUser, createClient, createCase, linkClient, cleanupTenant, type TenantFixture } from '../../../../test/client-currency-fixture';
import { PrismaService } from '@/prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { OfficeService } from '../../office/office.service';
import { OfficeApprovalService } from '../../office-approval/office-approval.service';
import { CaseBalanceService } from '../../interest-engine/orchestration/case-balance.service';
import { ClientNotificationService } from '../../client-notification/client-notification.service';
import { CLIENT_INACTIVE_REASON } from '../../client-notification/inactive-client';
import { NotificationDispatcherService } from '../../client-notification/notification-dispatcher.service';
import { MessageTemplateService } from '../../message-template/message-template.service';
import { ClientStatementController } from '../client-statement.controller';
import { ClientStatementNativeController } from '../client-statement-native.controller';
import { ClientStatementService } from '../client-statement.service';
import { ClientStatementPdfService } from '../client-statement-pdf.service';
import { ClientStatementNativeService } from '../client-statement-native.service';
import { ClientStatementNativeMonthlyService } from '../client-statement-native-monthly.service';
import { ClientStatementNotificationDeliveryAdapter } from '../client-statement-notification-delivery.adapter';
import { ClientStatementPrismaDeliveryLedgerAdapter } from '../client-statement-prisma-delivery-ledger.adapter';
import { runAndApprove } from './approved-monthly-run';
import { ClientStatementMonthlyDeliveryService, CLIENT_STATEMENT_DELIVERY_PORT, CLIENT_STATEMENT_DELIVERY_LEDGER_PORT } from '../client-statement-monthly-delivery.service';
import { resolvePreviousMonthPeriod } from '../client-statement-monthly-period';
import { grantClientFinance } from '../../../../test/finance-access';

/**
 * F10 S120 #14 / owner kararı 3 — ilişkisi sona ermiş (pasif) müvekkile mali bildirim gitmez: İLK aylık ekstre.
 *
 * Aynı koşuda baştan pasif müvekkil ile aynı verili aktif karşı örnek ölçülür; ardından üretim ile gönderim arasında pasifleşme
 * ve yeniden etkinleşme. Yalnız SMTP taşıyıcısı ve faiz hesabı taklittir; HTTP, PostgreSQL, ekstre üretimi, PDF, iki defter ve
 * yetki kuralı gerçektir. Bütün veri sentetiktir.
 */
jest.mock('nodemailer', () => ({ createTransport: jest.fn() }));
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Pasif müvekkil aylık ekstre testi atılabilir TEST_DATABASE_URL ister; SKIP kabul değildir');
const describeDb = url ? describe : describe.skip;

class DbIdentityGuard implements CanActivate {
  constructor(private readonly db: () => PrismaClient) {}
  async canActivate(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest();
    const actor = await this.db().user.findUnique({ where: { id: String(req.headers['x-test-user-id']) } });
    if (!actor?.isActive) throw new UnauthorizedException();
    req.user = actor;
    return true;
  }
}

describeDb('Pasif müvekkilin ilk aylık ekstresi (gerçek HTTP / atılabilir veritabanı / sahte SMTP)', () => {
  jest.setTimeout(180_000);
  let db: PrismaClient, app: INestApplication, tenant: TenantFixture, lawyerId: string;
  let monthly: ClientStatementMonthlyDeliveryService;
  let seq = 0;
  const suffix = randomUUID().slice(0, 8), mail = jest.fn();
  const FLAGS = ['CLIENT_STATEMENT_MONTHLY_DELIVERY', 'CLIENT_STATEMENT_NATIVE_CURRENCY_DELIVERY'] as const;
  const saved = FLAGS.map(key => process.env[key]);
  const smtp = { smtpHost: 'smtp.example.test', smtpUser: 'pasif@example.test', smtpPass: 'test-only' };
  const office = {
    getFullSmtpSettings: jest.fn(async () => smtp), getOfficeIdentity: jest.fn(async () => ({ name: 'CI Pasif' })),
    getSmtpSettings: async () => ({}), getSmsSettings: async () => ({}), getGreetingSettings: async () => ({}),
    getEscalationSettings: async () => ({}), getPoaExpirySettings: async () => ({ poaExpiryNotificationEnabled: false }),
  };

  beforeAll(async () => {
    for (const key of FLAGS) process.env[key] = 'false';
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    const audit = new AuditService(db as any);
    const module = await Test.createTestingModule({
      controllers: [ClientStatementController, ClientStatementNativeController],
      providers: [
        ClientStatementService, ClientStatementMonthlyDeliveryService, ClientStatementPdfService, ClientStatementNativeService,
        ClientStatementNativeMonthlyService, ClientStatementNotificationDeliveryAdapter, ClientStatementPrismaDeliveryLedgerAdapter,
        ClientNotificationService, NotificationDispatcherService, MessageTemplateService,
        { provide: PrismaService, useValue: db }, { provide: AuditService, useValue: audit },
        { provide: OfficeService, useValue: office }, { provide: OfficeApprovalService, useValue: new OfficeApprovalService(db as any, audit) },
        { provide: CaseBalanceService, useValue: { computeCaseBalance: jest.fn(async () => ({ currencyResults: [] })) } },
        { provide: CLIENT_STATEMENT_DELIVERY_PORT, useExisting: ClientStatementNotificationDeliveryAdapter },
        { provide: CLIENT_STATEMENT_DELIVERY_LEDGER_PORT, useExisting: ClientStatementPrismaDeliveryLedgerAdapter },
      ],
    }).overrideGuard(AuthGuard('jwt')).useValue(new DbIdentityGuard(() => db)).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.listen(0, '127.0.0.1');
    monthly = module.get(ClientStatementMonthlyDeliveryService);
    tenant = await createTenantWithUser(db, suffix, 'pasif');
    lawyerId = (await db.lawyer.create({ data: { tenantId: tenant.tenantId, userId: tenant.userId, name: 'CI', surname: 'Ortak', lawyerRank: 'PARTNER' } })).id;
    await db.messageTemplate.create({ data: { tenantId: tenant.tenantId, code: 'STATEMENT_READY', name: 'Pasif CI', category: 'STATEMENT_READY', channel: 'EMAIL',
      subject: '{{clientName}} — {{periodEnd}}', body: 'Ekstre {{closingBalance}} · {{lineCount}}' } });
  });
  beforeEach(() => {
    process.env.CLIENT_STATEMENT_MONTHLY_DELIVERY = 'true';
    process.env.CLIENT_STATEMENT_NATIVE_CURRENCY_DELIVERY = 'true';
    mail.mockReset().mockResolvedValue({ messageId: 'test-only' });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail: mail });
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    FLAGS.forEach((key, i) => { if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i]; });
    await app?.close();
    if (tenant) {
      // Dövizli set değişmez kayıttır (silinemez): sahibi pasife alınır, tek kullanımlık veritabanıyla gider.
      await db.client.updateMany({ where: { tenantId: tenant.tenantId }, data: { isActive: false } });
      await cleanupTenant(db, tenant.tenantId);
    }
    await db?.$disconnect();
  });

  const now = new Date();
  const period = resolvePreviousMonthPeriod(now);
  const inside = new Date(period.periodStart.getTime() + 10 * 86_400_000);
  const nextMonth = new Date(period.periodEnd.getTime() + 40 * 86_400_000);
  type Fixture = { clientId: string; email: string };

  /** Dönem içinde müvekkile ayrılmış tahsilatı olan, e-postalı müvekkil; `usd` verilirse dövizli belge setine düşer. */
  async function seed(isActive = true, usd = false): Promise<Fixture> {
    const n = ++seq, email = `pasif-${suffix}-${n}@example.test`;
    const clientId = await createClient(db, tenant.tenantId, `pasif-${suffix}-${n}`, email);
    await grantClientFinance(db, tenant.tenantId, tenant.userId, clientId); // soru 17-B: ekstreyi yöneten kişi bu müvekkilde mali izinlidir
    const caseId = await createCase(db, { ...tenant, clientId, fileNumber: `PSF-${suffix}-${n}`, currency: 'TRY' });
    const caseClientId = await linkClient(db, caseId, clientId, tenant.userId);
    await db.caseLawyer.create({ data: { caseId, lawyerId } });
    for (const currency of usd ? ['TRY', 'USD'] : ['TRY']) {
      await addPostedPayable(db, { ...tenant, caseId, caseClientId, amount: 1000, currency, postedAt: inside, key: `pasif-${suffix}-${n}-${currency}` });
    }
    if (!isActive) await setActive({ clientId }, false);
    return { clientId, email };
  }
  const setActive = (f: { clientId: string }, isActive: boolean) => db.client.update({ where: { id: f.clientId }, data: { isActive } });
  const mailsTo = (f: Fixture) => mail.mock.calls.filter(([message]) => message.to === f.email).length;
  /** S34 (A): koşu göndermez; onaya bıraktığı teslimi yetkili avukat onaylar (`run` ikisini birlikte yapar). */
  const run = (f: Fixture, at = now) => runAndApprove({ db, monthly, native: app.get(ClientStatementNativeMonthlyService), ...tenant }, f.clientId, at);
  const post = (path: string) => request(app.getHttpServer()).post(path).set('x-test-user-id', tenant.userId).send(path.endsWith('/run-now') ? {} : { confirmed: true });
  const makeDue = (f: Fixture) => db.clientStatementDeliveryLedger.updateMany({ where: { clientId: f.clientId, nextRetryAt: { not: null } }, data: { nextRetryAt: new Date(0) } });
  const makeNativeDue = (f: Fixture) => db.clientStatementNativeDelivery.updateMany({ where: { clientId: f.clientId, nextRetryAt: { not: null } }, data: { nextRetryAt: new Date(0) } });
  /** Müvekkil için oluşan bütün ekstre / set / teslim / bildirim / görev satırları ve bunların denetim kaydı. */
  async function records(f: Fixture) {
    const where = { tenantId: tenant.tenantId, clientId: f.clientId };
    const statements = await db.clientStatement.findMany({ where, select: { id: true, status: true, _count: { select: { lines: true } } } });
    const sets = await db.clientStatementNativeSet.findMany({ where, select: { id: true, status: true, memberCount: true } });
    return {
      statements, sets,
      ledgers: await db.clientStatementDeliveryLedger.findMany({ where, select: { status: true, attempts: true, lastError: true, periodKey: true } }),
      nativeDeliveries: await db.clientStatementNativeDelivery.findMany({ where, select: { status: true, attempts: true, lastError: true, periodKey: true } }),
      notifications: await db.clientNotification.findMany({ where, select: { status: true, errorMessage: true } }),
      tasks: await db.task.count({ where }),
      audits: await db.auditLog.count({ where: { tenantId: tenant.tenantId, entityId: { in: [f.clientId, ...statements.map(s => s.id), ...sets.map(s => s.id)] } } }),
    };
  }
  const NOTHING = { statements: [], sets: [], ledgers: [], nativeDeliveries: [], notifications: [], tasks: 0, audits: 0 };

  it('soru 17-B: büroda hiç kimsenin mali görme izni yokken de aylık koşu durmaz; ekstre üretilir ve onaya bırakılır', async () => {
    const f = await seed();
    await db.permissionGrant.deleteMany({ where: { tenantId: tenant.tenantId } });
    expect((await monthly.runMonthlyDelivery(now, { tenantId: tenant.tenantId, clientId: f.clientId })).targets).toMatchObject([{ outcome: 'SKIPPED_AWAITING_APPROVAL', statementSource: 'GENERATED' }]);
    expect(mailsTo(f)).toBe(0); // S34 (A): göndermek için o müvekkilde mali izinli avukatın onayı gerekir
  });

  describe('ilk aylık koşu: baştan pasif ile aktif karşı örnek', () => {
    it.each([['elle başlatılan', 'http'], ['zamanlanmış', 'cron']])('%s koşu: aktif müvekkilin ekstresi hazırlanıp onaya bırakılır, onayla bir kez gider; pasif müvekkil için hiçbir satır ve ileti oluşmaz', async (_ad, entry) => {
      const active = await seed(), passive = await seed(false), activeUsd = await seed(true, true), passiveUsd = await seed(false, true);
      const all = jest.spyOn(monthly, 'runMonthlyDelivery');

      if (entry === 'http') expect((await post('/client-statements/monthly-delivery/run-now')).status).toBe(201);
      else await monthly.handleMonthlyCron();

      const { targets } = await all.mock.results[0].value as Awaited<ReturnType<typeof monthly.runMonthlyDelivery>>;
      const outcome = (f: Fixture) => targets.filter(t => t.clientId === f.clientId).map(t => t.outcome);
      expect([active, activeUsd].map(outcome)).toEqual([['SKIPPED_AWAITING_APPROVAL'], ['SKIPPED_AWAITING_APPROVAL']]);
      expect(mail).not.toHaveBeenCalled();
      for (const f of [active, activeUsd]) expect(await run(f, new Date())).toMatchObject([{ outcome: 'DELIVERED' }]);
      expect([active, activeUsd].map(mailsTo)).toEqual([1, 1]);
      expect(await records(active)).toMatchObject({ statements: [{ status: 'ACTIVE', _count: { lines: 1 } }], sets: [], nativeDeliveries: [],
        ledgers: [{ status: 'SENT', attempts: 1, periodKey: period.periodKey }], notifications: [{ status: 'SENT' }] });
      expect(await records(activeUsd)).toMatchObject({ statements: [], sets: [{ status: 'ACTIVE', memberCount: 2 }], ledgers: [],
        nativeDeliveries: [{ status: 'SENT', attempts: 1, periodKey: period.periodKey }], notifications: [{ status: 'SENT' }] });

      // Pasif müvekkil koşu sonucunda da yer almaz: atlamanın kalıcı neden kaydı yoktur, satır sayısı sıfırdır.
      expect([passive, passiveUsd].map(outcome)).toEqual([[], []]);
      expect([passive, passiveUsd].map(mailsTo)).toEqual([0, 0]);
      expect(await records(passive)).toEqual(NOTHING);
      expect(await records(passiveUsd)).toEqual(NOTHING);
    });

    it('yeniden etkinleşen müvekkil aynı dönemin koşusunda ilk ekstresini bir kez alır', async () => {
      const f = await seed(false);
      expect(await run(f)).toEqual([]);
      await setActive(f, true);
      expect(await run(f)).toMatchObject([{ outcome: 'DELIVERED', statementSource: 'GENERATED' }]);
      expect(await run(f)).toMatchObject([{ outcome: 'RECONCILED' }]);
      expect(mailsTo(f)).toBe(1);
    });

    it('sonraki ay etkinleşen müvekkile pasif geçen dönem geriye dönük gönderilmez', async () => {
      const f = await seed(false);
      expect(await run(f)).toEqual([]);
      await setActive(f, true);
      await run(f, nextMonth);
      expect((await records(f)).ledgers.map(row => row.periodKey)).not.toContain(period.periodKey);
      expect(await db.clientStatement.count({ where: { clientId: f.clientId, periodStart: period.periodStart } })).toBe(0);
    });
  });

  describe('üretim ile gönderim arasında pasifleşme', () => {
    const statementIdOf = async (f: Fixture) => (await db.clientStatement.findFirstOrThrow({ where: { clientId: f.clientId } })).id;
    /** Pasifken ne koşu ne yetkilinin yeniden açması gönderir. */
    async function staysSilentWhilePassive(f: Fixture, sent = 0) {
      const before = await records(f);
      expect(await run(f)).toEqual([]);
      expect((await post(`/client-statements/${await statementIdOf(f)}/monthly-delivery/reopen`)).status).toBe(404);
      expect(await records(f)).toEqual(before);
      expect(mailsTo(f)).toBe(sent);
    }

    it('teslim rezervasyonundan önce: ekstre durur, teslim ve bildirim satırı oluşmaz; etkinleşince aynı ekstre bir kez gider', async () => {
      const f = await seed(), statements = app.get(ClientStatementService), real = statements.createClientLevel.bind(statements);
      jest.spyOn(statements, 'createClientLevel').mockImplementationOnce(async (...args) => {
        const created = await real(...args);
        await setActive(f, false);
        return created;
      });
      expect(await run(f)).toMatchObject([{ outcome: 'RECONCILIATION_REQUIRED', reason: 'delivery-evidence-unavailable' }]);
      expect(await records(f)).toMatchObject({ statements: [{ status: 'ACTIVE' }], ledgers: [], notifications: [] });
      await staysSilentWhilePassive(f);
      const id = await statementIdOf(f);
      await setActive(f, true);
      expect(await run(f)).toMatchObject([{ outcome: 'DELIVERED', statementSource: 'REUSED' }]);
      expect(await statementIdOf(f)).toBe(id);
      expect(mailsTo(f)).toBe(1);
    });

    it('rezervasyondan sonra, bildirim satırından önce: teslim başarısız olarak kapanır; etkinleşince yetkili bir kez açabilir', async () => {
      const f = await seed();
      office.getOfficeIdentity.mockImplementationOnce(async () => { await setActive(f, false); return { name: 'CI Pasif' }; });
      expect(await run(f)).toMatchObject([{ outcome: 'FAILED' }]);
      expect(await records(f)).toMatchObject({ ledgers: [{ status: 'FAILED', attempts: 1 }], notifications: [] });
      await staysSilentWhilePassive(f);
      await setActive(f, true);
      expect((await post(`/client-statements/${await statementIdOf(f)}/monthly-delivery/reopen`)).body.target).toMatchObject({ outcome: 'DELIVERED' });
      expect(mailsTo(f)).toBe(1);
    });

    it('bildirim satırı açıldıktan sonra: neden bildirim kaydında durur; etkinleşince aynı satırla bir kez gider', async () => {
      const f = await seed(), notifications = app.get(ClientNotificationService), real = notifications.claimNotificationSlot.bind(notifications);
      jest.spyOn(notifications, 'claimNotificationSlot').mockImplementationOnce(async (...args) => {
        const claimed = await real(...args);
        await setActive(f, false);
        return claimed;
      });
      expect(await run(f)).toMatchObject([{ outcome: 'FAILED' }]);
      expect(await records(f)).toMatchObject({ ledgers: [{ status: 'FAILED', attempts: 1 }], notifications: [{ status: 'FAILED', errorMessage: CLIENT_INACTIVE_REASON }] });
      await staysSilentWhilePassive(f);
      await setActive(f, true);
      await makeDue(f);
      expect(await run(f)).toMatchObject([{ outcome: 'DELIVERED' }]);
      expect(await records(f)).toMatchObject({ ledgers: [{ status: 'SENT', attempts: 2 }], notifications: [{ status: 'SENT' }] });
      expect(mailsTo(f)).toBe(1);
    });

    it('taşıyıcıdan hemen önce: ileti verilmez ve kayıt "sonucu belirsiz" kalmaz; etkinleşince bir kez gider', async () => {
      const f = await seed();
      office.getFullSmtpSettings.mockImplementationOnce(async () => { await setActive(f, false); return smtp; });
      expect(await run(f)).toMatchObject([{ outcome: 'FAILED' }]);
      expect(mailsTo(f)).toBe(0);
      expect(await records(f)).toMatchObject({ ledgers: [{ status: 'FAILED', attempts: 1 }], notifications: [{ status: 'FAILED', errorMessage: CLIENT_INACTIVE_REASON }] });
      await staysSilentWhilePassive(f);
      await setActive(f, true);
      await makeDue(f);
      expect(await run(f)).toMatchObject([{ outcome: 'DELIVERED' }]);
      expect(mailsTo(f)).toBe(1);
    });

    it('taşıyıcı iletiyi aldıktan sonra: teslim gönderildi olarak damgalanır; etkinleşince ikinci ileti gitmez', async () => {
      const f = await seed();
      mail.mockImplementationOnce(async () => { await setActive(f, false); return { messageId: 'test-only' }; });
      expect(await run(f)).toMatchObject([{ outcome: 'DELIVERED' }]);
      expect(await records(f)).toMatchObject({ ledgers: [{ status: 'SENT', attempts: 1 }], notifications: [{ status: 'SENT' }] });
      await staysSilentWhilePassive(f, 1);
      await setActive(f, true);
      expect(await run(f)).toMatchObject([{ outcome: 'RECONCILED' }]);
      expect(mailsTo(f)).toBe(1);
    });

    it('yetkilinin elle açtığı deneme sırasında pasifleşme de teslimi kapalı bırakır; etkinleşince yeniden açılabilir', async () => {
      const f = await seed(), off = async () => { await setActive(f, false); return { name: 'CI Pasif' }; };
      const reopen = async () => (await post(`/client-statements/${await statementIdOf(f)}/monthly-delivery/reopen`)).body.target;
      office.getOfficeIdentity.mockImplementationOnce(off);
      await run(f);
      await setActive(f, true);
      office.getOfficeIdentity.mockImplementationOnce(off);
      expect(await reopen()).toMatchObject({ outcome: 'FAILED' });
      expect(await records(f)).toMatchObject({ ledgers: [{ status: 'FAILED', attempts: 2 }], notifications: [] });
      await staysSilentWhilePassive(f);
      await setActive(f, true);
      expect(await reopen()).toMatchObject({ outcome: 'DELIVERED' });
      expect(mailsTo(f)).toBe(1);
    });
  });

  /** Teslim sırasında belge değişirse sonuç yine yazılır: eski belgenin PENDING satırı dönemin yeni ekstresini kilitlemez. */
  describe('teslim sırasında geçersiz kılınan / yenilenen ekstre', () => {
    const closeStatement = (f: Fixture, status: 'VOID' | 'SUPERSEDED') => status === 'VOID'
      ? db.clientStatement.updateMany({ where: { clientId: f.clientId, status: 'ACTIVE' }, data: { status } })
      : db.clientStatement.findFirstOrThrow({ where: { clientId: f.clientId, status: 'ACTIVE' } }).then(row => app.get(ClientStatementService)
        .supersede(tenant.tenantId, row.id, tenant.userId, { periodStart: row.periodStart.toISOString(), periodEnd: row.periodEnd.toISOString() }));

    it.each(['VOID', 'SUPERSEDED'] as const)('%s, taşıyıcıdan önce: eski teslim FAILED kapanır; yeni ekstrenin tükenen teslimini yetkili bir kez açabilir', async (status) => {
      const f = await seed();
      office.getFullSmtpSettings.mockImplementationOnce(async () => { await closeStatement(f, status); return smtp; });
      expect(await run(f)).toMatchObject([{ outcome: 'FAILED' }]);
      expect(mailsTo(f)).toBe(0);
      expect(await records(f)).toMatchObject({ ledgers: [{ status: 'FAILED', attempts: 1 }], notifications: [{ status: 'FAILED', errorMessage: 'statement-delivery-pre-send-denied' }] });

      mail.mockRejectedValue(Object.assign(new Error('sentetik ret'), { responseCode: 550 }));
      for (let i = 0; i < 3; i += 1) { await run(f); await makeDue(f); }
      const next = await db.clientStatement.findFirstOrThrow({ where: { clientId: f.clientId, status: 'ACTIVE' } });
      expect(await db.clientStatementDeliveryLedger.findFirstOrThrow({ where: { statementId: next.id } })).toMatchObject({ status: 'FAILED', attempts: 3 });
      mail.mockReset().mockResolvedValue({ messageId: 'test-only' });
      expect((await post(`/client-statements/${next.id}/monthly-delivery/reopen`)).body.target).toMatchObject({ outcome: 'DELIVERED' });
      expect(mailsTo(f)).toBe(1);
    });

    it.each([['kabul', 'SENT', 'DELIVERED'], ['belirsiz', 'PENDING', 'RECONCILIATION_REQUIRED']])('taşıyıcı çağrıldıktan sonra (%s): defter %s olur, "gönderilmedi" yazılmaz', async (_ad, ledger, outcome) => {
      const f = await seed();
      mail.mockImplementationOnce(async () => {
        await closeStatement(f, 'VOID');
        if (ledger === 'PENDING') throw new Error('sentetik belirsiz sonuç');
        return { messageId: 'test-only' };
      });
      expect(await run(f)).toMatchObject([{ outcome }]);
      expect(await records(f)).toMatchObject({ ledgers: [{ status: ledger, attempts: 1 }], notifications: [{ status: ledger }] });
      expect(mailsTo(f)).toBe(1);
    });
  });

  describe('dövizli belge seti: üretim ile gönderim arasında pasifleşme', () => {
    const setIdOf = async (f: Fixture) => (await db.clientStatementNativeSet.findFirstOrThrow({ where: { clientId: f.clientId } })).id;
    const reopen = async (f: Fixture) => post(`/client-statement-sets/${await setIdOf(f)}/monthly-delivery/reopen`);
    /** Gerçek çağrı tamamlandıktan sonra müvekkili bir kez pasife alır. */
    function deactivateAfter(target: any, method: string, f: Fixture) {
      const real = target[method].bind(target);
      jest.spyOn(target, method).mockImplementationOnce(async (...args: unknown[]) => {
        const result = await real(...args);
        await setActive(f, false);
        return result;
      });
    }
    /** SMTP ayarı okunurken: sendEmail'in etkinlik denetiminden sonra, taşıyıcıdan önce. */
    const beforeCarrier = (work: () => Promise<unknown>) => office.getFullSmtpSettings.mockImplementationOnce(async () => { await work(); return smtp; });
    async function staysSilentWhilePassive(f: Fixture, sent = 0) {
      const before = await records(f);
      expect(await run(f)).toEqual([]);
      expect((await reopen(f)).status).toBe(404);
      expect(await records(f)).toEqual(before);
      expect(mailsTo(f)).toBe(sent);
    }

    it('teslim rezervasyonundan önce: set durur, teslim ve bildirim satırı oluşmaz; etkinleşince aynı set bir kez gider', async () => {
      const f = await seed(true, true);
      deactivateAfter(app.get(ClientStatementNativeService), 'ensureMonthly', f);
      expect(await run(f)).toMatchObject([{ outcome: 'FAILED', reason: 'native-set-not-ready' }]);
      expect(await records(f)).toMatchObject({ sets: [{ status: 'ACTIVE' }], nativeDeliveries: [], notifications: [] });
      await staysSilentWhilePassive(f);
      const id = await setIdOf(f);
      await setActive(f, true);
      expect(await run(f)).toMatchObject([{ outcome: 'DELIVERED', statementSource: 'REUSED' }]);
      expect(await setIdOf(f)).toBe(id);
      expect(mailsTo(f)).toBe(1);
    });

    it.each([
      ['rezervasyondan sonra, bildirim satırından önce', () => app.get(MessageTemplateService), 'findByCode'],
      ['bildirim satırı açıldıktan sonra', () => app.get(ClientNotificationService), 'claimNotificationSlot'],
    ] as const)('%s: gitmez, nedeni bildirim kaydında durur; etkinleşince aynı satırla bir kez gider', async (_an, target, method) => {
      const f = await seed(true, true);
      deactivateAfter(target(), method, f);
      expect(await run(f)).toMatchObject([{ outcome: 'FAILED' }]);
      expect(await records(f)).toMatchObject({ statements: [], sets: [{ status: 'ACTIVE' }], nativeDeliveries: [{ status: 'FAILED', attempts: 1 }],
        notifications: [{ status: 'FAILED', errorMessage: CLIENT_INACTIVE_REASON }] });
      await staysSilentWhilePassive(f);
      await setActive(f, true);
      await makeNativeDue(f);
      expect(await run(f)).toMatchObject([{ outcome: 'DELIVERED' }]);
      expect(await records(f)).toMatchObject({ nativeDeliveries: [{ status: 'SENT', attempts: 2 }], notifications: [{ status: 'SENT' }] });
      expect(mailsTo(f)).toBe(1);
    });

    it('taşıyıcıdan hemen önce: ileti verilmez ve kayıt "sonucu belirsiz" kalmaz; etkinleşince bir kez gider', async () => {
      const f = await seed(true, true);
      beforeCarrier(() => setActive(f, false));
      expect(await run(f)).toMatchObject([{ outcome: 'FAILED' }]);
      expect(mailsTo(f)).toBe(0);
      expect(await records(f)).toMatchObject({ nativeDeliveries: [{ status: 'FAILED', attempts: 1 }],
        notifications: [{ status: 'FAILED', errorMessage: CLIENT_INACTIVE_REASON }] });
      await staysSilentWhilePassive(f);
      await setActive(f, true);
      await makeNativeDue(f);
      expect(await run(f)).toMatchObject([{ outcome: 'DELIVERED' }]);
      expect(mailsTo(f)).toBe(1);
    });

    it('taşıyıcıdan hemen önce alıcı adresi değişirse eski adrese gitmez', async () => {
      const f = await seed(true, true);
      beforeCarrier(() => db.client.update({ where: { id: f.clientId }, data: { email: `yeni-${f.email}` } }));
      expect(await run(f)).toMatchObject([{ outcome: 'FAILED' }]);
      expect(mail).not.toHaveBeenCalled();
      expect(await records(f)).toMatchObject({ nativeDeliveries: [{ status: 'FAILED' }], notifications: [{ status: 'FAILED', errorMessage: 'statement-delivery-pre-send-denied' }] });
    });

    it('taşıyıcı iletiyi aldıktan sonra: teslim gönderildi olarak damgalanır; etkinleşince ikinci ileti gitmez', async () => {
      const f = await seed(true, true);
      mail.mockImplementationOnce(async () => { await setActive(f, false); return { messageId: 'test-only' }; });
      expect(await run(f)).toMatchObject([{ outcome: 'DELIVERED' }]);
      expect(await records(f)).toMatchObject({ nativeDeliveries: [{ status: 'SENT', attempts: 1 }], notifications: [{ status: 'SENT' }] });
      await staysSilentWhilePassive(f, 1);
      await setActive(f, true);
      expect(await run(f)).toMatchObject([{ outcome: 'RECONCILED' }]);
      expect(mailsTo(f)).toBe(1);
    });

    it('yetkilinin elle açtığı deneme taşıyıcıdan hemen önce durur; etkinleşince yeniden açılabilir', async () => {
      const f = await seed(true, true);
      beforeCarrier(() => setActive(f, false));
      await run(f);
      await setActive(f, true);
      await db.clientStatementNativeDelivery.updateMany({ where: { clientId: f.clientId }, data: { nextRetryAt: null } });
      beforeCarrier(() => setActive(f, false));
      expect((await reopen(f)).body.target).toMatchObject({ outcome: 'FAILED' });
      expect(await records(f)).toMatchObject({ nativeDeliveries: [{ status: 'FAILED', attempts: 2 }], notifications: [{ status: 'FAILED' }] });
      await staysSilentWhilePassive(f);
      await setActive(f, true);
      expect((await reopen(f)).body.target).toMatchObject({ outcome: 'DELIVERED' });
      expect(mailsTo(f)).toBe(1);
    });
  });
});
