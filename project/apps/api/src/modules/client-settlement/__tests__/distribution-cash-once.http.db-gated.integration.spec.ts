import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CancelFile, CollectionCancelWorld } from '../../collection/__tests__/collection-cancel-world.fixture';

jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('stub'); } }));

/**
 * Owner kararı S16-A (31.12.2026), birinci yol: dağıtımlı tahsilat kasayı BİR KEZ borçlandırır. Para kasaya tahsilat fişiyle girer;
 * dağıtım fişi kasayı değil, tahsilatın alacaklandırdığı ara hesabı (dağıtım bekleyen tahsilat) kapatır. 777,43 TL tahsilat ve
 * dağıtımdan sonra kasa 777,43'tür; karardan önce 1.554,86 görünüyordu. Tahsilat, dağıtım, ödeme ve iptal ürünün kendi uçlarından geçer.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Distribution cash-once acceptance requires disposable TEST_DATABASE_URL in CI.');

(url ? describe : describe.skip)('dağıtımlı tahsilat kasayı bir kez borçlandırır (HTTP + PostgreSQL)', () => {
  jest.setTimeout(300_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new CollectionCancelWorld(db, url!);
  beforeAll(() => w.start());
  afterAll(async () => { await w.stop(); await db.$disconnect(); });

  const mizan = async (file: CancelFile) => {
    const res = await w.get(w.admin, `/accounting-journal/trial-balance?caseId=${file.caseId}&currency=TRY`);
    expect(res.status).toBe(200);
    return res.body;
  };
  /** Mizanın hesap netleri (borç − alacak); sıfır hesaplar düşer. Borç = alacak her çağrıda ayrıca aranır. */
  const net = async (file: CancelFile): Promise<Record<string, string>> => {
    const body = await mizan(file);
    expect(body.totals.map((total: { currency: string; balanced: boolean; debit: string; credit: string }) => [total.currency, total.balanced, total.debit === total.credit]))
      .toEqual(body.totals.length ? [['TRY', true, true]] : []);
    return Object.fromEntries(body.rows
      .map((row: { accountCode: string; netDebit: string; netCredit: string }) => [row.accountCode, row.netCredit === '0.00' ? row.netDebit : `-${row.netCredit}`])
      .filter(([, value]: [string, string]) => value !== '0.00'));
  };
  const collect = async (file: CancelFile, amount: number) => {
    const res = await w.post(w.admin, `/cases/${file.caseId}/collections`, { idempotencyKey: randomUUID(), amount, type: 'TAHSILAT', channel: 'BANKA', date: '2026-11-10' });
    expect([res.status, res.body.message]).toEqual([201, undefined]);
    await w.drain();
    return db.collectionDisposition.findFirstOrThrow({ where: { caseId: file.caseId, status: 'HELD_PENDING_DISTRIBUTION' } });
  };
  const distribute = async (dispositionId: string, lines: object[]) => {
    for (const [who, step, body] of [[w.admin, 'recommend', { lines }], [w.second, 'approve', {}], [w.admin, 'post', {}]] as const) {
      const res = await w.post(who, `/collection-dispositions/${dispositionId}/${step}`, body);
      expect([step, res.status, res.body.message]).toEqual([step, 201, undefined]);
    }
  };
  const pay = async (file: CancelFile, amount: string) => {
    const dto = { caseId: file.caseId, caseClientId: file.links[0], amount, currency: 'TRY', idempotencyKey: randomUUID() };
    const asked = await w.post(w.admin, '/client-payouts/request', dto);
    const id = asked.body.data.approvalRequestId;
    expect((await w.approve(id)).status).toBe(201);
    const done = await w.post(w.admin, `/client-payouts/${id}/finalize`, dto);
    expect([done.status, done.body.message]).toEqual([201, undefined]);
  };
  const entries = (file: CancelFile) => db.accountingJournalEntry.findMany({ where: { tenantId: w.tenantId, caseId: file.caseId }, include: { lines: { orderBy: { lineNo: 'asc' } } }, orderBy: { id: 'asc' } });
  /** Karardan önce yazılmış dağıtım fişi: kasayı ikinci kez borçlandırır. */
  const makeLegacy = (file: CancelFile) => db.accountingJournalLine.updateMany({ where: { caseId: file.caseId, direction: 'DEBIT', journalEntry: { sourceType: 'COLLECTION_DISPOSITION_LINE' } }, data: { accountCode: 'CASH_CLEARING' } });

  it('777,43 TL tahsilat kasaya 777,43 yansır; dağıtım kasayı büyütmez, ödeme kasayı ve borcu sıfırlar', async () => {
    const file = await w.file();
    const held = await collect(file, 777.43);
    expect(await net(file)).toEqual({ CASH_CLEARING: '777.43', CASE_COLLECTION_CLEARING: '-777.43' });
    await distribute(held.id, [{ type: 'CLIENT_PAYABLE', amount: '777.43', caseClientId: file.links[0] }]);
    expect(await net(file)).toEqual({ CASH_CLEARING: '777.43', CLIENT_PAYABLE: '-777.43' });
    await pay(file, '777.43');
    expect(await net(file)).toEqual({});
  });

  it('çok satırlı dağıtım: kasa tahsilat kadardır, ara hesap kapanır, paylar kendi hesaplarında durur', async () => {
    const file = await w.file();
    const held = await collect(file, 777.43);
    await distribute(held.id, [
      { type: 'CLIENT_PAYABLE', amount: '500.13', caseClientId: file.links[0] },
      { type: 'CONTRACTUAL_FEE_WITHHELD', amount: '177.19' },
      { type: 'OFFSET_CLIENT_ADVANCE', amount: '100.11', caseClientId: file.links[0] },
    ]);
    expect(await net(file)).toEqual({ CASH_CLEARING: '777.43', CLIENT_PAYABLE: '-500.13', ATTORNEY_FEE_REVENUE: '-177.19', CLIENT_ADVANCE_BALANCE: '-100.11' });
  });

  it('iptal kasayı ve ara hesabı birlikte kapatır; kuyruk sonradan işlenince bir şey değişmez', async () => {
    const file = await w.file();
    const x = await w.distributed(file, 777.43, 'CLIENT_PAYABLE');
    await w.cancel(x.collectionId);
    expect(await net(file)).toEqual({});
    const before = await entries(file);
    await w.drain();
    expect([await net(file), await entries(file)]).toEqual([{}, before]);
  });

  it('dağıtılmadan iptal edilen tahsilat da kasayı ve ara hesabı kapatır', async () => {
    const file = await w.file();
    const held = await collect(file, 777.43);
    await w.cancel(held.collectionId);
    expect(await net(file)).toEqual({});
  });

  it('eski dağıtım fişi değişmez; mizan mükerrer kasa kaydını söyler ve iptal eski fişi kendi hesaplarıyla kapatır', async () => {
    const file = await w.file();
    const x = await w.distributed(file, 777.43, 'CLIENT_PAYABLE');
    const warnings = async () => (await mizan(file)).reconciliation.warnings.map((warning: { code: string }) => warning.code);
    expect(await warnings()).not.toContain('LEGACY_DISTRIBUTION_CASH_DOUBLE');
    await makeLegacy(file);
    const legacy = await entries(file);
    expect(await net(file)).toEqual({ CASH_CLEARING: '1554.86', CASE_COLLECTION_CLEARING: '-777.43', CLIENT_PAYABLE: '-777.43' });
    expect(await warnings()).toContain('LEGACY_DISTRIBUTION_CASH_DOUBLE');
    await w.distributed(file, 300.07, 'CLIENT_PAYABLE'); // yeni kayıt eskisini düzeltmez
    expect((await entries(file)).filter((entry) => legacy.some((old) => old.id === entry.id))).toEqual(legacy);
    await w.cancel(x.collectionId);
    expect(await net(file)).toEqual({ CASH_CLEARING: '300.07', CLIENT_PAYABLE: '-300.07' });
    expect(await warnings()).not.toContain('LEGACY_DISTRIBUTION_CASH_DOUBLE');
  });

  it('tahsilat fişi hiç yazılmamış eski kayıtta para kasaya dağıtımla bir kez girer', async () => {
    const file = await w.file();
    const held = await collect(file, 777.43);
    await db.accountingJournalLine.deleteMany({ where: { collectionId: held.collectionId } });
    await db.accountingJournalEntry.deleteMany({ where: { caseId: file.caseId, sourceType: 'COLLECTION' } });
    await distribute(held.id, [{ type: 'CLIENT_PAYABLE', amount: '777.43', caseClientId: file.links[0] }]);
    expect(await net(file)).toEqual({ CASH_CLEARING: '777.43', CLIENT_PAYABLE: '-777.43' });
  });
});
