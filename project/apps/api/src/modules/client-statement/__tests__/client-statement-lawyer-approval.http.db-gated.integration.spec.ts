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
import { ClientStatementMonthlyDeliveryService, CLIENT_STATEMENT_DELIVERY_PORT, CLIENT_STATEMENT_DELIVERY_LEDGER_PORT } from '../client-statement-monthly-delivery.service';
import { resolvePreviousMonthPeriod } from '../client-statement-monthly-period';
import { grantClientFinance, revokeClientFinance } from '../../../../test/finance-access';

/**
 * S34 (A) — ekstre de avukat onayı olmadan çıkmaz. Aylık koşu (zamanlanmış ya da elle) ekstreyi üretir ve bekletir; ileti ancak yetkili avukat
 * o ekstreyi açıkça onaylayınca gider. Yalnız SMTP taşıyıcısı ve faiz hesabı taklittir; veri sentetiktir.
 */
jest.mock('nodemailer', () => ({ createTransport: jest.fn() }));
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Ekstre avukat onayı testi atılabilir TEST_DATABASE_URL ister; SKIP kabul değildir');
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

describeDb('S34 (A) — ekstre avukat onayı olmadan çıkmaz (gerçek HTTP / atılabilir veritabanı / sahte SMTP)', () => {
  jest.setTimeout(180_000);
  let db: PrismaClient, app: INestApplication, tenant: TenantFixture, lawyerId: string;
  let monthly: ClientStatementMonthlyDeliveryService;
  let seq = 0;
  const suffix = randomUUID().slice(0, 8), mail = jest.fn();
  const FLAGS = ['CLIENT_STATEMENT_MONTHLY_DELIVERY', 'CLIENT_STATEMENT_NATIVE_CURRENCY_DELIVERY'] as const;
  const saved = FLAGS.map(key => process.env[key]);
  const smtp = { smtpHost: 'smtp.example.test', smtpUser: 'onay@example.test', smtpPass: 'test-only' };
  const office = {
    getFullSmtpSettings: jest.fn(async () => smtp), getOfficeIdentity: jest.fn(async () => ({ name: 'CI Onay' })),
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
    tenant = await createTenantWithUser(db, suffix, 'onay');
    lawyerId = (await db.lawyer.create({ data: { tenantId: tenant.tenantId, userId: tenant.userId, name: 'CI', surname: 'Ortak', lawyerRank: 'PARTNER' } })).id;
    await db.messageTemplate.create({ data: { tenantId: tenant.tenantId, code: 'STATEMENT_READY', name: 'Onay CI', category: 'STATEMENT_READY', channel: 'EMAIL',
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
  async function seed(usd = false): Promise<Fixture> {
    const n = ++seq, email = `onay-${suffix}-${n}@example.test`;
    const clientId = await createClient(db, tenant.tenantId, `onay-${suffix}-${n}`, email);
    await grantClientFinance(db, tenant.tenantId, tenant.userId, clientId); // soru 17-B: ekstreyi yöneten kişi bu müvekkilde mali izinlidir
    const caseId = await createCase(db, { ...tenant, clientId, fileNumber: `ONY-${suffix}-${n}`, currency: 'TRY' });
    const caseClientId = await linkClient(db, caseId, clientId, tenant.userId);
    await db.caseLawyer.create({ data: { caseId, lawyerId } });
    for (const currency of usd ? ['TRY', 'USD'] : ['TRY']) {
      await addPostedPayable(db, { ...tenant, caseId, caseClientId, amount: 1000, currency, postedAt: inside, key: `onay-${suffix}-${n}-${currency}` });
    }
    return { clientId, email };
  }
  const mailsTo = (f: Fixture) => mail.mock.calls.filter(([message]) => message.to === f.email).length;
  const run = async (f: Fixture, at = new Date()) => (await monthly.runMonthlyDelivery(at, { tenantId: tenant.tenantId, clientId: f.clientId })).targets;
  const post = (path: string, body = {}, actor = tenant.userId) => request(app.getHttpServer()).post(path).set('x-test-user-id', actor).send(body);
  const ledgerOf = (f: Fixture) => db.clientStatementDeliveryLedger.findFirstOrThrow({ where: { clientId: f.clientId } });
  const nativeOf = (f: Fixture) => db.clientStatementNativeDelivery.findFirstOrThrow({ where: { clientId: f.clientId } });
  const AWAITING = { status: 'FAILED', attempts: 0, lastError: 'AWAITING_LAWYER_APPROVAL' };

  it.each([['elle başlatılan', 'http'], ['zamanlanmış', 'cron']])('%s koşu ekstreyi üretir, hiçbir ileti göndermez ve onaya bırakır', async (_ad, entry) => {
    const plain = await seed(), usd = await seed(true);
    if (entry === 'http') expect((await post('/client-statements/monthly-delivery/run-now')).status).toBe(201);
    else await monthly.handleMonthlyCron();
    expect([mailsTo(plain), mailsTo(usd)]).toEqual([0, 0]);
    expect([await ledgerOf(plain), await nativeOf(usd)]).toMatchObject([AWAITING, AWAITING]);
    expect(await db.clientNotification.count({ where: { clientId: { in: [plain.clientId, usd.clientId] } } })).toBe(0);
    // Yinelenen koşu ve sonraki ayın koşusu da göndermez; kayıt değişmez.
    expect((await run(plain)).map((target) => target.outcome)).toEqual(['SKIPPED_AWAITING_APPROVAL']);
    await run(plain, nextMonth); await run(usd, nextMonth);
    expect([mailsTo(plain), mailsTo(usd)]).toEqual([0, 0]);
  });

  it('yetkili avukat açık onayla gönderir: onaysız istek 400, onayla tek ileti ve denetimde onaylayan', async () => {
    const f = await seed(); await run(f);
    const { statementId } = await ledgerOf(f), path = `/client-statements/${statementId}/monthly-delivery`;
    for (const action of ['retry', 'reopen']) {
      const refused = await post(`${path}/${action}`);
      expect([action, refused.status, refused.body.code]).toEqual([action, 400, 'STATEMENT_APPROVAL_CONFIRMATION_REQUIRED']);
    }
    expect([mailsTo(f), await ledgerOf(f)]).toMatchObject([0, AWAITING]);
    const sent = await post(`${path}/reopen`, { confirmed: true });
    expect([sent.status, sent.body.target?.outcome, mailsTo(f)]).toEqual([201, 'DELIVERED', 1]);
    const audits = await db.auditLog.findMany({ where: { tenantId: tenant.tenantId, entityId: statementId, userId: tenant.userId, entityType: 'ClientStatement' } });
    expect(audits.map((row) => (row.newValues as { deliveryOutcome?: string }).deliveryOutcome)).toEqual(expect.arrayContaining(['REOPENED', 'SENT']));
    await post(`${path}/reopen`, { confirmed: true });
    expect(mailsTo(f)).toBe(1);
  });

  it('para birimi başına belge seti: aynı kural; onaysız istek 400, onayla tek ileti', async () => {
    const f = await seed(true); await run(f);
    const { setId } = await nativeOf(f), path = `/client-statement-sets/${setId}/monthly-delivery/retry`;
    const refused = await post(path);
    expect([refused.status, refused.body.code, mailsTo(f)]).toEqual([400, 'STATEMENT_APPROVAL_CONFIRMATION_REQUIRED', 0]);
    const sent = await post(path, { confirmed: true });
    expect([sent.status, sent.body.target?.outcome, mailsTo(f)]).toEqual([201, 'DELIVERED', 1]);
  });

  it('avukat olmayan yönetici onaylayamaz; koşuyu başlatmak da gönderme onayı değildir', async () => {
    const f = await seed(); await run(f);
    const clerk = await db.user.create({ data: { tenantId: tenant.tenantId, email: `yonetici-${suffix}@example.test`, name: 'CI', surname: 'Yonetici', role: 'ADMIN' } });
    await grantClientFinance(db, tenant.tenantId, clerk.id, f.clientId);
    const { statementId } = await ledgerOf(f);
    expect((await post(`/client-statements/${statementId}/monthly-delivery/reopen`, { confirmed: true }, clerk.id)).status).toBe(403);
    expect([mailsTo(f), await ledgerOf(f)]).toMatchObject([0, AWAITING]);
  });

  it.each([['rütbesi stajyer', { lawyerRank: 'INTERN' }], ['türü stajyer', { lawyerRank: 'PARTNER', role: 'INTERN' }]])('onay yetkisi verilmiş stajyer (%s) ekstreyi onaylayamaz; aynı ekstreyi avukat onaylar', async (_ad, kind) => {
    const f = await seed(), usd = await seed(true);
    await run(f); await run(usd);
    const intern = await db.user.create({ data: { tenantId: tenant.tenantId, email: `stajyer-${randomUUID().slice(0, 8)}@example.test`, name: 'CI', surname: 'Stajyer', role: 'USER' } });
    const card = await db.lawyer.create({ data: { tenantId: tenant.tenantId, userId: intern.id, name: 'CI', surname: 'Stajyer', canApproveOfficeActions: true, ...kind } as never });
    for (const { caseId } of await db.caseClient.findMany({ where: { clientId: { in: [f.clientId, usd.clientId] } } })) await db.caseLawyer.create({ data: { caseId, lawyerId: card.id } });
    await grantClientFinance(db, tenant.tenantId, intern.id, f.clientId);
    await grantClientFinance(db, tenant.tenantId, intern.id, usd.clientId);
    const base = [`/client-statements/${(await ledgerOf(f)).statementId}/monthly-delivery`, `/client-statement-sets/${(await nativeOf(usd)).setId}/monthly-delivery`];
    for (const path of base) for (const action of ['retry', 'reopen']) {
      const refused = await post(`${path}/${action}`, { confirmed: true }, intern.id);
      expect([path, action, refused.status, refused.body.code]).toEqual([path, action, 403, 'FINANCE_MESSAGE_LAWYER_REQUIRED']);
    }
    expect([mailsTo(f), mailsTo(usd), await ledgerOf(f), await nativeOf(usd)]).toMatchObject([0, 0, AWAITING, AWAITING]);
    for (const path of base) expect((await post(`${path}/reopen`, { confirmed: true })).body.target?.outcome).toBe('DELIVERED');
    expect([mailsTo(f), mailsTo(usd)]).toEqual([1, 1]);
  });

  it('mali izni ya da avukat yetkisi kalkan kişi gönderemez; onaylanıp gidemeyen ekstre yeniden onay ister', async () => {
    const f = await seed(), usd = await seed(true);
    await run(f); await run(usd);
    const paths = [`/client-statements/${(await ledgerOf(f)).statementId}/monthly-delivery/reopen`, `/client-statement-sets/${(await nativeOf(usd)).setId}/monthly-delivery/retry`];
    const refusedAll = async () => {
      for (const path of paths) expect([403, 404]).toContain((await post(path, { confirmed: true })).status);
      expect([mailsTo(f), mailsTo(usd), await ledgerOf(f), await nativeOf(usd)]).toMatchObject([0, 0, AWAITING, AWAITING]);
    };
    const clientIds = [f.clientId, usd.clientId];
    await revokeClientFinance(db, tenant.tenantId, tenant.userId, ...clientIds);
    await refusedAll();
    await grantClientFinance(db, tenant.tenantId, tenant.userId, ...clientIds);
    await db.lawyer.update({ where: { id: lawyerId }, data: { isActive: false } });
    try { await refusedAll(); } finally { await db.lawyer.update({ where: { id: lawyerId }, data: { isActive: true } }); }

    // Onaylandı ama posta sunucusu reddetti: zamanlanmış koşu eski onayla yeniden göndermez.
    mail.mockRejectedValueOnce(Object.assign(new Error('sentetik kesin ret'), { responseCode: 550 }));
    await post(paths[0], { confirmed: true });
    const tried = mailsTo(f);
    expect((await ledgerOf(f)).status).toBe('FAILED');
    await db.clientStatementDeliveryLedger.updateMany({ where: { clientId: f.clientId }, data: { nextRetryAt: new Date(0) } });
    await run(f); await run(f, nextMonth); await monthly.handleMonthlyCron();
    expect(mailsTo(f)).toBe(tried);
  });

  it('kuraldan önce denenip başarısız kalmış ya da gönderim kapalıyken bekletilmiş teslim de kendiliğinden gitmez', async () => {
    const failed = await seed(), held = await seed(true);
    await run(failed); await run(held);
    await db.clientStatementDeliveryLedger.updateMany({ where: { clientId: failed.clientId }, data: { attempts: 1, lastError: 'delivery-failed', nextRetryAt: new Date(0) } });
    await db.clientStatementNativeDelivery.updateMany({ where: { clientId: held.clientId }, data: { lastError: 'OUTBOUND_MESSAGING_DISABLED', nextRetryAt: new Date(0) } });
    for (const at of [new Date(), nextMonth]) { await run(failed, at); await run(held, at); }
    expect([mailsTo(failed), mailsTo(held)]).toEqual([0, 0]);
    expect((await ledgerOf(failed)).attempts).toBe(1);
  });
});
