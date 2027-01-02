/**
 * Owner kararı 27.12.2026, soru 17 (B) ve 6. başlık — tahsilat, dağıtım, masraf talebi ve öteki para yazımları müvekkil mali iznini kendi
 * işleminde, izin değişikliği kilidi altında yeniden okur (ödeme, mahsup ve avans: finance-permission-recheck-under-lock). Üç ölçü:
 *  1. iptal önce sıraya girdiyse yazım reddedilir, iz bırakmaz ve yanıtı girişteki kapının yanıtıyla aynıdır;
 *  2. yazım izni kilit altında okuduysa iptal yazım bitmeden tamamlanamaz; "geri alındı" yanıtından sonra hiçbir satır oluşmaz;
 *  3. bütün yazımlar izin verme / geri alma ile aynı anda koşunca karşılıklı kilitlenme ve askıda istek yoktur.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { Prisma, PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { lockFinanceAuthorityInTx, SECOND_FINANCE_APPROVER_KEY } from '../second-finance-approver';
import { ClientFinanceWorld, Person } from './client-finance-world.fixture';
import { RemainingMoneyWrites } from './remaining-money-writes.fixture';
import { FINANCE_KEY, permissionApi, Reply, Row, SharedCase } from './shared-case-authority.fixture';
import { useTariff2026 } from '../../tariff/__tests__/tariff-2026.fixture';

useTariff2026();

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Kilit altında izin testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');
const dbDescribe = url ? describe : describe.skip;
const NAMES = Object.keys(new RemainingMoneyWrites({} as never, {} as never, {} as never, {} as never).all);

dbDescribe('Kalan para yazımları müvekkil mali iznini kilit altında yeniden okur (gerçek AppModule + HTTP + PostgreSQL)', () => {
  jest.setTimeout(600_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new ClientFinanceWorld(db, url!, false);
  const api = permissionApi(w);
  let doer: Person;
  let c: SharedCase;
  let writes: RemainingMoneyWrites;

  beforeAll(async () => { await w.start(); doer = await w.person('islemci', 'ADMIN', 'PARTNER', '40000000082'); });
  afterAll(async () => { await w.stop(); await db.$disconnect(); });
  beforeEach(async () => {
    await w.revokeAll();
    await w.appoint(w.admin);
    expect((await api.give(w.admin, w.second, SECOND_FINANCE_APPROVER_KEY)).status).toBe(201);
    await openCase();
  });
  const openCase = async () => {
    c = await new SharedCase(w, db).open([w.admin, w.partner, w.second, doer]);
    for (const who of [w.second, doer]) for (const id of [c.a, c.b]) expect((await api.give(w.admin, who, FINANCE_KEY(id))).status).toBe(201);
    writes = new RemainingMoneyWrites(w, db, c, doer);
  };

  const prepare = async (name: string) => {
    const write = writes.all[name];
    if (write.office) {
      const clients = await db.client.findMany({ where: { tenantId: w.tenantId, id: { notIn: [c.a, c.b] } }, select: { id: true } });
      for (const { id } of clients) await w.allow(doer, id);
    }
    return { write, who: write.bySecond ? w.second : doer, run: await write.prepare() };
  };
  const waiterOf = async (pid: number, done: () => boolean): Promise<number | null> => {
    for (let i = 0; i < 400 && !done(); i += 1) {
      const [row] = await db.$queryRaw<{ pid: number }[]>`SELECT pid FROM pg_locks WHERE NOT granted AND ${pid}::int = ANY(pg_blocking_pids(pid)) LIMIT 1`;
      if (row) return row.pid;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return null;
  };
  const ownPid = async (tx: Prisma.TransactionClient) => (await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0].pid;
  /** Yanıtın istekten isteğe değişen alanları dışındaki hâli. */
  const said = ({ status, body: { timestamp: _t, requestId: _r, ...body } }: Reply) => ({ status, body });

  it.each(NAMES)('%s: istek yoldayken B izni geri alınırsa yazım reddedilir ve iz bırakmaz', async (name) => {
    const { write, who, run } = await prepare(name);
    const before = await writes.trace();
    let writing!: Promise<Reply>;
    let answered = false;
    let waited!: boolean;
    await db.$transaction(async (tx) => {
      await lockFinanceAuthorityInTx(tx, w.tenantId, 'CHANGE');
      writing = run().finally(() => { answered = true; });
      waited = (await waiterOf(await ownPid(tx), () => answered)) !== null;
      const ended = await tx.permissionGrant.updateMany({
        where: { tenantId: w.tenantId, subjectUserId: who.userId, permissionKey: FINANCE_KEY(c.b), validUntil: null }, data: { validUntil: new Date() },
      });
      expect(ended.count).toBe(1);
    }, { timeout: 60_000 });
    const res = await writing;
    expect({ waited, status: res.status, body: res.status === write.refused ? undefined : res.body }).toEqual({ waited: true, status: write.refused, body: undefined });
    expect(JSON.stringify(res.body)).not.toMatch(/777[.,]43|666[.,]31|555[.,]27|Ortakb/);
    expect(await writes.trace()).toEqual(before);
    const atGate = await run();
    if (write.gate) expect(atGate.status).toBe(write.gate);
    else expect(said(res)).toEqual(said(atGate)); // giriş kapısının yanıtıyla aynı
    expect(await writes.trace()).toEqual(before);
  });

  it.each(NAMES)('%s: yazım izni okuduktan sonra gelen iptal yazım bitmeden tamamlanmaz; tamamlandıktan sonra yazım yoktur', async (name) => {
    const { write, who, run } = await prepare(name);
    let writing!: Promise<Reply>;
    let revoking!: Promise<Row>;
    let answered = false;
    let revoked = false;
    let order!: Row;
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`LOCK TABLE public."${write.table}" IN SHARE MODE`); // okuma ve satır kilidi açık, yazım bekler
      writing = run().finally(() => { answered = true; });
      const writer = await waiterOf(await ownPid(tx), () => answered);
      if (writer === null) return;
      revoking = Promise.resolve(api.take(w.admin, who, FINANCE_KEY(c.b))).then((res) => { revoked = true; return res; });
      const waiting = await waiterOf(writer, () => revoked);
      order = { revokedBeforeWrite: revoked, waiting: waiting !== null };
    }, { timeout: 60_000 });
    const res = await writing;
    expect({ order, status: res.status, body: res.status === 201 || res.status === 200 ? undefined : res.body })
      .toEqual({ order: { revokedBeforeWrite: false, waiting: true }, status: res.status === 200 ? 200 : 201, body: undefined });
    expect((await revoking).status).toBe(201);
    const after = await writes.trace();
    expect((await run()).status).toBe(write.gate ?? write.refused);
    expect(await writes.trace()).toEqual(after);
  });

  it('bütün yazımlar, izin verme / geri alma ve karşılıklı tekrarla aynı anda: karşılıklı kilitlenme, askıda istek ve yarım kayıt yok', async () => {
    const deadlocks = async () => Number((await db.$queryRaw<{ n: bigint }[]>`SELECT deadlocks AS n FROM pg_stat_database WHERE datname = current_database()`)[0].n);
    const before = await deadlocks();
    const startedAt = new Date();
    const tally: Record<string, number> = {};
    const unexpected: Row[] = [];
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    // En az altı tur; yavaş makinede izin aralığına az yazım sığarsa iki sonuç da yeterince ölçülene kadar sürer. Eşikler değişmez.
    const covered = () => ({ written: (tally[201] ?? 0) >= 60, refused: (tally[403] ?? 0) >= 20 });
    for (let round = 0; round < 6 || (round < 24 && !(covered().written && covered().refused)); round += 1) {
      if (round) await openCase();
      const jobs: { name: string; run: () => Promise<Reply> }[] = [];
      for (const name of NAMES) jobs.push({ name, run: (await prepare(name)).run });
      // İzni zaten kilit altında okuyan yazımlar da aynı dosyada: kilit sırası hepsiyle birlikte ölçülür.
      const { 'ödeme kesinleştirme': _finalize, ...known } = c.writes('kullanilmaz', {});
      for (const [name, run] of Object.entries(known)) jobs.push({ name, run: () => run(doer) });
      let writing = true;
      const flips = (async () => {
        for (let i = 0; writing || i % 2; i += 1) {
          if (i % 2 === 0) await pause(120); // izin açıkken yazımlar yetişsin: iki sonuç da ölçülür
          for (const who of [doer, w.second]) {
            const res = i % 2 ? await api.give(w.admin, who, FINANCE_KEY(c.b)) : await api.take(w.admin, who, FINANCE_KEY(c.b));
            if (res.status !== 201) unexpected.push({ name: 'izin', status: res.status, body: res.body });
          }
        }
      })();
      // Her istek iki kez (çift tıklama), hepsi iç içe: aynı ortak dosya, aynı iki kişi.
      const replies = (await Promise.all(jobs.map(async ({ name, run }) => {
        await pause(Math.random() * 1_000);
        // Yevmiye uçlarının aynı anahtarla eşzamanlı ikinci isteği bu değişiklikten önce de 500 alır (kayıt yine tektir); burada tek gönderilir.
        return (await Promise.all(name.includes('yevmiye') ? [run()] : [run(), run()])).map((res) => ({ name, res }));
      }))).flat();
      writing = false;
      await flips;
      for (const { name, res } of replies) {
        tally[res.status] = (tally[res.status] ?? 0) + 1;
        if (res.status >= 500) unexpected.push({ name, status: res.status, body: res.body });
      }
      // Her tahsilat iptali için en çok bir bekleyen talep; kesinleşmemiş dağıtımda satır bırakan yarım yazım yok.
      const { allApprovals, dispositions } = await writes.trace();
      const open = allApprovals.filter((row: Row) => row.status === 'PENDING_APPROVAL').map((row: Row) => `${row.actionCode}:${row.targetRef}:${row.payloadHash}`);
      expect(new Set(open).size).toBe(open.length);
      expect(dispositions.filter((row: Row) => row.status === 'HELD_PENDING_DISTRIBUTION' && (row.lines.length || row.approvalRequestId))).toEqual([]);
    }
    await pause(1_500); // istatistik görünümü gecikmeli yazılır
    const waiting = await db.$queryRaw<Row[]>`SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    expect({ ...covered(), tally }).toEqual({ written: true, refused: true, tally });
    // Yanıt gövdesi 500'ün nedenini taşımaz; düşerse sunucunun hata kaydı çıktıda görünsün. Ölçüt değişmez.
    if (unexpected.length) for (const row of await db.errorLog.findMany({ where: { createdAt: { gte: startedAt } }, take: 20 })) unexpected.push({ name: 'hata kaydı', row });
    expect({ unexpected, deadlocks: (await deadlocks()) - before, waiting: waiting.length }).toEqual({ unexpected: [], deadlocks: 0, waiting: 0 });
  });
});
