/**
 * TM3 M1R (+FU1/TM47D-3) â€” CollectionReversalService testleri.
 * DavranÄ±ÅŸ matrisi (UlaÅŸ contract 2026-06-27, TM47D-3 2026-06-28):
 *  - HELD_PENDING_DISTRIBUTION â†’ REVERSED (success)
 *  - REVERSED / CANCELLED â†’ idempotent skip (success)
 *  - no disposition â†’ handled skip (success)
 *  - POSTED â†’ status POSTED KALIR; kalÄ±cÄ± marker persist; exact prior payout allocation varsa
 *    ClientPayoutManualReversal OPEN + EXACT workflow kaydÄ± idempotent aÃ§Ä±lÄ±r.
 *  - POSTED + exact allocation yok â†’ marker kalÄ±r, AGGREGATE_ONLY/UNKNOWN workflow aÃ§Ä±lmaz.
 *  - missing collectionId â†’ handled no-op (success, throw YOK â€” poison engeli)
 *  - missing tenantId / tenant mismatch / wrong caseId â†’ fail-closed (throw, mutasyon YOK)
 *  - ClientStatement / BalanceLedger / payout YAZILMAZ; clientId VARSAYILMAZ.
 */
import { Prisma } from '@prisma/client';
import { CollectionReversalService } from '../collection-reversal.service';

const CTX = { actionId: 'evt-rev-1', tenantId: 't1', actionType: 'EVENT_PUBLISHED:PAYMENT_REVERSED' };
const AMOUNT = { toString: () => '125.50', toFixed: () => '125.50' };
/** İade uygulaması tutarı: K-EK-05 görev adımı kalanla toplar, bu yüzden gerçek ondalık değerdir. */
const APPLIED = new Prisma.Decimal('125.50');

function disposition(overrides: Record<string, any> = {}) {
  return {
    id: 'disp1',
    tenantId: 't1',
    caseId: 'case1',
    caseClientId: 'cc1',
    collectionId: 'col1',
    status: 'POSTED',
    currency: 'TRY',
    manualReversalRequiredAt: null,
    ...overrides,
  };
}

function allocation(overrides: Record<string, any> = {}) {
  return {
    id: 'alloc1',
    tenantId: 't1',
    caseId: 'case1',
    caseClientId: 'cc1',
    clientPayoutId: 'payout1',
    collectionId: 'col1',
    collectionDispositionId: 'disp1',
    collectionDispositionLineId: 'line1',
    amount: AMOUNT,
    currency: 'TRY',
    ...overrides,
  };
}
function postedLineJournal(lineId = 'line1', overrides: Record<string, any> = {}) {
  return {
    id: `journal-${lineId}`,
    sourceId: lineId,
    reversedByEntry: null,
    ...overrides,
  };
}

function originalPostedJournal(id = 'journal-line1', lineId = 'line1', overrides: Record<string, any> = {}) {
  return {
    id,
    tenantId: 't1',
    caseId: 'case1',
    currency: 'TRY',
    entryType: 'COLLECTION_DISTRIBUTION_POSTED',
    sourceType: 'COLLECTION_DISPOSITION_LINE',
    sourceId: lineId,
    sourceAction: 'posted',
    sourceOccurredAt: new Date('2026-01-01T00:00:00.000Z'),
    postedAt: new Date('2026-01-01T00:00:00.000Z'),
    postedById: 'poster-1',
    reversalOfEntryId: null,
    metadata: { sourceVersion: `2026-01-01T00:00:00.000Z:${lineId}` },
    reversedByEntry: null,
    lines: [
      {
        lineNo: 1,
        accountCode: 'CASH_CLEARING',
        direction: 'DEBIT',
        amount: AMOUNT,
        currency: 'TRY',
        caseId: 'case1',
        clientId: 'client-1',
        caseClientId: 'cc1',
        collectionId: 'col1',
        dispositionLineId: lineId,
        payoutId: null,
        offsetId: null,
        expenseRequestId: null,
        expensePaymentId: null,
        expenseApplicationId: null,
        balanceLedgerId: null,
      },
      {
        lineNo: 2,
        accountCode: 'CLIENT_PAYABLE',
        direction: 'CREDIT',
        amount: AMOUNT,
        currency: 'TRY',
        caseId: 'case1',
        clientId: 'client-1',
        caseClientId: 'cc1',
        collectionId: 'col1',
        dispositionLineId: lineId,
        payoutId: null,
        offsetId: null,
        expenseRequestId: null,
        expensePaymentId: null,
        expenseApplicationId: null,
        balanceLedgerId: null,
      },
    ],
    ...overrides,
  };
}


