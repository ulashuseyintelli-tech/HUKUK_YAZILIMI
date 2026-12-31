import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { JwtService } from '@nestjs/jwt';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CancelFile, CollectionCancelWorld } from '../../collection/__tests__/collection-cancel-world.fixture';
import type { Person } from './client-finance-world.fixture';

jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('stub'); } }));

/**
 * Owner kararları 31.12.2026, S1–S2 + S16-A + S33-A: elle fiş, elle fişin ters kaydı, büro zararı ve gider aktarımı onayları mali yetkinin
 * yaşam döngüsüne uyar. Bu dört tür karar işleminin İÇİNDE yazılır; "onaylı ama yürütülmemiş" ara durumu yoktur. Bu yüzden kural şudur:
 * yetkisi kalkan kişi onaylayamaz, talep bekler ve YENİ yetkilinin onayını ister; yazılmış kayıt sonradan dirilmez, düşmez. İki kişi
 * kuralı hepsinde kimlikle ölçülür. İkinci yetkili personel de olabilir (S2). Bütün kayıtlar sentetiktir.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Mali yetki / defter düzeltme onayı testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');

type Kind = 'elle fiş' | 'ters kayıt' | 'büro zararı' | 'gider aktarımı';
const KINDS: Kind[] = ['elle fiş', 'ters kayıt', 'büro zararı', 'gider aktarımı'];
type Request = { id: string; written: () => Promise<number> };

(url ? describe : describe.skip)('defter düzeltme onayları mali yetkinin yaşam döngüsüne uyar (HTTP + PostgreSQL)', () => {
  jest.setTimeout(600_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new CollectionCancelWorld(db, url!);
  const PATH = '/office/view-all-permissions';
  const SECOND = 'office.finance.second_approver';
  let other: Person;
  /** Avukat kartı olmayan muhasebe personeli; `lawyerId` personel kartının kimliğini taşır. */
  let clerk: Person;

  beforeAll(async () => {
    await w.start();
    other = await w.person('yeniyetkili', 'USER', 'PARTNER', '40000000082');
    const email = `muhasebe-${randomUUID().slice(0, 8)}@example.test`;
    const user = await db.user.create({ data: { tenantId: w.tenantId, email, name: 'Sentetik', surname: 'Muhasebe', role: 'USER' } as never });
    const card = await db.staffMember.create({ data: { tenantId: w.tenantId, userId: user.id, firstName: 'Sentetik', lastName: 'Muhasebe', staffType: 'MUHASEBE', tckn: '50000000050' } as never });
    clerk = { userId: user.id, lawyerId: card.id, token: w.app.get(JwtService, { strict: false }).sign({ sub: user.id, tenantId: w.tenantId, email, role: 'USER', tokenVersion: user.tokenVersion }) };
    // Gider aktarımı büronun bütün müvekkillerini ilgilendirir: dünyanın kendi müvekkilleri de görülür.
    for (const who of [w.admin, w.second, other, clerk]) for (const client of [w.a, w.b]) await w.allow(who, client);
  });
  afterAll(async () => { await w.stop(); await db.$disconnect(); });
  /** Her testin başında ikinci yetkili `second`; geçmiş tablosu silinmez, yalnız etkin satır değişir. */
  beforeEach(async () => {
    await db.permissionGrant.deleteMany({ where: { tenantId: w.tenantId, permissionKey: SECOND } });
    expect((await assign(w.second, 'lawyer')).status).toBe(201);
  });

  const outcome = (res: { status: number; body: { code?: string } }) => [res.status, res.body.code];
  const assign = (who: Person, personType: 'lawyer' | 'staff', extra: object = {}) =>
    w.post(w.admin, PATH, { personType, personId: who.lawyerId, key: SECOND, effect: 'ALLOW', reason: 'Sentetik atama gerekçesi', ...extra });
  const drop = (who: Person, personType: 'lawyer' | 'staff') => w.post(w.admin, `${PATH}/revoke`, { personType, personId: who.lawyerId, key: SECOND, reason: 'Sentetik görevden alma' });
  const approve = async (who: Person, id: string) => outcome(await w.post(who, `/office-approvals/${id}/approve`, {}));
  const approval = (id: string) => db.officeApprovalRequest.findUniqueOrThrow({ where: { id }, select: { status: true, executionStatus: true, approverUserId: true } });

  /** Dosya: yeni yetkili ve personel de müvekkili görür; dosyada görevlidirler. */
  const fileFor = async (): Promise<CancelFile> => {
    const file = await w.file();
    for (const who of [other, clerk]) await w.allow(who, file.clients[0]);
    await db.caseLawyer.create({ data: { caseId: file.caseId, lawyerId: other.lawyerId } });
    return file;
  };
  const sent = async (who: Person, path: string, body: object): Promise<string> => {
    const res = await w.post(who, path, body);
    expect([path, res.status, res.body.message && res.body.status ? undefined : res.body.message, res.body.status]).toEqual([path, 201, undefined, 'PENDING_APPROVAL']);
    return res.body.officeApprovalRequestId;
  };
  const journal = async (file: CancelFile, who: Person) => {
    const line = { amount: '777.43', caseId: file.caseId, clientId: file.clients[0], caseClientId: file.links[0] };
    return sent(who, '/accounting-journal/entries/manual-adjustments', {
      idempotencyKey: randomUUID(), sourceName: 'sentetik', reason: 'Sentetik fiş gerekçesi', caseId: file.caseId, evidenceRef: await w.evidence(file.caseId), amount: '777.43', currency: 'TRY',
      lines: [{ accountCode: 'CASH_CLEARING', direction: 'DEBIT', ...line }, { accountCode: 'CLIENT_PAYABLE', direction: 'CREDIT', ...line }],
    });
  };
  const entries = (file: CancelFile) => db.accountingJournalEntry.findMany({ where: { tenantId: w.tenantId, caseId: file.caseId } });

  /** Türün bekleyen talebi; `written` o talebin yazacağı mali kayıtların sayısıdır. */
  const open: Record<Kind, (who?: Person) => Promise<Request>> = {
    'elle fiş': async (who = w.admin) => {
      const file = await fileFor();
      return { id: await journal(file, who), written: async () => (await entries(file)).length };
    },
    'ters kayıt': async (who = w.admin) => {
      const file = await fileFor();
      expect(await approve(w.second, await journal(file, w.admin))).toEqual([201, undefined]);
      const [entry] = await entries(file);
      const id = await sent(who, `/accounting-journal/entries/${entry.id}/reverse`, { reason: 'Sentetik ters kayıt', caseId: file.caseId, evidenceRef: await w.evidence(file.caseId) });
      return { id, written: async () => (await entries(file)).filter((row) => row.reversalOfEntryId === entry.id).length };
    },
    'büro zararı': async (who = w.admin) => {
      const file = await fileFor();
      const balance = await db.caseBalance.create({ data: { tenantId: w.tenantId, caseId: file.caseId, balance: 222.57 } });
      const row = await db.balanceLedger.create({ data: { tenantId: w.tenantId, caseBalanceId: balance.id, type: 'CREDIT', amount: 1000, source: 'manual' } });
      await db.balanceLedgerOwner.create({ data: { tenantId: w.tenantId, balanceLedgerId: row.id, clientId: file.clients[0], basis: 'SELECTED', createdById: w.admin.userId } });
      const id = await sent(who, `/cases/${file.caseId}/balance/office-loss`, { amount: '777.43', reason: 'Sentetik zarar', documentRef: await w.evidence(file.caseId) });
      return { id, written: () => db.officeLoss.count({ where: { tenantId: w.tenantId, caseId: file.caseId } }) };
    },
    'gider aktarımı': async (who = w.admin) => {
      const file = await fileFor();
      const [link] = await db.caseClient.findMany({ where: { caseId: file.caseId } });
      await db.caseClient.deleteMany({ where: { caseId: file.caseId } });
      await db.case.update({ where: { id: file.caseId }, data: { clientId: null } });
      const expense = await sent(w.admin, `/cases/${file.caseId}/unowned-expenses`, {
        amount: '777.43', currency: 'TRY', expenseDate: '2026-02-20', description: 'Posta makbuzu', reason: 'Sonradan bulundu', documentRef: await w.evidence(file.caseId),
      });
      expect(await approve(w.second, expense)).toEqual([201, undefined]);
      await db.caseClient.create({ data: { id: link.id, caseId: file.caseId, clientId: file.clients[0], role: 'ALACAKLI' } });
      const { id: expenseId } = await db.unownedExpense.findFirstOrThrow({ where: { caseId: file.caseId } });
      const id = await sent(who, `/cases/${file.caseId}/unowned-expenses/${expenseId}/transfer`, { target: 'CLIENT', clientId: file.clients[0], reason: 'Sahibi belli oldu', documentRef: await w.evidence(file.caseId) });
      return { id, written: () => db.expenseRequest.count({ where: { tenantId: w.tenantId, caseId: file.caseId } }) };
    },
  };

  it.each(KINDS)('%s: onaydan önce yetkisi kalkan kişi onaylayamaz; talep bekler, yeni yetkilinin onayıyla bir kez yazılır', async (kind) => {
    const request = await open[kind]();
    expect((await drop(w.second, 'lawyer')).status).toBe(201);
    expect(await approve(w.second, request.id)).toEqual([409, 'SECOND_FINANCE_APPROVER_MISSING']);
    expect((await assign(other, 'lawyer')).status).toBe(201);
    expect(await approve(w.second, request.id)).toEqual([403, 'FINANCE_APPROVER_NOT_AUTHORIZED']);
    expect([await request.written(), await approval(request.id)]).toEqual([0, { status: 'PENDING_APPROVAL', executionStatus: 'NOT_RUN', approverUserId: null }]);
    expect(await approve(other, request.id)).toEqual([201, undefined]);
    const done = { status: 'APPROVED', executionStatus: 'SUCCEEDED', approverUserId: other.userId };
    expect([await request.written(), await approval(request.id)]).toEqual([1, done]);

    // Yürütülmüş onay sonradan yetki kalkınca yeniden onaya dönmez, ikinci kez yazılmaz.
    expect((await drop(other, 'lawyer')).status).toBe(201);
    expect((await assign(w.second, 'lawyer')).status).toBe(201);
    expect((await approve(w.second, request.id))[0]).toBeGreaterThanOrEqual(400);
    expect([await request.written(), await approval(request.id)]).toEqual([1, done]);
  });

  it.each(KINDS)('%s: iki farklı gerçek kişi; talep eden, aynı kişinin ikinci hesabı ve yetkisiz kişi onaylayamaz', async (kind) => {
    const request = await open[kind]();
    expect(await approve(w.admin, request.id)).toEqual([400, 'SELF_APPROVAL_FORBIDDEN']);
    expect(await approve(other, request.id)).toEqual([403, 'FINANCE_APPROVER_NOT_AUTHORIZED']);
    // Yetkilinin kartı talep edenle aynı kimlik numarasını taşırsa bağımsız ikinci kişi yoktur.
    await db.lawyer.update({ where: { id: w.second.lawyerId }, data: { tckn: '10000000146' } });
    try {
      expect((await approve(w.second, request.id))[0]).toBeGreaterThanOrEqual(400);
      expect(await request.written()).toBe(0);
    } finally {
      await db.lawyer.update({ where: { id: w.second.lawyerId }, data: { tckn: '30000000014' } });
    }
    // İkinci yetkilinin açtığı talebi mali yetki sahibi onaylar; açan onaylayamaz.
    const reversed = await open[kind](w.second);
    expect(await approve(w.second, reversed.id)).toEqual([400, 'SELF_APPROVAL_FORBIDDEN']);
    expect(await reversed.written()).toBe(0);
    expect(await approve(w.admin, reversed.id)).toEqual([201, undefined]);
    expect(await reversed.written()).toBe(1);
  });

  it.each(KINDS)('%s: ikinci yetkili personel ise onaylar; yetkisi kalkınca onaylayamaz', async (kind) => {
    const [first, later] = [await open[kind](), await open[kind]()];
    expect((await approve(clerk, first.id))[0]).toBe(403);
    expect((await assign(clerk, 'staff', { replaceExisting: true })).status).toBe(201);
    const inbox = await w.get(clerk, '/office-approvals/inbox');
    expect(inbox.body.data.filter((row: { id: string }) => row.id === first.id)).toEqual([expect.objectContaining({ canDecide: true })]);
    expect(await approve(clerk, first.id)).toEqual([201, undefined]);
    expect([await first.written(), (await approval(first.id)).approverUserId]).toEqual([1, clerk.userId]);
    expect((await drop(clerk, 'staff')).status).toBe(201);
    expect((await approve(clerk, later.id))[0]).toBeGreaterThanOrEqual(400);
    expect([await later.written(), (await approval(later.id)).status]).toEqual([0, 'PENDING_APPROVAL']);
  });

  it.each(KINDS)('%s: onay ile görevden alma aynı anda gelirse ya tam yazılır ya hiç', async (kind) => {
    const request = await open[kind]();
    const [decision, dropped] = await Promise.all([approve(w.second, request.id), drop(w.second, 'lawyer')]);
    expect(dropped.status).toBe(201);
    const row = await approval(request.id);
    if (decision[0] === 201) expect([await request.written(), row.executionStatus]).toEqual([1, 'SUCCEEDED']);
    else expect([decision[1], await request.written(), row.status]).toEqual(['SECOND_FINANCE_APPROVER_MISSING', 0, 'PENDING_APPROVAL']);
  });
});
