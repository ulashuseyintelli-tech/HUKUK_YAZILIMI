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
import { TaskModule } from '../../task/task.module';
import { OfficeApprovalModule } from '../office-approval.module';
import { OfficeApprovalService } from '../office-approval.service';
import { syntheticTckn } from './synthetic-tckn.fixture';

/**
 * FINAL R03 / K-30 (F03-AÇIK-7; owner kararı B: bilinen sınır olarak kalır) — AYNI KİŞİNİN KARTSIZ İKİNCİ HESABI.
 *
 * Kişi kartı bağlı olmayan hesapta kişi eşitliği kurulamaz. Bu dosya sınırın NEREDE sürdüğünü ölçer; ürün davranışını
 * değiştirmez ve sınırı doğru saymaz (geniş kabul engeli olarak kayıtlıdır):
 *  - Genel onay motoru: sınır KAPALI (B03-b). Kimlik kanıtı bayrağından bağımsız 403.
 *  - Masraf dağıtım kararı ve görev kontrolü: sınır SÜRER. Bayrak bu iki yolu ETKİLEMEZ; açmak sınırı kapatmaz.
 *  - Mali bildirim onayı: bayrak kapalıyken sürer (f02a F1), açıkken kapanır (f02a G5).
 * Kartı bağlı hesaplarda kişi ayrılığı her yolda çalışır (vakaların ikinci yarısı). Sınır kapatılınca "BİLİNEN SINIR"
 * vakaları kırmızı olur ve beklentileri o kararla güncellenir. Kimlik numaraları sentetiktir.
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
    app = await buildScopeApp(() => db, [ExpenseRequestModule, TaskModule, OfficeApprovalModule]);
  });

  afterAll(async () => {
    await app?.close();
    const where = { tenantId: { in: tenants } };
    await db.officeApprovalRequest.deleteMany({ where });
    await db.taskHistoryEvent.deleteMany({ where });
    await db.task.deleteMany({ where });
    await db.auditLog.deleteMany({ where });
    await db.expenseRequest.deleteMany({ where });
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

    it('BİLİNEN SINIR — masraf dağıtım kararı: kartsız hesabıyla açtığı masrafı aynı kişi onaylar; kart bağlanınca onaylayamaz', async () => {
      const { tenantId, caseId, clientId, owner, other, second, link } = await office();
      const expense = async () => (await db.expenseRequest.create({
        data: { tenantId, caseId, clientId, createdById: second, totalAmount: 500 },
      })).id;
      const approve = (actor: string, id: string) => http.post(actor, `/expense-requests/${id}/approve`);
      const decision = (id: string) => db.expenseRequest.findUniqueOrThrow({
        where: { id }, select: { expenseApprovalStatus: true, approvedById: true },
      });

      const unlinked = await expense();
      expect((await approve(owner, unlinked)).status).toBe(201);
      expect(await decision(unlinked)).toEqual({ expenseApprovalStatus: 'APPROVED', approvedById: owner });

      await link();
      const linked = await expense();
      const own = await approve(owner, linked);
      expect([own.status, own.body.code]).toEqual([400, 'SELF_APPROVAL_FORBIDDEN']);
      expect(await decision(linked)).toEqual({ expenseApprovalStatus: 'PENDING_APPROVAL', approvedById: null });
      expect((await approve(other, linked)).status).toBe(201);
    });

    it('BİLİNEN SINIR — görev kontrolü: kartsız hesabıyla yaptığı işi aynı kişi kontrol eder; kart bağlanınca edemez', async () => {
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

      const unlinked = await submitted();
      expect((await approve(owner, unlinked)).status).toBe(201);
      expect(await status(unlinked)).toBe('APPROVED');

      await link();
      const linked = await submitted();
      const own = await approve(owner, linked);
      expect([own.status, own.body.code]).toEqual([403, 'TASK_REVIEW_SAME_PERSON']);
      expect(await status(linked)).toBe('AWAITING');
      expect((await approve(other, linked)).status).toBe(201);
    });
  });
});
