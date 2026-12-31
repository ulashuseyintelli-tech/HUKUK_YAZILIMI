/**
 * TM3 Faz C C-1 — ClientOffsetService testleri (Müvekkil Mahsubu).
 *
 * Kapsam:
 *  - GÜVENLİK (explicit, dormant @CpeRequired'a güvenilmez): PARTNER/MANAGER apply+reverse; diğer roller 403;
 *    sahte approvalRef yetki vermez; @CpeRequired future-metadata MEVCUT ama service-level guard bağımsız çalışır.
 *  - createOffset: happy APPLY; amount<=min(payableOutstanding,expenseUnpaid); cross-currency/foreign-leg reject;
 *    prior APPLY available'ı düşürür; idempotency (pre + in-tx replay/conflict); advisory-lock; audit DIRECT_CAPABILITY; approvalRef=null.
 *  - reverseOffset: happy REVERSAL (ayrı immutable row, aynı amount); reason≥10; original yok→404; REVERSAL reverse edilemez;
 *    double-reversal→409; idempotency replay.
 *  - eligibility: available>0 payable bucket + unpaid>0 expense listelenir; sıfır/currency-mismatch elenir.
 *  - listOffsets: tenant+client scope + filtre.
 *  - F07 R03 K8 / K-EK-22: yalnız dağıtım onayı verilmiş masraf; LAWYER_PAID ve RECEIVED kapalı (erken ret, kilit altı
 *    karar, seçici; HTTP + veritabanı kanıtı: client-offset-expense-rules.http.db-gated.integration.spec.ts).
 *  - K-EK-22 masraf görünüm kapsamı: bayrak kapalıyken ek sorgu yok; çözücü yoksa 403 (HTTP + veritabanı kanıtı:
 *    client-offset-expense-view-scope.http.db-gated.integration.spec.ts).
 */
import 'reflect-metadata';
import { BadRequestException, NotFoundException, ConflictException, ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { fakeFinanceGrants } from '../../../../test/finance-access';
import { ClientOffsetService, offsetExpenseBlock } from '../client-offset.service';
import { ClientSettlementReadService } from '../client-settlement-read.service';
import { ClientOffsetController } from '../client-offset.controller';
import { CPE_ACTION_CODE_KEY } from '../../policy-engine/decorators/cpe-required.decorator';
import { ActionCode } from '../../policy-engine/types/action-code.enum';
import { payoutLockKey } from '../payout-lock';
import { financeAuthorityLockKey } from '../../work-scope-permission/second-finance-approver';

const D = (n: number) => new Prisma.Decimal(n);
const PARTNER = { lawyer: { lawyerRank: 'PARTNER' }, staffMember: null };
const MANAGER = { lawyer: null, staffMember: { staffType: 'MANAGER' } };
const PLAIN_LAWYER = { lawyer: { lawyerRank: 'LAWYER' }, staffMember: null };
const OFFSET_CREATED_AT = new Date('2026-06-21T10:00:00.000Z');
const REVERSAL_CREATED_AT = new Date('2026-06-21T11:00:00.000Z');

// payable=1000 (1 confirmed CLIENT_PAYABLE line), expense unpaid=1000 (ER total 1000 / paid 0)
function makeDb(opts: any = {}) {
  const db: any = {
    // Mali izin (soru 17-B): aktör u1 yalnız cl-1'e izinlidir.
    permissionGrant: fakeFinanceGrants({ tenantId: 't1', views: { u1: ['cl-1'] } }),
    client: { count: jest.fn(async ({ where }: any) => (where.id.notIn.includes('cl-1') ? 0 : 1)) },
    user: {
      findUnique: jest.fn().mockResolvedValue('user' in opts ? opts.user : PARTNER),
      findFirst: jest.fn().mockResolvedValue(opts.userDetail ?? { id: 'u1', name: 'Ayşe', surname: 'Yılmaz' }),
      findMany: jest.fn().mockResolvedValue(opts.auditUsers ?? [{ id: 'u1', name: 'Ayşe', surname: 'Yılmaz' }]),
    },
    caseClient: {
      findFirst: jest.fn().mockResolvedValue('cc' in opts ? opts.cc : { id: 'cc-A', role: 'ALACAKLI' }),
      findMany: jest.fn().mockResolvedValue(opts.ccList ?? []),
    },
    case: {
      // Dosyaların tek müvekkili cl-1'dir: mali izin süzgeci, izinli müvekkiller arasında onu arar.
      count: jest.fn(async ({ where }: any) => (JSON.stringify(where).includes('"every"') && !JSON.stringify(where).includes('"cl-1"') ? 0 : 1)),
      findFirst: jest.fn().mockImplementation((args: any) => {
        if (args.where?.id === 'case-P') return Promise.resolve(opts.payableCase ?? { id: 'case-P', fileNumber: '2026/1', executionFileNumber: '2026/EX-1' });
        if (args.where?.id === 'case-E') return Promise.resolve(opts.expenseCase ?? { id: 'case-E', fileNumber: '2026/2', executionFileNumber: '2026/EX-2' });
        return Promise.resolve(null);
      }),
    },
    expenseRequest: {
      findFirst: jest.fn().mockResolvedValue(
        'er' in opts ? opts.er : { id: 'er-1', totalAmount: D(1000), paidTotal: D(0), currency: 'TRY', status: 'PENDING', expenseApprovalStatus: 'APPROVED', packageCode: 'UYAP_PRE', stageCode: 'OPENING', requestItems: [{ label: 'Peşin harç' }] },
      ),
      findMany: jest.fn().mockResolvedValue(opts.erList ?? []),
    },
    collectionDispositionLine: {
      findMany: jest.fn().mockResolvedValue(opts.payableLines ?? [{ amount: D(1000), disposition: { collectionId: 'col1' } }]),
      groupBy: jest.fn().mockResolvedValue(opts.reservedLines ?? []), // FINAL R03 B02-EK-1: dağıtıma ayrılan tutar
    },
    collection: { findMany: jest.fn().mockResolvedValue(opts.confirmed ?? [{ id: 'col1' }]) },
    accountingJournalLine: { aggregate: jest.fn().mockResolvedValue({ _sum: { amount: null } }), findMany: jest.fn().mockResolvedValue([]) }, // müvekkil iadesi yok
    clientPayout: { aggregate: jest.fn().mockResolvedValue({ _sum: { amount: opts.paid ?? null } }) },
    clientOffset: {
      findUnique: jest.fn().mockResolvedValue(opts.existing ?? null),
      findFirst: jest.fn().mockResolvedValue(opts.alreadyReversed ?? null),
      create: jest.fn().mockResolvedValue({ id: opts.newId ?? 'off-new', createdAt: opts.createdAt ?? OFFSET_CREATED_AT }),
      findMany: jest.fn().mockResolvedValue(opts.offsetList ?? []),
      aggregate: jest.fn().mockImplementation((args: any) => {
        const w = args.where ?? {};
        if (w.payableCaseId !== undefined) {
          return Promise.resolve({ _sum: { amount: w.kind === 'APPLY' ? (opts.offPayApply ?? null) : (opts.offPayRev ?? null) } });
        }
        if (w.expenseRequestId !== undefined) {
          return Promise.resolve({ _sum: { amount: w.kind === 'APPLY' ? (opts.offExpApply ?? null) : (opts.offExpRev ?? null) } });
        }
        return Promise.resolve({ _sum: { amount: null } });
      }),
    },
    // FAZ-1b: computeExpenseRemaining reimbursement application terimleri (offset testlerinde application yok → null = 0).
    collectionDispositionExpenseApplication: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { amount: null } }),
    },
    auditLog: {
      findMany: jest.fn().mockResolvedValue(opts.auditRows ?? []),
    },
    // FINAL R03 K-EK-05: kalan bitince / yeniden açılınca görev adımı bakar (bu birim testlerinde bağlı görev yok).
    task: { findMany: jest.fn().mockResolvedValue([]) },
    $executeRaw: jest.fn().mockResolvedValue(1),
    $queryRaw: jest.fn().mockResolvedValue([]), // B10: aktör satırı FOR SHARE kilidi
  };
  db.$transaction = jest.fn().mockImplementation(async (cb: any) => cb(db));
  return db;
}

