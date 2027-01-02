// Belge modülleri grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { INestApplication } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { buildScopeApp, scopeFlag, scopeHttp } from '../../../../test/p3-scope-world';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CaseBalanceModule } from '../../case-balance/case-balance.module';
import { CaseBalanceService } from '../../case-balance/case-balance.service';
import { ClientSettlementModule } from '../../client-settlement/client-settlement.module';
import {
  appointWorldFinanceAuthority, cleanupRemainingWorld, createRemainingWorld, createWorldPartner, createWorldUser, RemainingWorld, seedApprovedReimbursement,
} from '../../expense-request/__tests__/expense-remaining-world.fixture';
import { ExpenseRequestModule } from '../../expense-request/expense-request.module';
import { CaseBalanceService as InterestCaseBalanceService } from '../../interest-engine/orchestration/case-balance.service';
import { AuditService } from '../../audit/audit.service';
import { ClientStatementModule } from '../client-statement.module';
import { buildClientStatementPdfDocument } from '../client-statement-pdf.document';
import { buildClientStatementRender } from '../client-statement-render.mapper';
import { ClientStatementService } from '../client-statement.service';
import { grantClientFinance } from '../../../../test/finance-access';

/**
 * FINAL R04 — K2-A (yazımda müvekkil zorunlu + belgeli sahip ataması), K1-B (ortak dosyada toplam faiz yok), K3-A (etkilenen eski
 * ekstreler) ve K4-A (avans mahsubunda alacaklı). Gerçek HTTP + tek kullanımlık PostgreSQL; bütün kayıtlar sentetiktir, gönderim yoktur.
 * Faiz motorunun sonucu sabitlenir: ölçülen, tutarın hesabı değil hangi belgeye yazıldığıdır.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('R04 K2-A requires disposable TEST_DATABASE_URL in CI.');
const describeDb = url ? describe : describe.skip;

const OCT = { periodStart: '2026-10-01T00:00:00.000Z', periodEnd: '2026-10-31T23:59:59.999Z' };
const OCT_10 = new Date('2026-10-10T10:00:00Z');
const STOPPED = 'CLIENT_STATEMENT_OWNERSHIP_UNDETERMINED';
type Row = Record<string, any>;

describeDb('FINAL R04 — avans hareketinin müvekkili ve ortak dosya ekstresi', () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: RemainingWorld;
  let clientB: string;
  let linkB: string;
  const http = scopeHttp(() => app);

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [ExpenseRequestModule, ClientSettlementModule, ClientStatementModule, CaseBalanceModule]);
    jest.spyOn(app.get(InterestCaseBalanceService, { strict: false }), 'computeCaseBalance').mockResolvedValue({
      currencyResults: [{ currency: 'TRY', result: { finalDebtStates: [{ currency: 'TRY', accruedInterest: 321.45 }] } }],
    } as never);
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    await app?.close();
    await db.$disconnect();
  });
  beforeEach(async () => {
    w = await createRemainingWorld(db);
    partnerId = documentId = undefined;
    viewers = [];
    await see(w.adminId);
    const lawyer = await db.lawyer.findFirstOrThrow({ where: { tenantId: w.tenantId, userId: w.adminId } });
    await db.caseLawyer.create({ data: { caseId: w.caseId, lawyerId: lawyer.id } });
    await db.collectionDisposition.updateMany({ where: { tenantId: w.tenantId }, data: { postedAt: new Date('2026-10-02T09:00:00Z') } });
    await db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: { createdAt: new Date('2026-10-03T09:00:00Z') } });
  });
  afterEach(async () => {
    await db.clientStatementLine.deleteMany({ where: { statement: { tenantId: w.tenantId } } });
    await db.clientStatement.deleteMany({ where: { tenantId: w.tenantId } });
    await db.clientNotification.deleteMany({ where: { tenantId: w.tenantId } });
    await db.caseLawyer.deleteMany({ where: { case: { tenantId: w.tenantId } } });
    await cleanupRemainingWorld(db, w);
    expect(await db.tenant.count({ where: { id: w.tenantId } })).toBe(0); // sahip kaydı büro temizliğini engellemez
  });

  const mkClient = async (lastName: string, tenantId = w.tenantId) =>
    (await db.client.create({ data: { tenantId, type: 'INDIVIDUAL', firstName: 'Synthetic', lastName } })).id;
  /** Soru 17-B: yalnız adı verilen kişiler dosyanın müvekkillerinde (sonradan eklenen B dahil) mali izinlidir. */
  let viewers: string[] = [];
  const see = async (userId: string) => {
    await grantClientFinance(db, w.tenantId, userId, w.clientId, ...(await db.caseClient.count({ where: { caseId: w.caseId, clientId: clientB ?? '' } }) ? [clientB] : []));
    viewers.push(userId);
    return userId;
  };
  const addB = async (role = 'ORTAK_ALACAKLI') => {
    clientB = await mkClient('Ortakalacakli');
    for (const userId of viewers) await grantClientFinance(db, w.tenantId, userId, clientB);
    linkB = (await db.caseClient.create({ data: { caseId: w.caseId, clientId: clientB, role } })).id;
  };
  const write = (path: 'credit' | 'debit' | 'expense-actual', body: Row, key: string | null = randomUUID(), actor = w.adminId) => {
    const req = request(app.getHttpServer()).post(`/cases/${w.caseId}/balance/${path}`).set('x-test-user-id', actor);
    if (key) req.set('Idempotency-Key', key);
    return req.send({ amount: 100, currency: 'TRY', ...(path === 'expense-actual' ? { postingKey: `k-${randomUUID()}` } : { source: 'manual' }), ...body });
  };
  const owners = (ledgerId: string): Promise<Row[]> =>
    db.$queryRawUnsafe('SELECT * FROM "BalanceLedgerOwner" WHERE "balanceLedgerId" = $1 ORDER BY "version"', ledgerId);
  const money = async () => ({
    balance: (await db.caseBalance.findUniqueOrThrow({ where: { caseId: w.caseId } })).balance.toFixed(2),
    ledger: await db.balanceLedger.findMany({ where: { tenantId: w.tenantId }, orderBy: { id: 'asc' } }),
    journals: await db.accountingJournalEntry.count({ where: { tenantId: w.tenantId } }),
  });
  /** Eski satır: K2-A öncesi yazım biçimi (müvekkil kaydı yok). */
  const legacyRow = async (data: Row = {}) => {
    const balance = await db.caseBalance.update({ where: { caseId: w.caseId }, data: { balance: { increment: 150 } } });
    return (await db.balanceLedger.create({
      data: { tenantId: w.tenantId, caseBalanceId: balance.id, type: 'CREDIT', amount: new Prisma.Decimal(150), source: 'manual', createdAt: OCT_10, ...data } as never,
    })).id;
  };
  let partnerId: Promise<string> | undefined;
  let documentId: Promise<string> | undefined;
  /** Soru 51-B: sahip atamasını onaylayan iki kişi — yönetici mali yetki sahibi, bu ortak ikinci mali yetkili. */
  const partner = () => (partnerId ??= createWorldPartner(db, w, 'ortak').then((id) => appointWorldFinanceAuthority(db, w, id)).then(see));
  const newEvidence = async (title: string) => (await db.caseDocument.create({ data: { caseId: w.caseId, documentType: 'OTHER', title } })).id;
  const evidence = () => (documentId ??= newEvidence('SENT-EVRAK-1'));
  const requestOwner = async (ledgerId: string, body: Row = {}, actor = w.adminId, caseId = w.caseId) =>
    http.post(actor, `/cases/${caseId}/balance/ledger/${ledgerId}/owner`, { clientId: clientB, reason: 'Sentetik gerekçe', documentRef: await evidence(), ...body });
  /** Talep + farklı ikinci kişinin onayı (R06b S13). Reddedilen adımın yanıtını, yoksa yazılan sahip kaydını döner. */
  const assign = async (ledgerId: string, body: Row = {}, actor = w.adminId, caseId = w.caseId): Promise<{ status: number; body: Row }> => {
    const requested = await requestOwner(ledgerId, body, actor, caseId);
    if (requested.status !== 201) return requested;
    expect(requested.body.status).toBe('PENDING_APPROVAL');
    const approved = await http.post(actor === w.adminId ? await partner() : w.adminId, `/office-approvals/${requested.body.officeApprovalRequestId}/approve`, {});
    if (approved.status !== 201) return approved;
    return { status: 201, body: (await owners(ledgerId)).at(-1)! };
  };
  const statement = (clientId: string, period = OCT) => http.post(w.adminId, `/client-statements/case/${w.caseId}`, { ...period, clientId });
  const closing = async (clientId: string) => {
    const res = await statement(clientId);
    expect([res.status, res.body.code]).toEqual([201, undefined]);
    return Number(res.body.closingBalance);
  };
  const inOctober = (ledgerId: string) => db.balanceLedger.update({ where: { id: ledgerId }, data: { createdAt: OCT_10 } });

  describe('K2-A — yazımda müvekkil', () => {
    it('çok müvekkilli dosyada müvekkilsiz avans, borç ve gerçekleşen masraf 400; hiçbir kayıt yazılmaz', async () => {
      await legacyRow();
      await addB();
      const before = await money();
      for (const path of ['credit', 'debit', 'expense-actual'] as const) {
        const res = await write(path, {});
        expect([path, res.status, res.body.code]).toEqual([path, 400, 'ADVANCE_CLIENT_REQUIRED']);
      }
      expect(await money()).toEqual(before);
    });

    it('seçilen müvekkil bu dosyaya bağlı değilse, başka büronunsa ya da yoksa aynı 400; kayıt yok', async () => {
      await legacyRow();
      await addB();
      const before = await money();
      const foreign = await mkClient('Yabanci', w.foreignTenantId);
      const unlinked = await mkClient('Bagsiz');
      const bodies: unknown[] = [];
      for (const clientId of [foreign, unlinked, 'yok', '', 5, { not: '' }]) {
        for (const path of ['credit', 'debit', 'expense-actual'] as const) {
          const res = await write(path, { clientId });
          expect([path, res.status, res.body.code]).toEqual([path, 400, 'ADVANCE_CLIENT_INVALID']);
          bodies.push(res.body);
        }
      }
      expect(new Set(bodies.map((x) => JSON.stringify(x))).size).toBe(1); // hangi nedenle olduğu ayırt edilemez
      expect(await money()).toEqual(before);
      await db.client.delete({ where: { id: foreign } });
    });

    it('seçilen müvekkil satırla birlikte yazılır ve üç hareket de yalnız onun ekstresine girer', async () => {
      await addB();
      const credit = await write('credit', { clientId: clientB, amount: 300 });
      const debit = await write('debit', { clientId: clientB, amount: 40 });
      const actual = await write('expense-actual', { clientId: clientB, amount: 25 });
      expect([credit.status, debit.status, actual.status]).toEqual([201, 201, 201]);
      expect(actual.body.notification).toEqual({ outcome: 'NOT_PREPARED', reason: 'RECIPIENT_MISSING' }); // S12: sentetik müvekkilin e-posta adresi yok
      for (const res of [credit, debit, actual]) {
        expect((await owners(res.body.ledgerId)).map((o) => [o.clientId, o.basis, o.version, o.createdById, o.tenantId])).toEqual([[clientB, 'SELECTED', 1, w.adminId, w.tenantId]]);
        await inOctober(res.body.ledgerId);
      }
      expect(await closing(w.clientId)).toBe(5000);
      expect(await closing(clientB)).toBe(235);
    });

    it('tek müvekkilli dosyada seçim gerekmez; sahip kendiliğinden o müvekkildir ve sonradan ortak eklense de belirsizleşmez', async () => {
      const res = await write('credit', { amount: 300 });
      expect(res.status).toBe(201);
      expect((await owners(res.body.ledgerId)).map((o) => [o.clientId, o.basis])).toEqual([[w.clientId, 'SOLE_CLIENT']]);
      await inOctober(res.body.ledgerId);
      await addB();
      expect(await closing(w.clientId)).toBe(5300);
      expect(await closing(clientB)).toBe(0);
    });

    it('dosyaya bağlı müvekkil yoksa avans yazılamaz (soru 17-B: müvekkili bilinmeyen dosya herkese kapalıdır); satır ve sahip kaydı oluşmaz', async () => {
      await db.expenseRequest.deleteMany({ where: { tenantId: w.tenantId } });
      await db.collectionDisposition.deleteMany({ where: { tenantId: w.tenantId } });
      await db.caseClient.deleteMany({ where: { caseId: w.caseId } });
      await db.case.update({ where: { id: w.caseId }, data: { clientId: null } });
      const before = await money();
      for (const body of [{}, { clientId: w.clientId }]) {
        const res = await write('credit', body);
        expect([res.status, res.body.code]).toEqual([403, 'CLIENT_FINANCE_SCOPE_DENIED']);
        expect(res.body.message).toContain('önce müvekkil eklenmelidir');
      }
      expect(await money()).toEqual(before);
      expect(await db.$queryRawUnsafe('SELECT "id" FROM "BalanceLedgerOwner" WHERE "tenantId" = $1', w.tenantId)).toEqual([]);
    });

    it('K5-A: alacaklı olmayan rolle bağlı müvekkil de sayılır; dosyadan ayrılmış müvekkilin izi de seçim ister', async () => {
      await addB('DIGER');
      expect((await write('credit', {})).body.code).toBe('ADVANCE_CLIENT_REQUIRED');
      expect((await write('credit', { clientId: clientB })).status).toBe(201);
      await db.caseClient.delete({ where: { id: linkB } });
      expect((await write('credit', {})).body.code).toBe('ADVANCE_CLIENT_REQUIRED');
      expect((await write('credit', { clientId: clientB })).body.code).toBe('ADVANCE_CLIENT_INVALID'); // artık bağlı değil
      expect((await write('credit', { clientId: w.clientId })).status).toBe(201);
    });

    it('anahtar gövdeye bağlıdır: aynı istek tek kayıt; müvekkil değişirse, eklenirse ya da çıkarılırsa 409', async () => {
      await addB();
      expect((await write('credit', { clientId: w.clientId, amount: 900 })).status).toBe(201);
      expect((await write('credit', { clientId: clientB, amount: 100 })).status).toBe(201); // karar 20: B'nin gideri kendi avansından
      for (const [path, conflict] of [['credit', 'ADVANCE_CREDIT_KEY_CONFLICT'], ['debit', 'ADVANCE_DEBIT_KEY_CONFLICT'], ['expense-actual', 'EXPENSE_ACTUAL_KEY_CONFLICT']] as const) {
        const key = `anahtar-${path}`;
        const send = (clientId?: string) => write(path, { ...(clientId ? { clientId } : {}), ...(path === 'expense-actual' ? { postingKey: key } : {}) }, key);
        const [first, again] = await Promise.all([send(clientB), send(clientB)]);
        expect([first.status, again.status]).toEqual([201, 201]);
        expect(again.body.ledgerId).toBe(first.body.ledgerId);
        const before = await money();
        for (const clientId of [w.clientId, undefined]) {
          const res = await send(clientId);
          expect([path, res.status, res.body.code]).toEqual([path, 409, conflict]);
        }
        expect(await money()).toEqual(before);
        expect(await owners(first.body.ledgerId)).toHaveLength(1);
      }
    });

    it('elle düzeltme (adjust; ekran / uç yok) aynı kurala uyar', async () => {
      await addB();
      const service = app.get(CaseBalanceService);
      await expect(service.adjust(w.tenantId, w.caseId, 10, 'Sentetik', w.adminId)).rejects.toMatchObject({ response: { code: 'ADVANCE_CLIENT_REQUIRED' } });
      const done = await service.adjust(w.tenantId, w.caseId, 10, 'Sentetik', w.adminId, clientB);
      expect((await owners(done.ledgerId)).map((o) => [o.clientId, o.basis])).toEqual([[clientB, 'SELECTED']]);
    });

    it('tek müvekkilken seçimsiz yazılan isteğin tekrarı, ortak eklendikten sonra da aynı kaydı verir', async () => {
      const key = 'tekrar-1';
      const first = await write('credit', {}, key);
      await addB();
      const again = await write('credit', {}, key);
      expect([again.status, again.body.ledgerId]).toEqual([201, first.body.ledgerId]);
      expect(await owners(first.body.ledgerId)).toHaveLength(1);
    });
  });

  describe('K2-A — belgeli sahip ataması', () => {
    it('eski belirsiz hareket: ekstre durur → belgeli atama → yalnız sahibinin ekstresine girer; satır, bakiye ve yevmiye değişmez', async () => {
      const ledgerId = await legacyRow();
      await addB();
      expect((await statement(w.clientId)).body.code).toBe(STOPPED);
      const before = await money();
      const res = await assign(ledgerId);
      expect([res.status, res.body.code]).toEqual([201, undefined]);
      expect(await money()).toEqual(before);
      expect((await owners(ledgerId)).map((o) => [o.clientId, o.basis, o.version, o.reason, o.documentRef, o.createdById])).toEqual([
        [clientB, 'DOCUMENTED', 1, 'Sentetik gerekçe', await evidence(), w.adminId],
      ]);
      expect(await closing(w.clientId)).toBe(5000);
      expect(await closing(clientB)).toBe(150);
      const audits = await db.auditLog.findMany({ where: { tenantId: w.tenantId, entityType: 'BalanceLedgerOwner' } });
      expect(audits.map((a) => [a.action, a.userId])).toEqual([['BALANCE_LEDGER_OWNER_ASSIGNED', w.adminId]]);
    });

    it('gerekçe ve belge başvurusu zorunlu; müvekkil bu dosyaya bağlı olmalı; başka dosyanın / büronun satırı 404', async () => {
      const ledgerId = await legacyRow();
      await addB();
      for (const body of [{ reason: '' }, { reason: '   ' }, { reason: undefined }, { documentRef: ' ' }, { documentRef: undefined }, { clientId: undefined }, { reason: 'x'.repeat(501) }, { fazla: 1 }]) {
        expect([body, (await assign(ledgerId, body)).status]).toEqual([body, 400]);
      }
      expect((await assign(ledgerId, { clientId: await mkClient('Bagsiz') })).body.code).toBe('ADVANCE_CLIENT_INVALID');
      const otherCase = (await db.case.create({ data: { tenantId: w.tenantId, type: 'GENERAL_EXECUTION', fileNumber: `DIGER-${w.suffix}`, clientId: clientB } })).id;
      expect((await assign(ledgerId, {}, w.adminId, otherCase)).status).toBe(404);
      expect((await assign('yok')).status).toBe(404);
      expect([401, 403, 404]).toContain((await assign(ledgerId, {}, w.foreignAdminId)).status);
      expect(await owners(ledgerId)).toEqual([]);
    });

    it('yalnız mevcut mali yetki (PARTNER / MANAGER) atar: kartsız ADMIN, USER ve VIEWER 403', async () => {
      const ledgerId = await legacyRow();
      await addB();
      for (const role of ['ADMIN', 'USER', 'VIEWER'] as const) {
        expect((await assign(ledgerId, {}, await see(await createWorldUser(db, w, `kisi-${role}`, role)))).status).toBe(403);
      }
      expect(await owners(ledgerId)).toEqual([]);
      expect((await assign(ledgerId, {}, await partner())).status).toBe(201);
    });

    it('kayıt tek seferliktir: ikinci atama güncel kaydı göstermeden 409; düzeltme yeni sürümdür ve önceki iz kalır', async () => {
      const ledgerId = await legacyRow();
      await addB();
      const first = await assign(ledgerId);
      expect((await assign(ledgerId, { clientId: w.clientId })).body.code).toBe('BALANCE_LEDGER_OWNER_CHANGED');
      expect((await assign(ledgerId, { clientId: w.clientId, supersedesId: 'yok' })).body.code).toBe('BALANCE_LEDGER_OWNER_CHANGED');
      expect((await assign(ledgerId, { supersedesId: first.body.id })).body.code).toBe('BALANCE_LEDGER_OWNER_UNCHANGED');
      const second = await newEvidence('SENT-EVRAK-2');
      const fix = await assign(ledgerId, { clientId: w.clientId, supersedesId: first.body.id, documentRef: second });
      expect(fix.status).toBe(201);
      expect((await owners(ledgerId)).map((o) => [o.version, o.clientId, o.supersedesId, o.documentRef])).toEqual([
        [1, clientB, null, await evidence()], [2, w.clientId, first.body.id, second],
      ]);
      expect(await closing(w.clientId)).toBe(5150);
      expect(await closing(clientB)).toBe(0);
    });

    it('veritabanı da korur: kayıt güncellenemez, tek başına silinemez, gerekçesiz ya da zincir dışı eklenemez', async () => {
      const ledgerId = await legacyRow();
      await addB();
      const first = await assign(ledgerId);
      const id = first.body.id as string;
      await expect(db.$executeRawUnsafe('UPDATE "BalanceLedgerOwner" SET "clientId" = $1 WHERE "id" = $2', w.clientId, id)).rejects.toThrow(/immutable/);
      await expect(db.$executeRawUnsafe('DELETE FROM "BalanceLedgerOwner" WHERE "id" = $1', id)).rejects.toThrow(/cannot be deleted/);
      await expect(db.client.delete({ where: { id: clientB } })).rejects.toThrow();
      const insert = (version: number, supersedes: string | null, reason: string | null, basis = 'DOCUMENTED', tenantId = w.tenantId) =>
        db.$executeRawUnsafe(
          'INSERT INTO "BalanceLedgerOwner" ("id","tenantId","balanceLedgerId","clientId","basis","version","supersedesId","reason","documentRef","createdById") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
          randomUUID(), tenantId, ledgerId, w.clientId, basis, version, supersedes, reason, reason && 'BELGE', w.adminId);
      await expect(insert(2, id, null)).rejects.toThrow(/shape_check/);
      await expect(insert(2, null, 'g')).rejects.toThrow(/shape_check/);
      await expect(insert(3, id, 'g')).rejects.toThrow(/previous version/);
      await expect(insert(2, id, 'g', 'TAHMIN')).rejects.toThrow(/shape_check/);
      await expect(insert(2, id, 'g', 'DOCUMENTED', w.foreignTenantId)).rejects.toThrow();
      expect(await owners(ledgerId)).toHaveLength(1);
    });

    it('eşzamanlı iki atama tek sonuç verir (ilk atama ve düzeltme)', async () => {
      const ledgerId = await legacyRow();
      await addB();
      const race = await Promise.all([assign(ledgerId), assign(ledgerId, { clientId: w.clientId }), assign(ledgerId)]);
      expect(race.map((r) => r.status).sort()).toEqual([201, 409, 409]);
      const [current] = await owners(ledgerId);
      const target = current.clientId === clientB ? w.clientId : clientB;
      const fixes = await Promise.all([1, 2].map(() => assign(ledgerId, { clientId: target, supersedesId: current.id })));
      expect(fixes.map((r) => r.status).sort()).toEqual([201, 409]);
      expect((await owners(ledgerId)).map((o) => o.version)).toEqual([1, 2]);
      expect(await db.auditLog.count({ where: { tenantId: w.tenantId, entityType: 'BalanceLedgerOwner' } })).toBe(2);
    });

    it('K7: sahibi kayıttan belli, kaynağı silinmiş ya da çelişen satır atanamaz; ekstre gerekçeli durmayı sürdürür', async () => {
      await addB();
      const derived = await legacyRow({ source: `expense_payment:${w.expenseRequestId}`, sourceId: w.expenseRequestId });
      expect([(await assign(derived)).status, (await assign(derived)).body.code]).toEqual([409, 'BALANCE_LEDGER_OWNER_NOT_ASSIGNABLE']);
      for (const data of [
        { source: 'expense_payment:yok', sourceId: 'yok' },
        { source: 'disposition_line:yok', sourceId: 'yok' },
        { source: `expense_payment:${w.expenseRequestId}`, sourceId: 'celisen' },
        { source: 'expense_request:yok:reversal', sourceId: 'yok', type: 'DEBIT', amount: new Prisma.Decimal(-1) },
      ]) {
        const id = await legacyRow(data);
        const res = await assign(id);
        expect([data.source, res.status, res.body.code]).toEqual([data.source, 409, 'BALANCE_LEDGER_OWNER_NOT_ASSIGNABLE']);
        expect((await statement(w.clientId)).body.code).toBe(STOPPED);
        await db.balanceLedger.delete({ where: { id } });
      }
      expect(await closing(w.clientId)).toBe(5150);
    });

    it('liste: satır, sahip durumu, geçmiş ve dosyanın müvekkilleri; yalnız belirsiz satır atanabilir görünür', async () => {
      const unclear = await legacyRow();
      const derived = await legacyRow({ source: `expense_payment:${w.expenseRequestId}`, sourceId: w.expenseRequestId });
      const lost = await legacyRow({ source: 'expense_payment:yok', sourceId: 'yok' });
      await addB();
      const res = await http.get(w.adminId, `/cases/${w.caseId}/balance/ownership`);
      expect(res.status).toBe(200);
      expect(res.body.selectionRequired).toBe(true);
      expect([res.body.canWrite, res.body.canPostActualExpense]).toEqual([true, true]);
      // Ortak ama hesap rolü USER: avans yazar, gerçekleşen masraf ucu (AdminGuard) reddeder; ekran seçeneği buna göre sunar.
      const partnerView = await http.get(await partner(), `/cases/${w.caseId}/balance/ownership`);
      expect([partnerView.status, partnerView.body.canWrite, partnerView.body.canPostActualExpense]).toEqual([200, true, false]);
      expect((await write('expense-actual', { clientId: clientB }, null, await partner())).status).toBe(403);
      // Sahip atayamayan kişi ortak dosyanın bütün hareketlerini alamaz; seçtiği müvekkilinkileri okur (S41 / K-8).
      const readerId = await see(await createWorldUser(db, w, 'okur'));
      const reader = await http.get(readerId, `/cases/${w.caseId}/balance/ownership`);
      expect([reader.status, reader.body.code, reader.body.rows]).toEqual([403, 'ADVANCE_SHARED_CASE', undefined]);
      const own = await http.get(readerId, `/cases/${w.caseId}/balance/ownership?clientId=${w.clientId}`);
      expect([own.status, own.body.canWrite, own.body.rows.map((r: Row) => r.id)]).toEqual([200, false, [derived]]);
      expect(res.body.clients.map((c: Row) => c.id).sort()).toEqual([w.clientId, clientB].sort());
      const states = Object.fromEntries(res.body.rows.map((r: Row) => [r.id, [r.state, r.clientId, r.assignable]]));
      expect(states).toEqual({
        [unclear]: ['UNDETERMINED', null, true], [derived]: ['DERIVED', w.clientId, false], [lost]: ['SOURCE_UNVERIFIED', null, false],
      });
      await assign(unclear);
      const after = (await http.get(w.adminId, `/cases/${w.caseId}/balance/ownership`)).body.rows.find((r: Row) => r.id === unclear);
      expect([after.state, after.clientId, after.assignable, after.history.length, after.history[0].documentRef]).toEqual(['RECORDED', clientB, true, 1, 'SENT-EVRAK-1']);
      expect((await http.get(w.foreignAdminId, `/cases/${w.caseId}/balance/ownership`)).status).toBe(404);
    });
  });

  describe('K1-B — toplam tahakkuk faizi ortak dosyada görünmez', () => {
    const interest = (body: Row) => body.lines.filter((l: Row) => l.lineType === 'INFORMATIONAL_ACCRUED_INTEREST').map((l: Row) => Number(l.interestAmount));
    const general = async (clientId: string) => {
      const res = await http.post(w.adminId, `/client-statements/client/${clientId}`, OCT);
      expect(res.status).toBe(201);
      return res.body;
    };

    it('tek müvekkilde sürer; ortak dosyada dosya ekstresi, genel ekstre, belge modeli ve PDF tanımında yoktur; eski belge değişmez', async () => {
      const oldCase = (await statement(w.clientId)).body;
      const oldGeneral = await general(w.clientId);
      expect([interest(oldCase), interest(oldGeneral)]).toEqual([[321.45], [321.45]]);
      await addB();
      expect(interest((await http.get(w.adminId, `/client-statements/${oldCase.id}`)).body)).toEqual([321.45]); // geçmiş belge aynen

      const renewedCase = await http.post(w.adminId, `/client-statements/${oldCase.id}/supersede`, OCT);
      const renewedGeneral = await http.post(w.adminId, `/client-statements/${oldGeneral.id}/supersede`, OCT);
      expect([renewedCase.status, renewedGeneral.status]).toEqual([201, 201]);
      for (const body of [renewedCase.body, renewedGeneral.body, (await statement(clientB)).body, await general(clientB)]) {
        expect(interest(body)).toEqual([]);
        const record = await db.clientStatement.findUniqueOrThrow({ where: { id: body.id }, include: { lines: true } });
        const render = buildClientStatementRender({ statement: record as never, officeName: 'B', clientName: 'M', fileReferences: new Map() });
        const text = JSON.stringify([body, render, buildClientStatementPdfDocument(render)]);
        for (const trace of ['321.45', '321,45', 'tahakkuk']) expect(text).not.toContain(trace);
      }
      expect(Number(renewedCase.body.closingBalance)).toBe(5000);
      expect(Number(renewedGeneral.body.closingBalance)).toBe(5000);
    });

    it('genel ekstrede yalnız ortak dosyanın satırı düşer; tek müvekkilli öteki dosyanınki kalır', async () => {
      await addB();
      const solo = (await db.case.create({ data: { tenantId: w.tenantId, type: 'GENERAL_EXECUTION', fileNumber: `TEK-${w.suffix}`, clientId: w.clientId } })).id;
      await db.caseClient.create({ data: { caseId: solo, clientId: w.clientId, role: 'ALACAKLI' } });
      const lines = (await general(w.clientId)).lines.filter((l: Row) => l.lineType === 'INFORMATIONAL_ACCRUED_INTEREST');
      expect(lines.map((l: Row) => l.caseId)).toEqual([solo]);
    });
  });

  describe('K3-A — yenilenmesi gerekebilecek eski ekstreler', () => {
    const path = '/client-statements/review/affected';
    const oldStatement = async (caseId: string | null, clientId: string, extra: Row = {}) =>
      (await db.clientStatement.create({
        data: {
          tenantId: w.tenantId, caseId, clientId, periodStart: new Date(OCT.periodStart), periodEnd: new Date(OCT.periodEnd), openingBalance: 0,
          closingBalance: 5200, generatedById: w.adminId,
          lines: { create: [{ caseId: caseId ? null : w.caseId, lineDate: OCT_10, lineType: 'INFORMATIONAL_ACCRUED_INTEREST', refType: 'InterestEngineCaseBalance', refId: w.caseId, debit: 0, credit: 0, runningBalance: 0, interestAmount: 10 }] },
          ...extra,
        } as never,
      })).id;
    const list = async (actor = w.adminId, query = '') => {
      const res = await http.get(actor, path + query);
      expect(res.status).toBe(200);
      return res.body as { items: Row[]; incomplete: boolean };
    };

    it('yalnız ortak dosyanın eski etkin ekstreleri listelenir; okuma hiçbir şeyi değiştirmez; mevcut Yenile yoluyla listeden düşer', async () => {
      const caseLevel = await oldStatement(w.caseId, w.clientId);
      const clientLevel = await oldStatement(null, w.clientId);
      await oldStatement(w.caseId, w.clientId, { status: 'VOID' });
      expect((await list()).items).toEqual([]); // tek müvekkilli dosya etkilenmez
      await addB();
      const before = JSON.stringify(await db.clientStatement.findMany({ where: { tenantId: w.tenantId }, include: { lines: true }, orderBy: { id: 'asc' } }));
      const found = await list();
      expect(found.incomplete).toBe(false);
      expect(found.items.map((i) => [i.id, i.kind, i.reasons]).sort()).toEqual([
        [caseLevel, 'CASE', ['CASE_TOTAL_INTEREST', 'OTHER_CLIENT_MOVEMENTS']], [clientLevel, 'CLIENT', ['CASE_TOTAL_INTEREST']],
      ].sort());
      expect((await list(w.adminId, `?clientId=${clientB}`)).items).toEqual([]);
      expect(JSON.stringify(await db.clientStatement.findMany({ where: { tenantId: w.tenantId }, include: { lines: true }, orderBy: { id: 'asc' } }))).toBe(before);

      expect((await http.post(w.adminId, `/client-statements/${caseLevel}/supersede`, OCT)).status).toBe(201);
      expect((await list()).items.map((i) => i.id)).toEqual([clientLevel]);
      expect((await http.post(w.adminId, `/client-statements/${clientLevel}/supersede`, OCT)).status).toBe(201);
      expect((await list()).items).toEqual([]);
    });

    it('sahip sonradan atanınca / düzeltilince, o hareketi kapsayan yeni kurallı ekstre de listelenir', async () => {
      const ledgerId = await legacyRow();
      await addB();
      const first = await assign(ledgerId);
      const made = (await statement(clientB)).body;
      expect((await list()).items).toEqual([]);
      expect((await assign(ledgerId, { clientId: w.clientId, supersedesId: first.body.id })).status).toBe(201);
      expect((await list()).items.map((i) => [i.id, i.reasons])).toEqual([[made.id, ['OWNER_CHANGED_LATER']]]);
    });

    it('yetki ve kapsam: mali yetkisiz 403, başka büro göremez, görünmeyen dosya listeye girmez ve eksik olduğu söylenir', async () => {
      await oldStatement(w.caseId, w.clientId);
      await addB();
      const member = await see(await createWorldUser(db, w, 'uye'));
      const refused = await http.get(member, path);
      expect([refused.status, refused.body.code]).toEqual([403, 'STATEMENT_REVIEW_FORBIDDEN']);
      expect(refused.body.message).toMatch(/ekstre.*liste/i);
      expect(refused.body.message).not.toMatch(/avans|yazım/i);
      // Ekran bağlantıyı bu cevaba göre gösterir; liste yetkisiyle aynı kuraldır, veri taşımaz.
      for (const [actor, allowed] of [[w.adminId, true], [member, false], [await see(await createWorldUser(db, w, 'izleyici', 'VIEWER')), false]] as const) {
        const access = await http.get(actor, '/client-statements/review/access');
        expect([access.status, access.body]).toEqual([200, { allowed }]);
      }
      expect((await http.get(w.foreignAdminId, path)).status).toBe(403);
      const flag = scopeFlag();
      try {
        flag.on();
        expect(await list(await createWorldPartner(db, w, 'dosyasiz'))).toEqual({ items: [], incomplete: true });
        expect((await list()).items).toHaveLength(1);
      } finally {
        flag.restore();
      }
    });
  });

  describe('K3-A — sahiplik okuması ile ekstre yazımı aynı anı anlatır', () => {
    const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
    const listedIds = async () => (await http.get(w.adminId, '/client-statements/review/affected')).body.items.map((i: Row) => i.id);
    /** Ekstre isteğini iki yoldan başlatır: ilk üretim ve yenileme aynı korumayı taşır. */
    const paths = ['ilk üretim', 'yenileme'] as const;
    const prepare = async (path: (typeof paths)[number]) => {
      const ledgerId = await legacyRow();
      await addB();
      const first = (await assign(ledgerId)).body.id as string;
      if (path === 'ilk üretim') return { ledgerId, first, produce: () => statement(clientB) };
      const old = (await statement(clientB)).body.id as string;
      return { ledgerId, first, produce: () => http.post(w.adminId, `/client-statements/${old}/supersede`, OCT) };
    };

    it.each(paths)('%s: kaynak okunduktan sonra, yazımdan önce kesinleşen düzeltme ekstreye yansır (P8)', async (path) => {
      const { ledgerId, first, produce } = await prepare(path);
      const service = app.get(ClientStatementService, { strict: false }) as any;
      const collect = service.collect.bind(service);
      const spy = jest.spyOn(service, 'collect').mockImplementationOnce(async (...args: unknown[]) => {
        const snapshot = await collect(...args);
        expect((await assign(ledgerId, { clientId: w.clientId, supersedesId: first })).status).toBe(201);
        return snapshot;
      });
      const made = await produce();
      spy.mockRestore();
      expect([made.status, Number(made.body.closingBalance)]).toEqual([201, 0]);
      expect(await listedIds()).toEqual([]);
    });

    it.each(paths)('%s: başlamış ama kesinleşmemiş düzeltme beklenir; bayat ekstre listesiz ACTIVE kalmaz', async (path) => {
      const { ledgerId, first, produce } = await prepare(path);
      const audit = app.get(AuditService, { strict: false });
      const log = audit.logInTransaction.bind(audit);
      let pending: ReturnType<typeof produce> | undefined;
      const spy = jest.spyOn(audit, 'logInTransaction').mockImplementation(async (tx, entry) => {
        if (entry.entityType === 'BalanceLedgerOwner') {
          pending = produce().then((res) => res) as never;
          await Promise.race([pending, sleep(1500)]); // düzeltme yazıldı, kesinleşmedi; ekstre bu arada üretilmek isteniyor
        }
        return log(tx, entry);
      });
      expect((await assign(ledgerId, { clientId: w.clientId, supersedesId: first })).status).toBe(201);
      const made = await pending!;
      spy.mockRestore();
      expect(made.status).toBe(201);
      expect({ closing: Number(made.body.closingBalance), listed: await listedIds() }).toEqual({ closing: 0, listed: [] });
    });

    it('sahiplik her denemede yeniden değişirse ekstre yazılmaz: anlaşılır 409 ve eski ekstre etkin kalır', async () => {
      const { ledgerId, first } = await prepare('yenileme');
      const old = await db.clientStatement.findFirstOrThrow({ where: { tenantId: w.tenantId, clientId: clientB, status: 'ACTIVE' } });
      const service = app.get(ClientStatementService, { strict: false }) as any;
      const collect = service.collect.bind(service);
      let current = { id: first, clientId: clientB };
      const spy = jest.spyOn(service, 'collect').mockImplementation(async (...args: unknown[]) => {
        const snapshot = await collect(...args);
        const clientId = current.clientId === clientB ? w.clientId : clientB;
        current = { id: (await assign(ledgerId, { clientId, supersedesId: current.id })).body.id, clientId };
        return snapshot;
      });
      const res = await http.post(w.adminId, `/client-statements/${old.id}/supersede`, OCT);
      spy.mockRestore();
      expect([res.status, res.body.code]).toEqual([409, 'CLIENT_STATEMENT_SOURCE_CHANGED']);
      expect((await db.clientStatement.findMany({ where: { tenantId: w.tenantId, clientId: clientB } })).map((s) => [s.id, s.status])).toEqual([[old.id, 'ACTIVE']]);
    });

    it('gerçek kilit: dosya ve avans satırlarını tutan mali işlem sürerken atama, ekstre, avans ve masraf kilitlenme üretmez', async () => {
      const deadlocks = async () => Number((await db.$queryRaw<{ n: bigint }[]>`SELECT deadlocks AS n FROM pg_stat_database WHERE datname = current_database()`)[0].n);
      const ledgerId = await legacyRow();
      const other = await legacyRow();
      await addB();
      await write('credit', { clientId: w.clientId, amount: 1000 });
      const start = await deadlocks();
      let owner = { id: (await assign(ledgerId)).body.id as string, clientId: clientB };
      expect((await assign(other)).status).toBe(201);
      let active = (await statement(clientB)).body.id as string;
      for (let round = 0; round < 6; round += 1) {
        const balance = await db.caseBalance.findUniqueOrThrow({ where: { caseId: w.caseId } });
        let locked!: () => void;
        const holding = new Promise<void>((done) => { locked = done; });
        // Mali yolların gerçek kilit sırası: avans para birimi kilidi → dosya satırı → avans satırı → yazım.
        const financial = db.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`advance-currency|${w.tenantId}|${w.caseId}`}, 0))`;
          await tx.$queryRaw`SELECT id FROM "Case" WHERE id = ${w.caseId} FOR UPDATE`;
          await tx.$queryRaw`SELECT id FROM "CaseBalance" WHERE id = ${balance.id} FOR UPDATE`;
          locked();
          await sleep(400);
          await tx.$queryRaw`SELECT id FROM "BalanceLedger" WHERE "caseBalanceId" = ${balance.id} ORDER BY id FOR UPDATE`;
          const row = await tx.balanceLedger.create({ data: { tenantId: w.tenantId, caseBalanceId: balance.id, type: 'CREDIT', amount: 1, source: 'manual' } });
          await tx.balanceLedgerOwner.create({ data: { tenantId: w.tenantId, balanceLedgerId: row.id, clientId: w.clientId, basis: 'SELECTED', createdById: w.adminId } });
          await tx.caseBalance.update({ where: { id: balance.id }, data: { balance: { increment: 1 } } });
        }, { timeout: 20_000 });
        await holding;
        const next = owner.clientId === clientB ? w.clientId : clientB;
        const [assigned, renewed, ...writes] = await Promise.all([
          assign(ledgerId, { clientId: next, supersedesId: owner.id }),
          http.post(w.adminId, `/client-statements/${active}/supersede`, OCT),
          write('credit', { clientId: clientB, amount: 5 }),
          write('debit', { clientId: w.clientId, amount: 3 }),
          write('expense-actual', { clientId: w.clientId, amount: 2 }),
          financial.then(() => ({ status: 201 })),
        ]);
        expect([renewed.status, ...writes.map((r) => r.status)]).toEqual([201, 201, 201, 201, 201]);
        // R06b A2: araya giren avans hareketi gösterilen etkiyi değiştirdiyse onay yazılmaz; bekleyen atama hareketler durunca yeniden yapılır.
        if (assigned.status !== 201) {
          expect([assigned.status, assigned.body.code]).toEqual([409, 'OFFICE_APPROVAL_REQUEST_STALE']);
          expect((await owners(ledgerId)).at(-1)!.id).toBe(owner.id);
          const again = await assign(ledgerId, { clientId: next, supersedesId: owner.id });
          expect(again.status).toBe(201);
          owner = { id: again.body.id, clientId: next };
        } else owner = { id: assigned.body.id, clientId: next };
        active = renewed.body.id;
        // Ya güncel sahibi anlatır ya da etkilenen listesindedir; sessizce bayat kalmaz.
        const expected = 150 + (next === clientB ? 150 : 0);
        expect(Number(renewed.body.closingBalance) === expected || (await listedIds()).includes(active)).toBe(true);
      }
      await sleep(1200); // istatistik görünümü gecikmeli yazılır
      expect((await deadlocks()) - start).toBe(0);
    });
  });

  describe('K4-A — çok alacaklı dağıtımda avans mahsubu', () => {
    const cluster = async () => {
      await addB();
      const id = await seedApprovedReimbursement(db, w, 100, 250);
      await db.collectionDisposition.update({ where: { id }, data: { beneficiaryScope: 'CASE_CREDITOR_CLUSTER', caseClientId: null } });
      return id;
    };

    it('alacaklısız öneri 400; alacaklı seçilince öneri kaydedilir', async () => {
      const id = await cluster();
      await db.collectionDisposition.update({ where: { id }, data: { status: 'HELD_PENDING_DISTRIBUTION', approvalRequestId: null, approvedById: null } });
      const lines = (caseClientId?: string) => [
        { type: 'OFFSET_CLIENT_ADVANCE', amount: '250', ...(caseClientId ? { caseClientId } : {}) },
        { type: 'CLIENT_PAYABLE', amount: '100', caseClientId: w.caseClientId },
      ];
      const refused = await http.post(w.adminId, `/collection-dispositions/${id}/recommend`, { lines: lines() });
      expect([refused.status, refused.body.code]).toEqual([400, 'OFFSET_CLIENT_ADVANCE_CREDITOR_REQUIRED']);
      const accepted = await http.post(w.adminId, `/collection-dispositions/${id}/recommend`, { lines: lines(linkB) });
      expect([accepted.status, accepted.body.message]).toEqual([201, undefined]);
    });

    it('tek alacaklı kapsamında satırın alacaklısı dağıtımınkinden farklı olamaz', async () => {
      await addB();
      const id = await seedApprovedReimbursement(db, w, 100, 250);
      await db.collectionDisposition.update({ where: { id }, data: { status: 'HELD_PENDING_DISTRIBUTION', approvalRequestId: null, approvedById: null } });
      const res = await http.post(w.adminId, `/collection-dispositions/${id}/recommend`, {
        lines: [{ type: 'OFFSET_CLIENT_ADVANCE', amount: '250', caseClientId: linkB }, { type: 'CLIENT_PAYABLE', amount: '100', caseClientId: w.caseClientId }],
      });
      expect([res.status, res.body.code]).toEqual([400, 'OFFSET_CLIENT_ADVANCE_CREDITOR_MISMATCH']);
    });

    it('karardan önce alacaklısız onaylanmış satır kesinleşmez: 400, avans / defter / durum değişmez', async () => {
      const id = await cluster();
      const before = await money();
      const res = await http.post(w.adminId, `/collection-dispositions/${id}/post`, {});
      expect([res.status, res.body.code]).toEqual([400, 'OFFSET_CLIENT_ADVANCE_CREDITOR_REQUIRED']);
      expect(await money()).toEqual(before);
      expect((await db.collectionDisposition.findUniqueOrThrow({ where: { id } })).status).toBe('DISTRIBUTION_APPROVED');
    });

    it('eskiden alacaklısız kesinleşmiş mahsup satırı belgeli atanabilir', async () => {
      const id = await seedApprovedReimbursement(db, w, 100, 250);
      await partner(); // soru 51-B: ikinci mali yetkili yokken dağıtım kesinleşmez
      expect((await http.post(w.adminId, `/collection-dispositions/${id}/post`, {})).status).toBe(201);
      await addB();
      await db.collectionDisposition.update({ where: { id }, data: { beneficiaryScope: 'CASE_CREDITOR_CLUSTER', caseClientId: null, postedAt: OCT_10 } });
      const ledger = await db.balanceLedger.findFirstOrThrow({ where: { tenantId: w.tenantId, source: { startsWith: 'disposition_line:' } } });
      await inOctober(ledger.id);
      expect((await statement(clientB)).body.code).toBe(STOPPED);
      expect((await assign(ledger.id)).body.code).toBe('BALANCE_LEDGER_OWNER_OFFSET_REVIEW_REQUIRED'); // R06b S13: ayrı inceleme
      expect((await assign(ledger.id, { offsetReviewed: true })).status).toBe(201);
      expect(await closing(clientB)).toBe(250);
    });
  });
});
