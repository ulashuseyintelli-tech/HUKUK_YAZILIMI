import { INestApplication } from '@nestjs/common';
import { LawyerRank, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { buildScopeApp, scopeHttp } from '../../../../test/p3-scope-world';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { FinancialCaseCloseApprovalService } from '../../case-status/financial-case-close-approval.service';
import { ExpenseSendApprovalService } from '../../client-notification/expense-send-approval.service';
import { OfficeApprovalModule } from '../office-approval.module';
import { OfficeApprovalService } from '../office-approval.service';
import { syntheticTckn } from './synthetic-tckn.fixture';
import { appointFinanceManager, appointSecondFinanceApprover, grantClientFinance } from '../../../../test/finance-access';

/**
 * FINAL R03 / K-EK-03 (owner kararı 1) — tek avukatlı büroda masraf e-postası ve mali kapanış kilidi SÜRER; öz-onay istisnası
 * yoktur. Bekleyen iş nedenini makine okunur kodla taşır (`NO_SECOND_FINANCE_APPROVER`; metni office-approval-blocked-reason.ts).
 * Owner kararı 27.12.2026, soru 51-B: mali talepte neden artık "ikinci mali yetkili yok"tur; ikinci avukat ayrıca bu hakla atanmalıdır.
 * Tek ve iki kişilik büro AYRI vakalarla sabitlenir. Talepler gerçek üreticilerle açılır; kimlik numaraları sentetiktir.
 */
const dbUrl = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !dbUrl) throw new Error('K-EK-03 büro büyüklüğü testi CI ortamında TEST_DATABASE_URL ister.');
const describeDb = dbUrl ? describe : describe.skip;

const DECISIONS: Array<[string, Record<string, unknown>]> = [
  ['approve', {}],
  ['reject', { note: 'Eksik belge' }],
  ['request-revision', { note: 'Düzeltin' }],
  ['approve-with-changes', { replacementSavedIntent: { status: 'ACIZ' } }],
];
type Work = {
  /** İşi gerçek üreticiyle başlatır (yinelenirse aynı talep); bekleyen onay talebinin kimliği. */
  start(actor: string): Promise<string>;
  /** İşin dış sonucu oluştu mu: e-posta gönderime açıldı / dosya kapandı. */
  done(actor: string): Promise<boolean>;
};