const audit = () => ({ logInTransaction: jest.fn().mockResolvedValue(undefined) }) as any;
const journalWriter = () => ({
  write: jest.fn().mockResolvedValue({
    ok: true,
    output: { status: 'CREATED', journalEntryId: 'journal-1', idempotencyKey: 'journal-key', sourceVersion: 'journal-version', lineCount: 2 },
  }),
}) as any;
/**
 * Soru 17-B: servis, masrafın aktöre görünür olduğunu işlemden önce ayrı bir okumayla arar. O okuma burada yanıtlanır; `db.expenseRequest.findFirst`
 * yalnız masraf ayağının (tutar / durum) okumalarını sayar. cl-1 izni süzgeçte yoksa masraf görünmez.
 */
const isVisibilityRead = ({ where, select }: any) => !!where.AND && Object.keys(select ?? {}).join() === 'id';
const withVisibility = (db: any) => Object.create(db, {
  expenseRequest: { value: { ...db.expenseRequest, findFirst: (args: any) => (isVisibilityRead(args)
    ? Promise.resolve(JSON.stringify(args.where.AND).includes('"cl-1"') ? { id: args.where.id } : null) : db.expenseRequest.findFirst(args)) } },
});
const svc = (db: any, a: any = audit(), writer: any = journalWriter()) => ({
  service: new ClientOffsetService(withVisibility(db), a, new ClientSettlementReadService(db), writer),
  audit: a,
  journalWriter: writer,
});

function firstJournalDraft(writer: any) {
  expect(writer.write).toHaveBeenCalledTimes(1);
  return writer.write.mock.calls[0][0].draft;
}

function journalLine(draft: any, accountCode: string) {
  const line = draft.lines.find((candidate: any) => candidate.accountCode === accountCode);
  expect(line).toBeDefined();
  return line;
}

const CREATE = (over: any = {}) => ({
  clientId: 'cl-1',
  currency: 'TRY',
  payableCaseId: 'case-P',
  payableCaseClientId: 'cc-A',
  expenseCaseId: 'case-E',
  expenseRequestId: 'er-1',
  amount: '400',
  idempotencyKey: 'k1',
  ...over,
});
const REVERSE = (over: any = {}) => ({ reason: 'Hatalı mahsup düzeltmesi', idempotencyKey: 'rk1', ...over });
const APPLY_ROW = (over: any = {}) => ({
  id: 'off-1',
  kind: 'APPLY',
  clientId: 'cl-1',
  amount: D(400),
  currency: 'TRY',
  payableCaseId: 'case-P',
  payableCaseClientId: 'cc-A',
  expenseCaseId: 'case-E',
  expenseRequestId: 'er-1',
  reversesOffsetId: null,
  ...over,
});

describe('ClientOffsetService.createOffset', () => {
  it('happy APPLY: amount<=min(payable,expense) → created + advisory-lock + kind=APPLY + approvalRef=null + audit DIRECT_CAPABILITY', async () => {
    const db = makeDb();
    const { service, audit: a, journalWriter: j } = svc(db);
    const res = await service.createOffset('t1', 'u1', CREATE({ amount: '400' }));
    expect(res).toEqual({ created: true, offsetId: 'off-new' });
    expect(db.$executeRaw).toHaveBeenCalled(); // pg_advisory_xact_lock
    expect(db.clientOffset.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ kind: 'APPLY', approvalRef: null, createdById: 'u1', amount: D(400), reversesOffsetId: null }) }),
    );
    expect(j.write).toHaveBeenCalledWith(
      expect.objectContaining({
        draft: expect.objectContaining({
          sourceType: 'CLIENT_OFFSET',
          sourceAction: 'apply',
          entryType: 'CLIENT_OFFSET_APPLIED',
          sourceId: 'off-new',
          sourceVersion: '2026-06-21T10:00:00.000Z:off-new',
          idempotencyKey: 'acct-journal:v1:t1:CLIENT_OFFSET:off-new:apply:2026-06-21T10:00:00.000Z:off-new',
          reversalOf: null,
          lines: expect.arrayContaining([
            expect.objectContaining({ accountCode: 'CLIENT_PAYABLE', direction: 'DEBIT', offsetId: 'off-new', caseClientId: 'cc-A' }),
            expect.objectContaining({ accountCode: 'CLIENT_EXPENSE_RECEIVABLE', direction: 'CREDIT', offsetId: 'off-new', caseClientId: null }),
          ]),
        }),
      }),
      db,
    );
    const draft = firstJournalDraft(j);
    expect(j.write.mock.calls[0][1]).toBe(db);
    expect(draft).toEqual(
      expect.objectContaining({
        tenantId: 't1',
        caseId: 'case-P',
        currency: 'TRY',
        entryType: 'CLIENT_OFFSET_APPLIED',
        sourceType: 'CLIENT_OFFSET',
        sourceId: 'off-new',
        sourceAction: 'apply',
        sourceVersion: '2026-06-21T10:00:00.000Z:off-new',
        postedById: 'u1',
        idempotencyKey: 'acct-journal:v1:t1:CLIENT_OFFSET:off-new:apply:2026-06-21T10:00:00.000Z:off-new',
        idempotencyMaterial: {
          tenantId: 't1',
          sourceType: 'CLIENT_OFFSET',
          sourceId: 'off-new',
          sourceAction: 'apply',
          sourceVersion: '2026-06-21T10:00:00.000Z:off-new',
        },
        reversalOf: null,
      }),
    );
    expect(draft.metadata).toEqual(expect.objectContaining({ authorizationMode: 'DIRECT_CAPABILITY', description: 'Client offset applied' }));
    expect(draft.lines).toHaveLength(2);
    expect(journalLine(draft, 'CLIENT_PAYABLE')).toEqual(
      expect.objectContaining({
        lineNo: 1,
        tenantId: 't1',
        direction: 'DEBIT',
        amount: '400.00',
        currency: 'TRY',
        caseId: 'case-P',
        clientId: 'cl-1',
        caseClientId: 'cc-A',
        offsetId: 'off-new',
        payoutId: null,
        expenseRequestId: null,
      }),
    );
    expect(journalLine(draft, 'CLIENT_EXPENSE_RECEIVABLE')).toEqual(
      expect.objectContaining({
        lineNo: 2,
        tenantId: 't1',
        direction: 'CREDIT',
        amount: '400.00',
        currency: 'TRY',
        caseId: 'case-E',
        clientId: 'cl-1',
        caseClientId: null,
        offsetId: 'off-new',
        payoutId: null,
        expenseRequestId: 'er-1',
      }),
    );
    expect(a.logInTransaction).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ action: 'CLIENT_OFFSET_CREATED', metadata: expect.objectContaining({ authorizationMode: 'DIRECT_CAPABILITY' }) }),
    );
    expect(db.clientOffset.create.mock.invocationCallOrder[0]).toBeLessThan(j.write.mock.invocationCallOrder[0]);
    expect(j.write.mock.invocationCallOrder[0]).toBeLessThan(a.logInTransaction.mock.invocationCallOrder[0]);
  });

  it('amount > min(payable,expense) → BadRequest OFFSET_EXCEEDS_AVAILABLE (expense unpaid sınırlar)', async () => {
    const db = makeDb({ er: { id: 'er-1', totalAmount: D(300), paidTotal: D(0), currency: 'TRY', expenseApprovalStatus: 'APPROVED' } });
    await expect(svc(db).service.createOffset('t1', 'u1', CREATE({ amount: '500' }))).rejects.toThrow(BadRequestException);
    expect(db.clientOffset.create).not.toHaveBeenCalled();
  });

  it('amount == min(payable,expense) → boundary created', async () => {
    const db = makeDb({ er: { id: 'er-1', totalAmount: D(300), paidTotal: D(0), currency: 'TRY', expenseApprovalStatus: 'APPROVED' } });
    const res = await svc(db).service.createOffset('t1', 'u1', CREATE({ amount: '300' }));
    expect(res.created).toBe(true);
  });

  it('foreign payable leg (caseClient bulunamadı) → BadRequest', async () => {
    const db = makeDb({ cc: null });
    await expect(svc(db).service.createOffset('t1', 'u1', CREATE())).rejects.toThrow(BadRequestException);
    expect(db.clientOffset.create).not.toHaveBeenCalled();
  });

  it('foreign/cancelled expense leg (ExpenseRequest bulunamadı) → BadRequest', async () => {
    const db = makeDb({ er: null });
    await expect(svc(db).service.createOffset('t1', 'u1', CREATE())).rejects.toThrow(BadRequestException);
    expect(db.clientOffset.create).not.toHaveBeenCalled();
  });

  it('cross-currency (expense leg currency≠dto.currency) → BadRequest', async () => {
    const db = makeDb({ er: { id: 'er-1', totalAmount: D(1000), paidTotal: D(0), currency: 'USD', expenseApprovalStatus: 'APPROVED' } });
    await expect(svc(db).service.createOffset('t1', 'u1', CREATE({ currency: 'TRY' }))).rejects.toThrow(/[Cc]ross-currency/);
    expect(db.clientOffset.create).not.toHaveBeenCalled();
  });

  it('amount <= 0 → BadRequest', async () => {
    const db = makeDb();
    await expect(svc(db).service.createOffset('t1', 'u1', CREATE({ amount: '0' }))).rejects.toThrow(BadRequestException);
    expect(db.clientOffset.create).not.toHaveBeenCalled();
  });

  it('prior APPLY available payable\'ı düşürür (computeOutstanding offset term): 400 reject / 300 ok', async () => {
    // payable gross 1000, prior APPLY 700 → available 300
    const reject = makeDb({ offPayApply: D(700) });
    await expect(svc(reject).service.createOffset('t1', 'u1', CREATE({ amount: '400' }))).rejects.toThrow(BadRequestException);
    const ok = makeDb({ offPayApply: D(700) });
    const res = await svc(ok).service.createOffset('t1', 'u1', CREATE({ amount: '300' }));
    expect(res.created).toBe(true);
  });

  it('idempotency replay (pre-lock aynı payload) → created:false, create çağrılmaz', async () => {
    const db = makeDb({ existing: { ...APPLY_ROW(), id: 'off-existing' } });
    const { service, journalWriter: j } = svc(db);
    const res = await service.createOffset('t1', 'u1', CREATE({ amount: '400' }));
    expect(res).toEqual({ created: false, offsetId: 'off-existing', idempotentReplay: true });
    expect(db.clientOffset.create).not.toHaveBeenCalled();
    expect(j.write).not.toHaveBeenCalled();
  });

  it('idempotency conflict (aynı key farklı amount) → ConflictException', async () => {
    const db = makeDb({ existing: { ...APPLY_ROW(), id: 'off-existing', amount: D(999) } });
    await expect(svc(db).service.createOffset('t1', 'u1', CREATE({ amount: '400' }))).rejects.toThrow(ConflictException);
    expect(db.clientOffset.create).not.toHaveBeenCalled();
  });

  it('in-tx dup (pre null, lock altında bulunur) → replay, create çağrılmaz', async () => {
    const db = makeDb();
    db.clientOffset.findUnique
      .mockResolvedValueOnce(null) // pre-lock
      .mockResolvedValueOnce({ ...APPLY_ROW(), id: 'off-existing' }); // in-tx
    const { service, journalWriter: j } = svc(db);
    const res = await service.createOffset('t1', 'u1', CREATE({ amount: '400' }));
    expect(res.created).toBe(false);
    expect(db.clientOffset.create).not.toHaveBeenCalled();
    expect(j.write).not.toHaveBeenCalled();
  });

  it('journal writer failure rejects APPLY before audit commit path', async () => {
    const db = makeDb();
    const a = audit();
    const j = journalWriter();
    j.write.mockResolvedValueOnce({ ok: false, errors: [{ code: 'DB_WRITE_FAILED' }] });

    await expect(new ClientOffsetService(db, a, new ClientSettlementReadService(db), j).createOffset('t1', 'u1', CREATE({ amount: '400' }))).rejects.toThrow(ConflictException);

    expect(db.clientOffset.create).toHaveBeenCalled();
    expect(j.write).toHaveBeenCalled();
    expect(a.logInTransaction).not.toHaveBeenCalled();
  });
});

