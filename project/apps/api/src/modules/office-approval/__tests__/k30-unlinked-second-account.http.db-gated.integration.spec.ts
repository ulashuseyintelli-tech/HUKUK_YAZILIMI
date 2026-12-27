// Modül grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { buildScopeApp, scopeFlag, scopeHttp } from '../../../../test/p3-scope-world';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { APPROVAL_IDENTITY_PROOF_FLAG } from '../../../common/approval-identity';
import { ExpenseRequestModule } from '../../expense-request/expense-request.module';
import { ClientModule } from '../../client/client.module';
import { TaskModule } from '../../task/task.module';
import { OfficeApprovalModule } from '../office-approval.module';
import { OfficeApprovalService } from '../office-approval.service';
import { syntheticTckn } from './synthetic-tckn.fixture';
import { appointFinanceManager, appointSecondFinanceApprover, grantClientFinance } from '../../../../test/finance-access';

/**
 * K-30 / R06 S34, B2 — AYNI KİŞİNİN KARTSIZ İKİNCİ HESABI hiçbir çift onaylı yolda kendi işini onaylayamaz.
 *
 * Kişi kartı bağlı olmayan hesapta kişi eşitliği kurulamaz. FINAL R03'te masraf dağıtım kararı ve görev kontrolünde bilinen
 * sınır olarak kalmıştı; talimat tercihiyle (26.12.2026) kapandı. Genel onay motoru, masraf dağıtım kararı, görev kontrolü ve
 * hukuki saklamanın kaldırılması iki tarafın da kanıtlı kişi olmasını ister (403), ayar kapalıyken de. Kart bağlanınca
 * bekleyen iş karara açılır ve öz-onay yasağı çalışır. Mali bildirim: f02a F1 / G5. Kimlik numaraları sentetiktir.
 */
const dbUrl = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !dbUrl) throw new Error('K-30 sınır testi CI ortamında TEST_DATABASE_URL ister.');
const describeDb = dbUrl ? describe : describe.skip;