function buildPrisma(
  disp: any | null,
  allocations: any[] = [],
  options: { lineIds?: string[]; postedJournals?: any[]; originalJournals?: Record<string, any> } = {},
) {
  const lineIds = options.lineIds ?? ['line1'];
  const postedJournals = options.postedJournals ?? lineIds.map((lineId) => postedLineJournal(lineId));
  const originalJournals = options.originalJournals ?? Object.fromEntries(
    postedJournals.map((journal) => [journal.id, originalPostedJournal(journal.id, journal.sourceId)]),
  );
  const prisma: any = {
    $executeRaw: jest.fn().mockResolvedValue(1), // ROLL-001b: pg_advisory_xact_lock
    collectionDisposition: {
      findUnique: jest.fn().mockResolvedValue(disp),
      update: jest.fn().mockResolvedValue({ id: disp?.id ?? 'disp1', status: 'REVERSED' }),
      // F04: pre-post gecisi KOSULLU (CAS). Varsayilan: kosul tuttu (count 1).
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    collectionDispositionLine: {
      findMany: jest.fn().mockResolvedValue(lineIds.map((id) => ({ id }))),
    },
    clientPayoutAllocation: {
      findMany: jest.fn().mockResolvedValue(allocations),
    },
    clientPayoutManualReversal: {
      upsert: jest.fn().mockResolvedValue({ id: 'manual-reversal-1' }),
    },
    // M1R/TM47D-3 bu tablolarÄ± ASLA yazmamalÄ± â€” varlÄ±klarÄ± yalnÄ±z "Ã§aÄŸrÄ±lmadÄ±" assertion'Ä± iÃ§in.
    clientStatementLine: { create: jest.fn(), createMany: jest.fn() },
    balanceLedger: { create: jest.fn() },
    clientPayout: { create: jest.fn() },
    // FAZ-1b: reimbursement application REVERSAL â€” POSTED branch findMany(Ã—2)/create Ã§aÄŸÄ±rÄ±r (default: APPLY yok â†’ no-op).
    collectionDispositionExpenseApplication: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { amount: null } }), // K-EK-05: ortak kalan
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockImplementation(({ data }: any) => Promise.resolve({
        id: 'rev-app-1',
        caseId: data.caseId,
        expenseRequestId: data.expenseRequestId,
        collectionDispositionId: data.collectionDispositionId,
        collectionDispositionLineId: data.collectionDispositionLineId,
        kind: data.kind,
        amount: data.amount,
        currency: data.currency,
        reimbursementScope: data.reimbursementScope,
        reversesApplicationId: data.reversesApplicationId ?? null,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        createdById: data.createdById ?? null,
      })),
    },
    // K-EK-05: ters kayıttan sonra kalan yeniden hesaplanır; 1.000,00 kalan sıfır sınırını geçmez → görev adımı satır okumaz.
    expenseRequest: {
      findFirst: jest.fn().mockResolvedValue({ clientId: 'client-1', totalAmount: new Prisma.Decimal(1000), paidTotal: new Prisma.Decimal(0) }),
      findMany: jest.fn(async ({ where }: any) => where.id.in.map((id: string) => ({ id, clientId: 'client-1' }))), // ortak kalan kilidinin hedefleri
    },
    clientOffset: { aggregate: jest.fn().mockResolvedValue({ _sum: { amount: null } }) },
    accountingJournalEntry: {
      findMany: jest.fn().mockImplementation((args: any) => {
        if (args?.where?.sourceType === 'COLLECTION_DISPOSITION_LINE') return Promise.resolve(postedJournals);
        return Promise.resolve([]);
      }),
      findFirst: jest.fn().mockImplementation((args: any) => {
        if (args?.where?.id) return Promise.resolve(originalJournals[args.where.id] ?? null);
        return Promise.resolve(null);
      }),
      findUnique: jest.fn().mockImplementation((args: any) => Promise.resolve(originalJournals[args?.where?.id] ?? null)),
      create: jest.fn().mockResolvedValue({ id: 'journal-1', _count: { lines: 2 } }),
    },
  };
  prisma.$transaction = jest.fn(async (callback: (tx: any) => Promise<unknown>) => callback(prisma));
  return prisma;
}

const svc = (prisma: any, writer?: any) => new CollectionReversalService(prisma, writer);

/** Yasak finansal yan-etki yazÄ±lmadÄ±ÄŸÄ±nÄ± doÄŸrular; TM47D-3 manual workflow bunun dÄ±ÅŸÄ±nda ayrÄ± assert edilir. */
function expectNoForbiddenFinancialMutation(prisma: any) {
  expect(prisma.clientStatementLine.create).not.toHaveBeenCalled();
  expect(prisma.clientStatementLine.createMany).not.toHaveBeenCalled();
  expect(prisma.balanceLedger.create).not.toHaveBeenCalled();
  expect(prisma.clientPayout.create).not.toHaveBeenCalled();
}

