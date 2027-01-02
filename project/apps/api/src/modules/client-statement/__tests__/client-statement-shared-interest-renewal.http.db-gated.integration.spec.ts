import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import * as nodemailer from 'nodemailer';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { addPostedPayable, createCase, createClient, createTenantWithUser, linkClient, type TenantFixture } from '../../../../test/client-currency-fixture';
import { PrismaService } from '@/prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { OfficeService } from '../../office/office.service';
import { OfficeApprovalService } from '../../office-approval/office-approval.service';
import { ClientNotificationService } from '../../client-notification/client-notification.service';
import { NotificationDispatcherService } from '../../client-notification/notification-dispatcher.service';
import { MessageTemplateService } from '../../message-template/message-template.service';
import { CaseBalanceService } from '../../interest-engine/orchestration/case-balance.service';
import { ClientStatementService } from '../client-statement.service';
import { ClientStatementReviewService } from '../client-statement-review.service';
import { ClientStatementController } from '../client-statement.controller';
import { ClientStatementNativeController } from '../client-statement-native.controller';
import { ClientStatementNativeService } from '../client-statement-native.service';
import { ClientStatementNativeMonthlyService } from '../client-statement-native-monthly.service';
import { runAndApprove } from './approved-monthly-run';
import { ClientStatementMonthlyDeliveryService, CLIENT_STATEMENT_DELIVERY_LEDGER_PORT, CLIENT_STATEMENT_DELIVERY_PORT } from '../client-statement-monthly-delivery.service';
import { ClientStatementPrismaDeliveryLedgerAdapter } from '../client-statement-prisma-delivery-ledger.adapter';
import { ClientStatementNotificationDeliveryAdapter } from '../client-statement-notification-delivery.adapter';
import { ClientStatementPdfService } from '../client-statement-pdf.service';
import { buildMonthlyStatementDedupeKey, resolvePreviousMonthPeriod } from '../client-statement-monthly-period';
import { nativeMonthlyDedupeKey, nativeMonthlyLockKey } from '../client-statement-native.contract';
import { buildMonthlyStatementRenewalTask } from '../client-statement-monthly-renewal-trace';
import * as interestRate from '../../template-engine/verified-interest-rate';
import * as sharedInterest from '../client-statement-shared-interest';
import { grantClientFinance } from '../../../../test/finance-access';

/**
 * FINAL R04 K1-B / K3-A (2. tur) — ortak dosyanın toplam faizini taşıyan ekstre: etkilenen ekstre listesi dosyayı numarayla değil
 * kalıcı kimlikle bulur; aylık teslim ve yeniden deneme böyle bir belgeyi müvekkile göndermez (güncel kuralla yeni sürüm ya da insan).
 *
 * Yalnız SMTP taşıyıcısı ve faiz motorunun SONUCU sabittir; HTTP, PostgreSQL, iki teslim defteri, yetki, şablon ve PDF gerçektir.
 * Bütün kayıtlar sentetiktir. Set satırları değiştirilemez olduğundan geçmiş tek kullanımlık veritabanıyla birlikte silinir.
 */
jest.mock('nodemailer', () => ({ createTransport: jest.fn() }));
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('R04 K3-A requires disposable TEST_DATABASE_URL; SKIP is not acceptance');
const describeDb = url ? describe : describe.skip;
const RUN_AT = new Date('2026-11-15T12:00:00Z');
const NEXT_RUN_AT = new Date('2026-12-15T12:00:00Z');
const period = resolvePreviousMonthPeriod(RUN_AT);
const body = { periodStart: period.periodStart.toISOString(), periodEnd: period.periodEnd.toISOString() };
const before = new Date(period.periodStart.getTime() - 10 * 86_400_000);
const inPeriod = new Date(period.periodStart.getTime() + 5 * 86_400_000);
const RENEWAL = 'statement-renewal-required';
const FLAGS = ['CLIENT_STATEMENT_MONTHLY_DELIVERY', 'CLIENT_STATEMENT_NATIVE_CURRENCY_DELIVERY', 'OUTBOUND_MESSAGING_DISABLED'] as const;

class DbIdentityGuard implements CanActivate {
  constructor(private readonly db: () => PrismaClient) {}
  async canActivate(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest();
    const user = await this.db().user.findUnique({ where: { id: String(req.headers['x-test-user-id']) } });
    if (!user?.isActive) throw new UnauthorizedException();
    req.user = user;
    return true;
  }
}

