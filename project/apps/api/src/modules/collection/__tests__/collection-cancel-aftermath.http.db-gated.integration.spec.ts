// CaseModule grafiği `pdf-poppler`'ı yükler; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('pdf-poppler is stubbed in unit tests'); } }));

import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { AccountingLedgerDryRunService } from '../../client-settlement/accounting-ledger-dry-run.service';
import { CaseBalanceService } from '../../interest-engine/orchestration/case-balance.service';
import { ClientStatementService } from '../../client-statement/client-statement.service';
import { CancelFile, CollectionCancelWorld } from './collection-cancel-world.fixture';

/**
 * Tahsilat iptalinin ARDINDAN gelen işler: yeniden kayıt, müvekkilin iade ettiği ödeme, mahsup, kapanış ve banka hareketi. Bütün mali
 * işlemler ürünün kendi uçlarından geçer; tutarlar elle hesaplanmıştır ve bütün kayıtlar sentetiktir.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('İptal sonrası işler testi CI içinde tek kullanımlık TEST_DATABASE_URL ister.');

(url ? describe : describe.skip)('tahsilat iptali sonrası', () => {
  jest.setTimeout(300_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new CollectionCancelWorld(db, url as string);
  beforeAll(async () => { await w.start(); });
  afterAll(async () => { await w.stop(); await db.$disconnect(); });

  const sum = (res: any) => [res.status, res.body?.code ?? null];
  const pay = (f: CancelFile, amount: number, extra: object = {}) => w.post(w.admin, `/cases/${f.caseId}/collections`, {
    idempotencyKey: randomUUID(), amount, currency: 'TRY', type: 'TAHSILAT', channel: 'BANKA', date: '2026-11-10', ...extra,
  });
  const reenter = (f: CancelFile, id: string, extra: object = {}) => w.post(w.admin, `/cases/${f.caseId}/collections/${id}/reentry`, { reason: 'Sentetik yeniden kayıt', ...extra });
  const change = (f: CancelFile, status: string) => w.post(w.admin, `/case-status/${f.caseId}/change`, { status, reason: 'Sentetik kapanış' });
  const write = (method: 'put' | 'patch', f: CancelFile, body: object) => request((w as any).server)[method](`/api/cases/${f.caseId}`).set('Authorization', `Bearer ${w.admin.token}`).send(body);
  const statusOf = async (f: CancelFile) => (await db.case.findUniqueOrThrow({ where: { id: f.caseId } })).caseStatus;
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  /** Hesap başına borç eksi alacak. */
  const books = async (f: CancelFile) => {
    const net: Record<string, number> = {};
    for (const row of await db.accountingJournalLine.findMany({ where: { caseId: f.caseId } })) {
      net[row.accountCode] = Math.round(((net[row.accountCode] ?? 0) + Number(row.amount) * (row.direction === 'DEBIT' ? 1 : -1)) * 100) / 100;
    }
    return net;
  };
  const payout = async (f: CancelFile, amount: string) => {
    const dto = { caseId: f.caseId, caseClientId: f.links[0], amount, currency: 'TRY', idempotencyKey: randomUUID() };
    const asked = await w.post(w.admin, '/client-payouts/request', dto);
    if (!asked.body?.data?.approvalRequestId) return asked;
    await w.approve(asked.body.data.approvalRequestId);
    return w.post(w.admin, `/client-payouts/${asked.body.data.approvalRequestId}/finalize`, dto);
  };
  const paid = async (f: CancelFile, amount: string) => { const res = await payout(f, amount); expect([res.status, res.body.message]).toEqual([201, undefined]); };
  const distribute = async (f: CancelFile, collectionId: string, amount: string) => {
    await w.drain();
    const held = await db.collectionDisposition.findFirstOrThrow({ where: { collectionId } });
    for (const [who, step, body] of [[w.admin, 'recommend', { lines: [{ type: 'CLIENT_PAYABLE', amount, caseClientId: f.links[0] }] }], [w.second, 'approve', {}], [w.admin, 'post', {}]] as const) {
      const res = await w.post(who, `/collection-dispositions/${held.id}/${step}`, body);
      expect([step, res.status, res.body.message]).toEqual([step, 201, undefined]);
    }
  };
  const outstanding = async (f: CancelFile) => {
    const res = await w.get(w.admin, `/collection-dispositions/case/${f.caseId}/outstanding?caseClientId=${f.links[0]}&currency=TRY`);
    return Number((res.body.data ?? res.body).outstanding);
  };
  const offset = async (f: CancelFile, amount: string) => {
    const expenseRequestId = await w.expense(f, Number(amount));
    const res = await w.post(w.admin, '/client-offsets', {
      clientId: f.clients[0], currency: 'TRY', payableCaseId: f.caseId, payableCaseClientId: f.links[0], expenseCaseId: f.caseId, expenseRequestId, amount, idempotencyKey: randomUUID(),
    });
    expect([res.status, res.body.message]).toEqual([201, undefined]);
    return expenseRequestId;
  };
  const offsetsOf = async (f: CancelFile) => (await db.clientOffset.findMany({ where: { payableCaseId: f.caseId }, orderBy: { createdAt: 'asc' } })).map((row) => [row.kind, Number(row.amount)]);
  const refundRow = (f: CancelFile) => db.clientPayoutManualReversal.findFirstOrThrow({ where: { caseId: f.caseId } });
  const closeRow = async (f: CancelFile, body: object) => w.post(w.admin, `/client-payout-manual-reversals/${(await refundRow(f)).id}/close`, body);
  const refunded = async (f: CancelFile) => {
    const res = await closeRow(f, { closureMethod: 'REFUND', closureNote: 'Sentetik iade', evidenceRef: await w.evidence(f.caseId) });
    expect([res.status, res.body.message]).toEqual([201, undefined]);
  };

  describe('yeniden kayıt', () => {
    it.each(['CLIENT_PAYABLE', 'CONTRACTUAL_FEE_WITHHELD'])('dağıtılmış ama ödenmemiş tahsilat (%s) kuyruk işlendikten sonra yeniden kaydedilir', async (type) => {
      const f = await w.file();
      const d = await w.distributed(f, 777.43, type);
      await w.cancel(d.collectionId);
      const early = await reenter(f, d.collectionId);
      expect(sum(early)).toEqual([409, 'COLLECTION_REENTRY_DISTRIBUTION_NOT_REVERSED']);
      await w.drain();
      const again = await reenter(f, d.collectionId);
      expect([again.status, again.body.message]).toEqual([201, undefined]);
      expect(sum(await reenter(f, d.collectionId))).toEqual([409, 'COLLECTION_ALREADY_REENTERED']);
      expect((await books(f)).CASH_CLEARING).toBe(777.43);
    });

    it.each(['CLIENT_PAYABLE', 'CONTRACTUAL_FEE_WITHHELD'])('dağıtılmış tahsilat (%s) aynı anda dört kez yeniden kaydedilmek istenirse tek kayıt, tek defter ve tek dağıtım doğar', async (type) => {
      const f = await w.file();
      const d = await w.distributed(f, 777.43, type);
      await w.cancel(d.collectionId);
      await w.drain();
      const all = await Promise.all([1, 2, 3, 4].map(() => reenter(f, d.collectionId)));
      expect(all.map((res) => res.status).sort()).toEqual([201, 409, 409, 409]);
      const live = await db.collection.findMany({ where: { caseId: f.caseId, status: 'CONFIRMED' } });
      expect(live.map((row) => [row.replacesCollectionId, Number(row.amount)])).toEqual([[d.collectionId, 777.43]]);
      await w.drain();
      await w.drain();
      expect(await db.ledgerEntry.count({ where: { caseId: f.caseId, collectionId: live[0].id, entryType: 'PAYMENT' } })).toBe(1);
      expect(await db.collectionDisposition.count({ where: { collectionId: live[0].id } })).toBe(1);
      expect((await books(f)).CASH_CLEARING).toBe(777.43);
      if (type === 'CLIENT_PAYABLE') {
        expect(await outstanding(f)).toBe(0); // eski dağıtım geri alındı, yenisi henüz yapılmadı
        await distribute(f, live[0].id, '777.43');
        expect(await outstanding(f)).toBe(777.43);
      }
    });

    it('müvekkile ödenmiş para geri alınmadan yeniden kayıt kapalıdır', async () => {
      const f = await w.file();
      const d = await w.distributed(f, 777.43, 'CLIENT_PAYABLE');
      await paid(f, '100.43');
      await w.cancel(d.collectionId);
      expect(sum(await reenter(f, d.collectionId))).toEqual([409, 'COLLECTION_REENTRY_DISTRIBUTION_NOT_REVERSED']);
      await w.drain();
      expect(sum(await reenter(f, d.collectionId))).toEqual([409, 'COLLECTION_REENTRY_DISTRIBUTION_NOT_REVERSED']);
      await refunded(f);
      expect((await reenter(f, d.collectionId)).status).toBe(201);
    });

    it('iade takibi açılmamış ödeme payı varken yeniden kayıt kapalı kalır', async () => {
      const f = await w.file();
      const d = await w.distributed(f, 777.43, 'CLIENT_PAYABLE');
      await paid(f, '100.43');
      await w.cancel(d.collectionId);
      await w.drain();
      await db.clientPayoutManualReversal.deleteMany({ where: { caseId: f.caseId } });
      expect(sum(await reenter(f, d.collectionId))).toEqual([409, 'COLLECTION_REENTRY_DISTRIBUTION_NOT_REVERSED']);
    });
  });

  describe('müvekkilin iade ettiği ödeme', () => {
    const refundedFile = async () => {
      const f = await w.file();
      const d = await w.distributed(f, 777.43, 'CLIENT_PAYABLE');
      await paid(f, '100.43');
      await w.cancel(d.collectionId);
      await w.drain();
      return { f, d };
    };

    it('iade yevmiyeye girer, müvekkilin borcu kapanır ve yeniden kaydedilen tahsilatın tamamı ödenebilir', async () => {
      const { f, d } = await refundedFile();
      expect(await outstanding(f)).toBe(-100.43);
      await refunded(f);
      expect(await outstanding(f)).toBe(0);
      expect(await books(f)).toMatchObject({ CASH_CLEARING: 0, CLIENT_PAYABLE: 0 });
      const again = await reenter(f, d.collectionId);
      await distribute(f, again.body.id, '777.43');
      expect(await outstanding(f)).toBe(777.43);
      await paid(f, '777.43');
      expect(await books(f)).toMatchObject({ CASH_CLEARING: 0, CLIENT_PAYABLE: 0 });
      expect((await db.clientPayoutAllocation.findMany({ where: { collectionId: again.body.id } })).map((row) => Number(row.amount))).toEqual([777.43]);
    });

    it('özet, hareketler ve ekstre iadeyi aynı tutarla gösterir', async () => {
      const { f } = await refundedFile();
      await refunded(f);
      const summary = (await w.get(w.admin, `/clients/${f.clients[0]}/accounting/summary?currency=TRY`)).body;
      const text = JSON.stringify(summary);
      expect(text).toContain('"payableNet":"0"');
      const moves = (await w.get(w.admin, `/clients/${f.clients[0]}/accounting/movements?currency=TRY&pageSize=100`)).body;
      const items = (moves.data ?? moves).items as any[];
      expect(items.filter((row) => row.sourceType === 'CLIENT_PAYOUT').map((row) => [row.clientEffect, Number(row.amount)]).sort()).toEqual([['DECREASE_CLIENT_PAYABLE', 100.43], ['INCREASE_CLIENT_PAYABLE', 100.43]]);
      // Dosya ve müvekkil ekstresi: ödeme borç, iade alacak satırıdır ve kapanış sıfırdır
      const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
      const statements = new ClientStatementService(db as never, { log: async () => undefined, logInTransaction: async () => undefined } as never, (w as any).app.get(CaseBalanceService, { strict: false }));
      for (const collected of [
        await (statements as any).collectClientLevel(w.tenantId, f.clients[0], new Date(`${day(-2)}T00:00:00Z`), new Date(`${day(2)}T00:00:00Z`)),
        await (statements as any).collect(w.tenantId, f.caseId, f.clients[0], new Date(`${day(-2)}T00:00:00Z`), new Date(`${day(2)}T00:00:00Z`), false, f.links[0]),
      ]) {
        expect(collected.lines.filter((line: any) => /^ClientPayout/.test(line.refType)).map((line: any) => [line.refType, Number(line.debit), Number(line.credit)])).toEqual([['ClientPayout', 100.43, 0], ['ClientPayoutRefund', 0, 100.43]]);
        expect(Number(collected.closing)).toBe(0);
      }
      const later = await (statements as any).collectClientLevel(w.tenantId, f.clients[0], new Date(`${day(3)}T00:00:00Z`), new Date(`${day(4)}T00:00:00Z`));
      expect(Number(later.opening)).toBe(0);
      const dryRun = await new AccountingLedgerDryRunService(db as never).buildReport(w.tenantId, { caseId: f.caseId });
      expect(dryRun.entries.filter((entry) => entry.sourceType === 'CLIENT_PAYOUT')).toHaveLength(2);
      expect(dryRun.journalComparison).toMatchObject({ compared: true, mismatchedIdempotencyKeys: [], missingExpectedIdempotencyKeys: [] });
      expect(dryRun.journalComparison.unexpectedPersistedIdempotencyKeys.filter((key) => key.includes(':CLIENT_PAYOUT:'))).toEqual([]);
    });

    it('iade dayanak evraksız kapanmaz; başka dosyanın evrakı kabul edilmez ve iki kez kapanmaz', async () => {
      const { f } = await refundedFile();
      expect((await closeRow(f, { closureMethod: 'REFUND', closureNote: 'Sentetik iade' })).status).toBe(400);
      expect((await closeRow(f, { closureMethod: 'REFUND', evidenceRef: 'serbest metin' })).status).toBe(400);
      expect((await closeRow(f, { closureMethod: 'REFUND', evidenceRef: await w.evidence((await w.file()).caseId) })).status).toBe(400);
      expect((await refundRow(f)).status).toBe('OPEN');
      const evidenceRef = await w.evidence(f.caseId);
      const both = await Promise.all([1, 2].map(() => closeRow(f, { closureMethod: 'REFUND', evidenceRef })));
      expect(both.map((res) => res.status).sort()).toEqual([201, 409]);
      expect(await db.accountingJournalEntry.count({ where: { sourceType: 'CLIENT_PAYOUT', sourceAction: 'refunded', caseId: f.caseId } })).toBe(1);
      expect(await outstanding(f)).toBe(0);
    });

    it('sonraki ödemeden düşülecek (mahsup) iade borcu olarak kalır; yevmiyeye para girişi yazılmaz', async () => {
      const { f } = await refundedFile();
      expect((await closeRow(f, { closureMethod: 'OFFSET', closureNote: 'Sonraki ödemeden düşülecek' })).status).toBe(201);
      expect(await outstanding(f)).toBe(-100.43);
      expect(await books(f)).toMatchObject({ CASH_CLEARING: -100.43, CLIENT_PAYABLE: 100.43 });
    });
  });

  describe('müvekkil mahsubu', () => {
    it('dayanağı kalmayan mahsup iptalle birlikte geri alınır: masraf yeniden açılır, defter sıfırlanır', async () => {
      const f = await w.file();
      const d = await w.distributed(f, 777.43, 'CLIENT_PAYABLE');
      await offset(f, '500.43');
      await w.cancel(d.collectionId);
      expect(await offsetsOf(f)).toEqual([['APPLY', 500.43], ['REVERSAL', 500.43]]);
      expect(await outstanding(f)).toBe(0);
      expect(await books(f)).toMatchObject({ CLIENT_PAYABLE: 0, CASH_CLEARING: 0 });
      await w.drain();
      expect(await offsetsOf(f)).toHaveLength(2);
      expect((await reenter(f, d.collectionId)).status).toBe(201);
    });

    it('ödeme ile mahsup birlikteyse yalnız mahsup geri alınır; ödeme iade takibinde kalır', async () => {
      const f = await w.file();
      const d = await w.distributed(f, 777.43, 'CLIENT_PAYABLE');
      await offset(f, '500.43');
      await paid(f, '100.43');
      await w.cancel(d.collectionId);
      await w.drain();
      expect(await offsetsOf(f)).toEqual([['APPLY', 500.43], ['REVERSAL', 500.43]]);
      expect(await outstanding(f)).toBe(-100.43);
      await refunded(f);
      expect(await outstanding(f)).toBe(0);
    });

    it('başka tahsilatın karşıladığı mahsuba dokunulmaz', async () => {
      const f = await w.file();
      const d = await w.distributed(f, 777.43, 'CLIENT_PAYABLE');
      await w.distributed(f, 600, 'CLIENT_PAYABLE');
      await offset(f, '500.43');
      await w.cancel(d.collectionId);
      expect(await offsetsOf(f)).toEqual([['APPLY', 500.43]]);
      expect(await outstanding(f)).toBe(99.57);
    });
  });

  describe('U-MALI-3: takipte istenen ihtiyati haciz masrafı', () => {
    const http = (method: 'put' | 'delete', path: string, body: object = {}) => request((w as any).server)[method](`/api${path}`).set('Authorization', `Bearer ${w.admin.token}`).send(body);
    const cost = async () => {
      const f = await w.file();
      const order = (await w.post(w.admin, '/precautionary-orders', { caseId: f.caseId, courtName: 'Sentetik Mahkeme', decisionDate: '2026-09-01', securedAmount: 90000 })).body.id as string;
      const id = (await w.post(w.admin, `/precautionary-orders/${order}/costs`, { costType: 'HARC', amount: 777.43 })).body.id as string;
      const row = () => db.precautionaryCost.findUniqueOrThrow({ where: { id } });
      const claimId = (await row()).claimItemId as string;
      const claim = async () => { const item = await db.claimItem.findUniqueOrThrow({ where: { id: claimId } }); return [item.status, Number(item.demandedAmount ?? item.amount)]; };
      const edit = (body: object) => http('put', `/precautionary-orders/costs/${id}`, body);
      const approved = async (res: any) => { expect([200, 202]).toContain(res.status); expect((await w.approve(res.body.approvalRequestId ?? res.body.data?.approvalRequestId)).status).toBe(201); };
      const debt = async () => { const body = (await w.get(w.admin, `/cases/${f.caseId}/calculation-summary?date=2026-12-31`)).body; return (body.data ?? body).motorHesabi.paraBirimleri.find((entry: any) => entry.paraBirimi === 'TRY').kalanBorc; };
      return { f, order, id, claimId, row, claim, edit, approved, debt };
    };

    it('tutarı, talep işareti ve silinmesi alacak kaleminden ayrı değişmez; alacak kalemi iptal edilince ikisi de tamamlanır ve borç düşer', async () => {
      const c = await cost();
      expect(await c.debt()).toBe(90777.43);
      for (const body of [{ amount: 100.43 }, { isClaimedInEnforcement: false }, { costType: 'POSTA' }, { currency: 'USD' }]) {
        const res = await c.edit(body);
        expect([body, ...sum(res)]).toEqual([body, 409, 'PRECAUTIONARY_COST_CLAIM_MISMATCH']);
        expect(res.body.message).toMatch(/alacak kalemini/);
      }
      expect(sum(await http('delete', `/precautionary-orders/costs/${c.id}`))).toEqual([409, 'PRECAUTIONARY_COST_CLAIM_ACTIVE']);
      expect([Number((await c.row()).amount), (await c.row()).isClaimedInEnforcement, await c.claim()]).toEqual([777.43, true, ['ACTIVE', 777.43]]);
      expect((await c.edit({ description: 'Sentetik açıklama', amount: 777.43 })).status).toBe(200);

      await c.approved(await http('delete', `/claim-items/${c.claimId}`));
      expect(await c.claim()).toEqual(['CANCELLED', 777.43]);
      expect(await c.debt()).toBe(90000);
      expect(sum(await c.edit({ amount: 100.43 }))).toEqual([409, 'PRECAUTIONARY_COST_CLAIM_MISMATCH']);
      expect((await c.edit({ amount: 100.43, isClaimedInEnforcement: false })).status).toBe(200);
      expect((await c.edit({ isClaimedInEnforcement: true })).status).toBe(409);
      expect((await http('delete', `/precautionary-orders/costs/${c.id}`)).body).toEqual({ success: true });
      expect((await http('delete', `/precautionary-orders/${c.order}`)).body).toEqual({ success: true });
      expect(await c.claim()).toEqual(['CANCELLED', 777.43]);
    });

    it('alacak kaleminin onaylı düzeltmesinden sonra masraf aynı tutara getirilir', async () => {
      const c = await cost();
      await c.approved(await http('put', `/claim-items/${c.claimId}`, { amount: 100.43 }));
      expect(await c.claim()).toEqual(['ACTIVE', 100.43]);
      expect((await c.edit({ amount: 200.43 })).status).toBe(409);
      expect((await c.edit({ amount: 100.43 })).status).toBe(200);
      expect(await c.debt()).toBe(90100.43);
    });

    it('tahsilat varken ret, var olmayan bir yol önermez', async () => {
      const c = await cost();
      expect((await pay(c.f, 10.43)).status).toBe(201);
      const res = await http('delete', `/precautionary-orders/costs/${c.id}`);
      expect(res.status).toBe(409);
      expect(res.body.message).toMatch(/alacak kalemini/);
    });
  });

  describe('kapalı dosya', () => {
    const closed = async () => {
      const f = await w.file();
      await change(f, 'DERDEST');
      const id = (await pay(f, 90000)).body.id as string;
      return { f, id };
    };

    it('kapalı dosyada iptal istenemez; dosya kapanmadan açılan iptal onaylanamaz', async () => {
      const { f, id } = await closed();
      const approval = (await change(f, 'INFAZ')).body.approval.requestId;
      expect((await w.approve(approval)).status).toBe(201);
      expect(await statusOf(f)).toBe('INFAZ');
      const refused = await w.post(w.admin, `/collections/${id}/cancel`, { cancelReason: 'Sentetik iptal' });
      expect(sum(refused)).toEqual([409, 'COLLECTION_CANCEL_CASE_CLOSED']);
      expect(refused.body.message).toMatch(/yeniden aç/);
      // İptal talebi dosya kapanmadan önce açılmış gibi: onay anında da aynı engel
      await db.case.update({ where: { id: f.caseId }, data: { caseStatus: 'DERDEST' } });
      const ask = await w.requestCancel(id);
      await db.case.update({ where: { id: f.caseId }, data: { caseStatus: 'INFAZ' } });
      expect((await w.approve(ask)).status).toBe(409);
      expect((await db.collection.findUniqueOrThrow({ where: { id } })).status).toBe('CONFIRMED');
    });

    it.each<[string, (f: CancelFile) => Promise<unknown>, (f: CancelFile) => PromiseLike<unknown>]>([
      ...['MUVEKKILE_IADE', 'ACIZ', 'BATAK', 'MAHSUP', 'TEMLIK'].map((status): [string, (f: CancelFile) => Promise<unknown>, (f: CancelFile) => PromiseLike<unknown>] => [
        status, async (f) => w.approve((await change(f, status)).body.approval.requestId), (f) => change(f, 'DERDEST'),
      ]),
      ...['SULH', 'FERAGAT', 'AZIL'].map((status): [string, (f: CancelFile) => Promise<unknown>, (f: CancelFile) => PromiseLike<unknown>] => [status, (f) => change(f, status), (f) => change(f, 'DERDEST')]),
      ['eski durum alanı CLOSED', async (f) => write('put', f, { status: 'CLOSED' }), (f) => write('put', f, { status: 'ACTIVE' })],
      ['arşiv', async (f) => write('patch', f, { isArchived: true }), (f) => write('patch', f, { isArchived: false })],
    ])('%s: kapalı dosyada iptal borcu sessizce açmaz; dosya yeniden açılınca iptal edilir', async (name, close, reopen) => {
      const { f, id } = await closed();
      await close(f);
      const file = await db.case.findUniqueOrThrow({ where: { id: f.caseId } });
      expect(name === 'arşiv' ? file.isArchived : name.startsWith('eski') ? file.status : file.caseStatus).toBe(name === 'arşiv' ? true : name.startsWith('eski') ? 'CLOSED' : name);
      expect(sum(await w.post(w.admin, `/collections/${id}/cancel`, { cancelReason: 'Sentetik iptal' }))).toEqual([409, 'COLLECTION_CANCEL_CASE_CLOSED']);
      await reopen(f);
      const ask = await w.requestCancel(id);
      // İptal talebi beklerken dosya kapanmış gibi: onay anında da aynı engel
      const { caseStatus, status, isArchived } = file;
      await db.case.update({ where: { id: f.caseId }, data: { caseStatus, status, isArchived } });
      expect((await w.approve(ask)).status).toBe(409);
      expect((await db.collection.findUniqueOrThrow({ where: { id } })).status).toBe('CONFIRMED');
      await reopen(f);
      expect((await w.approve(ask)).status).toBe(201);
      expect((await db.collection.findUniqueOrThrow({ where: { id } })).status).toBe('CANCELLED');
    });

    it('U-MALI-5: eski durum alanı kapalı kalan dosyada ileti nedenini söyler; statü yeniden açılınca alan da açılır ve iptal tamamlanır', async () => {
      const { f, id } = await closed();
      const cancel = () => w.post(w.admin, `/collections/${id}/cancel`, { cancelReason: 'Sentetik iptal' });
      expect((await w.approve((await change(f, 'HITAM')).body.approval.requestId)).status).toBe(201);
      expect((await write('put', f, { status: 'CLOSED' })).status).toBe(200);
      const file = () => db.case.findUniqueOrThrow({ where: { id: f.caseId }, select: { caseStatus: true, status: true } });
      expect(await file()).toEqual({ caseStatus: 'HITAM', status: 'CLOSED' });
      // Bu düzeltmeden önce yeniden açılmış dosya: statü açık, eski alan kapalı
      await db.case.update({ where: { id: f.caseId }, data: { caseStatus: 'DERDEST' } });
      const refused = await cancel();
      expect(sum(refused)).toEqual([409, 'COLLECTION_CANCEL_CASE_CLOSED']);
      expect(refused.body.message).toMatch(/statüsü açık görünüyor ama eski durum alanı kapalı/);
      await db.case.update({ where: { id: f.caseId }, data: { caseStatus: 'HITAM' } });
      expect((await cancel()).body.message).not.toMatch(/eski durum alanı/);
      expect((await change(f, 'DERDEST')).status).toBe(201);
      expect(await file()).toEqual({ caseStatus: 'DERDEST', status: 'ACTIVE' });
      expect((await db.decisionLog.findFirstOrThrow({ where: { caseId: f.caseId, decisionType: 'STATUS_CHANGE' }, orderBy: { executedAt: 'desc' } })).decision).toContain('CLOSED -> ACTIVE');
      expect((await w.approve(await w.requestCancel(id))).status).toBe(201);
      expect((await db.collection.findUniqueOrThrow({ where: { id } })).status).toBe('CANCELLED');
      // Askıdaki dosya ve kapanış yönündeki değişiklik eski alana dokunmaz
      await db.case.update({ where: { id: f.caseId }, data: { status: 'SUSPENDED' } });
      expect((await change(f, 'ISLEMDE')).status).toBe(201);
      expect((await file()).status).toBe('SUSPENDED');
    });

    it('avans bakiyesi hareketlerden yüksekse ileti, uygulanamayan fark kaydına yönlendirmez', async () => {
      const { f } = await closed();
      const account = await db.caseBalance.create({ data: { tenantId: w.tenantId, caseId: f.caseId, balance: 5300, currency: 'TRY' } as never });
      await db.balanceLedger.create({ data: { tenantId: w.tenantId, caseBalanceId: account.id, type: 'CREDIT', amount: 5000, currency: 'TRY', source: 'topup', createdById: w.admin.userId } as never });
      const refused = await change(f, 'INFAZ');
      expect(sum(refused)).toEqual([409, 'CASE_CLOSE_FINANCE_BLOCKED']);
      expect(refused.body.message).toMatch(/yüksek/);
      expect(refused.body.message).toMatch(/programda.*işlem yok/);
      expect(refused.body.message).not.toMatch(/nedenini kaydedin/);
      const correction = await w.post(w.admin, `/cases/${f.caseId}/balance/difference`, { amount: '300', clientId: f.clients[0], reason: 'Sentetik fark', documentRef: await w.evidence(f.caseId) });
      expect(sum(correction)).toEqual([409, 'ADVANCE_DIFFERENCE_SURPLUS']);
      expect(correction.body.message).toMatch(/programda.*işlem yok/);
      await db.caseBalance.update({ where: { id: account.id }, data: { balance: 4700 } });
      expect((await change(f, 'INFAZ')).body.message).toMatch(/nedenini kaydedin/);
    });

    it('durum ve kur türü birlikte değişirken gelen tahsilat: iki istek sırayla tamamlanır', async () => {
      const g = await w.file();
      await change(g, 'DERDEST');
      await db.case.update({ where: { id: g.caseId }, data: { currency: 'USD', fxClaimForm: 'FIILI_ODEME_KURU', fxRateType: 'EFEKTIF_SATIS' } as never });
      await db.claimItem.updateMany({ where: { caseId: g.caseId }, data: { currency: 'USD' } });
      let payment: any; let file: any;
      await db.$transaction(async (tx) => {
        // Mahsup kilidi dışarıdan tutulur: önce tahsilat, sonra dosya isteği sıraya girer.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${g.caseId}, 0))`;
        payment = pay(g, 777.43, { currency: 'USD' }).then((res: any) => res);
        await wait(1500);
        file = write('put', g, { status: 'SUSPENDED', fxRateType: 'DOVIZ_SATIS' }).then((res: any) => res);
        await wait(1500);
      }, { timeout: 60_000 });
      const [paidRes, fileRes] = [await payment, await file];
      expect(paidRes.status).toBe(201);
      // Aynı para birimindeki ödeme kurla sayılmadığı için kur türü değişebilir: iki istek de tamamlanır
      expect([fileRes.status, fileRes.body.message]).toEqual([200, undefined]);
      expect(await db.collection.count({ where: { caseId: g.caseId } })).toBe(1);
      expect(await db.case.findUniqueOrThrow({ where: { id: g.caseId } })).toMatchObject({ status: 'SUSPENDED', fxRateType: 'DOVIZ_SATIS' });
    });

    it('takipte istenen ihtiyati haciz masrafı silinirken gelen tahsilat: iki istek sırayla tamamlanır', async () => {
      const f = await w.file();
      const order = await w.post(w.admin, '/precautionary-orders', { caseId: f.caseId, courtName: 'Sentetik Mahkeme', decisionDate: '2026-02-02', securedAmount: 777.43 });
      expect([order.status, order.body.message]).toEqual([201, undefined]);
      const cost = await w.post(w.admin, `/precautionary-orders/${order.body.id}/costs`, { costType: 'HARC', amount: 100.43 });
      expect([cost.status, cost.body.message]).toEqual([201, undefined]);
      expect((await db.precautionaryCost.findUniqueOrThrow({ where: { id: cost.body.id } })).claimItemId).toBeTruthy();
      let payment: any; let removal: any;
      await db.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${f.caseId}, 0))`;
        payment = pay(f, 777.43).then((res: any) => res);
        await wait(1500);
        removal = w.remove(w.admin, `/precautionary-orders/costs/${cost.body.id}`).then((res: any) => res);
        await wait(1500);
      }, { timeout: 60_000 });
      const [paidRes, removed] = [await payment, await removal];
      expect(paidRes.status).toBe(201);
      expect(sum(removed)).toEqual([409, 'CASE_RECORD_DELETE_RESTRICTED']);
    });

    it('avans hesabında açıklanamayan fark varken dosya kapanmaz', async () => {
      const { f } = await closed();
      const account = await db.caseBalance.create({ data: { tenantId: w.tenantId, caseId: f.caseId, balance: 4700, currency: 'TRY' } as never });
      await db.balanceLedger.create({ data: { tenantId: w.tenantId, caseBalanceId: account.id, type: 'CREDIT', amount: 5000, currency: 'TRY', source: 'topup', createdById: w.admin.userId } as never });
      const refused = await change(f, 'INFAZ');
      expect(sum(refused)).toEqual([409, 'CASE_CLOSE_FINANCE_BLOCKED']);
      expect(refused.body.message).toMatch(/avans/i);
      expect((await w.get(w.admin, `/collections/check-completion/${f.caseId}`)).body.canClose ?? false).toBe(false);
      await db.caseBalance.update({ where: { id: account.id }, data: { balance: 5000 } });
      expect((await change(f, 'INFAZ')).body.approval?.requestId).toBeTruthy();
    });

    it('kapanış onayı ile aynı anda gelen tahsilat kapalı dosyaya yazılmaz', async () => {
      const { f } = await closed();
      const approval = (await change(f, 'HITAM')).body.approval.requestId;
      let late: any;
      await db.$transaction(async (tx) => {
        // Mahsup kilidi dışarıdan tutulur: yalnız iki işlemin sırasını belirler, kayıt yazmaz.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${f.caseId}, 0))`;
        late = pay(f, 777.43).then((res: any) => res);
        await wait(2000);
        expect((await w.approve(approval)).status).toBe(201);
      }, { timeout: 60_000 });
      expect((await late).status).toBe(400);
      expect(await statusOf(f)).toBe('HITAM');
      expect(await db.collection.count({ where: { caseId: f.caseId, status: 'CONFIRMED' } })).toBe(1);
    });
  });

  it('banka hareketi: iptal edilen tahsilata yeniden eşleştirme "başarılı" demez; yeniden kayıt hareketi yeni tahsilata taşır', async () => {
    const f = await w.file();
    const at = new Date('2026-11-10T09:30:00.000Z');
    const account = await db.bankAccount.create({ data: { tenantId: w.tenantId, bankCode: '0001', bankName: 'Sentetik Banka', iban: `TR00${randomUUID().replace(/-/g, '').slice(0, 20)}`, ownerType: 'TENANT', ownerName: 'Sentetik Büro' } });
    const proof = await db.bankSettlementEvidence.create({ data: { tenantId: w.tenantId, idempotencyKey: randomUUID(), source: 'SETTLEMENT_VERIFIER', actorId: 'sentetik-aktor', outcome: 'SETTLED', evidenceReference: 'sentetik', evidenceHash: 'a'.repeat(64), observedAt: at, recordedAt: new Date() } as never });
    const move = await db.bankTransaction.create({ data: { tenantId: w.tenantId, bankAccountId: account.id, transactionDate: new Date('2026-11-10T00:00:00Z'), amount: 777.43, transactionType: 'INCOMING', candidateStatus: 'SETTLED', externalSettledAt: at, settlementEvidenceId: proof.id, counterpartyName: 'Sentetik Gönderen', bankReferenceId: randomUUID() } as never });
    const match = () => w.post(w.admin, `/bank/transactions/${move.id}/match`, { caseId: f.caseId });
    expect((await match()).status).toBe(201);
    const id = (await db.bankTransaction.findUniqueOrThrow({ where: { id: move.id } })).matchedCollectionId as string;
    await distribute(f, id, '777.43');
    await w.cancel(id);
    const refused = await match();
    expect(sum(refused)).toEqual([409, 'BANK_TRANSACTION_COLLECTION_CANCELLED']);
    expect(refused.body.message).toMatch(/yeniden kaydet/i);
    await w.drain();
    const again = await reenter(f, id);
    expect(again.status).toBe(201);
    expect((await db.bankTransaction.findUniqueOrThrow({ where: { id: move.id } })).matchedCollectionId).toBe(again.body.id);
    expect((await match()).status).toBe(201);
  });

  it('teminat: yeniden kayıt teminatın bağını taşır; iptal edilmiş tahsilata bağlı teminat yeni ödemeye bağlanabilir', async () => {
    const deposit = async (f: CancelFile) => (await w.post(w.admin, `/cases/${f.caseId}/security-deposits`, {
      basis: 'STAY_OF_EXECUTION', form: 'CASH', amount: 5000, currency: 'TRY', depositedAt: '2026-10-01', depositorName: 'Sentetik', heldBy: 'Sentetik İcra',
    })).body.id as string;
    const close = (f: CancelFile, id: string, collectionId: string) => w.post(w.admin, `/cases/${f.caseId}/security-deposits/${id}/close`, { outcome: 'PAID_TO_CREDITOR', closedAt: '2026-11-11', reason: 'Sentetik ödeme', collectionId });
    const linked = async (id: string) => (await db.caseSecurityDeposit.findUniqueOrThrow({ where: { id } })).collectionId;

    const f = await w.file();
    const id = await deposit(f);
    const first = (await pay(f, 777.43)).body.id;
    expect((await close(f, id, first)).status).toBe(201);
    expect((await close(f, id, (await pay(f, 100.43)).body.id)).status).toBe(409); // ödemesi duran teminatın bağı değişmez
    await w.cancel(first);
    const again = await reenter(f, first);
    expect(await linked(id)).toBe(again.body.id);
    await w.cancel(again.body.id);
    const other = (await pay(f, 777.43)).body.id;
    expect((await close(f, id, other)).status).toBe(201);
    expect(await linked(id)).toBe(other);
  });

  it('dağıtım satırları bozuk ya da türü tanınmıyorsa istek 400 ile durur', async () => {
    const f = await w.file();
    await pay(f, 777.43);
    await w.drain();
    const held = await db.collectionDisposition.findFirstOrThrow({ where: { caseId: f.caseId } });
    const line = { type: 'CLIENT_PAYABLE', amount: '777.43', caseClientId: f.links[0] };
    for (const lines of [[{ ...line, type: 'YOK' }], 'x', { 0: line }, [null], ['x'], [{ ...line, type: undefined }], [{ ...line, note: { x: 1 } }], [{ ...line, note: 5 }], [{ ...line, note: ['x'] }],
      [{ ...line, amount: '777.425' }, { ...line, amount: '0.005' }]]) {
      const res = await w.post(w.admin, `/collection-dispositions/${held.id}/recommend`, { lines });
      expect([JSON.stringify(lines), res.status]).toEqual([JSON.stringify(lines), 400]);
    }
    expect((await w.post(w.admin, `/collection-dispositions/${held.id}/recommend`, { lines: [line] })).status).toBe(201);
  });
});