describe('ClientOffsetService.reverseOffset', () => {
  it('happy REVERSAL: ayrı immutable row (kind=REVERSAL, reversesOffsetId, aynı amount) + audit DIRECT_CAPABILITY', async () => {
    const db = makeDb();
    db.clientOffset.findFirst.mockResolvedValueOnce(APPLY_ROW()).mockResolvedValueOnce(null); // original / not-already-reversed
    db.clientOffset.create.mockResolvedValue({ id: 'rev-new', createdAt: REVERSAL_CREATED_AT });
    const { service, audit: a, journalWriter: j } = svc(db);
    const res = await service.reverseOffset('t1', 'u1', 'off-1', REVERSE());
    expect(res).toEqual({ created: true, offsetId: 'rev-new', reversesOffsetId: 'off-1' });
    expect(db.clientOffset.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ kind: 'REVERSAL', reversesOffsetId: 'off-1', amount: D(400), approvalRef: null }) }),
    );
    expect(j.write).toHaveBeenCalledWith(
      expect.objectContaining({
        draft: expect.objectContaining({
          sourceType: 'CLIENT_OFFSET',
          sourceAction: 'reversal',
          entryType: 'CLIENT_OFFSET_REVERSED',
          sourceId: 'rev-new',
          sourceVersion: '2026-06-21T11:00:00.000Z:rev-new',
          idempotencyKey: 'acct-journal:v1:t1:CLIENT_OFFSET:rev-new:reversal:2026-06-21T11:00:00.000Z:rev-new',
          reversalOf: expect.objectContaining({ sourceType: 'CLIENT_OFFSET', sourceId: 'off-1', sourceAction: 'apply' }),
          lines: expect.arrayContaining([
            expect.objectContaining({ accountCode: 'CLIENT_PAYABLE', direction: 'CREDIT', offsetId: 'rev-new', caseClientId: 'cc-A' }),
            expect.objectContaining({ accountCode: 'CLIENT_EXPENSE_RECEIVABLE', direction: 'DEBIT', offsetId: 'rev-new', caseClientId: null }),
          ]),
        }),
      }),
      db,
    );
    const draft = firstJournalDraft(j);
    expect(j.write.mock.calls[0][1]).toBe(db);
    expect(draft).toEqual(
      expect.objectContaining({
        tenantId: 't1',
        caseId: 'case-P',
        currency: 'TRY',
        entryType: 'CLIENT_OFFSET_REVERSED',
        sourceType: 'CLIENT_OFFSET',
        sourceId: 'rev-new',
        sourceAction: 'reversal',
        sourceVersion: '2026-06-21T11:00:00.000Z:rev-new',
        postedById: 'u1',
        idempotencyKey: 'acct-journal:v1:t1:CLIENT_OFFSET:rev-new:reversal:2026-06-21T11:00:00.000Z:rev-new',
        idempotencyMaterial: {
          tenantId: 't1',
          sourceType: 'CLIENT_OFFSET',
          sourceId: 'rev-new',
          sourceAction: 'reversal',
          sourceVersion: '2026-06-21T11:00:00.000Z:rev-new',
        },
        reversalOf: {
          sourceType: 'CLIENT_OFFSET',
          sourceId: 'off-1',
          sourceAction: 'apply',
          sourceVersion: null,
          journalEntryId: null,
        },
      }),
    );
    expect(draft.reversalOf.sourceId).not.toBe('rev-new');
    expect(draft.metadata).toEqual(expect.objectContaining({ authorizationMode: 'DIRECT_CAPABILITY', description: 'Client offset reversed' }));
    expect(draft.lines).toHaveLength(2);
    expect(journalLine(draft, 'CLIENT_PAYABLE')).toEqual(
      expect.objectContaining({
        lineNo: 1,
        tenantId: 't1',
        direction: 'CREDIT',
        amount: '400.00',
        currency: 'TRY',
        caseId: 'case-P',
        clientId: 'cl-1',
        caseClientId: 'cc-A',
        offsetId: 'rev-new',
        payoutId: null,
        expenseRequestId: null,
      }),
    );
    expect(journalLine(draft, 'CLIENT_EXPENSE_RECEIVABLE')).toEqual(
      expect.objectContaining({
        lineNo: 2,
        tenantId: 't1',
        direction: 'DEBIT',
        amount: '400.00',
        currency: 'TRY',
        caseId: 'case-E',
        clientId: 'cl-1',
        caseClientId: null,
        offsetId: 'rev-new',
        payoutId: null,
        expenseRequestId: 'er-1',
      }),
    );
    expect(a.logInTransaction).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ action: 'CLIENT_OFFSET_REVERSED', metadata: expect.objectContaining({ authorizationMode: 'DIRECT_CAPABILITY' }) }),
    );
    expect(db.clientOffset.create.mock.invocationCallOrder[0]).toBeLessThan(j.write.mock.invocationCallOrder[0]);
    expect(j.write.mock.invocationCallOrder[0]).toBeLessThan(a.logInTransaction.mock.invocationCallOrder[0]);
  });

  it('reason <10 karakter → BadRequest', async () => {
    const db = makeDb();
    await expect(svc(db).service.reverseOffset('t1', 'u1', 'off-1', REVERSE({ reason: 'kısa' }))).rejects.toThrow(BadRequestException);
  });

  it('original bulunamadı → NotFound', async () => {
    const db = makeDb();
    db.clientOffset.findFirst.mockResolvedValue(null);
    await expect(svc(db).service.reverseOffset('t1', 'u1', 'yok', REVERSE())).rejects.toThrow(NotFoundException);
  });

  it('REVERSAL reverse edilemez (yalnız APPLY) → BadRequest', async () => {
    const db = makeDb();
    db.clientOffset.findFirst.mockResolvedValue(APPLY_ROW({ kind: 'REVERSAL', reversesOffsetId: 'off-0' }));
    await expect(svc(db).service.reverseOffset('t1', 'u1', 'off-1', REVERSE())).rejects.toThrow(BadRequestException);
  });

  it('double-reversal → ConflictException OFFSET_ALREADY_REVERSED, create çağrılmaz', async () => {
    const db = makeDb();
    db.clientOffset.findFirst.mockResolvedValueOnce(APPLY_ROW()).mockResolvedValueOnce({ id: 'rev-existing' });
    await expect(svc(db).service.reverseOffset('t1', 'u1', 'off-1', REVERSE())).rejects.toThrow(ConflictException);
    expect(db.clientOffset.create).not.toHaveBeenCalled();
  });

  it('reverse idempotency replay (pre aynı payload) → created:false', async () => {
    const db = makeDb();
    db.clientOffset.findFirst.mockResolvedValue(APPLY_ROW()); // original
    db.clientOffset.findUnique.mockResolvedValue({
      id: 'rev-existing', clientId: 'cl-1', currency: 'TRY', payableCaseId: 'case-P', payableCaseClientId: 'cc-A',
      expenseCaseId: 'case-E', expenseRequestId: 'er-1', amount: D(400), kind: 'REVERSAL', reversesOffsetId: 'off-1',
    });
    const { service, journalWriter: j } = svc(db);
    const res = await service.reverseOffset('t1', 'u1', 'off-1', REVERSE());
    expect(res.created).toBe(false);
    expect(db.clientOffset.create).not.toHaveBeenCalled();
    expect(j.write).not.toHaveBeenCalled();
  });

  it('journal writer failure rejects REVERSAL before audit commit path', async () => {
    const db = makeDb();
    db.clientOffset.findFirst.mockResolvedValueOnce(APPLY_ROW()).mockResolvedValueOnce(null);
    db.clientOffset.create.mockResolvedValue({ id: 'rev-new', createdAt: REVERSAL_CREATED_AT });
    const a = audit();
    const j = journalWriter();
    j.write.mockResolvedValueOnce({ ok: false, errors: [{ code: 'DB_WRITE_FAILED' }] });

    await expect(new ClientOffsetService(db, a, new ClientSettlementReadService(db), j).reverseOffset('t1', 'u1', 'off-1', REVERSE())).rejects.toThrow(ConflictException);

    expect(db.clientOffset.create).toHaveBeenCalled();
    expect(j.write).toHaveBeenCalled();
    expect(a.logInTransaction).not.toHaveBeenCalled();
  });
});

