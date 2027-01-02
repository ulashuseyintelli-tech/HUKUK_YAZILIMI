import { INestApplication } from '@nestjs/common';
import { LawyerRank, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { buildScopeApp, expectHiddenResponse, scopeHttp } from '../../../../test/p3-scope-world';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { OfficeApprovalModule } from '../office-approval.module';
import { OfficeApprovalService } from '../office-approval.service';
import { syntheticTckn } from './synthetic-tckn.fixture';
import { appointFinanceManager, appointSecondFinanceApprover, grantClientFinance } from '../../../../test/finance-access';

/**
 * FINAL R03 / K-EK-11 (S04-B1) — onay ve devir retleri makine okunur neden kodu taşır.
 *
 * Ölçülen eksik: devir yok / süresi dolmuş / geri alınmış üç durum aynı kodsuz 403 ile dönüyordu; durum çakışması (409)
 * kodsuzdu; öz-onay kodu yalnız iletinin önekindeydi. Durum ve ileti öneki DEĞİŞMEZ; yalnız `code` eklenir.
 * Bulunamayan talep kod TAŞIMAZ: gizli kaydın depo genelindeki üç alanlı 404 yanıtıyla birebir aynıdır.
 * Gerçek HTTP + PostgreSQL. Kimlik numaraları sentetiktir.
 */
const dbUrl = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !dbUrl) throw new Error('S04-B1 neden kodu testi CI ortamında TEST_DATABASE_URL ister.');
const describeDb = dbUrl ? describe : describe.skip;

const HOUR = 3_600_000;
const DELEGATIONS = '/approval-delegations';
const REQUESTS = '/office-approvals';
const DECISIONS: Array<[string, Record<string, unknown>]> = [
  ['approve', {}],
  ['reject', { note: 'Eksik belge' }],
  ['request-revision', { note: 'Düzeltin' }],
  ['approve-with-changes', { replacementSavedIntent: { status: 'ACIZ' } }],
];

