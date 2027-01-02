import { OfficeApprovalExecutorService } from '../office-approval-executor.service';
import { OfficeApprovalControlledExecutionService } from '../office-approval-controlled-execution.service';
import { CaseStatusService } from '../../case-status/case-status.service';
import { lockExecutionActorRows } from '../office-approval-execution-authority';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { LawyerRank, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { AuthService } from '../../auth/auth.service';
import { JwtStrategy } from '../../auth/strategies/jwt.strategy';
import { CASE_VIEW_SCOPE_FLAG } from '../../case/case-view-scope';
import { revokeApprovalDelegationsInTx } from '../approval-delegation-policy';
import { OfficeApprovalModule } from '../office-approval.module';
import { OfficeApprovalService } from '../office-approval.service';
import { grantClientFinance } from '../../../../test/finance-access';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Approval delegation requires TEST_DATABASE_URL in CI.');
const describeDb = url ? describe : describe.skip;
const route = '/approval-delegations';
const inbox = '/office-approvals/inbox';
const mine = '/office-approvals/mine';
const detail = (id: string) => '/office-approvals/' + id;
const change = 'CHANGE_STATUS';
const send = 'EXPENSE_REQUEST_SEND';
const iso = (delta: number) => new Date(Date.now() + delta).toISOString();
const grant = (delegateUserId: string, actionCodes = [change]) => ({
  delegateUserId, actionCodes, startsAt: iso(-60_000), endsAt: iso(3_600_000),
});
// Sentetik kişi kanıtları. Eşleşen iki hesap tek kişi olarak değerlendirilir.
const A = '10000000146';
const B = '20000000046';
const C = '30000000014';

describeDb('F05 süreli onay devri — gerçek JWT, Nest ve PostgreSQL', () => {
  jest.setTimeout(120_000);
  let db: PrismaClient;
  let app: INestApplication;
  let jwt: JwtService;
  let approvals: OfficeApprovalService;
  let audit: AuditService;
  const tenants: string[] = [];
  const bearer = (sub: string) => 'Bearer ' + jwt.sign({ sub, tokenVersion: 0 }, { expiresIn: '10m' });
  const get = (id: string, path: string) => request(app.getHttpServer()).get(path).set('Authorization', bearer(id));
  const post = (id: string, path: string, body: object = {}) =>
    request(app.getHttpServer()).post(path).set('Authorization', bearer(id)).send(body);

  beforeAll(async () => {
    const secret = randomUUID();
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    const mod = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [() => ({ JWT_SECRET: secret })] }),
        PassportModule.register({ defaultStrategy: 'jwt' }), JwtModule.register({ secret }), OfficeApprovalModule,
      ],
      providers: [AuthService, JwtStrategy],
    }).overrideProvider(PrismaService).useValue(db).compile();
    app = mod.createNestApplication();
    app.useLogger(false);
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }));
    await app.listen(0, '127.0.0.1');
    jwt = mod.get(JwtService);
    audit = mod.get(AuditService);
    approvals = mod.get(OfficeApprovalService);
  });

  afterAll(async () => {
    await app?.close();
    const where = { tenantId: { in: tenants } };
    await db.approvalDelegation.deleteMany({ where });
    await db.permissionGrant.deleteMany({ where });
    await db.officeApprovalRequest.deleteMany({ where });
    await db.auditLog.deleteMany({ where });
    await db.expenseRequest.deleteMany({ where });
    await db.case.deleteMany({ where });
    await db.client.deleteMany({ where });
    await db.lawyer.deleteMany({ where });
    await db.staffMember.deleteMany({ where });
    await db.user.deleteMany({ where });
    await db.office.deleteMany({ where });
    await db.tenant.deleteMany({ where: { id: { in: tenants } } });
    await db.$disconnect();
  });

  async function fixture() {
    const tenantId = 'test-f05-delegation-' + randomUUID();
    tenants.push(tenantId);
    await db.tenant.create({ data: { id: tenantId, name: tenantId, slug: tenantId } });
    const { id: officeId } = await db.office.create({ data: { tenantId, name: 'Sentetik' } });
    const { id: caseId } = await db.case.create({ data: { tenantId, fileNumber: tenantId, type: 'GENERAL_EXECUTION' } });
    const { id: clientId } = await db.client.create({ data: { tenantId, type: 'INDIVIDUAL', displayName: 'F05' } });
    await db.caseClient.create({ data: { caseId, clientId } });
    async function actor(tckn: string | null, lawyerRank: LawyerRank = 'LAWYER', role: 'USER' | 'VIEWER' = 'USER') {
      const { id: userId } = await db.user.create({
        data: { tenantId, role, name: 'Test', surname: 'F05', email: randomUUID() + '@example.test' },
      });
      await db.lawyer.create({
        data: { tenantId, officeId, name: 'Test', surname: 'F05', userId, lawyerRank, tckn },
      });
      return userId;
    }
    const owner = await actor(A, 'PARTNER');
    const delegate = await actor(B);
    const requester = await actor(C);
    const lawyers = await db.lawyer.findMany({ where: { tenantId }, select: { id: true } });
    await db.caseLawyer.createMany({ data: lawyers.map(l => ({ lawyerId: l.id, caseId })) });
    const pending = (actionCode = change, targetType = 'LegalCase', requesterUserId = requester, targetRef = caseId, intent: object = {}) =>
      approvals.createPendingRequest({
        tenantId, actionCode, targetType, targetRef, requesterUserId, savedIntent: { status: 'ISLEMDE', ...intent },
        idempotencyKey: randomUUID(),
      });
    // Soru 17-B: üç kişi de bu müvekkilde mali izinlidir; ret yetkiden ve devirden gelir.
    for (const userId of [owner, delegate, requester]) await grantClientFinance(db, tenantId, userId, clientId);
    return { tenantId, officeId, caseId, clientId, actor, owner, delegate, requester, pending };
  }

  it('JWT zorunludur; yetkili kullanıcının devir listesi başlangıçta boştur', async () => {
    const { owner } = await fixture();
    const list = await get(owner, route);
    expect(list.status).toBe(200);
    expect(list.body.data).toEqual([]);
    expect((await request(app.getHttpServer()).get(route)).status).toBe(401);
  });

  async function delegateTo(owner: string, delegate: string, codes = [change]) {
    const res = await post(owner, route, grant(delegate, codes));
    expect(res.status).toBe(201);
    expect(res.body.data.id).toEqual(expect.any(String));
    return res.body.data.id as string;
  }

  const revoke = (actor: string, id: string) => post(actor, `${route}/${id}/revoke`);
  const approve = (actor: string, id: string) => post(actor, detail(id) + '/approve');

  it('yalnız doğrudan yetkili aday okur; taraflar yalnız kendi kayıtlarını görür, yalnız devreden geri alır', async () => {
    const { owner, delegate, requester, tenantId } = await fixture();
    const other = await fixture();
    const candidates = await get(owner, route + '/candidates');
    expect(candidates.status).toBe(200);
    expect(candidates.body.data.map((row: { userId: string }) => row.userId).sort()).toEqual([delegate, requester].sort());
    expect((await get(delegate, route + '/candidates')).status).toBe(403);
    expect((await post(owner, route, grant(other.delegate))).status).toBe(404);
    const id = await delegateTo(owner, delegate, [change, send]);
    for (const actor of [owner, delegate]) {
      const list = await get(actor, route);
      expect(list.status).toBe(200);
      expect(list.body.data).toEqual([expect.objectContaining({ id, delegatorUserId: owner, delegateUserId: delegate, status: 'ACTIVE' })]);
      expect(JSON.stringify([list.body.data, candidates.body.data])).not.toMatch(/tckn|password|delegatorProof|delegateProof/i);
    }
    expect((await get(requester, route)).body.data).toEqual([]);
    expect((await get(other.owner, route)).body.data).toEqual([]);
    expect((await revoke(other.owner, id)).status).toBe(404);
    expect((await revoke(delegate, id)).status).toBe(403);
    expect((await post(owner, route, grant(delegate))).status).toBe(409);
    expect((await post(delegate, route, grant(requester))).status).toBe(403);
    expect((await revoke(owner, id)).status).toBe(201);
    expect((await revoke(owner, id)).status).toBe(201);
    expect((await get(delegate, route)).body.data[0]).toMatchObject({ id, status: 'REVOKED' });
    for (const action of ['OFFICE_APPROVAL_DELEGATION_CREATED', 'OFFICE_APPROVAL_DELEGATION_REVOKED']) {
      expect(await db.auditLog.count({ where: { tenantId, userId: owner, entityId: id, action } })).toBe(1);
    }
  });

  it('yalnız izinli iki işlem ve geçerli zaman aralığı kabul edilir; istemci devredeni seçemez', async () => {
    const { owner, delegate, tenantId } = await fixture();
    for (const code of [
      'CLIENT_PAYOUT_POST', 'COLLECTION_VOID', 'COLLECTION_DISPOSITION_POST', 'CLAIM_ITEM_HIGH_IMPACT_CHANGE',
      'CLIENT_FINANCIAL_DISCLOSURE_APPROVE', 'FINANCIAL_CASE_CLOSE', 'EXPENSE_SEND_ACTION', 'UNKNOWN',
    ]) {
      expect((await post(owner, route, grant(delegate, [change, code]))).status).toBe(400);
    }
    for (const body of [
      grant(delegate, []), grant(delegate, [change, change]),
      { ...grant(delegate), startsAt: '2026-01-01T10:00:00' },
      { ...grant(delegate), startsAt: '2026-01-01T10:00:00.7777777777Z' },
      { ...grant(delegate), startsAt: iso(-60_000).replace('Z', '') },
      { ...grant(delegate), endsAt: iso(-1000) },
      { ...grant(delegate), endsAt: undefined }, { ...grant(delegate), endsAt: iso(-120_000) },
      { ...grant(delegate), startsAt: 'invalid' }, { ...grant(delegate), delegatorUserId: delegate },
    ]) expect((await post(owner, route, body)).status).toBe(400);
    expect(await db.approvalDelegation.count({ where: { tenantId } })).toBe(0);
  });

  it.each(['role', 'lawyerRank'] as const)('%s üzerinden stajyer kartı devir adayı olamaz', async field => {
    const { owner, delegate, tenantId } = await fixture();
    await db.lawyer.update({ where: { userId: delegate }, data: { [field]: 'INTERN' } });
    const candidates = await get(owner, route + '/candidates');
    expect(candidates.status).toBe(200);
    expect(candidates.body.data).not.toContainEqual(expect.objectContaining({ userId: delegate }));
    expect((await post(owner, route, grant(delegate))).status).toBe(403);
    expect(await db.approvalDelegation.count({ where: { tenantId } })).toBe(0);
  });

  it.each(['role', 'lawyerRank'] as const)('önceki devir %s stajyer olduğunda karar verdirmez', async field => {
    const { owner, delegate, pending } = await fixture();
    await delegateTo(owner, delegate);
    const row = await pending();
    await db.lawyer.update({ where: { userId: delegate }, data: { [field]: 'INTERN' } });
    expect((await get(delegate, inbox)).status).toBe(403);
    expect((await approve(delegate, row.id)).status).toBe(403);
    expect(await db.officeApprovalRequest.findUnique({ where: { id: row.id } })).toMatchObject({ status: 'PENDING_APPROVAL', approverUserId: null });
  });

  it('aynı kişi, kanıtsız kimlik, personel, VIEWER, pasif hesap ve eksik büro bağı yetki alamaz', async () => {
    const { owner, actor, delegate, tenantId, officeId } = await fixture();
    const alias = await actor(A), unknown = await actor(null), viewer = await actor(B, 'LAWYER', 'VIEWER');
    const inactive = await actor(B), detached = await actor(B);
    await db.user.update({ where: { id: inactive }, data: { isActive: false } });
    await db.lawyer.update({ where: { userId: detached }, data: { officeId: null } });
    const staff = await db.user.create({
      data: { tenantId, email: randomUUID() + '@example.test', name: 'Test', surname: 'F05' },
    });
    await db.staffMember.create({
      data: { tenantId, officeId, userId: staff.id, firstName: 'Test', lastName: 'F05', staffType: 'SEKRETER', tckn: B },
    });
    for (const userId of [owner, alias, unknown, viewer, inactive, detached, staff.id]) {
      expect((await post(owner, route, grant(userId))).status).toBe(403);
    }
    expect((await post(viewer, route, grant(delegate))).status).toBe(403);
    expect((await post(staff.id, route, grant(delegate))).status).toBe(403);
    expect(await db.approvalDelegation.count({ where: { tenantId } })).toBe(0);
  });

  it('liste, detay, sayı ve karar aynı kapsamı kullanır; dosya işlemi yürütülmez, karar dayanağı kaydedilir', async () => {
    const { owner, delegate, requester, pending, tenantId, caseId, clientId } = await fixture();
    const req = await pending();
    expect(req).toMatchObject({ independentApproverCount: 1 });
    expect((await get(delegate, inbox)).status).toBe(403);
    expect((await get(delegate, detail(req.id))).status).toBe(404);
    const id = await delegateTo(owner, delegate);
    const { id: expenseId } = await db.expenseRequest.create({ data: { tenantId, caseId, clientId, createdById: requester, totalAmount: 1 } });
    const hidden = [
      await pending(change, 'ExpenseRequest', requester, expenseId), await pending(send, 'ExpenseRequest'),
      await pending('CLIENT_PAYOUT_POST', 'CLIENT_PAYOUT_REQUEST', requester, caseId, { caseId }),
      await pending('CLIENT_FINANCIAL_DISCLOSURE_APPROVE', 'ClientFinancialDisclosureVersion'),
      await pending('FINANCIAL_CASE_CLOSE'), await pending('CLAIM_ITEM_HIGH_IMPACT_CHANGE'),
    ];
    const visible = { id: req.id, independentApproverCount: 2, canDecide: true, canCancel: false };
    const list = await get(delegate, inbox);
    expect(list.status).toBe(200);
    expect(list.body.data).toEqual([expect.objectContaining(visible)]);
    expect((await get(delegate, detail(req.id))).body.data).toMatchObject(visible);
    expect((await get(requester, mine)).body.data).toContainEqual(expect.objectContaining({
      id: req.id, independentApproverCount: 2, canDecide: false, canCancel: true,
    }));
    for (const row of hidden) {
      expect((await get(delegate, detail(row.id))).status).toBe(404);
      expect((await db.officeApprovalRequest.findUniqueOrThrow({ where: { id: row.id } })).status).toBe('PENDING_APPROVAL');
    }
    expect((await approve(delegate, hidden[0].id)).status).toBe(403);
    expect((await approve(delegate, hidden[2].id)).status).toBe(403);
    expect(await approvals.isApproverEligible(delegate, tenantId)).toBe(false);
    const changed = await post(delegate, detail(req.id) + '/approve-with-changes', {
      replacementSavedIntent: { status: 'ACIZ' }, note: 'Sentetik değişiklik',
    });
    expect(changed.status).toBe(403);
    const approved = await approve(delegate, req.id);
    expect(approved.status).toBe(201);
    expect(approved.body.data).toMatchObject({ approverUserId: delegate, status: 'APPROVED', executionStatus: 'NOT_RUN' });
    const logs = await db.auditLog.findMany({ where: { tenantId, entityId: req.id, entityType: 'OFFICE_APPROVAL', action: 'OFFICE_APPROVAL_APPROVED' } });
    expect(logs).toHaveLength(1);
    const saved = await db.officeApprovalRequest.findUniqueOrThrow({ where: { id: req.id } });
    expect(logs[0]).toMatchObject({ userId: delegate, metadata: {
      authority: 'DELEGATED', delegationId: id, delegatorUserId: owner,
      decidedAt: saved.decidedAt!.toISOString(), payloadHash: saved.payloadHash,
    } });
    expect(JSON.stringify(logs[0].metadata)).not.toMatch(/tckn|savedIntent|delegatorProof|delegateProof/i);
    expect(await db.caseStatusHistory.count({ where: { caseId } })).toBe(0);
  });

  it('talep sahibi iki taraftan birinin diğer hesabıysa veya kimlik bilinmiyorsa devir kullanılamaz', async () => {
    const { owner, delegate, actor, pending } = await fixture();
    await delegateTo(owner, delegate);
    for (const requester of [await actor(A), await actor(B), await actor(null)]) {
      const row = await pending(change, 'LegalCase', requester);
      expect((await get(delegate, detail(row.id))).status).toBe(404);
      expect((await get(requester, detail(row.id))).body.data).toMatchObject({ canDecide: false, canCancel: true });
      expect([400, 403]).toContain((await approve(delegate, row.id)).status);
      expect((await db.officeApprovalRequest.findUniqueOrThrow({ where: { id: row.id } })).status).toBe('PENDING_APPROVAL');
    }
    expect((await get(delegate, inbox)).body.data).toEqual([]);
  });

  it('masrafı oluşturanın diğer hesabı devreden veya devralansa karar verilemez', async () => {
    const { owner, delegate, actor, requester, tenantId, caseId, clientId } = await fixture();
    const client = { id: clientId };
    await delegateTo(owner, delegate, [send]);
    for (const createdById of [await actor(A), await actor(B)]) {
      const expense = await db.expenseRequest.create({ data: { tenantId, caseId, clientId: client.id, createdById, totalAmount: 1 } });
      const row = await approvals.createPendingRequest({
        tenantId, actionCode: send, targetType: 'ExpenseRequest', targetRef: expense.id, requesterUserId: requester,
        savedIntent: { version: 'EXPENSE_SEND_V1', expenseRequestId: expense.id, caseId, clientId: client.id, contentHash: 'a'.repeat(64) },
      });
      expect((await get(delegate, detail(row.id))).status).toBe(404);
      expect([400, 403]).toContain((await approve(delegate, row.id)).status);
      expect((await db.expenseRequest.findUniqueOrThrow({ where: { id: expense.id } })).sentAt).toBeNull();
    }
  });

  it('masrafın güncel bağı ve kayıtlı niyeti uyuşmadığında devralan göremez veya karar veremez', async () => {
    const { owner, delegate, requester, tenantId, caseId, clientId } = await fixture();
    const client = { id: clientId };
    await delegateTo(owner, delegate, [send]);
    const expense = await db.expenseRequest.create({ data: { tenantId, caseId, clientId: client.id, createdById: requester, totalAmount: 1 } });
    const intent = { version: 'EXPENSE_SEND_V1', expenseRequestId: expense.id, caseId, clientId: client.id, contentHash: 'a'.repeat(64) };
    for (const field of ['expenseRequestId', 'clientId', 'caseId', 'version']) {
      const row = await approvals.createPendingRequest({
        tenantId, actionCode: send, targetType: 'ExpenseRequest', targetRef: expense.id, requesterUserId: requester,
        savedIntent: { ...intent, [field]: randomUUID() },
      });
      expect((await get(delegate, detail(row.id))).status).toBe(404);
      expect((await approve(delegate, row.id)).status).toBe(403);
    }
    expect((await get(delegate, inbox)).body.data).toEqual([]);
  });

  it('denetim yazılamazsa karar bütünüyle geri alınır; sonrasında devirle ret verebilir', async () => {
    const { owner, delegate, pending, tenantId } = await fixture();
    await delegateTo(owner, delegate);
    const row = await pending();
    const failure = jest.spyOn(audit, 'logInTransaction').mockRejectedValueOnce(new Error('synthetic audit failure'));
    try {
      expect((await approve(delegate, row.id)).status).toBe(500);
      expect(failure).toHaveBeenCalledTimes(1);
    } finally {
      failure.mockRestore();
    }
    expect(await db.officeApprovalRequest.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({
      status: 'PENDING_APPROVAL', approverUserId: null, decidedAt: null,
    });
    expect(await db.auditLog.count({ where: { tenantId, entityId: row.id, action: 'OFFICE_APPROVAL_APPROVED' } })).toBe(0);
    const decision = await post(delegate, detail(row.id) + '/reject', { note: 'Sentetik ret' });
    expect(decision.status).toBe(201);
    expect(decision.body.data).toMatchObject({ status: 'REJECTED', approverUserId: delegate });
  });

  it('gelecekte başlayacak, süresi dolmuş ve geri alınmış devir bekleyen talebi açmaz', async () => {
    const { owner, delegate, pending } = await fixture();
    const row = await pending();
    const future = await post(owner, route, { ...grant(delegate), startsAt: iso(600_000) });
    expect(future.status).toBe(201);
    expect(future.body.data.status).toBe('SCHEDULED');
    expect((await get(delegate, inbox)).status).toBe(403);
    expect((await approve(delegate, row.id)).status).toBe(403);
    expect((await revoke(owner, future.body.data.id)).status).toBe(201);
    const id = await delegateTo(owner, delegate);
    expect((await get(delegate, detail(row.id))).status).toBe(200);
    await db.approvalDelegation.update({ where: { id }, data: { endsAt: new Date(Date.now() - 1000) } });
    expect((await get(delegate, detail(row.id))).status).toBe(404);
    expect((await approve(delegate, row.id)).status).toBe(403);
    const replacement = await delegateTo(owner, delegate);
    expect((await revoke(owner, replacement)).status).toBe(201);
    expect((await get(delegate, inbox)).status).toBe(403);
    expect((await approve(delegate, row.id)).status).toBe(403);
  });

  it.each(['owner', 'delegate'] as const)('%s pasifleşip tekrar etkinleşse de eski devir canlanmaz', async side => {
    const f = await fixture();
    const { tenantId, owner, delegate, pending } = f;
    const id = await delegateTo(owner, delegate);
    const row = await pending();
    expect((await get(delegate, detail(row.id))).body.data).toMatchObject({ independentApproverCount: 2, canDecide: true });
    // İki yaşam döngüsü işlemi arasında onay okuması YOK. Ara durumu görmemiş süreç de devri reddetmeli.
    for (const isActive of [false, true]) {
      await db.$transaction(async tx => {
        const lawyer = await tx.lawyer.update({ where: { userId: f[side] }, data: { isActive } });
        await tx.user.update({ where: { id: f[side] }, data: { isActive } });
        await audit.logInTransaction(tx, {
          tenantId, userId: owner, action: isActive ? 'LAWYER_REACTIVATE' : 'LAWYER_DEACTIVATE',
          entityType: 'LAWYER', entityId: lawyer.id,
        });
      });
    }
    expect((await get(delegate, inbox)).status).toBe(403);
    expect((await get(delegate, detail(row.id))).status).toBe(404);
    expect((await approve(delegate, row.id)).status).toBe(403);
    const unchangedParty = side === 'owner' ? delegate : owner;
    expect((await get(unchangedParty, route)).body.data).toContainEqual(expect.objectContaining({ id, status: 'INVALID' }));
    expect((await get(f.requester, detail(row.id))).body.data.independentApproverCount).toBe(1);
    expect(await delegateTo(owner, delegate)).not.toBe(id);
    expect((await approve(delegate, row.id)).status).toBe(201);
  });

  it('doğrudan yetki işareti kaybedilip yeniden verilince eski dayanak geçersiz kalır', async () => {
    const { tenantId, owner, delegate, pending } = await fixture();
    await db.lawyer.update({ where: { userId: owner }, data: { lawyerRank: 'LAWYER', canApproveOfficeActions: true } });
    await delegateTo(owner, delegate);
    const row = await pending();
    for (const to of [false, true]) {
      await db.$transaction(async tx => {
        const lawyer = await tx.lawyer.update({ where: { userId: owner }, data: { canApproveOfficeActions: to } });
        await audit.logInTransaction(tx, {
          tenantId, userId: owner, action: 'LAWYER_OFFICE_APPROVAL_DELEGATION_CHANGED', entityType: 'LAWYER',
          entityId: lawyer.id, metadata: { lawyerId: lawyer.id, canApproveOfficeActions: { from: !to, to } },
        });
      });
    }
    expect((await get(delegate, detail(row.id))).status).toBe(404);
    expect((await approve(delegate, row.id)).status).toBe(403);
    expect((await approve(owner, row.id)).status).toBe(201);
  });

  it('aynı zaman ve kapsam için iki bağlantıda tek devir kaydı oluşur', async () => {
    const { owner, delegate, tenantId } = await fixture();
    const same = grant(delegate);
    const attempts = await Promise.all([post(owner, route, same), post(owner, route, same)]);
    expect(attempts.map(r => r.status).sort()).toEqual([201, 409]);
    expect(await db.approvalDelegation.count({ where: { tenantId } })).toBe(1);
    expect(await db.auditLog.count({ where: { tenantId, action: 'OFFICE_APPROVAL_DELEGATION_CREATED' } })).toBe(1);
  });

  it.each(['owner', 'delegate'] as const)('%s dosya bağı eksikse devir listeye, detaya veya karara erişim vermez', async side => {
    const f = await fixture();
    const previous = process.env[CASE_VIEW_SCOPE_FLAG];
    process.env[CASE_VIEW_SCOPE_FLAG] = 'true';
    try {
      await delegateTo(f.owner, f.delegate);
      const row = await f.pending();
      expect((await get(f.delegate, detail(row.id))).status).toBe(200);
      const { count } = await db.caseLawyer.deleteMany({ where: { caseId: f.caseId, lawyer: { userId: f[side] } } });
      expect(count).toBe(1);
      expect((await get(f.delegate, inbox)).body.data).toEqual([]);
      expect((await get(f.delegate, detail(row.id))).status).toBe(404);
      // Y-8: dosyayı göremeyen kişi var olmayan taleple aynı 404'ü alır; dosyayı gören ama devri geçersiz kalan kişi 403.
      expect((await approve(f.delegate, row.id)).status).toBe(side === 'delegate' ? 404 : 403);
      // Dosyayı göremeyen devreden de artık sayılmaz.
      expect((await get(f.requester, detail(row.id))).body.data.independentApproverCount).toBe(side === 'delegate' ? 1 : 0);
    } finally {
      if (previous === undefined) delete process.env[CASE_VIEW_SCOPE_FLAG];
      else process.env[CASE_VIEW_SCOPE_FLAG] = previous;
    }
  });

  it('dondurma bağlantısı aynı işlemde gelen ve gelecekte başlayacak giden devirleri geri alır', async () => {
    const { tenantId, owner, delegate, actor } = await fixture();
    const admin = await actor('40000000082', 'PARTNER');
    const incoming = await delegateTo(admin, owner);
    const future = await post(owner, route, { ...grant(delegate), startsAt: iso(60_000) });
    expect(future.status).toBe(201);
    const where = { tenantId, id: { in: [incoming, future.body.data.id] } };
    await expect(db.$transaction(async tx => {
      await revokeApprovalDelegationsInTx(tx, tenantId, owner, admin);
      throw new Error('synthetic lifecycle rollback');
    })).rejects.toThrow('synthetic lifecycle rollback');
    expect(await db.approvalDelegation.count({ where: { ...where, revokedAt: null } })).toBe(2);
    await db.$transaction(tx => revokeApprovalDelegationsInTx(tx, tenantId, owner, admin));
    expect(await db.approvalDelegation.count({ where: { ...where, revokedById: admin, revokedAt: { not: null } } })).toBe(2);
  });

  // İlk işlemi yazımdan sonra, commit öncesi durdur. İkinci bağlantının gerçekten kilit beklediğini
  // PostgreSQL üzerinden doğrula. Sabit bekleme süresini yarışın gerçekleştiğine kanıt olarak kullanma.
  async function blockedBy(pid: number) {
    const until = Date.now() + 3000;
    while (Date.now() < until) {
      const rows = await db.$queryRaw<Array<{ blocked: boolean }>>`
        SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
          AND ${pid}::int = ANY(pg_blocking_pids(pid))) AS blocked`;
      if (rows[0].blocked) return true;
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    return false;
  }

  it.each(['pending', 'approved'])('karar uçları başka büroda her durumda 404 döner (%s)', async stage => {
    const a = await fixture();
    const b = await fixture();
    await delegateTo(a.owner, a.delegate);
    const own = await a.pending();
    if (stage === 'approved') expect((await approve(a.delegate, own.id)).status).toBe(201);
    const outcomes = [];
    for (const command of ['approve', 'reject', 'request-revision', 'approve-with-changes', 'cancel']) {
      const data = command === 'cancel' ? {} : { note: 'test',
        ...(command === 'approve-with-changes' && { replacementSavedIntent: { status: 'ACIZ' } }) };
      const response = await post(b.owner, detail(own.id) + '/' + command, data);
      outcomes.push(response.status);
    }
    expect(outcomes).toEqual([404, 404, 404, 404, 404]);
    expect((await db.officeApprovalRequest.findUniqueOrThrow({ where: { id: own.id } })).status)
      .toBe(stage === 'approved' ? 'APPROVED' : 'PENDING_APPROVAL');
  });

  it('K4: devralan karar verir, kontrollü yürütmeyi tetikleyemez. İç yürütücü gerçek onaylayanı kaydeder', async () => {
    const { owner, delegate, tenantId, caseId, pending } = await fixture();
    await delegateTo(owner, delegate);
    const req = await pending();
    expect((await approve(delegate, req.id)).status).toBe(201);
    const client = db as PrismaService;
    const executor = new OfficeApprovalExecutorService(client, approvals, new CaseStatusService(client));
    const controlled = new OfficeApprovalControlledExecutionService(client, approvals, executor);
    const original = process.env.OFFICE_APPROVAL_CONTROLLED_EXECUTION_ENABLED;
    try {
      process.env.OFFICE_APPROVAL_CONTROLLED_EXECUTION_ENABLED = 'true';
      await expect(controlled.execute(req.id, tenantId, delegate, 'USER')).rejects.toThrow('OFFICE_CONTROLLED_EXECUTION_ADMIN_REQUIRED');
    } finally {
      if (original === undefined) delete process.env.OFFICE_APPROVAL_CONTROLLED_EXECUTION_ENABLED;
      else process.env.OFFICE_APPROVAL_CONTROLLED_EXECUTION_ENABLED = original;
    }
    expect(await db.caseStatusHistory.count({ where: { caseId } })).toBe(0);
    const outcome = await executor.execute(req.id, tenantId, 'SYSTEM_CRON');
    expect(outcome.executionStatus).toBe('SUCCEEDED');
    expect(await db.caseStatusHistory.findMany({ where: { caseId } })).toEqual([
      expect.objectContaining({ approvalRequestId: req.id, approvalAttempt: 0, changedById: delegate, toStatus: 'ISLEMDE' }),
    ]);
  });

  it('Office kilidi beklenirken yeni devir iki kartın kilidini tutmaz', async () => {
    const { owner, delegate, tenantId } = await fixture();
    let creation!: Promise<number>;
    const free = await db.$transaction(async tx => {
      const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`
        SELECT pg_backend_pid() AS pid FROM "Office" WHERE "tenantId" = ${tenantId} FOR UPDATE`;
      creation = post(owner, route, grant(delegate)).then(r => r.status);
      expect(await blockedBy(pid)).toBe(true);
      return db.$transaction(async probe => {
        const cards = await probe.$queryRaw<{ id: string }[]>`
          SELECT id FROM "Lawyer" WHERE "tenantId" = ${tenantId} AND "userId" IN (${owner}, ${delegate})
          ORDER BY id FOR UPDATE SKIP LOCKED`;
        return cards.length;
      });
    });
    expect(await creation).toBe(201);
    expect(free).toBe(2);
  });

  it('F04 sıralı kişi kilidinde bekleyen karar rütbe kaybını yeniden denetler', async () => {
    const { owner, delegate, requester, pending, tenantId } = await fixture();
    await delegateTo(owner, delegate);
    const row = await pending();
    let decision!: Promise<number>;
    const waited = await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "Lawyer" WHERE "tenantId" = ${tenantId}
        AND "userId" IN (${requester}, ${owner}) ORDER BY id FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM "User" WHERE "tenantId" = ${tenantId} AND id = ${requester} FOR SHARE`;
      const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      decision = approve(delegate, row.id).then(r => r.status);
      const blocked = await blockedBy(pid);
      await tx.lawyer.update({ where: { userId: owner }, data: { lawyerRank: 'LAWYER' } });
      return blocked;
    });
    expect(waited).toBe(true);
    expect(await decision).toBe(403);
    expect((await db.officeApprovalRequest.findUniqueOrThrow({ where: { id: row.id } })).status).toBe('PENDING_APPROVAL');
    expect(await db.auditLog.count({ where: { tenantId, entityId: row.id, action: 'OFFICE_APPROVAL_APPROVED' } })).toBe(0);
  });

  it('eski bir yazıcının sentetik ters kilidi devirde kısmi karara veya deadlock hatasına yol açmaz', async () => {
    const { owner, delegate, requester, pending, tenantId } = await fixture();
    await db.lawyer.update({ where: { userId: requester }, data: { lawyerRank: 'PARTNER' } });
    await delegateTo(owner, delegate);
    const row = await pending();
    let decision!: Promise<number>;
    const waited = await db.$transaction(async tx => {
      // F04 öncesi ters sıra simülasyonu. Güncel LawyerService iki kartı sıralı kilitler.
      await lockExecutionActorRows(tx, requester);
      const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      decision = approve(delegate, row.id).then(r => r.status);
      const blocked = await blockedBy(pid);
      await tx.lawyer.update({ where: { userId: owner }, data: { lawyerRank: 'LAWYER' } });
      return blocked;
    });
    expect(waited).toBe(true);
    expect(await decision).toBe(409);
    expect((await db.officeApprovalRequest.findUniqueOrThrow({ where: { id: row.id } })).status).toBe('PENDING_APPROVAL');
    expect(await db.auditLog.count({ where: { tenantId, entityId: row.id, action: 'OFFICE_APPROVAL_APPROVED' } })).toBe(0);
  });

  it('geçerliliği dolan bekleyen talep devirli karar listesine girmez', async () => {
    const { owner, delegate, pending, requester } = await fixture();
    await delegateTo(owner, delegate);
    const row = await pending();
    await db.officeApprovalRequest.update({ where: { id: row.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await get(delegate, inbox)).body.data).toEqual([]);
    expect((await get(delegate, detail(row.id))).status).toBe(404);
    expect((await approve(delegate, row.id)).status).toBe(403);
    expect((await get(requester, detail(row.id))).body.data.independentApproverCount).toBeLessThan(2);
  });

  it('devir satırını beklerken süre biterse işlem başlangıcı karar zamanı sayılamaz', async () => {
    const { owner, delegate, pending } = await fixture();
    const id = await delegateTo(owner, delegate);
    const row = await pending();
    let decision!: Promise<number>;
    const waited = await db.$transaction(async tx => {
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`
        SELECT pg_backend_pid() AS pid FROM "ApprovalDelegation" WHERE id = ${id} FOR UPDATE`;
      decision = approve(delegate, row.id).then(r => r.status);
      const locked = await blockedBy(pid);
      // İkinci bağlantı kilit beklerken pencereyi kapat. Eski transaction saati hâlâ aralıkta.
      await tx.$executeRaw`UPDATE "ApprovalDelegation" SET "endsAt" = clock_timestamp() AT TIME ZONE 'UTC' WHERE id = ${id}`;
      return locked;
    });
    expect(await decision).toBe(403);
    expect(waited).toBe(true);
    expect((await db.officeApprovalRequest.findUniqueOrThrow({ where: { id: row.id } })).status).toBe('PENDING_APPROVAL');
  });

  it.each([true, false])('iki bağlantıda geri alma ve karar sıralanır (önce iptal: %s)', async revokeFirst => {
    const { owner, delegate, pending, tenantId } = await fixture();
    const id = await delegateTo(owner, delegate);
    const row = await pending();
    let entered!: (pid: number) => void;
    let release!: () => void;
    const paused = new Promise<number>(resolve => { entered = resolve; });
    const proceed = new Promise<void>(resolve => { release = resolve; });
    const write = audit.logInTransaction.bind(audit);
    const hook = jest.spyOn(audit, 'logInTransaction').mockImplementationOnce(async (tx, input) => {
      await write(tx, input);
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
      entered(pid);
      await proceed;
    });
    const decide = () => approve(delegate, row.id);
    const cancel = () => revoke(owner, id);
    const first = (revokeFirst ? cancel() : decide()).then(r => r.status);
    try {
      const pid = await Promise.race([paused, first.then(() => null)]);
      if (!pid) throw new Error('İlk işlem commit öncesi denetim kaydına ulaşmadı.');
      const second = (revokeFirst ? decide() : cancel()).then(r => r.status);
      const blocked = await blockedBy(pid);
      release();
      expect(await Promise.all([first, second])).toEqual([201, revokeFirst ? 403 : 201]);
      expect(blocked).toBe(true);
    } finally {
      release();
      hook.mockRestore();
    }
    const saved = await db.officeApprovalRequest.findUniqueOrThrow({ where: { id: row.id } });
    expect(saved.status).toBe(revokeFirst ? 'PENDING_APPROVAL' : 'APPROVED');
    expect(await db.auditLog.count({ where: { tenantId, entityId: row.id, action: 'OFFICE_APPROVAL_APPROVED' } }))
      .toBe(revokeFirst ? 0 : 1);
    expect((await get(delegate, inbox)).status).toBe(403);
  });
  it.each(['HITAM', 'INFAZ', 'MUVEKKILE_IADE', 'ACIZ', 'BATAK', 'MAHSUP', 'TEMLIK', 'UNKNOWN', null])(
    'eski CHANGE_STATUS mali veya geçersiz durumla devir kapsamına girmez (%s)', async status => {
      const { owner, delegate, tenantId, requester, caseId } = await fixture();
      await delegateTo(owner, delegate);
      const req = await approvals.createPendingRequest({
        tenantId, requesterUserId: requester, targetType: 'LegalCase', targetRef: caseId,
        actionCode: change, savedIntent: { status }, idempotencyKey: randomUUID(),
      });
      expect(req).toMatchObject({ independentApproverCount: 1 });
      expect((await get(delegate, inbox)).body.data).toEqual([]);
      expect((await get(delegate, detail(req.id))).status).toBe(404);
      expect((await approve(delegate, req.id)).status).toBe(403);
      expect((await db.officeApprovalRequest.findUniqueOrThrow({ where: { id: req.id } })).status).toBe('PENDING_APPROVAL');
      expect(await db.caseStatusHistory.count({ where: { caseId } })).toBe(0);
    },
  );

  it('niyet bağı bozulmuş devir listeye ve detaya alınmaz', async () => {
    const { owner, delegate, pending } = await fixture();
    await delegateTo(owner, delegate);
    const req = await pending();
    await db.officeApprovalRequest.update({ where: { id: req.id }, data: { savedIntent: { status: 'DERKENAR' } } });
    expect((await get(delegate, inbox)).body.data).toEqual([]);
    expect((await get(delegate, detail(req.id))).status).toBe(404);
    expect((await approve(delegate, req.id)).status).toBe(403);
  });
});