describe('CBND-5 (H2) createOffset/reverseOffset — payout lock disiplini', () => {
  it('createOffset: ÜÇ kilit alınır — mali izin, client-offset (client-scope), sonra payout (caseClientId-scope, payableCaseId ile)', async () => {
    const db = makeDb();
    await svc(db).service.createOffset('t1', 'u1', CREATE({ amount: '400' }));

    expect(db.$executeRaw).toHaveBeenCalledTimes(3);
    const calls = (db.$executeRaw as jest.Mock).mock.calls;
    expect(calls[0][1]).toBe(financeAuthorityLockKey('t1')); // müvekkil mali izni her şeyden önce (soru 17-B)
    // tagged-template çağrısının ilk argümanı strings[], ikincisi interpolated key değeri.
    expect(calls[1][1]).toBe('client-offset:t1:cl-1:TRY'); // clientOffsetLockKey(tenantId, dto.clientId, currency) — DEĞİŞMEDİ
    expect(calls[2][1]).toBe(payoutLockKey('t1', 'case-P', 'cc-A', 'TRY')); // payoutLockKey(tenantId, payableCaseId, payableCaseClientId, currency)
    expect(calls[2][1]).toBe('payout:t1:case-P:cc-A:TRY');
  });

  it('createOffset: client-offset kilidi payout kilidinden ÖNCE alınır (sabit sıra, invocationCallOrder)', async () => {
    const db = makeDb();
    await svc(db).service.createOffset('t1', 'u1', CREATE({ amount: '400' }));

    const calls = (db.$executeRaw as jest.Mock).mock.invocationCallOrder;
    expect(calls).toHaveLength(3); // izin, client-offset, payout
    expect(calls[1]).toBeLessThan(calls[2]);
  });

  // Nihai kapanış B01: masraf ayağı kilit ÖNCESİ okunur (erken ret) ve iki kilitten SONRA yeniden okunur; karar verisi
  // ikinci okumadır. Ödeme / iptal aynı kilit altında yazdığı için ilk okuma bayat olabilir.
  const PAID_AFTER_LOCK = { id: 'er-1', totalAmount: D(1000), paidTotal: D(1000), currency: 'TRY', status: 'PAID', expenseApprovalStatus: 'APPROVED' };
  const FRESH_BEFORE_LOCK = { id: 'er-1', totalAmount: D(1000), paidTotal: D(0), currency: 'TRY', status: 'SENT', expenseApprovalStatus: 'APPROVED' };

  it('createOffset: masraf ayağı iki kilitten SONRA yeniden okunur (ikinci okuma kilitlerin ardından)', async () => {
    const db = makeDb();
    await svc(db).service.createOffset('t1', 'u1', CREATE({ amount: '400' }));

    expect(db.expenseRequest.findFirst).toHaveBeenCalledTimes(2);
    const reads = (db.expenseRequest.findFirst as jest.Mock).mock.invocationCallOrder;
    const locks = (db.$executeRaw as jest.Mock).mock.invocationCallOrder;
    expect(reads[0]).toBeLessThan(locks[0]); // erken ret okuması: kilitten önce
    expect(reads[1]).toBeGreaterThan(locks[2]); // karar okuması: izin kilidi ve iki ortak kilitten sonra
    expect(reads[1]).toBeLessThan((db.clientOffset.create as jest.Mock).mock.invocationCallOrder[0]); // yazımdan önce
  });

  it('createOffset: kilit beklerken talep ödendiyse (ikinci okuma ödenen=toplam) → OFFSET_EXCEEDS_AVAILABLE, yazım yok', async () => {
    const db = makeDb();
    db.expenseRequest.findFirst.mockResolvedValueOnce(FRESH_BEFORE_LOCK).mockResolvedValueOnce(PAID_AFTER_LOCK);
    const { service, audit: a, journalWriter: j } = svc(db);

    await expect(service.createOffset('t1', 'u1', CREATE({ amount: '400' }))).rejects.toMatchObject({
      response: { code: 'OFFSET_EXCEEDS_AVAILABLE' },
    });
    expect(db.clientOffset.create).not.toHaveBeenCalled();
    expect(j.write).not.toHaveBeenCalled();
    expect(a.logInTransaction).not.toHaveBeenCalled();
  });

  it('createOffset: kilit beklerken talep kısmen ödendiyse üst sınır yeni kalandır (kalan 400: 401 ret, 400 kabul)', async () => {
    const partial = { ...FRESH_BEFORE_LOCK, paidTotal: D(600), status: 'PARTIAL' };
    const over = makeDb();
    over.expenseRequest.findFirst.mockResolvedValueOnce(FRESH_BEFORE_LOCK).mockResolvedValueOnce(partial);
    await expect(svc(over).service.createOffset('t1', 'u1', CREATE({ amount: '401' }))).rejects.toMatchObject({
      response: { code: 'OFFSET_EXCEEDS_AVAILABLE' },
    });
    expect(over.clientOffset.create).not.toHaveBeenCalled();

    const exact = makeDb();
    exact.expenseRequest.findFirst.mockResolvedValueOnce(FRESH_BEFORE_LOCK).mockResolvedValueOnce(partial);
    const res = await svc(exact).service.createOffset('t1', 'u1', CREATE({ amount: '400' }));
    expect(res.created).toBe(true);
    expect(exact.clientOffset.create).toHaveBeenCalledTimes(1);
  });

  it('createOffset: kilit beklerken talep iptal edildiyse (ikinci okuma satır vermez) → 400, yazım yok', async () => {
    const db = makeDb();
    db.expenseRequest.findFirst.mockResolvedValueOnce(FRESH_BEFORE_LOCK).mockResolvedValueOnce(null);
    const { service, audit: a, journalWriter: j } = svc(db);

    await expect(service.createOffset('t1', 'u1', CREATE({ amount: '400' }))).rejects.toThrow(BadRequestException);
    expect(db.clientOffset.create).not.toHaveBeenCalled();
    expect(j.write).not.toHaveBeenCalled();
    expect(a.logInTransaction).not.toHaveBeenCalled();
  });

  it('createOffset: aynı anahtarın tekrarı (kilit altında bulunan satır) masraf ayağını yeniden okumadan önce döner; ödenmiş talepte de tekrar yanıtı bozulmaz', async () => {
    const db = makeDb();
    // Kilit öncesi tekrar denetimi satır görmez (yarış), kilit altındaki denetim görür.
    db.clientOffset.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({
      id: 'off-existing', clientId: 'cl-1', currency: 'TRY', payableCaseId: 'case-P', payableCaseClientId: 'cc-A',
      expenseCaseId: 'case-E', expenseRequestId: 'er-1', amount: D(400), kind: 'APPLY', reversesOffsetId: null,
    });
    db.expenseRequest.findFirst.mockResolvedValueOnce(FRESH_BEFORE_LOCK).mockResolvedValueOnce(PAID_AFTER_LOCK);

    const res = await svc(db).service.createOffset('t1', 'u1', CREATE({ amount: '400' }));
    expect(res).toMatchObject({ created: false, offsetId: 'off-existing', idempotentReplay: true });
    expect(db.expenseRequest.findFirst).toHaveBeenCalledTimes(1); // yalnız kilit öncesi erken ret okuması
    expect(db.clientOffset.create).not.toHaveBeenCalled();
  });

  // Nihai kapanış B01: kilit altındaki okuma kilidi bırakan işlemin commit'ini görmelidir; bu READ COMMITTED'a bağlıdır
  // ve bağlantının varsayılanına bırakılmaz (gerçek veritabanı kanıtı: expense-payment-remaining-race testleri).
  it('createOffset ve reverseOffset işlemleri yalıtım düzeyini READ COMMITTED olarak sabitler', async () => {
    const created = makeDb();
    await svc(created).service.createOffset('t1', 'u1', CREATE({ amount: '400' }));
    expect(created.$transaction).toHaveBeenCalledTimes(1);
    expect((created.$transaction as jest.Mock).mock.calls[0][1]).toEqual({ isolationLevel: 'ReadCommitted' });

    const reversed = makeDb();
    reversed.clientOffset.findFirst.mockResolvedValueOnce(APPLY_ROW()).mockResolvedValueOnce(null);
    reversed.clientOffset.create.mockResolvedValue({ id: 'rev-new', createdAt: REVERSAL_CREATED_AT });
    await svc(reversed).service.reverseOffset('t1', 'u1', 'off-1', REVERSE());
    expect(reversed.$transaction).toHaveBeenCalledTimes(1);
    expect((reversed.$transaction as jest.Mock).mock.calls[0][1]).toEqual({ isolationLevel: 'ReadCommitted' });
  });

  it('reverseOffset: ÜÇ kilit alınır — mali izin, client-offset, payout (original.payableCaseId/payableCaseClientId ile)', async () => {
    const db = makeDb();
    db.clientOffset.findFirst.mockResolvedValueOnce(APPLY_ROW()).mockResolvedValueOnce(null);
    db.clientOffset.create.mockResolvedValue({ id: 'rev-new', createdAt: REVERSAL_CREATED_AT });

    await svc(db).service.reverseOffset('t1', 'u1', 'off-1', REVERSE());

    expect(db.$executeRaw).toHaveBeenCalledTimes(3);
    const calls = (db.$executeRaw as jest.Mock).mock.calls;
    expect(calls[0][1]).toBe(financeAuthorityLockKey('t1')); // müvekkil mali izni her şeyden önce (soru 17-B)
    expect(calls[1][1]).toBe('client-offset:t1:cl-1:TRY');
    expect(calls[2][1]).toBe(payoutLockKey('t1', 'case-P', 'cc-A', 'TRY'));
  });

  it('reverseOffset: client-offset kilidi payout kilidinden ÖNCE alınır', async () => {
    const db = makeDb();
    db.clientOffset.findFirst.mockResolvedValueOnce(APPLY_ROW()).mockResolvedValueOnce(null);
    db.clientOffset.create.mockResolvedValue({ id: 'rev-new', createdAt: REVERSAL_CREATED_AT });

    await svc(db).service.reverseOffset('t1', 'u1', 'off-1', REVERSE());

    const calls = (db.$executeRaw as jest.Mock).mock.invocationCallOrder;
    expect(calls).toHaveLength(3); // izin, client-offset, payout
    expect(calls[1]).toBeLessThan(calls[2]);
  });

  it('payoutLockKey aynı (tenant,caseId,caseClientId,currency) için ClientPayoutService ile BİREBİR aynı string üretir', () => {
    // Cross-service kanıt: iki servis de payout-lock.ts'teki AYNI fonksiyonu import eder — burada
    // doğrudan çağrılıp createOffset'in ürettiği key ile karşılaştırılır (yukarıdaki testlerle tutarlı).
    expect(payoutLockKey('t1', 'case-P', 'cc-A', 'TRY')).toBe('payout:t1:case-P:cc-A:TRY');
  });
});

