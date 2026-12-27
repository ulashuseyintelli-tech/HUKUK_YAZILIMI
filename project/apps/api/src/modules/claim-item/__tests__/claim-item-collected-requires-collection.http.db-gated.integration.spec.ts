// CaseModule grafiği pdf-poppler'a uzanır; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { INTEREST_FREE, seedClaimItem } from '../../../../test/interest-claim-seeds';
import { buildScopeApp, createScopeWorld, grantClientFinanceView, grantFinanceAuthority, scopeHttp, type ScopeWorld } from '../../../../test/p3-scope-world';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CaseModule } from '../../case/case.module';
import { CollectionModule } from '../../collection/collection.module';
import { OfficeApprovalExecutorModule } from '../../office-approval/office-approval-executor.module';
import { ClaimItemModule } from '../claim-item.module';
import { ClaimItemService } from '../claim-item.service';
import { ClaimItemWriterRouterService } from '../claim-item-writer-router.service';

/**
 * Owner kararı 27.12.2026, soru 41-A — tahsilat kaydı olmadan alacak kalemi hiçbir yoldan "tahsil edildi" yapılamaz.
 * Gerçek HTTP + onay akışı + tek kullanımlık PostgreSQL; bütün kayıtlar sentetiktir.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('41-A requires disposable TEST_DATABASE_URL in CI.');
const describeDb = url ? describe : describe.skip;
const CODE = 'CLAIM_ITEM_COLLECTED_WITHOUT_COLLECTION';

describeDb('41-A — tahsilatsız "tahsil edildi" yasaktır', () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  let partner = '';
  let id = '';
  const previousScope = process.env.OFFICE_CLIENT_FINANCE_SCOPE;
  const http = scopeHttp(() => app);
  const put = (body: object) => request(app.getHttpServer()).put(`/claim-items/${id}`).set('x-test-user-id', w.u.resp).send(body);

  beforeAll(async () => {
    delete process.env.OFFICE_CLIENT_FINANCE_SCOPE; // mali izin kuralı açık
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [CaseModule, CollectionModule, ClaimItemModule, OfficeApprovalExecutorModule]);
  });
  afterAll(async () => {
    if (previousScope === undefined) delete process.env.OFFICE_CLIENT_FINANCE_SCOPE;
    else process.env.OFFICE_CLIENT_FINANCE_SCOPE = previousScope;
    await app?.close();
    await db.$disconnect();
  });
  beforeEach(async () => {
    w = await createScopeWorld(db, 'k41');
    const client = await db.client.create({ data: { tenantId: w.tA, displayName: 'Sentetik Alacaklı', type: 'COMPANY' } as never });
    await db.case.update({ where: { id: w.c.c1 }, data: { clientId: client.id, currency: 'TRY', caseStatus: 'DERDEST' } });
    await db.caseLawyer.create({ data: { caseId: w.c.c1, lawyerId: w.lawyer.resp, casePermissions: { canEditFinance: true } } });
    const debtor = await db.debtor.create({ data: { tenantId: w.tA, type: 'INDIVIDUAL', name: 'Sentetik Borçlu' } as never });
    await db.caseDebtor.create({ data: { caseId: w.c.c1, debtorId: debtor.id, role: 'ASIL_BORCLU' } });
    partner = (await db.user.create({ data: { tenantId: w.tA, email: `k41-${w.suffix}@example.test`, name: 'partner', surname: 'K41', role: 'USER' } })).id;
    await db.lawyer.create({ data: { tenantId: w.tA, userId: partner, name: 'Av', surname: 'Ortak', isActive: true, lawyerRank: 'PARTNER', tckn: '10000000146' } });
    await db.lawyer.update({ where: { id: w.lawyer.resp }, data: { tckn: '20000000046' } });
    await grantClientFinanceView(db, w.tA, client.id, [w.u.resp, partner]);
    // Soru 51-B: mali etkili onayı yalnız büronun atadığı ikinci mali yetkili verir.
    await grantFinanceAuthority(db, w.tA, w.u.resp, partner);
    id = await seedClaimItem(db, { tenantId: w.tA, caseId: w.c.c1 }, 'PRINCIPAL', 777.43, INTEREST_FREE);
  });

  const collect = async (amount: number) => {
    const res = await http.post(w.u.resp, `/cases/${w.c.c1}/collections`, {
      idempotencyKey: `k41-${randomUUID()}`, amount, currency: 'TRY', type: 'TAHSILAT', channel: 'BANKA', date: '2026-10-01',
    });
    expect([res.status, res.body.message]).toEqual([201, undefined]);
    return res.body.id as string;
  };
  const status = async () => (await db.claimItem.findUniqueOrThrow({ where: { id } })).status;
  const requests = () => db.officeApprovalRequest.count({ where: { tenantId: w.tA, targetRef: id } });
  const refused = async (body: object) => {
    const res = await put(body);
    expect([res.status, res.body.code]).toEqual([409, CODE]);
    expect(res.body.message).toMatch(/Önce tahsilatı dosyaya kaydedin/);
    expect([await status(), await requests()]).toEqual(['ACTIVE', 0]);
  };

  it('tahsilat yokken istek reddedilir, onay talebi bile açılmaz', () => refused({ status: 'COLLECTED' }));

  it('kısmi tahsilat yetmez; aynı istekte tutarı düşürmek de denetimi aşmaz', async () => {
    await collect(700);
    await refused({ status: 'COLLECTED' });
    await refused({ status: 'COLLECTED', amount: 700 });
  });

  it('kalemdeki tahsil edilen tutar ve tahsilata bağlı olmayan defter satırı tek başına kanıt sayılmaz', async () => {
    await db.claimItem.update({ where: { id }, data: { collectedAmount: 777.43 } });
    const day = new Date('2026-10-01T00:00:00Z');
    await db.ledgerEntry.create({ data: {
      tenantId: w.tA, caseId: w.c.c1, entryType: 'PAYMENT', status: 'CONFIRMED', amount: 777.43, currency: 'TRY', entryDate: day,
      allocations: { create: [{ claimItemId: id, amount: 777.43, allocationOrder: 1 }] },
    } });
    await refused({ status: 'COLLECTED' });
  });

  it('tamamı tahsil edilmiş kalem avukat onayıyla tahsil edildi olur', async () => {
    await collect(777.43);
    const res = await put({ status: 'COLLECTED' });
    expect([res.status, res.body.data?.approvalRequired]).toEqual([200, true]);
    expect((await http.post(partner, `/office-approvals/${res.body.data.approvalRequestId}/approve`, {})).status).toBe(201);
    expect(await status()).toBe('COLLECTED');
  });

  it('talep açıldıktan sonra tahsilat iptal edilirse onay da uygulanmaz; kalem açık kalır', async () => {
    const collectionId = await collect(777.43);
    const requestId = (await put({ status: 'COLLECTED' })).body.data.approvalRequestId;
    await db.collection.update({ where: { id: collectionId }, data: { status: 'CANCELLED' } });
    const res = await http.post(partner, `/office-approvals/${requestId}/approve`, {});
    expect([res.status, res.body.code]).toEqual([409, CODE]);
    expect(await status()).toBe('ACTIVE');
    expect((await db.officeApprovalRequest.findUniqueOrThrow({ where: { id: requestId } })).status).toBe('PENDING_APPROVAL');
  });

  it('soru 61-A: mali izni olmayan kişi tahsilat olsun olmasın aynı reddi alır; yanıt tahsilatın varlığını söylemez', async () => {
    await db.permissionGrant.deleteMany({ where: { tenantId: w.tA, subjectUserId: w.u.resp, permissionKey: { startsWith: 'office.client_finance.view:' } } });
    const answer = async () => { const res = await put({ status: 'COLLECTED' }); return [res.status, JSON.stringify(res.body)]; };
    const empty = await answer();
    expect(empty[0]).toBe(403);
    expect(empty[1]).not.toMatch(/COLLECTION|tahsil/i);
    await db.claimItem.update({ where: { id }, data: { collectedAmount: 777.43 } });
    await db.collection.create({ data: {
      tenantId: w.tA, caseId: w.c.c1, amount: 777.43, currency: 'TRY', date: new Date('2026-10-01T00:00:00Z'), type: 'TAHSILAT', channel: 'BANKA', status: 'CONFIRMED', idempotencyKey: `k41-izin-${w.suffix}`,
    } as never });
    expect(await answer()).toEqual(empty);
    expect([await status(), await requests()]).toEqual(['ACTIVE', 0]);
  });

  it('sistem yolları: servis aynı kuralla durur, sistem yazıcısı durum alanını hiç kabul etmez', async () => {
    await expect(app.get(ClaimItemService, { strict: false }).update(w.tA, id, { status: 'COLLECTED' } as never)).rejects.toMatchObject({ conflictCode: CODE });
    // Due köprüsünün yazdığı gerçek bir kalem: sistem yazıcısı.
    const due = await db.due.create({ data: { caseId: w.c.c1, type: 'PRINCIPAL', amount: 100, dueDate: new Date('2026-01-01T00:00:00Z'), currency: 'TRY' } });
    const route = { route: 'DUE_BRIDGE' as const, tenantId: w.tA, caseId: w.c.c1, sourceId: due.id, initiatedByUserId: w.u.resp, currency: 'TRY' };
    const router = app.get(ClaimItemWriterRouterService, { strict: false });
    const item = await router.createSystemClaimItem<{ id: string }>({ ...route, data: {
      tenantId: w.tA, caseId: w.c.c1, itemType: 'PRINCIPAL', originalAmount: 100, demandedAmount: 100, collectedAmount: 0, amount: 100, currency: 'TRY',
      liableDebtorIds: [], metadata: { dueSync: { sourceDueId: due.id } },
    } } as never);
    await expect(router.updateSystemClaimItem({ ...route, claimItemId: item.id, data: { status: 'COLLECTED' } } as never)).rejects.toThrow(/UNSUPPORTED_UPDATE_FIELD/);
    expect((await db.claimItem.findUniqueOrThrow({ where: { id: item.id } })).status).toBe('ACTIVE');
  });
});
