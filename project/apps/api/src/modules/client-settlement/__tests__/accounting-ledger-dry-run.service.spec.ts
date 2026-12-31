import { readFileSync } from 'fs';
import { join } from 'path';
import { Prisma } from '@prisma/client';
import {
  AccountingLedgerDryRunService,
  accountingDryRunIdempotencyKey,
  buildAccountingLedgerDryRunReport,
} from '../accounting-ledger-dry-run.service';

const D = (n: number) => new Prisma.Decimal(n);
const POSTED_AT = new Date('2026-06-29T10:00:00.000Z');
const OFFSET_CREATED_AT = new Date('2026-06-29T10:30:00.000Z');

function dispositionLine(overrides: any = {}) {
  return {
    id: overrides.id ?? 'dl-1',
    type: overrides.type ?? 'CLIENT_PAYABLE',
    amount: overrides.amount ?? D(100),
    caseClientId: overrides.caseClientId ?? 'cc-A',
    disposition: {
      id: overrides.dispositionId ?? 'disp-1',
      caseId: overrides.caseId ?? 'case-1',
      collectionId: overrides.collectionId ?? 'col-1',
      currency: overrides.currency ?? 'TRY',
      postedAt: overrides.postedAt ?? POSTED_AT,
      manualReversalRequiredAt: overrides.manualReversalRequiredAt ?? null,
    },
  };
}

function payout(overrides: any = {}) {
  return {
    id: overrides.id ?? 'pay-1',
    caseId: overrides.caseId ?? 'case-1',
    caseClientId: overrides.caseClientId ?? 'cc-A',
    amount: overrides.amount ?? D(40),
    currency: overrides.currency ?? 'TRY',
    paidAt: overrides.paidAt ?? new Date('2026-06-29T11:00:00.000Z'),
  };
}

function offset(overrides: any = {}) {
  const id = overrides.id ?? 'off-1';
  const kind = overrides.kind ?? 'APPLY';

  return {
    id,
    tenantId: overrides.tenantId ?? 'tenant-1',
    clientId: overrides.clientId ?? 'client-1',
    amount: overrides.amount ?? D(10),
    currency: overrides.currency ?? 'TRY',
    kind,
    payableCaseId: overrides.payableCaseId ?? 'case-1',
    payableCaseClientId: overrides.payableCaseClientId ?? 'cc-A',
    expenseCaseId: overrides.expenseCaseId ?? 'case-1',
    expenseRequestId: overrides.expenseRequestId ?? 'er-1',
    createdAt: overrides.createdAt ?? OFFSET_CREATED_AT,
    createdById: overrides.createdById ?? 'user-1',
    reversesOffsetId: overrides.reversesOffsetId ?? (kind === 'REVERSAL' ? `${id}-apply` : null),
  };
}

function balanceLedger(overrides: any = {}) {
  return {
    id: overrides.id ?? 'bl-1',
    tenantId: overrides.tenantId ?? 'tenant-1',
    amount: overrides.amount ?? D(25),
    currency: overrides.currency ?? 'TRY',
    type: overrides.type ?? 'CREDIT',
    source: overrides.source ?? null,
    sourceId: overrides.sourceId ?? null,
    createdAt: overrides.createdAt ?? new Date('2026-06-29T12:00:00.000Z'),
    createdById: overrides.createdById ?? 'user-1',
    caseBalance: { caseId: overrides.caseId ?? 'case-1' },
  };
}

function offsetJournalEntry(report: ReturnType<typeof buildAccountingLedgerDryRunReport>, offsetId: string) {
  const entry = report.entries.find((row) => row.sourceType === 'CLIENT_OFFSET' && row.sourceId === offsetId);
  expect(entry).toBeDefined();
  return entry!;
}
type DryRunEntryForTest = ReturnType<typeof buildAccountingLedgerDryRunReport>['entries'][number];

function persistedJournalEntryFromDryRun(entry: DryRunEntryForTest, overrides: any = {}) {
  return {
    id: overrides.id ?? `journal-${entry.sourceId}`,
    idempotencyKey: overrides.idempotencyKey ?? entry.idempotencyKey,
    sourceType: overrides.sourceType ?? entry.sourceType,
    sourceId: overrides.sourceId ?? entry.sourceId,
    sourceAction: overrides.sourceAction ?? dryRunSourceActionForTest(entry),
    tenantId: overrides.tenantId ?? entry.tenantId,
    caseId: overrides.caseId ?? entry.caseId,
    currency: overrides.currency ?? entry.currency,
    lines:
      overrides.lines ??
      entry.lines.map((line, index) => ({
        lineNo: index + 1,
        accountCode: line.accountCode,
        direction: line.direction,
        amount: new Prisma.Decimal(line.amount),
        tenantId: line.tenantId,
        caseId: line.caseId,
        currency: line.currency,
        clientId: line.clientId,
        caseClientId: line.caseClientId,
        collectionId: line.collectionId,
        dispositionLineId: line.dispositionLineId,
        payoutId: line.payoutId,
        offsetId: line.offsetId,
        balanceLedgerId: line.balanceLedgerId,
      })),
  };
}

function dryRunSourceActionForTest(entry: DryRunEntryForTest): 'posted' | 'recorded' | 'apply' | 'reversal' {
  if (entry.sourceType === 'CLIENT_PAYOUT') return 'recorded';
  if (entry.sourceType === 'CLIENT_OFFSET') {
    return entry.idempotencyKey.includes(':reversal:') ? 'reversal' : 'apply';
  }
  return 'posted';
}

interface ExpectedClientOffsetDryRunSeam {
  id: string;
  kind: 'APPLY' | 'REVERSAL';
  amount: string;
  payableCaseId: string;
  expenseCaseId: string;
  payableCaseClientId: string;
  clientId?: string;
  tenantId?: string;
  currency?: string;
  createdAt?: Date;
}

