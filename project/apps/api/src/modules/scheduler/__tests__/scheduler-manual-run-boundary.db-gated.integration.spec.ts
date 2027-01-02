/**
 * F02 — Manuel scheduler tetikleme: GERCEK HTTP + JWT + yetki zinciri + PostgreSQL siniri.
 *
 * Kabul olcutleri:
 *  1) Yetkisiz manuel cagri (USER/lawyer'siz, ADMIN-alone, VIEWER) → 403, SIFIR yan etki.
 *  2) A tenant'inin yetkili (PARTNER) cagrisi B tenant'inda islem URETMEZ.
 *  3) Mesru A islemi calisir (NAFAKA Due yazilir).
 *  4) Zamanlanmis GLOBAL akis (cron giris noktasi, parametresiz) yetkili kapsamini korur:
 *     tum ACTIVE tenant'lar islenir.
 *
 * Gercek olanlar: JwtStrategy/JwtAuthGuard/AuthService, OfficeApprovalService.isApproverEligible,
 * SchedulerController, SchedulerService, PostgreSQL. Stub olanlar (yetki/tenant siniriyla
 * ilgisiz, nafaka yolunda kullanilmaz): SchedulerMetricsService, TebligatService,
 * IntegrationErrorReporter. Dis sisteme (UYAP/PTT/SMTP) hicbir cagri yapilmaz.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { PrismaClient, UserRole } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';

import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { AuthService } from '../../auth/auth.service';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { JwtStrategy } from '../../auth/strategies/jwt.strategy';
import { CaseDebtorLifecycleGuardService } from '../../case-debtor-lifecycle-guard/case-debtor-lifecycle-guard.service';
import { IntegrationErrorReporter } from '../../error-log/integration-error-reporter';
import { OfficeApprovalService } from '../../office-approval/office-approval.service';
import { TebligatService } from '../../tebligat/tebligat.service';
import { SchedulerMetricsService } from '../scheduler-metrics.service';
import { SchedulerController } from '../scheduler.controller';
import { SchedulerService } from '../scheduler.service';
import { SCHEDULER_MANUAL_RUN_REASON } from '../scheduler-manual-run-policy';

const TEST_DATABASE_URL = resolveTestDatabaseUrl(process.env);
if (TEST_DATABASE_URL) {
  const target = new URL(TEST_DATABASE_URL);
  if (!['postgres:', 'postgresql:'].includes(target.protocol)
    || !['localhost', '127.0.0.1', '[::1]'].includes(target.hostname)) {
    throw new Error('F02_SCHEDULER_TEST_DATABASE_MUST_BE_LOCAL_POSTGRESQL');
  }
}
if (process.env.CI && !TEST_DATABASE_URL) {
  throw new Error('F02_SCHEDULER_TEST_DATABASE_REQUIRED: CI requires TEST_DATABASE_URL');
}
const describeWithDatabase = TEST_DATABASE_URL ? describe : describe.skip;
const SECRET = 'f02-scheduler-boundary-local-test-secret-at-least-32-bytes';

describeWithDatabase('F02: manual scheduler trigger — real HTTP, JWT, policy and PostgreSQL boundary', () => {
  jest.setTimeout(120_000);

  let app: INestApplication;
  let prisma: PrismaClient;
  let jwt: JwtService;
  let scheduler: SchedulerService;
  const createdTenants: string[] = [];

  interface Side {
    tenantId: string;
    caseId: string;
    partner: { id: string; email: string };
    plainUser: { id: string; email: string };
    adminAlone: { id: string; email: string };
    viewer: { id: string; email: string };
  }
  let A: Side;
  let B: Side;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DATABASE_URL as string } } });
    await prisma.$connect();

    const prismaService = prisma as unknown as PrismaService;
    const audit = new AuditService(prismaService);
    const officeApproval = new OfficeApprovalService(prismaService, audit);
    scheduler = new SchedulerService(
      prismaService,
      { record: () => undefined } as unknown as SchedulerMetricsService,
      {} as unknown as TebligatService,
      { report: async () => undefined } as unknown as IntegrationErrorReporter,
      new CaseDebtorLifecycleGuardService(prismaService),
      officeApproval,
    );

    const module = await Test.createTestingModule({
      imports: [
        PassportModule.register({ defaultStrategy: 'jwt' }),
        JwtModule.register({ secret: SECRET, signOptions: { expiresIn: '5m' } }),
      ],
      controllers: [SchedulerController],
      providers: [
        AuthService, JwtStrategy, JwtAuthGuard,
        { provide: PrismaService, useValue: prisma },
        { provide: AuditService, useValue: audit },
        { provide: OfficeApprovalService, useValue: officeApproval },
        { provide: SchedulerService, useValue: scheduler },
        { provide: ConfigService, useValue: { get: (key: string, fallback?: unknown) => (key === 'JWT_SECRET' ? SECRET : fallback) } },
      ],
    }).compile();
    app = module.createNestApplication();
    app.useLogger(false);
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.setGlobalPrefix('api');
    await app.init();
    jwt = module.get(JwtService);
  });

  afterAll(async () => {
    await app?.close();
    for (const tenantId of createdTenants) {
      await prisma.$executeRawUnsafe('DELETE FROM "Tenant" WHERE "id" = $1', tenantId).catch(() => undefined);
    }
    await prisma.$disconnect();
  });

  async function seedSide(label: string): Promise<Side> {
    const sfx = randomUUID().slice(0, 8);
    const tenant = await prisma.tenant.create({ data: { name: `F02 ${label} ${sfx}`, slug: `f02-${label}-${sfx}` }, select: { id: true } });
    createdTenants.push(tenant.id);
    const mk = async (name: string, role: UserRole = 'USER') => prisma.user.create({
      data: { tenantId: tenant.id, email: `${name}-${sfx}@example.test`, name, surname: label, role, passwordHash: 'x'.repeat(20) },
      select: { id: true, email: true },
    });
    const partner = await mk('partner');
    await prisma.lawyer.create({ data: { tenantId: tenant.id, userId: partner.id, name: 'Partner', surname: label, lawyerRank: 'PARTNER' } });
    const plainUser = await mk('plain');           // USER, lawyer YOK → elevated DEGIL
    const adminAlone = await mk('admin', 'ADMIN'); // ADMIN, lawyer YOK → I02-R3: TEK BASINA YETMEZ
    const viewer = await mk('viewer', 'VIEWER');
    const kase = await prisma.case.create({
      data: {
        tenantId: tenant.id,
        fileNumber: `F02-${label}-${sfx}`,
        type: 'GENERAL_EXECUTION',
        subCategory: 'NAFAKA',
        metadata: { monthlyNafaka: 1000 },
      },
      select: { id: true },
    });
    return { tenantId: tenant.id, caseId: kase.id, partner, plainUser, adminAlone, viewer };
  }

  function bearer(user: { id: string; email: string }, tenantId: string, role: string): string {
    return `Bearer ${jwt.sign({ sub: user.id, tenantId, email: user.email, role, tokenVersion: 0 })}`;
  }

  async function nafakaDueCount(caseId: string): Promise<number> {
    return prisma.due.count({ where: { caseId, type: 'NAFAKA' } });
  }
  async function decisionLogCount(caseId: string): Promise<number> {
    return prisma.decisionLog.count({ where: { caseId } });
  }

  // Vakalar birbirinin verisine DAYANMAZ: her `it` kendi A/B'sini kurar (fresh().
  async function fresh(): Promise<void> { A = await seedSide('a'); B = await seedSide('b'); }

  /** run-all / payment-orders icin GERCEK yazim ureten fixture: suresi dolmus odeme emri + MTS dosyasi. */
  async function seedWorkflowCases(side: Side): Promise<{ paymentCaseId: string; mtsCaseId: string }> {
    const sfx = randomUUID().slice(0, 8);
    const payment = await prisma.case.create({
      data: {
        tenantId: side.tenantId, fileNumber: `F02-PO-${sfx}`, type: 'GENERAL_EXECUTION',
        workflowStage: 'WAITING_RESPONSE', nextActionAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
        isAutomationEnabled: true, caseStatus: 'DERDEST',
      },
      select: { id: true },
    });
    const mts = await prisma.case.create({
      data: {
        tenantId: side.tenantId, fileNumber: `F02-MTS-${sfx}`, type: 'GENERAL_EXECUTION',
        isMtsCase: true, mtsReturnDate: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
        workflowStage: 'PAYMENT_ORDER', isAutomationEnabled: true, caseStatus: 'DERDEST',
      },
      select: { id: true },
    });
    return { paymentCaseId: payment.id, mtsCaseId: mts.id };
  }
  const stageOf = async (id: string) => (await prisma.case.findUnique({ where: { id }, select: { workflowStage: true, isMtsCase: true } }))!;

  it('KABUL-1a: lawyer\'siz USER → 403 ELEVATED_DENIED, hicbir tenant\'ta yan etki YOK', async () => {
    await fresh();
    const res = await request(app.getHttpServer())
      .post('/api/scheduler/check/nafaka')
      .set('Authorization', bearer(A.plainUser, A.tenantId, 'USER'));
    expect(res.status).toBe(403);
    expect(res.body?.message?.reasonCode ?? res.body?.reasonCode).toBe(SCHEDULER_MANUAL_RUN_REASON.ELEVATED_DENIED);
    expect(await nafakaDueCount(A.caseId)).toBe(0);
    expect(await nafakaDueCount(B.caseId)).toBe(0);
    expect(await decisionLogCount(A.caseId)).toBe(0);
  });

  it('KABUL-1b: ADMIN tek basina (lawyer yok) → 403 ELEVATED_DENIED (I02-R3 ilkesi)', async () => {
    await fresh();
    const res = await request(app.getHttpServer())
      .post('/api/scheduler/run-all')
      .set('Authorization', bearer(A.adminAlone, A.tenantId, 'ADMIN'));
    expect(res.status).toBe(403);
    expect(res.body?.message?.reasonCode ?? res.body?.reasonCode).toBe(SCHEDULER_MANUAL_RUN_REASON.ELEVATED_DENIED);
    expect(await nafakaDueCount(A.caseId)).toBe(0);
  });

  it('KABUL-1c: VIEWER → 403 VIEWER_DENIED', async () => {
    await fresh();
    const res = await request(app.getHttpServer())
      .post('/api/scheduler/check/mts')
      .set('Authorization', bearer(A.viewer, A.tenantId, 'VIEWER'));
    expect(res.status).toBe(403);
    expect(res.body?.message?.reasonCode ?? res.body?.reasonCode).toBe(SCHEDULER_MANUAL_RUN_REASON.VIEWER_DENIED);
  });

  it('KABUL-1d: JWT yoksa 401 (guard zinciri gercek)', async () => {
    await fresh();
    const res = await request(app.getHttpServer()).post('/api/scheduler/check/nafaka');
    expect(res.status).toBe(401);
    expect(await nafakaDueCount(A.caseId)).toBe(0);
  });

  it('KABUL-2+3: A PARTNER\'inin yetkili nafaka cagrisi YALNIZ A\'da Due uretir; B\'de SIFIR', async () => {
    await fresh();
    const res = await request(app.getHttpServer())
      .post('/api/scheduler/check/nafaka')
      .set('Authorization', bearer(A.partner, A.tenantId, 'USER'));
    expect(res.status).toBe(201);
    expect(await nafakaDueCount(A.caseId)).toBe(1);   // mesru A islemi CALISTI
    expect(await decisionLogCount(A.caseId)).toBe(1);
    expect(await nafakaDueCount(B.caseId)).toBe(0);   // B DOKUNULMADI
    expect(await decisionLogCount(B.caseId)).toBe(0);
  });

  it('KABUL-2 (run-all): A PARTNER run-all → A\'da GERCEK yazim (odeme emri → itiraz denetimi uyarisi, asama DEGISMEZ [YR-3]; MTS → PAYMENT_ORDER), B\'nin aynı fixture\'i DEGISMEZ', async () => {
    await fresh();
    const a = await seedWorkflowCases(A);
    const b = await seedWorkflowCases(B);
    const res = await request(app.getHttpServer())
      .post('/api/scheduler/run-all')
      .set('Authorization', bearer(A.partner, A.tenantId, 'USER'));
    expect(res.status).toBe(201);
    expect(res.body.outcomes).toEqual({ paymentOrders: 'RAN', mts: 'RAN', upcomingTasks: 'RAN' }); // atlanan is YOK
    // A: izin verilen GERCEK yazimlar
    expect((await stageOf(a.paymentCaseId)).workflowStage).toBe('WAITING_RESPONSE'); // YR-3: itiraz denetlenmeden asama yazilmaz
    expect(await decisionLogCount(a.paymentCaseId)).toBe(1);
    expect(await stageOf(a.mtsCaseId)).toEqual({ workflowStage: 'PAYMENT_ORDER', isMtsCase: false });
    // B: AYNI kosullardaki dosyalar DOKUNULMADI
    expect((await stageOf(b.paymentCaseId)).workflowStage).toBe('WAITING_RESPONSE');
    expect(await decisionLogCount(b.paymentCaseId)).toBe(0);
    expect(await stageOf(b.mtsCaseId)).toEqual({ workflowStage: 'PAYMENT_ORDER', isMtsCase: true });
    expect(await nafakaDueCount(B.caseId)).toBe(0);
  });

  it('KABUL-4: zamanlanmis GLOBAL akis (cron giris noktasi, parametresiz) TUM aktif tenant\'lari isler; tekrar tick cift yazmaz', async () => {
    await fresh();
    expect(await scheduler.processNafakaPeriods()).toBe('RAN');
    expect(await nafakaDueCount(A.caseId)).toBe(1);
    expect(await nafakaDueCount(B.caseId)).toBe(1); // GLOBAL kapsam KORUNDU
    expect(await scheduler.processNafakaPeriods()).toBe('RAN'); // sirali ikinci tick
    expect(await nafakaDueCount(A.caseId)).toBe(1); // ayni donem CIFT yazilmadi
    expect(await nafakaDueCount(B.caseId)).toBe(1);
  });

  it('KABUL-5 (simetri): B PARTNER\'inin payment-orders cagrisi B\'de GERCEK yazim uretir, A\'nin ayni fixture\'i DEGISMEZ', async () => {
    await fresh();
    const a = await seedWorkflowCases(A);
    const b = await seedWorkflowCases(B);
    const res = await request(app.getHttpServer())
      .post('/api/scheduler/check/payment-orders')
      .set('Authorization', bearer(B.partner, B.tenantId, 'USER'));
    expect(res.status).toBe(201);
    expect(res.body.outcome).toBe('RAN');
    expect((await stageOf(b.paymentCaseId)).workflowStage).toBe('WAITING_RESPONSE'); // YR-3: B'deki GERCEK yazim asagidaki karar kaydidir
    expect(await decisionLogCount(b.paymentCaseId)).toBe(1);
    expect((await stageOf(a.paymentCaseId)).workflowStage).toBe('WAITING_RESPONSE'); // A DOKUNULMADI
    expect(await decisionLogCount(a.paymentCaseId)).toBe(0);
    expect(await nafakaDueCount(A.caseId)).toBe(0);
  });
});
