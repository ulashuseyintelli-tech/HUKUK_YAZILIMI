import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { revokeClientFinance } from '../../../../test/finance-access';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CancelFile, CollectionCancelWorld } from '../../collection/__tests__/collection-cancel-world.fixture';
import type { Person } from '../../work-scope-permission/__tests__/client-finance-world.fixture';

jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('stub'); } }));

/**
 * Owner kararı S16-A (31.12.2026), ikinci ve üçüncü yol: elle muhasebe fişi ve genel ters kayıt dayanak evrak ve FARKLI bir ikinci
 * kişinin onayını ister; onaysız fiş yazılmaz ve mizana girmez. Genel ters kayıt yalnız elle yazılmış, terslenmemiş fişte işler.
 * Talep, onay, tahsilat ve iptal ürünün kendi uçlarından geçer; denge mizandan okunur. Bütün kayıtlar sentetiktir.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Manual journal approval acceptance requires disposable TEST_DATABASE_URL in CI.');

(url ? describe : describe.skip)('elle muhasebe fişi ve ters kaydı: belge + ikinci kişi (HTTP + PostgreSQL)', () => {
  jest.setTimeout(300_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new CollectionCancelWorld(db, url!);
  beforeAll(() => w.start());
  afterAll(async () => { await w.stop(); await db.$disconnect(); });

  /** Mizanın hesap netleri (borç − alacak); sıfır hesaplar düşer. Borç = alacak her çağrıda ayrıca aranır. */
  const net = async (file: CancelFile): Promise<Record<string, string>> => {
    const { status, body } = await w.get(w.admin, `/accounting-journal/trial-balance?caseId=${file.caseId}&currency=TRY`);
    expect(status).toBe(200);
    for (const total of body.totals) expect([total.balanced, total.debit]).toEqual([true, total.credit]);
    return Object.fromEntries(body.rows
      .map((row: { accountCode: string; netDebit: string; netCredit: string }) => [row.accountCode, row.netCredit === '0.00' ? row.netDebit : `-${row.netCredit}`])
      .filter(([, value]: [string, string]) => value !== '0.00'));
  };
  const entries = (file: CancelFile) => db.accountingJournalEntry.findMany({
    where: { tenantId: w.tenantId, OR: [{ caseId: file.caseId }, { lines: { some: { caseId: file.caseId } } }] }, include: { lines: { orderBy: { lineNo: 'asc' } } }, orderBy: { id: 'asc' },
  });
  const entryBody = (file: CancelFile, evidenceRef: string | undefined, extra: object = {}) => {
    const line = { amount: '777.43', caseId: file.caseId, clientId: file.clients[0], caseClientId: file.links[0] };
    return {
      idempotencyKey: randomUUID(), sourceName: 'sentetik', reason: 'Sentetik düzeltme gerekçesi', caseId: file.caseId, evidenceRef, amount: '777.43', currency: 'TRY',
      lines: [{ accountCode: 'CASH_CLEARING', direction: 'DEBIT', ...line }, { accountCode: 'CLIENT_PAYABLE', direction: 'CREDIT', ...line }], ...extra,
    };
  };
  const ask = (body: object, who: Person = w.admin) => w.post(who, '/accounting-journal/entries/manual-adjustments', body);
  const reverse = (entryId: string, body: object, who: Person = w.admin) => w.post(who, `/accounting-journal/entries/${entryId}/reverse`, body);
  const pending = (res: { status: number; body: Record<string, string> }): string => {
    expect([res.status, res.body.status, res.body.message]).toEqual([201, 'PENDING_APPROVAL', expect.any(String)]);
    return res.body.officeApprovalRequestId;
  };
  const approveAs = (who: Person, id: string) => w.post(who, `/office-approvals/${id}/approve`, {});
  const reversalBody = async (file: CancelFile) => ({ reason: 'Sentetik ters kayıt gerekçesi', caseId: file.caseId, evidenceRef: await w.evidence(file.caseId) });
  /** Onaylanmış elle fiş; fişin kimliğini döner. */
  const recorded = async (file: CancelFile): Promise<string> => {
    const body = entryBody(file, await w.evidence(file.caseId));
    expect((await approveAs(w.second, pending(await ask(body)))).status).toBe(201);
    return (await db.accountingJournalEntry.findFirstOrThrow({ where: { tenantId: w.tenantId, sourceId: body.idempotencyKey } })).id;
  };

  it('elle fiş onaya kadar yazılmaz ve mizana girmez; ikinci kişi onaylayınca bir kez yazılır', async () => {
    const file = await w.file();
    const body = entryBody(file, await w.evidence(file.caseId));
    const id = pending(await ask(body));
    expect(pending(await ask(body))).toBe(id); // aynı talep ikinci kez açılmaz
    expect([await entries(file), await net(file)]).toEqual([[], {}]);

    const own = await approveAs(w.admin, id);
    expect([own.status, own.body.code]).toEqual([400, 'SELF_APPROVAL_FORBIDDEN']);
    expect(await entries(file)).toEqual([]);

    expect((await approveAs(w.second, id)).status).toBe(201);
    expect(await net(file)).toEqual({ CASH_CLEARING: '777.43', CLIENT_PAYABLE: '-777.43' });
    const [entry, ...rest] = await entries(file);
    expect(rest).toEqual([]);
    expect(entry.metadata).toMatchObject({ evidenceRef: body.evidenceRef, evidenceCaseId: file.caseId, officeApprovalRequestId: id, approvedById: w.second.userId, authorizationMode: 'OFFICE_APPROVAL_SECOND_PERSON' });
    expect(entry.postedById).toBe(w.admin.userId);
    expect(await db.auditLog.count({ where: { tenantId: w.tenantId, action: 'ACCOUNTING_JOURNAL_MANUAL_ADJUSTMENT_RECORDED', entityId: entry.id } })).toBe(1);

    const again = await ask(body);
    expect([again.status, again.body.code]).toEqual([409, 'ACCOUNTING_JOURNAL_MANUAL_ADJUSTMENT_ALREADY_RECORDED']);
    expect((await approveAs(w.second, id)).status).toBeGreaterThanOrEqual(400);
    expect(await entries(file)).toEqual([entry]);
  });

  it('belgesiz, var olmayan ya da başka dosyanın evrakına dayanan fiş ve dengesiz fiş talep bile olamaz', async () => {
    const [file, other] = [await w.file(), await w.file()];
    const good = await w.evidence(file.caseId);
    const requests = () => db.officeApprovalRequest.count({ where: { tenantId: w.tenantId } });
    const before = await requests();
    const lines = entryBody(file, good).lines;
    const refused: [string, object, number][] = [
      ['belgesiz', entryBody(file, undefined), 400],
      ['var olmayan evrak', entryBody(file, 'yok'), 400],
      ['başka dosyanın evrakı', entryBody(file, await w.evidence(other.caseId)), 400],
      ['satırlarda olmayan dosya', entryBody(file, await w.evidence(other.caseId), { caseId: other.caseId }), 400],
      ['dengesiz', entryBody(file, good, { lines: [lines[0], { ...lines[1], amount: '700.00' }] }), 409],
    ];
    for (const [label, body, status] of refused) expect([label, (await ask(body)).status]).toEqual([label, status]);
    expect([await requests(), await entries(file)]).toEqual([before, []]);
  });

  it('aynı kişinin ikinci hesabı onaylayamaz; reddedilen talep fiş yazmaz', async () => {
    const file = await w.file();
    const twin = await w.person('ikiz', 'USER', 'PARTNER', '10000000146'); // talep edenle aynı kimlik numarası
    await w.allow(twin, file.clients[0]);
    await db.caseLawyer.create({ data: { caseId: file.caseId, lawyerId: twin.lawyerId } });
    const id = pending(await ask(entryBody(file, await w.evidence(file.caseId))));
    const own = await approveAs(twin, id);
    expect([own.status, own.body.code]).toEqual([400, 'SELF_APPROVAL_FORBIDDEN']);
    expect((await w.post(w.second, `/office-approvals/${id}/reject`, { note: 'Sentetik ret' })).status).toBe(201);
    expect([await entries(file), await net(file)]).toEqual([[], {}]);
    await db.lawyer.update({ where: { id: twin.lawyerId }, data: { tckn: null } }); // öteki testlerde kimlik çakışması kalmasın
  });

  it('onay ânında evrak silinmişse ya da talep edenin mali izni kalkmışsa fiş yazılmaz', async () => {
    const file = await w.file();
    const gone = await w.evidence(file.caseId);
    const lost = pending(await ask(entryBody(file, gone)));
    await db.caseDocument.delete({ where: { id: gone } });
    const missing = await approveAs(w.second, lost);
    expect([missing.status, missing.body.code]).toEqual([400, 'ADVANCE_EVIDENCE_INVALID']);

    const id = pending(await ask(entryBody(file, await w.evidence(file.caseId))));
    await revokeClientFinance(db, w.tenantId, w.admin.userId, file.clients[0]);
    const revoked = await approveAs(w.second, id);
    expect([revoked.status, revoked.body.code]).toEqual([409, 'OFFICE_APPROVAL_REQUESTER_NOT_AUTHORIZED']);
    await w.allow(w.admin, file.clients[0]);
    expect([await entries(file), await net(file)]).toEqual([[], {}]);
  });

  it('elle fişin ters kaydı belge ve ikinci kişiyle bir kez yazılır; mizan sıfırlanır', async () => {
    const file = await w.file();
    const entryId = await recorded(file);
    const before = await entries(file);
    const bare = await reverse(entryId, { reason: 'Sentetik ters kayıt gerekçesi' });
    expect(bare.status).toBe(400);
    const first = pending(await reverse(entryId, await reversalBody(file)));
    const second = pending(await reverse(entryId, await reversalBody(file))); // başka evrakla ikinci talep
    expect((await approveAs(w.admin, first)).body.code).toBe('SELF_APPROVAL_FORBIDDEN');
    expect(await entries(file)).toEqual(before);

    expect((await approveAs(w.second, first)).status).toBe(201);
    expect(await net(file)).toEqual({});
    const after = await entries(file);
    expect(after).toHaveLength(2);
    expect(after.find((entry) => entry.id === entryId)).toEqual(before[0]);
    const duplicate = await approveAs(w.second, second); // mükerrer onay
    expect([duplicate.status, duplicate.body.code]).toEqual([409, 'ACCOUNTING_JOURNAL_REVERSAL_ALREADY_REVERSED']);
    const again = await reverse(entryId, await reversalBody(file));
    expect([again.status, again.body.code]).toEqual([409, 'ACCOUNTING_JOURNAL_REVERSAL_ALREADY_REVERSED']);
    const reversalId = after.find((entry) => entry.reversalOfEntryId === entryId)!.id;
    const nested = await reverse(reversalId, await reversalBody(file));
    expect([nested.status, nested.body.code]).toEqual([409, 'ACCOUNTING_JOURNAL_REVERSAL_ORIGINAL_NOT_REVERSIBLE']);
    expect([await entries(file), await net(file)]).toEqual([after, {}]);
  });

  it('tahsilat ve dağıtım fişi genel uçtan ters çevrilemez; iptal ikisini de kapatır', async () => {
    const file = await w.file();
    const { collectionId } = await w.distributed(file, 777.43, 'CLIENT_PAYABLE');
    const before = await entries(file);
    expect(before.map((entry) => entry.sourceType).sort()).toEqual(['COLLECTION', 'COLLECTION_DISPOSITION_LINE']);
    for (const entry of before) {
      const res = await reverse(entry.id, await reversalBody(file));
      expect([entry.sourceType, res.status, res.body.code]).toEqual([entry.sourceType, 409, 'ACCOUNTING_JOURNAL_REVERSAL_SOURCE_OWNED']);
      expect(res.body.message).toContain('tahsilat iptal edildiğinde');
    }
    expect([await entries(file), await net(file)]).toEqual([before, { CASH_CLEARING: '777.43', CLIENT_PAYABLE: '-777.43' }]);
    await w.cancel(collectionId);
    expect(await net(file)).toEqual({});
  });

  it('karardan önce genel uçtan terslenmiş tahsilat iptal edilince kasa eksiye düşmez', async () => {
    const file = await w.file();
    const { collectionId } = await w.distributed(file, 777.43, 'CLIENT_PAYABLE');
    const { reverseAccountingJournalEntryInTransaction, AccountingJournalWriterService } = await import('..');
    const writer = (w as unknown as { app: { get(type: unknown, options: object): never } }).app.get(AccountingJournalWriterService, { strict: false });
    for (const entry of await entries(file)) {
      await db.$transaction((tx) => reverseAccountingJournalEntryInTransaction(tx, writer, w.tenantId, w.admin.userId, entry.id, { reason: 'Sentetik eski ters kayıt' }));
    }
    expect(await net(file)).toEqual({});
    await w.cancel(collectionId);
    await w.drain();
    expect(await net(file)).toEqual({});
  });

  it('dosya listesi fişi, belgesini ve bekleyen talebi verir; onaysız eski kayıt ayrılır; mali izni olmayana hiçbir şey söylenmez', async () => {
    const file = await w.file();
    const entryId = await recorded(file);
    const list = (who: Person) => w.get(who, `/accounting-journal/cases/${file.caseId}/manual-adjustments`);
    pending(await ask(entryBody(file, await w.evidence(file.caseId))));
    pending(await reverse(entryId, await reversalBody(file)));
    const { status, body } = await list(w.admin);
    expect(status).toBe(200);
    expect(body).toMatchObject({ canRequest: true, pendingEntries: 1, parties: [{ caseClientId: file.links[0], clientId: file.clients[0], name: expect.stringContaining('Sentetik') }] });
    expect(body.documents.length).toBe(3);
    expect(body.rows).toEqual([expect.objectContaining({
      id: entryId, currency: 'TRY', reason: 'Sentetik düzeltme gerekçesi', documentTitle: 'Sentetik dekont', secondPersonApproved: true, reversed: false, reversalPending: true,
      lines: [
        { accountCode: 'CASH_CLEARING', direction: 'DEBIT', amount: '777.43', label: expect.stringContaining('Sentetik') },
        { accountCode: 'CLIENT_PAYABLE', direction: 'CREDIT', amount: '777.43', label: expect.stringContaining('Sentetik') },
      ],
    })]);

    await db.accountingJournalEntry.update({ where: { id: entryId }, data: { metadata: { reason: 'Eski gerekçe' } } });
    expect((await list(w.admin)).body.rows).toEqual([expect.objectContaining({ id: entryId, secondPersonApproved: false, documentTitle: null, reason: 'Eski gerekçe' })]);

    await db.caseLawyer.create({ data: { caseId: file.caseId, lawyerId: w.partner.lawyerId } });
    const hidden = await list(w.partner);
    expect(hidden.status).toBe(403);
    expect(JSON.stringify(hidden.body)).not.toMatch(/777|Sentetik/);
  });
});
