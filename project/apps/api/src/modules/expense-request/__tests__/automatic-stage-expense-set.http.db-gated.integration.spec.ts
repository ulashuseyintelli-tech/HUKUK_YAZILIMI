// CaseModule grafiği `pdf-poppler`'ı yükler; paket Linux'ta yükleme anında process.exit(1) verir.
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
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
import { AutomationModule } from '../../automation/automation.module';
import { eventIdempotencyKey } from '../../automation/event-consumption';
import { RuleEngine } from '../../automation/rule-engine.service';
import { WorkflowEngine } from '../../automation/workflow-engine.service';
import { CaseModule } from '../../case/case.module';
import { ErrorLogModule } from '../../error-log/error-log.module';
import { MetricsRegistryModule } from '../../metrics-registry/metrics-registry.module';
import { automationExpenseSetMetadata, stageTransitionIdempotencyKey } from '../automatic-stage-expense-set';
import { ExpenseRequestService } from '../expense-request.service';
import { grantClientFinance } from '../../../../test/finance-access';
import { useTariff2026 } from '../../tariff/__tests__/tariff-2026.fixture';

useTariff2026();

/**
 * Otomatik aşama masraf seti — aşama geçişine bağlı istek anahtarı ve Finans bölümü görünürlüğü (F06 R03 PR-2).
 * GERÇEK HTTP + disposable PostgreSQL; veriler sentetiktir.
 *
 * Ölçülen kusur: `WorkflowEngine.updateCaseStage` aşama masraf setini anahtarsız ve arka planda yazıyordu; aynı geçiş yeniden
 * işlenirse ikinci talep yazılabiliyordu ve set yazılamadığında (çok alacaklı, alacaklısız, dövizli matrah, hata) neden yalnız
 * günlükte kalıyordu.
 *
 * Sözleşme: anahtar, aşama değişikliğiyle aynı transaction'da yazılan geçiş satırına bağlıdır; otomasyon hedef SEÇMEZ;
 * oluşmayan set dosyanın Finans bölümünde neden koduyla okunur ve aynı geçiş için kullanıcı tarafından tek kez tamamlanır.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) {
  throw new Error('AUTOMATIC-STAGE-EXPENSE-SET DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
}
const describeWithDisposableDb = TEST_DB_URL ? describe : describe.skip;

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

describeWithDisposableDb('Otomatik aşama masraf seti — geçişe bağlı anahtar ve görünürlük (HTTP + disposable PostgreSQL)', () => {
  jest.setTimeout(300_000);

  let prisma: PrismaClient;
  let app: INestApplication;
  let engine: WorkflowEngine;
  let expense: ExpenseRequestService;
  let tenantId: string;
  let otherTenantId: string;
  let adminId: string;
  let viewerId: string;
  let otherAdminId: string;
  let clientA: string;
  let clientB: string;
  const suffix = randomUUID().slice(0, 8);

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await prisma.$connect();
    const identity = new DbUserIdentityGuard(() => prisma);
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), StorageModule, ErrorLogModule, MetricsRegistryModule, CaseModule, AutomationModule],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue(identity)
      .overrideGuard(AuthGuard('jwt'))
      .useValue(identity)
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    await app.listen(0, '127.0.0.1');
    for (const job of app.get(SchedulerRegistry, { strict: false }).getCronJobs().values()) job.stop();
    engine = app.get(WorkflowEngine);
    // YR-3 (R06): süresi dolan tebligat artık aşama değiştirmez, kesinleşme aşaması da yazılamaz. Geçiş ↔ masraf seti bağı bu testte
    // SEIZURE geçişiyle ölçülür; olay kuralının yalnız hedefi değiştirilir.
    const rules = app.get(RuleEngine);
    const real = rules.checkNotificationExpiry.bind(rules);
    rules.checkNotificationExpiry = async (id) => {
      const rule = await real(id);
      return rule && { ...rule, requiresObjectionReview: false, nextStage: 'SEIZURE' };
    };
    expense = app.get(ExpenseRequestService, { strict: false });

    tenantId = `test-ci-ases-${suffix}`;
    otherTenantId = `test-ci-ases-b-${suffix}`;
    await prisma.tenant.create({ data: { id: tenantId, name: 'CI ASES', slug: tenantId } });
    await prisma.tenant.create({ data: { id: otherTenantId, name: 'CI ASES B', slug: otherTenantId } });
    const user = (tenant: string, label: string, role: 'ADMIN' | 'VIEWER') =>
      prisma.user.create({ data: { tenantId: tenant, email: `${label}-${suffix}@example.test`, name: label, surname: 'ASES', role } });
    adminId = (await user(tenantId, 'admin', 'ADMIN')).id;
    viewerId = (await user(tenantId, 'viewer', 'VIEWER')).id;
    otherAdminId = (await user(otherTenantId, 'admin-b', 'ADMIN')).id;
    const client = (label: string) => prisma.client.create({ data: { tenantId, type: 'COMPANY', companyName: label, displayName: label } });
    clientA = (await client('Sentetik alacaklı A')).id;
    clientB = (await client('Sentetik alacaklı B')).id;
    await grantClientFinance(prisma, tenantId, adminId, clientA, clientB);
    await grantClientFinance(prisma, tenantId, viewerId, clientA, clientB); // VIEWER reddi yalnız roldendir
  });

  afterAll(async () => {
    await app.close();
    for (const id of [tenantId, otherTenantId]) {
      await prisma.auditLog.deleteMany({ where: { tenantId: id } });
      await prisma.tenant.delete({ where: { id } });
    }
    expect(await prisma.tenant.count({ where: { id: { in: [tenantId, otherTenantId] } } })).toBe(0);
    await prisma.$disconnect();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const http = () => request(app.getHttpServer());
  const status = (caseId: string, userId = adminId) => http().get(`/expense-requests/case/${caseId}/automatic-sets`).set('x-test-user-id', userId);
  const complete = (caseId: string, stageCode: string, body: Record<string, unknown>, userId = adminId) =>
    http().post(`/expense-requests/case/${caseId}/stage/${stageCode}`).set('x-test-user-id', userId).send(body);

  const openCase = async (label: string, creditors: string[], currency: 'TRY' | 'USD' = 'TRY'): Promise<string> => {
    const row = await prisma.case.create({ data: { tenantId, fileNumber: `CI-ASES-${label}-${suffix}`, type: 'GENERAL_EXECUTION', currency, principalAmount: 10_000 } });
    for (const clientId of creditors) await prisma.caseClient.create({ data: { caseId: row.id, clientId } });
    return row.id;
  };

  /** Aşamayı otomasyon yoluyla değiştirir ve arka plandaki masraf seti denemesinin SONUÇLANMASINI bekler (boş kanıt olmasın). */
  const advance = async (caseId: string, stage: 'SEIZURE' | 'SALE_REQUEST') => {
    const spy = jest.spyOn(expense, 'createStageExpenseSet');
    const before = spy.mock.results.length;
    await engine.updateCaseStage(caseId, tenantId, stage, 'sentetik geçiş');
    expect(spy.mock.results.length).toBe(before + 1);
    await Promise.resolve(spy.mock.results[before].value).catch(() => undefined);
    const lifecycle = await prisma.caseLifecycle.findFirstOrThrow({ where: { caseId, stage }, orderBy: { createdAt: 'desc' } });
    return { transitionId: lifecycle.id, key: stageTransitionIdempotencyKey(lifecycle.id), keyArg: (spy.mock.calls[before][4] as { idempotencyKey?: string }).idempotencyKey };
  };
  const setsOf = (caseId: string) => prisma.expenseRequest.findMany({ where: { caseId }, orderBy: { createdAt: 'asc' } });
  const stageGaps = async (caseId: string) => ((await status(caseId)).body.gaps as Array<Record<string, unknown>>).filter((gap) => gap.kind === 'STAGE_TRANSITION');

  describe('anahtar aşama geçişine bağlıdır', () => {
    it('tek alacaklı: set geçiş satırının anahtarıyla yazılır; aynı geçişin yeniden denemesi ikinci talep yazmaz; eksik set görünmez', async () => {
      const caseId = await openCase('tek', [clientA]);

      const { transitionId, key, keyArg } = await advance(caseId, 'SEIZURE');

      expect(keyArg).toBe(key);
      expect(key).toBe(`automation:STAGE_TRANSITION:${transitionId}`);
      const [set, ...rest] = await setsOf(caseId);
      expect(rest).toEqual([]);
      expect({ key: set.idempotencyKey, stageCode: set.stageCode, clientId: set.clientId, createdById: set.createdById }).toEqual({ key, stageCode: 'SEIZURE', clientId: clientA, createdById: 'system' });

      const retried = await expense.createStageExpenseSet(caseId, 'SEIZURE', tenantId, 'system', { idempotencyKey: key });
      expect({ id: retried.id, replay: (retried as { idempotentReplay?: boolean }).idempotentReplay }).toEqual({ id: set.id, replay: true });
      expect(await setsOf(caseId)).toHaveLength(1);
      expect((await status(caseId)).body).toMatchObject({ caseId, gaps: [] });
    });

    it('iki AYRI geçiş (aşamadan çıkıp yeniden girme): her geçiş kendi anahtarıyla bir set yazar', async () => {
      const caseId = await openCase('iki-gecis', [clientA]);

      const first = await advance(caseId, 'SEIZURE');
      await engine.updateCaseStage(caseId, tenantId, 'PARTIAL_PAYMENT', 'sentetik geçiş');
      const second = await advance(caseId, 'SEIZURE');

      expect(first.key).not.toBe(second.key);
      expect((await setsOf(caseId)).map((set) => set.idempotencyKey).sort()).toEqual([first.key, second.key].sort());
    });

    it('AYNI geçişin yinelenmesi (dosya zaten o aşamada; ardışık ve EŞZAMANLI): tek geçiş satırı, tek set', async () => {
      const caseId = await openCase('yinele', [clientA]);
      const spy = jest.spyOn(expense, 'createStageExpenseSet');

      await Promise.all([1, 2, 3, 4].map(() => engine.updateCaseStage(caseId, tenantId, 'SEIZURE', 'sentetik geçiş')));
      await engine.updateCaseStage(caseId, tenantId, 'SEIZURE', 'sentetik geçiş');
      await Promise.all(spy.mock.results.map((result) => Promise.resolve(result.value).catch(() => undefined)));

      expect(spy).toHaveBeenCalledTimes(1);
      expect(await prisma.caseLifecycle.count({ where: { caseId, stage: 'SEIZURE' } })).toBe(1);
      expect(await setsOf(caseId)).toHaveLength(1);
      expect((await prisma.case.findUniqueOrThrow({ where: { id: caseId } })).workflowStage).toBe('SEIZURE');
    });

    it('masraf seti beklemeyen aşama (PARTIAL_PAYMENT): geçiş satırı işaret taşımaz, set denenmez', async () => {
      const caseId = await openCase('eslemesiz', [clientA]);
      const spy = jest.spyOn(expense, 'createStageExpenseSet');

      await engine.updateCaseStage(caseId, tenantId, 'PARTIAL_PAYMENT', 'sentetik geçiş');

      expect(spy).not.toHaveBeenCalled();
      expect((await prisma.caseLifecycle.findFirstOrThrow({ where: { caseId } })).metadata).toBeNull();
      expect(await stageGaps(caseId)).toEqual([]);
    });
  });

  describe('otomasyon hedef seçmez; oluşmayan set neden koduyla okunur ve aynı ekrandan tamamlanır', () => {
    it('HEDEF SEÇİMİ GEREKLİ (iki alacaklı): set yazılmaz; neden + adaylar okunur; hedef seçilerek geçişin anahtarıyla TEK set oluşur', async () => {
      const caseId = await openCase('iki-alacakli', [clientA, clientB]);
      const { transitionId, key } = await advance(caseId, 'SEIZURE');
      expect(await setsOf(caseId)).toEqual([]);

      const read = await status(caseId);
      expect(read.status).toBe(200);
      expect(read.body.target).toEqual({ available: true, selectionRequired: true, candidates: [{ clientId: clientA, name: 'Sentetik alacaklı A' }, { clientId: clientB, name: 'Sentetik alacaklı B' }].sort((x, y) => x.clientId.localeCompare(y.clientId)) });
      expect(read.body.gaps).toEqual([
        expect.objectContaining({ kind: 'OPENING', stageCode: 'OPENING', reasonCode: 'EXPENSE_TARGET_REQUIRED', creatable: true }),
        expect.objectContaining({ kind: 'STAGE_TRANSITION', stageCode: 'SEIZURE', transitionId, reasonCode: 'EXPENSE_TARGET_REQUIRED', creatable: true }),
      ]);

      const withoutTarget = await complete(caseId, 'SEIZURE', { automationTransitionId: transitionId });
      expect({ status: withoutTarget.status, code: withoutTarget.body.code }).toEqual({ status: 409, code: 'EXPENSE_TARGET_REQUIRED' });
      expect(await setsOf(caseId)).toEqual([]);

      const created = await complete(caseId, 'SEIZURE', { automationTransitionId: transitionId, clientId: clientB });
      expect({ status: created.status, clientId: created.body.clientId, replay: created.body.idempotentReplay }).toEqual({ status: 201, clientId: clientB, replay: false });
      const repeated = await complete(caseId, 'SEIZURE', { automationTransitionId: transitionId, clientId: clientB });
      expect({ status: repeated.status, id: repeated.body.id, replay: repeated.body.idempotentReplay }).toEqual({ status: 201, id: created.body.id, replay: true });
      const otherTarget = await complete(caseId, 'SEIZURE', { automationTransitionId: transitionId, clientId: clientA });
      expect({ status: otherTarget.status, code: otherTarget.body.code }).toEqual({ status: 409, code: 'IDEMPOTENCY_KEY_CONFLICT' });

      const sets = await setsOf(caseId);
      expect(sets.map((set) => ({ key: set.idempotencyKey, clientId: set.clientId, createdById: set.createdById }))).toEqual([{ key, clientId: clientB, createdById: adminId }]);
      expect(await prisma.accountingJournalEntry.count({ where: { tenantId, caseId, sourceType: 'EXPENSE_REQUEST' } })).toBe(1);
      expect((await status(caseId)).body.gaps).toEqual([]);
    });

    it('EŞZAMANLI TAMAMLAMA (iki alacaklı): aynı hedefle iki istek tek set yazar; farklı hedefle ikinci istek 409 alır, yine tek set', async () => {
      const same = await openCase('yaris-ayni', [clientA, clientB]);
      const { transitionId } = await advance(same, 'SEIZURE');
      const sameResults = await Promise.all([1, 2, 3].map(() => complete(same, 'SEIZURE', { automationTransitionId: transitionId, clientId: clientB })));
      expect(sameResults.map((res) => res.status)).toEqual([201, 201, 201]);
      expect(new Set(sameResults.map((res) => res.body.id)).size).toBe(1);
      expect(await setsOf(same)).toHaveLength(1);

      const differ = await openCase('yaris-farkli', [clientA, clientB]);
      const other = await advance(differ, 'SEIZURE');
      const differResults = await Promise.all([clientA, clientB].map((clientId) => complete(differ, 'SEIZURE', { automationTransitionId: other.transitionId, clientId })));
      expect(differResults.map((res) => res.status).sort()).toEqual([201, 409]);
      expect(differResults.find((res) => res.status === 409)?.body).toMatchObject({ code: 'IDEMPOTENCY_KEY_CONFLICT' });
      expect(await setsOf(differ)).toHaveLength(1);
      expect(await stageGaps(differ)).toEqual([]);
    });

    it('DÖVİZLİ MATRAH + iki alacaklı: neden dövizli matrahtır ve oluşturulamaz (hedef seçimi boşuna istenmez)', async () => {
      const caseId = await openCase('usd-iki', [clientA, clientB], 'USD');
      await advance(caseId, 'SEIZURE');

      expect(await stageGaps(caseId)).toEqual([expect.objectContaining({ stageCode: 'SEIZURE', reasonCode: 'STAGE_EXPENSE_FX_BASIS_POLICY_MISSING', creatable: false })]);
    });

    it('İPTAL EDİLEN açılış talebi "eksik açılış seti" üretmez', async () => {
      const caseId = await openCase('acilis-iptal', [clientA, clientB]);
      const before = ((await status(caseId)).body.gaps as Array<Record<string, unknown>>).filter((gap) => gap.kind === 'OPENING');
      expect(before).toEqual([expect.objectContaining({ reasonCode: 'EXPENSE_TARGET_REQUIRED', creatable: true })]);
      const created = await http().post(`/expense-requests/case/${caseId}/opening`).set('x-test-user-id', adminId).send({ clientId: clientA });
      expect(created.status).toBe(201);
      await prisma.expenseRequest.update({ where: { id: created.body.id }, data: { status: 'CANCELLED' } });

      expect(((await status(caseId)).body.gaps as Array<Record<string, unknown>>).filter((gap) => gap.kind === 'OPENING')).toEqual([]);
    });

    it('AÇILIŞ SETİ (iki alacaklı): hedef seçilerek açılış ucundan oluşturulur; eksik set kalmaz', async () => {
      const caseId = await openCase('acilis-hedef', [clientA, clientB]);
      expect((await status(caseId)).body.gaps).toEqual([expect.objectContaining({ kind: 'OPENING', reasonCode: 'EXPENSE_TARGET_REQUIRED', creatable: true })]);

      const created = await http().post(`/expense-requests/case/${caseId}/opening`).set('x-test-user-id', adminId).send({ clientId: clientA });

      expect({ status: created.status, clientId: created.body.clientId }).toEqual({ status: 201, clientId: clientA });
      expect((await status(caseId)).body.gaps).toEqual([]);
    });

    it('ALACAKLI İLİŞKİSİ EKSİK (aday yok): set yazılmaz; neden okunur; ekrandan oluşturulamaz (409)', async () => {
      const caseId = await openCase('alacaklisiz', []);
      const { transitionId } = await advance(caseId, 'SEIZURE');

      // Soru 17 (B): müvekkili hiç yazılı olmayan dosyanın masraf bilgisi herkese kapalıdır.
      const closed = [await status(caseId), await complete(caseId, 'SEIZURE', { automationTransitionId: transitionId })];
      expect(closed.map((res) => [res.status, res.body.code])).toEqual([[403, 'CLIENT_FINANCE_SCOPE_DENIED'], [403, 'CLIENT_FINANCE_SCOPE_DENIED']]);
      // Müvekkil yalnız dosya kaydında yazılıysa kişi neden kaydını okur; alacaklı ilişkisi yine eksiktir.
      await prisma.case.update({ where: { id: caseId }, data: { clientId: clientA } });
      const read = await status(caseId);
      expect(read.body.target).toEqual({ available: false, selectionRequired: false, candidates: [] });
      expect(read.body.gaps).toEqual([
        expect.objectContaining({ kind: 'OPENING', reasonCode: 'EXPENSE_TARGET_MISSING', creatable: false }),
        expect.objectContaining({ kind: 'STAGE_TRANSITION', transitionId, reasonCode: 'EXPENSE_TARGET_MISSING', creatable: false }),
      ]);
      expect(String(read.body.gaps[1].message)).toContain('Alacaklı ilişkisi eksik');

      const attempt = await complete(caseId, 'SEIZURE', { automationTransitionId: transitionId });
      expect({ status: attempt.status, code: attempt.body.code }).toEqual({ status: 409, code: 'EXPENSE_TARGET_MISSING' });
      expect(await setsOf(caseId)).toEqual([]);
    });

    it('DÖVİZLİ MATRAH (haciz seti, USD dosya): set yazılmaz; neden okunur; ekrandan oluşturulamaz (409)', async () => {
      const caseId = await openCase('dovizli', [clientA], 'USD');
      const { transitionId } = await advance(caseId, 'SEIZURE');

      expect(await stageGaps(caseId)).toEqual([
        expect.objectContaining({ stageCode: 'SEIZURE', transitionId, reasonCode: 'STAGE_EXPENSE_FX_BASIS_POLICY_MISSING', creatable: false }),
      ]);
      const attempt = await complete(caseId, 'SEIZURE', { automationTransitionId: transitionId });
      expect({ status: attempt.status, code: attempt.body.code }).toEqual({ status: 409, code: 'STAGE_EXPENSE_FX_BASIS_POLICY_MISSING' });
      expect(await setsOf(caseId)).toEqual([]);
    });

    it('BEKLENMEYEN HATA: otomatik yazım hata verirse neden okunur; ekrandan tamamlanınca tek set ve eksik kalmaz', async () => {
      const caseId = await openCase('hata', [clientA]);
      await prisma.expenseRequest.create({ data: { tenantId, caseId, clientId: clientA, totalAmount: 10, createdById: adminId } }); // açılış boşluğu bu vakanın konusu değil
      jest.spyOn(expense, 'createStageExpenseSet').mockRejectedValueOnce(new Error('sentetik geçici hata'));
      await engine.updateCaseStage(caseId, tenantId, 'SEIZURE', 'sentetik geçiş');
      await new Promise((resolve) => setImmediate(resolve));
      jest.restoreAllMocks();
      const lifecycle = await prisma.caseLifecycle.findFirstOrThrow({ where: { caseId, stage: 'SEIZURE' } });

      expect((await status(caseId)).body.gaps).toEqual([
        expect.objectContaining({ kind: 'STAGE_TRANSITION', transitionId: lifecycle.id, reasonCode: 'AUTOMATIC_EXPENSE_SET_UNEXPECTED_FAILURE', creatable: true }),
      ]);

      const created = await complete(caseId, 'SEIZURE', { automationTransitionId: lifecycle.id });
      expect(created.status).toBe(201);
      expect((await setsOf(caseId)).filter((set) => set.stageCode === 'SEIZURE').map((set) => set.idempotencyKey)).toEqual([stageTransitionIdempotencyKey(lifecycle.id)]);
      expect((await status(caseId)).body.gaps).toEqual([]);
    });

    it('İPTAL EDİLEN set "eksik" sayılmaz (kullanıcı kararı); aynı geçiş için yeniden oluşturulamaz', async () => {
      const caseId = await openCase('iptal', [clientA]);
      const { transitionId, key } = await advance(caseId, 'SEIZURE');
      await prisma.expenseRequest.updateMany({ where: { tenantId, idempotencyKey: key }, data: { status: 'CANCELLED' } });

      expect(await stageGaps(caseId)).toEqual([]);
      const attempt = await complete(caseId, 'SEIZURE', { automationTransitionId: transitionId });
      expect({ status: attempt.status, code: attempt.body.code }).toEqual({ status: 409, code: 'IDEMPOTENCY_KEY_CANCELLED' });
    });
  });

  describe('olay yolu (tebligat süresi doldu): geçiş satırı olayın anahtarını taşır', () => {
    it('iki alacaklı dosyada set kesin reddedilir, aşama değişir; eksik set okunur ve OLAYIN anahtarıyla tamamlanır', async () => {
      const caseId = await openCase('olay', [clientA, clientB]);
      await prisma.case.update({ where: { id: caseId }, data: { isAutoMode: true, workflowStage: 'WAITING_RESPONSE' } });
      const past = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
      const eventId = (await prisma.notificationQueue.create({
        data: { tenantId, caseId, type: 'PAYMENT_ORDER', channel: 'E_TEBLIGAT', recipient: `borclu-${suffix}@example.test`, status: 'DELIVERED', deliveredAt: past, expiresAt: past } as never,
      })).id;

      await engine.processCase(caseId, tenantId, { propagateErrors: true });

      expect((await prisma.case.findUniqueOrThrow({ where: { id: caseId } })).workflowStage).toBe('SEIZURE');
      const [gap, ...rest] = await stageGaps(caseId);
      expect(rest).toEqual([]);
      expect(gap).toMatchObject({ stageCode: 'SEIZURE', reasonCode: 'EXPENSE_TARGET_REQUIRED', creatable: true });

      const created = await complete(caseId, 'SEIZURE', { automationTransitionId: gap.transitionId, clientId: clientA });
      expect(created.status).toBe(201);
      expect((await setsOf(caseId)).map((set) => set.idempotencyKey)).toEqual([eventIdempotencyKey('NOTIFICATION_EXPIRED', eventId)]);
      expect(await stageGaps(caseId)).toEqual([]);
    });
  });

  describe('kapalı / arşivdeki dosya (FINAL R03 K-EK-07): otomasyon gerekçe veremediği için set yazmaz; kullanıcı gerekçeyle tamamlar', () => {
    const REASON = 'Kapanıştan sonra iade gelen tebligat';
    const REQUIRED = { status: 409, code: 'EXPENSE_CLOSED_CASE_REASON_REQUIRED' };
    const createdAudits = async (caseId: string) =>
      (await prisma.expenseAuditLog.findMany({ where: { expenseRequest: { caseId }, action: 'CREATED' } })).map((row) => [row.userId, row.details]);

    it('kapalı dosya: set yazılmaz; neden ve uyarı okunur; gerekçesiz tamamlama reddedilir, gerekçeyle geçişin anahtarıyla TEK set oluşur', async () => {
      const caseId = await openCase('kapali', [clientA]);
      await prisma.case.update({ where: { id: caseId }, data: { caseStatus: 'HITAM' } });
      const { transitionId, key } = await advance(caseId, 'SEIZURE');
      expect(await setsOf(caseId)).toEqual([]);

      const read = await status(caseId);
      expect(read.body.closedCase).toEqual({ message: 'Dosya kapalı: masraf seti yalnız gerekçe yazılarak oluşturulur; gerekçe denetim kaydına yazılır.' });
      expect(read.body.gaps).toEqual([
        expect.objectContaining({ kind: 'STAGE_TRANSITION', stageCode: 'SEIZURE', transitionId, reasonCode: 'EXPENSE_CLOSED_CASE_REASON_REQUIRED', creatable: true }),
      ]);

      const refused = await complete(caseId, 'SEIZURE', { automationTransitionId: transitionId });
      expect({ status: refused.status, code: refused.body.code }).toEqual(REQUIRED);
      expect(await setsOf(caseId)).toEqual([]);

      const created = await complete(caseId, 'SEIZURE', { automationTransitionId: transitionId, closedCaseReason: REASON });
      expect(created.status).toBe(201);
      expect((await setsOf(caseId)).map((set) => ({ id: set.id, key: set.idempotencyKey, createdById: set.createdById }))).toEqual([{ id: created.body.id, key, createdById: adminId }]);
      expect(await createdAudits(caseId)).toEqual([[adminId, expect.objectContaining({ stageCode: 'SEIZURE', closedCaseReason: REASON, caseStatus: 'HITAM', caseArchived: false })]]);
      expect((await status(caseId)).body.gaps).toEqual([]);
    });

    it('arşivdeki iki alacaklı dosya: neden hedef seçimidir, uyarı ayrıca döner; hedef ve gerekçe birlikte aranır (açılış ve aşama seti)', async () => {
      const caseId = await openCase('arsiv', [clientA, clientB]);
      const { transitionId } = await advance(caseId, 'SEIZURE');
      expect((await status(caseId)).body).not.toHaveProperty('closedCase'); // açık dosyada uyarı alanı yoktur
      await prisma.case.update({ where: { id: caseId }, data: { isArchived: true } });

      const read = await status(caseId);
      expect(read.body.closedCase.message).toMatch(/^Dosya arşivde: masraf seti yalnız gerekçe yazılarak/);
      expect(read.body.gaps.map((gap: Record<string, unknown>) => [gap.kind, gap.reasonCode, gap.creatable])).toEqual([
        ['OPENING', 'EXPENSE_TARGET_REQUIRED', true], ['STAGE_TRANSITION', 'EXPENSE_TARGET_REQUIRED', true],
      ]);

      const create = {
        stage: (body: object) => complete(caseId, 'SEIZURE', { automationTransitionId: transitionId, ...body }),
        opening: (body: object) => http().post(`/expense-requests/case/${caseId}/opening`).set('x-test-user-id', adminId).send(body),
      };
      for (const run of Object.values(create)) {
        const noTarget = await run({ closedCaseReason: REASON });
        const noReason = await run({ clientId: clientB });
        expect([noTarget.body.code, { status: noReason.status, code: noReason.body.code }]).toEqual(['EXPENSE_TARGET_REQUIRED', REQUIRED]);
        expect((await run({ clientId: clientB, closedCaseReason: REASON })).status).toBe(201);
      }
      expect((await setsOf(caseId)).map((set) => [set.stageCode, set.clientId]).sort()).toEqual([['OPENING', clientB], ['SEIZURE', clientB]]);
      expect((await createdAudits(caseId)).map(([, details]) => details)).toEqual(
        [1, 2].map(() => expect.objectContaining({ closedCaseReason: REASON, caseStatus: 'DERDEST', caseArchived: true })),
      );
      expect((await status(caseId)).body.gaps).toEqual([]);
    });

    it('olay yolu (tebligat süresi doldu): set kesin reddedilir, aşama değişir, olay tekrar denenmez; set gerekçeyle olayın anahtarıyla tamamlanır', async () => {
      const caseId = await openCase('kapali-olay', [clientA]);
      await prisma.case.update({ where: { id: caseId }, data: { isAutoMode: true, workflowStage: 'WAITING_RESPONSE', caseStatus: 'INFAZ' } });
      const past = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
      const eventId = (await prisma.notificationQueue.create({
        data: { tenantId, caseId, type: 'PAYMENT_ORDER', channel: 'E_TEBLIGAT', recipient: `borclu-k-${suffix}@example.test`, status: 'DELIVERED', deliveredAt: past, expiresAt: past } as never,
      })).id;
      const spy = jest.spyOn(expense, 'createStageExpenseSet');

      await engine.processCase(caseId, tenantId, { propagateErrors: true });
      await engine.processCase(caseId, tenantId, { propagateErrors: true });

      expect(spy).toHaveBeenCalledTimes(1);
      expect((await prisma.case.findUniqueOrThrow({ where: { id: caseId } })).workflowStage).toBe('SEIZURE');
      expect(await setsOf(caseId)).toEqual([]);
      const [gap, ...rest] = await stageGaps(caseId);
      expect(rest).toEqual([]);
      expect(gap).toMatchObject({ stageCode: 'SEIZURE', reasonCode: 'EXPENSE_CLOSED_CASE_REASON_REQUIRED', creatable: true });

      expect((await complete(caseId, 'SEIZURE', { automationTransitionId: gap.transitionId, closedCaseReason: REASON })).status).toBe(201);
      expect((await setsOf(caseId)).map((set) => set.idempotencyKey)).toEqual([eventIdempotencyKey('NOTIFICATION_EXPIRED', eventId)]);
      expect(await stageGaps(caseId)).toEqual([]);
    });
  });

  describe('sınırlar', () => {
    it('anahtar kullanıcıdan alınmaz: automationTransitionId + idempotencyKey birlikte 400; kullanıcı `automation:` anahtarı 400', async () => {
      const caseId = await openCase('sinir-anahtar', [clientA, clientB]);
      const { transitionId, key } = await advance(caseId, 'SEIZURE');

      const both = await complete(caseId, 'SEIZURE', { automationTransitionId: transitionId, idempotencyKey: 'kullanici-anahtari-0001', clientId: clientA });
      const reserved = await complete(caseId, 'SEIZURE', { idempotencyKey: key, clientId: clientA });

      expect({ status: both.status, code: both.body.code }).toEqual({ status: 400, code: 'AUTOMATION_TRANSITION_KEY_EXCLUSIVE' });
      expect({ status: reserved.status, code: reserved.body.code }).toEqual({ status: 400, code: 'IDEMPOTENCY_KEY_RESERVED' });
      expect(await setsOf(caseId)).toEqual([]);
    });

    it('geçiş bu dosyaya ve bu aşama setine ait olmalıdır: başka dosyanın geçişi, başka aşama kodu, işaretsiz (eski) geçiş → 404; eski geçiş eksik sayılmaz', async () => {
      const caseId = await openCase('sinir-gecis', [clientA, clientB]);
      const otherCaseId = await openCase('sinir-gecis-b', [clientA, clientB]);
      const { transitionId } = await advance(caseId, 'SEIZURE');
      const legacy = await prisma.caseLifecycle.create({ data: { caseId, stage: 'SEIZURE', action: 'Aşama değişikliği: SEIZURE', description: 'eski kayıt', triggeredBy: 'AUTO' } });

      const attempts = [
        await complete(otherCaseId, 'SEIZURE', { automationTransitionId: transitionId, clientId: clientA }),
        await complete(caseId, 'SALE', { automationTransitionId: transitionId, clientId: clientA }),
        await complete(caseId, 'SEIZURE', { automationTransitionId: legacy.id, clientId: clientA }),
        await complete(caseId, 'SEIZURE', { automationTransitionId: 'olmayan-gecis', clientId: clientA }),
      ];

      expect(attempts.map((res) => [res.status, res.body.code])).toEqual(Array(4).fill([404, 'AUTOMATION_TRANSITION_NOT_FOUND']));
      expect((await stageGaps(caseId)).map((gap) => gap.transitionId)).toEqual([transitionId]);
      expect(await setsOf(caseId)).toEqual([]);
      expect(await setsOf(otherCaseId)).toEqual([]);
    });

    it('başka büro dosyayı göremez (okuma ve tamamlama 404); VIEWER okur ama yazamaz (403)', async () => {
      const caseId = await openCase('sinir-buro', [clientA, clientB]);
      const { transitionId } = await advance(caseId, 'SEIZURE');

      const foreignRead = await status(caseId, otherAdminId);
      const foreignWrite = await complete(caseId, 'SEIZURE', { automationTransitionId: transitionId, clientId: clientA }, otherAdminId);
      const viewerRead = await status(caseId, viewerId);
      const viewerWrite = await complete(caseId, 'SEIZURE', { automationTransitionId: transitionId, clientId: clientA }, viewerId);

      expect([foreignRead.status, foreignWrite.status, viewerRead.status, viewerWrite.status]).toEqual([404, 404, 200, 403]);
      expect(viewerWrite.body.code).toBe('VIEWER_WRITE_DENIED');
      expect(await setsOf(caseId)).toEqual([]);
    });

    it('işaret biçimi: olay anahtarı yalnız `automation:` önekiyle kabul edilir (bozuk işaret eksik set üretmez)', async () => {
      const caseId = await openCase('sinir-isaret', [clientA, clientB]);
      await prisma.caseLifecycle.create({ data: { caseId, stage: 'SEIZURE', action: 'test', description: 'bozuk işaret', triggeredBy: 'AUTO', metadata: { automationExpenseSet: { stageCode: 'SEIZURE', idempotencyKey: 'kullanici-anahtari' } } } });
      const valid = await prisma.caseLifecycle.create({ data: { caseId, stage: 'SEIZURE', action: 'test', description: 'geçerli işaret', triggeredBy: 'AUTO', metadata: automationExpenseSetMetadata('SEIZURE', eventIdempotencyKey('NOTIFICATION_EXPIRED', `sentetik-${suffix}`)) as never } });

      expect((await stageGaps(caseId)).map((gap) => gap.transitionId)).toEqual([valid.id]);
    });
  });
});
