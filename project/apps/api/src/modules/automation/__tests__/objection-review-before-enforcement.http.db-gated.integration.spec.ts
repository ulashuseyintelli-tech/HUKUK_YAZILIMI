jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { CanActivate, ExecutionContext, INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AuthGuard } from '@nestjs/passport';
import { SchedulerRegistry } from '@nestjs/schedule';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { StorageModule } from '../../../common/storage/storage.module';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { CaseModule } from '../../case/case.module';
import { ErrorLogModule } from '../../error-log/error-log.module';
import { MetricsRegistryModule } from '../../metrics-registry/metrics-registry.module';
import { StateMachineService } from '../../policy-engine/state-machine/state-machine.service';
import { ActionCode } from '../../policy-engine/types/action-code.enum';
import { SchedulerModule } from '../../scheduler/scheduler.module';
import { AutomationModule } from '../automation.module';
import { AutomationService } from '../automation.service';
import { WorkflowEngine } from '../workflow-engine.service';

/**
 * YR-3 (talimat tercihi 26.12.2026, kesin onay ayrıca alınacak): itiraz durumu denetlenmeden kesinleşme / haciz aşamasına
 * geçilemez; itiraz kaydı ve uyarı dosyanın zaman çizgisinde görünür. GERÇEK HTTP + disposable PostgreSQL, sentetik veri.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('OBJECTION-REVIEW DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
const describeWithDisposableDb = TEST_DB_URL ? describe : describe.skip;

const NOTICE = 'İtiraz denetimi gerekli';
const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(Date.now() - days * DAY);

describeWithDisposableDb('itiraz denetlenmeden kesinleşme aşamasına geçilmez (HTTP + disposable PostgreSQL)', () => {
  jest.setTimeout(300_000);
  let prisma: PrismaClient;
  let app: INestApplication;
  let adminId: string;
  let kambiyoFormId: string;
  let sequence = 0;
  const suffix = randomUUID().slice(0, 8);
  const tenantId = `test-ci-itiraz-${suffix}`;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await prisma.$connect();
    await prisma.tenant.create({ data: { id: tenantId, name: 'CI ITIRAZ', slug: tenantId } });
    adminId = (await prisma.user.create({ data: { tenantId, email: `itiraz-${suffix}@example.test`, name: 'Sentetik', surname: 'Yönetici', role: 'ADMIN' } })).id;
    // Zamanlanmış işin elle tetiği yetkili (PARTNER) kullanıcı ister.
    await prisma.lawyer.create({ data: { tenantId, userId: adminId, name: 'Sentetik', surname: 'Yönetici', lawyerRank: 'PARTNER' } });
    kambiyoFormId = (await prisma.formType.create({ data: { code: `F-${suffix}`, title: 'Sentetik kambiyo', name: 'Sentetik kambiyo', category: 'GENEL_ICRA', procedureType: 'ILAMSIZ', isKambiyo: true } as never })).id;
    const identity: CanActivate = {
      canActivate: async (context: ExecutionContext) => {
        context.switchToHttp().getRequest().user = await prisma.user.findUniqueOrThrow({ where: { id: adminId }, include: { tenant: true } });
        return true;
      },
    };
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), StorageModule, ErrorLogModule, MetricsRegistryModule, CaseModule, AutomationModule, SchedulerModule],
    })
      .overrideGuard(JwtAuthGuard).useValue(identity)
      .overrideGuard(AuthGuard('jwt')).useValue(identity)
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    for (const job of app.get(SchedulerRegistry, { strict: false }).getCronJobs().values()) job.stop();
  });

  afterAll(async () => {
    await app?.close();
    await prisma.auditLog.deleteMany({ where: { tenantId } }).catch(() => undefined);
    await prisma.tenant.deleteMany({ where: { id: tenantId } }).catch(() => undefined);
    await prisma.formType.deleteMany({ where: { id: kambiyoFormId } }).catch(() => undefined);
    await prisma.$disconnect();
  });

  async function waitingCase(data: Record<string, unknown> = {}, events: Array<{ stage: string; days: number; action?: string }> = [{ stage: 'WAITING_RESPONSE', days: 12 }]) {
    const { id } = await prisma.case.create({
      data: {
        tenantId, fileNumber: `ITZ-${suffix}-${++sequence}`, type: 'GENERAL_EXECUTION', caseStatus: 'DERDEST', workflowStage: 'WAITING_RESPONSE',
        isAutoMode: true, isAutomationEnabled: true, nextActionAt: ago(1), ...data,
      } as never,
    });
    for (const event of events) {
      await prisma.caseLifecycle.create({ data: { caseId: id, stage: event.stage, action: event.action ?? 'sentetik', triggeredBy: 'MANUAL', createdAt: ago(event.days) } as never });
    }
    return id;
  }
  const process = (caseId: string) => request(app.getHttpServer()).post(`/automation/cases/${caseId}/process`).send();
  const runScheduler = () => request(app.getHttpServer()).post('/scheduler/check/payment-orders').send();

  /** Aşama yerinde, kesinleşme kaydı ve masraf seti yok; uyarı bir kez ve dosya ayrıntısında görünür. */
  async function expectHeld(caseId: string, text: string, notices = 1) {
    const row = await prisma.case.findUniqueOrThrow({ where: { id: caseId } });
    const lifecycle = await prisma.caseLifecycle.findMany({ where: { caseId } });
    expect({
      stage: row.workflowStage, next: row.nextAutoAction, gecis: lifecycle.filter((e) => e.stage === 'ENFORCEMENT').length,
      uyari: lifecycle.filter((e) => e.action === NOTICE).length, masraf: await prisma.expenseRequest.count({ where: { caseId } }),
    }).toEqual({ stage: 'WAITING_RESPONSE', next: null, gecis: 0, uyari: notices, masraf: 0 });
    const decisions = await prisma.decisionLog.findMany({ where: { caseId } });
    expect(decisions.length).toBeGreaterThan(0);
    expect(JSON.stringify(decisions)).not.toMatch(/itiraz yapılmadı|itiraz veya ödeme yok|Haciz aşamasına geçildi/);
    const detail = await request(app.getHttpServer()).get(`/cases/${caseId}`);
    const shown = (detail.body.lifecycleEvents ?? []).filter((e: { action: string }) => e.action === NOTICE);
    expect(shown).toHaveLength(notices);
    expect(shown[0].description).toContain(text);
  }

  it('süre dolumu işi (elle tetik): dosya beklemede kalır; tekrar çalışınca ikinci uyarı yazılmaz', async () => {
    const plain = await waitingCase();
    const objected = await waitingCase({}, [{ stage: 'OBJECTION', days: 5 }, { stage: 'WAITING_RESPONSE', days: 2, action: 'itirazdan sonraki kayıt' }]);
    expect((await runScheduler()).status).toBe(201);
    expect((await runScheduler()).status).toBe(201);
    await expectHeld(plain, 'itiraz kaydı yok');
    await expectHeld(objected, 'itiraz kaydı var');
    expect(await prisma.caseLifecycle.count({ where: { caseId: objected, stage: 'OBJECTION' } })).toBe(1);
  });

  it('süresi dolan tebligat kuralı: olay bir kez işlenir, aşama değişmez', async () => {
    const caseId = await waitingCase({}, []);
    await prisma.notificationQueue.create({
      data: { tenantId, caseId, type: 'PAYMENT_ORDER', channel: 'E_TEBLIGAT', recipient: 'sentetik@example.test', status: 'DELIVERED', deliveredAt: ago(12), expiresAt: ago(2) } as never,
    });
    expect((await process(caseId)).status).toBe(201);
    expect((await process(caseId)).status).toBe(201);
    await expectHeld(caseId, 'itiraz kaydı yok');
    expect(await prisma.decisionLog.count({ where: { caseId, decision: 'NOTIFICATION_EXPIRED' } })).toBe(1);
  });

  it.each([['genel takip', false], ['kambiyo takibi', true]])('%s kuralı: aşama değişmez, uyarı bir kez yazılır', async (_ad, kambiyo) => {
    const caseId = await waitingCase(kambiyo ? { formTypeId: kambiyoFormId } : {});
    expect((await process(caseId)).status).toBe(201);
    expect((await process(caseId)).status).toBe(201);
    await expectHeld(caseId, 'itiraz kaydı yok');
  });

  it('itirazdan sonra başka kayıt yazılmış olsa da itiraz görülür', async () => {
    const caseId = await waitingCase({}, [{ stage: 'OBJECTION', days: 30 }, { stage: 'WAITING_RESPONSE', days: 12 }]);
    expect((await app.get(WorkflowEngine).buildContext(caseId, tenantId)).hasObjection).toBe(true);
    expect((await process(caseId)).status).toBe(201);
    expect((await prisma.case.findUniqueOrThrow({ where: { id: caseId } })).workflowStage).toBe('WAITING_RESPONSE');
  });

  it('itiraz denetimi bekleyen 51 dosya otomasyon sırasını tıkamaz; uyarıları görünür, süreleri ve aşamaları değişmez', async () => {
    // Üç küme: kuralın uyardığı, itiraz kaydı olduğu için kuralın sustuğu ve hareket kaydı olmayan dosyalar
    const gun = ago(3);
    const bekleyen: string[] = [];
    for (let i = 0; i < 51; i++) {
      const events = [[{ stage: 'WAITING_RESPONSE', days: 12 }], [{ stage: 'OBJECTION', days: 12 }], []][i % 3];
      bekleyen.push(await waitingCase({ nextActionAt: gun, caseStatus: i % 2 ? 'DERKENAR' : 'DERDEST' }, events));
    }
    for (const [i, caseId] of bekleyen.entries()) {
      if (i % 5 === 4) continue; // tebliğ kaydı olmayan: süre hesaplanamaz, kayıtlı tarih geçerlidir
      await prisma.notificationQueue.create({
        data: { tenantId, caseId, type: 'REMINDER', channel: 'E_TEBLIGAT', recipient: `sentetik-${i}@example.test`, status: 'DELIVERED', deliveredAt: ago(13) } as never,
      });
    }
    const hedef = await waitingCase({ workflowStage: 'ENFORCEMENT', nextActionAt: ago(1) }, [{ stage: 'ENFORCEMENT', days: 2 }]);
    const automation = app.get(AutomationService);
    for (let tur = 0; tur < 4; tur++) await automation.processPendingCases();

    expect((await prisma.case.findUniqueOrThrow({ where: { id: hedef } })).nextActionAt!.getTime()).toBeGreaterThan(Date.now());
    expect(await prisma.decisionLog.count({ where: { caseId: hedef, decision: { contains: 'BANK_INQUIRY' } } })).toBe(1); // kural gerçekten değerlendirildi
    const rows = await prisma.case.findMany({ where: { id: { in: bekleyen } }, include: { lifecycleEvents: { where: { action: NOTICE } } } });
    expect(rows.map((r) => [r.workflowStage, r.lifecycleEvents.length, r.nextActionAt! <= new Date(), r.lastAutoActionAt])).toEqual(rows.map(() => ['WAITING_RESPONSE', 1, true, null]));

    // Yeni süre başlarsa (daha geç tebliğ) uyarılmış dosya da yeniden hesaplanır
    await prisma.notificationQueue.updateMany({ where: { caseId: bekleyen[0] }, data: { deliveredAt: ago(1) } });
    await automation.processPendingCases();
    await automation.processPendingCases();
    expect((await prisma.case.findUniqueOrThrow({ where: { id: bekleyen[0] } })).nextActionAt!.getTime()).toBeGreaterThan(Date.now());
  });

  it('aşama yazan iç yollar kesinleşme hedefini reddeder; öteki aşamalar çalışır', async () => {
    const caseId = await waitingCase();
    const engine = app.get(WorkflowEngine);
    await expect(engine.updateCaseStage(caseId, tenantId, 'ENFORCEMENT', 'sentetik')).rejects.toThrow('İtiraz durumu denetlenmeden');
    expect(await prisma.caseLifecycle.count({ where: { caseId, stage: 'ENFORCEMENT' } })).toBe(0);
    await engine.updateCaseStage(caseId, tenantId, 'SUSPENDED', 'sentetik');
    expect((await prisma.case.findUniqueOrThrow({ where: { id: caseId } })).workflowStage).toBe('SUSPENDED');
  });

  it.each(['ENFORCEMENT', 'ENFORCEMENT_REQUESTED'])('politika motoru geçişi %s hedefini reddeder', async (targetState) => {
    const caseId = await waitingCase();
    const machine = app.get(StateMachineService, { strict: false });
    const spy = jest.spyOn(machine, 'canTransition').mockReturnValue({ allowed: true, reason: 'OK', targetState });
    const result = await machine.applyTransition(caseId, ActionCode.REQUEST_ENFORCEMENT, { tenantId } as never);
    spy.mockRestore();
    expect(result).toMatchObject({ success: false, code: 'INVALID_TRANSITION' });
    expect(result.errorMessage).toContain('İtiraz durumu denetlenmeden');
    expect((await prisma.case.findUniqueOrThrow({ where: { id: caseId } })).workflowStage).toBe('WAITING_RESPONSE');
  });
});
