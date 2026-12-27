import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import * as nodemailer from 'nodemailer';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { createTenantWithUser, createClient, createCase, linkClient, cleanupTenant, type TenantFixture } from '../../../../test/client-currency-fixture';
import { PrismaService } from '@/prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { OfficeService } from '../../office/office.service';
import { OfficeApprovalService } from '../../office-approval/office-approval.service';
import { CaseBalanceService } from '../../interest-engine/orchestration/case-balance.service';
import { ClientNotificationService } from '../../client-notification/client-notification.service';
import { NotificationDispatcherService } from '../../client-notification/notification-dispatcher.service';
import { MessageTemplateService } from '../../message-template/message-template.service';
import { ClientStatementController } from '../client-statement.controller';
import { ClientStatementService } from '../client-statement.service';
import { ClientStatementPdfService } from '../client-statement-pdf.service';
import { ClientStatementNotificationDeliveryAdapter } from '../client-statement-notification-delivery.adapter';
import { ClientStatementPrismaDeliveryLedgerAdapter } from '../client-statement-prisma-delivery-ledger.adapter';
import { ClientStatementMonthlyDeliveryService, CLIENT_STATEMENT_DELIVERY_PORT, CLIENT_STATEMENT_DELIVERY_LEDGER_PORT } from '../client-statement-monthly-delivery.service';
import { buildMonthlyStatementDedupeKey, resolvePreviousMonthPeriod } from '../client-statement-monthly-period';
import { grantClientFinance } from '../../../../test/finance-access';

/**
 * F07 K14 — "Gönderilemeyen aylık ekstreyi yetkili yeniden açabilsin mi" → (b) Yetkili yeniden açar.
 * Kabul: yalnız yetkili · denetim kaydı · otomatik tekrar yok · aynı döneme ikinci teslim oluşmaz.
 *
 * Yalnız SMTP taşıyıcısı taklittir; HTTP, PostgreSQL, iki defter (teslim + bildirim), yetki / kapsam kuralı,
 * şablon ve PDF üretimi gerçektir.
 */
jest.mock('nodemailer', () => ({ createTransport: jest.fn() }));
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('F07 K14 atılabilir TEST_DATABASE_URL ister; SKIP kabul değildir');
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

