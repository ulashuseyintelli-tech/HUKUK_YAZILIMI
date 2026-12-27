import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CancelFile, CollectionCancelWorld } from './collection-cancel-world.fixture';

jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('stub'); } }));

/**
 * Mali inceleme M-1: iptal edilen tahsilat İPTAL ANINDA para sayılmaz. Olay kuyruğu işlenmeden de avans ayrılamaz, harcanamaz ve ekstre
 * devrine girmez; kuyruk sonradan işlenince sonuç değişmez, ters kayıtlar bir kez yazılır.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Collection cancel effect requires disposable TEST_DATABASE_URL in CI.');
const DAY = 86_400_000;

(url ? describe : describe.skip)('tahsilat iptali anında etkilidir (HTTP + PostgreSQL)', () => {
  jest.setTimeout(300_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new CollectionCancelWorld(db, url!);
  beforeAll(() => w.start());
  afterAll(async () => { await w.stop(); await db.$disconnect(); });

  const balance = (file: CancelFile, path: string, body: object) => request(w.server).post(`/api/cases/${file.caseId}/balance/${path}`)
    .set('Authorization', `Bearer ${w.admin.token}`).set('Idempotency-Key', randomUUID()).send({ currency: 'TRY', source: 'manual', ...body });
  const available = async (file: CancelFile, client: number) => {
    const res = await w.get(w.admin, `/cases/${file.caseId}/balance/ownership`);
    expect(res.status).toBe(200);
    return Number(res.body.clients.find((c: { id: string }) => c.id === file.clients[client]).availableAdvance);
  };
  const marker = (id: string) => db.collectionDisposition.findUniqueOrThrow({ where: { id }, select: { status: true, manualReversalRequiredAt: true, manualReversalReason: true, manualReversalSourceActionId: true } });

  /** A'nın 700 avansı dosyada durur; B'nin 500'ü kesinleşmiş avans mahsubundan gelir ve ayrılmadan harcanamaz. */
  const offsetFile = async () => {
    const file = await w.file(2);
    expect((await balance(file, 'credit', { amount: 700, clientId: file.clients[0] })).status).toBe(201);
    const posted = await w.distributed(file, 500, 'OFFSET_CLIENT_ADVANCE', 1);
    const ledgerId = (await db.balanceLedger.findFirstOrThrow({ where: { caseBalance: { caseId: file.caseId }, source: { startsWith: 'disposition_line:' } } })).id;
    const ask = async () => w.post(w.admin, `/cases/${file.caseId}/balance/ledger/${ledgerId}/offset-split`, {
      closedAmount: '0', freeAmount: '500', reason: 'Sentetik ayrım gerekçesi', documentRef: await w.evidence(file.caseId), clientNamedInDocument: true,
    });
    const spend = () => balance(file, 'debit', { amount: 500, clientId: file.clients[1] });
    return { file, ask, spend, ...posted };
  };
  const refused = async (x: Awaited<ReturnType<typeof offsetFile>>) => {
    expect(await available(x.file, 1)).toBe(0);
    const spent = await x.spend();
    expect([spent.status, spent.body.code]).toEqual([400, 'ADVANCE_CLIENT_INSUFFICIENT']);
  };

  it('iptalden sonra, kuyruk işlenmeden: mahsup satırı serbest avansa ayrılamaz, pay harcanamaz', async () => {
    const x = await offsetFile();
    await w.cancel(x.collectionId);
    const asked = await x.ask();
    const decided = asked.status === 201 ? (await w.approve(asked.body.officeApprovalRequestId)).status : asked.status;
    expect(decided).toBeGreaterThanOrEqual(400);
    await refused(x);
  });

  it('ayrım talebi beklerken iptal: onay reddedilir, pay serbest kalmaz', async () => {
    const x = await offsetFile();
    const asked = await x.ask();
    expect(asked.status).toBe(201);
    await w.cancel(x.collectionId);
    expect((await w.approve(asked.body.officeApprovalRequestId)).status).toBeGreaterThanOrEqual(400);
    await refused(x);
  });

  it('ayrılmış pay iptal anında harcanamaz olur; kuyruk sonradan işlenince sonuç aynıdır', async () => {
    const x = await offsetFile();
    const asked = await x.ask();
    expect((await w.approve(asked.body.officeApprovalRequestId)).status).toBe(201);
    expect(await available(x.file, 1)).toBe(500);
    await w.cancel(x.collectionId);
    await refused(x);
    await w.drain();
    await refused(x);
    expect(await available(x.file, 0)).toBe(700);
  });

  it('ayrım onayı ile iptal onayı aynı anda: hangisi önce yazarsa yazsın pay serbest kalmaz', async () => {
    for (let i = 0; i < 6; i++) {
      const x = await offsetFile();
      const asked = await x.ask();
      const cancelId = await w.requestCancel(x.collectionId);
      const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      const [, cancelled] = await Promise.all([
        wait(i % 2 ? i * 8 : 0).then(() => w.approve(asked.body.officeApprovalRequestId)),
        wait(i % 2 ? 0 : i * 8).then(() => w.approve(cancelId)),
      ]);
      expect([i, cancelled.status]).toEqual([i, 201]);
      await refused(x);
    }
  });

  it('dosya ve genel ekstre: önceki dönemde kesinleşip iptal edilen pay devre girmez', async () => {
    const file = await w.file();
    const x = await w.distributed(file, 777.43, 'CLIENT_PAYABLE');
    await db.collectionDisposition.update({ where: { id: x.dispositionId }, data: { postedAt: new Date(Date.now() - 40 * DAY) } });
    const openings = async () => {
      const period = { periodStart: new Date(Date.now() - 2 * DAY).toISOString(), periodEnd: new Date(Date.now() + DAY).toISOString() };
      const own = await w.post(w.admin, `/client-statements/case/${file.caseId}`, { ...period, clientId: file.clients[0] });
      const all = await w.post(w.admin, `/client-statements/client/${file.clients[0]}`, period);
      expect([own.status, all.status]).toEqual([201, 201]);
      return [own, all].flatMap(({ body }) => [Number(body.openingBalance), Number(body.closingBalance)]);
    };
    expect(await openings()).toEqual([777.43, 777.43, 777.43, 777.43]);
    await w.cancel(x.collectionId);
    expect(await openings()).toEqual([0, 0, 0, 0]);
    await w.drain();
    expect(await openings()).toEqual([0, 0, 0, 0]);
  });

  it('işaret ve ters fiş iptalle aynı işlemde yazılır; kuyruk işlenirken işaretin zamanı korunur, ikinci ters fiş yazılmaz', async () => {
    const file = await w.file();
    const x = await w.distributed(file, 777.43, 'CLIENT_PAYABLE');
    const journals = () => db.accountingJournalEntry.count({ where: { tenantId: w.tenantId, caseId: file.caseId, reversalOfEntryId: { not: null } } });
    await w.cancel(x.collectionId);
    const { cancelledAt } = await db.collection.findUniqueOrThrow({ where: { id: x.collectionId } });
    const first = await marker(x.dispositionId);
    expect([first.status, first.manualReversalRequiredAt, first.manualReversalSourceActionId]).toEqual(['POSTED', cancelledAt, null]);
    const after = await journals();
    expect(after).toBe(1);
    await w.drain();
    expect(await journals()).toBe(after);
    const second = await marker(x.dispositionId);
    expect([second.status, second.manualReversalRequiredAt]).toEqual(['POSTED', cancelledAt]);
    expect(second.manualReversalSourceActionId).toEqual(expect.any(String));
    await w.drain();
    expect([await journals(), await marker(x.dispositionId)]).toEqual([after, second]);
  });

  it('iptal edilmeyen tahsilatın payı ve öteki dosyanın dağıtımı değişmez', async () => {
    const [x, other] = [await offsetFile(), await offsetFile()];
    const asked = await other.ask();
    expect((await w.approve(asked.body.officeApprovalRequestId)).status).toBe(201);
    await w.cancel(x.collectionId);
    expect(await available(other.file, 1)).toBe(500);
    expect((await marker(other.dispositionId)).manualReversalRequiredAt).toBeNull();
    expect((await other.spend()).status).toBe(201);
  });
});