function expectClientOffsetDryRunSeam(
  report: ReturnType<typeof buildAccountingLedgerDryRunReport>,
  expected: ExpectedClientOffsetDryRunSeam,
) {
  const tenantId = expected.tenantId ?? 'tenant-1';
  const clientId = expected.clientId ?? 'client-1';
  const currency = expected.currency ?? 'TRY';
  const action = expected.kind.toLowerCase();
  const isApply = expected.kind === 'APPLY';
  const sourceVersion = `${(expected.createdAt ?? OFFSET_CREATED_AT).toISOString()}:${expected.id}`;
  const entry = offsetJournalEntry(report, expected.id);

  expect(entry).toEqual({
    idempotencyKey: `acct-journal:v1:${tenantId}:CLIENT_OFFSET:${expected.id}:${action}:${sourceVersion}`,
    sourceType: 'CLIENT_OFFSET',
    sourceId: expected.id,
    tenantId,
    caseId: expected.payableCaseId,
    currency,
    effectiveAt: null,
    lines: [
      {
        accountCode: 'CLIENT_PAYABLE',
        direction: isApply ? 'DEBIT' : 'CREDIT',
        amount: expected.amount,
        tenantId,
        caseId: expected.payableCaseId,
        currency,
        clientId,
        caseClientId: expected.payableCaseClientId,
        collectionId: null,
        dispositionLineId: null,
        payoutId: null,
        offsetId: expected.id,
        balanceLedgerId: null,
      },
      {
        accountCode: 'CLIENT_EXPENSE_RECEIVABLE',
        direction: isApply ? 'CREDIT' : 'DEBIT',
        amount: expected.amount,
        tenantId,
        caseId: expected.expenseCaseId,
        currency,
        clientId,
        caseClientId: null,
        collectionId: null,
        dispositionLineId: null,
        payoutId: null,
        offsetId: expected.id,
        balanceLedgerId: null,
      },
    ],
  });

  return entry;
}
describe('AccountingLedgerDryRunService', () => {
  it('yalniz izin verilen source tablolarindan okur ve DB write yapmaz', async () => {
    const forbiddenRead = jest.fn();
    const prisma: any = {
      collectionDispositionLine: { findMany: jest.fn().mockResolvedValue([dispositionLine()]) },
      clientPayoutManualReversal: { findMany: jest.fn().mockResolvedValue([]) },
      clientPayout: { findMany: jest.fn().mockResolvedValue([]) },
      clientOffset: { findMany: jest.fn().mockResolvedValue([]) },
      balanceLedger: { findMany: jest.fn().mockResolvedValue([]) },
      accountingJournalEntry: { findMany: jest.fn().mockResolvedValue([]) },
      collection: { findMany: forbiddenRead },
      ledgerEntry: { findMany: forbiddenRead },
      ledgerAllocation: { findMany: forbiddenRead },
      clientStatementLine: { findMany: forbiddenRead },
    };

    const report = await new AccountingLedgerDryRunService(prisma).buildReport('tenant-1', {
      caseId: 'case-1',
      currency: 'TRY',
    });

    expect(prisma.collectionDispositionLine.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          disposition: expect.objectContaining({ tenantId: 'tenant-1', status: 'POSTED', caseId: 'case-1', currency: 'TRY' }),
        }),
      }),
    );
    expect(prisma.balanceLedger.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({ tenantId: true, source: true, sourceId: true }),
      }),
    );
    expect(prisma.clientPayout.findMany).toHaveBeenCalled();
    expect(prisma.clientOffset.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          tenantId: 'tenant-1',
          currency: 'TRY',
          OR: [{ payableCaseId: 'case-1' }, { expenseCaseId: 'case-1' }],
        }),
        select: expect.objectContaining({
          tenantId: true,
          createdAt: true,
          createdById: true,
          expenseRequestId: true,
          reversesOffsetId: true,
        }),
      }),
    );
    expect(prisma.balanceLedger.findMany).toHaveBeenCalled();
    expect(prisma.accountingJournalEntry.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ tenantId: 'tenant-1' }),
        select: expect.objectContaining({ lines: expect.any(Object) }),
      }),
    );
    expect(forbiddenRead).not.toHaveBeenCalled();
    expect(report.entries).toHaveLength(1);
    expect(report.journalComparison).toEqual(
      expect.objectContaining({
        compared: true,
        autoFix: false,
        expectedEntryCount: 1,
        persistedEntryCount: 0,
        missingExpectedIdempotencyKeys: [
          'acct-journal:v1:tenant-1:COLLECTION_DISPOSITION_LINE:dl-1:posted:2026-06-29T10:00:00.000Z:dl-1',
        ],
      }),
    );
    expect(report.clientStatementComparison.compared).toBe(false);
  });
});

