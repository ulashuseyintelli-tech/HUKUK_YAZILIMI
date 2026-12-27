import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import {
  addExpenseRequest,
  addLedgerRow,
  cleanupTenant,
  createCase,
  createClient,
  createTenantWithUser,
  linkClient,
  type TenantFixture,
} from '../../../../test/client-currency-fixture';
import { PrismaService } from '@/prisma/prisma.service';
import { NotificationDispatcherService } from '@/modules/client-notification/notification-dispatcher.service';
import { OfficeService } from '@/modules/office/office.service';
import { AuditService } from '@/modules/audit/audit.service';
import { CaseBalanceService } from '@/modules/interest-engine/orchestration/case-balance.service';
import { OfficeApprovalService } from '../../office-approval/office-approval.service';
import { ClientStatementController } from '../client-statement.controller';
import { ClientStatementService } from '../client-statement.service';
import { ClientStatementMonthlyDeliveryService } from '../client-statement-monthly-delivery.service';
import { ClientStatementPdfService } from '../client-statement-pdf.service';
import { resolvePreviousMonthPeriod } from '../client-statement-monthly-period';
import { buildMonthlyStatementSkipDedupeKey } from '../client-statement-monthly-skip-trace';
import { grantClientFinance } from '../../../../test/finance-access';

/**
 * F07 R03 PR-8 — GERÇEK HTTP + atılabilir PostgreSQL kabulü. Bütün veri sentetiktir; gerçek e-posta / SMS / banka yoktur
 * (teslim portu bu modülde bağlı değildir; dağıtıcı taklittir).
 *
 * (8.3) İptal edilmiş masraf talebi DOSYA ekstresine girmez; müvekkil düzeyi ekstreyle eşitlenir. İptal edilmiş TL dışı talep
 *       dosya ekstresini reddettirmez. Tahakkuk fişi / BalanceLedger / bakiye DEĞİŞMEZ (süzgeç yalnız iki okumadadır).
 *       `ExpenseRequest.status` zorunlu enum olduğundan `{ not: 'CANCELLED' }` süzgecinde boş (NULL) satır tuzağı doğmaz.
 * (8.4) E-postasız müvekkilde aylık ekstre atlaması (büro, müvekkil, dönem) başına TEK kalıcı görev bırakır. Yeniden koşu ve
 *       eşzamanlı koşu mükerrer üretmez; ekstre, teslim defteri ve bildirim yazılmaz; e-posta eklenmesi görevi kapatmaz.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) {
  throw new Error('CLIENT-STATEMENT-F07 DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
}
const describeWithDisposableDb = TEST_DB_URL ? describe : describe.skip;

const PRODUCTION_VALIDATION_OPTIONS = { whitelist: true, forbidNonWhitelisted: true, transform: true } as const;

/** JwtStrategy → validateUser sözleşmesi: req.user veritabanından okunan tam User satırı; pasif kullanıcı reddedilir. */
class DbUserIdentityGuard implements CanActivate {
  constructor(private readonly db: () => PrismaClient) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const user = await this.db().user.findUnique({ where: { id: String(req.headers['x-test-user-id']) }, include: { tenant: true } });
    if (!user || !user.isActive) throw new UnauthorizedException();
    req.user = user;
    return true;
  }
}

const PERIOD = { periodStart: '2026-06-01T00:00:00.000Z', periodEnd: '2026-06-30T23:59:59.000Z' };
const BEFORE_PERIOD = new Date('2026-05-10T10:00:00.000Z');
const IN_PERIOD = new Date('2026-06-10T10:00:00.000Z');
const IN_PERIOD_LATE = new Date('2026-06-20T10:00:00.000Z');