describeDb('K-30 — aynı kişinin kartsız ikinci hesabı (gerçek HTTP + PostgreSQL)', () => {
  jest.setTimeout(180_000);
  let db: PrismaClient;
  let app: INestApplication;
  const tenants: string[] = [];
  const http = scopeHttp(() => app);

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: dbUrl } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [ExpenseRequestModule, TaskModule, OfficeApprovalModule, ClientModule]);
  });

  afterAll(async () => {
    await app?.close();
    const where = { tenantId: { in: tenants } };
    await db.permissionGrant.deleteMany({ where });
    await db.officeApprovalRequest.deleteMany({ where });
    await db.taskHistoryEvent.deleteMany({ where });
    await db.task.deleteMany({ where });
    await db.auditLog.deleteMany({ where });
    await db.expenseRequest.deleteMany({ where });
    await db.caseLawyer.deleteMany({ where: { case: where } });
    await db.caseClient.deleteMany({ where: { case: where } });
    await db.case.deleteMany({ where });
    await db.clientLegalHold.deleteMany({ where });
    await db.client.deleteMany({ where });
    await db.lawyer.deleteMany({ where });
    await db.staffMember.deleteMany({ where });
    await db.user.deleteMany({ where });
    await db.office.deleteMany({ where });
    await db.tenant.deleteMany({ where: { id: { in: tenants } } });
    await db.$disconnect();
  });

  /** `owner` ve `second` AYNI kişidir (kişi 1); `second` kartsızdır, `link()` aynı kimlikle kart bağlar. `other` farklı kişidir. */
  async function office() {
    const tenantId = 'test-k30-' + randomUUID();
    tenants.push(tenantId);
    await db.tenant.create({ data: { id: tenantId, name: tenantId, slug: tenantId } });
    const { id: officeId } = await db.office.create({ data: { tenantId, name: 'Sentetik' } });
    const { id: clientId } = await db.client.create({ data: { tenantId, type: 'INDIVIDUAL', displayName: 'Sentetik' } });
    const { id: caseId } = await db.case.create({ data: { tenantId, fileNumber: tenantId, type: 'GENERAL_EXECUTION', clientId } });
    const account = async (role: 'ADMIN' | 'USER') => (await db.user.create({
      data: { tenantId, name: 'Test', surname: 'K30', email: randomUUID() + '@example.test', role },
    })).id;
    const partner = async (person: number) => {
      const userId = await account('ADMIN');
      const lawyer = await db.lawyer.create({
        data: { tenantId, officeId, userId, name: 'Test', surname: 'K30', tckn: syntheticTckn(person), lawyerRank: 'PARTNER' },
      });
      await db.caseLawyer.create({ data: { caseId, lawyerId: lawyer.id } });
      return userId;
    };
    const owner = await partner(1);
    const other = await partner(2);
    const second = await account('USER');
    // Soru 17-B: üç hesap da bu müvekkilde mali izinlidir; ret kişi kanıtından gelir. Soru 51-B: iki ayrı kanıtlı kişi mali yetkilidir.
    for (const userId of [owner, other, second]) await grantClientFinance(db, tenantId, userId, clientId);
    await appointFinanceManager(db, tenantId, owner);
    await appointSecondFinanceApprover(db, tenantId, other);
    return {
      tenantId, caseId, clientId, owner, other, second,
      link: () => db.staffMember.create({
        data: { tenantId, userId: second, firstName: 'Test', lastName: 'K30', staffType: 'SEKRETER', tckn: syntheticTckn(1) },
      }),
    };
  }

  describe.each([['KAPALI (bugünkü ayar)', false], ['AÇIK', true]])('kimlik kanıtı zorunluluğu %s', (_label, required) => {
    const flag = scopeFlag(APPROVAL_IDENTITY_PROOF_FLAG);
    beforeAll(() => (required ? flag.on() : flag.off()));
    afterAll(() => flag.restore());

    it('genel onay motoru — sınır YOK: aynı kişi kartsız hesabının talebini onaylayamaz; kart bağlanınca öz-onay yasağı çalışır', async () => {
      const { tenantId, caseId, owner, other, second, link } = await office();
      const { id } = await app.get(OfficeApprovalService).createPendingRequest({
        tenantId, requesterUserId: second, actionCode: 'CHANGE_STATUS', targetType: 'LegalCase', targetRef: caseId,
        savedIntent: { status: 'ACIZ' }, idempotencyKey: randomUUID(),
      });
      const approve = (actor: string) => http.post(actor, `/office-approvals/${id}/approve`);
      for (const actor of [owner, other]) {
        const closed = await approve(actor);
        expect([closed.status, closed.body.code, closed.body.unproven]).toEqual([403, 'APPROVAL_IDENTITY_UNPROVEN', ['REQUESTER']]);
      }
      await link();
      const own = await approve(owner);
      expect([own.status, own.body.code]).toEqual([400, 'SELF_APPROVAL_FORBIDDEN']);
      expect((await db.officeApprovalRequest.findUniqueOrThrow({ where: { id } })).status).toBe('PENDING_APPROVAL');
    });

    it('masraf dağıtım kararı: kartsız hesabın masrafını kimse onaylayamaz ya da reddedemez; kart bağlanınca yalnız başka kişi karar verir', async () => {
      const { tenantId, caseId, clientId, owner, other, second, link } = await office();
      const expense = async () => (await db.expenseRequest.create({
        data: { tenantId, caseId, clientId, createdById: second, totalAmount: 500 },
      })).id;
      const approve = (actor: string, id: string) => http.post(actor, `/expense-requests/${id}/approve`);
      const decision = (id: string) => db.expenseRequest.findUniqueOrThrow({
        where: { id }, select: { expenseApprovalStatus: true, approvedById: true },
      });

      const linked = await expense();
      for (const actor of [owner, other]) {
        for (const closed of [await approve(actor, linked), await http.post(actor, `/expense-requests/${linked}/reject`, { note: 'Sentetik' })]) {
          expect([closed.status, closed.body.code, closed.body.unproven]).toEqual([403, 'APPROVAL_IDENTITY_UNPROVEN', ['REQUESTER']]);
        }
      }
      expect(await decision(linked)).toEqual({ expenseApprovalStatus: 'PENDING_APPROVAL', approvedById: null });

      await link();
      const own = await approve(owner, linked);
      expect([own.status, own.body.code]).toEqual([400, 'SELF_APPROVAL_FORBIDDEN']);
      expect(await decision(linked)).toEqual({ expenseApprovalStatus: 'PENDING_APPROVAL', approvedById: null });
      expect((await approve(other, linked)).status).toBe(201);
    });

    it('görev kontrolü: kartsız hesabın işini kimse kontrol edemez, iş kontrolde bekler; kart bağlanınca yalnız başka kişi karar verir', async () => {
      const { owner, other, second, link } = await office();
      const submitted = async () => {
        const created = await http.post(owner, '/tasks', { title: 'Sentetik görev', reviewRequired: true, assigneeId: second });
        expect(created.status).toBe(201);
        const done = await request(app.getHttpServer()).put(`/tasks/${created.body.id}`).set('x-test-user-id', second).send({ status: 'COMPLETED' });
        expect(done.status).toBe(200);
        return created.body.id as string;
      };
      const approve = (actor: string, id: string) => http.post(actor, `/tasks/${id}/review`, { decision: 'APPROVE' });
      const status = async (id: string) => (await db.task.findUniqueOrThrow({ where: { id } })).reviewStatus;

      const linked = await submitted();
      for (const actor of [owner, other]) {
        const closed = await approve(actor, linked);
        expect([closed.status, closed.body.code, closed.body.unproven]).toEqual([403, 'APPROVAL_IDENTITY_UNPROVEN', ['REQUESTER']]);
        expect(closed.body.message).toContain('işi yapanın');
      }
      expect(await status(linked)).toBe('AWAITING');

      await link();
      const own = await approve(owner, linked);
      expect([own.status, own.body.code]).toEqual([403, 'TASK_REVIEW_SAME_PERSON']);
      expect(await status(linked)).toBe('AWAITING');
      expect((await approve(other, linked)).status).toBe(201);
    });

    it('karar verenin kimliği kanıtsızsa da karar yok: kartında TCKN olmayan ortak masrafı onaylayamaz, işi kontrol edemez', async () => {
      const { tenantId, caseId, clientId, owner, other } = await office();
      await db.lawyer.update({ where: { userId: other }, data: { tckn: null } });
      const { id } = await db.expenseRequest.create({ data: { tenantId, caseId, clientId, createdById: owner, totalAmount: 500 } });
      const expense = await http.post(other, `/expense-requests/${id}/approve`);
      // Soru 51-B: kimliği kanıtsız hesap ikinci mali yetkili sayılmaz; mali onay kimlikten önce burada durur. Ret kararı yine kimlikte durur.
      expect([expense.status, expense.body.code]).toEqual([409, 'SECOND_FINANCE_APPROVER_MISSING']);
      const refused = await http.post(other, `/expense-requests/${id}/reject`, { note: 'Sentetik' });
      expect([refused.status, refused.body.code, refused.body.unproven]).toEqual([403, 'APPROVAL_IDENTITY_UNPROVEN', ['APPROVER']]);
      expect(await db.expenseRequest.findUniqueOrThrow({ where: { id } })).toMatchObject({ expenseApprovalStatus: 'PENDING_APPROVAL', approvedById: null });
      const task = await http.post(owner, '/tasks', { title: 'Sentetik görev', reviewRequired: true, assigneeId: owner });
      await request(app.getHttpServer()).put(`/tasks/${task.body.id}`).set('x-test-user-id', owner).send({ status: 'COMPLETED' }).expect(200);
      const review = await http.post(other, `/tasks/${task.body.id}/review`, { decision: 'APPROVE' });
      expect([review.status, review.body.code, review.body.unproven]).toEqual([403, 'APPROVAL_IDENTITY_UNPROVEN', ['APPROVER']]);
    });

    it('hukuki saklamanın kaldırılması: aynı kişinin ikinci hesabı onaylayamaz; kart yokken talep bekler, saklama sürer', async () => {
      const { tenantId, caseId, clientId, owner, other, second, link } = await office();
      await db.caseClient.create({ data: { caseId, clientId } });
      const { id } = await db.clientLegalHold.create({
        data: {
          tenantId, clientId, scopeType: 'CLIENT', status: 'RELEASE_REQUESTED', reason: 'Sentetik', placedByUserId: second, placedAt: new Date(),
          releaseReason: 'Sentetik', releaseRequestedByUserId: second, releaseRequestedAt: new Date(),
        },
      });
      const hold = `/clients/legal-holds/${id}`;
      const status = async () => (await db.clientLegalHold.findUniqueOrThrow({ where: { id } })).status;
      for (const actor of [owner, other]) {
        const closed = await http.post(actor, `${hold}/approve-release`);
        expect([closed.status, closed.body.code, closed.body.unproven]).toEqual([403, 'APPROVAL_IDENTITY_UNPROVEN', ['REQUESTER']]);
      }
      expect(await status()).toBe('RELEASE_REQUESTED');
      await link();
      const own = await http.post(owner, `${hold}/approve-release`);
      expect([own.status, own.body.code]).toEqual([403, 'LEGAL_HOLD_MAKER_CHECKER_VIOLATION']);
      expect(await status()).toBe('RELEASE_REQUESTED');
      expect((await http.post(other, `${hold}/approve-release`)).status).toBe(201);
      expect(await status()).toBe('RELEASED');
    });
  });
});