describe('buildAccountingLedgerDryRunReport', () => {
  it('deterministik idempotency key uretir ve duplicate riskini raporlar', () => {
    expect(accountingDryRunIdempotencyKey('CLIENT_PAYOUT', 'tenant-1', 'pay-1', 'recorded')).toBe('acct-journal:v1:tenant-1:CLIENT_PAYOUT:pay-1:recorded:pay-1');

    const report = buildAccountingLedgerDryRunReport({
      tenantId: 'tenant-1',
      dispositionLines: [],
      clientPayouts: [payout({ id: 'pay-1' }), payout({ id: 'pay-1' })],
      clientOffsets: [],
      balanceLedgerRows: [],
    });

    expect(report.duplicateIdempotencyKeys).toEqual(['acct-journal:v1:tenant-1:CLIENT_PAYOUT:pay-1:recorded:2026-06-29T11:00:00.000Z:pay-1']);
    expect(report.mismatchWarnings).toEqual([
      expect.objectContaining({
        reason: 'DUPLICATE_SOURCE',
        sourceType: 'CLIENT_PAYOUT',
        sourceId: 'acct-journal:v1:tenant-1:CLIENT_PAYOUT:pay-1:recorded:2026-06-29T11:00:00.000Z:pay-1',
      }),
    ]);
  });

  it('CLIENT_OFFSET dry-run idempotency: canonical key is primary and legacy seam remains explicit helper fallback', () => {
    expect(accountingDryRunIdempotencyKey('CLIENT_OFFSET', 'tenant-1', 'off-seam-apply', 'apply', '2026-06-29T10:30:00.000Z:off-seam-apply')).toBe(
      'acct-journal:v1:tenant-1:CLIENT_OFFSET:off-seam-apply:apply:2026-06-29T10:30:00.000Z:off-seam-apply',
    );
    expect(accountingDryRunIdempotencyKey('CLIENT_OFFSET', 'tenant-1', 'off-seam-reversal', 'reversal', '2026-06-29T10:30:00.000Z:off-seam-reversal')).toBe(
      'acct-journal:v1:tenant-1:CLIENT_OFFSET:off-seam-reversal:reversal:2026-06-29T10:30:00.000Z:off-seam-reversal',
    );
    expect(accountingDryRunIdempotencyKey('CLIENT_OFFSET', 'off-seam-apply', 'apply')).toBe('client_offset:off-seam-apply:apply');
    expect(accountingDryRunIdempotencyKey('CLIENT_OFFSET', 'off-seam-reversal', 'reversal')).toBe('client_offset:off-seam-reversal:reversal');
  });

  it('CLIENT_OFFSET dry-run adapter reuse rule: canonical idempotency key and writer dependency do not leak into report', () => {
    const report = buildAccountingLedgerDryRunReport({
      tenantId: 'tenant-1',
      dispositionLines: [],
      clientPayouts: [],
      clientOffsets: [offset({ id: 'off-builder-key-guard', amount: D(25), kind: 'APPLY' })],
      balanceLedgerRows: [],
    });

    const entry = offsetJournalEntry(report, 'off-builder-key-guard');
    expect(entry.idempotencyKey).toBe('acct-journal:v1:tenant-1:CLIENT_OFFSET:off-builder-key-guard:apply:2026-06-29T10:30:00.000Z:off-builder-key-guard');
    expect(entry.idempotencyKey).not.toContain('client_offset:');

    const serviceSource = readFileSync(join(__dirname, '../accounting-ledger-dry-run.service.ts'), 'utf8');
    expect(serviceSource).toContain('client-offset-journal-source.adapter');
    expect(serviceSource).not.toContain('accounting-journal.writer');
    expect(serviceSource).not.toContain("from '../accounting-journal'");
  });

  it('CLIENT_OFFSET seam same-case APPLY: exact dry-run output shape remains unchanged', () => {
    const report = buildAccountingLedgerDryRunReport({
      tenantId: 'tenant-1',
      dispositionLines: [],
      clientPayouts: [],
      clientOffsets: [
        offset({
          id: 'off-seam-apply-same',
          amount: D(20),
          kind: 'APPLY',
          payableCaseId: 'case-1',
          expenseCaseId: 'case-1',
          payableCaseClientId: 'cc-payable-same',
        }),
      ],
      balanceLedgerRows: [],
    });

    expectClientOffsetDryRunSeam(report, {
      id: 'off-seam-apply-same',
      kind: 'APPLY',
      amount: '20',
      payableCaseId: 'case-1',
      expenseCaseId: 'case-1',
      payableCaseClientId: 'cc-payable-same',
    });
    expect(report.sourceCounts).toEqual({ COLLECTION_DISPOSITION_LINE: 0, CLIENT_PAYOUT: 0, CLIENT_OFFSET: 1, BALANCE_LEDGER: 0 });
    expect(report.sourceCoverage).toEqual({ totalSourceRows: 1, projectedSourceRows: 1, reportedOnlySourceRows: 0, coverageRatio: '1' });
    expect(report.duplicateIdempotencyKeys).toEqual([]);
    expect(report.mismatchWarnings).toEqual([]);
  });

  it('CLIENT_OFFSET seam same-case REVERSAL: exact dry-run output shape remains unchanged', () => {
    const report = buildAccountingLedgerDryRunReport({
      tenantId: 'tenant-1',
      dispositionLines: [],
      clientPayouts: [],
      clientOffsets: [
        offset({
          id: 'off-seam-reversal-same',
          amount: D(20),
          kind: 'REVERSAL',
          payableCaseId: 'case-1',
          expenseCaseId: 'case-1',
          payableCaseClientId: 'cc-payable-same',
        }),
      ],
      balanceLedgerRows: [],
    });

    expectClientOffsetDryRunSeam(report, {
      id: 'off-seam-reversal-same',
      kind: 'REVERSAL',
      amount: '20',
      payableCaseId: 'case-1',
      expenseCaseId: 'case-1',
      payableCaseClientId: 'cc-payable-same',
    });
    expect(report.sourceCounts.CLIENT_OFFSET).toBe(1);
    expect(report.sourceCoverage).toEqual({ totalSourceRows: 1, projectedSourceRows: 1, reportedOnlySourceRows: 0, coverageRatio: '1' });
    expect(report.duplicateIdempotencyKeys).toEqual([]);
    expect(report.mismatchWarnings).toEqual([]);
  });

  it('CLIENT_OFFSET seam cross-case APPLY: exact dry-run output shape remains unchanged', () => {
    const report = buildAccountingLedgerDryRunReport({
      tenantId: 'tenant-1',
      dispositionLines: [],
      clientPayouts: [],
      clientOffsets: [
        offset({
          id: 'off-seam-apply-cross',
          amount: D(30),
          kind: 'APPLY',
          payableCaseId: 'case-payable',
          expenseCaseId: 'case-expense',
          payableCaseClientId: 'cc-payable-cross',
        }),
      ],
      balanceLedgerRows: [],
    });

    expectClientOffsetDryRunSeam(report, {
      id: 'off-seam-apply-cross',
      kind: 'APPLY',
      amount: '30',
      payableCaseId: 'case-payable',
      expenseCaseId: 'case-expense',
      payableCaseClientId: 'cc-payable-cross',
    });
    expect(report.totalsByTenantCaseCurrency).toEqual([
      expect.objectContaining({ tenantId: 'tenant-1', caseId: 'case-expense', currency: 'TRY', debit: '0', credit: '30', balanced: false }),
      expect.objectContaining({ tenantId: 'tenant-1', caseId: 'case-payable', currency: 'TRY', debit: '30', credit: '0', balanced: false }),
    ]);
  });

  it('CLIENT_OFFSET seam cross-case REVERSAL: exact dry-run output shape remains unchanged', () => {
    const report = buildAccountingLedgerDryRunReport({
      tenantId: 'tenant-1',
      dispositionLines: [],
      clientPayouts: [],
      clientOffsets: [
        offset({
          id: 'off-seam-reversal-cross',
          amount: D(30),
          kind: 'REVERSAL',
          payableCaseId: 'case-payable',
          expenseCaseId: 'case-expense',
          payableCaseClientId: 'cc-payable-cross',
        }),
      ],
      balanceLedgerRows: [],
    });

    expectClientOffsetDryRunSeam(report, {
      id: 'off-seam-reversal-cross',
      kind: 'REVERSAL',
      amount: '30',
      payableCaseId: 'case-payable',
      expenseCaseId: 'case-expense',
      payableCaseClientId: 'cc-payable-cross',
    });
    expect(report.totalsByTenantCaseCurrency).toEqual([
      expect.objectContaining({ tenantId: 'tenant-1', caseId: 'case-expense', currency: 'TRY', debit: '30', credit: '0', balanced: false }),
      expect.objectContaining({ tenantId: 'tenant-1', caseId: 'case-payable', currency: 'TRY', debit: '0', credit: '30', balanced: false }),
    ]);
  });

  it('CLIENT_OFFSET seam dimensions: expense leg caseClientId stays null and payable leg keeps payableCaseClientId', () => {
    const cases = [
      { id: 'off-dim-apply-same', kind: 'APPLY' as const, payableCaseId: 'case-1', expenseCaseId: 'case-1', caseClientId: 'cc-apply-same' },
      { id: 'off-dim-reversal-same', kind: 'REVERSAL' as const, payableCaseId: 'case-1', expenseCaseId: 'case-1', caseClientId: 'cc-reversal-same' },
      { id: 'off-dim-apply-cross', kind: 'APPLY' as const, payableCaseId: 'case-payable', expenseCaseId: 'case-expense', caseClientId: 'cc-apply-cross' },
      { id: 'off-dim-reversal-cross', kind: 'REVERSAL' as const, payableCaseId: 'case-payable', expenseCaseId: 'case-expense', caseClientId: 'cc-reversal-cross' },
    ];
    const report = buildAccountingLedgerDryRunReport({
      tenantId: 'tenant-1',
      dispositionLines: [],
      clientPayouts: [],
      clientOffsets: cases.map((row) =>
        offset({
          id: row.id,
          kind: row.kind,
          payableCaseId: row.payableCaseId,
          expenseCaseId: row.expenseCaseId,
          payableCaseClientId: row.caseClientId,
        }),
      ),
      balanceLedgerRows: [],
    });

    for (const row of cases) {
      const entry = offsetJournalEntry(report, row.id);
      const payable = entry.lines.find((line) => line.accountCode === 'CLIENT_PAYABLE');
      const expense = entry.lines.find((line) => line.accountCode === 'CLIENT_EXPENSE_RECEIVABLE');

      expect(payable).toEqual(expect.objectContaining({ caseId: row.payableCaseId, caseClientId: row.caseClientId }));
      expect(expense).toEqual(expect.objectContaining({ caseId: row.expenseCaseId, caseClientId: null }));
    }
  });
  it('expected journal projection icin debit/credit dengesi ve outstanding farkini raporlar', () => {
    const report = buildAccountingLedgerDryRunReport({
      tenantId: 'tenant-1',
      dispositionLines: [dispositionLine({ amount: D(100) })],
      clientPayouts: [payout({ amount: D(40) })],
      clientOffsets: [offset({ amount: D(10), kind: 'APPLY' })],
      balanceLedgerRows: [balanceLedger({ amount: D(25) })],
    });

    expect(report.entries).toHaveLength(4);
    expect(report.debitCreditBalance).toEqual({ balanced: true, unbalancedIdempotencyKeys: [] });
    expect(report.totalsByTenantCaseCurrency).toEqual([
      expect.objectContaining({ tenantId: 'tenant-1', caseId: 'case-1', currency: 'TRY', debit: '175', credit: '175', balanced: true }),
    ]);
    expect(report.outstandingComparison).toEqual([
      {
        tenantId: 'tenant-1',
        caseId: 'case-1',
        caseClientId: 'cc-A',
        currency: 'TRY',
        clientAccountingOutstanding: '50',
        expectedAccountingProjection: '50',
        difference: '0',
      },
    ]);
  });

  it('persisted journal comparison: dry-run projection ile mevcut AccountingJournalEntry birebir eslesirse clean evidence uretir', () => {
    const sources = {
      tenantId: 'tenant-1',
      dispositionLines: [dispositionLine({ id: 'dl-compare', amount: D(100) })],
      clientPayouts: [payout({ id: 'pay-compare', amount: D(40) })],
      clientOffsets: [],
      balanceLedgerRows: [],
    };
    const expectedOnly = buildAccountingLedgerDryRunReport(sources);
    const report = buildAccountingLedgerDryRunReport({
      ...sources,
      persistedJournalEntries: expectedOnly.entries.map((entry) => persistedJournalEntryFromDryRun(entry)),
    });

    expect(report.journalComparison).toEqual({
      compared: true,
      autoFix: false,
      reason: expect.stringContaining('evidence-only'),
      expectedEntryCount: 2,
      persistedEntryCount: 2,
      matchedEntryCount: 2,
      missingExpectedIdempotencyKeys: [],
      unexpectedPersistedIdempotencyKeys: [],
      mismatchedIdempotencyKeys: [],
      mismatches: [],
    });
  });

  it('S16-A: kasayı borçlandırmış eski dağıtım fişi fark sayılmaz; yeni fişin beklenen borç bacağı ara hesaptır', () => {
    const sources = { tenantId: 'tenant-1', dispositionLines: [dispositionLine({ id: 'dl-old', amount: D(777.43) })], clientPayouts: [], clientOffsets: [], balanceLedgerRows: [] };
    const [expected] = buildAccountingLedgerDryRunReport(sources).entries;
    expect(expected.lines.map((line) => line.accountCode)).toEqual(['CASE_COLLECTION_CLEARING', 'CLIENT_PAYABLE']);
    const legacy = persistedJournalEntryFromDryRun(expected, {
      lines: expected.lines.map((line, index) => ({ ...line, lineNo: index + 1, amount: new Prisma.Decimal(line.amount), accountCode: index === 0 ? 'CASH_CLEARING' : line.accountCode })),
    });
    const report = buildAccountingLedgerDryRunReport({ ...sources, persistedJournalEntries: [legacy] });
    expect(report.journalComparison).toEqual(expect.objectContaining({ matchedEntryCount: 1, mismatches: [] }));
  });

  it('persisted journal comparison: eksik, fazla ve line-shape farklarini auto-fix yapmadan raporlar', () => {
    const sources = {
      tenantId: 'tenant-1',
      dispositionLines: [dispositionLine({ id: 'dl-mismatch', amount: D(100) })],
      clientPayouts: [payout({ id: 'pay-missing', amount: D(40) })],
      clientOffsets: [],
      balanceLedgerRows: [],
    };
    const expectedOnly = buildAccountingLedgerDryRunReport(sources);
    const mismatched = persistedJournalEntryFromDryRun(expectedOnly.entries[0], {
      lines: expectedOnly.entries[0].lines.map((line, index) => ({
        ...line,
        lineNo: index + 1,
        amount: index === 0 ? D(99) : new Prisma.Decimal(line.amount),
      })),
    });
    const unexpected = persistedJournalEntryFromDryRun(expectedOnly.entries[0], {
      id: 'journal-unexpected',
      idempotencyKey: 'acct-journal:v1:tenant-1:CLIENT_PAYOUT:pay-extra:recorded:2026-06-29T11:00:00.000Z:pay-extra',
      sourceType: 'CLIENT_PAYOUT',
      sourceId: 'pay-extra',
      sourceAction: 'recorded',
    });

    const report = buildAccountingLedgerDryRunReport({
      ...sources,
      persistedJournalEntries: [mismatched, unexpected],
    });

    expect(report.journalComparison.autoFix).toBe(false);
    expect(report.journalComparison.missingExpectedIdempotencyKeys).toEqual([
      'acct-journal:v1:tenant-1:CLIENT_PAYOUT:pay-missing:recorded:2026-06-29T11:00:00.000Z:pay-missing',
    ]);
    expect(report.journalComparison.unexpectedPersistedIdempotencyKeys).toEqual([
      'acct-journal:v1:tenant-1:CLIENT_PAYOUT:pay-extra:recorded:2026-06-29T11:00:00.000Z:pay-extra',
    ]);
    expect(report.journalComparison.mismatchedIdempotencyKeys).toEqual([
      'acct-journal:v1:tenant-1:COLLECTION_DISPOSITION_LINE:dl-mismatch:posted:2026-06-29T10:00:00.000Z:dl-mismatch',
    ]);
    expect(report.journalComparison.mismatches).toEqual([
      expect.objectContaining({ reasons: ['LINE_SHAPE_MISMATCH'], expectedLineCount: 2, actualLineCount: 2 }),
    ]);
  });
  it('CLIENT_OFFSET APPLY same-case accounting rule: payable DEBIT keeps caseClientId, expense CREDIT has null caseClientId', () => {
    const report = buildAccountingLedgerDryRunReport({
      tenantId: 'tenant-1',
      dispositionLines: [],
      clientPayouts: [],
      clientOffsets: [offset({ id: 'off-apply-same', amount: D(20), kind: 'APPLY', payableCaseId: 'case-1', expenseCaseId: 'case-1', payableCaseClientId: 'cc-payable' })],
      balanceLedgerRows: [],
    });

    const entry = offsetJournalEntry(report, 'off-apply-same');
    expect(entry.lines).toEqual([
      expect.objectContaining({ accountCode: 'CLIENT_PAYABLE', direction: 'DEBIT', amount: '20', caseId: 'case-1', clientId: 'client-1', caseClientId: 'cc-payable', offsetId: 'off-apply-same' }),
      expect.objectContaining({ accountCode: 'CLIENT_EXPENSE_RECEIVABLE', direction: 'CREDIT', amount: '20', caseId: 'case-1', clientId: 'client-1', caseClientId: null, offsetId: 'off-apply-same' }),
    ]);
    expect(report.debitCreditBalance).toEqual({ balanced: true, unbalancedIdempotencyKeys: [] });
  });

  it('CLIENT_OFFSET APPLY cross-case accounting rule: payable DEBIT uses payable case, expense CREDIT uses expense case and null caseClientId', () => {
    const report = buildAccountingLedgerDryRunReport({
      tenantId: 'tenant-1',
      dispositionLines: [],
      clientPayouts: [],
      clientOffsets: [offset({ id: 'off-apply-cross', amount: D(30), kind: 'APPLY', payableCaseId: 'case-payable', expenseCaseId: 'case-expense', payableCaseClientId: 'cc-payable' })],
      balanceLedgerRows: [],
    });

    const entry = offsetJournalEntry(report, 'off-apply-cross');
    expect(entry.lines).toEqual([
      expect.objectContaining({ accountCode: 'CLIENT_PAYABLE', direction: 'DEBIT', amount: '30', caseId: 'case-payable', clientId: 'client-1', caseClientId: 'cc-payable', offsetId: 'off-apply-cross' }),
      expect.objectContaining({ accountCode: 'CLIENT_EXPENSE_RECEIVABLE', direction: 'CREDIT', amount: '30', caseId: 'case-expense', clientId: 'client-1', caseClientId: null, offsetId: 'off-apply-cross' }),
    ]);
    expect(report.totalsByTenantCaseCurrency).toEqual([
      expect.objectContaining({ tenantId: 'tenant-1', caseId: 'case-expense', currency: 'TRY', debit: '0', credit: '30', balanced: false }),
      expect.objectContaining({ tenantId: 'tenant-1', caseId: 'case-payable', currency: 'TRY', debit: '30', credit: '0', balanced: false }),
    ]);
  });

  it('CLIENT_OFFSET REVERSAL same-case accounting rule: payable CREDIT keeps caseClientId, expense DEBIT has null caseClientId', () => {
    const report = buildAccountingLedgerDryRunReport({
      tenantId: 'tenant-1',
      dispositionLines: [],
      clientPayouts: [],
      clientOffsets: [offset({ id: 'off-reversal-same', amount: D(20), kind: 'REVERSAL', payableCaseId: 'case-1', expenseCaseId: 'case-1', payableCaseClientId: 'cc-payable' })],
      balanceLedgerRows: [],
    });

    const entry = offsetJournalEntry(report, 'off-reversal-same');
    expect(entry.lines).toEqual([
      expect.objectContaining({ accountCode: 'CLIENT_PAYABLE', direction: 'CREDIT', amount: '20', caseId: 'case-1', clientId: 'client-1', caseClientId: 'cc-payable', offsetId: 'off-reversal-same' }),
      expect.objectContaining({ accountCode: 'CLIENT_EXPENSE_RECEIVABLE', direction: 'DEBIT', amount: '20', caseId: 'case-1', clientId: 'client-1', caseClientId: null, offsetId: 'off-reversal-same' }),
    ]);
    expect(report.debitCreditBalance).toEqual({ balanced: true, unbalancedIdempotencyKeys: [] });
  });

  it('CLIENT_OFFSET REVERSAL cross-case accounting rule: payable CREDIT uses payable case, expense DEBIT uses expense case and null caseClientId', () => {
    const report = buildAccountingLedgerDryRunReport({
      tenantId: 'tenant-1',
      dispositionLines: [],
      clientPayouts: [],
      clientOffsets: [offset({ id: 'off-reversal-cross', amount: D(30), kind: 'REVERSAL', payableCaseId: 'case-payable', expenseCaseId: 'case-expense', payableCaseClientId: 'cc-payable' })],
      balanceLedgerRows: [],
    });

    const entry = offsetJournalEntry(report, 'off-reversal-cross');
    expect(entry.lines).toEqual([
      expect.objectContaining({ accountCode: 'CLIENT_PAYABLE', direction: 'CREDIT', amount: '30', caseId: 'case-payable', clientId: 'client-1', caseClientId: 'cc-payable', offsetId: 'off-reversal-cross' }),
      expect.objectContaining({ accountCode: 'CLIENT_EXPENSE_RECEIVABLE', direction: 'DEBIT', amount: '30', caseId: 'case-expense', clientId: 'client-1', caseClientId: null, offsetId: 'off-reversal-cross' }),
    ]);
    expect(report.totalsByTenantCaseCurrency).toEqual([
      expect.objectContaining({ tenantId: 'tenant-1', caseId: 'case-expense', currency: 'TRY', debit: '30', credit: '0', balanced: false }),
      expect.objectContaining({ tenantId: 'tenant-1', caseId: 'case-payable', currency: 'TRY', debit: '0', credit: '30', balanced: false }),
    ]);
  });
  it('OTHER bucket satirlarini suspense/manual review listesine alir ve journal entry uretmez', () => {
    const report = buildAccountingLedgerDryRunReport({
      tenantId: 'tenant-1',
      dispositionLines: [dispositionLine({ id: 'dl-other', type: 'OTHER', amount: D(15) })],
      clientPayouts: [],
      clientOffsets: [],
      balanceLedgerRows: [],
    });

    expect(report.entries).toHaveLength(0);
    expect(report.suspenseItems).toEqual([
      expect.objectContaining({ dispositionLineId: 'dl-other', amount: '15', reason: 'OTHER_BUCKET' }),
    ]);
    expect(report.mismatchWarnings).toEqual([
      expect.objectContaining({
        reason: 'OTHER_SUSPENSE_MANUAL_REVIEW',
        sourceType: 'COLLECTION_DISPOSITION_LINE',
        dispositionLineId: 'dl-other',
      }),
    ]);
    expect(report.sourceCoverage).toEqual({ totalSourceRows: 1, projectedSourceRows: 0, reportedOnlySourceRows: 1, coverageRatio: '1' });
  });

  it('manualReversalRequiredAt marker tasiyan disposition satirlarini exclude eder ve raporlar', () => {
    const markerAt = new Date('2026-06-29T13:00:00.000Z');
    const report = buildAccountingLedgerDryRunReport({
      tenantId: 'tenant-1',
      dispositionLines: [dispositionLine({ id: 'dl-reversal', manualReversalRequiredAt: markerAt })],
      clientPayouts: [],
      clientOffsets: [],
      balanceLedgerRows: [],
    });

    expect(report.entries).toHaveLength(0);
    expect(report.manualReversalDispositionLines).toEqual([
      expect.objectContaining({
        dispositionLineId: 'dl-reversal',
        manualReversalRequiredAt: markerAt.toISOString(),
      }),
    ]);
    expect(report.mismatchWarnings).toEqual([
      expect.objectContaining({
        reason: 'MANUAL_REVERSAL_MARKER',
        sourceType: 'COLLECTION_DISPOSITION_LINE',
        dispositionLineId: 'dl-reversal',
      }),
    ]);
  });

  it('OFFSET_CLIENT_ADVANCE journal kaynagini disposition line yapar ve korelasyonlu BalanceLedger kaynagini suppress eder', () => {
    const report = buildAccountingLedgerDryRunReport({
      tenantId: 'tenant-1',
      dispositionLines: [dispositionLine({ id: 'dl-offset', type: 'OFFSET_CLIENT_ADVANCE', amount: D(30), caseClientId: null })],
      clientPayouts: [],
      clientOffsets: [],
      balanceLedgerRows: [balanceLedger({ id: 'bl-offset', amount: D(30), source: 'disposition_line:dl-offset' })],
    });

    expect(report.entries).toHaveLength(1);
    expect(report.entries[0]).toEqual(
      expect.objectContaining({
        idempotencyKey: 'acct-journal:v1:tenant-1:COLLECTION_DISPOSITION_LINE:dl-offset:posted:2026-06-29T10:00:00.000Z:dl-offset',
        sourceType: 'COLLECTION_DISPOSITION_LINE',
        sourceId: 'dl-offset',
      }),
    );
    expect(report.entries.some((entry) => entry.idempotencyKey === 'acct-journal:v1:tenant-1:BALANCE_LEDGER:bl-offset:posted:2026-06-29T12:00:00.000Z:bl-offset')).toBe(false);
    expect(report.entries[0].lines).toEqual([
      expect.objectContaining({ accountCode: 'CASE_COLLECTION_CLEARING', direction: 'DEBIT', amount: '30', dispositionLineId: 'dl-offset' }),
      expect.objectContaining({ accountCode: 'CLIENT_ADVANCE_BALANCE', direction: 'CREDIT', amount: '30', dispositionLineId: 'dl-offset' }),
    ]);
    expect(report.offsetDoubleCountCandidates).toEqual([
      {
        dispositionLineId: 'dl-offset',
        balanceLedgerId: 'bl-offset',
        caseId: 'case-1',
        currency: 'TRY',
        dispositionAmount: '30',
        balanceLedgerAmount: '30',
        reason: 'OFFSET_CLIENT_ADVANCE_BALANCE_LEDGER_MATCH',
      },
    ]);
    expect(report.suppressedBalanceLedgerSources).toEqual([
      {
        dispositionLineId: 'dl-offset',
        balanceLedgerId: 'bl-offset',
        caseId: 'case-1',
        currency: 'TRY',
        amount: '30',
        reason: 'CORRELATED_OFFSET_CLIENT_ADVANCE',
      },
    ]);
    expect(report.sourceCoverage).toEqual({ totalSourceRows: 2, projectedSourceRows: 1, reportedOnlySourceRows: 1, coverageRatio: '1' });
  });

  it('sourceId icindeki disposition_line korelasyonunu da suppress eder', () => {
    const report = buildAccountingLedgerDryRunReport({
      tenantId: 'tenant-1',
      dispositionLines: [dispositionLine({ id: 'dl-offset', type: 'OFFSET_CLIENT_ADVANCE', amount: D(30), caseClientId: null })],
      clientPayouts: [],
      clientOffsets: [],
      balanceLedgerRows: [balanceLedger({ id: 'bl-offset', sourceId: 'disposition_line:dl-offset' })],
    });

    expect(report.suppressedBalanceLedgerSources).toEqual([expect.objectContaining({ balanceLedgerId: 'bl-offset', dispositionLineId: 'dl-offset' })]);
    expect(report.entries.some((entry) => entry.idempotencyKey === 'acct-journal:v1:tenant-1:BALANCE_LEDGER:bl-offset:posted:2026-06-29T12:00:00.000Z:bl-offset')).toBe(false);
  });
  it('scope disindaki disposition_line korelasyonlu BalanceLedger satirini de suppress eder', () => {
    const report = buildAccountingLedgerDryRunReport({
      tenantId: 'tenant-1',
      dispositionLines: [],
      clientPayouts: [],
      clientOffsets: [],
      balanceLedgerRows: [balanceLedger({ id: 'bl-orphan-correlated', source: 'disposition_line:dl-missing', amount: D(30) })],
    });

    expect(report.entries).toEqual([]);
    expect(report.suppressedBalanceLedgerSources).toEqual([
      expect.objectContaining({
        dispositionLineId: 'dl-missing',
        balanceLedgerId: 'bl-orphan-correlated',
        reason: 'CORRELATED_OFFSET_CLIENT_ADVANCE',
      }),
    ]);
    expect(report.mismatchWarnings).toEqual([
      expect.objectContaining({
        reason: 'MISSING_CORRELATION',
        sourceType: 'BALANCE_LEDGER',
        sourceId: 'bl-orphan-correlated',
        dispositionLineId: 'dl-missing',
        balanceLedgerId: 'bl-orphan-correlated',
      }),
    ]);
  });

  it('unlinked BalanceLedger source satirini reconciliation journal adayi olarak birakir', () => {
    const report = buildAccountingLedgerDryRunReport({
      tenantId: 'tenant-1',
      dispositionLines: [],
      clientPayouts: [],
      clientOffsets: [],
      balanceLedgerRows: [balanceLedger({ id: 'bl-unlinked', amount: D(25), source: 'manual_adjust' })],
    });

    expect(report.entries).toEqual([
      expect.objectContaining({
        idempotencyKey: 'acct-journal:v1:tenant-1:BALANCE_LEDGER:bl-unlinked:posted:2026-06-29T12:00:00.000Z:bl-unlinked',
        sourceType: 'BALANCE_LEDGER',
        sourceId: 'bl-unlinked',
      }),
    ]);
    expect(report.suppressedBalanceLedgerSources).toEqual([]);
  });
  it('BalanceLedger DEBIT dry-run mapping live builder semantigiyle pozitif amount uretir', () => {
    const report = buildAccountingLedgerDryRunReport({
      tenantId: 'tenant-1',
      dispositionLines: [],
      clientPayouts: [],
      clientOffsets: [],
      balanceLedgerRows: [balanceLedger({ id: 'bl-debit', type: 'DEBIT', amount: D(-40), source: 'operation:haciz', sourceId: 'op-1' })],
    });

    expect(report.entries).toEqual([
      {
        idempotencyKey: 'acct-journal:v1:tenant-1:BALANCE_LEDGER:bl-debit:posted:2026-06-29T12:00:00.000Z:bl-debit',
        sourceType: 'BALANCE_LEDGER',
        sourceId: 'bl-debit',
        tenantId: 'tenant-1',
        caseId: 'case-1',
        currency: 'TRY',
        effectiveAt: '2026-06-29T12:00:00.000Z',
        lines: [
          {
            accountCode: 'CLIENT_ADVANCE_BALANCE',
            direction: 'DEBIT',
            amount: '40',
            tenantId: 'tenant-1',
            caseId: 'case-1',
            currency: 'TRY',
            clientId: null,
            caseClientId: null,
            collectionId: null,
            dispositionLineId: null,
            payoutId: null,
            offsetId: null,
            balanceLedgerId: 'bl-debit',
          },
          {
            accountCode: 'CASH_CLEARING',
            direction: 'CREDIT',
            amount: '40',
            tenantId: 'tenant-1',
            caseId: 'case-1',
            currency: 'TRY',
            clientId: null,
            caseClientId: null,
            collectionId: null,
            dispositionLineId: null,
            payoutId: null,
            offsetId: null,
            balanceLedgerId: 'bl-debit',
          },
        ],
      },
    ]);
    expect(report.debitCreditBalance).toEqual({ balanced: true, unbalancedIdempotencyKeys: [] });
  });

  it('ADJUST ve REFUND BalanceLedger satirlarini journal adayi yapmaz', () => {
    const report = buildAccountingLedgerDryRunReport({
      tenantId: 'tenant-1',
      dispositionLines: [],
      clientPayouts: [],
      clientOffsets: [],
      balanceLedgerRows: [
        balanceLedger({ id: 'bl-adjust', type: 'ADJUST', amount: D(25), source: 'manual_adjust' }),
        balanceLedger({ id: 'bl-refund', type: 'REFUND', amount: D(10), source: 'manual_refund' }),
      ],
    });

    expect(report.entries).toEqual([]);
    expect(report.mismatchWarnings).toEqual([
      expect.objectContaining({
        reason: 'OTHER_SUSPENSE_MANUAL_REVIEW',
        sourceType: 'BALANCE_LEDGER',
        sourceId: 'bl-adjust',
        balanceLedgerId: 'bl-adjust',
        expected: 'CREDIT or DEBIT',
        actual: 'ADJUST',
      }),
      expect.objectContaining({
        reason: 'OTHER_SUSPENSE_MANUAL_REVIEW',
        sourceType: 'BALANCE_LEDGER',
        sourceId: 'bl-refund',
        balanceLedgerId: 'bl-refund',
        expected: 'CREDIT or DEBIT',
        actual: 'REFUND',
      }),
    ]);
    expect(report.suppressedBalanceLedgerSources).toEqual([]);
  });
  it('OFFSET_CLIENT_ADVANCE korelasyonunda amount mismatch warning uretir', () => {
    const report = buildAccountingLedgerDryRunReport({
      tenantId: 'tenant-1',
      dispositionLines: [dispositionLine({ id: 'dl-offset', type: 'OFFSET_CLIENT_ADVANCE', amount: D(30), caseClientId: null })],
      clientPayouts: [],
      clientOffsets: [],
      balanceLedgerRows: [balanceLedger({ id: 'bl-offset', amount: D(31), source: 'disposition_line:dl-offset' })],
    });

    expect(report.mismatchWarnings).toEqual([
      expect.objectContaining({
        reason: 'AMOUNT_MISMATCH',
        sourceType: 'BALANCE_LEDGER',
        dispositionLineId: 'dl-offset',
        balanceLedgerId: 'bl-offset',
        expected: '30',
        actual: '31',
      }),
    ]);
    expect(report.suppressedBalanceLedgerSources).toEqual([expect.objectContaining({ balanceLedgerId: 'bl-offset' })]);
  });

  it('OFFSET_CLIENT_ADVANCE korelasyonunda currency ve case mismatch warning uretir', () => {
    const report = buildAccountingLedgerDryRunReport({
      tenantId: 'tenant-1',
      dispositionLines: [dispositionLine({ id: 'dl-offset', type: 'OFFSET_CLIENT_ADVANCE', amount: D(30), currency: 'TRY', caseId: 'case-1', caseClientId: null })],
      clientPayouts: [],
      clientOffsets: [],
      balanceLedgerRows: [balanceLedger({ id: 'bl-offset', amount: D(30), currency: 'USD', caseId: 'case-2', source: 'disposition_line:dl-offset' })],
    });

    expect(report.mismatchWarnings).toEqual([
      expect.objectContaining({ reason: 'CURRENCY_MISMATCH', expected: 'TRY', actual: 'USD' }),
      expect.objectContaining({ reason: 'CASE_MISMATCH', expected: 'case-1', actual: 'case-2' }),
    ]);
  });

  it('OFFSET_CLIENT_ADVANCE icin korelasyon eksigini mismatch warning olarak raporlar', () => {
    const report = buildAccountingLedgerDryRunReport({
      tenantId: 'tenant-1',
      dispositionLines: [dispositionLine({ id: 'dl-offset', type: 'OFFSET_CLIENT_ADVANCE', amount: D(30), caseClientId: null })],
      clientPayouts: [],
      clientOffsets: [],
      balanceLedgerRows: [],
    });

    expect(report.entries).toEqual([expect.objectContaining({ idempotencyKey: 'acct-journal:v1:tenant-1:COLLECTION_DISPOSITION_LINE:dl-offset:posted:2026-06-29T10:00:00.000Z:dl-offset' })]);
    expect(report.mismatchWarnings).toEqual([
      expect.objectContaining({
        reason: 'MISSING_CORRELATION',
        sourceType: 'COLLECTION_DISPOSITION_LINE',
        dispositionLineId: 'dl-offset',
      }),
    ]);
  });
});
