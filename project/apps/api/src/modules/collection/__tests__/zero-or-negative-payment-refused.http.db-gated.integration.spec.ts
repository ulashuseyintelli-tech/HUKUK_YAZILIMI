/**
 * Referans ODEME-13: sıfır ya da eksi tutarlı ödeme hiçbir giriş yolunda kayda dönüşmez. Tahsilat (iki uç), haricî dosya, banka hareketi,
 * düzeltme, önizleme, müvekkile ödeme ve masraf ödemesi gerçek HTTP uçlarından ölçülür; reddedilen istek hiçbir iz bırakmaz. Sentetik veri.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('kullanılmaz'); } }));

import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CancelFile, CollectionCancelWorld } from './collection-cancel-world.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('ODEME-13 kapısı: CI onaylı bir TEST_DATABASE_URL ister.');
const dbDescribe = url ? describe : describe.skip;
const PAID = '2026-11-10';
const REFUSED = [0, -777.43, 0.004];

dbDescribe('sıfır ya da eksi tutarlı ödeme reddedilir (HTTP + PostgreSQL)', () => {
  jest.setTimeout(240_000);
  let db: PrismaClient;
  let w: CollectionCancelWorld;
  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: url! } } });
    w = new CollectionCancelWorld(db, url!);
    await w.start();
  });
  afterAll(async () => { await w?.stop(); await db?.$disconnect(); });

  /** Ödemenin iz bırakabileceği bütün kayıtlar ve dosyanın kalan borcu. */
  const trace = async ({ caseId }: CancelFile) => {
    const { tenantId } = w;
    const where = { tenantId, caseId };
    return {
      tahsilat: (await db.collection.findMany({ where, orderBy: { id: 'asc' } })).map((row) => [row.id, Number(row.amount), row.status]),
      defter: await db.ledgerEntry.count({ where }), dagitim: await db.collectionDisposition.count({ where }), bekletme: await db.collectionAllocationHold.count({ where: { tenantId } }),
      fis: await db.accountingJournalEntry.count({ where: { tenantId } }), odeme: await db.clientPayout.count({ where: { tenantId } }), masrafOdemesi: await db.expensePayment.count({ where: { expenseRequest: where } }),
      onay: await db.officeApprovalRequest.count({ where: { tenantId } }),
      harici: (await db.externalCase.findMany({ where: { caseDebtor: { caseId } } })).map((row) => [row.attachmentStatus, Number(row.receivedAmount ?? 0)]),
      kalan: (await request(w.server).get(`/api/reports/case-debt/${caseId}`).set('Authorization', `Bearer ${w.admin.token}`)).body.data.balance.remainingDebt,
    };
  };
  const refusedEverywhere = async (file: CancelFile, amounts: readonly unknown[], call: (amount: any) => PromiseLike<{ status: number; body: any }>) => {
    const before = await trace(file);
    for (const amount of amounts) {
      const res = await call(amount);
      expect([amount, res.status, res.body.success === true]).toEqual([amount, 400, false]);
    }
    expect(await trace(file)).toEqual(before);
  };
  /** Karşı ölçüm: aynı istek geçerli tutarla kabul edilir; yukarıdaki ret başka bir eksikten doğmamıştır. */
  const accepted = async (res: PromiseLike<{ status: number; body: any }>) => expect([200, 201]).toContain((await res).status);

  it('tahsilat, haricî dosya, düzeltme ve önizleme', async () => {
    const file = await w.file();
    const body = (amount: unknown) => ({ idempotencyKey: randomUUID(), amount, currency: 'TRY', channel: 'BANKA', date: PAID });
    await refusedEverywhere(file, REFUSED, (amount) => w.post(w.admin, `/cases/${file.caseId}/collections`, { ...body(amount), type: 'TAHSILAT' }));
    await refusedEverywhere(file, REFUSED, (amount) => w.post(w.admin, '/collections', { ...body(amount), caseId: file.caseId, type: 'BANK_TRANSFER' }));
    const preview = (amount: unknown) => w.post(w.admin, `/cases/${file.caseId}/payment-preview`, { amount, paymentDate: PAID, currency: 'TRY' });
    await refusedEverywhere(file, REFUSED, preview);
    await accepted(preview(777.43));
    const external = await w.external(file);
    await refusedEverywhere(file, REFUSED, (amount) => w.receive(external, amount, PAID));

    const paid = await w.post(w.admin, `/cases/${file.caseId}/collections`, { ...body(777.43), type: 'TAHSILAT' });
    expect(paid.status).toBe(201);
    await w.drain();
    await refusedEverywhere(file, REFUSED, (amount) => request(w.server).put(`/api/collections/${paid.body.id}`).set('Authorization', `Bearer ${w.admin.token}`).send({ amount }));
    expect((await trace(file)).tahsilat).toEqual([[paid.body.id, 777.43, 'CONFIRMED']]);
    await accepted(w.receive(external, 50.05, PAID));
  });

  it('banka hareketi: sıfır, eksi ya da giden hareket dosyayla eşleştirilemez', async () => {
    const file = await w.file();
    const { tenantId } = w;
    const account = await db.bankAccount.create({ data: { tenantId, bankCode: '0000', bankName: 'Sentetik Banka', iban: `TR${randomUUID().slice(0, 20)}`, ownerType: 'TENANT', ownerName: 'Sentetik' } });
    const before = await trace(file);
    // Karşı ölçüm (son satır): geçerli tutar bu denetimi geçer; yalnız hareketin kesinleşme durumu yazılmadığı için bekler
    for (const [amount, transactionType, code] of [
      [0, 'INCOMING', 'BANK_RECEIPT_CANDIDATE_INVALID'], [-777.43, 'INCOMING', 'BANK_RECEIPT_CANDIDATE_INVALID'], [777.43, 'OUTGOING', 'BANK_RECEIPT_INCOMING_REQUIRED'], [777.43, 'INCOMING', 'BANK_RECEIPT_CANDIDATE_STATUS_UNKNOWN'],
    ] as const) {
      const movement = await db.bankTransaction.create({ data: { tenantId, bankAccountId: account.id, transactionDate: new Date(PAID), amount, currency: 'TRY', transactionType } as never });
      const match = (extra = {}) => w.post(w.admin, `/bank/transactions/${movement.id}/match`, { caseId: file.caseId, ...extra });
      let res = await match();
      if (res.body.confirmationToken) res = await match({ confirmationToken: res.body.confirmationToken });
      expect([amount, res.body.code]).toEqual([amount, code]);
      expect(await trace(file)).toEqual(before);
      expect(await db.bankTransaction.findUniqueOrThrow({ where: { id: movement.id } })).toMatchObject({ isMatched: false, matchedCaseId: null, matchedCollectionId: null });
    }
  });

  it('müvekkile ödeme ve masraf ödemesi', async () => {
    const file = await w.file();
    const expense = await w.expense(file, 123.45);
    await w.distributed(file, 777.43, 'CLIENT_PAYABLE');
    const payout = (amount: string) => w.post(w.admin, '/client-payouts/request', {
      caseId: file.caseId, caseClientId: file.links[0], amount, currency: 'TRY', paidAt: PAID, method: 'BANK_TRANSFER', reference: `S-${randomUUID()}`, idempotencyKey: randomUUID(),
    });
    await refusedEverywhere(file, ['0', '-777.43', '0.004'], payout);
    await accepted(payout('777.43'));
    const pay = (amount: unknown) => w.post(w.admin, `/expense-requests/${expense}/payment`, { idempotencyKey: randomUUID(), amount, paymentDate: PAID, method: 'BANKA' });
    await refusedEverywhere(file, REFUSED, pay);
    await accepted(pay(123.45));
  });
});
