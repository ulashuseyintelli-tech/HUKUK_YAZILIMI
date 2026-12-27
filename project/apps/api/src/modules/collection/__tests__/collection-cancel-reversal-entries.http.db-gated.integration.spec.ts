import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CancelFile, CollectionCancelWorld } from './collection-cancel-world.fixture';

jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('stub'); } }));

/**
 * Mali inceleme M-1'in devamı: iptal edilen tahsilatın masraf iadesi ve yevmiye fişi de İPTAL ANINDA terslenir. Olay kuyruğu
 * işlenmeden masraf "karşılandı" görünmez, işlem kapısı açılmaz, Muhasebe Defteri müvekkile borç göstermez; kuyruk sonradan işlenince
 * ikinci ters kayıt yazılmaz. Bütün kayıtlar sentetiktir.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Collection cancel reversal entries require disposable TEST_DATABASE_URL in CI.');

(url ? describe : describe.skip)('tahsilat iptalinin ters kayıtları iptal anında yazılır (HTTP + PostgreSQL)', () => {
  jest.setTimeout(300_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new CollectionCancelWorld(db, url!);
  const gate = process.env.EXPENSE_REMAINING_GATE_ENABLED;
  beforeAll(async () => {
    process.env.EXPENSE_REMAINING_GATE_ENABLED = 'true';
    await w.start();
  });
  afterAll(async () => {
    if (gate === undefined) delete process.env.EXPENSE_REMAINING_GATE_ENABLED;
    else process.env.EXPENSE_REMAINING_GATE_ENABLED = gate;
    await w.stop();
    await db.$disconnect();
  });

  const read = async (path: string) => {
    const res = await w.get(w.admin, path);
    expect([path, res.status]).toEqual([path, 200]);
    return res.body;
  };
  /** Masrafın ekranlarda, iade adaylarında, mahsup seçicisinde ve işlem kapısında görünen hâli. */
  const expenseView = async (file: CancelFile, id: string) => {
    const [view] = await read(`/expense-requests/case/${file.caseId}/three-view`);
    const candidates = await read(`/expense-requests/case/${file.caseId}/reimbursable?currency=TRY&caseClientId=${file.links[0]}`);
    const offset = await read(`/client-offsets/client/${file.clients[0]}/eligibility?currency=TRY`);
    const kapi = await read(`/expense-requests/case/${file.caseId}/gate-status`);
    return {
      kalan: Number(view.finance.remainingAmount ?? view.finance.remaining),
      iadeAdayi: JSON.stringify(candidates).includes(id),
      mahsupKalani: Number((offset.data ?? offset).eligibleExpenseRequests.find((row: { expenseRequestId: string }) => row.expenseRequestId === id)?.unpaidAmount ?? 0),
      kapi: kapi.isBlocked,
    };
  };
  const ledgerPanel = async (file: CancelFile) => Number((await read(
    `/accounting-journal/financial-statements?statementType=CLIENT_CASE_STATEMENT&from=2020-01-01&to=2030-01-01&dateBasis=postedAt&currency=TRY&caseId=${file.caseId}&clientId=${file.clients[0]}`,
  )).closing.amount);
  /** Dosyanın yevmiye hesaplarının neti (borç − alacak); sıfır olmayan hesaplar. */
  const accounts = async (file: CancelFile) => {
    const lines = await db.accountingJournalLine.findMany({ where: { journalEntry: { tenantId: w.tenantId, caseId: file.caseId } }, select: { accountCode: true, direction: true, amount: true } });
    const net: Record<string, number> = {};
    for (const line of lines) net[line.accountCode] = Math.round(((net[line.accountCode] ?? 0) + (line.direction === 'DEBIT' ? 1 : -1) * Number(line.amount)) * 100) / 100;
    return Object.fromEntries(Object.entries(net).filter(([, value]) => value !== 0));
  };
  const traces = async (file: CancelFile, dispositionId: string) => ({
    fis: await db.accountingJournalEntry.count({ where: { tenantId: w.tenantId, caseId: file.caseId } }),
    iadeTersi: await db.collectionDispositionExpenseApplication.count({ where: { collectionDispositionId: dispositionId, kind: 'REVERSAL' } }),
  });
  const OPEN = { kalan: 777.43, iadeAdayi: true, mahsupKalani: 777.43, kapi: true };
  const COVERED = { kalan: 0, iadeAdayi: false, mahsupKalani: 0, kapi: false };

  for (const type of ['FIRM_EXPENSE_REIMBURSEMENT', 'CLIENT_EXPENSE_REIMBURSEMENT']) {
    it(`${type}: iptalden sonra, kuyruk işlenmeden masraf yeniden açıktır; kuyruk sonucu değiştirmez`, async () => {
      const file = await w.file();
      const expenseRequestId = await w.expense(file, 777.43);
      expect(await expenseView(file, expenseRequestId)).toEqual(OPEN);
      const x = await w.distributed(file, 777.43, type, 0, { expenseRequestId });
      expect(await expenseView(file, expenseRequestId)).toEqual(COVERED);
      await w.cancel(x.collectionId);
      expect(await expenseView(file, expenseRequestId)).toEqual(OPEN);
      const before = await traces(file, x.dispositionId);
      expect(before.iadeTersi).toBe(1);
      await w.drain();
      await w.drain();
      expect(await traces(file, x.dispositionId)).toEqual(before);
      expect(await expenseView(file, expenseRequestId)).toEqual(OPEN);
    });
  }

  it('müvekkil payı: iptalden sonra, kuyruk işlenmeden Muhasebe Defteri borç göstermez ve bütün hesaplar sıfırlanır', async () => {
    const file = await w.file();
    const x = await w.distributed(file, 777.43, 'CLIENT_PAYABLE');
    expect(await ledgerPanel(file)).toBe(777.43);
    await w.cancel(x.collectionId);
    expect([await ledgerPanel(file), await accounts(file)]).toEqual([0, {}]);
    const before = await traces(file, x.dispositionId);
    await w.drain();
    expect([await ledgerPanel(file), await accounts(file), await traces(file, x.dispositionId)]).toEqual([0, {}, before]);
  });

  it('ödenmiş pay: iptal ters fişi yazar, ödeme takibini kuyruk bir kez açar', async () => {
    const file = await w.file();
    const x = await w.distributed(file, 777.43, 'CLIENT_PAYABLE');
    const line = await db.collectionDispositionLine.findFirstOrThrow({ where: { dispositionId: x.dispositionId } });
    const payout = await db.clientPayout.create({
      data: {
        tenantId: w.tenantId, caseId: file.caseId, caseClientId: file.links[0], amount: 777.43, currency: 'TRY', status: 'RECORDED', idempotencyKey: randomUUID(),
        paidAt: new Date(), paidById: w.admin.userId,
      } as never,
    });
    await db.clientPayoutAllocation.create({
      data: {
        tenantId: w.tenantId, caseId: file.caseId, caseClientId: file.links[0], clientPayoutId: payout.id, collectionId: x.collectionId,
        collectionDispositionId: x.dispositionId, collectionDispositionLineId: line.id, amount: 777.43, currency: 'TRY',
      } as never,
    });
    const followUps = () => db.clientPayoutManualReversal.count({ where: { collectionId: x.collectionId } });
    await w.cancel(x.collectionId);
    const counts = [await followUps()];
    for (let i = 0; i < 2; i++) { await w.drain(); counts.push(await followUps()); }
    expect(counts).toEqual([0, 1, 1]);
  });

  it('eski kayıtta fiş kanıtı yoksa iptal engellenmez; dağıtım işaretlenir, masraf iadesi yine geri alınır', async () => {
    const file = await w.file();
    const expenseRequestId = await w.expense(file, 777.43);
    const x = await w.distributed(file, 777.43, 'FIRM_EXPENSE_REIMBURSEMENT', 0, { expenseRequestId });
    const legacy = await db.accountingJournalEntry.findMany({ where: { tenantId: w.tenantId, caseId: file.caseId, sourceType: 'COLLECTION_DISPOSITION_LINE' }, select: { id: true } });
    expect(legacy).toHaveLength(1);
    await db.accountingJournalLine.deleteMany({ where: { journalEntryId: legacy[0].id } });
    await db.accountingJournalEntry.delete({ where: { id: legacy[0].id } });
    await w.cancel(x.collectionId);
    expect((await db.collectionDisposition.findUniqueOrThrow({ where: { id: x.dispositionId } })).manualReversalRequiredAt).not.toBeNull();
    expect(await expenseView(file, expenseRequestId)).toEqual(OPEN);
  });

  it('iptal onayı ile aynı müvekkilin mahsubu aynı anda: ikisi de sonuçlanır, masraf bir kez karşılanır', async () => {
    for (let i = 0; i < 6; i++) {
      const file = await w.file();
      const expenseRequestId = await w.expense(file, 777.43);
      await w.distributed(file, 777.43, 'CLIENT_PAYABLE');
      const x = await w.distributed(file, 777.43, 'FIRM_EXPENSE_REIMBURSEMENT', 0, { expenseRequestId });
      const cancelId = await w.requestCancel(x.collectionId);
      const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      const [cancelled, offset] = await Promise.all([
        wait(i % 2 ? 0 : i * 8).then(() => w.approve(cancelId)),
        wait(i % 2 ? i * 8 : 0).then(() => request(w.server).post('/api/client-offsets').set('Authorization', `Bearer ${w.admin.token}`).send({
          clientId: file.clients[0], currency: 'TRY', payableCaseId: file.caseId, payableCaseClientId: file.links[0], expenseCaseId: file.caseId, expenseRequestId,
          amount: '777.43', idempotencyKey: randomUUID(), reason: 'Sentetik mahsup',
        })),
      ]);
      expect([i, cancelled.status, offset.status < 500]).toEqual([i, 201, true]);
      const kalan = (await expenseView(file, expenseRequestId)).kalan;
      expect([i, offset.status, kalan]).toEqual([i, offset.status, offset.status === 201 ? 0 : 777.43]);
    }
  });

  it('iptal edilmeyen dağıtımın iadesi ve fişi değişmez', async () => {
    const [file, other] = [await w.file(), await w.file()];
    const [first, second] = [await w.expense(file, 777.43), await w.expense(other, 777.43)];
    const x = await w.distributed(file, 777.43, 'FIRM_EXPENSE_REIMBURSEMENT', 0, { expenseRequestId: first });
    const y = await w.distributed(other, 777.43, 'FIRM_EXPENSE_REIMBURSEMENT', 0, { expenseRequestId: second });
    const before = [await traces(other, y.dispositionId), await accounts(other)];
    await w.cancel(x.collectionId);
    expect([await traces(other, y.dispositionId), await accounts(other)]).toEqual(before);
    expect(await expenseView(other, second)).toEqual(COVERED);
  });
});
