// Linux'ta içe aktarma sırasında process.exit çağırabilen PDF bağımlılığı bu testte kullanılmaz.
jest.mock('pdf-poppler', () => ({ convert: jest.fn() }));

import { randomUUID } from 'node:crypto';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { PrismaService } from '../../../prisma/prisma.service';
import { CaseDebtorLifecycleGuardService } from '../../case-debtor-lifecycle-guard/case-debtor-lifecycle-guard.service';
import { ClientStatementMonthlyDeliveryService } from '../../client-statement/client-statement-monthly-delivery.service';
import { SchedulerService } from '../../scheduler/scheduler.service';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Scheduled task history requires TEST_DATABASE_URL in CI.');
const describeDb = url ? describe : describe.skip;
const producers = ['THIRD_PARTY_NOTICE', 'EXTERNAL_CASE_FOLLOWUP', 'MONTHLY_STATEMENT_SKIP'] as const;

async function seed(db: PrismaService, tenantId: string) {
  await db.tenant.create({ data: { id: tenantId, name: tenantId, slug: tenantId } });
  const client = await db.client.create({ data: { tenantId, type: 'COMPANY', displayName: 'Sentetik Müvekkil' } });
  const file = await db.case.create({ data: { tenantId, type: 'GENERAL_EXECUTION', fileNumber: tenantId } });
  const debtor = await db.debtor.create({ data: { tenantId, type: 'COMPANY', name: 'Sentetik Borçlu', companyName: 'Sentetik Borçlu' } });
  const caseDebtor = await db.caseDebtor.create({
    data: { caseId: file.id, debtorId: debtor.id },
    select: {
      debtorId: true, debtor: { select: { name: true } },
      case: { select: { id: true, tenantId: true, fileNumber: true } },
    },
  });
  return { client, caseDebtor };
}

describeDb('F05 PR-8 — zamanlanmış görevlerin oluşturma geçmişi (PostgreSQL)', () => {
  const tenantId = 'test-f05-scheduled-' + randomUUID();
  let db: PrismaService;
  let fixture: Awaited<ReturnType<typeof seed>>;

  beforeAll(async () => {
    db = new PrismaService({ datasources: { db: { url } } });
    fixture = await seed(db, tenantId);
  });

  afterEach(async () => {
    await db.taskHistoryEvent.deleteMany({ where: { tenantId } });
    await db.task.deleteMany({ where: { tenantId } });
  });

  afterAll(async () => {
    try {
      // Bu koşuya ait dosya, borçlu, dosya borçlusu ve müvekkil de FK'lar üzerinden silinir.
      await db.tenant.deleteMany({ where: { id: tenantId } });
    } finally {
      await db.$disconnect();
    }
  });

  // Yalnız tek kayıt işleyen üreticiyi çağır. Cron, genel tarama ve teslim portu devreye girmez.
  function produce(producer: typeof producers[number], prisma: PrismaService) {
    const { client, caseDebtor } = fixture;
    if (producer === 'MONTHLY_STATEMENT_SKIP') {
      const monthly = new ClientStatementMonthlyDeliveryService(prisma, undefined!, undefined!, undefined!);
      jest.spyOn(monthly['logger'], 'error').mockImplementation(() => undefined);
      return monthly['recordSkippedStatementTrace'](client, '2026-05', 'NON_TRY_SOURCE', {
        currencies: ['USD'], sources: ['ExpenseRequest'],
      });
    }
    const guard = new CaseDebtorLifecycleGuardService(prisma);
    const scheduler = new SchedulerService(prisma, undefined!, undefined!, undefined!, guard, undefined!);
    return producer === 'THIRD_PARTY_NOTICE'
      ? scheduler['createIhbarnameReminderTask']({ caseDebtor, name: 'Sentetik Kurum', ihbarname89_1_date: new Date('2026-01-05'), ihbarname89_1_served_on: new Date('2026-01-07') }, '89_2')
      : scheduler['createExternalCaseFollowupTask']({ caseDebtor, externalOffice: 'Sentetik Daire', externalCaseNo: '2026/1' });
  }

  describe.each(producers)('%s', producer => {
    const monthly = producer === 'MONTHLY_STATEMENT_SKIP';

    it('göreve bağlı tek SYSTEM oluşturma kaydı başlangıç değerlerini taşır', async () => {
      const result = await produce(producer, db);
      if (monthly) expect(result).toBe('CREATED');
      const tasks = await db.task.findMany({ where: { tenantId }, include: { historyEvents: true } });
      expect(tasks).toHaveLength(1);
      const [task] = tasks;
      const caseId = monthly ? null : fixture.caseDebtor.case.id;
      const priority = producer === 'THIRD_PARTY_NOTICE' ? 'HIGH' : 'MEDIUM';
      expect(task).toMatchObject({
        tenantId, caseId, clientId: monthly ? fixture.client.id : null, createdById: null, assigneeId: null,
        priority, status: 'PENDING', dueDate: monthly ? null : expect.any(Date),
      });
      expect(task.historyEvents).toHaveLength(1);
      expect(task.historyEvents[0]).toMatchObject({
        tenantId, taskId: task.id, eventType: 'CREATED', actorType: 'SYSTEM', actorUserId: null, actorRole: null,
        authoritySource: 'SYSTEM_PRODUCER', fromValue: null, toValue: 'PENDING', correlationId: expect.stringMatching(/\S/),
      });
      expect(task.historyEvents[0].details).toEqual({
        producer, caseId, assigneeId: null, status: 'PENDING', priority, dueDate: task.dueDate?.toISOString() ?? null,
      });
    });

    it('PostgreSQL geçmiş satırını reddederse görev de oluşmaz', async () => {
      // Görev girdisi değişmez. Yalnız iç içe geçmiş satırı gerçek tablo kısıtını ihlal eder.
      let failure: unknown;
      const failing = db.$extends({ query: { task: { async create({ args, query }) {
        const event = args.data.historyEvents?.create;
        if (!event || Array.isArray(event)) throw new Error('Tek oluşturma olayı bekleniyordu.');
        event.correlationId = ' ';
        try {
          return await query(args);
        } catch (error) {
          failure = error;
          throw error;
        }
      } } } });
      const result = produce(producer, failing as unknown as PrismaService);
      if (monthly) await expect(result).resolves.toBe('WRITE_FAILED');
      else await expect(result).rejects.toThrow();
      expect(String(failure)).toContain('TaskHistoryEvent_event_check');
      expect(await db.task.count({ where: { tenantId } })).toBe(0);
      expect(await db.taskHistoryEvent.count({ where: { tenantId } })).toBe(0);
    });
  });
});
