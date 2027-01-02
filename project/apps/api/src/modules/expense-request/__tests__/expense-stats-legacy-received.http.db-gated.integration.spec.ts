import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { CpeRequiredGuard } from '../../policy-engine';
import { WorkScopePermissionService } from '../../work-scope-permission/work-scope-permission.service';
import { ExpenseRequestController } from '../expense-request.controller';
import { ExpenseRequestService } from '../expense-request.service';
import { ExpenseNotificationService } from '../expense-notification.service';
import { ExpenseGateService } from '../expense-gate.service';
import { ExpenseViewService } from '../expense-view.service';
import { ExpenseCalculatorService } from '../expense-calculator.service';
import { grantClientFinance } from '../../../../test/finance-access';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('F07 EK-6 expense stats removal requires disposable TEST_DATABASE_URL');
const dbDescribe = url ? describe : describe.skip;

/**
 * FINAL R03 F07 EK-6 — `GET /expense-requests/stats` KALDIRILDI (ürün ekranında çağıranı yoktu; sayacı ödeme komutuyla kaydedilen
 * ödemeleri hiç göstermiyordu). Bu dosya önce o sayımı ölçüyordu (F07 R03 PR-9); karar sonrası şunları ölçer: adres artık
 * istatistik vermez (`:id` rotasına düşer → 404, kayıt yazmaz) ve eski `RECEIVED` satırları dönüştürülmeden okunmaya devam eder.
 * Gerçek HTTP + controller + `ExpenseRequestService` + tek kullanımlık PostgreSQL; bütün kayıtlar sentetiktir.
 */
dbDescribe('FINAL R03 F07 EK-6 — masraf istatistik ucu kaldırıldı; eski RECEIVED kayıtları değişmez (HTTP + PostgreSQL)', () => {
  jest.setTimeout(120_000);
  let db: PrismaClient, app: INestApplication;
  let tenantId: string, userId: string, outsiderId: string, caseId: string, otherCaseId: string, clientId: string;
  const suffix = randomUUID().slice(0, 8);
  const FLAG = 'OFFICE_EXPENSE_VIEW_SCOPE_ENABLED';
  const originalFlag = process.env[FLAG];
  const get = (path: string, actor = userId) => request(app.getHttpServer()).get(path).set('x-test-user-id', actor);
  const rows = () => db.expenseRequest.findMany({ where: { tenantId }, orderBy: { id: 'asc' } });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url } } }); await db.$connect();
    tenantId = (await db.tenant.create({ data: { name: `f07p9s-${suffix}`, slug: `f07p9s-${suffix}` } })).id;
    userId = (await db.user.create({ data: { tenantId, email: `stats-${suffix}@example.test`, name: 'stats', surname: 'f07p9', role: 'USER' } })).id;
    outsiderId = (await db.user.create({ data: { tenantId, email: `stats-out-${suffix}@example.test`, name: 'outsider', surname: 'f07p9', role: 'USER' } })).id;
    clientId = (await db.client.create({ data: { tenantId, type: 'COMPANY', displayName: 'Synthetic client' } })).id;
    for (const actor of [userId, outsiderId]) await grantClientFinance(db, tenantId, actor, clientId); // Soru 17 (B): ikisi de müvekkili görür
    caseId = (await db.case.create({ data: { tenantId, fileNumber: `f07p9s-a-${suffix}`, type: 'GENERAL_EXECUTION', clientId } })).id;
    otherCaseId = (await db.case.create({ data: { tenantId, fileNumber: `f07p9s-b-${suffix}`, type: 'GENERAL_EXECUTION', clientId } })).id;
    const make = (targetCaseId: string, totalAmount: number, over: Record<string, unknown>) => db.expenseRequest.create({ data: {
      tenantId, caseId: targetCaseId, clientId, createdById: userId, totalAmount, currency: 'TRY', gateType: 'NON_BLOCKING', ...over,
    } as never });
    await make(caseId, 100, { status: 'PENDING' });
    await make(caseId, 200, { status: 'SENT' });
    await make(caseId, 250, { status: 'REMINDED' });
    await make(caseId, 300, { status: 'PAID', paidTotal: 300, paidAmount: 300 });
    await make(caseId, 500, { status: 'PARTIAL', paidTotal: 200 });
    await make(otherCaseId, 400, { status: 'RECEIVED', paidAmount: 400 });
    const prisma = db as unknown as PrismaService;
    const expenses = new ExpenseRequestService(prisma, {} as never, {} as never, {} as never, {} as never, {} as never,
      undefined, undefined, new WorkScopePermissionService(prisma, new AuditService(prisma)));
    const identity: CanActivate = { canActivate: async (ctx: ExecutionContext) => {
      const req = ctx.switchToHttp().getRequest(); const user = await db.user.findUnique({ where: { id: String(req.headers['x-test-user-id']) } });
      if (!user?.isActive) throw new UnauthorizedException(); req.user = user; return true;
    } };
    const module = await Test.createTestingModule({
      controllers: [ExpenseRequestController],
      providers: [
        { provide: ExpenseRequestService, useValue: expenses }, { provide: ExpenseNotificationService, useValue: {} },
        { provide: ExpenseGateService, useValue: {} }, { provide: ExpenseViewService, useValue: {} }, { provide: ExpenseCalculatorService, useValue: {} },
        { provide: AuditService, useValue: new AuditService(prisma) }, { provide: PrismaService, useValue: prisma },
      ],
    }).overrideGuard(JwtAuthGuard).useValue(identity).overrideGuard(AuthGuard('jwt')).useValue(identity)
      .overrideGuard(CpeRequiredGuard).useValue({ canActivate: () => true }).compile();
    app = module.createNestApplication(); app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.listen(0, '127.0.0.1');
  });
  beforeEach(() => { delete process.env[FLAG]; });
  afterAll(async () => {
    if (originalFlag === undefined) delete process.env[FLAG]; else process.env[FLAG] = originalFlag;
    await app?.close();
    await db?.auditLog.deleteMany({ where: { tenantId } });
    await db?.tenant.deleteMany({ where: { id: tenantId } }); await db?.$disconnect();
  });

  it.each([['KAPALI', undefined], ['AÇIK', 'true']])('kapsam bayrağı %s: istatistik adresi 404 döner, sayaç alanı vermez, hiçbir kaydı değiştirmez', async (_label, flag) => {
    if (flag) process.env[FLAG] = flag;
    const before = await rows();
    for (const query of ['', `?caseId=${caseId}`, `?caseId=${otherCaseId}`]) {
      const response = await get(`/expense-requests/stats${query}`);
      expect(response.status).toBe(404);
      for (const field of ['pending', 'sent', 'received', 'totalReceived']) expect(response.body).not.toHaveProperty(field);
    }
    expect((await get('/expense-requests/stats', outsiderId)).status).toBe(404);
    expect(await rows()).toEqual(before);
    expect(before).toHaveLength(6);
  });

  it('eski RECEIVED kaydı dönüştürülmeden okunur; ödeme komutuyla ödenmiş kayıtlar kendi durumunda kalır', async () => {
    const legacy = await get(`/expense-requests/by-case/${otherCaseId}`);
    expect(legacy.status).toBe(200);
    expect(legacy.body.map((row: { status: string; paidAmount: string; paidTotal: string }) => [row.status, Number(row.paidAmount), Number(row.paidTotal)])).toEqual([['RECEIVED', 400, 0]]);
    const others = await get(`/expense-requests/by-case/${caseId}`);
    expect(others.body.map((row: { status: string }) => row.status).sort()).toEqual(['PAID', 'PARTIAL', 'PENDING', 'REMINDED', 'SENT']);
  });
});
