// Linux'ta yükleme sırasında process.exit çağırabilen PDF bağımlılığı bu testte kullanılmaz.
jest.mock('pdf-poppler', () => ({ convert: jest.fn() }));

import type { TaskStatus } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { DebtorService, debtorTaskDedupeKey, intelligenceLocationDedupeKey } from '../../debtor/debtor.service';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Debtor task reopening requires TEST_DATABASE_URL in CI.');
const describeDb = url ? describe : describe.skip;

describeDb('F05 PR-8 — otomatik borçlu görevi yeniden açıldığında atama ve iz (PostgreSQL)', () => {
  const tenantId = 'test-f05-reopen-' + randomUUID();
  const debtorId = randomUUID();
  const addressId = randomUUID();
  const active = randomUUID();
  const inactive = randomUUID();
  let db: PrismaService;

  beforeAll(async () => {
    db = new PrismaService({ datasources: { db: { url } } });
    await db.tenant.create({ data: { id: tenantId, name: tenantId, slug: tenantId } });
    await db.user.createMany({ data: [active, inactive].map(id => ({
      tenantId, id, isActive: id === active, email: id + '@example.test', name: 'Sentetik', surname: 'Görevli',
    })) });
    await db.debtor.create({ data: { tenantId, id: debtorId, type: 'COMPANY', name: 'Sentetik Borçlu', companyName: 'Sentetik Borçlu' } });
    await db.debtorAddress.create({ data: { id: addressId, debtorId, city: 'Sentetik', street: 'Sentetik' } });
  });

  afterEach(async () => {
    await db.auditLog.deleteMany({ where: { tenantId } });
    await db.taskHistoryEvent.deleteMany({ where: { tenantId } });
    await db.task.deleteMany({ where: { tenantId } });
  });

  afterAll(async () => {
    try {
      await db.tenant.deleteMany({ where: { id: tenantId } });
    } finally {
      await db.$disconnect();
    }
  });

  it('rolü değişen aktör saha sonucuyla görev kapatamaz', async () => {
    const task = await db.task.create({ data: {
      tenantId, debtorId, addressId, dedupeKey: intelligenceLocationDedupeKey(debtorId, addressId),
      title: 'Saha teyidi', taskCategory: 'OPERATIONAL_COMPLETENESS', taskSubType: 'DEBTOR_INTELLIGENCE',
    } });
    const service = new DebtorService(db, new AuditService(db), undefined!);
    await db.user.update({ where: { id: active }, data: { role: 'VIEWER' } });
    try {
      await expect(service.createIntelligence(tenantId, debtorId, active, {
        addressId, intelType: 'LOCATION_VERIFICATION', result: 'NOT_FOUND',
      })).rejects.toMatchObject({ status: 403 });
      expect(await db.debtorIntelligence.count({ where: { tenantId, debtorId } })).toBe(0);
      expect((await db.task.findUniqueOrThrow({ where: { id: task.id } })).status).toBe('PENDING');
      expect(await db.taskHistoryEvent.count({ where: { tenantId } })).toBe(0);
    } finally {
      await db.user.update({ where: { id: active }, data: { role: 'USER' } });
      await db.debtorIntelligence.deleteMany({ where: { tenantId, debtorId } });
    }
  });

  describe.each(['DEBTOR_INFO', 'DEBTOR_INTELLIGENCE'] as const)('%s', producer => {
    const info = producer === 'DEBTOR_INFO';
    const dedupeKey = info ? debtorTaskDedupeKey(debtorId) : intelligenceLocationDedupeKey(debtorId, addressId);
    const seed = (status: TaskStatus, assigneeId: string) => db.task.create({ data: {
      tenantId, debtorId, addressId: info ? null : addressId, assigneeId, status, dedupeKey, title: 'Sentetik görev',
      taskCategory: 'OPERATIONAL_COMPLETENESS', taskSubType: producer,
      ...(status === 'COMPLETED' ? { completedAt: new Date(), completedByUserId: active, resolutionType: 'MANUAL' as const } : {}),
    } });
    const sync = (audit = new AuditService(db)) => {
      const service = new DebtorService(db, audit, undefined!);
      return info
        ? service['syncDebtorTaskByIdSafe'](tenantId, debtorId)
        : service['syncIntelligenceTaskSafe'](tenantId, debtorId, addressId);
    };
    const read = (id: string) => db.task.findUniqueOrThrow({ where: { tenantId, id }, include: { historyEvents: true } });

    it.each([
      ['COMPLETED', 'aktif', active], ['COMPLETED', 'pasif', inactive],
      ['CANCELLED', 'aktif', active], ['CANCELLED', 'pasif', inactive],
    ] as const)('%s ve %s atanan → atamasız yeniden açılır, eski atama ve işlem bağı korunur', async (status, _, assigneeId) => {
      const { id, completedAt, completedByUserId, resolutionType } = await seed(status, assigneeId);
      await sync();
      const task = await read(id);
      expect(task).toMatchObject({
        tenantId, debtorId, addressId: info ? null : addressId, dedupeKey, status: 'PENDING',
        assigneeId: null, completedAt: null, completedByUserId: null, resolutionType: null,
      });
      const events = task.historyEvents;
      expect(events.map(e => e.eventType).sort()).toEqual(['ASSIGNEE_CHANGED', 'DUE_DATE_CHANGED', 'REOPENED']);
      expect(events.find(e => e.eventType === 'REOPENED')).toMatchObject({
        fromValue: status, toValue: 'PENDING',
        details: {
          previousCompletedAt: completedAt?.toISOString() ?? null, previousCompletedByUserId: completedByUserId,
          previousResolutionType: resolutionType,
        },
      });
      expect(events.find(e => e.eventType === 'ASSIGNEE_CHANGED')).toMatchObject({ fromValue: assigneeId, toValue: null });
      const { correlationId } = events[0];
      expect(correlationId).toMatch(/\S/);
      for (const event of events) {
        expect(event).toMatchObject({
          tenantId, taskId: id, correlationId, actorType: 'SYSTEM', actorUserId: null, actorRole: null,
          authoritySource: 'SYSTEM_PRODUCER', details: { producer },
        });
      }
      expect(await db.auditLog.findMany({ where: { tenantId } })).toMatchObject([{
        tenantId, entityType: 'TASK', entityId: id, action: 'TASK_UPDATED', userId: null,
        actorType: 'SYSTEM', correlationId, metadata: { producer },
      }]);
    });

    it.each(['PENDING', 'IN_PROGRESS'] as const)('%s işte mevcut atama korunur', async status => {
      const { id } = await seed(status, active);
      await sync();
      expect(await read(id)).toMatchObject({ status, assigneeId: active, historyEvents: [] });
      expect(await db.auditLog.count({ where: { tenantId, action: 'TASK_UPDATED' } })).toBe(0);
    });

    it(info
      ? 'kilit beklerken borçlu bilgisi tamamlanırsa görev eski eksiklerle yeniden açılmaz'
      : 'kilit beklerken aynı adrese yeni VERIFIED_PRESENT kesinleşirse görev yeniden açılmaz', async () => {
      const before = await seed('COMPLETED', inactive);
      // İkinci istemci tek bağlantılıdır. Bekleyen işlemi başka bir testteki kilitle karıştırma.
      const peerUrl = new URL(url);
      peerUrl.searchParams.set('connection_limit', '1');
      const peer = new PrismaService({ datasources: { db: { url: peerUrl.toString() } } });
      const service = new DebtorService(peer, new AuditService(peer), undefined!);
      const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      let pending: Promise<void> | undefined;
      try {
        const [{ pid }] = await peer.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        await db.$transaction(async tx => {
          await tx.$queryRaw`SELECT id FROM "Debtor" WHERE "tenantId" = ${tenantId} AND id = ${debtorId} FOR UPDATE`;
          pending = info
            ? service['syncDebtorTaskByIdSafe'](tenantId, debtorId)
            : service['syncIntelligenceTaskSafe'](tenantId, debtorId, addressId, true);
          let waiting = false;
          for (let attempt = 0; attempt < 100; attempt++) {
            const [state] = await tx.$queryRaw<{ blocked: boolean }[]>`
              SELECT pg_backend_pid() = ANY(pg_blocking_pids(${pid}::int)) AS blocked`;
            if (state.blocked) { waiting = true; break; }
            await new Promise(resolve => setTimeout(resolve, 15));
          }
          expect(waiting).toBe(true);
          if (info) {
            await tx.debtor.update({
              where: { tenantId, id: debtorId }, data: { vkn: '1234567890', email: 'tamam@example.test' },
            });
          } else {
            await tx.debtorIntelligence.create({ data: {
              tenantId, debtorId, addressId, intelType: 'LOCATION_VERIFICATION',
              result: 'VERIFIED_PRESENT', verifiedAt: new Date(), createdById: active,
            } });
          }
        });
        await pending;
        // Safe girişin yuttuğu bir hata kapalı görevde görünürde aynı sonucu doğurabilir.
        expect(log).not.toHaveBeenCalled();
        expect(await read(before.id)).toEqual({ ...before, historyEvents: [] });
        expect(await db.auditLog.count({ where: { tenantId } })).toBe(0);
      } finally {
        await pending;
        log.mockRestore();
        await peer.$disconnect();
        if (info) {
          await db.debtor.update({ where: { tenantId, id: debtorId }, data: { vkn: null, email: null } });
        } else {
          await db.debtorIntelligence.deleteMany({ where: { tenantId, debtorId, addressId } });
        }
      }
    });

    it('denetim yazımında hata olursa görev, atama, geçmiş ve denetim kaydı birlikte geri alınır', async () => {
      const before = await seed('COMPLETED', inactive);
      const audit = new AuditService(db);
      const write = audit.logInTransaction.bind(audit);
      let pending: unknown;
      jest.spyOn(audit, 'logInTransaction').mockImplementationOnce(async (tx, input) => {
        await write(tx, input);
        pending = await tx.task.findUniqueOrThrow({
          where: { tenantId, id: before.id }, select: { status: true, assigneeId: true, historyEvents: true },
        });
        throw new Error('F05_TEST_AUDIT_ROLLBACK');
      });
      // Her iki Safe girişi de hatayı yakalar. Sonucu ayrıca yeni bir okumayla denetle.
      const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        await sync(audit);
        expect(log).toHaveBeenCalledWith(expect.stringContaining('F05_TEST_AUDIT_ROLLBACK'));
      } finally {
        log.mockRestore();
      }
      expect(pending).toMatchObject({
        status: 'PENDING', assigneeId: null,
        historyEvents: expect.arrayContaining([expect.objectContaining({ eventType: 'ASSIGNEE_CHANGED' })]),
      });
      expect(await read(before.id)).toEqual({ ...before, historyEvents: [] });
      expect(await db.auditLog.count({ where: { tenantId } })).toBe(0);
    });
  });
});
