/** Real PostgreSQL source-command serialization. No HTTP/role-policy or live acceptance claim. */
import { randomUUID } from 'node:crypto';
import { resolveTestDatabaseUrl } from '../../../test/test-db-env';
import { findOrCreateDebtorAddress } from '../../common/address-hash.util';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { OfficeApprovalService } from '../office-approval/office-approval.service';
import { CaseDebtorLifecycleGuardService } from '../case-debtor-lifecycle-guard/case-debtor-lifecycle-guard.service';
import { ClientIntakeReviewService } from '../client-intake-review/client-intake-review.service';
import { ClientIntakePromotionService } from './client-intake-promotion.service';

const url = resolveTestDatabaseUrl(process.env);
const dbDescribe = url ? describe : describe.skip;
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}

dbDescribe('Client intake source transitions — independent PostgreSQL pools', () => {
  let a: PrismaService;
  let b: PrismaService;
  let tenantId: string;
  let clientId: string;
  let caseId: string;
  let debtorId: string;
  let userId: string;
  let submissionId: string;
  let fields: string[];

  beforeAll(async () => {
    a = new PrismaService({ datasources: { db: { url } } });
    b = new PrismaService({ datasources: { db: { url } } });
    await Promise.all([a.$connect(), b.$connect()]);
  });
  afterAll(async () => { await Promise.all([a.$disconnect(), b.$disconnect()]); });

  beforeEach(async () => {
    tenantId = `intake-race-${randomUUID()}`;
    await a.tenant.create({ data: { id: tenantId, slug: tenantId, name: 'Synthetic intake race' } });
    userId = (await a.user.create({ data: { tenantId, email: `${tenantId}@test.invalid`, name: 'Test', surname: 'Partner', role: 'USER' } })).id;
    await a.lawyer.create({ data: { tenantId, name: 'Test', surname: 'Partner', userId, lawyerRank: 'PARTNER' } });
    clientId = (await a.client.create({ data: { tenantId, type: 'INDIVIDUAL', firstName: 'Synthetic', lastName: 'Client' } })).id;
    caseId = (await a.case.create({ data: { tenantId, fileNumber: tenantId, type: 'GENERAL_EXECUTION' } })).id;
    debtorId = (await a.debtor.create({ data: { tenantId, type: 'INDIVIDUAL', name: 'Synthetic Debtor', firstName: 'Synthetic', lastName: 'Debtor' } })).id;
    await a.caseDebtor.create({ data: { caseId, debtorId } });
    const link = await a.clientIntakeLink.create({ data: { tenantId, clientId, caseId, tokenHash: randomUUID(), scope: ['INCOME_SOURCE', 'STRATEGY', 'ADDRESS'], createdById: userId } });
    const sub = await a.clientIntakeSubmission.create({ data: { tenantId, clientId, caseId, intakeLinkId: link.id, status: 'IN_REVIEW', fields: { create: [
      { category: 'INCOME_SOURCE', value: 'synthetic income', reviewStatus: 'APPROVED' },
      { category: 'STRATEGY', value: 'synthetic strategy', reviewStatus: 'APPROVED' },
    ] } }, include: { fields: { orderBy: { createdAt: 'asc' } } } });
    submissionId = sub.id;
    fields = sub.fields.map(f => f.id);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await a.auditLog.deleteMany({ where: { tenantId } });
    await a.clientIntakeSubmission.deleteMany({ where: { tenantId } });
    await a.clientIntakeLink.deleteMany({ where: { tenantId } });
    await a.clientIntelStatement.deleteMany({ where: { tenantId } });
    await a.debtorAddress.deleteMany({ where: { debtor: { tenantId } } });
    await a.caseDebtor.deleteMany({ where: { case: { tenantId } } });
    await a.case.deleteMany({ where: { tenantId } });
    await a.client.deleteMany({ where: { tenantId } });
    await a.debtor.deleteMany({ where: { tenantId } });
    await a.lawyer.deleteMany({ where: { tenantId } });
    await a.user.deleteMany({ where: { tenantId } });
    await a.tenant.delete({ where: { id: tenantId } });
  });

  function services(db: PrismaService, audit = new AuditService(db)) {
    return {
      review: new ClientIntakeReviewService(db),
      promote: new ClientIntakePromotionService(db, audit, new OfficeApprovalService(db, audit), new CaseDebtorLifecycleGuardService(db)),
    };
  }

  // Wrap only observation around the REAL SQL lock. The second pool must reach the
  // same lock before the first operation continues; PostgreSQL performs the wait.
  async function ordered<T, U>(first: (db: PrismaService) => Promise<T>, second: (db: PrismaService) => Promise<U>) {
    const locked = deferred();
    const attempted = deferred();
    function facade(db: PrismaService, leader: boolean): PrismaService {
      return new Proxy(db, { get(target, key) {
        if (key === '$transaction') return (fn: any, options: any) => target.$transaction(async tx => {
          const observed = new Proxy(tx, { get(inner, property) {
            if (property !== '$queryRaw') {
              const value = Reflect.get(inner, property);
              return typeof value === 'function' ? value.bind(inner) : value;
            }
            return async (...args: any[]) => {
              if (!leader) attempted.resolve();
              const rows = await (inner.$queryRaw as any)(...args);
              if (leader) { locked.resolve(); await attempted.promise; }
              return rows;
            };
          } });
          return fn(observed);
        }, options);
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      } });
    }
    const p = first(facade(a, true));
    // Attach rejection immediately: intentional late injected failures are observed.
    const firstResult = p.then(value => ({ status: 'fulfilled' as const, value }), reason => ({ status: 'rejected' as const, reason }));
    await locked.promise;
    const secondResult = second(facade(b, false)).then(value => ({ status: 'fulfilled' as const, value }), reason => ({ status: 'rejected' as const, reason }));
    return Promise.all([firstResult, secondResult]);
  }

  async function state() {
    return {
      submission: await a.clientIntakeSubmission.findUniqueOrThrow({ where: { id: submissionId } }),
      fields: await a.clientIntakeField.findMany({ where: { submissionId }, orderBy: { id: 'asc' } }),
      intel: await a.clientIntelStatement.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
      audits: await a.auditLog.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
      addresses: await a.debtorAddress.findMany({ where: { debtorId }, orderBy: { id: 'asc' } }),
    };
  }

  /** Beyandan ÖNCE borçluda kayıtlı (başka kaynaktan gelmiş, doğrulanmış) adres. */
  const ADDRESS = { street: 'Synthetic 1', city: 'Test' };
  async function registeredAddress(): Promise<{ id: string }> {
    const { address } = await findOrCreateDebtorAddress(a, {
      debtorId, ...ADDRESS, country: 'Türkiye', source: 'MERNIS', type: 'MERNIS', verified: true, rawAddress: 'kayitli adres metni',
    });
    return address;
  }

  it('claim/claim: later claimant cannot overwrite the accepted owner', async () => {
    await a.clientIntakeSubmission.update({ where: { id: submissionId }, data: { status: 'CLIENT_SUBMITTED' } });
    const results = await ordered(db => services(db).review.claim(tenantId, submissionId, userId), db => services(db).review.claim(tenantId, submissionId, 'other-actor'));
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'rejected']);
    expect((results[1] as any).reason.getStatus()).toBe(400);
    expect((await state()).submission).toMatchObject({ status: 'IN_REVIEW', claimedById: userId });
  });

  it('same field: only one canonical target, reference and audit', async () => {
    const results = await ordered(db => services(db).promote.promoteSoftField(tenantId, fields[0], userId, debtorId), db => services(db).promote.promoteSoftField(tenantId, fields[0], userId, debtorId));
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'rejected']);
    expect((results[1] as any).reason.getStatus()).toBe(400);
    const s = await state();
    expect(s.intel).toHaveLength(1); expect(s.audits).toHaveLength(1);
    expect(s.fields.find(f => f.id === fields[0])?.promotedRefId).toBe(s.intel[0].id);
    expect(s.submission.status).toBe('PARTIALLY_PROMOTED');
  });

  it('different fields: both promotions remain valid and finish the submission', async () => {
    const results = await ordered(db => services(db).promote.promoteSoftField(tenantId, fields[0], userId, debtorId), db => services(db).promote.promoteSoftField(tenantId, fields[1], userId, debtorId));
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'fulfilled']);
    const s = await state();
    expect(s.intel).toHaveLength(2); expect(s.audits).toHaveLength(2);
    expect(new Set(s.fields.map(f => f.promotedRefId)).size).toBe(2);
    expect(s.fields.every(f => s.intel.some(i => i.id === f.promotedRefId))).toBe(true);
    expect(s.submission.status).toBe('COMPLETED');
  });

  it.each(['review', 'submission'] as const)('a prior %s rejection prevents a stale promotion', async kind => {
    const results = await ordered(db => kind === 'review'
      ? services(db).review.reviewField(tenantId, fields[0], userId, 'REJECT')
      : services(db).review.rejectSubmission(tenantId, submissionId, userId),
    db => services(db).promote.promoteSoftField(tenantId, fields[0], userId, debtorId));
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'rejected']);
    expect((results[1] as any).reason.getStatus()).toBe(400);
    const s = await state(); expect(s.intel).toHaveLength(0); expect(s.audits).toHaveLength(0);
    expect(s.fields.every(f => f.promotedRefId === null)).toBe(true);
    expect(s.submission.status).toBe(kind === 'review' ? 'IN_REVIEW' : 'REJECTED');
  });

  it.each(['review', 'submission'] as const)('a prior promotion cannot be overwritten by late %s rejection', async kind => {
    const results = await ordered(db => services(db).promote.promoteSoftField(tenantId, fields[0], userId, debtorId), db => kind === 'review'
      ? services(db).review.reviewField(tenantId, fields[0], userId, 'REJECT')
      : services(db).review.rejectSubmission(tenantId, submissionId, userId));
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'rejected']);
    const s = await state(); expect(s.intel).toHaveLength(1); expect(s.audits).toHaveLength(1);
    expect(s.submission.status).toBe('PARTIALLY_PROMOTED');
    expect(s.fields.find(f => f.id === fields[0])).toMatchObject({ reviewStatus: 'APPROVED', promotedRefId: s.intel[0].id });
  });

  it('bulk then single: late single cannot recreate a bulk target', async () => {
    const results = await ordered(db => services(db).promote.promote(tenantId, submissionId, userId, debtorId), db => services(db).promote.promoteSoftField(tenantId, fields[0], userId, debtorId));
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'rejected']);
    const s = await state(); expect(s.intel).toHaveLength(2); expect(s.audits).toHaveLength(1); expect(s.submission.status).toBe('COMPLETED');
  });

  it('bulk/bulk: only the winning bulk command creates targets', async () => {
    const results = await ordered(db => services(db).promote.promote(tenantId, submissionId, userId, debtorId), db => services(db).promote.promote(tenantId, submissionId, userId, debtorId));
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'rejected']);
    const s = await state(); expect(s.intel).toHaveLength(2); expect(s.audits).toHaveLength(1); expect(s.submission.status).toBe('COMPLETED');
  });

  it('single then bulk: bulk selects only the other field', async () => {
    const results = await ordered(db => services(db).promote.promoteSoftField(tenantId, fields[0], userId, debtorId), db => services(db).promote.promote(tenantId, submissionId, userId, debtorId));
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect((results[1] as any).value.promoted.map((p: any) => p.fieldId)).toEqual([fields[1]]);
    const s = await state(); expect(s.intel).toHaveLength(2); expect(s.audits).toHaveLength(2); expect(s.submission.status).toBe('COMPLETED');
  });

  it.each(['single', 'bulk', 'address', 'duplicate address'] as const)('%s audit failure rolls back target, field and parent status', async kind => {
    if (kind.includes('address')) await a.clientIntakeField.update({ where: { id: fields[0] }, data: { category: 'ADDRESS' } });
    if (kind === 'duplicate address') await registeredAddress();
    const before = await state();
    const audit = new AuditService(a);
    jest.spyOn(audit, 'logInTransaction').mockRejectedValue(new Error('synthetic audit failure'));
    const service = services(a, audit).promote;
    const operation = kind === 'single' ? service.promoteSoftField(tenantId, fields[0], userId, debtorId)
      : kind === 'bulk' ? service.promote(tenantId, submissionId, userId, debtorId)
        : service.promoteAddress(tenantId, fields[0], userId, { debtorId, street: 'Synthetic 1', city: 'Test' });
    await expect(operation).rejects.toThrow('synthetic audit failure');
    expect(await state()).toEqual(before);
  });

  it('bulk second target failure does not leave the first target or field behind', async () => {
    const before = await state();
    const db = new Proxy(a, { get(target, key) {
      if (key === '$transaction') return (fn: any, options: any) => target.$transaction(async tx => {
        let creates = 0;
        const delegate = new Proxy(tx.clientIntelStatement, { get(inner, property) {
          if (property === 'create') return (args: any) => { if (++creates === 2) throw new Error('synthetic second target failure'); return inner.create(args); };
          const value = Reflect.get(inner, property); return typeof value === 'function' ? value.bind(inner) : value;
        } });
        return fn(new Proxy(tx, { get(inner, property) { return property === 'clientIntelStatement' ? delegate : Reflect.get(inner, property); } }));
      }, options);
      const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value;
    } });
    await expect(services(db).promote.promote(tenantId, submissionId, userId, debtorId)).rejects.toThrow('synthetic second target failure');
    expect(await state()).toEqual(before);
  });

  it('bulk review and reject keep their field/status writes atomic on a late parent read failure', async () => {
    for (const operation of ['bulk', 'reject']) {
      const before = await state();
      const service = services(a).review;
      jest.spyOn(service, 'getOne').mockRejectedValue(new Error('synthetic late read failure'));
      await expect(operation === 'bulk' ? service.bulkReviewFields(tenantId, submissionId, userId, fields, 'REJECT') : service.rejectSubmission(tenantId, submissionId, userId)).rejects.toThrow('synthetic late read failure');
      expect(await state()).toEqual(before);
    }
  });

  it('F08 K7: address replay links the second field to the same address and finishes the submission', async () => {
    await a.clientIntakeField.updateMany({ where: { submissionId }, data: { category: 'ADDRESS' } });
    const dto = { debtorId, street: 'Synthetic 1', city: 'Test' };
    const results = await ordered(db => services(db).promote.promoteAddress(tenantId, fields[0], userId, dto), db => services(db).promote.promoteAddress(tenantId, fields[1], userId, dto));
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect((results[0] as any).value.result).toBe('PROMOTED'); expect((results[1] as any).value.result).toBe('DUPLICATE_ADDRESS');
    const s = await state(); expect(s.addresses).toHaveLength(1); expect(s.audits).toHaveLength(2);
    expect(s.fields.map(f => f.promotedRefId)).toEqual([s.addresses[0].id, s.addresses[0].id]); expect(s.submission.status).toBe('COMPLETED');
  });

  it('F08 K7: borçluda zaten kayıtlı adres beyanı — yeni adres 0, alan mevcut adrese bağlı, gönderim tamamlandı, denetim 1', async () => {
    const existing = await registeredAddress();
    await a.clientIntakeField.update({ where: { id: fields[0] }, data: { category: 'ADDRESS' } });
    await a.clientIntakeField.update({ where: { id: fields[1] }, data: { reviewStatus: 'REJECTED' } });
    const before = await state();
    expect(before.addresses).toHaveLength(1);

    const { promote, review } = services(a);
    const again = { debtorId, street: ' SYNTHETIC   1 ', city: 'test' }; // yazım farkı aynı adrestir
    expect(await promote.promoteAddress(tenantId, fields[0], userId, again)).toEqual({
      result: 'DUPLICATE_ADDRESS', debtorAddressId: existing.id, submissionStatus: 'COMPLETED',
    });

    const s = await state();
    expect(s.addresses).toEqual(before.addresses); // yeni adres 0; mevcut kaydın kaynağı, doğrulaması ve metni değişmedi
    const linked = s.fields.find(f => f.id === fields[0])!;
    expect(linked).toMatchObject({
      value: before.fields.find(f => f.id === fields[0])!.value, reviewStatus: 'APPROVED',
      promotedRefType: 'DebtorAddress', promotedRefId: existing.id, promotedById: userId, promotedAt: expect.any(Date),
    });
    expect(s.submission).toMatchObject({ status: 'COMPLETED', reviewedById: userId });
    expect(s.audits).toHaveLength(1);
    expect(s.audits[0]).toMatchObject({ action: 'CLIENT_INTAKE_PROMOTE_ADDRESS', entityType: 'CLIENT_INTAKE_FIELD', entityId: fields[0], userId });
    expect(JSON.stringify(s.audits[0])).toContain(existing.id);
    expect(JSON.stringify(s.audits[0])).toContain('DUPLICATE_ADDRESS');

    // Kapanan alan yeniden aktarılamaz, kararı değiştirilemez.
    await expect(promote.promoteAddress(tenantId, fields[0], userId, again)).rejects.toMatchObject({ status: 400 });
    await expect(review.reviewField(tenantId, fields[0], userId, 'REJECT')).rejects.toMatchObject({ status: 400 });
    expect(await state()).toEqual(s);
  });

  it.each([['onaylı ama aktarılmamış', 'APPROVED'], ['inceleme bekleyen', 'PENDING']] as const)(
    'F08 K7: %s alan kaldıysa mükerrer adres gönderimi tamamlamaz (alan yine kapanır)',
    async (_label, reviewStatus) => {
      const existing = await registeredAddress();
      await a.clientIntakeField.update({ where: { id: fields[0] }, data: { category: 'ADDRESS' } });
      await a.clientIntakeField.update({ where: { id: fields[1] }, data: { reviewStatus } });
      const result = await services(a).promote.promoteAddress(tenantId, fields[0], userId, { debtorId, ...ADDRESS });
      expect(result).toEqual({ result: 'DUPLICATE_ADDRESS', debtorAddressId: existing.id, submissionStatus: 'PARTIALLY_PROMOTED' });
      const s = await state();
      expect(s.submission.status).toBe('PARTIALLY_PROMOTED');
      expect(s.fields.map(f => f.promotedRefId).filter(Boolean)).toEqual([existing.id]);
    },
  );

  it('F08 K7: başka borçluda kayıtlı aynı adres mükerrer değildir; alan o kayda bağlanmaz', async () => {
    const other = await a.debtor.create({ data: { tenantId, type: 'INDIVIDUAL', name: 'Synthetic Other', firstName: 'Synthetic', lastName: 'Other' } });
    const { address: foreign } = await findOrCreateDebtorAddress(a, { debtorId: other.id, ...ADDRESS, country: 'Türkiye' });
    await a.clientIntakeField.update({ where: { id: fields[0] }, data: { category: 'ADDRESS' } });
    const result = await services(a).promote.promoteAddress(tenantId, fields[0], userId, { debtorId, ...ADDRESS });
    expect(result.result).toBe('PROMOTED');
    const s = await state();
    expect(s.addresses).toHaveLength(1);
    expect(s.addresses[0].id).not.toBe(foreign.id);
    expect(s.fields.find(f => f.id === fields[0])?.promotedRefId).toBe(s.addresses[0].id);
  });

  it('F08 K7: iki ayrı gönderim aynı adresi aynı anda aktarırsa tek adres oluşur ve ikisi de ona bağlanır', async () => {
    await a.clientIntakeField.update({ where: { id: fields[0] }, data: { category: 'ADDRESS' } });
    const link = await a.clientIntakeLink.create({ data: { tenantId, clientId, caseId, tokenHash: randomUUID(), scope: ['ADDRESS'], createdById: userId } });
    const other = await a.clientIntakeSubmission.create({
      data: { tenantId, clientId, caseId, intakeLinkId: link.id, status: 'IN_REVIEW', fields: { create: [{ category: 'ADDRESS', value: 'synthetic address', reviewStatus: 'APPROVED' }] } },
      include: { fields: true },
    });
    const written = deferred();
    const release = deferred();
    // Birinci aktarım bütün yazımlarını yapar, commit'ten hemen önce bekletilir.
    const slow = new Proxy(a, { get(target, key) {
      if (key === '$transaction') return (fn: any, options: any) => target.$transaction(async tx => {
        const out = await fn(tx);
        written.resolve();
        await release.promise;
        return out;
      }, options);
      const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value;
    } });
    const first = services(slow).promote.promoteAddress(tenantId, fields[0], userId, { debtorId, ...ADDRESS });
    await written.promise;
    const second = services(b).promote.promoteAddress(tenantId, other.fields[0].id, userId, { debtorId, ...ADDRESS })
      .then(value => ({ value }), reason => ({ reason }));
    try {
      const deadline = Date.now() + 3_000;
      let waiting = 0;
      while (!waiting && Date.now() < deadline) {
        const rows = await a.$queryRaw<Array<{ n: number }>>`
          SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND (query LIKE '%"DebtorAddress"%' OR query LIKE '%"Debtor"%')`;
        waiting = rows[0].n;
        if (!waiting) await new Promise(resolve => setTimeout(resolve, 25));
      }
      expect(waiting).toBe(1);
    } finally {
      release.resolve();
    }
    const winner = await first;
    expect(await second).toEqual({ value: { result: 'DUPLICATE_ADDRESS', debtorAddressId: winner.debtorAddressId, submissionStatus: 'COMPLETED' } });
    const s = await state();
    expect(s.addresses.map(row => row.id)).toEqual([winner.debtorAddressId]);
    expect((await a.clientIntakeField.findUniqueOrThrow({ where: { id: other.fields[0].id } })).promotedRefId).toBe(winner.debtorAddressId);
    expect(s.audits).toHaveLength(2);
  });

  it('distinct address fields can each create a target under one submission', async () => {
    await a.clientIntakeField.updateMany({ where: { submissionId }, data: { category: 'ADDRESS' } });
    const results = await ordered(db => services(db).promote.promoteAddress(tenantId, fields[0], userId, { debtorId, street: 'Synthetic 1', city: 'Test' }),
      db => services(db).promote.promoteAddress(tenantId, fields[1], userId, { debtorId, street: 'Synthetic 2', city: 'Test' }));
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'fulfilled']);
    const s = await state(); expect(s.addresses).toHaveLength(2); expect(s.audits).toHaveLength(2); expect(s.submission.status).toBe('COMPLETED');
    expect(new Set(s.fields.map(f => f.promotedRefId)).size).toBe(2);
  });

  it.each(['single', 'bulk', 'address'] as const)('FINAL-R01 S09-B1: %s promotion for a passive client is a 404 and writes nothing', async kind => {
    if (kind === 'address') await a.clientIntakeField.update({ where: { id: fields[0] }, data: { category: 'ADDRESS' } });
    await a.client.update({ where: { id: clientId }, data: { isActive: false } });
    const before = await state();
    const { promote } = services(a);
    const operation = kind === 'single' ? promote.promoteSoftField(tenantId, fields[0], userId, debtorId)
      : kind === 'bulk' ? promote.promote(tenantId, submissionId, userId, debtorId)
        : promote.promoteAddress(tenantId, fields[0], userId, { debtorId, street: 'Synthetic 1', city: 'Test' });
    await expect(operation).rejects.toMatchObject({ status: 404 });
    expect(await state()).toEqual(before);
  });

  it('FINAL-R01 S09-B1: a promotion that waits for a concurrent deactivation observes it', async () => {
    const before = await state();
    const updated = deferred();
    const release = deferred();
    const deactivation = b.$transaction(async tx => {
      await tx.client.update({ where: { id: clientId }, data: { isActive: false } });
      updated.resolve();
      await release.promise;
    }, { timeout: 30_000 });
    await updated.promise;
    const promotion = services(a).promote.promoteSoftField(tenantId, fields[0], userId, debtorId)
      .then(() => 'fulfilled', (error: { status?: number }) => error.status);
    try {
      const deadline = Date.now() + 4_000;
      let waiting = 0;
      while (!waiting && Date.now() < deadline) {
        const rows = await b.$queryRaw<Array<{ n: number }>>`
          SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%"Client"%FOR SHARE%'`;
        waiting = rows[0].n;
        if (!waiting) await new Promise(resolve => setTimeout(resolve, 25));
      }
      expect(waiting).toBe(1);
    } finally {
      release.resolve();
      await deactivation;
    }
    expect(await promotion).toBe(404);
    expect(await state()).toEqual(before);
  });

  it('foreign source identifiers and an ineligible actor leave all records unchanged', async () => {
    const before = await state();
    const s = services(a);
    await expect(s.review.claim('foreign', submissionId, userId)).rejects.toMatchObject({ status: 404 });
    await expect(s.review.reviewField('foreign', fields[0], userId, 'APPROVE')).rejects.toMatchObject({ status: 404 });
    await expect(s.promote.promoteSoftField('foreign', fields[0], userId, debtorId)).rejects.toMatchObject({ status: 404 });
    await expect(s.promote.promoteSoftField(tenantId, fields[0], 'missing-actor', debtorId)).rejects.toMatchObject({ status: 403 });
    expect(await state()).toEqual(before);
  });
});
