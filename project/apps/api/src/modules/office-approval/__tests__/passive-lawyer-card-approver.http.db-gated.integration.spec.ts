// Modül grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { INestApplication } from '@nestjs/common';
import { LawyerRank, Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { linkClient } from '../../../../test/client-currency-fixture';
import { buildScopeApp, scopeHttp } from '../../../../test/p3-scope-world';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CaseViewScopeModule } from '../../case/case-view-scope.module';
import { ClientSettlementModule } from '../../client-settlement/client-settlement.module';
import { ExpenseRequestModule } from '../../expense-request/expense-request.module';
import { OfficeApprovalModule } from '../office-approval.module';
import { syntheticTckn } from './synthetic-tckn.fixture';
import { appointFinanceManager, appointSecondFinanceApprover, grantClientFinance } from '../../../../test/finance-access';

/**
 * FINAL R03 / B03-c (owner kararı: "Sayılmasın") — hesabı etkin, AVUKAT KARTI PASİF kişi onaycı SAYILMAZ.
 *
 * Kabul ölçütü: "Hesabı etkin + kartı pasif ortak avukat masraf dağıtım kararında, dağıtım onayında ve kesinleştirmede
 * 403 alır; kartı etkin olan geçer." Üç yüzey de gerçek HTTP rotasıyla ve gerçek PostgreSQL ile ölçülür; her rette satır,
 * defter ve denetim kaydı DEĞİŞMEZ. Aynı süzgeç onay kutusunda, sayımda ve müvekkile ödeme kesinleştirmesinde de çalışır.
 *
 * Kimlik numaraları üretilmiş sentetik değerlerdir (gerçek kişi değildir).
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('B03-c onaycı kartı testi CI ortamında TEST_DATABASE_URL ister.');
const describeDb = TEST_DB_URL ? describe : describe.skip;

type Account = 'talep' | 'etkinOrtak' | 'pasifOrtak' | 'pasifYetkili' | 'etkinYonetici' | 'pasifYonetici' | 'baskaBuroKarti';

describeDb('B03-c — avukat kartı pasif hesap onaycı sayılmaz (gerçek HTTP + tek kullanımlık PostgreSQL)', () => {
  jest.setTimeout(180_000);
  let db: PrismaClient;
  let app: INestApplication;
  const http = scopeHttp(() => app);
  const suffix = randomUUID().slice(0, 8);
  const tenantId = `test-b03c-${suffix}`;
  const otherTenantId = `test-b03c-diger-${suffix}`;
  const id = {} as Record<Account, string>;
  let caseId: string;
  let clientId: string;
  let caseClientId: string;
  let sequence = 0;

  const account = async (key: Account, rank: LawyerRank, options: { delegate?: boolean; cardActive?: boolean; cardTenantId?: string } = {}) => {
    const user = await db.user.create({
      data: { tenantId, email: `b03c-${key.toLowerCase()}-${suffix}@example.test`, name: key, surname: 'Test', role: 'USER' },
    });
    id[key] = user.id;
    await db.lawyer.create({
      data: {
        tenantId: options.cardTenantId ?? tenantId, userId: user.id, name: key, surname: 'Test', lawyerRank: rank,
        tckn: syntheticTckn(Object.keys(id).length), canApproveOfficeActions: options.delegate === true,
        isActive: options.cardActive !== false,
      },
    });
  };
  const setCard = (key: Account, isActive: boolean) => db.lawyer.update({ where: { userId: id[key] }, data: { isActive } });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [ExpenseRequestModule, ClientSettlementModule, CaseViewScopeModule, OfficeApprovalModule]);
    for (const t of [tenantId, otherTenantId]) {
      await db.tenant.create({ data: { id: t, name: t, slug: t } });
      await db.office.create({ data: { tenantId: t, name: 'Sentetik büro' } });
    }
    await account('talep', 'LAWYER');
    await account('etkinOrtak', 'PARTNER');
    await account('pasifOrtak', 'PARTNER', { cardActive: false });
    await account('pasifYetkili', 'LAWYER', { delegate: true, cardActive: false });
    await account('etkinYonetici', 'MANAGER');
    await account('pasifYonetici', 'MANAGER', { cardActive: false });
    await account('baskaBuroKarti', 'PARTNER', { cardTenantId: otherTenantId });
    clientId = (await db.client.create({ data: { tenantId, type: 'COMPANY', companyName: 'B03-c müvekkil', displayName: 'B03-c müvekkil' } })).id;
    caseId = (await db.case.create({ data: { tenantId, fileNumber: `B03C-${suffix}`, type: 'GENERAL_EXECUTION', createdById: id.talep } })).id;
    caseClientId = await linkClient(db, caseId, clientId, id.talep);
    // Soru 17-B: bütün hesaplar bu müvekkilde mali izinlidir; ret yalnız karttan gelir. Soru 51-B: kartı etkin iki onaycı mali yetkilidir.
    for (const key of ['talep', 'etkinOrtak', 'pasifOrtak', 'pasifYetkili', 'etkinYonetici', 'pasifYonetici', 'baskaBuroKarti'] as const) {
      await grantClientFinance(db, tenantId, id[key], clientId);
    }
    await appointFinanceManager(db, tenantId, id.etkinYonetici);
    await appointSecondFinanceApprover(db, tenantId, id.etkinOrtak);
  });

  afterAll(async () => {
    const wipe = async (work: Promise<unknown>) => { await work.catch(() => undefined); };
    for (const t of [tenantId, otherTenantId]) {
      await wipe(db.accountingJournalLine.deleteMany({ where: { tenantId: t } }));
      await wipe(db.accountingJournalEntry.deleteMany({ where: { tenantId: t } }));
      await wipe(db.clientPayoutAllocation.deleteMany({ where: { tenantId: t } }));
      await wipe(db.clientPayout.deleteMany({ where: { tenantId: t } }));
      await wipe(db.collectionDispositionLine.deleteMany({ where: { disposition: { tenantId: t } } }));
      await wipe(db.collectionDisposition.deleteMany({ where: { tenantId: t } }));
      await wipe(db.permissionGrant.deleteMany({ where: { tenantId: t } }));
      await wipe(db.officeApprovalRequest.deleteMany({ where: { tenantId: t } }));
      await wipe(db.collection.deleteMany({ where: { tenantId: t } }));
      await wipe(db.expenseAuditLog.deleteMany({ where: { expenseRequest: { tenantId: t } } }));
      await wipe(db.expenseRequest.deleteMany({ where: { tenantId: t } }));
      await wipe(db.caseClient.deleteMany({ where: { client: { tenantId: t } } }));
      await wipe(db.case.deleteMany({ where: { tenantId: t } }));
      await wipe(db.client.deleteMany({ where: { tenantId: t } }));
      await wipe(db.auditLog.deleteMany({ where: { tenantId: t } }));
      await wipe(db.lawyer.deleteMany({ where: { tenantId: t } }));
      await wipe(db.user.deleteMany({ where: { tenantId: t } }));
      await wipe(db.office.deleteMany({ where: { tenantId: t } }));
      await wipe(db.tenant.deleteMany({ where: { id: t } }));
    }
    await app?.close();
    await db?.$disconnect();
  });

  /** Kartı pasif ortak, kartı pasif yetkili avukat ve kartı başka büroda olan ortak: üçü de reddedilir. */
  const PASSIVE: Array<[string, Account]> = [
    ['kartı pasif ortak avukat', 'pasifOrtak'],
    ['kartı pasif, onay yetkisi verilmiş avukat', 'pasifYetkili'],
    ['kartı başka büroda olan ortak avukat', 'baskaBuroKarti'],
  ];

  // ───────────────────────── Yüzey 1: masraf dağıtım kararı ─────────────────────────
  describe('masraf dağıtım kararı (POST /expense-requests/:id/approve ve /reject)', () => {
    const expense = async () => (await db.expenseRequest.create({
      data: { tenantId, caseId, clientId, createdById: id.talep, totalAmount: 500, currency: 'TRY', stageCode: 'RE_NOTIFICATION', gateType: 'NON_BLOCKING' } as never,
    })).id;
    const state = async (expenseId: string) => {
      const row = await db.expenseRequest.findUniqueOrThrow({ where: { id: expenseId }, include: { auditLogs: true } });
      return { approval: row.expenseApprovalStatus, approvedById: row.approvedById, approvedAt: row.approvedAt, audits: row.auditLogs.length };
    };
    const UNTOUCHED = { approval: 'PENDING_APPROVAL', approvedById: null, approvedAt: null, audits: 0 };

    it.each(PASSIVE)('%s → onay ve ret 403; satır ve denetim kaydı değişmez', async (_label, key) => {
      const expenseId = await expense();
      const approve = await http.post(id[key], `/expense-requests/${expenseId}/approve`);
      expect([approve.status, approve.body.code]).toEqual([403, 'EXPENSE_APPROVER_NOT_ELIGIBLE']);
      const reject = await http.post(id[key], `/expense-requests/${expenseId}/reject`, { note: 'B03-c gerekçe' });
      expect([reject.status, reject.body.code]).toEqual([403, 'EXPENSE_APPROVER_NOT_ELIGIBLE']);
      expect(await state(expenseId)).toEqual(UNTOUCHED);
    });

    it('kartı etkin ortak avukat → 201; karar yazılır', async () => {
      const expenseId = await expense();
      expect((await http.post(id.etkinOrtak, `/expense-requests/${expenseId}/approve`)).status).toBe(201);
      expect(await state(expenseId)).toMatchObject({ approval: 'APPROVED', approvedById: id.etkinOrtak, audits: 1 });
    });

    it('dosya ekranındaki onaycı sayısı kararla aynı kişileri sayar: kartı pasif olan sayılmaz, tek onaycının kartı pasifse 0', async () => {
      const expenseId = await expense();
      const shown = async () => {
        const res = await http.get(id.etkinYonetici, `/expense-requests/by-case/${caseId}`);
        expect(res.status).toBe(200);
        const rows = (res.body.data ?? res.body) as Array<{ id: string; distributionDecision: { independentApproverCount: number | null } }>;
        return rows.find((row) => row.id === expenseId)?.distributionDecision.independentApproverCount;
      };
      expect(await shown()).toBe(1);
      await setCard('etkinOrtak', false);
      try {
        expect(await shown()).toBe(0);
        expect((await http.post(id.etkinOrtak, `/expense-requests/${expenseId}/approve`)).status).toBe(403);
        expect(await state(expenseId)).toEqual(UNTOUCHED);
      } finally {
        await setCard('etkinOrtak', true);
      }
    });
  });

  // ───────────────────────── Yüzey 2 ve 3: dağıtım onayı ve kesinleştirme ─────────────────────────
  /** Kesinleşmiş tahsilat + bekletilen dağıtım; öneriyi gerçek rota açar. */
  const recommended = async () => {
    const collectionId = (await db.collection.create({
      data: {
        tenantId, caseId, idempotencyKey: `b03c-${suffix}-${++sequence}`, amount: new Prisma.Decimal(1000), currency: 'TRY', type: 'TAHSILAT',
        channel: 'BANKA', sourceType: 'MANUAL', status: 'CONFIRMED', confirmedAt: new Date(), date: new Date(), createdById: id.talep,
      } as never,
    })).id;
    const dispositionId = (await db.collectionDisposition.create({
      data: {
        tenantId, caseId, collectionId, caseClientId, beneficiaryScope: 'SINGLE_CASE_CLIENT', status: 'HELD_PENDING_DISTRIBUTION',
        totalAmount: new Prisma.Decimal(1000), currency: 'TRY', createdById: id.talep,
      } as never,
    })).id;
    const res = await http.post(id.talep, `/collection-dispositions/${dispositionId}/recommend`, { lines: [{ type: 'CLIENT_PAYABLE', amount: '1000' }] });
    expect([res.status, res.body.data?.recommended]).toEqual([201, true]);
    return { dispositionId, approvalRequestId: res.body.data.approvalRequestId as string };
  };
  const approved = async () => {
    const target = await recommended();
    expect((await http.post(id.etkinOrtak, `/collection-dispositions/${target.dispositionId}/approve`)).status).toBe(201);
    return target;
  };
  const dispositionState = async (dispositionId: string, approvalRequestId: string) => ({
    status: (await db.collectionDisposition.findUniqueOrThrow({ where: { id: dispositionId } })).status,
    approval: await db.officeApprovalRequest.findUniqueOrThrow({
      where: { id: approvalRequestId }, select: { status: true, executionStatus: true, approverUserId: true, decidedAt: true },
    }),
    journals: await db.accountingJournalEntry.count({ where: { tenantId, sourceId: { contains: dispositionId } } }),
    journalTotal: await db.accountingJournalEntry.count({ where: { tenantId } }),
    audits: await db.auditLog.count({ where: { tenantId, entityId: approvalRequestId } }),
  });

  describe('dağıtım onayı (POST /collection-dispositions/:id/approve)', () => {
    it.each(PASSIVE)('%s → 403; dağıtım, talep, defter ve denetim kaydı değişmez', async (_label, key) => {
      const target = await recommended();
      const before = await dispositionState(target.dispositionId, target.approvalRequestId);
      expect(before).toMatchObject({ status: 'DISTRIBUTION_RECOMMENDED', approval: { status: 'PENDING_APPROVAL' } });
      const res = await http.post(id[key], `/collection-dispositions/${target.dispositionId}/approve`);
      expect(res.status).toBe(403);
      expect(await dispositionState(target.dispositionId, target.approvalRequestId)).toEqual(before);
    });

    it('kartı etkin ortak avukat → 201; dağıtım onaylanır', async () => {
      const target = await approved();
      expect(await dispositionState(target.dispositionId, target.approvalRequestId)).toMatchObject({
        status: 'DISTRIBUTION_APPROVED', approval: { status: 'APPROVED', approverUserId: id.etkinOrtak },
      });
    });
  });

  describe('kesinleştirme (POST /collection-dispositions/:id/post)', () => {
    it.each(PASSIVE)('%s → 403; dağıtım kesinleşmez, defter kaydı oluşmaz', async (_label, key) => {
      const target = await approved();
      const before = await dispositionState(target.dispositionId, target.approvalRequestId);
      const res = await http.post(id[key], `/collection-dispositions/${target.dispositionId}/post`);
      expect(res.status).toBe(403);
      expect(await dispositionState(target.dispositionId, target.approvalRequestId)).toEqual(before);
    });

    it('kartı etkin ortak avukat → 201; dağıtım kesinleşir', async () => {
      const target = await approved();
      const before = await dispositionState(target.dispositionId, target.approvalRequestId);
      expect((await http.post(id.etkinOrtak, `/collection-dispositions/${target.dispositionId}/post`)).status).toBe(201);
      const after = await dispositionState(target.dispositionId, target.approvalRequestId);
      expect(after).toMatchObject({ status: 'POSTED', approval: { executionStatus: 'SUCCEEDED' } });
      expect(after.journalTotal).toBeGreaterThan(before.journalTotal);
    });

    it('onayladıktan SONRA kartı pasifleşen ortak kesinleştiremez; kart yeniden etkinleşince aynı hesap kesinleştirir', async () => {
      const target = await approved();
      await setCard('etkinOrtak', false);
      try {
        const before = await dispositionState(target.dispositionId, target.approvalRequestId);
        expect((await http.post(id.etkinOrtak, `/collection-dispositions/${target.dispositionId}/post`)).status).toBe(403);
        expect(await dispositionState(target.dispositionId, target.approvalRequestId)).toEqual(before);
      } finally {
        await setCard('etkinOrtak', true);
      }
      expect((await http.post(id.etkinOrtak, `/collection-dispositions/${target.dispositionId}/post`)).status).toBe(201);
    });
  });

  // ───────────────────────── Aynı süzgeç: onay kutusu, sayım, genel karar ─────────────────────────
  describe('onay kutusu — sayaç, liste ve karar aynı süzgeci kullanır', () => {
    it('kartı pasif onaycı sayılmaz; kutuyu ve talebi göremez; dört karar yolunda da 403 alır', async () => {
      const { approvalRequestId } = await recommended();
      const seen = await http.get(id.etkinOrtak, `/office-approvals/${approvalRequestId}`);
      // Bürodaki dört ortak / yetkili hesaptan yalnız kartı etkin olan bir kişi sayılır.
      expect([seen.status, seen.body.data.independentApproverCount, seen.body.data.canDecide]).toEqual([200, 1, true]);

      const before = await db.officeApprovalRequest.findUniqueOrThrow({ where: { id: approvalRequestId } });
      const audits = await db.auditLog.count({ where: { tenantId, entityId: approvalRequestId } });
      for (const [, key] of PASSIVE) {
        expect([key, (await http.get(id[key], '/office-approvals/inbox')).status]).toEqual([key, 403]);
        expect([key, (await http.get(id[key], `/office-approvals/${approvalRequestId}`)).status]).toEqual([key, 404]);
        const url = `/office-approvals/${approvalRequestId}`;
        const results = [
          await http.post(id[key], `${url}/approve`),
          await http.post(id[key], `${url}/reject`, { note: 'B03-c' }),
          await http.post(id[key], `${url}/request-revision`, { note: 'B03-c' }),
          await http.post(id[key], `${url}/approve-with-changes`, { replacementSavedIntent: { b03c: true } }),
        ];
        expect([key, results.map((r) => r.status)]).toEqual([key, [403, 403, 403, 403]]);
      }
      expect(await db.officeApprovalRequest.findUniqueOrThrow({ where: { id: approvalRequestId } })).toEqual(before);
      expect(await db.auditLog.count({ where: { tenantId, entityId: approvalRequestId } })).toBe(audits);
    });
  });

  // ───────────────────────── Müvekkile ödeme: ayrı onaycı kuralı, aynı kart şartı ─────────────────────────
  describe('müvekkile ödeme (POST /office-approvals/:id/approve ve /client-payouts/:id/finalize)', () => {
    const dto = () => ({ caseId, caseClientId, amount: '10', currency: 'TRY', idempotencyKey: `b03c-odeme-${suffix}-${++sequence}` });
    const payouts = () => db.clientPayout.count({ where: { tenantId } });

    beforeAll(async () => {
      const target = await approved();
      expect((await http.post(id.etkinOrtak, `/collection-dispositions/${target.dispositionId}/post`)).status).toBe(201);
    });

    it('kartı pasif ortak ve kartı pasif yönetici ödemeyi ne onaylar ne kesinleştirir; kartı etkin yönetici ikisini de yapar', async () => {
      const body = dto();
      // Soru 51-B: ödeme talebini yalnız ortak ya da yönetici açar; görme izni yetmez. Kartı pasif ortak da açamaz.
      for (const key of ['talep', 'pasifOrtak'] as const) {
        const refused = await http.post(id[key], '/client-payouts/request', body);
        expect([key, refused.status, refused.body.code]).toEqual([key, 403, 'CLIENT_PAYOUT_FORBIDDEN']);
      }
      const opened = await http.post(id.etkinOrtak, '/client-payouts/request', body);
      expect(opened.status).toBe(201);
      const approvalId = opened.body.data.approvalRequestId as string;

      for (const key of ['pasifOrtak', 'pasifYetkili', 'pasifYonetici', 'baskaBuroKarti'] as const) {
        expect([key, (await http.post(id[key], `/office-approvals/${approvalId}/approve`)).status]).toEqual([key, 403]);
      }
      expect((await db.officeApprovalRequest.findUniqueOrThrow({ where: { id: approvalId } })).status).toBe('PENDING_APPROVAL');
      expect((await http.post(id.etkinYonetici, `/office-approvals/${approvalId}/approve`)).status).toBe(201);

      const before = await payouts();
      for (const key of ['pasifOrtak', 'pasifYetkili', 'pasifYonetici', 'baskaBuroKarti'] as const) {
        expect([key, (await http.post(id[key], `/client-payouts/${approvalId}/finalize`, body)).status]).toEqual([key, 403]);
      }
      expect(await payouts()).toBe(before);
      expect((await http.post(id.etkinYonetici, `/client-payouts/${approvalId}/finalize`, body)).status).toBe(201);
      expect(await payouts()).toBe(before + 1);
    });
  });
});