describe('ClientOffsetService.getEligibility', () => {
  it('available>0 payable bucket + unpaid>0 expense listelenir', async () => {
    const db = makeDb({
      ccList: [{ id: 'cc-A', caseId: 'case-P', role: 'ALACAKLI', case: { fileNumber: '2026/1' } }],
      payableLines: [{ amount: D(500), disposition: { collectionId: 'col1' } }],
      confirmed: [{ id: 'col1' }],
      erList: [{ id: 'er-1', caseId: 'case-E', totalAmount: D(300), paidTotal: D(0), currency: 'TRY', status: 'PENDING', expenseApprovalStatus: 'APPROVED', case: { fileNumber: '2026/2' } }],
    });
    const res = await svc(db).service.getEligibility('t1', 'u1', 'cl-1', 'TRY');
    expect(res.eligiblePayableBuckets).toHaveLength(1);
    expect(res.eligiblePayableBuckets[0]).toEqual(expect.objectContaining({ payableCaseClientId: 'cc-A', availableOutstanding: '500' }));
    expect(res.eligibleExpenseRequests).toHaveLength(1);
    expect(res.eligibleExpenseRequests[0]).toEqual(expect.objectContaining({ expenseRequestId: 'er-1', unpaidAmount: '300' }));
  });

  it('sıfır-available payable + currency-mismatch/sıfır-unpaid expense → elenir', async () => {
    const db = makeDb({
      ccList: [{ id: 'cc-A', caseId: 'case-P', role: 'ALACAKLI', case: { fileNumber: '2026/1' } }],
      payableLines: [],
      confirmed: [],
      erList: [
        { id: 'er-usd', caseId: 'case-E', totalAmount: D(300), paidTotal: D(0), currency: 'USD', status: 'PENDING', expenseApprovalStatus: 'APPROVED', case: { fileNumber: '2026/2' } },
        { id: 'er-paid', caseId: 'case-E', totalAmount: D(300), paidTotal: D(300), currency: 'TRY', status: 'PENDING', expenseApprovalStatus: 'APPROVED', case: { fileNumber: '2026/3' } },
      ],
    });
    const res = await svc(db).service.getEligibility('t1', 'u1', 'cl-1', 'TRY');
    expect(res.eligiblePayableBuckets).toHaveLength(0);
    expect(res.eligibleExpenseRequests).toHaveLength(0);
  });

  it('FINAL R03 B02-EK-1: dağıtıma ayrılan tutar ayrı alandır; kalan düşmez ve uygunluğu değiştirmez (açık ve kapalı satırda)', async () => {
    const row = (id: string, expenseApprovalStatus: string) => ({ id, caseId: 'case-E', totalAmount: D(300), paidTotal: D(0), currency: 'TRY', status: 'PENDING', expenseApprovalStatus, case: { fileNumber: '2026/2' } });
    const db = makeDb({
      erList: [row('er-1', 'APPROVED'), row('er-2', 'APPROVED'), row('er-3', 'PENDING_APPROVAL')],
      reservedLines: [{ expenseRequestId: 'er-1', _sum: { amount: D(300) } }, { expenseRequestId: 'er-3', _sum: { amount: D(120.5) } }],
    });
    const res = await svc(db).service.getEligibility('t1', 'u1', 'cl-1', 'TRY');
    expect([...res.eligibleExpenseRequests, ...res.offsetBlockedExpenseRequests].map((e) => [e.expenseRequestId, e.unpaidAmount, e.reservedForDistribution]))
      .toEqual([['er-1', '300', '300.00'], ['er-2', '300', '0.00'], ['er-3', '300', '120.50']]);
  });

  // C-2a — canApply UX flag (güvenlik DEĞİL)
  it('canApply true (PARTNER)', async () => {
    const db = makeDb({ user: PARTNER });
    const res = await svc(db).service.getEligibility('t1', 'u1', 'cl-1', 'TRY');
    expect(res.canApply).toBe(true);
  });

  it('canApply true (MANAGER staffType)', async () => {
    const db = makeDb({ user: MANAGER });
    const res = await svc(db).service.getEligibility('t1', 'u1', 'cl-1', 'TRY');
    expect(res.canApply).toBe(true);
  });

  it('canApply false (non-admin)', async () => {
    const db = makeDb({ user: PLAIN_LAWYER });
    const res = await svc(db).service.getEligibility('t1', 'u1', 'cl-1', 'TRY');
    expect(res.canApply).toBe(false);
  });
});

