import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CancelFile, CollectionCancelWorld } from './collection-cancel-world.fixture';

jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('test sırasında çağrılmamalı'); } }));

/**
 * Tahsilat iptali, müvekkile ödeme, masraf mahsubu ve dağıtım kesinleştirme AYNI ANDA yürürken birbirini kilitlememeli. Her test, işlemleri
 * araya alınan bir kapıda belirli sırayla bekletir; kapı açılınca hepsi başarıyla biter. Kilitlenmede PostgreSQL birini iptal eder ve uç hata döner.
 */
const url = resolveTestDatabaseUrl(process.env);
const run = url ? describe : describe.skip;

run('Tahsilat iptalinin kilit sırası (gerçek PostgreSQL)', () => {
  jest.setTimeout(300_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new CollectionCancelWorld(db, url!);
  type Reply = { status: number; text: string; body: any };
  type Line = { type: string; amount: number; client?: number; expenseRequestId?: string };

  beforeAll(async () => {
    delete process.env.OFFICE_CLIENT_FINANCE_SCOPE;
    await w.start();
  });
  afterAll(async () => { await w.stop(); await db.$disconnect(); });

  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const ok = (res: Reply) => {
    if (res.status !== 201 && res.status !== 200) throw new Error(`${res.status} ${res.text}`);
    return res.body;
  };
  const results = (rows: Reply[]) => rows.map((row) => [row.status, row.body?.code, row.body?.message]);
  /** Kilitte bekleyen `n` oturum görülene kadar bekler; görülmezse test yarışı kurmamış demektir ve düşer. */
  const waiting = async (n: number, label: string) => {
    for (let i = 0; i < 250; i++) {
      const [{ c }] = await db.$queryRaw<{ c: bigint }[]>`
        SELECT count(DISTINCT l.pid) AS c FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE NOT l.granted AND a.datname = current_database()`;
      if (Number(c) >= n) return;
      await pause(20);
    }
    throw new Error(`Yarış kurulamadı: ${label} kilitte beklemedi`);
  };
  /** `sql` kilidi tutulurken `body` işlemleri sırayla başlatır; kilit bırakılınca hepsinin sonucu döner. */
  const gated = async (sql: string, body: (start: (call: PromiseLike<any>, label: string) => Promise<void>) => Promise<void>): Promise<Reply[]> => {
    let release!: () => void;
    let ready!: () => void;
    const open = new Promise<void>((resolve) => { release = resolve; });
    const taken = new Promise<void>((resolve) => { ready = resolve; });
    const gate = db.$transaction(async (tx) => { await tx.$executeRawUnsafe(sql); ready(); await open; }, { timeout: 60_000 });
    await taken;
    const running: Promise<Reply>[] = [];
    try {
      await body(async (call, label) => {
        running.push(Promise.resolve(call.then((res) => res)));
        await waiting(running.length, label);
      });
    } finally {
      release();
      await gate;
    }
    return Promise.all(running);
  };

  const distribute = async (file: CancelFile, lines: Line[], post = true) => {
    const amount = Math.round(lines.reduce((sum, line) => sum + line.amount, 0) * 100) / 100;
    ok(await w.post(w.admin, `/cases/${file.caseId}/collections`, { idempotencyKey: randomUUID(), amount, type: 'TAHSILAT', channel: 'BANKA', date: '2026-11-10' }));
    await w.drain();
    const held = await db.collectionDisposition.findFirstOrThrow({ where: { caseId: file.caseId, status: 'HELD_PENDING_DISTRIBUTION' } });
    ok(await w.post(w.admin, `/collection-dispositions/${held.id}/recommend`, {
      lines: lines.map(({ client = 0, amount: value, ...line }) => ({ ...line, amount: value.toFixed(2), caseClientId: file.links[client] })),
    }));
    ok(await w.post(w.second, `/collection-dispositions/${held.id}/approve`, {}));
    if (post) ok(await w.post(w.admin, `/collection-dispositions/${held.id}/post`, {}));
    return { dispositionId: held.id, collectionId: held.collectionId };
  };
  /** Aynı iki müvekkilin iki dosyası. */
  const twoFiles = async (): Promise<[CancelFile, CancelFile]> => {
    const [x, y] = [await w.file(2), await w.file(2)];
    await db.caseClient.deleteMany({ where: { caseId: y.caseId } });
    y.clients = x.clients;
    y.links = [];
    await db.case.update({ where: { id: y.caseId }, data: { clientId: x.clients[0] } });
    for (const [i, clientId] of x.clients.entries()) {
      y.links.push((await db.caseClient.create({ data: { caseId: y.caseId, clientId, role: i ? 'ORTAK_ALACAKLI' : 'ALACAKLI' } as never })).id);
    }
    return [x, y];
  };
  /** İki müvekkilin masrafını, verilen müvekkil sırasıyla geri ödeyen dağıtım. */
  const reimbursePair = async (file: CancelFile, order: number[], post = true) => {
    const lines: Line[] = [];
    for (const client of order) lines.push({ type: 'FIRM_EXPENSE_REIMBURSEMENT', amount: 111.17, client, expenseRequestId: await w.expense(file, 111.17, client) });
    return distribute(file, lines, post);
  };
  const APPLICATIONS = 'LOCK TABLE public."CollectionDispositionExpenseApplication" IN SHARE MODE';
  const reversals = (collectionDispositionId: string) => db.collectionDispositionExpenseApplication.count({ where: { collectionDispositionId, kind: 'REVERSAL' } });
  const collectionStatus = async (id: string) => (await db.collection.findUniqueOrThrow({ where: { id } })).status;

  it('müvekkile ödeme, mahsup ve tahsilat iptali aynı anda yürürken üçü de biter', async () => {
    const file = await w.file();
    const [reimbursed, offsetTarget] = [await w.expense(file, 211.17), await w.expense(file, 99.31)];
    const x = await distribute(file, [{ type: 'CLIENT_PAYABLE', amount: 777.43 }, { type: 'FIRM_EXPENSE_REIMBURSEMENT', amount: 211.17, expenseRequestId: reimbursed }]);
    const cancelId = await w.requestCancel(x.collectionId);
    const payout = { caseId: file.caseId, caseClientId: file.links[0], amount: '100.11', currency: 'TRY', idempotencyKey: randomUUID() };
    const requested = ok(await w.post(w.admin, '/client-payouts/request', payout)).data;
    const payoutId = requested.approvalRequestId ?? requested.officeApprovalRequestId ?? requested.id;
    ok(await w.post(w.second, `/office-approvals/${payoutId}/approve`, {}));

    const rows = await gated(`SELECT pg_advisory_xact_lock(hashtext('payout:${w.tenantId}:${file.caseId}:${file.links[0]}:TRY'))`, async (start) => {
      await start(w.post(w.admin, `/client-payouts/${payoutId}/finalize`, payout), 'ödeme');
      await start(w.post(w.admin, '/client-offsets', {
        clientId: file.clients[0], currency: 'TRY', payableCaseId: file.caseId, payableCaseClientId: file.links[0], expenseCaseId: file.caseId,
        expenseRequestId: offsetTarget, amount: '50.31', idempotencyKey: randomUUID(),
      }), 'mahsup');
      await start(w.approve(cancelId), 'iptal');
    });

    expect(results(rows)).toEqual([[201, undefined, undefined], [201, undefined, undefined], [201, undefined, undefined]]);
    expect(await collectionStatus(x.collectionId)).toBe('CANCELLED');
    expect(await reversals(x.dispositionId)).toBe(1);
  });

  it('iki dosyada, müvekkil sırası ters iki dağıtımın iptali aynı anda biter', async () => {
    const [x, y] = await twoFiles();
    const [a, b] = [await reimbursePair(x, [0, 1]), await reimbursePair(y, [1, 0])];
    const ids = [await w.requestCancel(a.collectionId), await w.requestCancel(b.collectionId)];

    const rows = await gated(APPLICATIONS, async (start) => {
      await start(w.approve(ids[0]), 'birinci iptal');
      await start(w.approve(ids[1]), 'ikinci iptal');
    });

    expect(results(rows)).toEqual([[201, undefined, undefined], [201, undefined, undefined]]);
    expect([await collectionStatus(a.collectionId), await collectionStatus(b.collectionId)]).toEqual(['CANCELLED', 'CANCELLED']);
    expect([await reversals(a.dispositionId), await reversals(b.dispositionId)]).toEqual([2, 2]);
  });

  it('bir tahsilatın iptali ile müvekkil sırası ters başka bir dağıtımın kesinleştirilmesi aynı anda biter', async () => {
    const file = await w.file(2);
    const a = await reimbursePair(file, [0, 1]);
    const b = await reimbursePair(file, [1, 0], false);
    const cancelId = await w.requestCancel(a.collectionId);

    const rows = await gated(APPLICATIONS, async (start) => {
      await start(w.approve(cancelId), 'iptal');
      await start(w.post(w.admin, `/collection-dispositions/${b.dispositionId}/post`, {}), 'kesinleştirme');
    });

    expect(results(rows).map(([status]) => status)).toEqual([201, 201]);
    expect((await db.collectionDisposition.findUniqueOrThrow({ where: { id: b.dispositionId } })).status).toBe('POSTED');
    expect(await reversals(a.dispositionId)).toBe(2);
  });
});
