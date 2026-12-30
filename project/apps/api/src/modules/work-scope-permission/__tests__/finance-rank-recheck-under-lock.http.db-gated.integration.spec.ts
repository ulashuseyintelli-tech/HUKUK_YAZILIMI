/**
 * Dört para yazımı ortak ya da yönetici rütbesi ister. Rütbe işlemden önce okunuyordu; istek yoldayken düşürülen kişi yazımı tamamlayabiliyordu.
 *  1. düşürme önce tamamlandıysa yazım, rütbesiz kişinin yeni isteğiyle AYNI yanıtı alır ve iz bırakmaz;
 *  2. yazım rütbeyi okuduysa düşürme yazım bitmeden tamamlanamaz.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { Prisma, PrismaClient } from '@prisma/client';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { lockFinanceAuthorityInTx, SECOND_FINANCE_APPROVER_KEY } from '../second-finance-approver';
import { ClientFinanceWorld, Person } from './client-finance-world.fixture';
import { RemainingMoneyWrites } from './remaining-money-writes.fixture';
import { permissionApi, Reply, Row, SharedCase } from './shared-case-authority.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Kilit altında rütbe testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');
const dbDescribe = url ? describe : describe.skip;
const NAMES = ['müvekkile ödeme talebi', 'elle ters kayıt kapanışı', 'elle yevmiye', 'yevmiye ters kaydı'];

dbDescribe('Rütbe isteyen para yazımları rütbeyi kendi işleminde yeniden okur (gerçek AppModule + HTTP + PostgreSQL)', () => {
  jest.setTimeout(600_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new ClientFinanceWorld(db, url!, false);
  let doer: Person;
  let writes: RemainingMoneyWrites;

  beforeAll(async () => { await w.start(); doer = await w.person('islemci', 'ADMIN', 'PARTNER', '40000000082'); });
  afterAll(async () => { await w.stop(); await db.$disconnect(); });
  beforeEach(async () => {
    await db.lawyer.update({ where: { id: doer.lawyerId }, data: { lawyerRank: 'PARTNER' } });
    await w.revokeAll();
    await w.appoint(w.admin);
    expect((await permissionApi(w).give(w.admin, w.second, SECOND_FINANCE_APPROVER_KEY)).status).toBe(201);
    const c = await new SharedCase(w, db).open([w.admin, w.partner, w.second, doer]);
    for (const id of [c.a, c.b]) await w.allow(doer, id);
    writes = new RemainingMoneyWrites(w, db, c, doer);
  });

  const demote = (): Promise<Reply> => Promise.resolve(
    request(w.server).put(`/api/lawyers/${doer.lawyerId}`).set('Authorization', `Bearer ${w.admin.token}`).send({ lawyerRank: 'LAWYER' }).then((res) => res),
  );
  const ownPid = async (tx: Prisma.TransactionClient) => (await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0].pid;
  const waiterOf = async (pid: number, done: () => boolean): Promise<number | null> => {
    for (let i = 0; i < 400 && !done(); i += 1) {
      const [row] = await db.$queryRaw<{ pid: number }[]>`SELECT pid FROM pg_locks WHERE NOT granted AND ${pid}::int = ANY(pg_blocking_pids(pid)) LIMIT 1`;
      if (row) return row.pid;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return null;
  };
  const said = ({ status, body: { timestamp: _t, requestId: _r, ...body } }: Reply) => ({ status, body });

  it.each(NAMES)('%s: istek yoldayken rütbe düşürülürse yazım reddedilir ve iz bırakmaz', async (name) => {
    const run = await writes.all[name].prepare();
    const before = await writes.trace();
    let writing!: Promise<Reply>;
    let answered = false;
    let order!: Row;
    await db.$transaction(async (tx) => {
      await lockFinanceAuthorityInTx(tx, w.tenantId, 'CHANGE');
      writing = run().finally(() => { answered = true; });
      const waited = (await waiterOf(await ownPid(tx), () => answered)) !== null;
      order = { waited, demoted: (await demote()).status };
    }, { timeout: 60_000 });
    const res = await writing;
    expect({ order, status: res.status }).toEqual({ order: { waited: true, demoted: 200 }, status: 403 });
    expect(await writes.trace()).toEqual(before);
    expect(said(res)).toEqual(said(await run()));
    expect(await writes.trace()).toEqual(before);
  });

  it.each(NAMES)('%s: yazım rütbeyi okuduktan sonra gelen düşürme yazım bitmeden tamamlanmaz', async (name) => {
    const write = writes.all[name];
    const run = await write.prepare();
    let writing!: Promise<Reply>;
    let demoting!: Promise<Reply>;
    let answered = false;
    let demoted = false;
    let order!: Row;
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`LOCK TABLE public."${write.table}" IN SHARE MODE`);
      writing = run().finally(() => { answered = true; });
      const writer = await waiterOf(await ownPid(tx), () => answered);
      if (writer === null) return;
      demoting = demote().then((res) => { demoted = true; return res; });
      const waiting = await waiterOf(writer, () => demoted);
      order = { demotedBeforeWrite: demoted, waiting: waiting !== null };
    }, { timeout: 60_000 });
    const res = await writing;
    expect({ order, status: res.status }).toEqual({ order: { demotedBeforeWrite: false, waiting: true }, status: 201 });
    expect((await demoting).status).toBe(200);
    const after = await writes.trace();
    expect((await run()).status).toBe(403);
    expect(await writes.trace()).toEqual(after);
  });
});