describe('ClientOffsetService.listOffsets', () => {
  it('tenant+client scope + filtre ile findMany', async () => {
    const db = makeDb({ offsetList: [APPLY_ROW()], erList: [{ id: 'er-1' }] });
    const res = await svc(db).service.listOffsets('t1', 'cl-1', { currency: 'TRY', kind: 'APPLY' }, 'u1');
    expect(res).toHaveLength(1);
    expect(db.clientOffset.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ tenantId: 't1', clientId: 'cl-1', currency: 'TRY', kind: 'APPLY' }) }),
    );
  });
});

const PREVIEW = (over: any = {}) => ({
  clientId: 'cl-1',
  currency: 'TRY',
  payableCaseId: 'case-P',
  payableCaseClientId: 'cc-A',
  expenseCaseId: 'case-E',
  expenseRequestId: 'er-1',
  amount: '400',
  ...over,
});

describe('ClientOffsetService.previewOffset (C-2a, non-persistent)', () => {
  it('before/after/net/max/netUnchanged döner; hesap BACKEND\'de (after=before−amount, net korunur)', async () => {
    // payable 1000, expense unpaid 600 → max 600; amount 400
    const db = makeDb({ er: { id: 'er-1', totalAmount: D(600), paidTotal: D(0), currency: 'TRY', expenseApprovalStatus: 'APPROVED' } });
    const res = await svc(db).service.previewOffset('t1', 'u1', PREVIEW({ amount: '400' }));
    expect(res).toEqual({
      payableBefore: '1000',
      payableAfter: '600',
      expenseBefore: '600',
      expenseAfter: '200',
      netBefore: '400',
      netAfter: '400',
      maxAmount: '600',
      netUnchanged: true,
    });
  });

  it('amount > max → OFFSET_EXCEEDS_AVAILABLE (BadRequest)', async () => {
    const db = makeDb({ er: { id: 'er-1', totalAmount: D(300), paidTotal: D(0), currency: 'TRY', expenseApprovalStatus: 'APPROVED' } });
    await expect(svc(db).service.previewOffset('t1', 'u1', PREVIEW({ amount: '500' }))).rejects.toThrow(BadRequestException);
  });

  it('MUTATE YOK: ClientOffset create EDİLMEZ', async () => {
    const db = makeDb();
    await svc(db).service.previewOffset('t1', 'u1', PREVIEW({ amount: '400' }));
    expect(db.clientOffset.create).not.toHaveBeenCalled();
    expect(db.$executeRaw).not.toHaveBeenCalled(); // advisory-lock yok (non-persistent)
  });

  it('AUDIT YOK: logInTransaction çağrılmaz', async () => {
    const db = makeDb();
    const { service, audit: a } = svc(db);
    await service.previewOffset('t1', 'u1', PREVIEW({ amount: '400' }));
    expect(a.logInTransaction).not.toHaveBeenCalled();
  });

  it('cross-currency (expense leg currency≠dto.currency) → BadRequest', async () => {
    const db = makeDb({ er: { id: 'er-1', totalAmount: D(1000), paidTotal: D(0), currency: 'USD', expenseApprovalStatus: 'APPROVED' } });
    await expect(svc(db).service.previewOffset('t1', 'u1', PREVIEW({ currency: 'TRY' }))).rejects.toThrow(/[Cc]ross-currency/);
  });

  it('createOffset ile AYNI canonical kaynak: prior APPLY payableBefore\'ı düşürür (computeOutstanding reuse)', async () => {
    // payable gross 1000, prior APPLY 700 → payableBefore 300 (computeOutstanding offset term reuse)
    const db = makeDb({ offPayApply: D(700) });
    const res = await svc(db).service.previewOffset('t1', 'u1', PREVIEW({ amount: '100' }));
    expect(res.payableBefore).toBe('300');
    expect(res.maxAmount).toBe('300'); // min(300, 1000)
  });

  it('non-admin preview YAPABİLİR (read) ama apply YAPAMAZ (403)', async () => {
    const previewDb = makeDb({ user: PLAIN_LAWYER });
    const res = await svc(previewDb).service.previewOffset('t1', 'u1', PREVIEW({ amount: '400' }));
    expect(res.netUnchanged).toBe(true); // preview başarılı (admin değil)
    const applyDb = makeDb({ user: PLAIN_LAWYER });
    await expect(svc(applyDb).service.createOffset('t1', 'u1', CREATE())).rejects.toThrow(ForbiddenException);
  });
});

