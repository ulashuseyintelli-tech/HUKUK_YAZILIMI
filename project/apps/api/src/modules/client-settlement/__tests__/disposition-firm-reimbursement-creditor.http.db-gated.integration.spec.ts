// Belge modülleri grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { buildScopeApp, scopeHttp } from '../../../../test/p3-scope-world';
import { grantClientFinance } from '../../../../test/finance-access';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import {
  appointWorldFinanceAuthority, cleanupRemainingWorld, createRemainingWorld, createWorldUser, D, RemainingWorld, remainingFootprint,
} from '../../expense-request/__tests__/expense-remaining-world.fixture';
import { ClientSettlementModule } from '../client-settlement.module';
import { CollectionDispositionService } from '../collection-disposition.service';
import { CollectionReversalService } from '../collection-reversal.service';

/**
 * FINAL R01 D05-1 — çok alacaklı dosyada büro masraf iadesi (FIRM_EXPENSE_REIMBURSEMENT) satırında alacaklı zorunlu.
 *
 * Gerçek HTTP (ClientSettlementModule) + tek kullanımlık PostgreSQL. Önceki davranış: alacaklısız firma satırı dosyadaki
 * herhangi bir müvekkilin onaylı masrafına bağlanabiliyor, müvekkil eşleşmesi atlanıyordu.
 *  - öneri: onay isteği ve satır oluşmadan kodlu 400,
 *  - kesinleştirme: karardan önce onaylanmış alacaklısız satır da kodlu 400 alır; hiçbir mali satır yazılmaz; ileti
 *    yapılabilen işi söyler (onaylanmış dağıtım değiştirilemez → tahsilat iptali + yeniden kayıt),
 *  - alacaklı verilince müvekkil eşleşmesi her satırda aranır,
 *  - tek alacaklı dosyada davranış değişmez.
 * Bütün kayıtlar sentetiktir.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Firm reimbursement creditor rule requires TEST_DATABASE_URL in CI.');
const describeDb = url ? describe : describe.skip;

const CREDITOR_REQUIRED = 'EXPENSE_REIMBURSEMENT_CREDITOR_REQUIRED';
type Scope = 'SINGLE_CASE_CLIENT' | 'CASE_CREDITOR_CLUSTER';

describeDb('FINAL R01 D05-1 — çok alacaklı dosyada büro masraf iadesi satırında alacaklı zorunlu (gerçek HTTP + PostgreSQL)', () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: RemainingWorld;
  let approverId: string;
  /** İkinci alacaklı ve onun onaylı masrafı (500 TL). */
  let second: { caseClientId: string; expenseRequestId: string };
  const http = scopeHttp(() => app);

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [ClientSettlementModule]);
  });
  afterAll(async () => {
    await app?.close();
    await db.$disconnect();
  });
  beforeEach(async () => {
    w = await createRemainingWorld(db);
    approverId = await createWorldUser(db, w, 'approver', 'ADMIN');
    // Onay kararı iki tarafın da kimliği kanıtlı kişi olmasını ister (B03-b); numaralar üretilmiştir.
    await db.lawyer.update({ where: { userId: w.adminId }, data: { tckn: '10000000146' } });
    await db.lawyer.create({ data: { tenantId: w.tenantId, name: 'Synthetic', surname: 'Approver', lawyerRank: 'PARTNER', userId: approverId, tckn: '20000000046' } });
    const clientId = (await db.client.create({ data: { tenantId: w.tenantId, type: 'INDIVIDUAL', firstName: 'Synthetic', lastName: 'Second' } })).id;
    second = {
      caseClientId: (await db.caseClient.create({ data: { caseId: w.caseId, clientId, role: 'ORTAK_ALACAKLI' } })).id,
      expenseRequestId: (
        await db.expenseRequest.create({
          data: {
            tenantId: w.tenantId, caseId: w.caseId, clientId, createdById: w.adminId, totalAmount: D(500), paidTotal: D(0), currency: 'TRY',
            status: 'SENT', expenseApprovalStatus: 'APPROVED',
          } as never,
        })
      ).id,
    };
    // Soru 17-B ve 51-B: öneren ve onaylayan iki alacaklının da mali iznini taşır; ikisi mali yetki sahibi ve ikinci mali yetkilidir.
    for (const userId of [w.adminId, approverId]) await grantClientFinance(db, w.tenantId, userId, w.clientId, clientId);
    await appointWorldFinanceAuthority(db, w, approverId);
  });
  afterEach(async () => {
    await cleanupRemainingWorld(db, w);
  });

  const mkCollection = async () =>
    (
      await db.collection.create({
        data: {
          tenantId: w.tenantId, caseId: w.caseId, idempotencyKey: `d051-${randomUUID()}`, amount: D(500), currency: 'TRY', type: 'TAHSILAT',
          channel: 'BANKA', sourceType: 'MANUAL', status: 'CONFIRMED', confirmedAt: new Date(), date: new Date(), createdById: w.adminId,
        } as never,
      })
    ).id;
  const mkDisposition = async (scope: Scope, data: Record<string, unknown> = {}) => {
    const collectionId = await mkCollection();
    return (
      await db.collectionDisposition.create({
        data: {
          tenantId: w.tenantId, caseId: w.caseId, collectionId, beneficiaryScope: scope, caseClientId: scope === 'SINGLE_CASE_CLIENT' ? w.caseClientId : null,
          status: 'HELD_PENDING_DISTRIBUTION', totalAmount: D(500), currency: 'TRY', createdById: w.adminId, ...data,
        } as never,
      })
    ).id;
  };
  const firm = (expenseRequestId: string, over: Record<string, unknown> = {}) => ({ type: 'FIRM_EXPENSE_REIMBURSEMENT', amount: '300', expenseRequestId, ...over });
  const payable = (over: Record<string, unknown> = {}) => ({ type: 'CLIENT_PAYABLE', amount: '200', caseClientId: w.caseClientId, ...over });
  const recommend = (id: string, lines: object[]) => http.post(w.adminId, `/collection-dispositions/${id}/recommend`, { lines });
  const approve = (id: string) => http.post(approverId, `/collection-dispositions/${id}/approve`, {});
  const post = (id: string) => http.post(approverId, `/collection-dispositions/${id}/post`, {});
  /** Karardan önce onaylanmış, alacaklısız firma satırı taşıyan çok alacaklı dağıtım. */
  const mkLegacyApproved = async () => {
    const approval = await db.officeApprovalRequest.create({
      data: {
        tenantId: w.tenantId, actionCode: 'COLLECTION_DISPOSITION_POST', targetType: 'COLLECTION_DISPOSITION', targetRef: 'eski',
        requesterUserId: w.adminId, approverUserId: approverId, status: 'APPROVED', decidedAt: new Date(), savedIntent: {}, payloadHash: `d051-${randomUUID()}`,
      } as never,
    });
    const id = await mkDisposition('CASE_CREDITOR_CLUSTER', {
      status: 'DISTRIBUTION_APPROVED', approvalRequestId: approval.id, approvedById: approverId,
      lines: {
        create: [
          // Alacaklı ödemesi satırı önce işlenir: ret, aynı işlemdeki önceki yazımları da geri alır.
          { type: 'CLIENT_PAYABLE', amount: D(200), caseClientId: w.caseClientId },
          { type: 'FIRM_EXPENSE_REIMBURSEMENT', amount: D(300), caseClientId: null, expenseRequestId: second.expenseRequestId },
        ],
      },
    });
    return { id, approvalId: approval.id };
  };
  /** Dağıtımın durumu + büronun bütün mali izleri + onay isteği ve denetim kaydı sayısı. */
  const state = async (id: string) => ({
    status: (await db.collectionDisposition.findUniqueOrThrow({ where: { id } })).status,
    lines: await db.collectionDispositionLine.count({ where: { dispositionId: id } }),
    approvals: await db.officeApprovalRequest.count({ where: { tenantId: w.tenantId } }),
    auditLog: await db.auditLog.count({ where: { tenantId: w.tenantId } }),
    mali: await remainingFootprint(db, w),
  });

  describe('öneri (recommend)', () => {
    it.each([
      ['alan yok', {}],
      ['null', { caseClientId: null }],
      ['boş dizge', { caseClientId: '' }],
    ])('çok alacaklı + alacaklısız firma satırı (%s) kodlu 400 alır: kendi müvekkilinin ya da diğerinin masrafı fark etmez; onay isteği ve satır oluşmaz', async (_n, creditor) => {
      const id = await mkDisposition('CASE_CREDITOR_CLUSTER');
      const before = await state(id);
      for (const expenseRequestId of [w.expenseRequestId, second.expenseRequestId]) {
        const res = await recommend(id, [firm(expenseRequestId, creditor), payable()]);
        expect([res.status, res.body.code]).toEqual([400, CREDITOR_REQUIRED]);
        expect(res.body.message).toMatch(/alacaklı seç/);
      }
      expect(await state(id)).toEqual(before);
      expect(before).toMatchObject({ status: 'HELD_PENDING_DISTRIBUTION', lines: 0, approvals: 0 });
    });

    it('alacaklı verilince eşleşme her satırda aranır: başka alacaklının masrafı ayrı kodla 400 alır, iz bırakmaz', async () => {
      const id = await mkDisposition('CASE_CREDITOR_CLUSTER');
      const before = await state(id);
      const res = await recommend(id, [firm(second.expenseRequestId, { caseClientId: w.caseClientId }), payable()]);
      expect([res.status, res.body.code]).toEqual([400, 'EXPENSE_REIMBURSEMENT_CLIENT_MISMATCH']);
      expect(await state(id)).toEqual(before);
    });
  });

  it('çok alacaklı + alacaklısı seçilmiş firma satırı: öneri, onay ve kesinleştirme geçer; iade yalnız o alacaklının masrafını kapatır', async () => {
    const id = await mkDisposition('CASE_CREDITOR_CLUSTER');
    expect((await recommend(id, [firm(second.expenseRequestId, { caseClientId: second.caseClientId }), payable()])).status).toBe(201);
    expect((await approve(id)).status).toBe(201);
    const posted = await post(id);
    expect([posted.status, posted.body.data?.posted]).toEqual([201, true]);

    const applications = await db.collectionDispositionExpenseApplication.findMany({ where: { collectionDispositionId: id } });
    expect(applications.map((a) => [a.kind, a.expenseRequestId, a.amount.toFixed(2), a.reimbursementScope])).toEqual([
      ['APPLY', second.expenseRequestId, '300.00', 'FIRM_FRONTED'],
    ]);
    const line = await db.collectionDispositionLine.findFirstOrThrow({ where: { dispositionId: id, type: 'FIRM_EXPENSE_REIMBURSEMENT' } });
    expect(line.caseClientId).toBe(second.caseClientId);
  });

  it('kesinleştirme (post): karardan önce onaylanmış alacaklısız firma satırı kodlu 400 alır; hiçbir satır yazılmaz, dağıtım onaylı kalır', async () => {
    const { id, approvalId } = await mkLegacyApproved();
    const before = await state(id);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const res = await post(id);
      expect([res.status, res.body.code]).toEqual([400, CREDITOR_REQUIRED]);
      expect(res.body.message).toMatch(/alacaklı/);
    }
    expect(await state(id)).toEqual(before);
    expect(before).toMatchObject({ status: 'DISTRIBUTION_APPROVED', lines: 2, mali: { applications: [] } });
    expect((await db.officeApprovalRequest.findUniqueOrThrow({ where: { id: approvalId } })).executionStatus).toBe('NOT_RUN');
  });

  it('onaylanmış alacaklısız dağıtımın iletisi yapılabilen işi söyler: yeniden önerilemez; tahsilat iptali kaydı kapatır, yeniden kaydedilen tahsilat alacaklı seçilerek kesinleşir', async () => {
    const { id } = await mkLegacyApproved();
    const { message } = (await post(id)).body;
    expect(message).toMatch(/alacaklısı seçilmemiş/);
    expect(message).toMatch(/Onaylanmış dağıtım değiştirilemez/);
    expect(message).toMatch(/tahsilatın iptal edilip yeniden kaydedilmesi/);
    for (const line of await db.collectionDispositionLine.findMany({ where: { dispositionId: id } })) expect(message).not.toContain(line.id);

    // Onaylanmış kayıtta yeniden öneri yolu kapalıdır (önceki ileti bunu istiyordu).
    const lines = [firm(second.expenseRequestId, { caseClientId: second.caseClientId }), payable()];
    expect((await recommend(id, lines)).status).toBe(400);
    expect((await state(id)).status).toBe('DISTRIBUTION_APPROVED');

    // İletideki yol: iptal olayı onaylanmış dağıtımı kapatır; yeni tahsilat yeni bir bekleyen dağıtım açar.
    const context = (actionType: string) => ({ tenantId: w.tenantId, actionId: `d051-${randomUUID()}`, actionType });
    const { collectionId } = await db.collectionDisposition.findUniqueOrThrow({ where: { id } });
    await db.collection.update({ where: { id: collectionId }, data: { status: 'CANCELLED', cancelledAt: new Date() } });
    await app.get(CollectionReversalService, { strict: false }).reverseFromPaymentReversed({ collectionId }, w.caseId, context('EVENT_PUBLISHED:PAYMENT_REVERSED'));
    expect((await state(id)).status).toBe('REVERSED');
    const draft = await app
      .get(CollectionDispositionService, { strict: false })
      .createDraftFromPaymentReceived({ collectionId: await mkCollection() }, w.caseId, context('EVENT_PUBLISHED:PAYMENT_RECEIVED'));
    const renewed = draft.dispositionId as string;
    expect([(await recommend(renewed, lines)).status, (await approve(renewed)).status, (await post(renewed)).status]).toEqual([201, 201, 201]);
    expect(await state(renewed)).toMatchObject({ status: 'POSTED', mali: { applications: ['APPLY:300.00'] } });
  });

  it('tek alacaklı dosyada davranış değişmez: alacaklısız firma satırı önerilir, onaylanır, kesinleşir ve alacaklısız saklanır', async () => {
    const id = await mkDisposition('SINGLE_CASE_CLIENT');
    const recommended = await recommend(id, [firm(w.expenseRequestId), payable({ caseClientId: undefined })]);
    expect([recommended.status, recommended.body.data?.lineCount]).toEqual([201, 2]);
    expect((await approve(id)).status).toBe(201);
    expect((await post(id)).status).toBe(201);
    expect(await state(id)).toMatchObject({ status: 'POSTED', mali: { applications: ['APPLY:300.00'] } });
    const line = await db.collectionDispositionLine.findFirstOrThrow({ where: { dispositionId: id, type: 'FIRM_EXPENSE_REIMBURSEMENT' } });
    expect([line.caseClientId, line.expenseRequestId]).toEqual([null, w.expenseRequestId]);
  });
});