describe('CollectionReversalService.reverseFromPaymentReversed', () => {
  it('HELD_PENDING_DISTRIBUTION â†’ status REVERSED (success), manual workflow ve finansal yan-etki YOK', async () => {
    const prisma = buildPrisma(disposition({ status: 'HELD_PENDING_DISTRIBUTION' }));
    const res = await svc(prisma).reverseFromPaymentReversed({ collectionId: 'col1' }, 'case1', CTX);

    expect(res.outcome).toBe('reversed');
    expect(res.dispositionId).toBe('disp1');
    expect(res.reversalSourceEventId).toBe('evt-rev-1');
    // F04: kosulsuz update DEGIL — kapsam + beklenen pre-post durumu kosula dahil.
    expect(prisma.collectionDisposition.update).not.toHaveBeenCalled();
    expect(prisma.collectionDisposition.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'disp1',
        tenantId: 't1',
        caseId: 'case1',
        collectionId: 'col1',
        status: { in: ['HELD_PENDING_DISTRIBUTION', 'DISTRIBUTION_RECOMMENDED', 'DISTRIBUTION_APPROVED'] },
      },
      data: { status: 'REVERSED' },
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.clientPayoutAllocation.findMany).not.toHaveBeenCalled();
    expect(prisma.clientPayoutManualReversal.upsert).not.toHaveBeenCalled();
    expectNoForbiddenFinancialMutation(prisma);
  });

  it('S8-B FAZ-0: DISTRIBUTION_RECOMMENDED â†’ status REVERSED (POSTED Ã¶ncesi, finansal yan-etki YOK)', async () => {
    const prisma = buildPrisma(disposition({ status: 'DISTRIBUTION_RECOMMENDED' }));
    const res = await svc(prisma).reverseFromPaymentReversed({ collectionId: 'col1' }, 'case1', CTX);
    expect(res.outcome).toBe('reversed');
    // F04: kosulsuz update DEGIL — kapsam + beklenen pre-post durumu kosula dahil.
    expect(prisma.collectionDisposition.update).not.toHaveBeenCalled();
    expect(prisma.collectionDisposition.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'disp1',
        tenantId: 't1',
        caseId: 'case1',
        collectionId: 'col1',
        status: { in: ['HELD_PENDING_DISTRIBUTION', 'DISTRIBUTION_RECOMMENDED', 'DISTRIBUTION_APPROVED'] },
      },
      data: { status: 'REVERSED' },
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expectNoForbiddenFinancialMutation(prisma);
  });

  it('S8-B FAZ-0: DISTRIBUTION_APPROVED â†’ status REVERSED (post() Ã§alÄ±ÅŸmamÄ±ÅŸ, finansal yan-etki YOK)', async () => {
    const prisma = buildPrisma(disposition({ status: 'DISTRIBUTION_APPROVED' }));
    const res = await svc(prisma).reverseFromPaymentReversed({ collectionId: 'col1' }, 'case1', CTX);
    expect(res.outcome).toBe('reversed');
    // F04: kosulsuz update DEGIL — kapsam + beklenen pre-post durumu kosula dahil.
    expect(prisma.collectionDisposition.update).not.toHaveBeenCalled();
    expect(prisma.collectionDisposition.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'disp1',
        tenantId: 't1',
        caseId: 'case1',
        collectionId: 'col1',
        status: { in: ['HELD_PENDING_DISTRIBUTION', 'DISTRIBUTION_RECOMMENDED', 'DISTRIBUTION_APPROVED'] },
      },
      data: { status: 'REVERSED' },
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expectNoForbiddenFinancialMutation(prisma);
  });

  // ── F04: CAS kaybi -> TEK KEZ yeniden degerlendirme ───────────────────────
  it('F04: pre-post CAS kaybedilir ve guncel durum POSTED ise POSTED tersleme yolu isletilir', async () => {
    // Okuma ani: DISTRIBUTION_APPROVED. Yazim ani: posting commit etmis, kayit POSTED.
    const prisma = buildPrisma(disposition({ status: 'DISTRIBUTION_APPROVED' }));
    prisma.collectionDisposition.updateMany.mockResolvedValue({ count: 0 });
    prisma.collectionDisposition.findUnique
      .mockResolvedValueOnce(disposition({ status: 'DISTRIBUTION_APPROVED' }))
      .mockResolvedValueOnce(disposition({ status: 'POSTED' }));

    const res = await svc(prisma).reverseFromPaymentReversed({ collectionId: 'col1' }, 'case1', CTX);

    // Bayat pre-post goruntusu POSTED'i EZMEDI; POSTED yolu isledi.
    expect(res.outcome).toBe('posted-manual-reversal-required');
    expect(res.manualReversalRequired).toBe(true);
    expect(res.revalidatedAfterConflict).toBe(true);
    expect(prisma.collectionDisposition.findUnique).toHaveBeenCalledTimes(2);
    // POSTED dali kendi transaction'ini acar (journal storno + kalici marker).
    expect(prisma.$transaction).toHaveBeenCalled();
    expectNoForbiddenFinancialMutation(prisma);
  });

  it('F04: yeniden degerlendirmeden sonra da pre-post ise sessiz basari URETILMEZ (gorunur hata)', async () => {
    const prisma = buildPrisma(disposition({ status: 'DISTRIBUTION_APPROVED' }));
    prisma.collectionDisposition.updateMany.mockResolvedValue({ count: 0 });
    // Her iki okumada da pre-post: ikinci turda ConflictException beklenir (dead-letter gorunurlugu).
    prisma.collectionDisposition.findUnique.mockResolvedValue(disposition({ status: 'DISTRIBUTION_APPROVED' }));

    await expect(
      svc(prisma).reverseFromPaymentReversed({ collectionId: 'col1' }, 'case1', CTX),
    ).rejects.toThrow(/pre-post durumunda degil/);
    expectNoForbiddenFinancialMutation(prisma);
  });

  it('zaten REVERSED â†’ idempotent skip, update YOK', async () => {
    const prisma = buildPrisma(disposition({ status: 'REVERSED' }));
    const res = await svc(prisma).reverseFromPaymentReversed({ collectionId: 'col1' }, 'case1', CTX);

    expect(res.outcome).toBe('skip-already-reversed');
    expect(prisma.collectionDisposition.update).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expectNoForbiddenFinancialMutation(prisma);
  });

  it('zaten CANCELLED â†’ idempotent skip, update YOK', async () => {
    const prisma = buildPrisma(disposition({ status: 'CANCELLED' }));
    const res = await svc(prisma).reverseFromPaymentReversed({ collectionId: 'col1' }, 'case1', CTX);

    expect(res.outcome).toBe('skip-already-cancelled');
    expect(prisma.collectionDisposition.update).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expectNoForbiddenFinancialMutation(prisma);
  });

  it('disposition yok â†’ handled skip (success), update YOK', async () => {
    const prisma = buildPrisma(null);
    const res = await svc(prisma).reverseFromPaymentReversed({ collectionId: 'col1' }, 'case1', CTX);

    expect(res.outcome).toBe('skip-no-disposition');
    expect(prisma.collectionDisposition.update).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expectNoForbiddenFinancialMutation(prisma);
  });

  it('POSTED + exact allocation â†’ marker kalÄ±r/yazÄ±lÄ±r ve ClientPayoutManualReversal OPEN/EXACT aÃ§Ä±lÄ±r', async () => {
    const exactAllocation = allocation();
    const prisma = buildPrisma(disposition(), [exactAllocation]);
    const res = await svc(prisma).reverseFromPaymentReversed({ collectionId: 'col1' }, 'case1', CTX);

    expect(res.outcome).toBe('posted-manual-reversal-required');
    expect(res.manualReversalRequired).toBe(true);
    expect(res.previousStatus).toBe('POSTED');
    expect(res.reversalSourceEventId).toBe('evt-rev-1');
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);

    expect(prisma.collectionDisposition.update).toHaveBeenCalledTimes(1);
    const markerCall = prisma.collectionDisposition.update.mock.calls[0][0];
    expect(markerCall.where).toEqual({ id: 'disp1' });
    expect(markerCall.data.status).toBeUndefined();
    expect(markerCall.data.manualReversalRequiredAt).toBeInstanceOf(Date);
    expect(markerCall.data.manualReversalSourceActionId).toBe('evt-rev-1');

    expect(prisma.clientPayoutAllocation.findMany).toHaveBeenCalledWith({
      where: {
        tenantId: 't1',
        caseId: 'case1',
        collectionId: 'col1',
        collectionDispositionId: 'disp1',
        currency: 'TRY',
        clientPayout: { status: 'RECORDED' },
        caseClientId: 'cc1',
      },
      select: {
        id: true,
        tenantId: true,
        caseId: true,
        caseClientId: true,
        clientPayoutId: true,
        collectionId: true,
        collectionDispositionId: true,
        collectionDispositionLineId: true,
        amount: true,
        currency: true,
      },
      orderBy: [{ clientPayoutId: 'asc' }, { collectionDispositionLineId: 'asc' }],
    });

    expect(prisma.clientPayoutManualReversal.upsert).toHaveBeenCalledWith({
      where: { dedupeKey: 'payment-reversed:exact:t1:col1:alloc1' },
      update: {},
      create: {
        tenantId: 't1',
        caseId: 'case1',
        caseClientId: 'cc1',
        amount: AMOUNT,
        currency: 'TRY',
        status: 'OPEN',
        confidence: 'EXACT',
        dedupeKey: 'payment-reversed:exact:t1:col1:alloc1',
        sourceActionId: 'evt-rev-1',
        collectionId: 'col1',
        collectionDispositionId: 'disp1',
        collectionDispositionLineId: 'line1',
        clientPayoutId: 'payout1',
        clientPayoutAllocationId: 'alloc1',
        openedById: null,
        note: 'PAYMENT_REVERSED sonrasÄ± exact prior payout manual reversal workflow.',
        metadata: {
          source: 'PAYMENT_REVERSED',
          actionType: 'EVENT_PUBLISHED:PAYMENT_REVERSED',
        },
      },
    });
    expectNoForbiddenFinancialMutation(prisma);
  });

  it('POSTED + no allocation â†’ marker yazÄ±lÄ±r, AGGREGATE_ONLY/UNKNOWN workflow aÃ§Ä±lmaz', async () => {
    const prisma = buildPrisma(disposition(), []);
    const res = await svc(prisma).reverseFromPaymentReversed({ collectionId: 'col1' }, 'case1', CTX);

    expect(res.outcome).toBe('posted-manual-reversal-required');
    expect(prisma.collectionDisposition.update).toHaveBeenCalledTimes(1);
    expect(prisma.clientPayoutAllocation.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.clientPayoutManualReversal.upsert).not.toHaveBeenCalled();
    expectNoForbiddenFinancialMutation(prisma);
  });
  it('P0-2A: POSTED disposition reverse -> original posted line journal generic storno yazar', async () => {
    const prisma = buildPrisma(disposition(), []);

    await svc(prisma).reverseFromPaymentReversed({ collectionId: 'col1' }, 'case1', CTX);

    expect(prisma.collectionDispositionLine.findMany).toHaveBeenCalledWith({
      where: {
        dispositionId: 'disp1',
        disposition: { tenantId: 't1', caseId: 'case1', collectionId: 'col1', status: 'POSTED' },
      },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    expect(prisma.accountingJournalEntry.findMany).toHaveBeenCalledWith({
      where: {
        tenantId: 't1',
        caseId: 'case1',
        sourceType: 'COLLECTION_DISPOSITION_LINE',
        sourceAction: 'posted',
        sourceId: { in: ['line1'] },
      },
      select: { id: true, sourceId: true, reversedByEntry: { select: { id: true } } },
      orderBy: { sourceId: 'asc' },
    });
    expect(prisma.accountingJournalEntry.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          sourceType: 'ACCOUNTING_JOURNAL_ENTRY',
          sourceId: 'journal-line1',
          sourceAction: 'reversal',
          entryType: 'ACCOUNTING_JOURNAL_REVERSAL',
          reversalOfEntryId: 'journal-line1',
          lines: { create: expect.arrayContaining([
            expect.objectContaining({ accountCode: 'CASH_CLEARING', direction: 'CREDIT', dispositionLineId: 'line1' }),
            expect.objectContaining({ accountCode: 'CLIENT_PAYABLE', direction: 'DEBIT', dispositionLineId: 'line1' }),
          ]) },
        }),
      }),
    );
  });

  it('P0-2A: POSTED replay -> existing journal reversal varsa ikinci finansal etki uretmez', async () => {
    const prisma = buildPrisma(disposition({ manualReversalRequiredAt: new Date('2026-06-27T00:00:00Z') }), [allocation()], {
      postedJournals: [postedLineJournal('line1', { reversedByEntry: { id: 'journal-line1-reversal' } })],
    });

    await svc(prisma).reverseFromPaymentReversed({ collectionId: 'col1' }, 'case1', CTX);

    expect(prisma.accountingJournalEntry.create).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ sourceType: 'ACCOUNTING_JOURNAL_ENTRY' }) }),
    );
    expect(prisma.clientPayoutManualReversal.upsert).toHaveBeenCalledTimes(1);
    expect(prisma.collectionDisposition.update).not.toHaveBeenCalled();
  });

  it('P0-2A: POSTED missing original posted journal -> fail-visible blocker ve marker yazilmaz', async () => {
    const prisma = buildPrisma(disposition(), [], { postedJournals: [] });

    await expect(svc(prisma).reverseFromPaymentReversed({ collectionId: 'col1' }, 'case1', CTX)).rejects.toMatchObject({
      response: expect.objectContaining({
        errorCode: 'COLLECTION_DISPOSITION_LINE_POSTED_JOURNAL_MISSING',
        missingDispositionLineIds: ['line1'],
      }),
    });
    expect(prisma.collectionDisposition.update).not.toHaveBeenCalled();
    expect(prisma.clientPayoutManualReversal.upsert).not.toHaveBeenCalled();
  });

  it('P0-2A: journal reversal writer failure -> transaction fail-visible, marker/workflow yazilmaz', async () => {
    const prisma = buildPrisma(disposition(), [allocation()]);
    const writer = { write: jest.fn().mockResolvedValue({ ok: false, errors: [{ code: 'WRITER_DOWN', message: 'writer unavailable' }] }) };

    await expect(svc(prisma, writer).reverseFromPaymentReversed({ collectionId: 'col1' }, 'case1', CTX)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'WRITER_DOWN' }),
    });
    expect(prisma.collectionDisposition.update).not.toHaveBeenCalled();
    expect(prisma.clientPayoutManualReversal.upsert).not.toHaveBeenCalled();
  });

  it('POSTED already marked + missing workflow + exact allocation â†’ marker deÄŸiÅŸmez, workflow idempotent aÃ§Ä±lÄ±r', async () => {
    const existingMarker = new Date('2026-06-27T00:00:00Z');
    const prisma = buildPrisma(disposition({ manualReversalRequiredAt: existingMarker }), [allocation()]);
    const res = await svc(prisma).reverseFromPaymentReversed({ collectionId: 'col1' }, 'case1', { ...CTX, actionId: 'evt-rev-2' });

    expect(res.outcome).toBe('posted-manual-reversal-required');
    expect(res.manualReversalRequired).toBe(true);
    expect(res.alreadyMarked).toBe(true);
    expect(prisma.collectionDisposition.update).not.toHaveBeenCalled();
    expect(prisma.clientPayoutManualReversal.upsert).toHaveBeenCalledTimes(1);
    expect(prisma.clientPayoutManualReversal.upsert.mock.calls[0][0].where).toEqual({
      dedupeKey: 'payment-reversed:exact:t1:col1:alloc1',
    });
    expect(prisma.clientPayoutManualReversal.upsert.mock.calls[0][0].create.sourceActionId).toBe('evt-rev-2');
    expectNoForbiddenFinancialMutation(prisma);
  });

  it('POSTED retry/idempotency â†’ aynÄ± exact allocation iÃ§in aynÄ± dedupeKey kullanÄ±lÄ±r, duplicate create path yok', async () => {
    const existingMarker = new Date('2026-06-27T00:00:00Z');
    const prisma = buildPrisma(disposition({ manualReversalRequiredAt: existingMarker }), [allocation()]);
    const service = svc(prisma);

    await service.reverseFromPaymentReversed({ collectionId: 'col1' }, 'case1', CTX);
    await service.reverseFromPaymentReversed({ collectionId: 'col1' }, 'case1', CTX);

    expect(prisma.collectionDisposition.update).not.toHaveBeenCalled();
    expect(prisma.clientPayoutManualReversal.upsert).toHaveBeenCalledTimes(2);
    const dedupeKeys = prisma.clientPayoutManualReversal.upsert.mock.calls.map((call: any[]) => call[0].where.dedupeKey);
    expect(new Set(dedupeKeys)).toEqual(new Set(['payment-reversed:exact:t1:col1:alloc1']));
    expectNoForbiddenFinancialMutation(prisma);
  });

  it('POSTED allocation lookup â†’ yalnÄ±z RECORDED payout source-link kabul edilir', async () => {
    const prisma = buildPrisma(disposition(), []);
    await svc(prisma).reverseFromPaymentReversed({ collectionId: 'col1' }, 'case1', CTX);

    const lookup = prisma.clientPayoutAllocation.findMany.mock.calls[0][0];
    expect(lookup.where.clientPayout).toEqual({ status: 'RECORDED' });
    expect(prisma.clientPayoutManualReversal.upsert).not.toHaveBeenCalled();
    expectNoForbiddenFinancialMutation(prisma);
  });

  it('tenant/caseClient/currency scoping â†’ allocation lookup exact tenant/case/client/currency sÄ±nÄ±rlarÄ±yla yapÄ±lÄ±r', async () => {
    const prisma = buildPrisma(disposition({ caseClientId: 'cc-scope', currency: 'USD' }), []);
    await svc(prisma).reverseFromPaymentReversed({ collectionId: 'col1' }, 'case1', CTX);

    const lookup = prisma.clientPayoutAllocation.findMany.mock.calls[0][0];
    expect(lookup.where).toEqual({
      tenantId: 't1',
      caseId: 'case1',
      collectionId: 'col1',
      collectionDispositionId: 'disp1',
      currency: 'USD',
      clientPayout: { status: 'RECORDED' },
      caseClientId: 'cc-scope',
    });
    expect(prisma.clientPayoutManualReversal.upsert).not.toHaveBeenCalled();
    expectNoForbiddenFinancialMutation(prisma);
  });

  it('missing collectionId â†’ handled no-op (success, THROW YOK), findUnique Ã§aÄŸrÄ±lmaz', async () => {
    const prisma = buildPrisma(disposition({ status: 'HELD_PENDING_DISTRIBUTION' }));
    const res = await svc(prisma).reverseFromPaymentReversed({}, 'case1', CTX);

    expect(res.outcome).toBe('skip-missing-collection-id');
    expect(prisma.collectionDisposition.findUnique).not.toHaveBeenCalled();
    expect(prisma.collectionDisposition.update).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expectNoForbiddenFinancialMutation(prisma);
  });

  it('missing tenantId (context yok) â†’ fail-closed throw', async () => {
    const prisma = buildPrisma(disposition({ status: 'HELD_PENDING_DISTRIBUTION' }));
    await expect(
      svc(prisma).reverseFromPaymentReversed({ collectionId: 'col1' }, 'case1', undefined),
    ).rejects.toThrow(/tenant doÄŸrulanmadan/);
    expect(prisma.collectionDisposition.update).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expectNoForbiddenFinancialMutation(prisma);
  });

  it('tenant mismatch â†’ fail-closed throw, mutasyon YOK', async () => {
    const prisma = buildPrisma(disposition({ status: 'HELD_PENDING_DISTRIBUTION' }));
    await expect(
      svc(prisma).reverseFromPaymentReversed({ collectionId: 'col1' }, 'case1', { ...CTX, tenantId: 'tB' }),
    ).rejects.toThrow(/tenant mismatch/);
    expect(prisma.collectionDisposition.update).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expectNoForbiddenFinancialMutation(prisma);
  });

  it('FAZ-1b: POSTED reverse â†’ her APPLY iÃ§in REVERSAL application (simetri); finansal yan-etki YOK', async () => {
    const prisma = buildPrisma(disposition()); // POSTED
    prisma.collectionDispositionExpenseApplication.findMany = jest
      .fn()
      .mockResolvedValueOnce([{ id: 'app1', expenseRequestId: 'er1', collectionDispositionLineId: 'line1', amount: APPLIED, currency: 'TRY', reimbursementScope: 'CLIENT_FRONTED' }]) // APPLY
      .mockResolvedValueOnce([]); // mevcut REVERSAL yok
    await svc(prisma).reverseFromPaymentReversed({ collectionId: 'col1' }, 'case1', CTX);
    expect(prisma.collectionDispositionExpenseApplication.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ kind: 'REVERSAL', reversesApplicationId: 'app1', expenseRequestId: 'er1' }) }),
    );
    expect(prisma.accountingJournalEntry.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          sourceType: 'COLLECTION_DISPOSITION_EXPENSE_APPLICATION',
          sourceId: 'rev-app-1',
          sourceAction: 'reversal',
          entryType: 'COLLECTION_DISPOSITION_EXPENSE_APPLICATION_REVERSED',
          lines: { create: expect.arrayContaining([
            expect.objectContaining({ accountCode: 'CLIENT_EXPENSE_RECEIVABLE', direction: 'DEBIT', expenseApplicationId: 'rev-app-1', dispositionLineId: 'line1' }),
          ]) },
        }),
      }),
    );    expectNoForbiddenFinancialMutation(prisma); // projection unwind â‰  payout/ledger/statement
  });

  // ROLL-001b: reimbursement REVERSAL yolu, DispositionPostingService (ROLL-001) ve ClientOffsetService ile
  // AYNI advisory-lock key'ini uretmeli.
  it('FAZ-1b: REVERSAL cagirir pg_advisory_xact_lock, key = clientOffsetLockKey(tenantId, expenseRequest.clientId, a.currency)', async () => {
    const prisma = buildPrisma(disposition());
    prisma.collectionDispositionExpenseApplication.findMany = jest
      .fn()
      .mockResolvedValueOnce([{ id: 'app1', expenseRequestId: 'er1', collectionDispositionLineId: 'line1', amount: APPLIED, currency: 'TRY', reimbursementScope: 'CLIENT_FRONTED' }])
      .mockResolvedValueOnce([]);
    await svc(prisma).reverseFromPaymentReversed({ collectionId: 'col1' }, 'case1', CTX);
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    // clientOffsetLockKey('t1', 'client-1', 'TRY') = 'client-offset:t1:client-1:TRY' - tagged-template cagrisinin
    // ilk argumani strings[], ikincisi interpolated key degeri.
    const call = (prisma.$executeRaw as jest.Mock).mock.calls[0];
    expect(call[1]).toBe('client-offset:t1:client-1:TRY');
  });

  it('FAZ-1b: advisory-lock, REVERSAL create() isleminden ONCE alinir', async () => {
    const prisma = buildPrisma(disposition());
    prisma.collectionDispositionExpenseApplication.findMany = jest
      .fn()
      .mockResolvedValueOnce([{ id: 'app1', expenseRequestId: 'er1', collectionDispositionLineId: 'line1', amount: APPLIED, currency: 'TRY', reimbursementScope: 'CLIENT_FRONTED' }])
      .mockResolvedValueOnce([]);
    await svc(prisma).reverseFromPaymentReversed({ collectionId: 'col1' }, 'case1', CTX);
    const lockOrder = (prisma.$executeRaw as jest.Mock).mock.invocationCallOrder[0];
    const createOrder = (prisma.collectionDispositionExpenseApplication.create as jest.Mock).mock.invocationCallOrder[0];
    expect(lockOrder).toBeLessThan(createOrder);
  });

  it('FAZ-1b: ayni dispositionda 2 farkli expenseRequestId ile lock 2 kez, farkli key\'lerle, ANAHTAR SIRASIYLA ve ilk kayittan once cagrilir', async () => {
    const prisma = buildPrisma(disposition());
    prisma.collectionDispositionExpenseApplication.findMany = jest
      .fn()
      .mockResolvedValueOnce([
        { id: 'app1', expenseRequestId: 'er1', collectionDispositionLineId: 'line1', amount: APPLIED, currency: 'TRY', reimbursementScope: 'CLIENT_FRONTED' },
        { id: 'app2', expenseRequestId: 'er2', collectionDispositionLineId: 'line2', amount: APPLIED, currency: 'TRY', reimbursementScope: 'FIRM_FRONTED' },
      ])
      .mockResolvedValueOnce([]);
    prisma.expenseRequest.findFirst = jest
      .fn()
      .mockResolvedValueOnce({ clientId: 'client-2' })
      .mockResolvedValueOnce({ clientId: 'client-1' })
      .mockResolvedValue({ totalAmount: new Prisma.Decimal(1000), paidTotal: new Prisma.Decimal(0) }); // K-EK-05 kalan okuması
    prisma.expenseRequest.findMany = jest.fn().mockResolvedValue([{ id: 'er1', clientId: 'client-2' }, { id: 'er2', clientId: 'client-1' }]);
    await svc(prisma).reverseFromPaymentReversed({ collectionId: 'col1' }, 'case1', CTX);
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2);
    const keys = (prisma.$executeRaw as jest.Mock).mock.calls.map((c: any[]) => c[1]);
    expect(keys).toEqual(['client-offset:t1:client-1:TRY', 'client-offset:t1:client-2:TRY']);
    expect((prisma.$executeRaw as jest.Mock).mock.invocationCallOrder[1])
      .toBeLessThan((prisma.collectionDispositionExpenseApplication.create as jest.Mock).mock.invocationCallOrder[0]);
  });

  it('FAZ-1b: reimbursement reversal journal write hatasi fail-closed throw eder', async () => {
    const prisma = buildPrisma(disposition());
    prisma.collectionDispositionExpenseApplication.findMany = jest
      .fn()
      .mockResolvedValueOnce([{ id: 'app1', expenseRequestId: 'er1', collectionDispositionLineId: 'line1', amount: APPLIED, currency: 'TRY', reimbursementScope: 'CLIENT_FRONTED' }])
      .mockResolvedValueOnce([]);
    const writer = { write: jest.fn()
      .mockResolvedValueOnce({ ok: true, output: { status: 'CREATED', journalEntryId: 'journal-line1-reversal', idempotencyKey: 'k1', sourceVersion: 'sv1', lineCount: 2 } })
      .mockResolvedValueOnce({ ok: false, errors: [{ code: 'WRITER_DOWN' }] }) };
    await expect(svc(prisma, writer).reverseFromPaymentReversed({ collectionId: 'col1' }, 'case1', CTX)).rejects.toThrow(/Expense application journal write failed/);
    expect(prisma.collectionDispositionExpenseApplication.create).toHaveBeenCalled();
  });
  it('FAZ-1b: POSTED reverse idempotent â€” APPLY zaten REVERSAL\'lÄ± ise yeni REVERSAL yazÄ±lmaz', async () => {
    const prisma = buildPrisma(disposition());
    prisma.collectionDispositionExpenseApplication.findMany = jest
      .fn()
      .mockResolvedValueOnce([{ id: 'app1', expenseRequestId: 'er1', collectionDispositionLineId: 'line1', amount: APPLIED, currency: 'TRY', reimbursementScope: 'CLIENT_FRONTED' }]) // APPLY
      .mockResolvedValueOnce([{ reversesApplicationId: 'app1' }]); // zaten reverse edilmiÅŸ â†’ skip
    await svc(prisma).reverseFromPaymentReversed({ collectionId: 'col1' }, 'case1', CTX);
    expect(prisma.collectionDispositionExpenseApplication.create).not.toHaveBeenCalled();
  });

  it('wrong caseId â†’ fail-closed throw, mutasyon YOK', async () => {
    const prisma = buildPrisma(disposition({ status: 'HELD_PENDING_DISTRIBUTION' }));
    await expect(
      svc(prisma).reverseFromPaymentReversed({ collectionId: 'col1' }, 'BASKA_CASE', CTX),
    ).rejects.toThrow(/case mismatch/);
    expect(prisma.collectionDisposition.update).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expectNoForbiddenFinancialMutation(prisma);
  });

  it('bilinmeyen status â†’ handled skip (success), mutasyon YOK', async () => {
    const prisma = buildPrisma(disposition({ status: 'FUTURE_STATUS' }));
    const res = await svc(prisma).reverseFromPaymentReversed({ collectionId: 'col1' }, 'case1', CTX);

    expect(res.outcome).toBe('skip-unsupported-status');
    expect(prisma.collectionDisposition.update).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expectNoForbiddenFinancialMutation(prisma);
  });
});