describe('F07 R03 K8 — mahsup yalnız dağıtım onayı verilmiş masrafa', () => {
  const ER = (over: any = {}) => ({ id: 'er-1', totalAmount: D(1000), paidTotal: D(0), currency: 'TRY', status: 'SENT', expenseApprovalStatus: 'APPROVED', ...over });
  const NOT_APPROVED = { status: 409, response: { code: 'OFFSET_EXPENSE_NOT_APPROVED' } };
  const expectNoTrace = (db: any, a: any, j: any) => {
    expect(db.clientOffset.create).not.toHaveBeenCalled();
    expect(j.write).not.toHaveBeenCalled();
    expect(a.logInTransaction).not.toHaveBeenCalled();
  };

  it.each(['PENDING_APPROVAL', 'REJECTED', undefined])('createOffset (%s): kilit alınmadan 409; mahsup, fiş ve denetim kaydı yazılmaz', async (expenseApprovalStatus) => {
    const db = makeDb({ er: ER({ expenseApprovalStatus }) });
    const { service, audit: a, journalWriter: j } = svc(db);
    await expect(service.createOffset('t1', 'u1', CREATE())).rejects.toMatchObject(NOT_APPROVED);
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.$executeRaw).not.toHaveBeenCalled();
    expectNoTrace(db, a, j);
  });

  it('createOffset: karar kilit ALTINDAKİ okumadır — ilk okuma onaylı, ikinci okuma onaysız ise 409 ve yazım yok', async () => {
    const db = makeDb();
    db.expenseRequest.findFirst.mockResolvedValueOnce(ER()).mockResolvedValueOnce(ER({ expenseApprovalStatus: 'REJECTED' }));
    const { service, audit: a, journalWriter: j } = svc(db);
    await expect(service.createOffset('t1', 'u1', CREATE())).rejects.toMatchObject(NOT_APPROVED);
    expect(db.$executeRaw).toHaveBeenCalledTimes(3); // izin kilidi ve iki ortak kilit alındı
    expectNoTrace(db, a, j);
  });

  it('previewOffset aynı kodu verir; bugünkü 400 retleri (bulunamadı / para birimi) onay kodundan ÖNCE gelir', async () => {
    const pending = ER({ expenseApprovalStatus: 'PENDING_APPROVAL' });
    await expect(svc(makeDb({ er: pending })).service.previewOffset('t1', 'u1', PREVIEW())).rejects.toMatchObject(NOT_APPROVED);
    await expect(svc(makeDb({ er: null })).service.previewOffset('t1', 'u1', PREVIEW())).rejects.toThrow(BadRequestException);
    await expect(svc(makeDb({ er: { ...pending, currency: 'USD' } })).service.previewOffset('t1', 'u1', PREVIEW())).rejects.toThrow(/[Cc]ross-currency/);
  });

  it('bekleyen ve reddedilmiş onay aynı kodu, farklı çözümü bildirir (reddedilen karar geri alınamaz)', async () => {
    const messageOf = async (expenseApprovalStatus: string) =>
      svc(makeDb({ er: ER({ expenseApprovalStatus }) })).service.previewOffset('t1', 'u1', PREVIEW()).then(() => '', (e) => e.getResponse().message as string);
    expect(await messageOf('PENDING_APPROVAL')).toMatch(/dağıtım kararını onaylatın/);
    expect(await messageOf('REJECTED')).toMatch(/başka bir masraf seçin/);
  });

  it.each([
    ['LAWYER_PAID', 'OFFSET_EXPENSE_LAWYER_PAID_BLOCKED'],
    ['RECEIVED', 'OFFSET_EXPENSE_LEGACY_RECEIPT_BLOCKED'],
  ])('K-EK-22 — %s: erken okumada ve kilit altındaki okumada 409; mahsup, fiş ve denetim kaydı yazılmaz', async (status, code) => {
    const early = makeDb({ er: ER({ status }) });
    const first = svc(early);
    await expect(first.service.createOffset('t1', 'u1', CREATE())).rejects.toMatchObject({ status: 409, response: { code } });
    expect(early.$transaction).not.toHaveBeenCalled();
    expectNoTrace(early, first.audit, first.journalWriter);

    const late = makeDb();
    late.expenseRequest.findFirst.mockResolvedValueOnce(ER()).mockResolvedValueOnce(ER({ status }));
    const second = svc(late);
    await expect(second.service.createOffset('t1', 'u1', CREATE())).rejects.toMatchObject({ status: 409, response: { code } });
    expect(late.$executeRaw).toHaveBeenCalledTimes(3); // izin kilidi ve iki ortak kilit
    expectNoTrace(late, second.audit, second.journalWriter);
  });

  it('neden iletileri ekranın eski metin kalıplarına takılmaz (web friendlyOffsetError bilinmeyen kodda iletiyi aynen gösterir)', () => {
    const messages = [
      { status: 'LAWYER_PAID', expenseApprovalStatus: 'APPROVED' },
      { status: 'RECEIVED', expenseApprovalStatus: 'APPROVED' },
      { status: 'SENT', expenseApprovalStatus: 'PENDING_APPROVAL' },
      { status: 'SENT', expenseApprovalStatus: 'REJECTED' },
    ].map((er) => offsetExpenseBlock(er)!.message);
    expect(new Set(messages).size).toBe(4);
    // "taşıyor" gibi bir sözcük /aşıyor/ kalıbına uyar ve kullanıcıya yanlış neden ("tutar bakiyeyi aşıyor") gösterilir.
    for (const message of messages) {
      expect(message).not.toMatch(/yetki|aşıyor|exceeds|idempotency|farklı payload|zaten iptal|cross-currency|geçersiz|yabancı|CANCELLED/i);
    }
    expect(offsetExpenseBlock({ status: 'SENT', expenseApprovalStatus: 'APPROVED' })).toBeNull();
  });

  it('kayıtlı mahsubun tekrarı ve iptali onay durumunu okumaz', async () => {
    const replayDb = makeDb({ existing: { ...APPLY_ROW(), id: 'off-existing' }, er: ER({ expenseApprovalStatus: 'PENDING_APPROVAL' }) });
    await expect(svc(replayDb).service.createOffset('t1', 'u1', CREATE({ amount: '400' }))).resolves.toMatchObject({ created: false, idempotentReplay: true });
    expect(replayDb.expenseRequest.findFirst).not.toHaveBeenCalled();

    const reverseDb = makeDb({ er: ER({ expenseApprovalStatus: 'REJECTED' }) });
    reverseDb.clientOffset.findFirst.mockResolvedValueOnce(APPLY_ROW()).mockResolvedValueOnce(null);
    reverseDb.clientOffset.create.mockResolvedValue({ id: 'rev-new', createdAt: REVERSAL_CREATED_AT });
    await expect(svc(reverseDb).service.reverseOffset('t1', 'u1', 'off-1', REVERSE())).resolves.toMatchObject({ created: true });
    // FINAL R03 K-EK-05: iptal, görev adımı için yalnız tutarları okur; onay durumu okunmaz.
    expect(reverseDb.expenseRequest.findFirst.mock.calls.map(([query]: any[]) => Object.keys(query.select).sort())).toEqual([['paidTotal', 'totalAmount']]);
  });

  it('getEligibility: onaysız talep seçicide yok; nedeniyle ayrı alanda ve kalan tutarı doğru', async () => {
    const row = (id: string, expenseApprovalStatus: string) => ({ ...ER({ id, expenseApprovalStatus, totalAmount: D(300) }), caseId: 'case-E', case: { fileNumber: '2026/2' } });
    const db = makeDb({ erList: [row('er-ok', 'APPROVED'), row('er-bekler', 'PENDING_APPROVAL'), row('er-ret', 'REJECTED')] });
    const res = await svc(db).service.getEligibility('t1', 'u1', 'cl-1', 'TRY');
    expect(res.eligibleExpenseRequests.map((e) => e.expenseRequestId)).toEqual(['er-ok']);
    expect(res.offsetBlockedExpenseRequests.map((e) => [e.expenseRequestId, e.blockedCode, e.unpaidAmount])).toEqual([
      ['er-bekler', 'OFFSET_EXPENSE_NOT_APPROVED', '300'],
      ['er-ret', 'OFFSET_EXPENSE_NOT_APPROVED', '300'],
    ]);
    expect(res.offsetBlockedExpenseRequests.every((e) => e.blockedReason.length > 0)).toBe(true);
  });
});

describe('ClientOffsetService — GÜVENLİK (explicit PARTNER/MANAGER; dormant @CpeRequired\'a güvenilmez)', () => {
  it('non-admin createOffset → 403 Forbidden, create çağrılmaz', async () => {
    const db = makeDb({ user: PLAIN_LAWYER });
    await expect(svc(db).service.createOffset('t1', 'u1', CREATE())).rejects.toThrow(ForbiddenException);
    expect(db.clientOffset.create).not.toHaveBeenCalled();
  });

  it('non-admin reverseOffset → 403 Forbidden, create çağrılmaz', async () => {
    const db = makeDb({ user: PLAIN_LAWYER });
    db.clientOffset.findFirst.mockResolvedValue(APPLY_ROW());
    await expect(svc(db).service.reverseOffset('t1', 'u1', 'off-1', REVERSE())).rejects.toThrow(ForbiddenException);
    expect(db.clientOffset.create).not.toHaveBeenCalled();
  });

  it('PARTNER apply yapabilir', async () => {
    const db = makeDb({ user: PARTNER });
    const res = await svc(db).service.createOffset('t1', 'u1', CREATE({ amount: '400' }));
    expect(res.created).toBe(true);
  });

  it('MANAGER (staffType) apply yapabilir', async () => {
    const db = makeDb({ user: MANAGER });
    const res = await svc(db).service.createOffset('t1', 'u1', CREATE({ amount: '400' }));
    expect(res.created).toBe(true);
  });

  it('sahte approvalRef yetki vermez: non-admin → 403; PARTNER başarısında approvalRef=null (DIRECT_CAPABILITY)', async () => {
    // approvalRef public DTO\'da yok; client gönderse bile guard kapasiteye bakar.
    const nonAdmin = makeDb({ user: PLAIN_LAWYER });
    await expect(
      svc(nonAdmin).service.createOffset('t1', 'u1', CREATE({ approvalRef: 'FORGED-TOKEN' } as any)),
    ).rejects.toThrow(ForbiddenException);
    const partner = makeDb({ user: PARTNER });
    await svc(partner).service.createOffset('t1', 'u1', CREATE({ approvalRef: 'FORGED-TOKEN' } as any));
    expect(partner.clientOffset.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ approvalRef: null }) }),
    );
  });

  it('@CpeRequired future-metadata controller\'da MEVCUT ama service-level guard bağımsız çalışır', () => {
    expect(Reflect.getMetadata(CPE_ACTION_CODE_KEY, ClientOffsetController.prototype.create)).toBe(ActionCode.CLIENT_OFFSET_APPLY);
    expect(Reflect.getMetadata(CPE_ACTION_CODE_KEY, ClientOffsetController.prototype.reverse)).toBe(ActionCode.CLIENT_OFFSET_REVERSE);
  });
});