describeWithDisposableDb('F07 PR-8: iptal talep dosya ekstresinde + e-postasız aylık ekstre izi (HTTP + disposable PostgreSQL)', () => {
  jest.setTimeout(240_000);

  let prisma: PrismaClient;
  let app: INestApplication;
  let t1: TenantFixture;
  let t2: TenantFixture;
  const suffix = randomUUID().slice(0, 8);
  let seq = 0;
  const dispatcher = { dispatch: jest.fn().mockResolvedValue({ status: 'sent' }) };
  const savedMonthlyEnv = process.env.CLIENT_STATEMENT_MONTHLY_DELIVERY;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await prisma.$connect();
    const moduleRef = await Test.createTestingModule({
      controllers: [ClientStatementController],
      providers: [
        ClientStatementService,
        ClientStatementMonthlyDeliveryService,
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationDispatcherService, useValue: dispatcher },
        { provide: OfficeService, useValue: { getOfficeIdentity: jest.fn().mockResolvedValue({ name: 'CI Büro' }) } },
        { provide: AuditService, useValue: new AuditService(prisma as any) },
        { provide: CaseBalanceService, useValue: { computeCaseBalance: jest.fn().mockResolvedValue({ currencyResults: [] }) } },
        { provide: OfficeApprovalService, useValue: { isApproverEligible: jest.fn().mockResolvedValue(true) } },
        { provide: ClientStatementPdfService, useValue: {} },
      ],
    })
      .overrideGuard(AuthGuard('jwt'))
      .useValue(new DbUserIdentityGuard(() => prisma))
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe(PRODUCTION_VALIDATION_OPTIONS));
    await app.init();
    // Eşzamanlı isteklerde supertest'in paylaşılan sunucuyu ilk yanıtta kapatmaması için uygulama kendi portunda dinler.
    await app.listen(0, '127.0.0.1');

    t1 = await createTenantWithUser(prisma, suffix, 'f07a');
    t2 = await createTenantWithUser(prisma, suffix, 'f07b');
  });

  afterAll(async () => {
    if (savedMonthlyEnv === undefined) delete process.env.CLIENT_STATEMENT_MONTHLY_DELIVERY;
    else process.env.CLIENT_STATEMENT_MONTHLY_DELIVERY = savedMonthlyEnv;
    await app?.close();
    for (const t of [t1, t2]) if (t) {
      await prisma.taskHistoryEvent.deleteMany({ where: { tenantId: t.tenantId } });
      await cleanupTenant(prisma, t.tenantId);
    }
    await prisma?.$disconnect();
  });

  const http = () => request(app.getHttpServer());
  const post = (path: string, body: object, user: TenantFixture = t1) => http().post(path).set('x-test-user-id', user.userId).send(body);
  const next = () => `${suffix}-${(seq += 1)}`;

  async function setup(label: string, tenant: TenantFixture = t1, email?: string) {
    const clientId = await createClient(prisma, tenant.tenantId, `${label}-${next()}`, email);
    await grantClientFinance(prisma, tenant.tenantId, tenant.userId, clientId); // soru 17-B: ekstreyi yöneten kişi bu müvekkilde mali izinlidir
    const caseId = await createCase(prisma, { tenantId: tenant.tenantId, clientId, userId: tenant.userId, fileNumber: `CI-F07-${label}-${next()}`, currency: 'TRY' });
    const caseClientId = await linkClient(prisma, caseId, clientId, tenant.userId);
    return { tenant, clientId, caseId, caseClientId };
  }

  const requestLines = (statementId: string) =>
    prisma.clientStatementLine.findMany({ where: { statementId, refType: 'ExpenseRequest' }, orderBy: { lineDate: 'asc' } });

  describe('(8.3) iptal edilmiş masraf talebi dosya ekstresine girmez', () => {
    const caseStatement = (f: { caseId: string; clientId: string }, extra: object = {}) =>
      post(`/client-statements/case/${f.caseId}`, { clientId: f.clientId, ...PERIOD, ...extra });
    const clientStatement = (clientId: string) => post(`/client-statements/client/${clientId}`, PERIOD);

    /** Avans defteri: açılış devri 100, dönem içi +500 ve −120. */
    async function seedLedger(f: { caseId: string }) {
      const base = { tenantId: t1.tenantId, caseId: f.caseId };
      await addLedgerRow(prisma, { ...base, amount: 100, currency: 'TRY', createdAt: BEFORE_PERIOD });
      await addLedgerRow(prisma, { ...base, amount: 500, currency: 'TRY', createdAt: IN_PERIOD });
      await addLedgerRow(prisma, { ...base, amount: -120, currency: 'TRY', createdAt: IN_PERIOD_LATE });
    }
    async function addRequest(f: { caseId: string; clientId: string }, amount: number, currency: string, createdAt: Date, cancelled = false) {
      const id = await addExpenseRequest(prisma, { tenantId: t1.tenantId, caseId: f.caseId, clientId: f.clientId, userId: t1.userId, amount, currency, createdAt });
      if (cancelled) await prisma.expenseRequest.update({ where: { id }, data: { status: 'CANCELLED' } });
      return id;
    }
    async function financialState(caseId: string) {
      const rows = await prisma.balanceLedger.findMany({ where: { tenantId: t1.tenantId, caseBalance: { caseId } }, orderBy: { id: 'asc' } });
      const balance = await prisma.caseBalance.findFirstOrThrow({ where: { tenantId: t1.tenantId, caseId } });
      return {
        ledgerCount: rows.length,
        ledgerSum: rows.reduce((sum, row) => sum.plus(row.amount), new Prisma.Decimal(0)).toFixed(2),
        ledgerRows: rows.map(row => `${row.id}|${row.type}|${row.amount.toFixed(2)}|${row.currency}|${row.entryKind ?? ''}`),
        balance: balance.balance.toFixed(2),
        requests: (await prisma.expenseRequest.findMany({ where: { tenantId: t1.tenantId, caseId }, orderBy: { id: 'asc' } }))
          .map(row => `${row.id}|${row.status}|${row.totalAmount.toFixed(2)}|${row.currency}`),
      };
    }

    it('gönderilmiş + iptal edilmiş talep: dosya ekstresinde TEK talep satırı (gönderilmiş olan); "işlemde" notu yok; defter ve bakiye değişmez', async () => {
      const f = await setup('iptal');
      await seedLedger(f);
      const sentId = await addRequest(f, 250, 'TRY', IN_PERIOD);
      const cancelledId = await addRequest(f, 333, 'TRY', IN_PERIOD_LATE, true);
      const before = await financialState(f.caseId);

      const res = await caseStatement(f);

      expect(res.status).toBe(201);
      const lines = await requestLines(res.body.id);
      expect(lines.map(line => line.refId)).toEqual([sentId]);
      expect(lines.map(line => line.refId)).not.toContain(cancelledId);
      expect(lines[0]).toMatchObject({ lineType: 'EXPENSE_REQUESTED' });
      expect(lines[0].debit.toFixed(2)).toBe('0.00');
      expect(lines[0].credit.toFixed(2)).toBe('0.00');
      expect(lines[0].note).toContain('250,00 TL (gönderildi)');
      const all = await prisma.clientStatementLine.findMany({ where: { statementId: res.body.id } });
      expect(all.some(line => (line.note ?? '').includes('işlemde'))).toBe(false);
      expect(all.some(line => (line.note ?? '').includes('333,00'))).toBe(false);
      // Tahakkuk fişi / defter / bakiye: ekstre yalnız okur. Açılış ve kapanış yalnız defterden yürür (100 → 480).
      const header = await prisma.clientStatement.findUniqueOrThrow({ where: { id: res.body.id } });
      expect(header.openingBalance.toFixed(2)).toBe('100.00');
      expect(header.closingBalance.toFixed(2)).toBe('480.00');
      expect(await financialState(f.caseId)).toEqual(before);
      expect(before).toMatchObject({ ledgerCount: 3, ledgerSum: '480.00', balance: '480.00' });
    });

    it('dosya ekstresi ile müvekkil düzeyi ekstre aynı talep kümesini gösterir (ikisi de iptal edilmişi dışlar)', async () => {
      const f = await setup('esit');
      await seedLedger(f);
      const sentId = await addRequest(f, 250, 'TRY', IN_PERIOD);
      await addRequest(f, 333, 'TRY', IN_PERIOD_LATE, true);

      const caseRes = await caseStatement(f);
      const clientRes = await clientStatement(f.clientId);

      expect(caseRes.status).toBe(201);
      expect(clientRes.status).toBe(201);
      const caseIds = (await requestLines(caseRes.body.id)).map(line => line.refId);
      const clientIds = (await requestLines(clientRes.body.id)).map(line => line.refId);
      expect(caseIds).toEqual([sentId]);
      expect(clientIds).toEqual(caseIds);
    });

    it('iptal edilmiş TL dışı talep dosya ekstresini reddettirmez (201); iptal edilmemiş TL dışı talep hâlâ reddettirir (400)', async () => {
      const cancelledUsd = await setup('iptal-usd');
      await seedLedger(cancelledUsd);
      const tryId = await addRequest(cancelledUsd, 250, 'TRY', IN_PERIOD);
      await addRequest(cancelledUsd, 40, 'USD', IN_PERIOD_LATE, true);

      const ok = await caseStatement(cancelledUsd);

      expect(ok.status).toBe(201);
      expect((await requestLines(ok.body.id)).map(line => line.refId)).toEqual([tryId]);
      expect((await prisma.clientStatement.findUniqueOrThrow({ where: { id: ok.body.id } })).closingBalance.toFixed(2)).toBe('480.00');

      const liveUsd = await setup('canli-usd');
      await seedLedger(liveUsd);
      await addRequest(liveUsd, 40, 'USD', IN_PERIOD_LATE);
      const rejected = await caseStatement(liveUsd);
      expect(rejected.status).toBe(400);
      expect(rejected.body.code).toBe('CLIENT_STATEMENT_UNSUPPORTED_CURRENCY');
      expect(await prisma.clientStatement.count({ where: { tenantId: t1.tenantId, caseId: liveUsd.caseId } })).toBe(0);
    });

    it('yalnız iptal edilmiş talep varsa dosya ekstresinde talep satırı yoktur; includeRequests=false davranışı değişmez', async () => {
      const f = await setup('yalniz-iptal');
      await seedLedger(f);
      await addRequest(f, 333, 'TRY', IN_PERIOD, true);

      const res = await caseStatement(f);
      expect(res.status).toBe(201);
      expect(await requestLines(res.body.id)).toHaveLength(0);
      expect(await prisma.clientStatementLine.count({ where: { statementId: res.body.id } })).toBe(2); // yalnız dönem içi iki defter satırı

      const g = await setup('talepsiz');
      await seedLedger(g);
      await addRequest(g, 250, 'TRY', IN_PERIOD);
      const without = await caseStatement(g, { includeRequests: false });
      expect(without.status).toBe(201);
      expect(await requestLines(without.body.id)).toHaveLength(0);
    });
  });

  describe('(8.4) e-postasız müvekkilde aylık ekstre atlamasının kalıcı izi', () => {
    const period = resolvePreviousMonthPeriod(new Date());
    const runMonthly = (user: TenantFixture = t1) => http().post('/client-statements/monthly-delivery/run-now').set('x-test-user-id', user.userId).send({});
    type Target = { clientId: string; outcome: string; skipTrace?: string; statementSource: string };
    const target = (res: request.Response, clientId: string) => (res.body.result.targets as Target[]).find(x => x.clientId === clientId)!;
    const noRecipientKey = (tenantId: string, clientId: string) => buildMonthlyStatementSkipDedupeKey(tenantId, clientId, period.periodKey, 'NO_RECIPIENT');
    const traceTasks = (tenantId: string, clientId: string) => prisma.task.findMany({ where: { tenantId, clientId } });
    const documents = async (tenantId: string, clientId: string) => ({
      statements: await prisma.clientStatement.count({ where: { tenantId, clientId } }),
      deliveryLedger: await prisma.clientStatementDeliveryLedger.count({ where: { tenantId, clientId } }),
      notifications: await prisma.clientNotification.count({ where: { tenantId, clientId } }),
    });

    beforeEach(() => {
      process.env.CLIENT_STATEMENT_MONTHLY_DELIVERY = 'true';
      dispatcher.dispatch.mockClear();
    });

    it('iki sıralı + üç eşzamanlı koşu: TEK görev; ekstre, teslim defteri ve bildirim yazılmaz; gönderim denenmez', async () => {
      const f = await setup('eposta-yok');
      // E-posta olmayan iletişim kaydı alıcı sayılmaz.
      await prisma.clientContact.create({ data: { clientId: f.clientId, type: 'PHONE', value: 'sentetik-telefon', isPrimary: true } });

      const first = await runMonthly();
      const second = await runMonthly();
      const parallel = await Promise.all([runMonthly(), runMonthly(), runMonthly()]);

      for (const res of [first, second, ...parallel]) expect(res.status).toBe(201);
      expect(target(first, f.clientId)).toEqual({ tenantId: t1.tenantId, clientId: f.clientId, outcome: 'SKIPPED_NO_RECIPIENT', statementSource: 'NONE', skipTrace: 'CREATED' });
      for (const res of [second, ...parallel]) {
        expect(target(res, f.clientId)).toMatchObject({ outcome: 'SKIPPED_NO_RECIPIENT', statementSource: 'NONE', skipTrace: 'ALREADY_RECORDED' });
      }
      const tasks = await traceTasks(t1.tenantId, f.clientId);
      expect(tasks).toHaveLength(1);
      expect(tasks[0]).toMatchObject({
        tenantId: t1.tenantId,
        clientId: f.clientId,
        caseId: null,
        status: 'PENDING',
        priority: 'MEDIUM',
        createdById: null,
        completedAt: null,
        dedupeKey: noRecipientKey(t1.tenantId, f.clientId),
      });
      expect(tasks[0].assigneeId).toBeNull();
      const history = await prisma.taskHistoryEvent.findMany({ where: { tenantId: t1.tenantId, taskId: tasks[0].id } });
      expect(history).toMatchObject([{
        eventType: 'CREATED', actorType: 'SYSTEM', actorUserId: null, actorRole: null,
        authoritySource: 'SYSTEM_PRODUCER', details: { producer: 'MONTHLY_STATEMENT_NO_RECIPIENT' },
      }]);
      expect(tasks[0].title).toContain(period.periodKey);
      expect(tasks[0].description).toContain('kayıtlı e-posta adresi yok');
      expect(tasks[0].description).toContain('ÜRETİLMEDİ ve GÖNDERİLMEDİ');
      expect(await documents(t1.tenantId, f.clientId)).toEqual({ statements: 0, deliveryLedger: 0, notifications: 0 });
      expect(dispatcher.dispatch).not.toHaveBeenCalled();
    });

    it('müvekkile e-posta eklenince: yeni koşu e-postasız atlaması değildir; mevcut görev olduğu gibi kalır (otomatik kapanış / yeniden gönderim yok)', async () => {
      const f = await setup('eposta-sonra');
      await runMonthly();
      const [before] = await traceTasks(t1.tenantId, f.clientId);
      expect(before).toMatchObject({ status: 'PENDING', dedupeKey: noRecipientKey(t1.tenantId, f.clientId) });

      await prisma.client.update({ where: { id: f.clientId }, data: { email: `f07-${next()}@example.test` } });
      const again = await runMonthly();

      expect(again.status).toBe(201);
      expect(target(again, f.clientId).outcome).not.toBe('SKIPPED_NO_RECIPIENT');
      expect(target(again, f.clientId).skipTrace).toBeUndefined();
      expect(await traceTasks(t1.tenantId, f.clientId)).toEqual([before]);
      expect(await prisma.auditLog.count({ where: { tenantId: t1.tenantId, entityType: 'Task', entityId: before.id } })).toBe(0);
      expect((await documents(t1.tenantId, f.clientId)).notifications).toBe(0);
      expect(dispatcher.dispatch).not.toHaveBeenCalled();
    });

    it('tamamlanmış görev yeniden koşuda diriltilmez ve ikinci görev açılmaz', async () => {
      const f = await setup('eposta-kapali');
      await runMonthly();
      await prisma.task.updateMany({ where: { tenantId: t1.tenantId, clientId: f.clientId }, data: { status: 'COMPLETED', completedAt: new Date() } });

      const again = await runMonthly();

      expect(target(again, f.clientId)).toMatchObject({ outcome: 'SKIPPED_NO_RECIPIENT', skipTrace: 'ALREADY_RECORDED' });
      const tasks = await traceTasks(t1.tenantId, f.clientId);
      expect(tasks).toHaveLength(1);
      expect(tasks[0].status).toBe('COMPLETED');
    });

    it('e-postası olan müvekkile e-postasız izi yazılmaz; büro izolasyonu: başka büronun koşusu bu büroya görev yazmaz', async () => {
      const withEmail = await setup('eposta-var', t1, `f07-${next()}@example.test`);
      const own = await setup('izo-a');
      const other = await setup('izo-b', t2);

      const t2Run = await runMonthly(t2);

      expect(t2Run.status).toBe(201);
      expect((t2Run.body.result.targets as Target[]).some(x => x.clientId === own.clientId)).toBe(false);
      expect(target(t2Run, other.clientId)).toMatchObject({ outcome: 'SKIPPED_NO_RECIPIENT', skipTrace: 'CREATED' });
      expect(await traceTasks(t1.tenantId, own.clientId)).toHaveLength(0);
      const t2Tasks = await traceTasks(t2.tenantId, other.clientId);
      expect(t2Tasks.map(task => task.dedupeKey)).toEqual([noRecipientKey(t2.tenantId, other.clientId)]);

      const t1Run = await runMonthly();
      expect(target(t1Run, withEmail.clientId).outcome).not.toBe('SKIPPED_NO_RECIPIENT');
      expect(await traceTasks(t1.tenantId, withEmail.clientId)).toHaveLength(0);
      expect(await traceTasks(t1.tenantId, own.clientId)).toHaveLength(1);
      expect(await traceTasks(t1.tenantId, other.clientId)).toHaveLength(0);
    });

    it('bayrak kapalıyken koşu hiçbir görev yazmaz', async () => {
      const f = await setup('bayrak-kapali');
      delete process.env.CLIENT_STATEMENT_MONTHLY_DELIVERY;

      const res = await runMonthly();

      expect(res.status).toBe(201);
      expect(res.body.result.enabled).toBe(false);
      expect(await traceTasks(t1.tenantId, f.clientId)).toHaveLength(0);
    });
  });
});