describeDb('K-EK-03 — tek ve iki kişilik büroda bağımsız onay (gerçek HTTP + PostgreSQL)', () => {
  jest.setTimeout(180_000);
  let db: PrismaClient;
  let app: INestApplication;
  let approvals: OfficeApprovalService;
  let sending: ExpenseSendApprovalService;
  let closing: FinancialCaseCloseApprovalService;
  const tenants: string[] = [];
  const http = scopeHttp(() => app);
  const detail = async (actor: string, id: string) => (await http.get(actor, '/office-approvals/' + id)).body.data;
  const listed = async (actor: string, list: 'inbox' | 'mine', id: string) =>
    ((await http.get(actor, '/office-approvals/' + list)).body.data as Array<{ id: string }>).find((row) => row.id === id);

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: dbUrl } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [OfficeApprovalModule]);
    approvals = app.get(OfficeApprovalService);
    const prisma = db as unknown as PrismaService;
    sending = new ExpenseSendApprovalService(prisma, approvals, new AuditService(prisma));
    closing = new FinancialCaseCloseApprovalService(prisma, approvals);
  });

  afterAll(async () => {
    await app?.close();
    const where = { tenantId: { in: tenants } };
    await db.permissionGrant.deleteMany({ where });
    await db.officeApprovalRequest.deleteMany({ where });
    await db.auditLog.deleteMany({ where });
    await db.expenseRequest.deleteMany({ where });
    await db.caseLawyer.deleteMany({ where: { case: where } });
    await db.case.deleteMany({ where });
    await db.client.deleteMany({ where });
    await db.lawyer.deleteMany({ where });
    await db.user.deleteMany({ where });
    await db.office.deleteMany({ where });
    await db.tenant.deleteMany({ where: { id: { in: tenants } } });
    await db.$disconnect();
  });

  async function office() {
    const tenantId = 'test-kek03-' + randomUUID();
    tenants.push(tenantId);
    await db.tenant.create({ data: { id: tenantId, name: tenantId, slug: tenantId } });
    const { id: officeId } = await db.office.create({ data: { tenantId, name: 'Sentetik' } });
    const { id: clientId } = await db.client.create({
      data: { tenantId, type: 'INDIVIDUAL', displayName: 'Sentetik', email: 'alici@example.test' },
    });
    const { id: caseId } = await db.case.create({ data: { tenantId, fileNumber: tenantId, type: 'GENERAL_EXECUTION', clientId } });
    await db.caseClient.create({ data: { caseId, clientId } });
    const account = async () => (await db.user.create({
      data: { tenantId, name: 'Test', surname: 'KEK03', email: randomUUID() + '@example.test' },
    })).id;
    const card = async (data: { userId?: string; tckn?: string; lawyerRank: LawyerRank }) => {
      const { id } = await db.lawyer.create({ data: { tenantId, officeId, name: 'Test', surname: 'KEK03', ...data } });
      await db.caseLawyer.create({ data: { caseId, lawyerId: id } });
      return id;
    };
    /** Soru 17-B: hesap bu müvekkilde mali izinlidir; kilidin nedeni görme izni değildir. */
    const see = (userId: string) => grantClientFinance(db, tenantId, userId, clientId);
    /** Soru 51-B: mali yetki sahibi, ikinci mali yetkiliyi atar. */
    const appoint = async (manager: string, second: string | null) => {
      await appointFinanceManager(db, tenantId, manager);
      await appointSecondFinanceApprover(db, tenantId, second);
    };
    const partner = async (person: number) => {
      const userId = await account();
      await card({ userId, tckn: syntheticTckn(person), lawyerRank: 'PARTNER' });
      await see(userId);
      return userId;
    };

    let expenseId: string | undefined;
    const prepare = async (actor: string) => {
      expenseId ??= (await db.expenseRequest.create({ data: {
        tenantId, caseId, clientId, createdById: actor, totalAmount: 100,
        requestItems: { create: { itemCode: 'TEBLIGAT', label: 'Tebligat gideri', suggestedAmount: 100, finalAmount: 100, sortOrder: 0 } },
      } })).id;
      return sending.prepare(tenantId, actor, expenseId, { clientId, caseId, subject: 'Masraf', body: 'Tebligat gideri' });
    };
    const works: Record<string, Work> = {
      'masraf e-postası': {
        start: async (actor) => {
          const result = await prepare(actor);
          if (result.allowed) throw new Error('Onaysız gönderim açıldı.');
          expect(result.outcome).toMatchObject({ success: false, approvalRequired: true, approvalStatus: 'PENDING_APPROVAL' });
          return result.outcome.approvalRequestId;
        },
        done: async (actor) => (await prepare(actor)).allowed,
      },
      'mali kapanış': {
        start: async (actor) => {
          const envelope = await closing.requestApproval({ tenantId, caseId, actorUserId: actor, status: 'HITAM' });
          expect(envelope).toMatchObject({ outcome: 'APPROVAL_REQUIRED', approval: { status: 'PENDING_APPROVAL' } });
          return envelope.approval!.requestId;
        },
        done: async () => (await db.case.findUniqueOrThrow({ where: { id: caseId } })).caseStatus === 'HITAM',
      },
    };
    return { tenantId, caseId, account, card, partner, works, see, appoint };
  }
  const WORKS = ['masraf e-postası', 'mali kapanış'];
  const state = async (tenantId: string, id: string) => ({
    row: await db.officeApprovalRequest.findUniqueOrThrow({ where: { id } }),
    audits: await db.auditLog.count({ where: { tenantId } }),
  });
  const closed = { independentApproverCount: 0, blockedReason: 'NO_SECOND_FINANCE_APPROVER', canDecide: false };

  it.each(WORKS)('TEK KİŞİLİK BÜRO — %s: kilit sürer; aynı kişi hiçbir hesabından karar veremez, neden her okumada yazar', async (work) => {
    const { tenantId, partner, works, appoint } = await office();
    const owner = await partner(1);
    const secondAccount = await partner(1);
    await appoint(owner, secondAccount); // aynı kişinin ikinci hesabına yazılan hak, ayrı kişi kanıtı olmadığı için yok sayılır
    const id = await works[work].start(owner);

    for (const row of [await detail(owner, id), await listed(owner, 'mine', id)]) expect(row).toMatchObject({ ...closed, canCancel: true });
    for (const row of [await detail(secondAccount, id), await listed(secondAccount, 'inbox', id)]) {
      expect(row).toMatchObject({ ...closed, canCancel: false });
    }
    const before = await state(tenantId, id);
    for (const actor of [owner, secondAccount]) {
      for (const [path, body] of DECISIONS) {
        const response = await http.post(actor, `/office-approvals/${id}/${path}`, body);
        expect([path, response.status, response.body.code]).toEqual([path, 400, 'SELF_APPROVAL_FORBIDDEN']);
      }
    }
    expect(await state(tenantId, id)).toEqual(before);
    expect(before.row.status).toBe('PENDING_APPROVAL');
    expect(await works[work].done(owner)).toBe(false);
    // Kilit çıkışsız değildir: talep sahibi geri çekebilir.
    expect((await http.post(owner, `/office-approvals/${id}/cancel`)).status).toBe(201);
    expect(await works[work].done(owner)).toBe(false);
  });

  it.each(WORKS)('İKİ KİŞİLİK BÜRO — %s: ikinci onaycı karar verir, talep eden yine veremez; kapalı nedeni yazılmaz', async (work) => {
    const { partner, works, appoint } = await office();
    const owner = await partner(1);
    const second = await partner(2);
    await appoint(owner, second);
    const id = await works[work].start(owner);

    expect(await detail(second, id)).toMatchObject({ independentApproverCount: 1, canDecide: true });
    expect(await detail(owner, id)).toMatchObject({ independentApproverCount: 1, canDecide: false, canCancel: true });
    for (const row of [await listed(second, 'inbox', id), await listed(owner, 'mine', id)]) {
      expect(row).toMatchObject({ independentApproverCount: 1 });
      expect(row).not.toHaveProperty('blockedReason');
    }
    const own = await http.post(owner, `/office-approvals/${id}/approve`);
    expect([own.status, own.body.code]).toEqual([400, 'SELF_APPROVAL_FORBIDDEN']);
    expect(await works[work].done(owner)).toBe(false);

    expect((await http.post(second, `/office-approvals/${id}/approve`)).status).toBe(201);
    expect(await works[work].done(owner)).toBe(true);
  });

  it.each(WORKS)('ekrandaki çözüm — %s: ikinci avukatın kartına onay yetkisi, TCKN, giriş hesabı ve ikinci mali yetki (soru 51-B) verilince AYNI talep karara açılır', async (work) => {
    const { partner, account, card, works, see, appoint } = await office();
    const owner = await partner(1);
    await appoint(owner, null);
    const cardId = await card({ lawyerRank: 'LAWYER' });
    const id = await works[work].start(owner);
    // Adımlardan biri eksikken talep kapalı kalır.
    const steps = [{ canApproveOfficeActions: true }, { tckn: syntheticTckn(2) }, { userId: await account() }];
    for (const step of steps) {
      expect(await detail(owner, id)).toMatchObject(closed);
      await db.lawyer.update({ where: { id: cardId }, data: step });
    }
    const second = steps[2].userId!;
    await see(second);
    expect(await detail(second, id)).toMatchObject(closed); // kart tamam, ikinci mali yetki henüz verilmedi
    await appoint(owner, second);
    expect(await detail(second, id)).toMatchObject({ independentApproverCount: 1, canDecide: true });
    expect(await detail(second, id)).not.toHaveProperty('blockedReason');
    expect(await works[work].start(owner)).toBe(id);
    expect((await http.post(second, `/office-approvals/${id}/approve`)).status).toBe(201);
    expect(await works[work].done(owner)).toBe(true);
  });

  it('ikinci mali yetkili yokken mali bildirimde ve ödemede aynı neden yazılır (soru 51-B); R06 / S34: müvekkile ödemede tek avukat kendi talebini onaylayamaz, neden yazılır ve talep bekler', async () => {
    const { tenantId, caseId, partner, appoint } = await office();
    const owner = await partner(1);
    await appoint(owner, null);
    for (const [actionCode, targetType] of [
      ['CLIENT_FINANCIAL_DISCLOSURE_APPROVE', 'CLIENT_FINANCIAL_DISCLOSURE_VERSION'], ['CLIENT_PAYOUT_POST', 'CLIENT_PAYOUT_REQUEST'],
    ]) {
      const request = await approvals.createPendingRequest({
        tenantId, requesterUserId: owner, actionCode, targetType, targetRef: 'sentetik', savedIntent: { caseId }, idempotencyKey: randomUUID(),
      });
      for (const source of [request, await detail(owner, request.id)]) {
        expect([actionCode, source]).toEqual([actionCode, expect.objectContaining({ independentApproverCount: 0 })]);
        expect((source as { blockedReason?: string }).blockedReason).toBe('NO_SECOND_FINANCE_APPROVER');
      }
      if (actionCode !== 'CLIENT_PAYOUT_POST') continue;
      const own = await http.post(owner, `/office-approvals/${request.id}/approve`);
      expect([own.status, own.body.code]).toEqual([400, 'SELF_APPROVAL_FORBIDDEN']);
      const second = await partner(2);
      await appoint(owner, second);
      expect((await detail(second, request.id)).canDecide).toBe(true);
      expect((await http.post(second, `/office-approvals/${request.id}/approve`)).status).toBe(201);
    }
  });
});