describe('ClientOffsetService.getOffsetDetail', () => {
  it('tenant-scoped detail: source labels + actor + sanitized audit döner; raw metadata/canReverse/alreadyReversed üretmez', async () => {
    const db = makeDb({
      auditRows: [
        {
          action: 'CLIENT_OFFSET_CREATED',
          userId: 'u1',
          userName: null,
          description: 'Müvekkil mahsubu uygulandı (400 TRY)',
          createdAt: new Date('2026-06-20T10:00:00.000Z'),
          metadata: { authorizationMode: 'DIRECT_CAPABILITY', reason: 'raw metadata görünmemeli' },
        },
      ],
    });
    db.clientOffset.findFirst
      .mockResolvedValueOnce(APPLY_ROW({ id: 'off-1', createdById: 'u1', createdAt: new Date('2026-06-20T09:00:00.000Z'), reason: null }))
      .mockResolvedValueOnce({ id: 'rev-1' });

    const { service, audit: a } = svc(db);
    const res = await service.getOffsetDetail('t1', 'off-1', 'u1');

    expect(db.clientOffset.findFirst).toHaveBeenNthCalledWith(1, expect.objectContaining({ where: { id: 'off-1', tenantId: 't1' } }));
    expect(db.case.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'case-P', tenantId: 't1' } }));
    expect(db.caseClient.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'cc-A', client: { tenantId: 't1' }, case: { tenantId: 't1' } }) }),
    );
    expect(db.auditLog.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tenantId: 't1', entityType: 'ClientOffset', entityId: 'off-1' } }),
    );
    expect(res.offset).toEqual(expect.objectContaining({ id: 'off-1', amount: '400', createdBy: { id: 'u1', displayName: 'Ayşe Yılmaz' }, reversedByOffsetId: 'rev-1' }));
    expect(res.sourceSummary.payable).toEqual(expect.objectContaining({ caseNumber: '2026/1', role: 'ALACAKLI', label: '2026/1 · ALACAKLI' }));
    expect(res.sourceSummary.expense).toEqual(expect.objectContaining({ caseNumber: '2026/2', status: 'PENDING', label: '2026/2 · Peşin harç' }));
    expect(res.auditEvents[0]).toEqual(
      expect.objectContaining({ action: 'CLIENT_OFFSET_CREATED', actor: { id: 'u1', displayName: 'Ayşe Yılmaz' }, safeSummary: 'Müvekkil mahsubu uygulandı (400 TRY)' }),
    );
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain('authorizationMode');
    expect(serialized).not.toContain('raw metadata görünmemeli');
    expect(res as any).not.toHaveProperty('canReverse');
    expect(res as any).not.toHaveProperty('alreadyReversed');
    expect(db.clientOffset.create).not.toHaveBeenCalled();
    expect(a.logInTransaction).not.toHaveBeenCalled();
  });

  it('cross-tenant veya bulunmayan offset için hard NotFound döner ve source/audit okunmaz', async () => {
    const db = makeDb();
    db.clientOffset.findFirst.mockResolvedValueOnce(null);

    await expect(svc(db).service.getOffsetDetail('tenant-A', 'foreign-offset')).rejects.toThrow(NotFoundException);
    expect(db.case.findFirst).not.toHaveBeenCalled();
    expect(db.auditLog.findMany).not.toHaveBeenCalled();
  });
});

describe('ClientOffsetController.detail', () => {
  it('tenantId ve aktör request contextten alınır ve service detail projection çağrılır', async () => {
    const service = { getOffsetDetail: jest.fn().mockResolvedValue({ offset: { id: 'off-1' }, sourceSummary: {}, auditEvents: [] }) } as any;
    const controller = new ClientOffsetController(service);

    await controller.detail({ user: { tenantId: 't1', id: 'u1' } }, 'off-1');

    expect(service.getOffsetDetail).toHaveBeenCalledWith('t1', 'off-1', 'u1');
  });
});

describe('K-EK-22 — masraf görünüm kapsamı bütün mahsup uçlarında', () => {
  const FLAG = 'OFFICE_EXPENSE_VIEW_SCOPE_ENABLED';
  const original = process.env[FLAG];
  afterEach(() => {
    if (original === undefined) delete process.env[FLAG];
    else process.env[FLAG] = original;
  });
  const OPERATIONS: Array<[string, (service: ClientOffsetService) => Promise<unknown>]> = [
    ['uygunluk', (s) => s.getEligibility('t1', 'u1', 'cl-1')],
    ['önizleme', (s) => s.previewOffset('t1', 'u1', PREVIEW())],
    ['uygulama', (s) => s.createOffset('t1', 'u1', CREATE())],
    ['iptal', (s) => s.reverseOffset('t1', 'u1', 'off-1', REVERSE())],
    ['liste', (s) => s.listOffsets('t1', 'cl-1', {}, 'u1')],
    ['ayrıntı', (s) => s.getOffsetDetail('t1', 'off-1', 'u1')],
  ];
  const setup = (workScope?: any) => {
    const db = makeDb({ offsetList: [APPLY_ROW()] });
    db.clientOffset.findFirst.mockResolvedValueOnce(APPLY_ROW()); // iptal ve ayrıntının okuduğu mahsup
    const a = audit();
    const j = journalWriter();
    return { db, a, j, service: new ClientOffsetService(db, a, new ClientSettlementReadService(db), j, workScope) };
  };

  it.each(OPERATIONS)('%s: bayrak kapalıyken masraf izni okunmaz, işlem bugünkü gibi tamamlanır', async (_name, run) => {
    delete process.env[FLAG];
    const workScope = { resolve: jest.fn() };
    await expect(run(setup(workScope).service)).resolves.toBeDefined();
    expect(workScope.resolve).not.toHaveBeenCalled();
  });

  it.each(OPERATIONS)('%s: bayrak açık ama izin çözücüsü yoksa 403 ile kapanır, hiçbir şey yazılmaz', async (_name, run) => {
    process.env[FLAG] = 'true';
    const { db, a, j, service } = setup();
    await expect(run(service)).rejects.toMatchObject({ status: 403, response: { code: 'EXPENSE_VIEW_SCOPE_UNRESOLVED' } });
    expect(db.clientOffset.create).not.toHaveBeenCalled();
    expect(j.write).not.toHaveBeenCalled();
    expect(a.logInTransaction).not.toHaveBeenCalled();
  });
});
describe('B4 + B10 — mahsup yürütmesi transaction içinde, kilit altında yetkilendirilir', () => {
  it('PARTNER avukata bağlı VIEWER → tx içinde 403 FINANCIAL_EXECUTION_DENIED_VIEWER; ortak bakiye kilidi ve yazma YOK', async () => {
    const db = makeDb({ user: { ...PARTNER, role: 'VIEWER' } });
    await expect(svc(db).service.createOffset('t1', 'u1', CREATE({ amount: '400' }))).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'FINANCIAL_EXECUTION_DENIED_VIEWER' }),
    });
    expect(db.$queryRaw).toHaveBeenCalledTimes(2); // Lawyer → User FOR SHARE
    expect((db.$executeRaw as jest.Mock).mock.calls.map((call) => call[1])).toEqual([financeAuthorityLockKey('t1')]); // yalnız paylaşımlı izin kilidi
    expect(db.clientOffset.create).not.toHaveBeenCalled();
  });

  it('yetkili aktörde aktör kilidi ortak bakiye kilidinden ve ilk yazmadan ÖNCE alınır', async () => {
    const db = makeDb();
    await svc(db).service.createOffset('t1', 'u1', CREATE({ amount: '400' }));
    const lockAt = (db.$queryRaw as jest.Mock).mock.invocationCallOrder[0];
    expect(lockAt).toBeLessThan((db.$executeRaw as jest.Mock).mock.invocationCallOrder[1]); // [0] izin kilidi
    expect(lockAt).toBeLessThan((db.clientOffset.create as jest.Mock).mock.invocationCallOrder[0]);
  });
});
