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
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { ClientSettlementModule } from '../../client-settlement/client-settlement.module';
import { ExpenseRequestModule } from '../expense-request.module';
import {
  cleanupRemainingWorld, createRemainingWorld, appointWorldFinanceAuthority, grantWorldFinance, offsetDto, RemainingWorld, seedApprovedReimbursement,
} from './expense-remaining-world.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('F07 K11 settled approval closure requires TEST_DATABASE_URL in CI.');
const describeDb = url ? describe : describe.skip;

/**
 * F07 K11 (devamı) — kalanı mahsup ya da masraf iadesiyle biten talebin bekleyen gönderim ve hatırlatma onayları aynı işlemde
 * kapanır (ödemeyle aynı kural). Gerçek HTTP + gerçek modül bağları (ClientSettlementModule) + tek kullanımlık PostgreSQL.
 */
describeDb('F07 K11 — mahsup / iade ile kapanan talebin açık gönderim onayları (gerçek HTTP + PostgreSQL)', () => {
  jest.setTimeout(180_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: RemainingWorld;
  const http = scopeHttp(() => app);

  const approval = async (over: Record<string, unknown> = {}) => (await db.officeApprovalRequest.create({ data: {
    tenantId: w.tenantId, actionCode: 'EXPENSE_REQUEST_SEND', targetType: 'ExpenseRequest', targetRef: w.expenseRequestId,
    requesterUserId: w.adminId, status: 'PENDING_APPROVAL', savedIntent: {}, payloadHash: randomUUID(), idempotencyKey: randomUUID(), ...over,
  } as never })).id;
  const seedApprovals = async () => ({
    ilk: await approval(),
    hatirlatma: await approval({ savedIntent: { purpose: 'REMINDER' } }),
    kararli: await approval({ status: 'APPROVED', approverUserId: w.adminId, decidedAt: new Date() }),
    baskaTalep: await approval({ targetRef: 'baska-talep' }),
    baskaIslem: await approval({ actionCode: 'BASKA_ISLEM' }),
  });
  const statuses = async (ids: Record<string, string>) => {
    const rows = await db.officeApprovalRequest.findMany({ where: { id: { in: Object.values(ids) } } });
    return Object.fromEntries(Object.entries(ids).map(([key, id]) => [key, rows.find((row) => row.id === id)!.status]));
  };
  const closureAudits = async () => (await db.auditLog.findMany({
    where: { tenantId: w.tenantId, action: 'OFFICE_APPROVAL_CANCELLED' }, select: { entityId: true, userId: true, metadata: true },
  })).map((row) => ({ id: row.entityId, userId: row.userId, reason: (row.metadata as { reason?: string }).reason }));
  const OPEN = { ilk: 'PENDING_APPROVAL', hatirlatma: 'PENDING_APPROVAL', kararli: 'APPROVED', baskaTalep: 'PENDING_APPROVAL', baskaIslem: 'PENDING_APPROVAL' };
  const CLOSED = { ...OPEN, ilk: 'CANCELLED', hatirlatma: 'CANCELLED' };
  const offset = (amount: number, key: string) => http.post(w.adminId, '/client-offsets', offsetDto(w, amount, key));

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [ExpenseRequestModule, ClientSettlementModule]);
  });
  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
  });
  beforeEach(async () => { w = await createRemainingWorld(db); await grantWorldFinance(db, w, w.adminId); await appointWorldFinanceAuthority(db, w); });
  afterEach(async () => { await cleanupRemainingWorld(db, w); });

  it('mahsup: kısmi mahsup onayları açık bırakır; kalanı bitiren mahsup ilk gönderim ve hatırlatma onayını denetimli kapatır', async () => {
    const ids = await seedApprovals();
    expect((await offset(400, 'kismi')).status).toBe(201);
    expect(await statuses(ids)).toEqual(OPEN);

    expect((await offset(600, 'son')).status).toBe(201);
    expect(await statuses(ids)).toEqual(CLOSED);
    const expected = [ids.ilk, ids.hatirlatma].sort().map((id) => ({ id, userId: w.adminId, reason: 'EXPENSE_CLOSED' }));
    expect((await closureAudits()).sort((a, b) => (a.id! < b.id! ? -1 : 1))).toEqual(expected);

    // Aynı isteğin yinelenmesi ikinci denetim satırı üretmez.
    expect((await offset(600, 'son')).status).toBeLessThan(300);
    expect(await closureAudits()).toHaveLength(2);
  });

  it('masraf iadesi: kısmi iade açık bırakır, kalanı bitiren iade onayları kapatır', async () => {
    const ids = await seedApprovals();
    expect((await http.post(w.adminId, `/collection-dispositions/${await seedApprovedReimbursement(db, w, 400)}/post`)).status).toBe(201);
    expect(await statuses(ids)).toEqual(OPEN);
    expect((await http.post(w.adminId, `/collection-dispositions/${await seedApprovedReimbursement(db, w, 600)}/post`)).status).toBe(201);
    expect(await statuses(ids)).toEqual(CLOSED);
    expect((await closureAudits()).map((row) => row.reason)).toEqual(['EXPENSE_CLOSED', 'EXPENSE_CLOSED']);
  });

  it('mahsup geri alınırsa kapanan onay kendiliğinden açılmaz; yeni gönderim yeni onay ister', async () => {
    const ids = await seedApprovals();
    const applied = await offset(1000, 'tam');
    expect(applied.status).toBe(201);
    const reversed = await http.post(w.adminId, `/client-offsets/${applied.body.offsetId}/reverse`, { reason: 'Sentetik mahsup iptali', idempotencyKey: `geri-${w.suffix}` });
    expect(reversed.status).toBe(201);
    expect(await statuses(ids)).toEqual(CLOSED);
  });

  it('onay kapanışı yazılamazsa mahsup da yazılmaz (tek işlem)', async () => {
    const ids = await seedApprovals();
    const trigger = `k11_kapanis_${w.suffix.replace(/-/g, '_')}`;
    await db.$executeRawUnsafe(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW."tenantId" = '${w.tenantId}' AND NEW.status = 'CANCELLED' THEN RAISE EXCEPTION 'sentetik kapanış hatası'; END IF; RETURN NEW; END $$`);
    await db.$executeRawUnsafe(`CREATE TRIGGER ${trigger} BEFORE UPDATE ON "OfficeApprovalRequest" FOR EACH ROW EXECUTE FUNCTION ${trigger}()`);
    try {
      expect((await offset(1000, 'hata')).status).toBe(500);
      expect(await db.clientOffset.count({ where: { tenantId: w.tenantId } })).toBe(0);
      expect(await statuses(ids)).toEqual(OPEN);
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER ${trigger} ON "OfficeApprovalRequest"`);
      await db.$executeRawUnsafe(`DROP FUNCTION ${trigger}()`);
    }
  });
});
