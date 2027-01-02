/**
 * Owner kararı 27.12.2026, soru 17 (B) ve 6. başlık — müvekkil mali izni para yazımının işleminde, izin değişikliği kilidi altında yeniden
 * okunur. İstek kapıyı geçtikten sonra izin geri alınırsa:
 *  1. iptal yazımdan ÖNCE sıraya girdiyse yazım reddedilir ve iz bırakmaz;
 *     Yazımın ilk okumasından önce (kapı ile servis arasında) gelen iptal de aynı yanıtı verir;
 *  2. yazım izni kilit altında okuduysa iptal yazım bitmeden TAMAMLANAMAZ; "izin geri alındı" yanıtından sonra hiçbir para satırı oluşmaz.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { Prisma, PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CaseBalanceService } from '../../case-balance/case-balance.service';
import { lockCaseAdvance } from '../../case-balance/advance-sufficiency';
import { ClientOffsetService } from '../../client-settlement/client-offset.service';
import { ClientPayoutService } from '../../client-settlement/client-payout.service';
import { clientOffsetLockKey } from '../../client-settlement/expense-remaining-lock';
import { payoutLockKey } from '../../client-settlement/payout-lock';
import { ExpenseRequestService } from '../../expense-request/expense-request.service';
import { lockFinanceAuthorityInTx, SECOND_FINANCE_APPROVER_KEY } from '../second-finance-approver';
import { ClientFinanceWorld, Person } from './client-finance-world.fixture';
import { FINANCE_KEY, permissionApi, Reply, Row, SharedCase } from './shared-case-authority.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Kilit altında izin testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');
const dbDescribe = url ? describe : describe.skip;

dbDescribe('Para yazımı müvekkil mali iznini kilit altında yeniden okur (gerçek AppModule + HTTP + PostgreSQL)', () => {
  jest.setTimeout(600_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new ClientFinanceWorld(db, url!, false);
  const api = permissionApi(w);
  let doer: Person;
  let c: SharedCase;

  const WRITES = ['ödeme kesinleştirme', 'mahsup', 'mahsup iptali', 'masraf ödemesi', 'masraf talebi iptali', 'avans girişi', 'avans çıkışı', 'gerçekleşen gider'] as const;
  type Write = (typeof WRITES)[number];
  const NOT_FOUND: Write[] = ['masraf ödemesi', 'masraf talebi iptali'];

  beforeAll(async () => { await w.start(); doer = await w.person('islemci', 'ADMIN', 'PARTNER', '40000000082'); });
  afterAll(async () => { await w.stop(); await db.$disconnect(); });
  beforeEach(async () => {
    await w.revokeAll();
    await w.appoint(w.admin);
    expect((await api.give(w.admin, w.second, SECOND_FINANCE_APPROVER_KEY)).status).toBe(201);
    c = await new SharedCase(w, db).open([w.admin, w.partner, w.second, doer]);
    for (const who of [w.second, doer]) for (const id of [c.a, c.b]) expect((await api.give(w.admin, who, FINANCE_KEY(id))).status).toBe(201);
  });

  const prepare = async (name: Write): Promise<() => Promise<Reply>> => {
    if (name === 'mahsup iptali') {
      const { status, body } = await w.post(doer, '/client-offsets', c.offset(77.41));
      expect(status).toBe(201);
      const id = body.id ?? body.offsetId ?? body.data?.id;
      expect(typeof id).toBe('string');
      return async () => w.post(doer, `/client-offsets/${id}/reverse`, { reason: 'sentetik mahsup iptali', idempotencyKey: `iptal-${id}` });
    }
    if (name === 'masraf talebi iptali') return async () => w.post(doer, `/expense-requests/${c.expenseB}/cancel`, { reason: 'sentetik iptal' });
    const payout = c.payout(c.linkB, 100.11);
    let id = 'kullanilmaz';
    if (name === 'ödeme kesinleştirme') {
      id = (await w.post(doer, '/client-payouts/request', payout)).body.data.approvalRequestId;
      expect((await w.post(w.second, `/office-approvals/${id}/approve`, {})).status).toBe(201);
    }
    const run = c.writes(id, payout)[name];
    return () => run(doer);
  };
  /** Yazımın izin denetiminden SONRA beklediği kendi alan kilidi. */
  const holdOwnLock = async (tx: Prisma.TransactionClient, name: Write): Promise<void> => {
    if (name === 'ödeme kesinleştirme') await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${payoutLockKey(w.tenantId, c.caseId, c.linkB, 'TRY')}))`;
    else if (['mahsup', 'mahsup iptali', ...NOT_FOUND].includes(name)) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${clientOffsetLockKey(w.tenantId, c.b, 'TRY')}))`;
    else await lockCaseAdvance(tx, w.tenantId, c.caseId);
  };
  /** `pid`'in beklettiği ilk işlem; `done` dolarsa beklemeyi bırakır. */
  const waiterOf = async (pid: number, done: () => boolean = () => false): Promise<number | null> => {
    for (let i = 0; i < 400 && !done(); i += 1) {
      const [row] = await db.$queryRaw<{ pid: number }[]>`SELECT pid FROM pg_locks WHERE NOT granted AND ${pid}::int = ANY(pg_blocking_pids(pid)) LIMIT 1`;
      if (row) return row.pid;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return null;
  };
  const ownPid = async (tx: Prisma.TransactionClient) => (await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0].pid;
  const expectRefused = (name: Write, res: Reply) => {
    expect([res.status, res.body.code]).toEqual(NOT_FOUND.includes(name) ? [404, undefined] : [403, 'CLIENT_FINANCE_SCOPE_DENIED']);
    expect(JSON.stringify(res.body)).not.toMatch(/777[.,]43|666[.,]31|555[.,]27|Ortakb/);
  };

  it.each(WRITES)('%s: istek yoldayken B izni geri alınırsa yazım reddedilir ve iz bırakmaz', async (name) => {
    const run = await prepare(name);
    const before = await c.trace();
    let writing!: Promise<Reply>;
    await db.$transaction(async (tx) => {
      // İzin geri alma ucunun yaptığı iş: değişiklik kilidi altında satır sona erdirilir.
      await lockFinanceAuthorityInTx(tx, w.tenantId, 'CHANGE');
      writing = run();
      expect(await waiterOf(await ownPid(tx))).not.toBeNull(); // girişteki kapı geçildi, yazım izin kilidinde bekliyor
      const ended = await tx.permissionGrant.updateMany({
        where: { tenantId: w.tenantId, subjectUserId: doer.userId, permissionKey: FINANCE_KEY(c.b), validUntil: null }, data: { validUntil: new Date() },
      });
      expect(ended.count).toBe(1);
    }, { timeout: 30_000 });
    expectRefused(name, await writing);
    expect(await c.trace()).toEqual(before);
  });

  const SERVICE: Record<Write, [object, string]> = {
    'ödeme kesinleştirme': [ClientPayoutService.prototype, 'finalize'],
    mahsup: [ClientOffsetService.prototype, 'createOffset'],
    'mahsup iptali': [ClientOffsetService.prototype, 'reverseOffset'],
    'masraf ödemesi': [ExpenseRequestService.prototype, 'recordPayment'],
    'masraf talebi iptali': [ExpenseRequestService.prototype, 'cancel'],
    'avans girişi': [CaseBalanceService.prototype, 'credit'],
    'avans çıkışı': [CaseBalanceService.prototype, 'debit'],
    'gerçekleşen gider': [CaseBalanceService.prototype, 'postExpenseActual'],
  };
  it.each(WRITES)('%s: iptal uç kapısı ile servisin ilk okuması arasına girerse yanıt kapınınkiyle aynıdır ve iz kalmaz', async (name) => {
    const run = await prepare(name);
    const before = await c.trace();
    const [service, method] = SERVICE[name] as [Record<string, (...args: unknown[]) => unknown>, string];
    const original = service[method];
    const gate = jest.spyOn(service, method).mockImplementationOnce(async function (this: unknown, ...args: unknown[]) {
      expect((await api.take(w.admin, doer, FINANCE_KEY(c.b))).status).toBe(201);
      return original.apply(this, args);
    });
    try {
      expectRefused(name, await run());
      expect(gate).toHaveBeenCalledTimes(1);
    } finally { gate.mockRestore(); }
    expect(await c.trace()).toEqual(before);
  });

  it.each(WRITES)('%s: yazım izni okuduktan sonra gelen iptal yazım bitmeden tamamlanmaz; tamamlandıktan sonra yazım yoktur', async (name) => {
    const run = await prepare(name);
    let writing!: Promise<Reply>;
    let revoking!: Promise<Row>;
    let revoked = false;
    await db.$transaction(async (tx) => {
      await holdOwnLock(tx, name);
      writing = run();
      const writer = await waiterOf(await ownPid(tx));
      expect(writer).not.toBeNull();
      revoking = Promise.resolve(api.take(w.admin, doer, FINANCE_KEY(c.b))).then((res) => { revoked = true; return res; });
      const waiting = await waiterOf(writer!, () => revoked);
      expect({ revoked, waiting: waiting !== null }).toEqual({ revoked: false, waiting: true });
    }, { timeout: 30_000 });
    expect((await writing).status).toBe(201);
    expect((await revoking).status).toBe(201);
    const after = await c.trace();
    expectRefused(name, await run());
    expect(await c.trace()).toEqual(after);
  });
});
