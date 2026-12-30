import { randomUUID } from 'node:crypto';
import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import * as http from 'supertest';
import { PrismaService } from '../../../prisma/prisma.service';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { AccountingJournalWriterService, reverseAccountingJournalEntryInTransaction } from '../../accounting-journal';
import { CaseBalanceController } from '../../case-balance/case-balance.controller';
import { CaseBalanceService } from '../../case-balance/case-balance.service';
import { ClientNotificationService } from '../../client-notification/client-notification.service';
import { CpeRequiredGuard } from '../../policy-engine';
import { CasePolicyEngine } from '../../policy-engine/case-policy-engine.service';
import { ExpenseRequestController } from '../expense-request.controller';
import { ExpenseRequestService } from '../expense-request.service';
import { ExpenseGateService } from '../expense-gate.service';
import { ExpenseViewService } from '../expense-view.service';
import { ExpenseCalculatorService } from '../expense-calculator.service';
import { ExpenseNotificationService } from '../expense-notification.service';
import { correctExpensePayment, prepareApprovedCorrection } from './expense-correction.fixture';
import { grantClientFinance } from '../../../../test/finance-access';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('3c full reversal requires disposable TEST_DATABASE_URL');
const dbDescribe = url ? describe : describe.skip;

dbDescribe('3c source-bound full reversal (real HTTP + disposable PostgreSQL)', () => {
  let db: PrismaService, other: PrismaService, app: INestApplication, active: ExpenseRequestService, directBalance: CaseBalanceService;
  let tenantId: string, foreignTenant: string, actorId: string, lawyerId: string, clientId: string, caseId: string;
  let requestId: string, paymentId: string, balanceId: string;
  let injectedWrite: string | null = null;
  const reason = 'Erroneous original payment correction';
  const dispatch = jest.fn(), policy = { canPerformAction: jest.fn() };
  let resolution: 'ALLOW' | 'DENY' | 'NONE' = 'NONE';
  const resolver = { resolve: jest.fn(async () => resolution) };
  const beforeFlag = process.env.OFFICE_EXPENSE_VIEW_SCOPE_ENABLED;

  function service(prisma = db, failAfter?: string) {
    const access: PrismaService = !failAfter ? prisma : new Proxy(prisma, { get(target, key) {
      if (key === '$transaction') return (fn: any, options: any) => target.$transaction(tx => fn(new Proxy(tx, { get(inner, model) {
        const delegate = (inner as any)[model];
        if (model !== failAfter) return typeof delegate === 'function' ? delegate.bind(inner) : delegate;
        const action = model === 'expenseRequest' ? 'update' : 'create';
        return new Proxy(delegate, { get(obj, method) {
          const value = obj[method];
          if (method === action) return async (...args: any[]) => { await value.apply(obj, args); injectedWrite = String(model); throw new Error(`injected-after-${String(model)}`); };
          return typeof value === 'function' ? value.bind(obj) : value;
        } });
      } })), options);
      const value = (target as any)[key]; return typeof value === 'function' ? value.bind(target) : value;
    } });
    const writer = new AccountingJournalWriterService(access);
    return new ExpenseRequestService(access, new CaseBalanceService(access, writer), {} as any,
      {} as any, { dispatch } as any, {} as any, writer, undefined, resolver as any);
  }
  const post = (body: unknown = { reason }, actor = actorId, parent = requestId, payment = paymentId) => http(app.getHttpServer())
    .post(`/expense-requests/${parent}/payments/${payment}/reverse`).set('x-test-user-id', actor).send(body as any);
  /** Belgeli ve onaylı düzeltme (owner kararı 27.12.2026, soru 80); uç tek başına ters kayıt yazmaz. */
  const target = (parent = requestId, payment = paymentId) => ({ tenantId, requestId: parent, paymentId: payment, actorId, reason });
  const correct = () => correctExpensePayment(db, active, target());
  const APPROVAL_REQUIRED = 'EXPENSE_PAYMENT_CORRECTION_APPROVAL_REQUIRED';
  const options = (actor = actorId, parent = requestId) => http(app.getHttpServer())
    .get(`/expense-requests/${parent}/payments/reversal-options`).set('x-test-user-id', actor);

  beforeAll(async () => {
    db = new PrismaService({ datasources: { db: { url } } }); other = new PrismaService({ datasources: { db: { url } } });
    await Promise.all([db.$connect(), other.$connect()]);
    class Identity implements CanActivate {
      async canActivate(context: ExecutionContext) {
        const req = context.switchToHttp().getRequest();
        const user = await db.user.findUnique({ where: { id: String(req.headers['x-test-user-id'] ?? '') } });
        if (!user?.isActive) throw new UnauthorizedException(); req.user = user; return true;
      }
    }
    directBalance = new CaseBalanceService(db, new AccountingJournalWriterService(db));
    const module = await Test.createTestingModule({ controllers: [ExpenseRequestController, CaseBalanceController], providers: [
      CpeRequiredGuard, { provide: CaseBalanceService, useValue: directBalance }, { provide: PrismaService, useValue: db }, { provide: CasePolicyEngine, useValue: policy },
      { provide: ExpenseRequestService, useValue: {
        assertRequestInWriteScope: (...args: Parameters<ExpenseRequestService['assertRequestInWriteScope']>) => active.assertRequestInWriteScope(...args),
        getPaymentReversalOptions: (...args: Parameters<ExpenseRequestService['getPaymentReversalOptions']>) => active.getPaymentReversalOptions(...args),
        reversePaymentForActor: (...args: Parameters<ExpenseRequestService['reversePaymentForActor']>) => active.reversePaymentForActor(...args),
      } }, ...[ExpenseGateService, ExpenseViewService, ExpenseCalculatorService, ExpenseNotificationService].map(provide => ({ provide, useValue: {} })),
    ] }).overrideGuard(AuthGuard('jwt')).useValue(new Identity()).compile();
    app = module.createNestApplication(); await app.listen(0, '127.0.0.1');
  });
  beforeEach(async () => {
    tenantId = `reversal-test-${randomUUID()}`; foreignTenant = `${tenantId}-foreign`;
    await db.tenant.createMany({ data: [tenantId, foreignTenant].map(id => ({ id, slug: id, name: 'Synthetic reversal' })) });
    actorId = (await db.user.create({ data: { tenantId, email: `${tenantId}@example.test`, name: 'Synthetic', surname: 'Actor', role: 'USER' } })).id;
    lawyerId = (await db.lawyer.create({ data: { tenantId, userId: actorId, name: 'Synthetic', surname: 'Partner', lawyerRank: 'PARTNER' } })).id;
    clientId = (await db.client.create({ data: { tenantId, type: 'INDIVIDUAL', firstName: 'Synthetic', lastName: 'Client' } })).id;
    await grantClientFinance(db, tenantId, actorId, clientId); // Soru 17 (B): ters kaydı isteyen kişi müvekkilin mali bilgisini görür
    caseId = (await db.case.create({ data: { tenantId, type: 'GENERAL_EXECUTION', fileNumber: tenantId, clientId, currency: 'TRY' } })).id;
    await db.caseClient.create({ data: { caseId, clientId, role: 'ALACAKLI' } });
    await db.caseLawyer.create({ data: { caseId, lawyerId } });
    balanceId = (await db.caseBalance.create({ data: { tenantId, caseId, balance: 200, currency: 'TRY' } })).id;
    requestId = (await db.expenseRequest.create({ data: { tenantId, caseId, clientId, createdById: actorId, totalAmount: 1000, currency: 'TRY' } })).id;
    injectedWrite = null; resolution = 'NONE'; process.env.OFFICE_EXPENSE_VIEW_SCOPE_ENABLED = 'true'; active = service();
    await active.recordPayment(tenantId, requestId, { idempotencyKey: 'synthetic-original', amount: 600, method: 'CASH', paymentDate: new Date('2026-10-01T10:00:00Z') }, actorId);
    paymentId = (await db.expensePayment.findFirstOrThrow({ where: { expenseRequestId: requestId } })).id;
    dispatch.mockClear(); policy.canPerformAction.mockClear(); resolver.resolve.mockClear();
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await db.permissionGrant.deleteMany({ where: { tenantId: { in: [tenantId, foreignTenant] } } });
    await db.expensePaymentReversal.deleteMany({ where: { tenantId } });
    await db.accountingJournalLine.deleteMany({ where: { tenantId } });
    await db.accountingJournalEntry.deleteMany({ where: { tenantId } });
    await db.balanceLedger.deleteMany({ where: { tenantId } });
    await db.expenseRequest.deleteMany({ where: { tenantId } });
    await db.caseBalance.deleteMany({ where: { tenantId } });
    await db.task.deleteMany({ where: { tenantId } });
    await db.case.deleteMany({ where: { tenantId } });
    await db.client.deleteMany({ where: { tenantId } });
    await db.lawyer.deleteMany({ where: { tenantId: { in: [tenantId, foreignTenant] } } });
    await db.staffMember.deleteMany({ where: { tenantId } });
    await db.user.deleteMany({ where: { tenantId: { in: [tenantId, foreignTenant] } } });
    await db.tenant.deleteMany({ where: { id: { in: [tenantId, foreignTenant] } } });
  });
  afterAll(async () => { if (beforeFlag === undefined) delete process.env.OFFICE_EXPENSE_VIEW_SCOPE_ENABLED; else process.env.OFFICE_EXPENSE_VIEW_SCOPE_ENABLED = beforeFlag;
    await app?.close(); await Promise.all([db?.$disconnect(), other?.$disconnect()]); });

  async function snapshot() {
    return {
      requests: await db.expenseRequest.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
      payments: await db.expensePayment.findMany({ where: { expenseRequest: { tenantId } }, orderBy: { id: 'asc' } }),
      reversals: await db.expensePaymentReversal.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
      audits: await db.expenseAuditLog.findMany({ where: { expenseRequest: { tenantId } }, orderBy: { id: 'asc' } }),
      balances: await db.caseBalance.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
      ledger: await db.balanceLedger.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
      journals: await db.accountingJournalEntry.findMany({ where: { tenantId }, include: { lines: { orderBy: { lineNo: 'asc' } } }, orderBy: { id: 'asc' } }),
      expenseApplications: await db.collectionDispositionExpenseApplication.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
      legalLedger: await db.ledgerEntry.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
      tasks: await db.task.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
    };
  }
  async function unchangedReject(status: number, body: unknown = { reason }, actor = actorId, parent = requestId, payment = paymentId) {
    const before = await snapshot(); const response = await post(body, actor, parent, payment);
    expect(response.status).toBe(status); expect(await snapshot()).toEqual(before); expect(dispatch).not.toHaveBeenCalled(); return response;
  }
  async function blockedOn(pid: number) {
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline) {
      const rows = await db.$queryRaw<Array<{ blocked: boolean }>>`SELECT EXISTS (SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND ${pid} = ANY(pg_blocking_pids(pid))) AS blocked`;
      if (rows[0]?.blocked) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('Command did not reach the expected real row lock');
  }

  it('scoped reader is side-effect-free and exposes no internal journal/ledger identifiers', async () => {
    const before = await snapshot(), response = await options(); expect(response.status).toBe(200);
    expect(response.body).toEqual({ expenseRequestId: requestId, caseId, payments: [{ expensePaymentId: paymentId,
      originalAmount: '600.00', currency: 'TRY', paymentDate: '2026-10-01T10:00:00.000Z', eligible: false, completedAt: null, blockedReason: APPROVAL_REQUIRED,
      correction: expect.objectContaining({ note: expect.any(String) }) }], documents: [] });
    expect(await snapshot()).toEqual(before); expect(policy.canPerformAction).not.toHaveBeenCalled();
  });
  it.each(['TRY', 'USD'])('fully corrects the source amount in %s, retains history and unrelated financial facts', async currency => {
    await db.expenseRequest.update({ where: { id: requestId }, data: { currency } });
    await db.caseBalance.update({ where: { id: balanceId }, data: { currency } });
    await db.balanceLedger.updateMany({ where: { tenantId }, data: { currency } });
    await db.accountingJournalEntry.updateMany({ where: { tenantId }, data: { currency } });
    await db.accountingJournalLine.updateMany({ where: { tenantId }, data: { currency } });
    // Avans (800) ödemeyi (600) karşılasa da belgesiz, tek kişilik istek hiçbir şey yazmaz.
    expect((await unchangedReject(409)).body.code).toBe(APPROVAL_REQUIRED);
    const before = await snapshot(); await correct();
    const response = await post(); expect(response.status).toBe(201);
    expect(response.body).toMatchObject({ status: 'REPLAYED', expenseRequestId: requestId, expensePaymentId: paymentId, originalAmount: '600.00', currency });
    expect(Object.keys(response.body).sort()).toEqual(['status', 'expensePaymentReversalId', 'expensePaymentId', 'expenseRequestId', 'originalAmount', 'currency', 'completedAt'].sort());
    const after = await snapshot(); expect(after.payments).toEqual(before.payments); expect(after.requests[0].paidTotal.toFixed(2)).toBe('0.00');
    expect(after.requests[0].totalAmount.minus(after.requests[0].paidTotal).toFixed(2)).toBe('1000.00');
    expect(after.balances[0].balance.toFixed(2)).toBe('200.00'); expect(after.reversals).toHaveLength(1);
    const credit = before.ledger.find(row => row.type === 'CREDIT')!, reversal = after.reversals[0];
    expect(reversal).toMatchObject({ status: 'COMPLETED', originalBalanceLedgerId: credit.id, currency, requestedById: actorId, reason });
    expect(after.ledger.find(row => row.id === reversal.reversalBalanceLedgerId)).toMatchObject({ type: 'DEBIT', caseBalanceId: balanceId, currency });
    expect(after.ledger.find(row => row.id === reversal.reversalBalanceLedgerId)!.amount.toFixed(2)).toBe('-600.00');
    const journal = after.journals.find(row => row.id === reversal.reversalJournalEntryId)!;
    expect(journal.reversalOfEntryId).toBe(reversal.originalJournalEntryId);
    expect(after.audits.filter(row => row.action === 'PAYMENT_REVERSED')).toHaveLength(1);
    for (const key of ['expenseApplications', 'legalLedger', 'tasks'] as const) expect(after[key]).toEqual(before[key]);
    expect(dispatch).not.toHaveBeenCalled();
    await expect(active.cancel(tenantId, requestId, reason, actorId)).rejects.toMatchObject({ status: 400 });
    // F06 R03 PR-3: silme ucu ve servis yöntemi kaldırıldı — rota yok (404), ters kayıtlı talep ve geçmişi durur.
    expect((await http(app.getHttpServer()).delete(`/expense-requests/${requestId}`).set('x-test-user-id', actorId)).status).toBe(404);
    expect(await db.expenseRequest.count({ where: { id: requestId } })).toBe(1); expect((await snapshot()).reversals).toEqual(after.reversals);
    const done = await options(); expect(done.body.payments[0]).toMatchObject({ eligible: false, completedAt: response.body.completedAt });
  });
  it('negative result 300 - 600 returns 409 with every financial record and success audit unchanged', async () => {
    await db.caseBalance.update({ where: { id: balanceId }, data: { balance: 300 } });
    expect((await unchangedReject(409)).body.code).toBe('EXPENSE_PAYMENT_REVERSAL_INSUFFICIENT_BALANCE');
  });
  it.each([{}, { reason: 'short' }, { reason: null }, { reason, amount: 1 }, { reason, currency: 'USD' }, { reason, caseBalanceId: 'other' },
    { reason, kind: 'REFUND' }, { reason, actorUserId: 'other' }, { reason, tenantId: 'other' }, { reason, clientId: 'other' }])('rejects body override %j before writes', async body => { await unchangedReject(400, body); });
  it.each(['missing', 'viewer', 'admin-only', 'ordinary-lawyer', 'inactive-profile', 'inactive-account', 'foreign', 'delegate', 'staff'] as const)('denies %s actor without writes', async kind => {
    if (kind === 'viewer' || kind === 'admin-only') await db.user.update({ where: { id: actorId }, data: { role: kind === 'viewer' ? 'VIEWER' : 'ADMIN' } });
    if (kind === 'admin-only') await db.lawyer.delete({ where: { id: lawyerId } });
    if (kind === 'ordinary-lawyer' || kind === 'delegate') await db.lawyer.update({ where: { id: lawyerId }, data: { lawyerRank: 'LAWYER', canApproveOfficeActions: true } });
    if (kind === 'inactive-profile') await db.lawyer.update({ where: { id: lawyerId }, data: { isActive: false } });
    if (kind === 'inactive-account') await db.user.update({ where: { id: actorId }, data: { isActive: false } });
    if (kind === 'staff') { await db.lawyer.delete({ where: { id: lawyerId } }); await db.staffMember.create({ data: { tenantId, userId: actorId, firstName: 'Synthetic', lastName: 'Staff', staffType: 'OFIS_KATIBI' } }); }
    const actor = kind === 'foreign' ? (await db.user.create({ data: { tenantId: foreignTenant, email: `${foreignTenant}@example.test`, name: 'Foreign', surname: 'Actor' } })).id : kind === 'missing' ? '' : actorId;
    if (kind === 'foreign') await grantClientFinance(db, foreignTenant, actor, clientId);
    // K-EK-08: başka büronun kullanıcısı için talep var olmayan kayıttır → rol denetiminden önce 404.
    await unchangedReject(['missing', 'inactive-account'].includes(kind) ? 401 : kind === 'foreign' ? 404 : 403, { reason }, actor);
  });
  it('admits the existing MANAGER subject capability with the canonical case relationship', async () => {
    await db.lawyer.update({ where: { id: lawyerId }, data: { lawyerRank: 'MANAGER' } }); expect((await correct()).status).toBe('COMPLETED');
  });
  it.each(['unrelated', 'legacy-only', 'wrong-parent'] as const)('rejects %s object even with view_all ALLOW', async kind => {
    resolution = 'ALLOW';
    if (kind === 'unrelated') await db.caseLawyer.deleteMany({ where: { caseId, lawyerId } });
    if (kind === 'legacy-only') await db.caseClient.deleteMany({ where: { caseId, clientId } });
    if (kind === 'wrong-parent') {
      const actualOtherParent = await db.expenseRequest.create({ data: { tenantId, caseId, clientId, createdById: actorId, totalAmount: 1000, currency: 'TRY' } });
      await unchangedReject(404, { reason }, actorId, actualOtherParent.id);
    } else {
      await unchangedReject(404); expect((await options()).status).toBe(404);
    }
  });
  it('an otherwise capable foreign-tenant PARTNER cannot read or reverse this real parent', async () => {
    const user = await db.user.create({ data: { tenantId: foreignTenant, email: `${foreignTenant}-partner@example.test`, name: 'Foreign', surname: 'Partner' } });
    await db.lawyer.create({ data: { tenantId: foreignTenant, userId: user.id, name: 'Foreign', surname: 'Partner', lawyerRank: 'PARTNER' } });
    await grantClientFinance(db, foreignTenant, user.id, clientId); // ret yalnız büro sınırından doğar
    await unchangedReject(404, { reason }, user.id); expect((await options(user.id)).status).toBe(404);
  });
  it('actorless and foreign-tenant direct service entries cannot bypass the gate', async () => {
    const before = await snapshot();
    const contexts: Array<[string, string | undefined]> = [[tenantId, undefined], [foreignTenant, actorId]];
    for (const [tenant, actor] of contexts) await expect(active.reversePaymentForActor(tenant, requestId, paymentId, reason, actor as any)).rejects.toMatchObject({ status: 404, message: 'Masraf talebi bulunamadı' }); // var olmayan taleple aynı yanıt
    expect(await snapshot()).toEqual(before);
  });
  it.each(['credit-missing', 'credit-amount', 'credit-currency', 'account-currency', 'journal-missing', 'journal-currency', 'journal-line-client', 'journal-line-amount', 'blank-currency', 'cancelled'] as const)('rejects inconsistent %s without writes', async kind => {
    const credit = await db.balanceLedger.findFirstOrThrow({ where: { tenantId, type: 'CREDIT' } });
    const journal = await db.accountingJournalEntry.findFirstOrThrow({ where: { tenantId, entryType: 'EXPENSE_PAYMENT_RECORDED' } });
    if (kind === 'credit-missing') await db.balanceLedger.delete({ where: { id: credit.id } });
    if (kind === 'credit-amount') await db.balanceLedger.update({ where: { id: credit.id }, data: { amount: 1 } });
    if (kind === 'credit-currency') await db.balanceLedger.update({ where: { id: credit.id }, data: { currency: 'USD' } });
    if (kind === 'account-currency') await db.caseBalance.update({ where: { id: balanceId }, data: { currency: 'USD' } });
    if (kind === 'journal-missing') { await db.accountingJournalLine.deleteMany({ where: { journalEntryId: journal.id } }); await db.accountingJournalEntry.delete({ where: { id: journal.id } }); }
    if (kind === 'journal-currency') await db.accountingJournalEntry.update({ where: { id: journal.id }, data: { currency: 'USD' } });
    if (kind === 'journal-line-client') await db.accountingJournalLine.updateMany({ where: { journalEntryId: journal.id }, data: { clientId: null } });
    if (kind === 'journal-line-amount') await db.accountingJournalLine.updateMany({ where: { journalEntryId: journal.id }, data: { amount: 1 } });
    if (kind === 'blank-currency') await db.expenseRequest.update({ where: { id: requestId }, data: { currency: '' } });
    if (kind === 'cancelled') await db.expenseRequest.update({ where: { id: requestId }, data: { status: 'CANCELLED' } });
    await unchangedReject(409);
  });
  it('concurrent direct requests write nothing; the approved correction applies once; authorized replay adds no financial or audit record', async () => {
    const untouched = await snapshot(); const direct = await Promise.all([post(), post()]);
    expect(direct.map(row => [row.status, row.body.code])).toEqual([[409, APPROVAL_REQUIRED], [409, APPROVAL_REQUIRED]]); expect(await snapshot()).toEqual(untouched);
    const apply = await prepareApprovedCorrection(db, active, target()); const results = await Promise.allSettled([apply(), apply()]);
    expect(results.map(row => row.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find(row => row.status === 'rejected')).toMatchObject({ reason: { status: 409, response: { code: 'OFFICE_APPROVAL_REQUEST_STALE' } } });
    const before = await snapshot(); expect((await post()).body.status).toBe('REPLAYED'); expect(await snapshot()).toEqual(before);
    expect(before.reversals).toHaveLength(1); expect(before.audits.filter(row => row.action === 'PAYMENT_REVERSED')).toHaveLength(1);
    await db.lawyer.update({ where: { id: lawyerId }, data: { isActive: false } }); await unchangedReject(403);
  });
  it.each(['FAILED', 'PENDING'] as const)('does not report an incomplete %s row as replay success', async status => {
    await correct(); await db.expensePaymentReversal.updateMany({ where: { tenantId }, data: { status } }); await unchangedReject(409);
  });
  it('a standalone journal reversal cannot masquerade as a complete expense correction', async () => {
    const journal = await db.accountingJournalEntry.findFirstOrThrow({ where: { tenantId, entryType: 'EXPENSE_PAYMENT_RECORDED' } });
    await db.$transaction(tx => reverseAccountingJournalEntryInTransaction(tx, new AccountingJournalWriterService(db), tenantId, actorId, journal.id, { reason }));
    await unchangedReject(409);
  });
  it('a duplicate original CREDIT is ambiguous and cannot be silently selected', async () => {
    const original = await db.balanceLedger.findFirstOrThrow({ where: { tenantId, type: 'CREDIT' } });
    // Legacy bridge rows may have no postingKey; exercise the actual ambiguous-source gate, not the unique-key constraint.
    await db.balanceLedger.create({ data: { ...original, id: randomUUID(), postingKey: null } }); await unchangedReject(409);
  });
  it('the original CREDIT cannot redirect correction to another case account', async () => {
    const otherCase = await db.case.create({ data: { tenantId, type: 'GENERAL_EXECUTION', fileNumber: `${tenantId}-other`, currency: 'TRY' } });
    const balance = await db.caseBalance.create({ data: { tenantId, caseId: otherCase.id, currency: 'TRY', balance: 800 } });
    await db.balanceLedger.updateMany({ where: { tenantId, type: 'CREDIT' }, data: { caseBalanceId: balance.id } }); await unchangedReject(409);
  });
  it.each(['missing', 'wrong-link'])('a completed row with %s success audit is not replay success', async kind => {
    await correct();
    if (kind === 'missing') await db.expenseAuditLog.deleteMany({ where: { expenseRequestId: requestId, action: 'PAYMENT_REVERSED' } });
    else {
      const audit = await db.expenseAuditLog.findFirstOrThrow({ where: { expenseRequestId: requestId, action: 'PAYMENT_REVERSED' } });
      await db.expenseAuditLog.update({ where: { id: audit.id }, data: { details: { ...(audit.details as any), expensePaymentId: 'wrong-payment' } } });
    }
    await unchangedReject(409);
  });
  it.each(['accountingJournalEntry', 'balanceLedger', 'expenseRequest', 'expenseAuditLog'])('failure after real %s write rolls the entire transaction back', async model => {
    const apply = await prepareApprovedCorrection(db, active, target()); const before = await snapshot();
    // The existing journal writer translates persistence failure to ConflictException; other injected failures propagate.
    await expect(apply(service(db, model))).rejects.toMatchObject(model === 'accountingJournalEntry' ? { status: 409 } : { message: `injected-after-${model}` });
    expect(await snapshot()).toEqual(before);
    expect(injectedWrite).toBe(model);
  });
  it('a balance changed while waiting on its real row lock is re-read and rejected', async () => {
    const apply = await prepareApprovedCorrection(db, active, target());
    let release!: () => void, ready!: (pid: number) => void;
    const signal = new Promise<number>(resolve => { ready = resolve; }), hold = new Promise<void>(resolve => { release = resolve; });
    const locker = other.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "CaseBalance" WHERE "id" = ${balanceId} FOR UPDATE`;
      await tx.caseBalance.update({ where: { id: balanceId }, data: { balance: 300 } });
      const rows = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`; ready(rows[0].pid); await hold;
    }, { timeout: 10000 });
    const pid = await signal; const pending = apply().then(() => 201, (error) => error.status);
    try { await blockedOn(pid); } finally { release(); }
    await locker; expect(await pending).toBe(409);
    expect(await db.expensePaymentReversal.count({ where: { tenantId } })).toBe(0);
    expect((await db.caseBalance.findUniqueOrThrow({ where: { id: balanceId } })).balance.toFixed(2)).toBe('300.00');
  });
  it('different payment parents sharing one account cannot both spend the same sufficient balance', async () => {
    const second = await db.expenseRequest.create({ data: { tenantId, caseId, clientId, createdById: actorId, totalAmount: 1000, currency: 'TRY' } });
    await active.recordPayment(tenantId, second.id, { idempotencyKey: 'second', amount: 600, method: 'CASH', paymentDate: new Date() }, actorId);
    const payment = await db.expensePayment.findFirstOrThrow({ where: { expenseRequestId: second.id } });
    await db.caseBalance.update({ where: { id: balanceId }, data: { balance: 900 } }); dispatch.mockClear();
    const applies = [await prepareApprovedCorrection(db, active, target()), await prepareApprovedCorrection(db, active, target(second.id, payment.id))];
    const replies = await Promise.all(applies.map(apply => apply().then(() => 201, (error) => error.status)));
    expect(replies.sort()).toEqual([201, 409]);
    expect((await db.caseBalance.findUniqueOrThrow({ where: { id: balanceId } })).balance.toFixed(2)).toBe('300.00');
    expect(await db.expensePaymentReversal.count({ where: { tenantId } })).toBe(1);
  });
  /**
   * Karar 20: geri alma da dosyanın avans kilidini alır; giderin okuması ile yazımı arasında KESİNLEŞEMEZ, gideri bekler ve azalan bakiyeyi
   * okur. Araya giriş bu yüzden iki parçada sınanır: (1) gerçek 3c düzeltmesi bekler, (2) kilidi almayan bir yazar (eski derleme, doğrudan
   * satır değişikliği) bakiyeyi düşürürse koşullu yazım yine reddeder.
   */
  const correctionDuringRead = (target: CaseBalanceService) => {
    const original = (target as any).resolveCurrencyBalance.bind(target);
    const state: { reversal?: Promise<{ status: number; body: any }> } = {};
    const spy = jest.spyOn(target as any, 'resolveCurrencyBalance').mockImplementationOnce(async (...args: unknown[]) => {
      const before = await original(...args);
      expect(before.balance.toString()).toBe('800');
      const [{ pid }] = await (args[0] as any).$queryRaw`SELECT pg_backend_pid() AS pid`;
      state.reversal = post().then(response => response);
      await blockedOn(pid);
      return before;
    });
    return { state, spy };
  };
  const rowDropDuringRead = (target: CaseBalanceService) => {
    const original = (target as any).resolveCurrencyBalance.bind(target);
    return jest.spyOn(target as any, 'resolveCurrencyBalance').mockImplementationOnce(async (...args: unknown[]) => {
      const before = await original(...args);
      expect(before.balance.toString()).toBe('800');
      await db.caseBalance.update({ where: { id: balanceId }, data: { balance: 200 } });
      return before; // eski (800) okuma: yazım anındaki koşul gerçek satırda yeniden değerlendirilmelidir
    });
  };
  const directDebit = () => http(app.getHttpServer()).post('/cases/' + caseId + '/balance/debit').set('x-test-user-id', actorId).send({ amount: 500, currency: 'TRY', source: 'manual' });

  it('CL-R13: a 3c HTTP correction started between a direct debit\'s read and write waits for it, re-reads and is rejected; no overdraft', async () => {
    const { state, spy } = correctionDuringRead(directBalance);
    try {
      expect((await directDebit()).status).toBe(201);
      const reversal = await state.reversal!;
      expect([reversal.status, reversal.body.code]).toEqual([409, 'EXPENSE_PAYMENT_REVERSAL_INSUFFICIENT_BALANCE']);
      expect((await db.caseBalance.findUniqueOrThrow({ where: { id: balanceId } })).balance.toString()).toBe('300');
      expect(await db.balanceLedger.count({ where: { tenantId, source: 'manual' } })).toBe(1);
      expect(await db.expensePaymentReversal.count({ where: { tenantId } })).toBe(0);
    } finally { spy.mockRestore(); }
  });
  it('CL-R13: a direct debit cannot overdraw when the balance row drops between its read and write', async () => {
    const spy = rowDropDuringRead(directBalance);
    try {
      expect((await directDebit()).status).toBe(400);
      expect((await db.caseBalance.findUniqueOrThrow({ where: { id: balanceId } })).balance.toString()).toBe('200');
      expect(await db.balanceLedger.count({ where: { tenantId, source: 'manual' } })).toBe(0);
    } finally { spy.mockRestore(); }
  });

  // F07 R03 PR-8 (8.2): yetkili gerçekleşen-masraf düşümü (postExpenseActual) ile gerçek 3c ters kaydı arasındaki yarış.
  // Sıra DENETLENİR (ayrı bağlantılar + gerçek satır kilidi / pg_blocking_pids); rastgele bekleme yoktur. Veri sentetiktir.
  // Rota AdminGuard ister, düzenek aktörü USER'dır: servis doğrudan çağrılır; ters kayıt gerçek HTTP ile işlenir.
  describe('F07 PR-8: typed expense-actual posting against the real 3c correction', () => {
    let posting: CaseBalanceService, notifications: ClientNotificationService, dispatchQueuedIntent: jest.Mock;
    const actual = (postingKey: string, amount: number) => posting.postExpenseActual(tenantId, caseId, { amount, currency: 'TRY', postingKey }, actorId);
    const balanceNow = async () => (await db.caseBalance.findUniqueOrThrow({ where: { id: balanceId } })).balance.toFixed(2);
    const actualRows = (postingKey?: string) => db.balanceLedger.findMany({ where: { tenantId, entryKind: 'EXPENSE_ACTUAL', ...(postingKey ? { postingKey } : {}) } });
    const ledgerJournals = () => db.accountingJournalEntry.count({ where: { tenantId, sourceType: 'BALANCE_LEDGER' } });
    const intents = () => db.clientNotification.findMany({ where: { tenantId } });
    beforeEach(async () => {
      await db.client.updateMany({ where: { tenantId }, data: { email: 'client@example.test' } }); // adressiz müvekkile bildirim hazırlanmaz (S12)
      dispatchQueuedIntent = jest.fn(async () => ({ status: 'sent' }));
      notifications = new ClientNotificationService(db as any, {} as any);
      posting = new CaseBalanceService(db, new AccountingJournalWriterService(db), notifications, { dispatchQueuedIntent } as any);
    });
    // Dıştaki temizlikten ÖNCE koşar: gönderim niyeti satırı müvekkil / dosya silinmeden kaldırılır.
    afterEach(async () => { await db.clientNotification.deleteMany({ where: { tenantId } }); });

    it('a 3c HTTP correction started between the posting\'s read and write waits for it, re-reads and is rejected; the posting stays whole', async () => {
      const postingKey = `f07-actual-${randomUUID()}`;
      const { state, spy } = correctionDuringRead(posting);
      try {
        expect(await actual(postingKey, 500)).toMatchObject({ success: true, alreadyPosted: false, newBalance: 300 });
        const reversal = await state.reversal!;
        expect([reversal.status, reversal.body.code]).toEqual([409, 'EXPENSE_PAYMENT_REVERSAL_INSUFFICIENT_BALANCE']);
        expect(await balanceNow()).toBe('300.00');
        expect(await actualRows(postingKey)).toHaveLength(1); expect(await intents()).toHaveLength(1);
        expect(await db.expensePaymentReversal.count({ where: { tenantId } })).toBe(0);
      } finally { spy.mockRestore(); }
    });

    it('cannot overdraw when the balance row drops between its read and its write; nothing of the rejected posting persists and its key stays usable', async () => {
      const postingKey = `f07-actual-${randomUUID()}`;
      const journalsAfterCorrection = await ledgerJournals();
      const spy = rowDropDuringRead(posting);
      try {
        await expect(actual(postingKey, 500)).rejects.toMatchObject({ status: 400 });
        expect(await balanceNow()).toBe('200.00');
        expect(await actualRows()).toHaveLength(0);
        expect(await db.balanceLedger.count({ where: { tenantId, postingKey } })).toBe(0);
        expect(await ledgerJournals()).toBe(journalsAfterCorrection);
        expect(await intents()).toHaveLength(0);
        expect(dispatchQueuedIntent).not.toHaveBeenCalled();
      } finally { spy.mockRestore(); }

      // Reddedilen işlem anahtarı TÜKETMEZ: aynı anahtar, karşılanabilir tutarla ilk kez işlenir.
      const retry = await actual(postingKey, 200);
      expect(retry).toMatchObject({ success: true, alreadyPosted: false, newBalance: 0 });
      expect(await balanceNow()).toBe('0.00');
      const saved = await actualRows(postingKey); expect(saved).toHaveLength(1); expect(saved[0].amount.toFixed(2)).toBe('-200.00');
      expect(await ledgerJournals()).toBe(journalsAfterCorrection + 1);
      const queued = await intents(); expect(queued).toHaveLength(1);
      expect(queued[0]).toMatchObject({ status: 'QUEUED', dedupeKey: `EXPENSE_ACTUAL_POSTED:BalanceLedger:${saved[0].id}:1` });
      expect(dispatchQueuedIntent).toHaveBeenCalledTimes(1);
      // İşlenmiş anahtarın tekrarı ikinci defter satırı, yevmiye ya da niyet üretmez.
      expect(await actual(postingKey, 200)).toMatchObject({ success: true, alreadyPosted: true, ledgerId: saved[0].id });
      expect(await actualRows()).toHaveLength(1); expect(await intents()).toHaveLength(1); expect(await balanceNow()).toBe('0.00');
      expect(dispatchQueuedIntent).toHaveBeenCalledTimes(1);
    });

    it('a correction that waits on the posting row lock re-reads the reduced balance and is rejected; the posting stays whole', async () => {
      const postingKey = `f07-actual-${randomUUID()}`;
      let release!: () => void, ready!: (pid: number) => void;
      const signal = new Promise<number>(resolve => { ready = resolve; }), hold = new Promise<void>(resolve => { release = resolve; });
      const enqueue = notifications.enqueueEmailIntentInTransaction.bind(notifications) as (...args: any[]) => Promise<any>;
      // Tutma noktası: koşullu düşüm yazıldıktan SONRA, commit'ten ÖNCE (işlem bakiye satır kilidini tutuyor).
      jest.spyOn(notifications, 'enqueueEmailIntentInTransaction').mockImplementationOnce(async (tx: any, ...rest: any[]) => {
        const rows = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`; ready(rows[0].pid); await hold;
        return enqueue(tx, ...rest);
      });
      const pendingPosting = actual(postingKey, 500);
      let pendingReversal: Promise<{ status: number; body: any }> | undefined;
      try {
        const pid = await Promise.race([signal, pendingPosting.then(() => { throw new Error('posting finished before its hold point'); })]);
        pendingReversal = post().then(response => response);
        await blockedOn(pid);
      } finally { release(); }
      expect(await pendingPosting).toMatchObject({ success: true, alreadyPosted: false, newBalance: 300 });
      const reversal = await pendingReversal!; expect(reversal.status).toBe(409);
      expect(reversal.body.code).toBe('EXPENSE_PAYMENT_REVERSAL_INSUFFICIENT_BALANCE');
      expect(await balanceNow()).toBe('300.00');
      expect(await db.expensePaymentReversal.count({ where: { tenantId } })).toBe(0);
      expect(await actualRows(postingKey)).toHaveLength(1); expect(await intents()).toHaveLength(1);
    });

    it('two postings with different keys cannot both spend the same sufficient balance', async () => {
      const keys = [`f07-actual-${randomUUID()}`, `f07-actual-${randomUUID()}`];
      const journalsBefore = await ledgerJournals();
      const results = await Promise.allSettled(keys.map(postingKey => actual(postingKey, 500)));
      expect(results.map(row => row.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect((results.find(row => row.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ status: 400 });
      expect(await balanceNow()).toBe('300.00');
      expect(await actualRows()).toHaveLength(1); expect(await ledgerJournals()).toBe(journalsBefore + 1);
      expect(await intents()).toHaveLength(1); expect(dispatchQueuedIntent).toHaveBeenCalledTimes(1);
    });
  });

});
