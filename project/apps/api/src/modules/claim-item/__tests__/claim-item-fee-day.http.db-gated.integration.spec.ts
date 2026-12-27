import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { Currency, OfficeApprovalExecutionStatus, OfficeApprovalStatus, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { appointFinanceManager, appointSecondFinanceApprover, grantClientFinance } from '../../../../test/finance-access';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { OfficeApprovalService } from '../../office-approval/office-approval.service';
import { ClaimItemModule } from '../claim-item.module';

/**
 * Masraf / yan alacağın günü ve dayanağı, faiz durumu: GERÇEK HTTP (PUT /claim-items/:id) + iki kişi onayı + PostgreSQL.
 * Onaysız yazılmaz; dayanaksız gün talep bile oluşturmaz. Tutarlar sentetiktir.
 */
// Yeni mali sınama kural açıkken koşar.
delete process.env.OFFICE_CLIENT_FINANCE_SCOPE;
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) {
  throw new Error('CLAIM-ITEM-FEE-DAY DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
}
const describeWithDisposableDb = TEST_DB_URL ? describe : describe.skip;

const PRODUCTION_VALIDATION_OPTIONS = { whitelist: true, forbidNonWhitelisted: true, transform: true } as const;

/** JwtStrategy → validateUser sözleşmesi: req.user DB'den okunan tam User satırı; pasif kullanıcı reddedilir. */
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

describeWithDisposableDb('ClaimItem masraf günü ve faiz durumu — HTTP + onay (PostgreSQL)', () => {
  jest.setTimeout(60_000);

  let prisma: PrismaClient;
  let app: INestApplication;
  let approvals: OfficeApprovalService;
  const tenantIds = new Set<string>();

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await prisma.$connect();
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), ClaimItemModule],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue(new DbUserIdentityGuard(() => prisma))
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe(PRODUCTION_VALIDATION_OPTIONS));
    await app.init();
    approvals = app.get(OfficeApprovalService);
  });

  afterAll(async () => {
    await app?.close();
    for (const tenantId of tenantIds) {
      await prisma.auditLog.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.tenant.deleteMany({ where: { id: tenantId } }).catch(() => undefined);
    }
    await prisma.$disconnect();
  });

  type Fixture = Awaited<ReturnType<typeof fixture>>;

  async function fixture(label: string, itemSeed: Record<string, unknown> = {}) {
    const suffix = randomUUID().slice(0, 8);
    const tenantId = `test-ci-fd-${label}-${suffix}`;
    tenantIds.add(tenantId);
    await prisma.tenant.create({ data: { id: tenantId, name: `CI RS ${label}`, slug: tenantId } });
    const office = await prisma.office.create({ data: { tenantId, name: `CI RS office ${label}` } });
    const requesterUser = await prisma.user.create({
      data: { tenantId, email: `rs-req-${suffix}@example.test`, name: 'Req', surname: 'Lawyer', role: 'USER' },
    });
    const requesterLawyer = await prisma.lawyer.create({
      data: { tenantId, officeId: office.id, userId: requesterUser.id, name: 'Req', surname: 'Lawyer', lawyerRank: 'LAWYER', tckn: '10000000146' },
    });
    const approverUser = await prisma.user.create({
      data: { tenantId, email: `rs-appr-${suffix}@example.test`, name: 'Appr', surname: 'Partner', role: 'ADMIN' },
    });
    await prisma.lawyer.create({
      data: { tenantId, officeId: office.id, userId: approverUser.id, name: 'Appr', surname: 'Partner', lawyerRank: 'PARTNER', tckn: '20000000046' },
    });
    // Soru 17-B ve 51-B: mali yazım müvekkil izni, onay mali yetki sahibini ve ikinci mali yetkiliyi ister; ikisi de açıkça verilir.
    const client = await prisma.client.create({ data: { tenantId, type: 'COMPANY', name: `Sentetik müvekkil ${suffix}` } as never });
    for (const id of [requesterUser.id, approverUser.id]) await grantClientFinance(prisma, tenantId, id, client.id);
    await appointFinanceManager(prisma, tenantId, requesterUser.id);
    await appointSecondFinanceApprover(prisma, tenantId, approverUser.id);
    const legalCase = await prisma.case.create({
      data: { tenantId, fileNumber: `CI-RS-${label}-${suffix}`, type: 'GENERAL_EXECUTION', currency: String(itemSeed.currency ?? 'USD') as Currency, clientId: client.id },
    });
    await prisma.caseLawyer.create({
      data: { caseId: legalCase.id, lawyerId: requesterLawyer.id, casePermissions: { canEditFinance: true } },
    });
    const item = await prisma.claimItem.create({
      data: {
        tenantId,
        caseId: legalCase.id,
        itemType: 'PRINCIPAL',
        originalAmount: 1000,
        demandedAmount: 1000,
        amount: 1000,
        currency: 'USD',
        description: 'Sentetik döviz alacağı',
        interestAccrualStatus: 'UNKNOWN',
        liableDebtorIds: [],
        ...itemSeed,
      },
    });
    return { tenantId, caseId: legalCase.id, claimItemId: item.id, requesterUserId: requesterUser.id, approverUserId: approverUser.id };
  }

  const put = (f: Fixture, body: Record<string, unknown>, userId = f.requesterUserId, id = f.claimItemId) =>
    request(app.getHttpServer()).put(`/claim-items/${id}`).set('x-test-user-id', userId).send(body);
  const row = (id: string) => prisma.claimItem.findUniqueOrThrow({ where: { id } });
  const requests = (tenantId: string) => prisma.officeApprovalRequest.count({ where: { tenantId } });

  async function approve(f: Fixture, body: Record<string, unknown>) {
    const res = await put(f, body);
    expect([res.status, res.body.message]).toEqual([200, undefined]);
    expect(res.body.data).toEqual(expect.objectContaining({ applied: false, approvalRequired: true }));
    const stored = await prisma.officeApprovalRequest.findUniqueOrThrow({ where: { id: res.body.data.approvalRequestId } });
    const pending = await row(f.claimItemId);
    await approvals.approve(stored.id, f.approverUserId);
    const executed = await prisma.officeApprovalRequest.findUniqueOrThrow({ where: { id: stored.id } });
    expect([executed.status, executed.executionStatus]).toEqual([OfficeApprovalStatus.APPROVED, OfficeApprovalExecutionStatus.SUCCEEDED]);
    return { intent: stored.savedIntent as any, pending, after: await row(f.claimItemId) };
  }

  const EXPENSE = { itemType: 'EXPENSE', originalAmount: 777.43, demandedAmount: 777.43, amount: 777.43, currency: 'TRY', interestAccrualStatus: 'NO_INTEREST', metadata: { sentetik: 'korunur' } };
  const day = { issueDate: '2025-03-10', issueDateSource: 'Sentetik makbuz 1' };

  it('gün ve dayanağı onaydan önce yazılmaz, onayla yazılır; öteki kayıt ve tutar değişmez', async () => {
    const f = await fixture('gun', EXPENSE);
    const { pending, intent, after } = await approve(f, day);
    expect(pending.issueDate).toBeNull();
    expect(intent.proposedPatch).toEqual(day);
    expect(after.issueDate?.toISOString()).toBe('2025-03-10T00:00:00.000Z');
    expect(after.metadata).toEqual({ sentetik: 'korunur', issueDateSource: 'Sentetik makbuz 1' });
    expect(Number(after.amount)).toBe(777.43);
    const second = await approve(f, { issueDate: '2025-03-11', issueDateSource: 'Sentetik makbuz 2' });
    expect(second.intent.currentSnapshot).toMatchObject({ issueDate: '2025-03-10T00:00:00.000Z', issueDateSource: 'Sentetik makbuz 1' });
  });

  it.each([
    ['dayanaksız gün', { issueDate: '2025-03-10' }, EXPENSE, 'dayanağı'],
    ['boş dayanak', { ...day, issueDateSource: '  ' }, EXPENSE, 'dayanağı'],
    ['günsüz dayanak', { issueDateSource: 'Sentetik makbuz 1' }, EXPENSE, 'günü yazılmalıdır'],
    ['gelecekteki gün', { ...day, issueDate: '2999-01-01' }, EXPENSE, 'bugünden sonra'],
    ['asıl alacak', day, {}, 'yalnız masraf'],
  ])('ret: %s → 400, talep oluşmaz', async (_name, body, seed, text) => {
    const f = await fixture('ret', seed);
    const res = await put(f, body);
    expect([res.status, JSON.stringify(res.body)]).toEqual([400, expect.stringContaining(text)]);
    expect(await requests(f.tenantId)).toBe(0);
  });

  it('mali izni olmayan kullanıcı gün yazamaz; ileti tahsilattan söz etmez', async () => {
    const f = await fixture('izin', EXPENSE);
    const outsider = await prisma.user.create({ data: { tenantId: f.tenantId, email: `fd-out-${randomUUID().slice(0, 8)}@example.test`, name: 'Out', surname: 'Sider', role: 'USER' } });
    const res = await put(f, day, outsider.id);
    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body)).not.toMatch(/tahsil|777/i);
    expect(await requests(f.tenantId)).toBe(0);
  });

  it.each([
    ['döviz mevduat faizi', { interestTypeCode: 'MEVDUAT_USD_BANKALARCA' }, 'USD'],
    ['akdi faiz', { interestTypeCode: 'CONTRACTUAL', interestRate: 24 }, 'TRY'],
  ])('faiz işler: %s ekrandan seçilebilir', async (_name, type, currency) => {
    const f = await fixture('isler', { currency });
    const { after } = await approve(f, { ...type, interestAccrualStatus: 'ACCRUES', interestStartDate: '2025-01-01', interestStartDateProvenance: 'CONTRACTUAL_DUE_DATE' });
    expect(after).toMatchObject({ interestAccrualStatus: 'ACCRUES', interestTypeCode: type.interestTypeCode, interestType: null });
  });
});
