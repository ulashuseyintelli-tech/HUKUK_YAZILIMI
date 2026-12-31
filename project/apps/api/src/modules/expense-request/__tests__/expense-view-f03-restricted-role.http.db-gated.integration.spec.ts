/**
 * FINAL R03 Y-38 ve eki — kısıtlı profilde dosyanın masraf görünümü: gerçek AppModule, gerçek HTTP ve yalnız belgeli (policy07)
 * hakları taşıyan gerçek PostgreSQL rolü. Rol `ExpensePaymentReversal`i hiç, `ExpenseAuditLog`u bütünüyle (`userId`) okuyamaz; ek hak VERİLMEZ.
 *
 * Talep, tutar, ödeme ve durum eksiksiz döner; okunamayan iki bilgi `null` / "yok" diye değil, `auditInfoUnavailable` ile bildirilir.
 * Rol burada kurulur, testin sonunda silinir. Bütün veri sentetiktir.
 */
// CaseController grafiği `pdf-poppler`'ı yükler; paket Linux'ta yükleme anında process.exit(1) verir.
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { randomUUID } from 'node:crypto';
import { INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import * as request from 'supertest';
import { f03TestRole } from '../../../common/__tests__/f03-test-role';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { INTEREST_FREE, seedClaimItem } from '../../../../test/interest-claim-seeds';
import { closeExpenseTasksInTx, expenseSentFollowupTaskKey } from '../expense-task-link';
import { metinOnayla } from '../../../../test/belge-metni-onayi';
import { grantClientFinance } from '../../../../test/finance-access';
import { readableDocumentText } from '../../template-engine/__tests__/pdf-text-extract';

const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('Y-38 kısıtlı rol testi CI ortamında onaylı bir TEST_DATABASE_URL ister.');
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb('FINAL R03 Y-38 — kısıtlı rolle masraf görünümü', () => {
  jest.setTimeout(120_000);
  const db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
  const f03 = f03TestRole(db, TEST_DB_URL);
  let app: INestApplication;
  let restricted: PrismaClient;
  let token: string;
  let tenantId: string;
  let caseId: string;
  let clientId: string;
  let paidId: string;
  let rejectedId: string;
  let pendingId: string;
  let taskId: string;

  const get = (path: string) => request(app.getHttpServer()).get(`/api${path}`).set('Authorization', `Bearer ${token}`);
  const ok = async (path: string) => {
    const response = await get(path);
    expect({ path, status: response.status, body: response.status === 200 ? undefined : response.body }).toEqual({ path, status: 200, body: undefined });
    return response.body;
  };

  beforeAll(async () => {
    await db.$executeRawUnsafe('DROP SCHEMA IF EXISTS f03_guard CASCADE');
    await f03.create();
    await db.$executeRawUnsafe(`GRANT SELECT ON public."DocumentTextApproval" TO "${f03.role}"`); // sürümün istediği okuma hakkı (YAYIN-NOTLARI); yazma hakkı yok
    await f03.install();
    Object.assign(process.env, { DATABASE_URL: f03.url, HUKUK_F03_LIMITED_WRITES: '1', HUKUK_INTERACTIVE_ONLY: '1', JWT_SECRET: randomUUID() + randomUUID() });
    restricted = new PrismaClient({ datasources: { db: { url: f03.url } } });
    // Profil içe aktarma anında okunur; uygulama bu yüzden ortam kurulduktan SONRA yüklenir.
    const { AppModule } = await import('../../../app.module');
    const { PrismaService } = await import('../../../prisma/prisma.service');
    const { PublicIntakeRateLimitStore } = await import('../../client-intake-public/public-intake-rate-limit.store');
    Logger.overrideLogger(false);
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(PrismaService).useValue(restricted)
      .overrideProvider(PublicIntakeRateLimitStore).useValue({ consume: async () => ({ allowed: true, ipCount: 1, tokenCount: 1, retryAfterMs: 0 }) }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.setGlobalPrefix('api');
    await app.listen(0, '127.0.0.1');

    const password = randomUUID();
    const email = `yonetici-${f03.suffix}@example.test`;
    tenantId = (await db.tenant.create({ data: { name: 'Sentetik büro', slug: `y38-${f03.suffix}` } })).id;
    const officeId = (await db.office.create({ data: { tenantId, name: 'Sentetik ofis' } })).id;
    caseId = (await db.case.create({ data: { tenantId, fileNumber: `Y38-${f03.suffix}`, type: 'GENERAL_EXECUTION' } })).id;
    clientId = (await db.client.create({ data: { tenantId, type: 'INDIVIDUAL', name: 'Sentetik Müvekkil', displayName: 'Sentetik Müvekkil' } })).id;
    await db.caseClient.create({ data: { caseId, clientId } });
    const user = await db.user.create({ data: { tenantId, email, name: 'Sentetik', surname: 'Yönetici', role: 'ADMIN', passwordHash: await bcrypt.hash(password, 4) } });
    await metinOnayla(db, tenantId, user.id); // resmî ihtar ve işlemiş faiz metni onaylı büro; onaysız hâli belge-metni-onayi testinde
    await grantClientFinance(db, tenantId, user.id, clientId); // Soru 17 (B): yönetici rolü izin yerine geçmez
    const lawyer = await db.lawyer.create({ data: { tenantId, officeId, userId: user.id, name: 'Sentetik', surname: 'Yönetici', lawyerRank: 'PARTNER', email } });
    await db.caseLawyer.create({ data: { caseId, lawyerId: lawyer.id } });

    const base = { tenantId, caseId, clientId, createdById: user.id, totalAmount: 100 };
    paidId = (await db.expenseRequest.create({ data: {
      ...base, status: 'PARTIAL', paidTotal: 40, dueDate: new Date('2026-01-05T00:00:00Z'),
      requestItems: { create: { itemCode: 'S1', label: 'Sentetik kalem', suggestedAmount: 100, finalAmount: 100 } },
      payments: { create: { amount: 40, paymentDate: new Date('2026-01-02T09:00:00Z'), method: 'CASH' } },
      auditLogs: { create: { action: 'EMAIL_FAILED', details: { errorCode: 'NO_CLIENT_EMAIL' } } },
    } })).id;
    rejectedId = (await db.expenseRequest.create({ data: {
      ...base, status: 'PENDING', expenseApprovalStatus: 'REJECTED', approvedById: user.id, approvedAt: new Date('2026-01-03T09:00:00Z'),
      auditLogs: { create: { action: 'APPROVAL_REJECTED', details: { scope: 'DISTRIBUTION', note: 'Sentetik gerekçe' } } },
    } })).id;
    pendingId = (await db.expenseRequest.create({ data: { ...base, status: 'PENDING' } })).id;
    taskId = (await db.task.create({ data: { tenantId, caseId, title: 'Masraf takibi', status: 'PENDING', createdById: user.id, dedupeKey: expenseSentFollowupTaskKey(paidId) } })).id;
    await db.$transaction((tx) => closeExpenseTasksInTx(tx, tenantId, { id: paidId, caseId }, 'EXPENSE_OFFSET', new Date()));

    const login = await request(app.getHttpServer()).post('/api/auth/login').send({ email, password, tenantSlug: `y38-${f03.suffix}` }).expect(201);
    token = login.body.token;
  });

  afterAll(async () => {
    try {
      await app?.close();
      await restricted?.$disconnect();
      const own = { where: { tenantId } };
      await db.taskHistoryEvent.deleteMany(own);
      await db.auditLog.deleteMany(own);
      await db.task.deleteMany(own);
      await db.expenseRequest.deleteMany(own);
      await db.errorLog.deleteMany(own);
      await db.case.deleteMany(own);
      await db.client.deleteMany(own);
      await db.debtor.deleteMany(own);
      await db.lawyer.deleteMany(own);
      await db.user.deleteMany(own);
      await db.office.deleteMany(own);
      await db.tenant.deleteMany({ where: { id: tenantId } });
    } finally {
      await f03.drop();
      await db.$disconnect();
    }
  });

  it('rol iki tablonun satırını bütünüyle okuyamaz (düzenek kanıtı)', async () => {
    await expect(restricted.expenseAuditLog.findFirst()).rejects.toThrow(/42501|permission denied/);
    await expect(restricted.expensePaymentReversal.findFirst()).rejects.toThrow(/42501|permission denied/);
  });

  /** Talep, tutar, ödeme ve durum tam; okunamayan bilgi açık alanla, "yok" değeri taşımadan. */
  const expectPaidFinance = (finance: Record<string, unknown>) => {
    expect(finance).toMatchObject({
      id: paidId, status: 'PARTIAL', totalAmount: 100, paidAmount: 40, remaining: '60.00', currency: 'TRY', pastDue: true, hasPaymentHistory: true, hasSendEvidence: false,
      items: [{ code: 'S1', finalAmount: 100 }], payments: [{ amount: 40, method: 'CASH' }], auditInfoUnavailable: true,
    });
    expect(finance).not.toHaveProperty('lastEmailAttempt');
    const [payment] = finance.payments as object[];
    expect(payment).not.toHaveProperty('reversedAt');
    expect(payment).not.toHaveProperty('idempotencyKeyDigest');
  };

  /**
   * R04 Y-84 — Muhasebe Defteri panelinin masraf kapısı yalnız belgeli sütunları okur: yevmiyenin mahsup kimliği (`offsetId`,
   * `sourceId`) bu role kapalıdır. Mahsup yoksa panel açıktır; masrafı gizli mahsup varsa kapının kendi 403'ü döner (rol reddi değil).
   */
  it('GET /accounting-journal/financial-statements: masraf görünüm bayrağı açıkken de rol reddi almaz', async () => {
    const { EXPENSE_VIEW_SCOPE_FLAG } = await import('../expense-view-scope'); // yukarıda içe aktarılsa kısıtlı profil ortamdan önce okunurdu
    const before = process.env[EXPENSE_VIEW_SCOPE_FLAG];
    const path = `/accounting-journal/financial-statements?statementType=CLIENT_CASE_STATEMENT&dateBasis=postedAt&from=2026-01-01&to=2026-12-31&currency=TRY&caseId=${caseId}&clientId=${clientId}`;
    const caseClientId = (await db.caseClient.findFirstOrThrow({ where: { caseId, clientId } })).id;
    const otherCaseId = (await db.case.create({ data: { tenantId, fileNumber: `Y84-${f03.suffix}`, type: 'GENERAL_EXECUTION' } })).id;
    const offsetOf = async (createdById: string, expenseCaseId: string) => {
      const expense = await db.expenseRequest.create({ data: { tenantId, caseId: expenseCaseId, clientId, createdById, totalAmount: 25, status: 'PENDING' } });
      const offset = await db.clientOffset.create({
        data: { tenantId, clientId, amount: 25, kind: 'APPLY', payableCaseId: caseId, payableCaseClientId: caseClientId, expenseCaseId, expenseRequestId: expense.id, idempotencyKey: `y84-${randomUUID()}`, createdById },
      });
      await db.accountingJournalEntry.create({
        data: {
          tenantId, caseId, entryType: 'CLIENT_OFFSET_APPLIED', sourceType: 'CLIENT_OFFSET', sourceId: offset.id, sourceAction: 'apply', idempotencyKey: `y84-${randomUUID()}`, postedAt: new Date('2026-02-02T09:00:00Z'),
          lines: { create: [{ tenantId, lineNo: 1, accountCode: 'CLIENT_PAYABLE', direction: 'DEBIT', amount: 25, caseId, clientId, caseClientId, offsetId: offset.id }] },
        },
      });
    };
    process.env[EXPENSE_VIEW_SCOPE_FLAG] = 'true';
    try {
      expect((await ok(path)).movements).toEqual([]);
      await offsetOf((await db.user.findFirstOrThrow({ where: { tenantId } })).id, caseId);
      expect((await ok(path)).movements).toHaveLength(1);
      await offsetOf('sentetik-baska-kullanici', otherCaseId); // aktörün görevli olmadığı dosyanın masrafı
      const response = await get(path);
      expect({ status: response.status, code: response.body.code }).toEqual({ status: 403, code: 'EXPENSE_VIEW_SCOPE_JOURNAL_REPORT' });
    } finally {
      if (before === undefined) delete process.env[EXPENSE_VIEW_SCOPE_FLAG]; else process.env[EXPENSE_VIEW_SCOPE_FLAG] = before;
      await db.accountingJournalEntry.deleteMany({ where: { tenantId } });
      await db.clientOffset.deleteMany({ where: { tenantId } });
      await db.expenseRequest.deleteMany({ where: { tenantId, totalAmount: 25 } });
    }
  });

  /**
   * R04 Y-60 — dosyadan üretilen belge erişim izini bu rolle yazabilir (AuditLog ekleme hakkı belgelidir); numara görevliye tam.
   * Şablon motorunun dosya belgeleri bu profilde ayrı nedenle kapalıdır: `EstateHeir` okuma hakkı yoktur.
   */
  it('GET /documents/case/:caseId/payment-order: görevliye tam numara, erişim izi yazılır; rol reddi yok. UYAP dosyası verilmez, iz yazmaz', async () => {
    const debtor = await db.debtor.create({ data: { tenantId, type: 'INDIVIDUAL', name: 'Sentetik Borçlu', firstName: 'Sentetik', lastName: 'Borçlu' } });
    await db.caseDebtor.create({ data: { caseId, debtorId: debtor.id, role: 'ASIL_BORCLU' } });
    await db.client.update({ where: { id: clientId }, data: { tckn: '10000000146' } });
    await db.case.update({ where: { id: caseId }, data: { clientId } });
    await seedClaimItem(db, { tenantId, caseId }, 'EXPENSE', 777.43, INTEREST_FREE); // alacaksız dosyadan UYAP dosyası çıkmaz (69-A)
    const uyap = await get(`/documents/case/${caseId}/uyap-xml`);
    expect({ status: uyap.status, code: uyap.body.code, number: JSON.stringify(uyap.body).includes('10000000146') }).toEqual({ status: 400, code: 'UYAP_DOSYASI_VERILMIYOR', number: false });
    expect(await db.auditLog.count({ where: { tenantId, action: 'CASE_DOCUMENT_CLIENT_IDENTITY_ACCESS' } })).toBe(0);
    // Hesap kaydı hakkı politikada bekliyor: kurulana kadar belge çıkmaz, nedeni yazılır ve erişim izi kalmaz
    const stopped = await get(`/documents/case/${caseId}/payment-order`);
    expect({ status: stopped.status, code: stopped.body.code, message: stopped.body.message }).toEqual({ status: 400, code: 'HESAP_KAYDI_YAZILAMADI', message: expect.stringContaining('veritabanı yetkisi hesap kaydını kapsamıyor') });
    expect(await db.auditLog.count({ where: { tenantId, action: 'CASE_DOCUMENT_CLIENT_IDENTITY_ACCESS' } })).toBe(0);
    await f03.grantPending();
    const response = await get(`/documents/case/${caseId}/payment-order`).responseType('blob').then((sent) => sent).finally(() => f03.revokePending());
    expect(await db.interestCalculationRecord.count({ where: { tenantId, caseId, purpose: 'ODEME_EMRI' } })).toBe(1);
    expect(response.status).toBe(200);
    expect(readableDocumentText(response.body as Buffer)).toContain('10000000146'); // belge gerçek PDF'tir
    expect(await db.auditLog.count({ where: { tenantId, action: 'CASE_DOCUMENT_CLIENT_IDENTITY_ACCESS', decisionResult: 'ALLOW' } })).toBe(1);
  });

  it('GET /expense-requests/:id/three-view 200', async () => expectPaidFinance((await ok(`/expense-requests/${paidId}/three-view`)).finance));

  it('GET /expense-requests/case/:caseId/three-view 200; bütün talepler döner', async () => {
    const rows: Array<{ finance: Record<string, unknown> }> = await ok(`/expense-requests/case/${caseId}/three-view`);
    expect(rows.map((row) => row.finance.id).sort()).toEqual([paidId, rejectedId, pendingId].sort());
    expectPaidFinance(rows.find((row) => row.finance.id === paidId)!.finance);
  });

  it('GET /expense-requests/case/:caseId/finance-items 200; bütün talepler döner', async () => {
    const rows: Array<Record<string, unknown>> = await ok(`/expense-requests/case/${caseId}/finance-items`);
    expect(rows).toHaveLength(3);
    expectPaidFinance(rows.find((row) => row.id === paidId)!);
  });

  it('GET /expense-requests/by-case/:caseId reddedilmiş talep varken 200; gerekçenin okunamadığını bildirir', async () => {
    const rows: Array<{ id: string; distributionDecision: Record<string, unknown> }> = await ok(`/expense-requests/by-case/${caseId}`);
    const decision = (id: string) => rows.find((row) => row.id === id)!.distributionDecision;
    expect(decision(rejectedId)).toMatchObject({ decidedByName: 'Sentetik Yönetici', rejectionNote: null, rejectionNoteRecorded: false, auditInfoUnavailable: true });
    expect(decision(pendingId)).not.toHaveProperty('auditInfoUnavailable');
  });

  it('bekleyen dağıtım kararları listesi (F06R03-S9-172) aynı rolle 200', async () => {
    const page = await ok('/expense-requests/pending-distribution-decisions?page=1');
    expect(page.items.map((row: { id: string }) => row.id).sort()).toEqual([paidId, pendingId].sort());
  });

  it('kapanış nedeni (EK-10) aynı rolle okunur', async () => {
    expect((await ok(`/tasks/${taskId}`)).closureReason).toBe('EXPENSE_OFFSET');
  });

  it('müvekkil cari hareketleri (Y-55) aynı rolle 200; ters kaydın okunamadığını bildirir', async () => {
    const { data } = await ok(`/clients/${clientId}/accounting/movements`);
    expect(data.items.map((item: { sourceType: string }) => item.sourceType)).toContain('EXPENSE_PAYMENT');
    expect(data.expensePaymentReversalsUnavailable).toBe(true);
  });
});