describeDb('FINAL R04 — ortak dosya toplam faizini taşıyan ekstre: liste ve aylık teslim (gerçek HTTP / atılabilir veritabanı)', () => {
  jest.setTimeout(180_000);
  let db: PrismaClient, app: INestApplication, tenant: TenantFixture, lawyerId: string;
  let monthly: ClientStatementMonthlyDeliveryService;
  let seq = 0;
  const suffix = randomUUID().slice(0, 8), mail = jest.fn();
  /** Dosya → motorun döndüreceği tahakkuk faizi (TL). Verilmeyen dosyada faiz yoktur. */
  const accrued = new Map<string, number>();
  /** Faizi hesaplanamayan dosyalar. */
  const failing = new Set<string>();
  const saved = FLAGS.map((name) => process.env[name]);
  const office = {
    getFullSmtpSettings: async () => ({ smtpHost: 'smtp.example.test', smtpUser: 'r04@example.test', smtpPass: 'test-only' }),
    getOfficeIdentity: async () => ({ name: 'CI R04' }), getSmtpSettings: async () => ({ smtpHost: 'smtp.example.test' }), getSmsSettings: async () => ({}),
    getGreetingSettings: async () => ({}), getEscalationSettings: async () => ({}), getPoaExpirySettings: async () => ({ poaExpiryNotificationEnabled: false }),
  };
  const engine = {
    computeCaseBalance: async (_tenantId: string, caseId: string) => ({
      currencyResults: failing.has(caseId) ? [{ currency: 'TRY', result: null, skippedReason: 'ENGINE_ERROR' }] : [{ currency: 'TRY', result: { finalDebtStates: [{ currency: 'TRY', accruedInterest: accrued.get(caseId) ?? 0 }] } }],
    }),
  };

  beforeAll(async () => {
    for (const name of FLAGS) delete process.env[name];
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    const audit = new AuditService(db as any);
    const module = await Test.createTestingModule({
      controllers: [ClientStatementController, ClientStatementNativeController],
      providers: [
        ClientStatementService, ClientStatementReviewService, ClientStatementNativeService, ClientStatementNativeMonthlyService,
        ClientStatementMonthlyDeliveryService, ClientStatementPdfService, ClientStatementNotificationDeliveryAdapter,
        ClientStatementPrismaDeliveryLedgerAdapter, ClientNotificationService, NotificationDispatcherService, MessageTemplateService,
        { provide: PrismaService, useValue: db }, { provide: AuditService, useValue: audit }, { provide: OfficeService, useValue: office },
        { provide: OfficeApprovalService, useValue: new OfficeApprovalService(db as any, audit) }, { provide: CaseBalanceService, useValue: engine },
        { provide: CLIENT_STATEMENT_DELIVERY_PORT, useExisting: ClientStatementNotificationDeliveryAdapter },
        { provide: CLIENT_STATEMENT_DELIVERY_LEDGER_PORT, useExisting: ClientStatementPrismaDeliveryLedgerAdapter },
      ],
    }).overrideGuard(AuthGuard('jwt')).useValue(new DbIdentityGuard(() => db)).compile();
    app = module.createNestApplication();
    app.useLogger(['error']);
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.listen(0, '127.0.0.1');
    monthly = module.get(ClientStatementMonthlyDeliveryService);
    tenant = await createTenantWithUser(db, suffix, 'r04faiz');
    lawyerId = (await db.lawyer.create({ data: { tenantId: tenant.tenantId, userId: tenant.userId, name: 'CI', surname: 'Ortak', lawyerRank: 'PARTNER' } })).id;
    await db.messageTemplate.create({
      data: { tenantId: tenant.tenantId, code: 'STATEMENT_READY', name: 'R04 CI', channel: 'EMAIL', category: 'STATEMENT_READY', subject: '{{clientName}}', body: '{{closingBalanceLine}} · {{lineCount}}' },
    });
  });
  let verified: jest.SpyInstance;
  beforeEach(() => {
    // Bu dosyanın konusu ORTAK dosya kuralıdır: faiz tutarı doğrulanmış sayılır. Kapalı durum: sondaki soru 56-A testi ve E2 spec'i.
    verified = jest.spyOn(interestRate, 'interestAmountsVerified').mockReturnValue(true);
    process.env.CLIENT_STATEMENT_MONTHLY_DELIVERY = 'true';
    delete process.env.CLIENT_STATEMENT_NATIVE_CURRENCY_DELIVERY;
    delete process.env.OUTBOUND_MESSAGING_DISABLED;
    mail.mockReset().mockResolvedValue({ messageId: 'test-only' });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail: mail });
  });
  afterAll(async () => {
    FLAGS.forEach((name, i) => { if (saved[i] === undefined) delete process.env[name]; else process.env[name] = saved[i]; });
    await app?.close();
    if (tenant) {
      await db.client.updateMany({ where: { tenantId: tenant.tenantId }, data: { isActive: false } });
      await db.user.updateMany({ where: { tenantId: tenant.tenantId }, data: { isActive: false } });
    }
    await db?.$disconnect();
  });

  const post = (path: string, data: object = {}) => request(app.getHttpServer()).post(path).set('x-test-user-id', tenant.userId).send(path.includes('/monthly-delivery/') ? { confirmed: true, ...data } : data); // S34 (A): gönderim avukatın açık onayıyla
  const listed = async (clientId: string) => {
    const res = await request(app.getHttpServer()).get(`/client-statements/review/affected?clientId=${clientId}`).set('x-test-user-id', tenant.userId);
    expect(res.status).toBe(200);
    return (res.body.items as { id: string; kind: string; reasons: string[] }[]).map((item) => [item.id, item.kind, item.reasons]);
  };
  const newCase = async (clientId: string, interest: number) => {
    const caseId = await createCase(db, { tenantId: tenant.tenantId, clientId, userId: tenant.userId, fileNumber: `R04F-${suffix}-${++seq}`, currency: 'TRY' });
    await linkClient(db, caseId, clientId, tenant.userId);
    await db.caseLawyer.create({ data: { caseId, lawyerId } });
    if (interest) accrued.set(caseId, interest);
    return caseId;
  };
  /** Bugün tek müvekkilli, dönem içinde (`postedAt` verilirse o tarihte) 5.000 TL alacağı ve 321,45 TL tahakkuk faizi olan dosya. */
  const seed = async (postedAt = inPeriod) => {
    const clientId = await createClient(db, tenant.tenantId, `r04-${suffix}-${++seq}`, `r04-${suffix}-${seq}@example.test`);
    await grantClientFinance(db, tenant.tenantId, tenant.userId, clientId); // soru 17-B: ekstreyi yöneten kişi bu müvekkilde mali izinlidir
    const caseId = await newCase(clientId, 321.45);
    const caseClientId = (await db.caseClient.findFirstOrThrow({ where: { caseId, clientId } })).id;
    await addPostedPayable(db, { tenantId: tenant.tenantId, clientId, caseId, caseClientId, userId: tenant.userId, amount: 5000, currency: 'TRY', postedAt, key: `r04-${suffix}-${seq}` } as never);
    return { clientId, caseId };
  };
  const share = async (caseId: string) => {
    const other = await createClient(db, tenant.tenantId, `r04-ortak-${suffix}-${++seq}`);
    await grantClientFinance(db, tenant.tenantId, tenant.userId, other);
    await linkClient(db, caseId, other, tenant.userId, 'ORTAK_ALACAKLI');
  };
  const makeSet = async (clientId: string): Promise<string> => {
    const res = await post(`/client-statement-sets/client/${clientId}`, body);
    expect([res.status, res.body.message]).toEqual([201, undefined]);
    return res.body.id;
  };
  /** Kalıcı bağ sütunundan önce üretilmiş set. Değiştirilemezlik tetikleyicisi yalnız bu fikstür işleminde devre dışıdır. */
  const makeOldSet = async (clientId: string) => {
    const id = await makeSet(clientId);
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
      await tx.$executeRaw`UPDATE "ClientStatementNativeSet" SET "interestCaseIds" = '{}' WHERE "id" = ${id}`;
    });
    return id;
  };
  const rename = (caseId: string, fileNumber: string) => db.case.update({ where: { id: caseId }, data: { fileNumber } });
  const numberOf = async (caseId: string) => (await db.case.findUniqueOrThrow({ where: { id: caseId } })).fileNumber;
  const recordNumber = (caseId: string, fileNumber: string, action = 'CREATE') =>
    db.auditLog.create({ data: { tenantId: tenant.tenantId, action, entityType: 'CASE', entityId: caseId, userId: tenant.userId, newValues: { fileNumber } } });
  const SET_LISTED = (id: string) => [[id, 'CURRENCY_SET', ['CASE_TOTAL_INTEREST']]];

  describe('etkilenen ekstre listesi — para birimi başına set', () => {
    it('pasif müvekkilin seti listeden düşmez ve pasifliği bildirilir; yenileme reddi değişmez', async () => {
      const f = await seed();
      const id = await makeSet(f.clientId);
      await share(f.caseId);
      const rows = async () => (await request(app.getHttpServer()).get(`/client-statements/review/affected?clientId=${f.clientId}`).set('x-test-user-id', tenant.userId)).body.items;
      const [active] = await rows();
      expect(active).toMatchObject({ id, kind: 'CURRENCY_SET' });
      expect(active).not.toHaveProperty('clientInactive');
      await db.client.update({ where: { id: f.clientId }, data: { isActive: false } });
      expect(await rows()).toEqual([{ ...active, clientInactive: true }]);
      expect((await post(`/client-statement-sets/${id}/supersede`)).status).toBe(404);
    });

    it('yeni set faiz satırının dosyasını kalıcı kimlikle taşır; numara değişse, başka dosyaya geçse de listeden düşmez', async () => {
      const f = await seed();
      const solo = await newCase(f.clientId, 0);
      const id = await makeSet(f.clientId);
      expect((await db.clientStatementNativeSet.findUniqueOrThrow({ where: { id } })).interestCaseIds).toEqual([f.caseId]);
      expect(await listed(f.clientId)).toEqual([]);
      await share(f.caseId);
      expect(await listed(f.clientId)).toEqual(SET_LISTED(id));
      const number = await numberOf(f.caseId);
      await rename(f.caseId, `${number}-YENI`);
      expect(await listed(f.clientId)).toEqual(SET_LISTED(id));
      await rename(solo, number);
      expect(await listed(f.clientId)).toEqual(SET_LISTED(id));
    });

    it('eski set: numarası sonradan değişen ortak dosya listede kalır', async () => {
      const f = await seed();
      const id = await makeOldSet(f.clientId);
      await share(f.caseId);
      expect(await listed(f.clientId)).toEqual(SET_LISTED(id));
      await rename(f.caseId, `YENI-${suffix}-${++seq}`);
      expect(await listed(f.clientId)).toEqual(SET_LISTED(id));
    });

    it('eski set: ortak dosyanın numarası tek müvekkilli kaynak dosyaya geçmişse yanlış dosyaya bağlanıp listeden düşmez', async () => {
      const f = await seed();
      const solo = await newCase(f.clientId, 0);
      const number = await numberOf(f.caseId);
      await recordNumber(solo, await numberOf(solo));
      const id = await makeOldSet(f.clientId);
      await share(f.caseId);
      await rename(f.caseId, `ARA-${suffix}-${++seq}`);
      await rename(solo, number);
      await recordNumber(solo, number, 'UPDATE');
      expect(await listed(f.clientId)).toEqual(SET_LISTED(id));
    });

    it('eski set: faiz satırı, numara geçmişiyle kanıtlı tek müvekkilli dosyanınsa listelenmez; geçmişi yoksa belirsiz sayılıp listelenir', async () => {
      const f = await seed();
      const solo = await newCase(f.clientId, 40);
      accrued.delete(f.caseId);
      await recordNumber(solo, await numberOf(solo));
      const proven = await makeOldSet(f.clientId);
      await share(f.caseId);
      expect(await listed(f.clientId)).toEqual([]);
      await recordNumber(solo, await numberOf(solo), 'UPDATE'); // aynı numarayla kaydedilmiş dosya: değişiklik değildir
      expect(await listed(f.clientId)).toEqual([]);

      const g = await seed();
      const unknown = await newCase(g.clientId, 40);
      accrued.delete(g.caseId);
      const unproven = await makeOldSet(g.clientId);
      await share(g.caseId);
      await db.case.update({ where: { id: unknown }, data: { updatedAt: new Date() } });
      expect(await listed(g.clientId)).toEqual(SET_LISTED(unproven));
      expect(proven).not.toBe(unproven);
    });

    it('faiz satırı taşımayan set, dosyası ortak olsa da listelenmez', async () => {
      const f = await seed();
      accrued.delete(f.caseId);
      await makeSet(f.clientId);
      await share(f.caseId);
      expect(await listed(f.clientId)).toEqual([]);
    });
  });

  /** S34 (A): koşu göndermez; onaya bıraktığı teslimi yetkili avukat onaylar (`run` ikisini birlikte yapar). */
  const run = (clientId: string, now = RUN_AT) => runAndApprove({ db, monthly, native: app.get(ClientStatementNativeMonthlyService), ...tenant }, clientId, now);
  const tasks = (clientId: string) => db.task.findMany({ where: { tenantId: tenant.tenantId, clientId }, select: { dedupeKey: true, title: true, description: true, status: true } });
  const interestLines = (lines: { lineType: string }[]) => lines.filter((line) => line.lineType === 'INFORMATIONAL_ACCRUED_INTEREST').length;

  it('soru 56-A: tek müvekkilli dosyada doğrulanmamış faiz tutarı müvekkile giden belgede yok; kayıtlı ekstre satırında durur', async () => {
    verified.mockRestore();
    const f = await seed();
    const render = jest.spyOn(app.get(ClientStatementPdfService), 'render');
    expect((await run(f.clientId))[0].outcome).toBe('DELIVERED');
    const [printed] = render.mock.calls[0];
    render.mockRestore();
    expect(JSON.stringify(printed)).not.toContain('321.45');
    expect(printed.lines.map((line) => line.informationalAmount)).toEqual([null]);
    expect([printed.closingBalance, mail.mock.calls.length]).toEqual(['5000', 1]);
    const [stored] = await db.clientStatement.findMany({ where: { clientId: f.clientId }, include: { lines: true } });
    expect(stored.lines.filter((line) => line.interestAmount !== null).map((line) => line.interestAmount!.toFixed(2))).toEqual(['321.45']);
  });

  describe('aylık teslim — genel (TL) ekstre', () => {
    const statements = (clientId: string) => db.clientStatement.findMany({ where: { tenantId: tenant.tenantId, clientId }, include: { lines: { orderBy: { id: 'asc' } } }, orderBy: { createdAt: 'asc' } });
    /** Eski kuralla üretilmiş genel ekstre: ortak dosyanın toplam faizi satırda durur. */
    const oldStatement = async (clientId: string) => {
      const res = await post(`/client-statements/client/${clientId}`, body);
      expect([res.status, interestLines(res.body.lines)]).toEqual([201, 1]);
      await db.clientStatement.update({ where: { id: res.body.id }, data: { ruleVersion: null } });
      return res.body.id as string;
    };
    const evidence = async (clientId: string, statementId: string, ledger: object, notification: 'FAILED' | 'SENT' | null) => {
      const dedupeKey = buildMonthlyStatementDedupeKey(statementId, period.periodKey);
      const recipientEmail = (await db.client.findUniqueOrThrow({ where: { id: clientId } })).email!;
      await db.clientStatementDeliveryLedger.create({
        data: { tenantId: tenant.tenantId, clientId, statementId, periodKey: period.periodKey, recipientEmail, dedupeKey, status: 'FAILED', attempts: 1, nextRetryAt: new Date(0), ...ledger } as never,
      });
      if (notification) {
        await db.clientNotification.create({
          data: { tenantId: tenant.tenantId, clientId, channel: 'EMAIL', type: 'STATEMENT_READY', body: 'önceki deneme', status: notification, dedupeKey, sentById: tenant.userId, sentAt: notification === 'SENT' ? new Date() : null } as never,
        });
      }
    };
    const recover = async (action: 'retry' | 'reopen', id: string) => {
      const res = await post(`/client-statements/${id}/monthly-delivery/${action}`);
      expect(res.status).toBe(201);
      return [res.body.target.outcome, res.body.target.reason];
    };

    it('hiç teslim denenmemiş eski ekstre gönderilmez: eski belge aynen kalır, güncel kuralla yeni sürüm üretilir ve bir kez o gider', async () => {
      const f = await seed();
      const old = await oldStatement(f.clientId);
      await share(f.caseId);
      const [snapshot] = await statements(f.clientId);
      const [target] = await run(f.clientId);
      expect([target.outcome, target.statementSource]).toEqual(['DELIVERED', 'GENERATED']);
      const [first, fresh, ...rest] = await statements(f.clientId);
      expect(rest).toEqual([]);
      expect(first).toEqual({ ...snapshot, status: 'SUPERSEDED', supersededById: fresh.id, supersededAt: expect.any(Date) });
      expect([fresh.status, fresh.ruleVersion, interestLines(fresh.lines), fresh.closingBalance.toFixed(2)]).toEqual(['ACTIVE', 2, 0, '5000.00']);
      expect(mail).toHaveBeenCalledTimes(1);
      expect(await db.clientStatementDeliveryLedger.findMany({ where: { clientId: f.clientId }, select: { statementId: true, status: true } })).toEqual([{ statementId: fresh.id, status: 'SENT' }]);
      await run(f.clientId);
      expect(mail).toHaveBeenCalledTimes(1);
      expect(await statements(f.clientId)).toHaveLength(2);
      expect(old).toBe(first.id);
    });

    it('yenilenen ekstrede dönem hareketi kalmıyorsa mevcut boş dönem kuralı geçerlidir: e-posta gitmez', async () => {
      const f = await seed(before);
      await oldStatement(f.clientId);
      await share(f.caseId);
      expect((await run(f.clientId))[0]).toMatchObject({ outcome: 'SKIPPED_EMPTY_PERIOD', statementSource: 'GENERATED' });
      expect(mail).not.toHaveBeenCalled();
      expect((await statements(f.clientId)).map((s) => [s.status, s.lines.length])).toEqual([['SUPERSEDED', 1], ['ACTIVE', 0]]);
    });

    it('eşzamanlı iki koşu tek yeni sürüm üretir ve tek e-posta gönderir', async () => {
      const f = await seed();
      await oldStatement(f.clientId);
      await share(f.caseId);
      const outcomes = (await Promise.all([run(f.clientId), run(f.clientId)])).map(([target]) => target.outcome);
      expect(outcomes).toContain('DELIVERED');
      expect(outcomes).not.toContain('FAILED');
      expect(mail).toHaveBeenCalledTimes(1);
      expect((await statements(f.clientId)).map((s) => s.status)).toEqual(['SUPERSEDED', 'ACTIVE']);
    });

    it('gönderim kapalıyken bekletilmiş eski ekstrenin çıkışı var: koşu insana bırakır, yetkili yeniler, sonraki koşu yalnız yeni sürümü gönderir', async () => {
      const f = await seed();
      const id = await oldStatement(f.clientId);
      process.env.OUTBOUND_MESSAGING_DISABLED = '1';
      expect((await run(f.clientId))[0].outcome).toBe('SKIPPED_OUTBOUND_DISABLED');
      delete process.env.OUTBOUND_MESSAGING_DISABLED;
      await share(f.caseId);
      expect((await run(f.clientId))[0]).toMatchObject({ outcome: 'RECONCILIATION_REQUIRED', reason: RENEWAL });
      expect(mail).not.toHaveBeenCalled();
      expect((await post(`/client-statements/${id}/supersede`, body)).status).toBe(201);
      expect((await run(f.clientId))[0].outcome).toBe('DELIVERED');
      expect(mail).toHaveBeenCalledTimes(1);
      const [, fresh] = await statements(f.clientId);
      expect(await db.clientStatementDeliveryLedger.findMany({ where: { clientId: f.clientId, status: 'SENT' }, select: { statementId: true } })).toEqual([{ statementId: fresh.id }]);
    });

    it('teslimi başlamış eski ekstre ne koşuda ne yetkili tekrarında ne yeniden açmada gider; insana tek görev kalır', async () => {
      const f = await seed();
      const id = await oldStatement(f.clientId);
      await evidence(f.clientId, id, {}, 'FAILED');
      await share(f.caseId);
      const state = async () => JSON.stringify([await statements(f.clientId), await db.clientStatementDeliveryLedger.findMany({ where: { clientId: f.clientId } })]);
      const untouched = await state();
      for (let i = 0; i < 2; i += 1) {
        const [target] = await run(f.clientId);
        expect([target.outcome, target.reason, target.skipTrace]).toEqual(['RECONCILIATION_REQUIRED', RENEWAL, i ? 'ALREADY_RECORDED' : 'CREATED']);
      }
      expect(await recover('retry', id)).toEqual(['RECONCILIATION_REQUIRED', RENEWAL]);
      await db.clientStatementDeliveryLedger.updateMany({ where: { statementId: id }, data: { attempts: 3, nextRetryAt: null } });
      expect(await recover('reopen', id)).toEqual(['RECONCILIATION_REQUIRED', RENEWAL]);
      await db.clientStatementDeliveryLedger.updateMany({ where: { statementId: id }, data: { attempts: 1, nextRetryAt: new Date(0) } });
      expect(mail).not.toHaveBeenCalled();
      expect(JSON.parse(await state())[0]).toEqual(JSON.parse(untouched)[0]);
      const [task, ...others] = await tasks(f.clientId);
      expect([task.status, others.length]).toEqual(['PENDING', 0]);
      expect(task.description).toContain('GÖNDERİLMEDİ');
      for (const trace of [id, f.caseId, '321', '5000', '@example.test']) expect(`${task.title} ${task.description}`).not.toContain(trace);
    });

    it('gönderim kapalıyken bekletilmiş önceki dönem, anahtar açılınca eski belgeyle gitmez', async () => {
      const f = await seed();
      const id = await oldStatement(f.clientId);
      process.env.OUTBOUND_MESSAGING_DISABLED = '1';
      expect((await run(f.clientId))[0].outcome).toBe('SKIPPED_OUTBOUND_DISABLED');
      delete process.env.OUTBOUND_MESSAGING_DISABLED;
      expect(await db.clientStatementDeliveryLedger.count({ where: { statementId: id } })).toBe(1);
      await share(f.caseId);
      accrued.clear();
      // S34 (A): sonraki ayın koşusu bekleyen dönemi hiç ele almaz; avukat onaylasa da eski belge gitmez.
      expect((await run(f.clientId, NEXT_RUN_AT)).filter((target) => target.reason === RENEWAL)).toEqual([]);
      expect(await recover('retry', id)).toEqual(['RECONCILIATION_REQUIRED', RENEWAL]);
      const sentKeys = (await db.clientNotification.findMany({ where: { clientId: f.clientId } })).map((n) => n.dedupeKey);
      expect(sentKeys).not.toContain(buildMonthlyStatementDedupeKey(id, period.periodKey));
    });

    it('kanıtı "gönderildi" olan eski ekstre bugünkü gibi uzlaştırılır; yenilenmez, ikinci e-posta ve görev doğmaz', async () => {
      const f = await seed();
      const id = await oldStatement(f.clientId);
      await evidence(f.clientId, id, { status: 'PENDING', reservedAt: new Date(), nextRetryAt: null }, 'SENT');
      await share(f.caseId);
      expect((await run(f.clientId))[0].outcome).toBe('RECONCILED');
      expect(mail).not.toHaveBeenCalled();
      expect(await tasks(f.clientId)).toEqual([]);
      expect(await statements(f.clientId)).toHaveLength(1);
    });

    it('dosya hâlâ tek müvekkilliyse eski ekstre bugünkü gibi yeniden kullanılır ve gider', async () => {
      const f = await seed();
      await oldStatement(f.clientId);
      expect((await run(f.clientId))[0]).toMatchObject({ outcome: 'DELIVERED', statementSource: 'REUSED' });
      expect(await statements(f.clientId)).toHaveLength(1);
    });
  });

  describe('aylık teslim — para birimi başına set', () => {
    beforeEach(() => { process.env.CLIENT_STATEMENT_NATIVE_CURRENCY_DELIVERY = 'true'; });
    const sets = (clientId: string) => db.clientStatementNativeSet.findMany({ where: { clientId }, include: { documents: true }, orderBy: { createdAt: 'asc' } });
    const informational = (set: Awaited<ReturnType<typeof sets>>[number]) =>
      set.documents.flatMap((doc) => (doc.render as any).lines).filter((line: any) => line.informationalAmount !== null).length;

    it('teslimi başlamamış eski set bütünüyle yenilenir ve bir kez yenisi gider; eski set ve belgeleri aynen kalır', async () => {
      const f = await seed();
      const old = await makeOldSet(f.clientId);
      await share(f.caseId);
      const [snapshot] = await sets(f.clientId);
      const [target] = await run(f.clientId);
      expect([target.outcome, target.statementSource]).toEqual(['DELIVERED', 'GENERATED']);
      const [first, fresh, ...rest] = await sets(f.clientId);
      expect(rest).toEqual([]);
      expect(first).toEqual({ ...snapshot, status: 'SUPERSEDED', supersededById: fresh.id, closedAt: expect.any(Date) });
      expect([informational(first), informational(fresh), fresh.status, first.id]).toEqual([1, 0, 'ACTIVE', old]);
      await run(f.clientId);
      expect(mail).toHaveBeenCalledTimes(1);
    });

    it('teslimi başlamış eski set koşuda, tekrar denemede ve yeniden açmada gitmez; insana tek görev kalır', async () => {
      const f = await seed();
      const id = await makeOldSet(f.clientId);
      mail.mockRejectedValueOnce(Object.assign(new Error('kesin ret'), { responseCode: 550 }));
      expect((await run(f.clientId))[0].outcome).toBe('FAILED');
      expect(mail).toHaveBeenCalledTimes(1);
      await db.clientStatementNativeDelivery.updateMany({ where: { setId: id }, data: { nextRetryAt: new Date(0) } });
      await share(f.caseId);
      const [target] = await run(f.clientId);
      expect([target.outcome, target.reason, target.skipTrace]).toEqual(['RECONCILIATION_REQUIRED', RENEWAL, 'CREATED']);
      const retry = await post(`/client-statement-sets/${id}/monthly-delivery/retry`);
      expect([retry.status, retry.body.target?.outcome, retry.body.target?.reason]).toEqual([201, 'RECONCILIATION_REQUIRED', RENEWAL]);
      await db.clientStatementNativeDelivery.updateMany({ where: { setId: id }, data: { nextRetryAt: null, attempts: 3 } });
      const reopen = await post(`/client-statement-sets/${id}/monthly-delivery/reopen`);
      expect([reopen.status, reopen.body.target?.outcome, reopen.body.target?.reason]).toEqual([201, 'RECONCILIATION_REQUIRED', RENEWAL]);
      expect(mail).toHaveBeenCalledTimes(1);
      expect((await sets(f.clientId)).map((s) => [s.id, s.status])).toEqual([[id, 'ACTIVE']]);
      expect(await tasks(f.clientId)).toHaveLength(1);
      expect(await db.clientStatementNativeDelivery.findMany({ where: { setId: id }, select: { dedupeKey: true, status: true } }))
        .toEqual([{ dedupeKey: nativeMonthlyDedupeKey(tenant.tenantId, f.clientId, period.periodKey), status: 'FAILED' }]);
    });

    it('bekletilmiş önceki dönemin seti, anahtar açılınca eski belgeyle gitmez', async () => {
      const f = await seed();
      const id = await makeOldSet(f.clientId);
      process.env.OUTBOUND_MESSAGING_DISABLED = '1';
      expect((await run(f.clientId))[0].outcome).toBe('SKIPPED_OUTBOUND_DISABLED');
      delete process.env.OUTBOUND_MESSAGING_DISABLED;
      await share(f.caseId);
      expect((await run(f.clientId, NEXT_RUN_AT)).filter((target) => target.reason === RENEWAL)).toEqual([]);
      const approval = await post(`/client-statement-sets/${id}/monthly-delivery/retry`);
      expect([approval.body.target?.outcome, approval.body.target?.reason]).toEqual(['RECONCILIATION_REQUIRED', RENEWAL]);
      expect(await db.clientNotification.count({ where: { dedupeKey: nativeMonthlyDedupeKey(tenant.tenantId, f.clientId, period.periodKey) } })).toBe(0);
      expect((await sets(f.clientId)).find((s) => s.id === id)?.status).toBe('ACTIVE');
    });

    it('ortak faiz denetimi 5 saniyeyi aşsa da teslim sahiplenmesi düşmez; tek e-posta gider', async () => {
      const f = await seed();
      await makeSet(f.clientId);
      const original = sharedInterest.sharedInterestCheck;
      const spy = jest.spyOn(sharedInterest, 'sharedInterestCheck').mockImplementation((...args) => {
        const check = original(...args);
        return { ...check, set: async (set) => { await new Promise((done) => setTimeout(done, 5_500)); return check.set(set); } };
      });
      try {
        const [target] = await run(f.clientId);
        expect([target.outcome, target.reason]).toEqual(['DELIVERED', undefined]);
      } finally {
        spy.mockRestore();
      }
      expect(mail).toHaveBeenCalledTimes(1);
    });

    /** Müvekkilin dönemde hareketi ve devri yok: seti yalnız sonradan ortak olan dosyanın toplam faizi açmıştır. */
    const interestOnlySet = async () => {
      const clientId = await createClient(db, tenant.tenantId, `r04-${suffix}-${++seq}`, `r04-${suffix}-${seq}@example.test`);
      await grantClientFinance(db, tenant.tenantId, tenant.userId, clientId); // soru 17-B: ekstreyi yöneten kişi bu müvekkilde mali izinlidir
      const caseId = await newCase(clientId, 321.45);
      const id = await makeSet(clientId);
      await share(caseId);
      return { clientId, caseId, id };
    };

    it('yalnız ortak dosyanın toplam faizinden oluşan set: koşu yeni sürüm üretemeyince insana tek görev kalır; elle yenileme nedeni ve çıkışı söyler', async () => {
      const f = await interestOnlySet();
      const snapshot = await sets(f.clientId);
      for (let i = 0; i < 2; i += 1) {
        const [target, ...others] = await run(f.clientId);
        expect([target.outcome, target.reason, target.statementSource, target.skipTrace, others.length])
          .toEqual(['RECONCILIATION_REQUIRED', RENEWAL, 'NONE', i ? 'ALREADY_RECORDED' : 'CREATED', 0]);
      }
      expect(mail).not.toHaveBeenCalled();
      expect(await db.clientStatementNativeDelivery.count({ where: { clientId: f.clientId } })).toBe(0);
      const [task, ...more] = await tasks(f.clientId);
      expect([task.status, more.length]).toEqual(['PENDING', 0]);
      expect(task.description).toContain('GÖNDERİLMEDİ');
      expect(task.description).toMatch(/hareket.*devir.*yok/);
      expect(task.description).toContain('geçersiz kılın');
      expect(task.description).not.toContain('teslim kaydı bulunduğundan');
      for (const trace of [f.id, f.caseId, '321', '@example.test']) expect(`${task.title} ${task.description}`).not.toContain(trace);

      const renewal = await post(`/client-statement-sets/${f.id}/supersede`);
      expect([renewal.status, renewal.body.code]).toEqual([400, 'E2_EMPTY_PERIOD']);
      expect(renewal.body.message).toMatch(/hareket.*devir.*yok.*geçersiz kılın/);
      expect(await sets(f.clientId)).toEqual(snapshot);
      expect(await listed(f.clientId)).toEqual(SET_LISTED(f.id));

      // İletinin gösterdiği çıkış gerçekten çalışır: set geçersiz kılınınca listeden düşer, koşu olağan boş döneme döner.
      expect((await post(`/client-statement-sets/${f.id}/void`, { note: 'Dönemde bu müvekkile ait hareket yok' })).status).toBe(201);
      expect(await listed(f.clientId)).toEqual([]);
      expect((await run(f.clientId))[0].outcome).toBe('SKIPPED_EMPTY_PERIOD');
      expect(await tasks(f.clientId)).toHaveLength(1);
      expect(mail).not.toHaveBeenCalled();
    });

    it('eşzamanlı iki koşu yenilenemeyen set için tek görev bırakır; set değişmez, e-posta gitmez', async () => {
      const f = await interestOnlySet();
      const targets = (await Promise.all([run(f.clientId), run(f.clientId)])).map(([target]) => target);
      expect(targets.map((target) => target.reason)).toEqual([RENEWAL, RENEWAL]);
      expect(targets.map((target) => target.skipTrace).sort()).toEqual(['ALREADY_RECORDED', 'CREATED']);
      expect((await sets(f.clientId)).map((s) => [s.id, s.status])).toEqual([[f.id, 'ACTIVE']]);
      expect(mail).not.toHaveBeenCalled();
    });

    it('yenileme başka bir dosyanın kaynağı kanıtlanamadığı için reddedilirse de set gitmez ve insana görev kalır', async () => {
      const f = await seed();
      const id = await makeSet(f.clientId);
      await share(f.caseId);
      failing.add(await newCase(f.clientId, 0));
      const [target] = await run(f.clientId);
      expect([target.outcome, target.reason, target.skipTrace]).toEqual(['RECONCILIATION_REQUIRED', RENEWAL, 'CREATED']);
      const [task] = await tasks(f.clientId);
      expect(task.description).toContain('kaynak kayıtları');
      expect(task.description).not.toMatch(/devir.*yok|teslim kaydı bulunduğundan/);
      expect((await sets(f.clientId)).map((s) => [s.id, s.status])).toEqual([[id, 'ACTIVE']]);
      expect(mail).not.toHaveBeenCalled();
    });

    it('hareketi, devri ve faizi olmayan dönemde yeni set isteği nedeni yazar; geçersiz kılınacak bir set varmış gibi konuşmaz', async () => {
      const clientId = await createClient(db, tenant.tenantId, `r04-${suffix}-${++seq}`);
      await grantClientFinance(db, tenant.tenantId, tenant.userId, clientId); // soru 17-B: ekstreyi yöneten kişi bu müvekkilde mali izinlidir
      const caseId = await newCase(clientId, 0);
      await share(caseId);
      const res = await post(`/client-statement-sets/client/${clientId}`, body);
      expect([res.status, res.body.code]).toEqual([400, 'E2_EMPTY_PERIOD']);
      expect(res.body.message).toMatch(/hareket.*devir.*yok/);
      expect(res.body.message).not.toContain('geçersiz kılın');
      expect(await sets(clientId)).toEqual([]);
      // Koşu seti gördükten sonra biri geçersiz kılarsa: bu bir arıza değil, olağan boş dönemdir; görev doğmaz.
      const target = await app.get(ClientStatementNativeMonthlyService).process(tenant.tenantId, clientId, period, RUN_AT);
      expect([target.outcome, target.reason]).toEqual(['SKIPPED_EMPTY_PERIOD', undefined]);
      expect(await tasks(clientId)).toEqual([]);
    });

    describe('gönderim kapalı olduğu için bekletilen (hiç denenmemiş) set', () => {
      const deliveries = (clientId: string) => db.clientStatementNativeDelivery.findMany({
        where: { clientId }, select: { setId: true, memberHash: true, periodKey: true, status: true, attempts: true, lastAttemptAt: true }, orderBy: { periodKey: 'asc' } });
      const hold = async (clientId: string) => {
        process.env.OUTBOUND_MESSAGING_DISABLED = '1';
        expect((await run(clientId))[0].outcome).toBe('SKIPPED_OUTBOUND_DISABLED');
        delete process.env.OUTBOUND_MESSAGING_DISABLED;
        expect(await deliveries(clientId)).toMatchObject([{ status: 'FAILED', attempts: 0, lastAttemptAt: null }]);
      };
      const heldSet = async () => {
        const f = await seed();
        const id = await makeOldSet(f.clientId);
        await hold(f.clientId);
        return { ...f, id };
      };
      const audits = async (setId: string) => (await db.auditLog.findMany({ where: { entityType: 'ClientStatementNativeSet', entityId: setId }, orderBy: { createdAt: 'asc' } }));

      it('yetkili yeniler: eski belge aynen kalır, bekleyen teslim yeni sürüme geçer ve avukat onayı yalnız yeni sürümü bir kez gönderir', async () => {
        const f = await heldSet();
        await share(f.caseId);
        expect(await listed(f.clientId)).toEqual(SET_LISTED(f.id));
        const [snapshot] = await sets(f.clientId);
        const renewal = await post(`/client-statement-sets/${f.id}/supersede`);
        expect([renewal.status, renewal.body.message]).toEqual([201, undefined]);
        expect(renewal.body.deliveries).toMatchObject([{ status: 'FAILED', attempts: 0 }]);
        const [first, fresh, ...rest] = await sets(f.clientId);
        expect(rest).toEqual([]);
        expect(first).toEqual({ ...snapshot, status: 'SUPERSEDED', supersededById: fresh.id, closedAt: expect.any(Date) });
        expect([informational(first), informational(fresh)]).toEqual([1, 0]);
        expect(await deliveries(f.clientId)).toMatchObject([{ setId: fresh.id, memberHash: fresh.memberHash, status: 'FAILED', attempts: 0 }]);
        expect((await audits(fresh.id)).find((a) => a.action === 'CREATE')?.metadata).toMatchObject({ supersedesSetId: f.id, heldDeliveryMoved: true });
        expect(await listed(f.clientId)).toEqual([]);
        expect(mail).not.toHaveBeenCalled(); // yenilemenin kendisi gönderim yapmaz

        // Dönem geçmiş olsa da bekleyen teslim kaybolmaz: avukat onayı yeni sürümü gönderir, sonraki ayın koşusu ikinci kez göndermez.
        const approval = await post(`/client-statement-sets/${fresh.id}/monthly-delivery/retry`);
        expect(approval.body.target?.outcome).toBe('DELIVERED');
        for (let i = 0; i < 2; i += 1) await run(f.clientId, NEXT_RUN_AT);
        expect((await deliveries(f.clientId))[0]).toMatchObject({ setId: fresh.id, periodKey: period.periodKey, status: 'SENT', attempts: 1 });
        const sent = await db.clientNotification.findMany({ where: { dedupeKey: nativeMonthlyDedupeKey(tenant.tenantId, f.clientId, period.periodKey) } });
        expect(sent.map((n) => n.status)).toEqual(['SENT']);
        expect(await tasks(f.clientId)).toEqual([]);
      });

      it('dönemin kendi koşusu bekletilmiş seti gönderim açılınca güncel kuralla yeniler ve yalnız yenisini gönderir', async () => {
        const f = await heldSet();
        await share(f.caseId);
        const [target] = await run(f.clientId);
        expect([target.outcome, target.statementSource, target.reason]).toEqual(['DELIVERED', 'GENERATED', undefined]);
        const [first, fresh] = await sets(f.clientId);
        expect([first.id, first.status, fresh.status, informational(fresh)]).toEqual([f.id, 'SUPERSEDED', 'ACTIVE', 0]);
        expect(await deliveries(f.clientId)).toMatchObject([{ setId: fresh.id, status: 'SENT', attempts: 1 }]);
        expect(mail).toHaveBeenCalledTimes(1);
      });

      it('yetkili geçersiz kılar: bekleyen teslim iziyle birlikte kalkar, set gitmez ve dönemin olağan yolu tıkanmaz', async () => {
        const f = await heldSet();
        await share(f.caseId);
        const voided = await post(`/client-statement-sets/${f.id}/void`, { note: 'Eski kuralla üretilmiş' });
        expect([voided.status, voided.body.status]).toEqual([201, 'VOID']);
        expect(await deliveries(f.clientId)).toEqual([]);
        expect((await audits(f.id)).map((a) => (a.metadata as any)?.outcome).filter(Boolean)).toEqual(['HELD_OUTBOUND_DISABLED', 'HELD_RELEASED']);
        expect(await listed(f.clientId)).toEqual([]);
        expect((await run(f.clientId))[0]).toMatchObject({ outcome: 'DELIVERED', statementSource: 'GENERATED' });
        expect(mail).toHaveBeenCalledTimes(1);
        expect(await db.clientNotification.count({ where: { dedupeKey: nativeMonthlyDedupeKey(tenant.tenantId, f.clientId, period.periodKey) } })).toBe(0);
      });

      it('yenilenemeyen bekletilmiş sette görevin gösterdiği çıkış (geçersiz kılma) çalışır', async () => {
        const clientId = await createClient(db, tenant.tenantId, `r04-${suffix}-${++seq}`, `r04-${suffix}-${seq}@example.test`);
        await grantClientFinance(db, tenant.tenantId, tenant.userId, clientId); // soru 17-B: ekstreyi yöneten kişi bu müvekkilde mali izinlidir
        const caseId = await newCase(clientId, 321.45);
        const id = await makeSet(clientId);
        await hold(clientId);
        await share(caseId);
        const [target] = await run(clientId);
        expect([target.outcome, target.reason, target.skipTrace]).toEqual(['RECONCILIATION_REQUIRED', RENEWAL, 'CREATED']);
        expect((await tasks(clientId))[0].description).toMatch(/devir yok.*geçersiz kılın/);
        expect(await deliveries(clientId)).toMatchObject([{ setId: id, status: 'FAILED', attempts: 0 }]);
        expect((await post(`/client-statement-sets/${id}/void`, { note: 'Hareket yok' })).status).toBe(201);
        expect((await run(clientId))[0].outcome).toBe('SKIPPED_EMPTY_PERIOD');
        expect(mail).not.toHaveBeenCalled();
      });

      it('denenmemiş setin görevi yenilenebildiğini söyler; sonraki ayın koşusu bekleyen seti ele almaz (S34-A)', async () => {
        const f = await heldSet();
        await share(f.caseId);
        expect((await run(f.clientId, NEXT_RUN_AT)).filter((target) => target.reason === RENEWAL)).toEqual([]);
        expect(await tasks(f.clientId)).toEqual([]);
        const task = buildMonthlyStatementRenewalTask({ tenantId: tenant.tenantId, clientId: f.clientId, clientName: 'Sentetik', periodKey: period.periodKey });
        expect(task.description).toMatch(/hiç denenmemiş.*yenilen/);
        expect(task.description).toMatch(/denenmiş.*reddedilir/);
        expect((await post(`/client-statement-sets/${f.id}/supersede`)).status).toBe(201);
      });

      it.each([
        ['denenmiş ve başarısız', { attempts: 1, lastAttemptAt: new Date(0) }],
        ['sonucu belirsiz', { status: 'PENDING', attempts: 1, reservedAt: new Date(0) }],
        ['gönderilmiş', { status: 'SENT', attempts: 1, sentAt: new Date(0) }],
        ['nedeni bilinmeyen', { attempts: 0, lastError: 'native-delivery-failed' }],
        ['nedeni yazılmamış', { attempts: 0, lastError: null }],
      ])('%s teslimin seti yenilenemez ve geçersiz kılınamaz; hiçbir şey değişmez', async (_state, data) => {
        const f = await heldSet();
        await db.clientStatementNativeDelivery.updateMany({ where: { setId: f.id }, data: data as never });
        const state = async () => JSON.stringify([await sets(f.clientId), await db.clientStatementNativeDelivery.findMany({ where: { clientId: f.clientId } })]);
        const untouched = await state();
        for (const res of [await post(`/client-statement-sets/${f.id}/supersede`), await post(`/client-statement-sets/${f.id}/void`, { note: 'x' })]) {
          expect([res.status, res.body.message]).toEqual([409, 'E2_DELIVERY_BOUND_SET']);
        }
        expect(await state()).toBe(untouched);
      });

      /** Dönem kilidini tutar, işleri sırayla gerçek kilit kuyruğuna sokar, sonra bırakır. */
      const inLockOrder = async (clientId: string, ...jobs: (() => PromiseLike<any>)[]) => {
        const waiting = async () => Number((await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`)[0].n);
        let started: Promise<any>[] = [];
        await db.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${nativeMonthlyLockKey(tenant.tenantId, clientId, period.periodKey)}, 0))`;
          for (const job of jobs) {
            started = [...started, Promise.resolve(job()).then((value) => value, (error) => ({ error }))];
            for (let i = 0; (await waiting()) < started.length; i += 1) {
              if (i > 400) throw new Error('iş kilit kuyruğuna girmedi');
              await new Promise((done) => setTimeout(done, 25));
            }
          }
        }, { timeout: 60_000 });
        return Promise.all(started);
      };
      const deliver = (setId: string) => () => (app.get(ClientStatementNativeMonthlyService) as any).deliver(tenant.tenantId, setId, RUN_AT, { userId: tenant.userId, role: 'ADMIN' });
      const supersede = (setId: string) => () => post(`/client-statement-sets/${setId}/supersede`).then((res) => res);
      const voidSet = (setId: string) => () => post(`/client-statement-sets/${setId}/void`, { note: 'x' }).then((res) => res);

      it.each([['yenileme', supersede], ['geçersiz kılma', voidSet]] as const)('%s, önce gelen gönderimi görmeden seti kapatamaz (gerçek kilit)', async (_name, change) => {
        const waitingSet = await heldSet();
        const [sent, refused] = await inLockOrder(waitingSet.clientId, deliver(waitingSet.id), change(waitingSet.id));
        expect([sent.outcome, refused.status]).toEqual(['DELIVERED', 409]);
        expect((await sets(waitingSet.clientId)).map((s) => [s.id, s.status])).toEqual([[waitingSet.id, 'ACTIVE']]);

        const f = await seed(); // ilk teslim kaydı, değişiklik kilidi beklerken doğar
        const id = await makeSet(f.clientId);
        const [first, second] = await inLockOrder(f.clientId, deliver(id), change(id));
        expect([first.outcome, second.status]).toEqual(['DELIVERED', 409]);
        expect((await sets(f.clientId)).map((s) => [s.id, s.status])).toEqual([[id, 'ACTIVE']]);
        expect(await deliveries(f.clientId)).toMatchObject([{ setId: id, status: 'SENT' }]);
        expect(mail).toHaveBeenCalledTimes(2);
      });

      it.each([['yenileme', supersede], ['geçersiz kılma', voidSet]] as const)('önce gelen %s bekletilmiş eski seti gönderimden alır (gerçek kilit)', async (_name, change) => {
        const f = await heldSet();
        const [changed, stopped] = await inLockOrder(f.clientId, change(f.id), deliver(f.id));
        expect([changed.status, stopped.error?.message]).toEqual([201, 'E2_SET_CHANGED']);
        expect(mail).not.toHaveBeenCalled();
        expect((await deliveries(f.clientId)).filter((row) => row.setId === f.id || row.status !== 'FAILED')).toEqual([]);
      });
    });
  });
});