describeDb('F07 K14 — kapanan aylık ekstre teslimini yetkili yeniden açar (gerçek HTTP / atılabilir veritabanı)', () => {
  jest.setTimeout(180_000);
  let db: PrismaClient, app: INestApplication, tenant: TenantFixture, foreign: TenantFixture;
  let audit: AuditService, monthly: ClientStatementMonthlyDeliveryService, notifications: ClientNotificationService;
  let lawyerId: string;
  let seq = 0;
  const suffix = randomUUID().slice(0, 8);
  const mail = jest.fn();
  const saved = process.env.CLIENT_STATEMENT_MONTHLY_DELIVERY;
  const office = {
    getFullSmtpSettings: async () => ({ smtpHost: 'smtp.example.test', smtpUser: 'k14@example.test', smtpPass: 'test-only' }),
    getOfficeIdentity: jest.fn(async () => ({ name: 'CI K14' })), getSmtpSettings: async () => ({ smtpHost: 'smtp.example.test' }),
    getSmsSettings: async () => ({}), getGreetingSettings: async () => ({}), getEscalationSettings: async () => ({}),
    getPoaExpirySettings: async () => ({ poaExpiryNotificationEnabled: false }),
  };

  beforeAll(async () => {
    process.env.CLIENT_STATEMENT_MONTHLY_DELIVERY = 'false';
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    audit = new AuditService(db as any);
    const module = await Test.createTestingModule({
      controllers: [ClientStatementController],
      providers: [
        ClientStatementService, ClientStatementMonthlyDeliveryService, ClientStatementPdfService,
        ClientStatementNotificationDeliveryAdapter, ClientStatementPrismaDeliveryLedgerAdapter,
        ClientNotificationService, NotificationDispatcherService, MessageTemplateService,
        { provide: PrismaService, useValue: db }, { provide: AuditService, useValue: audit },
        { provide: OfficeService, useValue: office }, { provide: OfficeApprovalService, useValue: new OfficeApprovalService(db as any, audit) },
        { provide: CaseBalanceService, useValue: {} },
        { provide: CLIENT_STATEMENT_DELIVERY_PORT, useExisting: ClientStatementNotificationDeliveryAdapter },
        { provide: CLIENT_STATEMENT_DELIVERY_LEDGER_PORT, useExisting: ClientStatementPrismaDeliveryLedgerAdapter },
      ],
    }).overrideGuard(AuthGuard('jwt')).useValue(new DbIdentityGuard(() => db)).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    // Dinlemeyen sunucuda supertest ilk yanıttan sonra sunucuyu kapatır; eşzamanlı öteki istekler Linux'ta ECONNRESET alır.
    await app.listen(0, '127.0.0.1');
    monthly = module.get(ClientStatementMonthlyDeliveryService);
    notifications = module.get(ClientNotificationService);
    tenant = await createTenantWithUser(db, suffix, 'k14');
    foreign = await createTenantWithUser(db, suffix, 'k14foreign');
    lawyerId = (await db.lawyer.create({ data: { tenantId: tenant.tenantId, userId: tenant.userId, name: 'CI', surname: 'Ortak', lawyerRank: 'PARTNER' } })).id;
    await db.messageTemplate.create({ data: { tenantId: tenant.tenantId, code: 'STATEMENT_READY', name: 'K14 CI', category: 'STATEMENT_READY', channel: 'EMAIL',
      subject: '{{clientName}} — {{periodEnd}}', body: 'Ekstre {{closingBalance}} · {{lineCount}}' } });
  });
  beforeEach(() => {
    process.env.CLIENT_STATEMENT_MONTHLY_DELIVERY = 'true';
    mail.mockReset().mockResolvedValue({ messageId: 'test-only' });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail: mail });
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    if (saved === undefined) delete process.env.CLIENT_STATEMENT_MONTHLY_DELIVERY; else process.env.CLIENT_STATEMENT_MONTHLY_DELIVERY = saved;
    await app?.close();
    for (const t of [tenant, foreign]) if (t) await cleanupTenant(db, t.tenantId);
    await db?.$disconnect();
  });

  const period = resolvePreviousMonthPeriod(new Date());
  type Notification = 'NONE' | 'FAILED' | 'PENDING' | 'SENT';
  type Ledger = { status?: 'FAILED' | 'PENDING' | 'SENT'; attempts?: number; nextRetryAt?: Date | null; reservedAt?: Date | null };

  async function statementOf(clientId: string, caseId: string, status: 'ACTIVE' | 'SUPERSEDED' = 'ACTIVE') {
    return db.clientStatement.create({ data: { tenantId: tenant.tenantId, clientId, periodStart: period.periodStart, periodEnd: period.periodEnd, status,
      openingBalance: 100, closingBalance: 250, generatedById: tenant.userId,
      lines: { create: { caseId, lineDate: period.periodStart, lineType: 'CASE_COLLECTION_PAYABLE', debit: 0, credit: 150, runningBalance: 250 } } } });
  }
  async function evidence(clientId: string, statementId: string, recipientEmail: string, ledger: Ledger, notification: Notification) {
    const dedupeKey = buildMonthlyStatementDedupeKey(statementId, period.periodKey);
    await db.clientStatementDeliveryLedger.create({ data: { tenantId: tenant.tenantId, clientId, statementId, periodKey: period.periodKey, recipientEmail, dedupeKey,
      status: ledger.status ?? 'FAILED', attempts: ledger.attempts ?? 3, nextRetryAt: ledger.nextRetryAt ?? null,
      reservedAt: ledger.reservedAt ?? null, sentAt: ledger.status === 'SENT' ? new Date() : null } });
    if (notification !== 'NONE') await db.clientNotification.create({ data: { tenantId: tenant.tenantId, clientId, channel: 'EMAIL', type: 'STATEMENT_READY',
      body: 'önceki deneme', status: notification, dedupeKey, sentById: tenant.userId, sentAt: notification === 'SENT' ? new Date() : null } });
  }
  /** ledger: null → henüz hiç teslim denenmemiş ekstre; aksi hâlde verilen kanıtla kurulmuş teslim (varsayılan: deneme sınırı dolmuş, kesin reddedilmiş). */
  async function seed(ledger: Ledger | null = {}, notification: Notification = 'FAILED') {
    const n = ++seq, email = `k14-client-${n}@example.test`;
    const clientId = await createClient(db, tenant.tenantId, `k14-${suffix}-${n}`, email);
    await grantClientFinance(db, tenant.tenantId, tenant.userId, clientId); // soru 17-B: ekstreyi yöneten kişi bu müvekkilde mali izinlidir
    const caseId = await createCase(db, { tenantId: tenant.tenantId, clientId, userId: tenant.userId, fileNumber: `K14-${suffix}-${n}`, currency: 'TRY' });
    await linkClient(db, caseId, clientId, tenant.userId);
    await db.caseLawyer.create({ data: { caseId, lawyerId } });
    const statement = await statementOf(clientId, caseId);
    if (ledger) await evidence(clientId, statement.id, email, ledger, notification);
    return { clientId, caseId, email, statementId: statement.id, key: buildMonthlyStatementDedupeKey(statement.id, period.periodKey) };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;

  const send = (action: 'retry' | 'reopen', id: string, userId: string, body: object) =>
    request(app.getHttpServer()).post(`/client-statements/${id}/monthly-delivery/${action}`).set('x-test-user-id', userId).send(body);
  const reopen = (f: Fixture, userId = tenant.userId, body: object = {}) => send('reopen', f.statementId, userId, body);
  const retry = (f: Fixture) => send('retry', f.statementId, tenant.userId, {});
  const run = async (f: Fixture, now = new Date()) => (await monthly.runMonthlyDelivery(now, { tenantId: tenant.tenantId, clientId: f.clientId })).targets[0];
  /** Zaman ilerletilmez: yalnız atılabilir kayıttaki "sıradaki deneme" anı geçmişe alınır. */
  const makeDue = (f: Fixture) => db.clientStatementDeliveryLedger.updateMany({ where: { dedupeKey: f.key, nextRetryAt: { not: null } }, data: { nextRetryAt: new Date(0) } });
  const rejectOnce = () => mail.mockRejectedValueOnce(Object.assign(new Error('kesin ret'), { responseCode: 550 }));
  const changeEmail = (f: Fixture, email: string | null) => db.client.update({ where: { id: f.clientId }, data: { email } });
  /** Müvekkilin bütün ekstre, teslim, bildirim ve denetim satırları: "hiçbir satır yazılmadı" bununla ölçülür. */
  async function state(f: Fixture) {
    const statements = await db.clientStatement.findMany({ where: { tenantId: tenant.tenantId, clientId: f.clientId }, include: { lines: true }, orderBy: { id: 'asc' } });
    return {
      statements,
      ledgers: await db.clientStatementDeliveryLedger.findMany({ where: { tenantId: tenant.tenantId, clientId: f.clientId }, orderBy: { id: 'asc' } }),
      notifications: await db.clientNotification.findMany({ where: { tenantId: tenant.tenantId, clientId: f.clientId }, orderBy: { id: 'asc' } }),
      audits: await db.auditLog.findMany({ where: { tenantId: tenant.tenantId, entityId: { in: statements.map(s => s.id) } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
    };
  }
  async function noWrite(f: Fixture, call: () => PromiseLike<request.Response>, status: number) {
    const render = jest.spyOn(app.get(ClientStatementPdfService), 'render'), before = await state(f);
    const result = await call();
    expect(result.status).toBe(status);
    expect(await state(f)).toEqual(before);
    expect(mail).not.toHaveBeenCalled();
    expect(render).not.toHaveBeenCalled();
    return result;
  }
  const reopenedAudits = (s: Awaited<ReturnType<typeof state>>) => s.audits.filter(a => (a.newValues as any)?.deliveryOutcome === 'REOPENED');
  const viewRow = async (f: Fixture, userId = tenant.userId) =>
    (await notifications.getNotificationOverview(tenant.tenantId, undefined, userId)).monthlyDeliveries?.find(r => r.statementId === f.statementId) as any;

  describe('yetkili yeniden açar', () => {
    it('üç kesin başarısızlıktan sonra otomatik koşu ve güvenli tekrar kapalıdır; yeniden açma aynı kayıtlarla bir kez gönderir', async () => {
      const f = await seed(null);
      for (let attempt = 1; attempt <= 3; attempt++) {
        rejectOnce();
        expect((await run(f)).outcome).toBe('FAILED');
        await makeDue(f);
      }
      const closed = await state(f);
      expect(closed.ledgers).toMatchObject([{ status: 'FAILED', attempts: 3, nextRetryAt: null }]);
      expect(await run(f)).toMatchObject({ outcome: 'SKIPPED_LEDGER_CLAIM_LOST', reason: 'max-attempts' });
      expect((await retry(f)).body.target).toMatchObject({ outcome: 'SKIPPED_LEDGER_CLAIM_LOST', reason: 'max-attempts' });
      expect(mail).toHaveBeenCalledTimes(3);
      expect(await state(f)).toEqual(closed);

      const result = await reopen(f);
      expect(result.status).toBe(201);
      expect(result.body).toMatchObject({ enabled: true, target: { outcome: 'DELIVERED' } });
      expect(mail).toHaveBeenCalledTimes(4);
      const message = mail.mock.calls[3][0];
      expect(message.to).toBe(f.email);
      expect(message.attachments).toHaveLength(1);
      expect(message.attachments[0].content.subarray(0, 4).toString()).toBe('%PDF');
      const after = await state(f);
      expect(after.statements).toEqual(closed.statements);
      expect(after.ledgers).toMatchObject([{ id: closed.ledgers[0].id, status: 'SENT', attempts: 4, nextRetryAt: null, recipientEmail: f.email }]);
      expect(after.ledgers[0].sentAt).not.toBeNull();
      expect(after.notifications).toMatchObject([{ id: closed.notifications[0].id, status: 'SENT', dedupeKey: f.key }]);
    });

    it('alıcısı değişmiş teslim yalnız açıkça yeniden açılınca müvekkilin bugünkü adresine gider; istekteki adres yok sayılır', async () => {
      const f = await seed({ attempts: 1, nextRetryAt: new Date(0) });
      await changeEmail(f, 'k14-new@example.test');
      expect((await run(f)).outcome).toBe('RECONCILIATION_REQUIRED');
      expect((await retry(f)).body.target.reason).toBe('recipient-scope-changed');
      expect(mail).not.toHaveBeenCalled();

      const result = await reopen(f, tenant.userId, { recipientEmail: 'attacker@example.test', tokens: { clientName: 'x' } });
      expect(result.body.target.outcome).toBe('DELIVERED');
      expect(mail).toHaveBeenCalledTimes(1);
      expect(mail.mock.calls[0][0].to).toBe('k14-new@example.test');
      const after = await state(f);
      expect(after.ledgers).toMatchObject([{ status: 'SENT', attempts: 2, recipientEmail: 'k14-new@example.test' }]);
      expect(after.notifications).toHaveLength(1);
      expect(JSON.stringify(after)).not.toContain('attacker@example.test');
    });

    it('şablonu eksik olduğu için hiç başlamamış gönderim, şablon yüklendikten sonra yeniden açılır', async () => {
      const f = await seed(null);
      await db.messageTemplate.updateMany({ where: { tenantId: tenant.tenantId }, data: { isActive: false } });
      try { expect((await run(f)).outcome).toBe('FAILED'); }
      finally { await db.messageTemplate.updateMany({ where: { tenantId: tenant.tenantId }, data: { isActive: true } }); }
      expect(await state(f)).toMatchObject({ ledgers: [{ status: 'FAILED', attempts: 1 }], notifications: [] });
      await makeDue(f);
      expect((await run(f)).outcome).toBe('RECONCILIATION_REQUIRED');
      expect((await retry(f)).body.target.reason).toBe('failed-pair-required');
      expect(mail).not.toHaveBeenCalled();

      expect((await reopen(f)).body.target.outcome).toBe('DELIVERED');
      expect(mail).toHaveBeenCalledTimes(1);
      expect(await state(f)).toMatchObject({ ledgers: [{ status: 'SENT', attempts: 2 }], notifications: [{ status: 'SENT', dedupeKey: f.key }] });
    });
  });

  describe('yalnız yetkili', () => {
    async function actor(kind: string, f: Fixture): Promise<{ id: string; status: number[] }> {
      const t = kind === 'foreign' ? foreign : tenant;
      const user = await db.user.create({ data: { tenantId: t.tenantId, role: kind === 'viewer' ? 'VIEWER' : 'ADMIN', email: `k14-${suffix}-${++seq}@example.test`, name: 'CI', surname: kind } });
      // Soru 17-B: bürodaki aktör bu müvekkilde mali izinlidir; ölçülen ret rütbeden, karttan ya da dosya bağından gelir.
      if (kind !== 'foreign') await grantClientFinance(db, tenant.tenantId, user.id, f.clientId);
      if (kind !== 'admin-only') {
        const lawyer = await db.lawyer.create({ data: { tenantId: t.tenantId, userId: user.id, name: 'CI', surname: kind,
          lawyerRank: ['ordinary-lawyer', 'authorized-lawyer'].includes(kind) ? 'LAWYER' : 'PARTNER',
          canApproveOfficeActions: kind === 'authorized-lawyer', isActive: kind !== 'inactive-card' } });
        if (!['unrelated', 'foreign'].includes(kind)) await db.caseLawyer.create({ data: { caseId: f.caseId, lawyerId: lawyer.id } });
      }
      // Pasif kart: bugün kapsam dışı (404); O paketi (B03-c) onaycı yetkisini pasif kartta kapatınca 403. İkisi de satır yazmaz.
      return { id: user.id, status: kind === 'authorized-lawyer' ? [201] : ['unrelated', 'foreign'].includes(kind) ? [404] : kind === 'inactive-card' ? [403, 404] : [403] };
    }
    /** Soru 17-B: büronun öteki müvekkillerinde de mali izin; böylece 404'ün nedeni yalnız dosya bağıdır. */
    const grantOthers = async (f: Fixture, userId: string) => {
      const others = await db.client.findMany({ where: { tenantId: tenant.tenantId, id: { not: f.clientId } }, select: { id: true } });
      await grantClientFinance(db, tenant.tenantId, userId, ...others.map((row) => row.id));
    };
    it.each(['viewer', 'admin-only', 'ordinary-lawyer', 'inactive-card', 'unrelated', 'foreign'])('%s teslimi yeniden açamaz; hiçbir satır yazılmaz', async kind => {
      const f = await seed(), who = await actor(kind, f);
      if (kind === 'unrelated') await grantOthers(f, who.id);
      const before = await state(f), result = await reopen(f, who.id);
      expect(who.status).toContain(result.status);
      // Uç atlansa da servis aynı yetkiyi kendisi arar.
      await expect(monthly.reopenDeliveryForActor(tenant.tenantId, who.id, f.statementId)).rejects.toMatchObject({ status: expect.any(Number) });
      expect(await state(f)).toEqual(before);
      expect(mail).not.toHaveBeenCalled();
    });
    it.each(['unrelated', 'foreign'])('%s ortak için kapsam dışı ekstre ile var olmayan ekstre aynı yanıtı alır', async kind => {
      const f = await seed(), who = await actor(kind, f);
      if (kind !== 'foreign') await grantOthers(f, who.id);
      const hidden = await reopen(f, who.id), missing = await send('reopen', 'yok-boyle-kayit', who.id, {});
      expect([hidden.status, hidden.body]).toEqual([404, missing.body]);
    });
    it.each(['reopen', 'retry'] as const)('%s: yalnız bu müvekkilde mali izinli, dosyaya bağlı olmayan ortak var olan ekstreyi olmayandan ayıramaz (soru 17-B)', async action => {
      await seed(); // büroda izinli olmadığı bir müvekkil daha vardır
      const f = await seed(), who = await actor('unrelated', f), before = await state(f);
      const hidden = await send(action, f.statementId, who.id, {}), missing = await send(action, 'yok-boyle-kayit', who.id, {});
      expect([hidden.status, hidden.body]).toEqual([missing.status, missing.body]);
      expect([hidden.status, hidden.body.code]).toEqual([403, 'CLIENT_FINANCE_SCOPE_DENIED']);
      expect(await state(f)).toEqual(before);
    });
    it('onay yetkisi verilmiş ve dosyaya bağlı avukat yeniden açabilir', async () => {
      const f = await seed(), who = await actor('authorized-lawyer', f);
      const result = await reopen(f, who.id);
      expect(who.status).toContain(result.status);
      expect(result.body.target.outcome).toBe('DELIVERED');
      expect(reopenedAudits(await state(f))).toMatchObject([{ userId: who.id }]);
    });
    it('geçersiz kılınmış ekstre ve pasif müvekkil yeniden açılamaz', async () => {
      const voided = await seed(), passive = await seed();
      await db.clientStatement.update({ where: { id: voided.statementId }, data: { status: 'VOID' } });
      await db.client.update({ where: { id: passive.clientId }, data: { isActive: false } });
      await noWrite(voided, () => reopen(voided), 404);
      await noWrite(passive, () => reopen(passive), 404);
    });
    it.each([
      ['müvekkil bağı', (f: Fixture): Promise<unknown> => db.caseLawyer.deleteMany({ where: { caseId: f.caseId, lawyerId } })],
      ['onay yetkisi', (): Promise<unknown> => db.lawyer.update({ where: { id: lawyerId }, data: { lawyerRank: 'LAWYER' } })],
    ] as [string, (f: Fixture) => Promise<unknown>][])('%s, yeniden açma ile gönderim arasında kalkarsa ileti çıkmaz', async (_label, revoke) => {
      const f = await seed();
      office.getOfficeIdentity.mockImplementationOnce(async () => {
        await revoke(f);
        return { name: 'CI K14' };
      });
      try { await reopen(f); } finally { await db.lawyer.update({ where: { id: lawyerId }, data: { lawyerRank: 'PARTNER' } }); }
      expect(mail).not.toHaveBeenCalled();
      expect((await state(f)).notifications).toMatchObject([{ status: 'FAILED' }]);
    });
  });

  describe('denetim kaydı', () => {
    it('kimin, hangi dönemi, kaçıncı denemeyle ve alıcı değişerek açtığı yazılır; açık adres yazılmaz', async () => {
      const f = await seed();
      await changeEmail(f, 'k14-audit@example.test');
      expect((await reopen(f)).body.target.outcome).toBe('DELIVERED');
      const after = await state(f);
      expect(reopenedAudits(after)).toMatchObject([{ userId: tenant.userId, entityType: 'ClientStatement', entityId: f.statementId,
        newValues: { deliveryOutcome: 'REOPENED', attempts: 4, periodKey: period.periodKey, recipientChanged: true } }]);
      expect(after.audits.map(a => (a.newValues as any).deliveryOutcome)).toEqual(['REOPENED', 'SENT']);
      expect(after.audits.every(a => a.userId === tenant.userId)).toBe(true);
      expect(JSON.stringify(after.audits)).not.toContain(f.email);
      expect(JSON.stringify(after.audits)).not.toContain('k14-audit@example.test');
    });
    it('denetim yazılamazsa yeniden açma geri alınır ve gönderim başlamaz', async () => {
      const f = await seed(), log = audit.logInTransaction.bind(audit), before = await state(f);
      jest.spyOn(audit, 'logInTransaction').mockImplementation((tx, input) =>
        (input.newValues as any)?.deliveryOutcome === 'REOPENED' ? Promise.reject(new Error('denetim yazılamadı')) : log(tx, input));
      const result = await reopen(f);
      expect(result.body.target.outcome).toBe('FAILED');
      expect(await state(f)).toEqual(before);
      expect(mail).not.toHaveBeenCalled();
    });
  });

  describe('otomatik tekrar yok', () => {
    it.each([['deneme sınırı dolmuş', { attempts: 3 }, false], ['alıcısı değişmiş, deneme hakkı kalmış', { attempts: 1, nextRetryAt: new Date(0) }, true]] as const)(
      '%s teslimde başarısız yeniden açma yine kapalı kalır; koşu ve güvenli tekrar göndermez, yetkili bir kez daha açabilir', async (_label, ledger, recipientChanged) => {
        const f = await seed({ ...ledger });
        if (recipientChanged) await changeEmail(f, `k14-again-${seq}@example.test`);
        rejectOnce();
        expect((await reopen(f)).body.target.outcome).toBe('FAILED');
        const closed = await state(f);
        expect(closed.ledgers).toMatchObject([{ status: 'FAILED', attempts: ledger.attempts + 1, nextRetryAt: null }]);
        expect((await run(f)).outcome).toBe('SKIPPED_LEDGER_CLAIM_LOST');
        expect((await run(f, new Date(Date.now() + 2 * 3_600_000))).outcome).toBe('SKIPPED_LEDGER_CLAIM_LOST');
        expect((await retry(f)).body.target.outcome).toBe('SKIPPED_LEDGER_CLAIM_LOST');
        expect(await state(f)).toEqual(closed);
        expect(mail).toHaveBeenCalledTimes(1);

        expect((await reopen(f)).body.target.outcome).toBe('DELIVERED');
        expect(mail).toHaveBeenCalledTimes(2);
        expect((await state(f)).ledgers).toMatchObject([{ id: closed.ledgers[0].id, status: 'SENT', attempts: ledger.attempts + 2 }]);
      });
    it('yeniden açma, olağan tekrarın bekleme süresini aşmak için kullanılamaz', async () => {
      const waiting = await seed({ attempts: 1, nextRetryAt: new Date(Date.now() + 3_600_000) }), due = await seed({ attempts: 1, nextRetryAt: new Date(0) });
      for (const f of [waiting, due]) {
        expect((await noWrite(f, () => reopen(f), 201)).body.target).toMatchObject({ outcome: 'SKIPPED_LEDGER_CLAIM_LOST', reason: 'delivery-not-closed' });
      }
    });
  });

  describe('aynı döneme ikinci teslim oluşmaz', () => {
    it('eşzamanlı iki istek ile otomatik koşu tek gönderim, tek teslim ve tek bildirim satırı üretir', async () => {
      const f = await seed();
      const [first, second] = await Promise.all([reopen(f), reopen(f), run(f)]);
      expect([first.status, second.status]).toEqual([201, 201]);
      expect(mail).toHaveBeenCalledTimes(1);
      expect(await state(f)).toMatchObject({ ledgers: [{ status: 'SENT', attempts: 4 }], notifications: [{ status: 'SENT' }] });
    });
    it('gönderilmiş teslim yeniden açılmaz; yalnız kanıt uzlaştırılır', async () => {
      const f = await seed();
      await reopen(f);
      const sent = await state(f);
      expect((await reopen(f)).body.target.outcome).toBe('RECONCILED');
      await changeEmail(f, 'k14-after-sent@example.test');
      expect((await reopen(f)).body.target.outcome).toBe('RECONCILED');
      expect(mail).toHaveBeenCalledTimes(1);
      expect(await state(f)).toEqual(sent);
    });
    it('gönderildiği kanıtlı ama defteri kapalı teslim, alıcı değişmişse de göndermeden uzlaştırılır', async () => {
      const f = await seed({ attempts: 3 }, 'SENT');
      await changeEmail(f, 'k14-reconcile@example.test');
      expect((await reopen(f)).body.target.outcome).toBe('RECONCILED');
      expect(mail).not.toHaveBeenCalled();
      expect((await state(f)).ledgers).toMatchObject([{ status: 'SENT', attempts: 3, recipientEmail: f.email }]);
    });
    it.each([['PENDING', 'NONE', 'rezervasyonu asılı kalmış'], ['FAILED', 'PENDING', 'sonucu belirsiz'], ['SENT', 'FAILED', 'kanıtı çelişkili']] as const)(
      'teslim %s / bildirim %s (%s) yeniden açılmaz', async (status, notification, _label) => {
        const f = await seed({ status, reservedAt: status === 'PENDING' ? new Date(0) : null }, notification);
        expect(['RECONCILIATION_REQUIRED', 'SKIPPED_LEDGER_CLAIM_LOST']).toContain((await noWrite(f, () => reopen(f), 201)).body.target.outcome);
      });
    it('yeniden açılan gönderimin sonucu belirsiz kalırsa bir daha açılmaz', async () => {
      const f = await seed();
      mail.mockRejectedValueOnce(new Error('ECONNRESET'));
      expect((await reopen(f)).body.target.outcome).toBe('RECONCILIATION_REQUIRED');
      const uncertain = await state(f);
      expect(uncertain.notifications).toMatchObject([{ status: 'PENDING' }]);
      expect((await reopen(f)).body.target.outcome).toBe('RECONCILIATION_REQUIRED');
      expect((await run(f)).outcome).toBe('RECONCILIATION_REQUIRED');
      expect(await state(f)).toEqual(uncertain);
      expect(mail).toHaveBeenCalledTimes(1);
    });
    it.each([['SENT', 'SENT'], ['PENDING', 'PENDING'], ['FAILED', 'SENT']] as const)(
      'dönemin yenilenmeden önceki ekstresi %s / %s ise yeni ekstrenin teslimi yeniden açılmaz', async (status, notification) => {
        const f = await seed(), old = await statementOf(f.clientId, f.caseId, 'SUPERSEDED');
        await evidence(f.clientId, old.id, f.email, { status, attempts: 1 }, notification);
        expect((await noWrite(f, () => reopen(f), 201)).body.target).toMatchObject({ outcome: 'SKIPPED_ALREADY_DELIVERED', reason: 'period-delivery-exists' });
      });
    it('ön denetimden sonra dönemin başka teslimi başlarsa yeniden açma kilit altında durur', async () => {
      const f = await seed(), old = await statementOf(f.clientId, f.caseId, 'SUPERSEDED');
      const ledger = app.get(ClientStatementPrismaDeliveryLedgerAdapter), inspect = ledger.inspectDelivery.bind(ledger);
      jest.spyOn(ledger, 'inspectDelivery').mockImplementationOnce(async input => {
        const before = await inspect(input);
        await evidence(f.clientId, old.id, f.email, { status: 'PENDING', attempts: 1, reservedAt: new Date() }, 'NONE');
        return before;
      });
      expect((await reopen(f)).body.target).toMatchObject({ outcome: 'SKIPPED_LEDGER_CLAIM_LOST', reason: 'ledger-claim-lost' });
      expect(mail).not.toHaveBeenCalled();
      expect((await state(f)).ledgers.find(l => l.statementId === f.statementId)).toMatchObject({ status: 'FAILED', attempts: 3 });
    });
    it('dönemin önceki ekstresi hiç gönderilememişse yeni ekstrenin teslimi yeniden açılabilir', async () => {
      const f = await seed(), old = await statementOf(f.clientId, f.caseId, 'SUPERSEDED');
      await evidence(f.clientId, old.id, f.email, {}, 'FAILED');
      expect((await reopen(f)).body.target.outcome).toBe('DELIVERED');
      expect(mail).toHaveBeenCalledTimes(1);
    });
  });

  describe('gönderim koşulları', () => {
    it('e-posta adresi olmayan müvekkilin teslimi açılmaz', async () => {
      const f = await seed();
      await changeEmail(f, null);
      expect((await noWrite(f, () => reopen(f), 201)).body.target).toMatchObject({ outcome: 'SKIPPED_NO_RECIPIENT', reason: 'recipient-missing' });
    });
    it('adres yeniden açma ile gönderim arasında değişirse hiçbir adrese gitmez; teslim kapalı kalır', async () => {
      const f = await seed();
      office.getOfficeIdentity.mockImplementationOnce(async () => {
        await changeEmail(f, 'k14-late@example.test');
        return { name: 'CI K14' };
      });
      expect((await reopen(f)).body.target.outcome).toBe('FAILED');
      expect(mail).not.toHaveBeenCalled();
      expect((await state(f)).ledgers).toMatchObject([{ status: 'FAILED', nextRetryAt: null }]);
    });
    it('aylık teslim kapalıysa yeniden açma da çalışmaz', async () => {
      const f = await seed();
      process.env.CLIENT_STATEMENT_MONTHLY_DELIVERY = 'false';
      expect((await noWrite(f, () => reopen(f), 201)).body).toEqual({ enabled: false, target: null });
      expect((await viewRow(f)).canReopen).toBe(false);
    });
  });

  /**
   * K-EK-23 açık noktası (Z1-21): gönderim anahtarı kapalıyken aylık ekstre deneme hakkını tüketmez; anahtar açılınca o dönemin
   * iletisi BİR kez denenir. Koşu ayda birdir ve yalnız önceki aya bakar: açılıştan sonraki ilk koşu bekleyen dönemi de gönderir.
   */
  describe('gönderim anahtarı kapalıyken', () => {
    const nextMonth = new Date(period.periodEnd.getTime() + 45 * 86_400_000);
    const runAll = async (f: Fixture, now: Date) => (await monthly.runMonthlyDelivery(now, { tenantId: tenant.tenantId, clientId: f.clientId })).targets.map(t => t.outcome);
    const ledgerOf = async (f: Fixture) => (await state(f)).ledgers.find(l => l.dedupeKey === f.key);
    const notificationsOf = async (f: Fixture) => (await state(f)).notifications.filter(n => n.dedupeKey === f.key);
    const switchOff = () => { process.env.OUTBOUND_MESSAGING_DISABLED = '1'; };
    const switchOn = () => { delete process.env.OUTBOUND_MESSAGING_DISABLED; };
    beforeEach(switchOff);
    afterEach(switchOn);
    /** Anahtar kapalıyken koşulmuş, hiç denenmemiş teslim. */
    async function held() {
      const f = await seed(null);
      expect(await run(f)).toMatchObject({ outcome: 'SKIPPED_OUTBOUND_DISABLED' });
      return f;
    }

    it('hiç denenmemiş gönderim hak düşürmez: kaç koşu geçerse geçsin deneme 0, bildirim satırı ve gönderim yok', async () => {
      const f = await held();
      const first = await state(f);
      expect(first.ledgers).toMatchObject([{ status: 'FAILED', attempts: 0, lastAttemptAt: null, sentAt: null, lastError: 'OUTBOUND_MESSAGING_DISABLED' }]);
      expect(first.notifications).toEqual([]);
      for (let i = 0; i < 4; i++) expect(await run(f)).toMatchObject({ outcome: 'SKIPPED_OUTBOUND_DISABLED' });
      expect(await state(f)).toEqual(first);
      expect(mail).not.toHaveBeenCalled();
    });

    it('anahtar açılınca aynı dönem koşusu iletiyi bir kez gönderir', async () => {
      const f = await held();
      switchOn();
      expect(await run(f)).toMatchObject({ outcome: 'DELIVERED' });
      expect(await run(f)).toMatchObject({ outcome: 'RECONCILED' });
      expect(mail).toHaveBeenCalledTimes(1);
      expect(await ledgerOf(f)).toMatchObject({ status: 'SENT', attempts: 1, lastError: null });
    });

    it('anahtar sonraki ay açılırsa ilk koşu bekleyen dönemi de bir kez gönderir; sonraki koşular göndermez', async () => {
      const f = await held();
      switchOn();
      expect(await runAll(f, nextMonth)).toContain('DELIVERED');
      const toPeriod = () => mail.mock.calls.filter(([message]) => message.to === f.email);
      expect(toPeriod()).toHaveLength(1);
      expect(await ledgerOf(f)).toMatchObject({ status: 'SENT', attempts: 1, periodKey: period.periodKey });
      await runAll(f, nextMonth);
      expect(toPeriod()).toHaveLength(1);
    });

    it('bekleyen dönemin tek denemesi kesin reddedilirse sonraki aylık koşu onu yeniden denemez', async () => {
      const f = await held();
      switchOn();
      rejectOnce();
      expect(await runAll(f, nextMonth)).toContain('FAILED');
      await makeDue(f);
      await runAll(f, new Date(nextMonth.getTime() + 86_400_000));
      expect(mail).toHaveBeenCalledTimes(1);
      expect(await ledgerOf(f)).toMatchObject({ status: 'FAILED', attempts: 1 });
    });

    it('bekleyen dönemin sonucu belirsiz kalırsa hiçbir koşu yeniden göndermez', async () => {
      const f = await held();
      switchOn();
      mail.mockRejectedValueOnce(Object.assign(new Error('yanıt yok'), { code: 'ETIMEDOUT' }));
      expect(await runAll(f, nextMonth)).toContain('RECONCILIATION_REQUIRED');
      expect(await notificationsOf(f)).toMatchObject([{ status: 'PENDING' }]);
      await runAll(f, new Date(nextMonth.getTime() + 86_400_000));
      expect(mail).toHaveBeenCalledTimes(1);
    });

    it('önceki kesin rettin tekrarı ve yetkilinin elle açması da anahtar kapalıyken hak düşürmez, satır yazmaz', async () => {
      const due = await seed({ attempts: 1, nextRetryAt: new Date(0) }), exhausted = await seed();
      const before = [await state(due), await state(exhausted)];
      expect(await run(due)).toMatchObject({ outcome: 'SKIPPED_OUTBOUND_DISABLED' });
      expect((await retry(due)).body.target.outcome).toBe('SKIPPED_OUTBOUND_DISABLED');
      expect((await reopen(exhausted)).body.target.outcome).toBe('SKIPPED_OUTBOUND_DISABLED');
      expect([await state(due), await state(exhausted)]).toEqual(before);
      expect(mail).not.toHaveBeenCalled();
    });

    it('yetkili, anahtar açıldıktan sonra bekleyen teslimi ay sonunu beklemeden gönderebilir', async () => {
      const f = await held();
      switchOn();
      expect((await retry(f)).body.target.outcome).toBe('DELIVERED');
      expect(mail).toHaveBeenCalledTimes(1);
      expect((await retry(f)).body.target.outcome).toBe('RECONCILED');
      expect(mail).toHaveBeenCalledTimes(1);
    });

    it('bildirim ekranının sunduğu yeniden açma da bekleyen teslimi bir kez gönderir', async () => {
      const f = await held();
      expect(await viewRow(f)).toMatchObject({ state: 'NOT_STARTED', canRecover: false, canReopen: true });
      switchOn();
      expect((await reopen(f)).body.target.outcome).toBe('DELIVERED');
      expect(await ledgerOf(f)).toMatchObject({ status: 'SENT', attempts: 1 });
      await runAll(f, nextMonth);
      expect(mail.mock.calls.filter(([message]) => message.to === f.email)).toHaveLength(1);
    });

    it('beklerken geçersiz kılınan ekstre, pasifleşen ya da adresi değişen müvekkil kendiliğinden gönderim almaz', async () => {
      const voided = await held(), passive = await held(), moved = await held();
      await db.clientStatement.update({ where: { id: voided.statementId }, data: { status: 'VOID' } });
      await db.client.update({ where: { id: passive.clientId }, data: { isActive: false } });
      await changeEmail(moved, 'k14-held-moved@example.test');
      switchOn();
      for (const f of [voided, passive, moved]) {
        await runAll(f, nextMonth);
        expect(await ledgerOf(f)).toMatchObject({ status: 'FAILED', attempts: 0 });
        expect(await notificationsOf(f)).toEqual([]);
      }
      expect(mail).not.toHaveBeenCalled();
    });

    it('zamanlanmış koşu askıdaki büronun bekleyen teslimine dokunmaz; bekleme denetim kaydına yazılır', async () => {
      const f = await held();
      expect((await state(f)).audits).toMatchObject([{ newValues: { deliveryOutcome: 'HELD_OUTBOUND_DISABLED', attempts: 0, periodKey: period.periodKey } }]);
      switchOn();
      const ledger = app.get(ClientStatementPrismaDeliveryLedgerAdapter);
      const waiting = async () => (await ledger.findHeldDeliveries({}, 'baska-donem')).map(row => row.statementId);
      expect(await waiting()).toContain(f.statementId);
      await db.tenant.update({ where: { id: tenant.tenantId }, data: { lifecycle: 'SUSPENDED' } });
      try { expect(await waiting()).not.toContain(f.statementId); }
      finally { await db.tenant.update({ where: { id: tenant.tenantId }, data: { lifecycle: 'ACTIVE' } }); }
    });
  });

  describe('bildirim ekranının özeti', () => {
    it('kapalı teslimin nedenini ve yeniden açılabildiğini gösterir; açık adres vermez', async () => {
      const exhausted = await seed(), changed = await seed({ attempts: 1, nextRetryAt: new Date(0) }), missing = await seed();
      const notStarted = await seed({ attempts: 1, nextRetryAt: new Date(0) }, 'NONE'), failedAgain = await seed({ attempts: 2, nextRetryAt: null });
      const reconcile = await seed({ attempts: 3 }, 'SENT');
      await changeEmail(changed, 'k14-view@example.test');
      await changeEmail(missing, null);
      await changeEmail(reconcile, 'k14-view-2@example.test');
      expect(await viewRow(exhausted)).toMatchObject({ state: 'EXHAUSTED', canRecover: false, canReopen: true, clientName: expect.stringContaining('k14-') });
      expect(await viewRow(changed)).toMatchObject({ state: 'RECIPIENT_CHANGED', canRecover: false, canReopen: true });
      expect(await viewRow(missing)).toMatchObject({ state: 'RECIPIENT_MISSING', canRecover: false, canReopen: false });
      expect(await viewRow(notStarted)).toMatchObject({ state: 'NOT_STARTED', canRecover: false, canReopen: true });
      expect(await viewRow(failedAgain)).toMatchObject({ state: 'REOPEN_FAILED', canRecover: false, canReopen: true });
      expect(await viewRow(reconcile)).toMatchObject({ state: 'RECONCILE_SENT', canRecover: false, canReopen: true });
      const rows = (await notifications.getNotificationOverview(tenant.tenantId, undefined, tenant.userId)).monthlyDeliveries;
      expect(JSON.stringify(rows)).not.toContain('@example.test');
    });
    it('olağan tekrar, belirsiz, süren ve gönderilmiş teslimde yeniden açma sunulmaz', async () => {
      const due = await seed({ attempts: 1, nextRetryAt: new Date(0) }), waiting = await seed({ attempts: 1, nextRetryAt: new Date(Date.now() + 3_600_000) });
      const uncertain = await seed({}, 'PENDING'), running = await seed({ status: 'PENDING', attempts: 4, reservedAt: new Date() }), sent = await seed({ status: 'SENT' }, 'SENT');
      const other = await seed(), old = await statementOf(other.clientId, other.caseId, 'SUPERSEDED');
      await evidence(other.clientId, old.id, other.email, { status: 'SENT', attempts: 1 }, 'SENT');
      expect(await viewRow(due)).toMatchObject({ state: 'RETRY_ELIGIBLE', canRecover: true, canReopen: false });
      expect(await viewRow(waiting)).toMatchObject({ state: 'RETRY_NOT_DUE', canRecover: false, canReopen: false });
      expect(await viewRow(uncertain)).toMatchObject({ state: 'RECONCILIATION_REQUIRED', canRecover: false, canReopen: false });
      expect(await viewRow(running)).toMatchObject({ state: 'IN_PROGRESS', canRecover: false, canReopen: false });
      expect(await viewRow(sent)).toMatchObject({ state: 'SENT', canRecover: false, canReopen: false });
      expect(await viewRow(other)).toMatchObject({ state: 'PERIOD_DELIVERY_EXISTS', canRecover: false, canReopen: false });
      await changeEmail(sent, 'k14-view-sent@example.test');
      expect(await viewRow(sent)).toMatchObject({ state: 'SENT', canRecover: false, canReopen: false });
    });
    it('müvekkile bağlı olmayan ortağa ne eylem ne müvekkil adı sunulur', async () => {
      const f = await seed();
      const user = await db.user.create({ data: { tenantId: tenant.tenantId, role: 'ADMIN', email: `k14-${suffix}-${++seq}@example.test`, name: 'CI', surname: 'Bağsız' } });
      await db.lawyer.create({ data: { tenantId: tenant.tenantId, userId: user.id, name: 'CI', surname: 'Bağsız', lawyerRank: 'PARTNER' } });
      await grantClientFinance(db, tenant.tenantId, user.id, f.clientId);
      expect(await viewRow(f, user.id)).toMatchObject({ state: 'EXHAUSTED', canRecover: false, canReopen: false, clientName: null });
    });
    it('gönderilememiş eski teslim, yeni gönderilenler listeyi doldursa da ekranda kalır', async () => {
      const f = await seed();
      for (let i = 0; i < 21; i++) await seed({ status: 'SENT', attempts: 1 }, 'SENT');
      expect(await viewRow(f)).toMatchObject({ state: 'EXHAUSTED', canReopen: true });
    });
  });
});
