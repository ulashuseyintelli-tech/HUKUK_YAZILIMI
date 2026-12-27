/**
 * Owner kararı 27.12.2026, soru 51 (B) — ikinci mali yetkili: belirlenene kadar iki kişi isteyen mali onaylar kapalı; talep, ret ve geri
 * gönderme açık. Belirlendikten sonra onayı yalnız mali yetki sahibi ya da bu kişi, talep edenden ayrı kişi olarak verir. Onay sırasında
 * yetki geri alınırsa karar oluşmaz. Onaydan sonraki yürütme (ödeme, dağıtım, masraf e-postası, bildirim, alacak kalemi) kendi testlerindedir.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { APPROVAL_CLIENT_FINANCE } from '../../office-approval/office-approval-case-scope';
import { CLIENT_FINANCE_MANAGE_KEY, isFinancialApproval, lockFinanceAuthorityInTx, SECOND_FINANCE_APPROVER_KEY } from '../second-finance-approver';
import { ClientFinanceWorld, Person } from './client-finance-world.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('İkinci mali yetkili testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');
const dbDescribe = url ? describe : describe.skip;
const SWITCH = 'OFFICE_CLIENT_FINANCE_SCOPE';

dbDescribe('Soru 51 (B) — ikinci mali yetkili (gerçek AppModule + HTTP + PostgreSQL)', () => {
  jest.setTimeout(600_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new ClientFinanceWorld(db, url!, false);
  const saved = process.env[SWITCH];
  /** Hem ADMIN hem ortak olan, mali hakkı olmayan ikinci yönetici. */
  let other: Person;

  beforeAll(async () => { await w.start(); other = await w.person('digeryonetici', 'ADMIN', 'PARTNER', '40000000082'); });
  afterAll(async () => { process.env[SWITCH] = saved; await w.stop(); await db.$disconnect(); });
  beforeEach(async () => {
    delete process.env[SWITCH];
    await w.revokeAll();
    for (const person of [w.admin, w.partner, w.second, other]) for (const client of [w.a, w.b]) await w.allow(person, client);
    await db.officeApprovalRequest.updateMany({ where: { tenantId: w.tenantId }, data: { status: 'PENDING_APPROVAL', approverUserId: null, decidedAt: null } });
  });

  const PATH = '/office/view-all-permissions';
  const outcome = (res: { status: number; body: { code?: string } }) => [res.status, res.body.code];
  const second = (who: Person, card: Person, extra: object = { effect: 'ALLOW' }) => w.post(who, PATH, { personType: 'lawyer', personId: card.lawyerId, key: SECOND_FINANCE_APPROVER_KEY, ...extra });
  const drop = (who: Person, card: Person) => w.post(who, `${PATH}/revoke`, { personType: 'lawyer', personId: card.lawyerId, key: SECOND_FINANCE_APPROVER_KEY });
  const request = (tag: string) => w.ids.get(`approval:${tag}`)!;
  const decide = async (who: Person, tag: string, action = 'approve') => outcome(await w.post(who, `/office-approvals/${request(tag)}/${action}`, action === 'approve' ? {} : { note: 'Sentetik gerekçe' }));
  const statusOf = async (tag: string) => (await db.officeApprovalRequest.findUniqueOrThrow({ where: { id: request(tag) } })).status;
  const holders = async () => (await db.permissionGrant.findMany({ where: { tenantId: w.tenantId, permissionKey: SECOND_FINANCE_APPROVER_KEY, validUntil: null } })).map((row) => row.subjectUserId);
  const reason = async (who: Person, id: string) => (await w.get(who, `/office-approvals/${id}`)).body.data?.blockedReason ?? null;
  const MISSING = [409, 'SECOND_FINANCE_APPROVER_MISSING'];
  const NOT_ALLOWED = [403, 'FINANCE_APPROVER_NOT_AUTHORIZED'];

  it('belirlenmemişken hiç kimse mali talebi onaylayamaz, nedeni ekrana gider; ret ve geri gönderme açık', async () => {
    for (const appoint of [false, true]) {
      if (appoint) await w.appoint(w.admin); // yalnız mali yetki sahibi var
      for (const who of [w.admin, w.partner, other]) expect(await decide(who, 'KA')).toEqual(MISSING);
      expect(await statusOf('KA')).toBe('PENDING_APPROVAL');
      expect(await reason(w.partner, request('KA'))).toBe('NO_SECOND_FINANCE_APPROVER');
    }
    const pending = await w.get(w.partner, '/expense-requests/pending-distribution-decisions');
    const row = pending.body.items.find((item: { id: string }) => item.id === w.ids.get('pendingExpense:KA'));
    expect(row).toMatchObject({ canDecide: false, independentApproverCount: 0, secondFinanceApproverMissing: true });
    expect(outcome(await w.post(w.partner, `/expense-requests/${w.ids.get('pendingExpense:KA')}/approve`, {}))).toEqual(MISSING);
    expect(await decide(w.partner, 'KA', 'reject')).toEqual([201, undefined]);
    expect(await decide(w.partner, 'KB', 'request-revision')).toEqual([201, undefined]);
  });

  it('dosya durumu onayı mali değildir ve kapanmaz; öteki bütün onay türleri mali sayılır', async () => {
    const id = (await db.officeApprovalRequest.create({
      data: { tenantId: w.tenantId, actionCode: 'CHANGE_STATUS', targetType: 'LegalCase', targetRef: w.ka, requesterUserId: w.second.userId, savedIntent: { status: 'ACTIVE' }, payloadHash: `h-durum-${w.suffix}`, reason: 'Sentetik' },
    })).id;
    expect(await reason(w.partner, id)).toBeNull();
    await db.officeApprovalRequest.delete({ where: { id } });
    expect(isFinancialApproval({ actionCode: 'CHANGE_STATUS', targetType: 'LegalCase' })).toBe(false);
    const types = Object.keys(APPROVAL_CLIENT_FINANCE).filter((type) => type !== 'LegalCase');
    expect(types.length).toBeGreaterThan(5);
    for (const targetType of [...types, 'SonradanEklenenTur']) expect(isFinancialApproval({ actionCode: 'CHANGE_STATUS', targetType })).toBe(true);
    expect(isFinancialApproval({ actionCode: 'SONRADAN_EKLENEN', targetType: 'LegalCase' })).toBe(true);
    // Avans düzeltmesi, mahsup ayrımı, sahip ataması ve sahibi bekleyen gider (soru 12, 14, 64) aynı kapıdadır.
    for (const actionCode of ['ADVANCE_BALANCE_DIFFERENCE', 'ADVANCE_OFFSET_SPLIT', 'BALANCE_LEDGER_OWNER_ASSIGNMENT', 'UNOWNED_EXPENSE_RECORD']) {
      expect(isFinancialApproval({ actionCode, targetType: 'LegalCase' })).toBe(true);
    }
  });

  it('ikinci mali yetkiliyi yalnız mali yetki sahibi verir ve geri alır; kendisine, aynı kişinin ikinci hesabına ve ikinci bir kişiye veremez', async () => {
    await w.appoint(w.admin);
    for (const who of [other, w.partner]) for (const card of [other, w.partner, w.admin]) expect((await second(who, card)).status).toBe(403);
    expect(outcome(await second(w.admin, w.admin))).toEqual([409, 'SECOND_FINANCE_APPROVER_NOT_INDEPENDENT']);
    // Aynı TCKN = aynı kişi: mali yetki sahibi ikinci hesabını onaylayan yapamaz.
    await db.lawyer.update({ where: { id: w.partner.lawyerId }, data: { tckn: '10000000146' } });
    expect(outcome(await second(w.admin, w.partner))).toEqual([409, 'SECOND_FINANCE_APPROVER_NOT_INDEPENDENT']);
    await db.lawyer.update({ where: { id: w.partner.lawyerId }, data: { tckn: null } });
    expect(outcome(await second(w.admin, w.partner))).toEqual([409, 'SECOND_FINANCE_APPROVER_NOT_INDEPENDENT']);
    await db.lawyer.update({ where: { id: w.partner.lawyerId }, data: { tckn: '20000000046' } });
    expect((await second(w.admin, w.partner, { effect: 'DENY' })).status).toBe(400);
    expect(await holders()).toEqual([]);
    expect(outcome(await second(w.admin, w.partner))).toEqual([201, undefined]);
    expect(outcome(await second(w.admin, other))).toEqual([409, 'SECOND_FINANCE_APPROVER_EXISTS']);
    for (const who of [other, w.partner]) expect((await drop(who, w.partner)).status).toBe(403);
    expect(await holders()).toEqual([w.partner.userId]);
    const card = (who: Person, person: Person) => w.get(who, `${PATH}?personType=lawyer&personId=${person.lawyerId}`).then((res) => res.body.financeAuthority);
    expect(await card(w.admin, w.partner)).toEqual({ canManage: true, managerAssigned: true, secondApprover: { assigned: true, isPerson: true, recorded: true } });
    expect(await card(other, other)).toEqual({ canManage: false, managerAssigned: true, secondApprover: { assigned: true, isPerson: false, recorded: false } });
    expect((await drop(w.admin, w.partner)).status).toBe(201);
    expect(await holders()).toEqual([]);
  });

  it('belirlenince yalnız sahip ya da ikinci yetkili onaylar; talep eden kendi talebini onaylayamaz; geri alınınca hemen kapanır', async () => {
    await w.appoint(w.admin, w.partner);
    expect(await reason(w.partner, request('KA'))).toBeNull();
    expect(await decide(other, 'KA')).toEqual(NOT_ALLOWED); // yönetici + ortak + mali görme izni yetmez
    expect(await decide(w.partner, 'KA')).toEqual([201, undefined]);
    await db.officeApprovalRequest.update({ where: { id: request('KB') }, data: { requesterUserId: w.partner.userId } });
    expect((await decide(w.partner, 'KB'))[0]).toBe(400);
    expect(await decide(w.admin, 'KB')).toEqual([201, undefined]);
    await db.officeApprovalRequest.update({ where: { id: request('KB') }, data: { requesterUserId: w.second.userId } });
    expect((await drop(w.admin, w.partner)).status).toBe(201);
    for (const who of [w.admin, w.partner]) expect(await decide(who, 'KAB-A')).toEqual(MISSING);
    expect(await statusOf('KAB-A')).toBe('PENDING_APPROVAL');
  });

  it('birden çok sahip, süresi dolmuş hak, kapalı hesap ya da kanıtsız kimlik: kapalı', async () => {
    await w.appoint(w.admin, w.partner);
    const closed = async (change: () => Promise<unknown>, undo: () => Promise<unknown>) => {
      await change();
      expect(await decide(w.partner, 'KA')).toEqual(MISSING);
      await undo();
    };
    const extra = (subjectUserId: string, permissionKey: string) => db.permissionGrant.create({ data: { tenantId: w.tenantId, subjectUserId, permissionKey, scope: 'GLOBAL', effect: 'ALLOW', grantedByUserId: w.admin.userId } });
    for (const key of [CLIENT_FINANCE_MANAGE_KEY, SECOND_FINANCE_APPROVER_KEY]) {
      let id = '';
      await closed(async () => { id = (await extra(other.userId, key)).id; }, () => db.permissionGrant.delete({ where: { id } }));
    }
    const mine = { tenantId: w.tenantId, subjectUserId: w.partner.userId, permissionKey: SECOND_FINANCE_APPROVER_KEY };
    await closed(() => db.permissionGrant.updateMany({ where: mine, data: { validUntil: new Date(Date.now() - 1000) } }), () => db.permissionGrant.updateMany({ where: mine, data: { validUntil: null } }));
    await closed(() => db.user.update({ where: { id: w.admin.userId }, data: { isActive: false } }), () => db.user.update({ where: { id: w.admin.userId }, data: { isActive: true } }));
    await closed(() => db.lawyer.update({ where: { id: w.admin.lawyerId }, data: { tckn: null } }), () => db.lawyer.update({ where: { id: w.admin.lawyerId }, data: { tckn: '10000000146' } }));
    expect(await decide(w.partner, 'KA')).toEqual([201, undefined]);
  });

  /** Bu büronun mali yetki kilidini bekleyen oturum var mı (kilit anahtarı `lockFinanceAuthorityInTx` ile aynı). */
  const waiting = async () => {
    for (let i = 0; i < 400; i += 1) {
      const [{ n }] = await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_locks l, (SELECT hashtextextended(${`finance-authority:${w.tenantId}`}, 0) AS k) h
        WHERE l.locktype = 'advisory' AND NOT l.granted AND l.objsubid = 1 AND ((l.classid::bigint << 32) | l.objid::bigint) = h.k`;
      if (n) return true;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return false;
  };

  it('yarış: yetki geri alınırken gelen onay bekler ve karar oluşmaz; onay sürerken gelen geri alma onayı bekler', async () => {
    await w.appoint(w.admin, w.partner);
    let approval!: Promise<unknown[]>;
    await db.$transaction(async (tx) => {
      await lockFinanceAuthorityInTx(tx, w.tenantId, 'CHANGE');
      await tx.permissionGrant.updateMany({ where: { tenantId: w.tenantId, permissionKey: SECOND_FINANCE_APPROVER_KEY }, data: { validUntil: new Date() } });
      approval = decide(w.partner, 'KA');
      expect(await waiting()).toBe(true);
    }, { timeout: 30_000 });
    expect(await approval).toEqual(MISSING);
    expect(await statusOf('KA')).toBe('PENDING_APPROVAL');

    await db.permissionGrant.updateMany({ where: { tenantId: w.tenantId, permissionKey: SECOND_FINANCE_APPROVER_KEY }, data: { validUntil: null } });
    let removal!: Promise<{ status: number }>;
    await db.$transaction(async (tx) => {
      await lockFinanceAuthorityInTx(tx, w.tenantId, 'USE');
      removal = drop(w.admin, w.partner).then((res) => res);
      expect(await waiting()).toBe(true);
      expect(await holders()).toEqual([w.partner.userId]);
    }, { timeout: 30_000 });
    expect((await removal).status).toBe(201);
    expect(await holders()).toEqual([]);
    expect(await decide(w.partner, 'KA')).toEqual(MISSING);
  });

  it('yarış: aynı anda verilen iki ikinci yetkiliden yalnız biri yazılır', async () => {
    await w.appoint(w.admin);
    const results = await Promise.all([second(w.admin, w.partner), second(w.admin, other), second(w.admin, w.second)]);
    expect(results.map((res) => res.status).sort()).toEqual([201, 409, 409]);
    expect(await holders()).toHaveLength(1);
  });
});