describeDb('S04-B1 — onay ve devir retlerinin neden kodları (gerçek HTTP + PostgreSQL)', () => {
  jest.setTimeout(180_000);
  let db: PrismaClient;
  let app: INestApplication;
  let approvals: OfficeApprovalService;
  const tenants: string[] = [];
  const http = scopeHttp(() => app);

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: dbUrl } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [OfficeApprovalModule]);
    approvals = app.get(OfficeApprovalService);
  });

  afterAll(async () => {
    await app?.close();
    const where = { tenantId: { in: tenants } };
    await db.approvalDelegation.deleteMany({ where });
    await db.permissionGrant.deleteMany({ where });
    await db.officeApprovalRequest.deleteMany({ where });
    await db.auditLog.deleteMany({ where });
    await db.expenseRequest.deleteMany({ where });
    await db.collectionDisposition.deleteMany({ where });
    await db.collection.deleteMany({ where });
    await db.caseClient.deleteMany({ where: { case: where } });
    await db.caseLawyer.deleteMany({ where: { case: where } });
    await db.case.deleteMany({ where });
    await db.client.deleteMany({ where });
    await db.lawyer.deleteMany({ where });
    await db.staffMember.deleteMany({ where });
    await db.user.deleteMany({ where });
    await db.office.deleteMany({ where });
    await db.tenant.deleteMany({ where: { id: { in: tenants } } });
    await db.$disconnect();
  });

  async function office() {
    const tenantId = 'test-s04b1-' + randomUUID();
    tenants.push(tenantId);
    await db.tenant.create({ data: { id: tenantId, name: tenantId, slug: tenantId } });
    const { id: officeId } = await db.office.create({ data: { tenantId, name: 'Sentetik' } });
    const { id: caseId } = await db.case.create({ data: { tenantId, fileNumber: tenantId, type: 'GENERAL_EXECUTION' } });
    const { id: clientId } = await db.client.create({ data: { tenantId, type: 'INDIVIDUAL', displayName: 'Sentetik' } });
    const { id: caseClientId } = await db.caseClient.create({ data: { caseId, clientId } });
    const user = async () => (await db.user.create({
      data: { tenantId, name: 'Test', surname: 'S04', email: randomUUID() + '@example.test' },
    })).id;
    const lawyer = async (person: number, rank: LawyerRank = 'LAWYER') => {
      const id = await user();
      const card = await db.lawyer.create({
        data: { tenantId, officeId, userId: id, name: 'Test', surname: 'S04', lawyerRank: rank, tckn: syntheticTckn(person) },
      });
      await db.caseLawyer.create({ data: { caseId, lawyerId: card.id } });
      return id;
    };
    const owner = await lawyer(1, 'PARTNER');
    const delegate = await lawyer(2);
    const requester = await lawyer(3);
    // Soru 17-B: üç kişi de bu müvekkilde mali izinlidir. Soru 51-B: ortak ile delege mali yetkilidir; ret kendi nedeninden gelir.
    for (const userId of [owner, delegate, requester]) await grantClientFinance(db, tenantId, userId, clientId);
    await appointFinanceManager(db, tenantId, owner);
    await appointSecondFinanceApprover(db, tenantId, delegate);
    /** Mali hedef türlerinin gerçek satırları: hedefi bulunamayan mali talep herkese kapalıdır. */
    const target = async (targetType: string, status = 'HELD_PENDING_DISTRIBUTION') => {
      if (!targetType.startsWith('COLLECTION')) return caseId;
      const collection = await db.collection.create({ data: { tenantId, caseId, amount: 1000, currency: 'TRY', type: 'TAHSILAT', date: new Date('2026-03-01T09:30:00Z'), status: 'CONFIRMED', idempotencyKey: randomUUID() } });
      if (targetType === 'COLLECTION') return collection.id;
      return (await db.collectionDisposition.create({ data: {
        tenantId, caseId, collectionId: collection.id, beneficiaryScope: 'SINGLE_CASE_CLIENT', caseClientId, status, totalAmount: 1000, currency: 'TRY',
      } as never })).id;
    };
    const open = (over: Record<string, unknown> = {}) => approvals.createPendingRequest({
      tenantId, requesterUserId: requester, actionCode: 'CHANGE_STATUS', targetType: 'LegalCase', targetRef: caseId,
      savedIntent: { status: 'ISLEMDE', caseId }, idempotencyKey: randomUUID(), ...over,
    });
    return { tenantId, officeId, caseId, clientId, user, lawyer, owner, delegate, requester, open, target };
  }

  const period = (from: number, to: number) => ({
    startsAt: new Date(Date.now() + from).toISOString(), endsAt: new Date(Date.now() + to).toISOString(),
  });
  const grant = (delegateUserId: string, over: Record<string, unknown> = {}) => ({
    delegateUserId, actionCodes: ['CHANGE_STATUS'], ...period(-60_000, HOUR), ...over,
  });
  const decide = (actor: string, id: string, path = 'approve', body: Record<string, unknown> = {}) =>
    http.post(actor, `${REQUESTS}/${id}/${path}`, body);
  const refusal = (response: { status: number; body: { code?: unknown } }) => [response.status, response.body.code];
  /** Ret talebi ve denetim izini değiştirmez. */
  const state = async (tenantId: string, id: string) => ({
    row: await db.officeApprovalRequest.findUniqueOrThrow({ where: { id } }),
    audits: await db.auditLog.count({ where: { tenantId } }),
  });

  it('devir yok, başlamamış, süresi dolmuş, geri alınmış ve bu talebe uymayan devir AYRI kodla döner; durum 403, talep değişmez', async () => {
    const { tenantId, owner, delegate, lawyer, open } = await office();
    const request = await open();
    const expectRefusal = async (id: string, code: string, text: RegExp) => {
      const before = await state(tenantId, id);
      for (const [path, body] of DECISIONS) {
        const response = await decide(delegate, id, path, body);
        expect([path, ...refusal(response)]).toEqual([path, 403, code]);
        expect(response.body.message).toMatch(/^Onay yetkisi yok/);
        expect(response.body.message).toMatch(text);
      }
      expect(await state(tenantId, id)).toEqual(before);
    };

    await expectRefusal(request.id, 'OFFICE_APPROVAL_NOT_ELIGIBLE', /PARTNER veya yetkilendirilmiş avukat/);

    const planned = await http.post(owner, DELEGATIONS, grant(delegate, period(HOUR, 2 * HOUR)));
    expect(planned.status).toBe(201);
    await expectRefusal(request.id, 'APPROVAL_DELEGATION_NOT_STARTED', /henüz başlamadı/);

    await db.approvalDelegation.update({
      where: { id: planned.body.data.id }, data: { startsAt: new Date(Date.now() - 2 * HOUR), endsAt: new Date(Date.now() - 1000) },
    });
    await expectRefusal(request.id, 'APPROVAL_DELEGATION_EXPIRED', /süresi doldu/);

    const active = await http.post(owner, DELEGATIONS, grant(delegate));
    expect(active.status).toBe(201);
    // Devreden ile aynı kişinin açtığı talepte devir yürürlüktedir ama kullanılamaz.
    const own = await open({ requesterUserId: await lawyer(1) });
    await expectRefusal(own.id, 'APPROVAL_DELEGATION_NOT_APPLICABLE', /bu talepte kullanılamaz/);

    expect((await http.post(owner, `${DELEGATIONS}/${active.body.data.id}/revoke`)).status).toBe(201);
    await expectRefusal(request.id, 'APPROVAL_DELEGATION_REVOKED', /geri alındı/);

    // Yeni devirle aynı talep karara açılır; süreli devir içerik değiştirmeye yetmez (kendi kodu).
    expect((await http.post(owner, DELEGATIONS, grant(delegate))).status).toBe(201);
    expect(refusal(await decide(delegate, request.id, 'approve-with-changes', { replacementSavedIntent: { status: 'ACIZ' } })))
      .toEqual([403, 'APPROVAL_DELEGATION_CHANGES_NOT_ALLOWED']);
    expect((await decide(delegate, request.id)).status).toBe(201);
  });

  it('öz-onay, yetkisizlik, talep sahibi olmama ve karar verilmiş talep kendi koduyla döner', async () => {
    const { tenantId, caseId, clientId, owner, delegate, requester, open } = await office();
    const request = await open();
    const own = await open({ requesterUserId: owner });
    for (const [path, body] of DECISIONS) {
      const response = await decide(owner, own.id, path, body);
      expect([path, ...refusal(response)]).toEqual([path, 400, 'SELF_APPROVAL_FORBIDDEN']);
      expect(response.body.message).toMatch(/^SELF_APPROVAL_FORBIDDEN: /);
    }
    const expense = await db.expenseRequest.create({ data: { tenantId, caseId, clientId, createdById: owner, totalAmount: 1 } });
    const send = await open({ actionCode: 'EXPENSE_REQUEST_SEND', targetType: 'ExpenseRequest', targetRef: expense.id });
    expect(refusal(await decide(owner, send.id))).toEqual([400, 'SELF_APPROVAL_FORBIDDEN']);

    const payout = await open({ actionCode: 'CLIENT_PAYOUT_POST', targetType: 'CLIENT_PAYOUT_REQUEST' });
    for (const id of [request.id, payout.id]) {
      expect(refusal(await decide(delegate, id))).toEqual([403, 'OFFICE_APPROVAL_NOT_ELIGIBLE']);
    }
    expect(refusal(await http.get(delegate, REQUESTS + '/inbox'))).toEqual([403, 'OFFICE_APPROVAL_NOT_ELIGIBLE']);
    expect(refusal(await decide(owner, request.id, 'cancel'))).toEqual([403, 'OFFICE_APPROVAL_NOT_REQUESTER']);
    expect(refusal(await http.get(owner, REQUESTS + '/inbox?status=YOK'))).toEqual([400, 'OFFICE_APPROVAL_STATUS_FILTER_INVALID']);

    expect((await decide(owner, request.id)).status).toBe(201);
    const decided = await state(tenantId, request.id);
    for (const [path, body] of DECISIONS) {
      expect([path, ...refusal(await decide(owner, request.id, path, body))]).toEqual([path, 409, 'OFFICE_APPROVAL_STATUS_CONFLICT']);
    }
    expect(refusal(await decide(requester, request.id, 'cancel'))).toEqual([409, 'OFFICE_APPROVAL_STATUS_CONFLICT']);
    expect(await state(tenantId, request.id)).toEqual(decided);
  });

  it('eşzamanlı iki karardan biri uygulanır, öteki kodlu 409 alır', async () => {
    const { lawyer, owner, open } = await office();
    const second = await lawyer(4, 'PARTNER');
    const request = await open();
    const results = await Promise.all([decide(owner, request.id), decide(second, request.id)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(['OFFICE_APPROVAL_STATUS_CONFLICT', 'OFFICE_APPROVAL_CONCURRENT_CHANGE'])
      .toContain(results.find((r) => r.status === 409)?.body.code);
  });

  it('değiştirilerek onaylanamayan tür ve hedefi artık uygun olmayan talep kendi koduyla döner; karar yazılmaz', async () => {
    const { tenantId, owner, open, target } = await office();
    const kinds: Array<[string, string]> = [
      ['CLIENT_PAYOUT_POST', 'CLIENT_PAYOUT_REQUEST'], ['FINANCIAL_CASE_CLOSE', 'LegalCase'], ['COLLECTION_VOID', 'COLLECTION'],
      ['COLLECTION_DISPOSITION_POST', 'COLLECTION_DISPOSITION'], ['CLAIM_ITEM_HIGH_IMPACT_CHANGE', 'CLAIM_ITEM_CASE'],
    ];
    for (const [actionCode, targetType] of kinds) {
      const request = await open({ actionCode, targetType, targetRef: await target(targetType) });
      const before = await state(tenantId, request.id);
      expect([actionCode, ...refusal(await decide(owner, request.id, 'approve-with-changes', { replacementSavedIntent: { a: 1 } }))])
        .toEqual([actionCode, 400, 'OFFICE_APPROVAL_CHANGES_NOT_SUPPORTED']);
      expect(await state(tenantId, request.id)).toEqual(before);
    }
    const unfit = await open({ actionCode: 'COLLECTION_DISPOSITION_POST', targetType: 'COLLECTION_DISPOSITION', targetRef: await target('COLLECTION_DISPOSITION') });
    const before = await state(tenantId, unfit.id);
    for (const [path, body] of DECISIONS.slice(0, 3)) {
      expect([path, ...refusal(await decide(owner, unfit.id, path, body))]).toEqual([path, 409, 'OFFICE_APPROVAL_TARGET_CONFLICT']);
    }
    expect(await state(tenantId, unfit.id)).toEqual(before);
    // Soru 17-B: hedefi hiç bulunamayan mali talebin müvekkili bilinmez; onaycıya var olmayan taleple aynı 404 döner.
    const orphan = await open({ actionCode: 'COLLECTION_DISPOSITION_POST', targetType: 'COLLECTION_DISPOSITION', targetRef: 'yok-' + randomUUID() });
    const untouched = await state(tenantId, orphan.id);
    for (const [path, body] of DECISIONS.slice(0, 3)) expect([path, ...refusal(await decide(owner, orphan.id, path, body))]).toEqual([path, 404, undefined]);
    expect(await state(tenantId, orphan.id)).toEqual(untouched);
  });

  it('başka büronun talebi, ilgisiz kişinin açtığı ayrıntı ve var olmayan talep depo genelindeki üç alanlı 404 yanıtını alır (kod yok, varlık sızmaz)', async () => {
    const { delegate, open } = await office();
    const other = await office();
    const request = await open();
    const missing = () => 'yok-' + randomUUID();
    const hidden = { statusCode: 404, message: 'Onay talebi bulunamadı.', error: 'Not Found' };
    for (const [path, body] of [...DECISIONS, ['cancel', {}] as [string, Record<string, unknown>]]) {
      for (const id of [request.id, missing()]) expectHiddenResponse(await decide(other.owner, id, path, body), hidden, [request.id]);
    }
    for (const [actor, id] of [[other.owner, request.id], [delegate, request.id], [delegate, missing()]]) {
      expectHiddenResponse(await http.get(actor, `${REQUESTS}/${id}`), hidden, [request.id]);
    }
  });

  it('devir oluşturma, listeleme ve geri alma retleri nedeni ayırt eder; hiçbir devir yazılmaz', async () => {
    const { tenantId, officeId, owner, delegate, lawyer, user } = await office();
    const other = await office();
    const alias = await lawyer(1);
    const cardless = await user();
    const staff = await user();
    await db.staffMember.create({ data: { tenantId, officeId, userId: staff, firstName: 'Test', lastName: 'S04', staffType: 'SEKRETER', tckn: syntheticTckn(5) } });
    const create = (actor: string, body: Record<string, unknown>) => http.post(actor, DELEGATIONS, body);

    expect(refusal(await http.get(cardless, DELEGATIONS))).toEqual([403, 'APPROVAL_DELEGATION_ACTOR_NOT_ELIGIBLE']);
    expect(refusal(await http.get(delegate, DELEGATIONS + '/candidates'))).toEqual([403, 'APPROVAL_DELEGATION_ACTOR_NOT_ELIGIBLE']);
    expect(refusal(await create(delegate, grant(owner)))).toEqual([403, 'APPROVAL_DELEGATION_ACTOR_NOT_ELIGIBLE']);
    for (const target of [cardless, staff]) {
      expect(refusal(await create(owner, grant(target)))).toEqual([403, 'APPROVAL_DELEGATION_DELEGATE_NOT_ELIGIBLE']);
    }
    for (const target of [owner, alias]) expect(refusal(await create(owner, grant(target)))).toEqual([403, 'APPROVAL_DELEGATION_TO_SELF']);
    // Başka büronun avukatı ile var olmayan kişi aynı yanıtı alır.
    const foreign = await create(owner, grant(other.delegate));
    const missing = await create(owner, grant('yok-' + randomUUID()));
    expect(refusal(foreign)).toEqual([404, 'APPROVAL_DELEGATION_DELEGATE_NOT_FOUND']);
    expect(missing.body).toEqual(foreign.body);
    expect(refusal(await create(owner, grant(delegate, period(-2 * HOUR, -HOUR))))).toEqual([400, 'APPROVAL_DELEGATION_PERIOD_PAST']);
    expect(refusal(await create(owner, grant(delegate, period(HOUR, -HOUR))))).toEqual([400, 'APPROVAL_DELEGATION_PERIOD_INVALID']);
    expect(await db.approvalDelegation.count({ where: { tenantId } })).toBe(0);

    const active = await create(owner, grant(delegate));
    expect(active.status).toBe(201);
    expect(refusal(await create(owner, grant(delegate)))).toEqual([409, 'APPROVAL_DELEGATION_OVERLAP']);
    const revoke = (actor: string, id: string) => http.post(actor, `${DELEGATIONS}/${id}/revoke`);
    expect(refusal(await revoke(delegate, active.body.data.id))).toEqual([403, 'APPROVAL_DELEGATION_NOT_OWNER']);
    const foreignRevoke = await revoke(other.owner, active.body.data.id);
    expect(refusal(foreignRevoke)).toEqual([404, 'APPROVAL_DELEGATION_NOT_FOUND']);
    expect((await revoke(other.owner, 'yok-' + randomUUID())).body).toEqual(foreignRevoke.body);
    expect(await db.approvalDelegation.findMany({ where: { tenantId } })).toEqual([
      expect.objectContaining({ id: active.body.data.id, revokedAt: null }),
    ]);
  });
});
