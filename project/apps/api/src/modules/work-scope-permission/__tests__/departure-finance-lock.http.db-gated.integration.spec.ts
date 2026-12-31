/**
 * Owner kararı 27.12.2026, soru 17 (B) ve 51 (B) — hesap kapatma (erişimi dondurma, avukat ve personel pasifleştirme) da mali izni sona erdirir.
 * Bu yüzden izin geri alma ile aynı kilitte sıralanır. Üç ölçü:
 *  1. yazım izni okuduysa kapatma yazım bitmeden tamamlanamaz; "kapatıldı" yanıtından sonra o kişi adına yeni para satırı oluşmaz;
 *  2. kapatma önce sıraya girdiyse, girişteki kapıyı geçmiş yazım reddedilir ve iz bırakmaz;
 *  3. para yazımları sürerken yapılan kapatmalarda karşılıklı kilitlenme ve askıda istek yoktur.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { JwtService } from '@nestjs/jwt';
import { Prisma, PrismaClient } from '@prisma/client';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { lockFinanceAuthorityInTx, SECOND_FINANCE_APPROVER_KEY } from '../second-finance-approver';
import { ClientFinanceWorld, Person } from './client-finance-world.fixture';
import { RemainingMoneyWrites } from './remaining-money-writes.fixture';
import { permissionApi, Reply, Row, SharedCase } from './shared-case-authority.fixture';
import { useTariff2026 } from '../../tariff/__tests__/tariff-2026.fixture';

useTariff2026();

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Hesap kapatma yarışı testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');
const dbDescribe = url ? describe : describe.skip;
const ALL = new RemainingMoneyWrites({} as never, {} as never, {} as never, {} as never).all;
const NAMES = Object.keys(ALL).filter((name) => !ALL[name].bySecond); // karar uçları: yazan, ikinci mali yetkilidir

dbDescribe('Hesap kapatma ile para yazımı aynı mali yetki kilidinde sıralanır (gerçek AppModule + HTTP + PostgreSQL)', () => {
  jest.setTimeout(600_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new ClientFinanceWorld(db, url!, false);
  const api = permissionApi(w);
  let serial = 0;
  let doer: Person;
  let c: SharedCase;
  let writes: RemainingMoneyWrites;

  beforeAll(async () => { await w.start(); });
  afterAll(async () => { await w.stop(); await db.$disconnect(); });
  beforeEach(async () => {
    await w.revokeAll();
    await w.appoint(w.admin);
    expect((await api.give(w.admin, w.second, SECOND_FINANCE_APPROVER_KEY)).status).toBe(201);
    await open(await lawyer());
  });

  /** Her test yeni kişiyle çalışır: kapatılan hesap yeniden açılmaz. TCKN sentetiktir, denetim haneleri hesaplanır. */
  const tckn = () => {
    const d = String(610_000_000 + (serial += 1) * 7919).split('').map(Number);
    const tenth = ((((d[0] + d[2] + d[4] + d[6] + d[8]) * 7 - (d[1] + d[3] + d[5] + d[7])) % 10) + 10) % 10;
    return [...d, tenth, (d.reduce((sum, x) => sum + x, 0) + tenth) % 10].join('');
  };
  /** Oturum, uygulamanın kendi imzasıyla açılır: bu kadar çok kişi giriş ucunun hız sınırını aşar. */
  const account = async (name: string) => {
    const email = `${name}${serial += 1}-${w.suffix}@example.test`;
    const user = await db.user.create({ data: { tenantId: w.tenantId, email, name: 'Sentetik', surname: name, role: 'ADMIN' } as never });
    const token = w.app.get(JwtService, { strict: false }).sign({ sub: user.id, tenantId: w.tenantId, email, role: 'ADMIN', tokenVersion: user.tokenVersion });
    return { userId: user.id, email, token };
  };
  const lawyer = async (): Promise<Person> => {
    const { email, ...who } = await account('Ayrilan');
    const card = await db.lawyer.create({ data: { tenantId: w.tenantId, userId: who.userId, name: 'Sentetik', surname: 'Ayrilan', email, lawyerRank: 'PARTNER', tckn: tckn() } });
    return { ...who, lawyerId: card.id };
  };
  /** Avukat kartı olmayan muhasebe çalışanı; `lawyerId` alanı personel kartının kimliğini taşır. */
  const clerk = async (): Promise<Person> => {
    const { email: _email, ...who } = await account('Personel');
    const card = await db.staffMember.create({ data: { tenantId: w.tenantId, userId: who.userId, firstName: 'Sentetik', lastName: 'Personel', staffType: 'MUHASEBE' } as never });
    return { ...who, lawyerId: card.id };
  };
  const open = async (who: Person, card: 'LAWYER' | 'STAFF' = 'LAWYER') => {
    doer = who;
    c = await new SharedCase(w, db).open([w.admin, w.partner, w.second, ...(card === 'LAWYER' ? [doer] : [])]);
    for (const person of [w.second, doer]) for (const id of [c.a, c.b]) await w.allow(person, id);
    writes = new RemainingMoneyWrites(w, db, c, doer);
  };
  const prepare = async (name: string) => {
    const write = writes.all[name];
    if (write.office) {
      const clients = await db.client.findMany({ where: { tenantId: w.tenantId, id: { notIn: [c.a, c.b] } }, select: { id: true } });
      for (const { id } of clients) await w.allow(doer, id);
    }
    return { write, run: await write.prepare() };
  };

  const remove = (path: string): Promise<Reply> => Promise.resolve(request(w.server).delete(`/api${path}`).set('Authorization', `Bearer ${w.admin.token}`).send({}).then((res) => res));
  const CLOSE = {
    'erişimi dondurma': (card: string): Promise<Reply> => Promise.resolve(w.post(w.admin, `/office-lifecycle/people/LAWYER/${card}/freeze-access`, {}).then((res) => res)),
    'avukatı pasifleştirme': (card: string) => remove(`/lawyers/${card}`),
    'personeli pasifleştirme': (card: string) => remove(`/staff/${card}`),
  };
  type Close = keyof typeof CLOSE;

  const ownPid = async (tx: Prisma.TransactionClient) => (await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0].pid;
  /** `pid` oturumunu bekleyen oturum; `done` olduysa ya da kimse beklemiyorsa null. */
  const waiterOf = async (pid: number, done: () => boolean, except: number[] = []): Promise<number | null> => {
    for (let i = 0; i < 400 && !done(); i += 1) {
      const rows = await db.$queryRaw<{ pid: number }[]>`SELECT pid FROM pg_locks WHERE NOT granted AND ${pid}::int = ANY(pg_blocking_pids(pid))`;
      const row = rows.find((x) => !except.includes(x.pid));
      if (row) return row.pid;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return null;
  };
  const accountOpen = async () => (await db.user.findUniqueOrThrow({ where: { id: doer.userId } })).isActive;

  const writeFirst = async (name: string, close: Close) => {
    const { write, run } = await prepare(name);
    let writing!: Promise<Reply>;
    let closing: Promise<Reply> | undefined;
    let answered = false;
    let closed = false;
    let order: Row = { writeWaited: false };
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`LOCK TABLE public."${write.table}" IN SHARE MODE`); // okuma açık, yazım bekler
      writing = run().finally(() => { answered = true; });
      const writer = await waiterOf(await ownPid(tx), () => answered);
      if (writer === null) return;
      closing = CLOSE[close](doer.lawyerId).then((res) => { closed = true; return res; });
      const waiting = await waiterOf(writer, () => closed);
      order = { writeWaited: true, closedBeforeWrite: closed, closeWaits: waiting !== null };
    }, { timeout: 60_000 });
    const res = await writing;
    expect({ order, status: res.status < 300 ? 'yazıldı' : res.status, body: res.status < 300 ? undefined : res.body })
      .toEqual({ order: { writeWaited: true, closedBeforeWrite: false, closeWaits: true }, status: 'yazıldı', body: undefined });
    const end = await closing!;
    expect([end.status, end.body.message]).toEqual([200, undefined]);
    expect(await accountOpen()).toBe(false);
    const after = await writes.trace();
    expect((await run()).status).toBe(401); // kapalı hesabın oturumu geçersiz
    expect(await writes.trace()).toEqual(after);
  };

  const closeFirst = async (name: string, close: Close) => {
    const { write, run } = await prepare(name);
    const before = await writes.trace();
    let writing!: Promise<Reply>;
    let closing!: Promise<Reply>;
    let answered = false;
    let closed = false;
    let order!: Row;
    await db.$transaction(async (tx) => {
      await lockFinanceAuthorityInTx(tx, w.tenantId, 'USE'); // süren başka bir para yazımı: kapatma sırada bekler
      const pid = await ownPid(tx);
      closing = CLOSE[close](doer.lawyerId).then((res) => { closed = true; return res; });
      const closer = await waiterOf(pid, () => closed);
      if (closer === null) { order = { closeWaits: false }; return; }
      writing = run().finally(() => { answered = true; });
      order = { closeWaits: true, writeWaits: (await waiterOf(closer, () => answered)) !== null };
    }, { timeout: 60_000 });
    const end = await closing;
    expect({ order, status: end.status, body: end.body.message }).toEqual({ order: { closeWaits: true, writeWaits: true }, status: 200, body: undefined });
    const res = await writing;
    expect({ status: res.status, body: res.status === write.refused ? undefined : res.body }).toEqual({ status: write.refused, body: undefined });
    expect(await accountOpen()).toBe(false);
    expect(await writes.trace()).toEqual(before);
  };

  it.each(NAMES)('%s: yazım izni okuduysa erişimi dondurma yazım bitmeden tamamlanmaz', (name) => writeFirst(name, 'erişimi dondurma'));
  it.each(NAMES)('%s: erişimi dondurma önce sıraya girdiyse yoldaki yazım reddedilir ve iz bırakmaz', (name) => closeFirst(name, 'erişimi dondurma'));

  it.each(['tahsilat girişi', 'masraf talebi'])('%s: avukatı pasifleştirme aynı sıraya girer (iki yön)', async (name) => {
    await writeFirst(name, 'avukatı pasifleştirme');
    await open(await lawyer());
    await closeFirst(name, 'avukatı pasifleştirme');
  });

  it.each(['masraf talebi', 'paketten masraf talebi'])('%s: personeli pasifleştirme aynı sıraya girer (iki yön)', async (name) => {
    await open(await clerk(), 'STAFF');
    await writeFirst(name, 'personeli pasifleştirme');
    await open(await clerk(), 'STAFF');
    await closeFirst(name, 'personeli pasifleştirme');
  });

  it('para yazımları sürerken yapılan kapatmalar: karşılıklı kilitlenme ve askıda istek yok', async () => {
    const deadlocks = async () => Number((await db.$queryRaw<{ n: bigint }[]>`SELECT deadlocks AS n FROM pg_stat_database WHERE datname = current_database()`)[0].n);
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const before = await deadlocks();
    const unexpected: Row[] = [];
    let written = 0;
    for (let round = 0; round < 3; round += 1) {
      if (round) await open(await lawyer());
      const others = [await lawyer(), await lawyer()];
      const staff = await clerk();
      const jobs: { name: string; run: () => Promise<Reply> }[] = [];
      for (const name of NAMES) jobs.push({ name, run: (await prepare(name)).run });
      const { 'ödeme kesinleştirme': _finalize, ...known } = c.writes('kullanilmaz', {});
      for (const [name, run] of Object.entries(known)) jobs.push({ name, run: () => run(doer) });
      const closings = [
        CLOSE['erişimi dondurma'](others[0].lawyerId), CLOSE['avukatı pasifleştirme'](others[1].lawyerId), CLOSE['personeli pasifleştirme'](staff.lawyerId),
        pause(700).then(() => CLOSE['erişimi dondurma'](doer.lawyerId)),
      ];
      const replies = await Promise.all(jobs.map(async ({ name, run }) => { await pause(Math.random() * 1_200); return { name, res: await run() }; }));
      for (const res of await Promise.all(closings)) if (res.status !== 200) unexpected.push({ name: 'kapatma', status: res.status, body: res.body });
      for (const { name, res } of replies) {
        if (res.status < 300) written += 1;
        if (res.status >= 500) unexpected.push({ name, status: res.status, body: res.body });
      }
    }
    await pause(1_500); // istatistik görünümü gecikmeli yazılır
    const waiting = await db.$queryRaw<Row[]>`SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    expect(written).toBeGreaterThan(10);
    expect({ unexpected, deadlocks: (await deadlocks()) - before, waiting: waiting.length }).toEqual({ unexpected: [], deadlocks: 0, waiting: 0 });
  });
});
