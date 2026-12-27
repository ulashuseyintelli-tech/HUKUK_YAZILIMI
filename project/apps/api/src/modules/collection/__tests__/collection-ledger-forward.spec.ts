/**
 * G3a — CollectionService.create ledger forward write wiring testleri.
 *
 *  - ClaimItem varsa: allocatePaymentToLedgerInTx ÇAĞRILIR; Collection+event korunur;
 *    CollectionAllocation (autoAllocate) compat olarak çağrılmaya devam eder (S2).
 *  - ClaimItem yoksa (NO_CLAIM_ITEMS): diagnostic warn; akış KIRILMAZ; THROW yok.
 *  - summaryEngine enjekte değilse: warn; akış KIRILMAZ.
 */

import { CollectionService } from '../collection.service';
import { withFakeFinance } from '../../../../test/finance-access-tx';
import { CollectionChannel, CollectionSource, CollectionType } from '../dto/collection.dto';
import { BadRequestException } from '@nestjs/common';

function setup(opts: { summaryEngine?: any; caseRecord?: any; lockedDup?: any; preExisting?: any; journalWriter?: any } = {}) {
  const tx: any = {
    case: {
      findFirst: jest.fn(async () => opts.caseRecord ?? ({ id: 'c1', caseStatus: 'DERDEST', currency: 'TRY' })),
    },
    // Seçimlik sorumluluk: etkin seçim yok → mahsup kapsamı mevcut kuralla çözülür.
    claimItemLiabilitySet: { findMany: jest.fn(async () => []) },
    claimItem: {
      findMany: jest.fn(async () => opts.caseRecord?.claimItems ?? []),
    },
    // P0-1: idempotency race re-check (lock altında) → varsayılan null (mevcut kayıt yok).
    collection: {
      create: jest.fn(async ({ data }: any) => ({
        id: 'col1',
        tenantId: data.tenantId,
        caseId: data.caseId,
        caseDebtorId: data.caseDebtorId ?? null,
        amount: data.amount,
        currency: data.currency,
        date: data.date,
        valueDate: data.valueDate ?? null,
        status: 'CONFIRMED',
        confirmedAt: data.confirmedAt,
        createdAt: new Date('2026-01-01T00:00:01.000Z'),
      })),
      findFirst: jest.fn(),
      findUnique: jest.fn(async () => opts.lockedDup ?? null),
    },
    collectionAllocation: {
      create: jest.fn(),
      findMany: jest.fn(async () => [
        { allocationType: 'PRINCIPAL', amount: 1000 },
      ]),
    },
    ledgerAllocation: {
      findMany: jest.fn(async () => [
        {
          amount: 1000,
          claimItem: { itemType: 'PRINCIPAL', metadata: null },
        },
      ]),
    },
    collectionOverpayment: { create: jest.fn(async () => ({ id: 'overpayment-1' })) },
    collectionAllocationHold: { create: jest.fn(async () => ({ id: 'hold-1' })) },
    auditLog: { create: jest.fn() },
    // P0-1: advisory xact lock — mock no-op.
    $executeRaw: jest.fn(async () => 0),
  };
  withFakeFinance(tx, { tenantId: 't1', views: { u1: ['cl1'] } }, [{ id: 'c1', tenantId: 't1', clientId: 'cl1' }]);
  const prisma: any = {
    $transaction: jest.fn(async (fn: any) => fn(tx)),
    // P0-1: idempotent fast-path (tx öncesi) → varsayılan null (pre-existing yok).
    collection: {
      findFirst: jest.fn(async () => ({ id: 'col1', allocations: [] })),
      findUnique: jest.fn(async () => opts.preExisting ?? null),
    },
  };
  const domainEvent: any = { appendInTransaction: jest.fn(async () => ({})) };
  const caseDebtorLifecycleGuard: any = { assertActiveByCaseDebtorId: jest.fn() };

  const journalWriter = opts.journalWriter ?? { write: jest.fn(async () => ({ ok: true, output: { status: 'CREATED', journalEntryId: 'journal-collection-recorded' } })) };
  const svc = new CollectionService(prisma, domainEvent, caseDebtorLifecycleGuard, opts.summaryEngine, journalWriter);
  // CollectionAllocation iç detayını bypass et; çağrıldığını assert edeceğiz (S2 compat).
  const autoSpy = jest.spyOn(svc as any, 'autoAllocateInTx').mockResolvedValue(undefined);
  const warnSpy = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);
  return { svc, prisma, tx, domainEvent, autoSpy, warnSpy, caseDebtorLifecycleGuard, journalWriter };
}

const dto = { caseId: 'c1', idempotencyKey: 'idem-fixed-1', amount: 1000, date: '2026-01-01', type: CollectionType.CASH } as any;

describe('CollectionService.create — G3a ledger forward write', () => {
  it('caseDebtorId varsa active guard ile create devam eder', async () => {
    const { svc, tx, caseDebtorLifecycleGuard } = setup();

    await svc.create('t1', { ...dto, caseDebtorId: 'cd-active' }, 'u1');

    expect(caseDebtorLifecycleGuard.assertActiveByCaseDebtorId).toHaveBeenCalledWith(
      't1',
      'cd-active',
      expect.objectContaining({ expectedCaseId: 'c1', prisma: tx }),
    );
    expect(tx.collection.create).toHaveBeenCalled();
  });

  it('passive caseDebtorId create akışını collection/event yazmadan bloklar', async () => {
    const { svc, tx, domainEvent, caseDebtorLifecycleGuard } = setup();
    caseDebtorLifecycleGuard.assertActiveByCaseDebtorId.mockRejectedValueOnce(
      new BadRequestException('Pasif dosya borçlusu yeni operasyon hedefi olamaz.')
    );

    await expect(
      svc.create('t1', { ...dto, caseDebtorId: 'cd-passive' }, 'u1')
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(tx.collection.create).not.toHaveBeenCalled();
    expect(domainEvent.appendInTransaction).not.toHaveBeenCalled();
  });

  it('caseDebtorId yoksa lifecycle guard çağrılmaz ve create değişmeden devam eder', async () => {
    const { svc, tx, caseDebtorLifecycleGuard } = setup();

    await svc.create('t1', dto, 'u1');

    expect(caseDebtorLifecycleGuard.assertActiveByCaseDebtorId).not.toHaveBeenCalled();
    expect(tx.collection.create).toHaveBeenCalled();
  });

  it('recorded journal write aynı transaction içinde Collection create sonrası çalışır', async () => {
    const { svc, journalWriter, domainEvent } = setup();

    await svc.create('t1', dto, 'u1');

    expect(journalWriter.write).toHaveBeenCalledWith(
      expect.objectContaining({
        draft: expect.objectContaining({
          entryType: 'COLLECTION_CASH_RECEIPT_RECORDED',
          sourceType: 'COLLECTION',
          sourceId: 'col1',
          sourceAction: 'recorded',
          caseId: 'c1',
          currency: 'TRY',
          lines: expect.arrayContaining([
            expect.objectContaining({ accountCode: 'CASH_CLEARING', direction: 'DEBIT', collectionId: 'col1' }),
            expect.objectContaining({ accountCode: 'CASE_COLLECTION_CLEARING', direction: 'CREDIT', collectionId: 'col1' }),
          ]),
        }),
      }),
      expect.objectContaining({ collection: expect.any(Object) }),
    );
    expect(domainEvent.appendInTransaction).toHaveBeenCalled();
  });

  it('recorded journal writer failure create akışını fail-closed durdurur', async () => {
    const journalWriter = { write: jest.fn(async () => ({ ok: false, errors: [{ code: 'DB_WRITE_FAILED' }] })) };
    const { svc, tx, domainEvent, autoSpy } = setup({ journalWriter });

    await expect(svc.create('t1', dto, 'u1')).rejects.toThrow('Collection recorded journal write failed');

    expect(tx.collection.create).toHaveBeenCalled();
    expect(domainEvent.appendInTransaction).not.toHaveBeenCalled();
    expect(autoSpy).not.toHaveBeenCalled();
  });

  it('recorded journal writer replay sonucu duplicate/idempotent davranışı bozmaz', async () => {
    const journalWriter = { write: jest.fn(async () => ({ ok: true, output: { status: 'REPLAYED', journalEntryId: 'journal-existing' } })) };
    const { svc, domainEvent } = setup({ journalWriter });

    await svc.create('t1', dto, 'u1');

    expect(journalWriter.write).toHaveBeenCalledTimes(1);
    expect(domainEvent.appendInTransaction).toHaveBeenCalled();
  });
  it('tenant doğrulamasından sonra canonical same-case allocation lock alır', async () => {
    const { svc, tx } = setup();

    await svc.create('t1', dto, 'u1');

    const lockCallIndex = tx.$executeRaw.mock.calls.findIndex(([query]: any[]) =>
      Array.isArray(query) && query.join('?').includes('COL-LOCK-001: canonical allocation lock'),
    );
    const lockCall = tx.$executeRaw.mock.calls[lockCallIndex];
    const lockCallOrder = tx.$executeRaw.mock.invocationCallOrder[lockCallIndex];
    expect(lockCall).toBeDefined();
    expect(lockCall![0].join('?')).toContain('pg_advisory_xact_lock(hashtextextended(?, 0))');
    expect(lockCall![1]).toBe('c1');
    expect(tx.case.findFirst.mock.invocationCallOrder[0])
      .toBeLessThan(lockCallOrder);
    expect(lockCallOrder)
      .toBeLessThan(tx.collection.create.mock.invocationCallOrder[0]);
  });
  it('ClaimItem varsa: ledger çağrılır + Collection/event korunur + CollectionAllocation compat', async () => {
    const summaryEngine = {
      allocatePaymentToLedgerInTx: jest.fn(async () => ({
        allocated: true,
        ledgerEntry: { id: 'le1' },
        allocations: [{ amount: 1000 }],
      })),
    };
    const { svc, tx, domainEvent, autoSpy, warnSpy } = setup({ summaryEngine });

    await svc.create('t1', dto, 'u1');

    expect(summaryEngine.allocatePaymentToLedgerInTx).toHaveBeenCalledTimes(1);
    expect(summaryEngine.allocatePaymentToLedgerInTx).toHaveBeenCalledWith(
      tx,
      't1',
      'c1',
      1000,
      expect.objectContaining({ sourceType: undefined, collectionId: 'col1' }),
    );
    expect(tx.collection.create).toHaveBeenCalled();
    expect(domainEvent.appendInTransaction).toHaveBeenCalled();
    expect(
      domainEvent.appendInTransaction.mock.calls.some(([, event]: any[]) => event.header.eventType === 'OVERPAYMENT_RECORDED'),
    ).toBe(false);
    expect(tx.collectionOverpayment.create).not.toHaveBeenCalled();
    expect(autoSpy).toHaveBeenCalled(); // S2 compat korunur
    expect(tx.ledgerAllocation.findMany).toHaveBeenCalled();
    expect(tx.collectionAllocation.findMany).toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('not ledger-allocated'));
  });

  it('CollectionAllocation projection drift explicit diagnostic üretir fakat legal authority/write sonucunu değiştirmez', async () => {
    const summaryEngine = {
      allocatePaymentToLedgerInTx: jest.fn(async () => ({
        allocated: true,
        ledgerEntry: { id: 'le-drift', tenantId: 't1', caseId: 'c1', currency: 'TRY' },
        allocations: [{ amount: 1000 }],
      })),
    };
    const { svc, tx, warnSpy } = setup({ summaryEngine });
    tx.ledgerAllocation.findMany.mockResolvedValueOnce([
      {
        amount: 1000,
        claimItem: { itemType: 'INTEREST', metadata: null },
      },
    ]);
    tx.collectionAllocation.findMany.mockResolvedValueOnce([
      { allocationType: 'PRINCIPAL', amount: 1000 },
    ]);

    await expect(svc.create('t1', dto, 'u1')).resolves.toBeDefined();

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('"code":"COLLECTION_ALLOCATION_PROJECTION_DIAGNOSTIC"'),
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('"classification":"FAIL_CLOSED_DRIFT"'),
    );
    expect(tx.collection.create).toHaveBeenCalledTimes(1);
  });

  it('PAYMENT_RECEIVED payload kontratı client/disposition/accounting alanları olmadan korunur', async () => {
    const { svc, domainEvent } = setup();

    await svc.create('t1', { ...dto, amount: 1234, currency: 'TRY', description: 'dekont', receiptNo: 'R-1' }, 'u1');

    const paymentCall = domainEvent.appendInTransaction.mock.calls.find(
      ([, event]: any[]) => event.header.eventType === 'PAYMENT_RECEIVED',
    );
    expect(paymentCall).toBeDefined();
    const paymentEvent = paymentCall![1];

    expect(paymentEvent.header).toMatchObject({
      aggregateType: 'Case',
      aggregateId: 'c1',
      eventType: 'PAYMENT_RECEIVED',
      tenantId: 't1',
    });
    expect(paymentEvent.payload).toMatchObject({
      collectionId: 'col1',
      amount: 1234,
      currency: 'TRY',
      description: 'dekont',
      receiptNo: 'R-1',
    });
    expect(paymentEvent.payload.clientId).toBeUndefined();
    expect(paymentEvent.payload.allocationBreakdown).toBeUndefined();
    expect(paymentEvent.payload.collectionDispositionId).toBeUndefined();
    expect(paymentEvent.payload.clientStatementId).toBeUndefined();
    expect(paymentEvent.payload.balanceLedgerId).toBeUndefined();
    expect(paymentEvent.payload.payoutId).toBeUndefined();
  });
  it('overpayment varsa CollectionOverpayment HELD projection ve event yazar', async () => {
    const summaryEngine = {
      allocatePaymentToLedgerInTx: jest.fn(async () => ({
        allocated: true,
        ledgerEntry: { id: 'le-overpay', tenantId: 't1', caseId: 'c1', currency: 'TRY' },
        allocations: [{ amount: 700 }, { amount: 300 }],
        diagnostics: [],
        excludedOutstanding: 0,
        unsafeForOverpayment: false,
      })),
    };
    const { svc, tx, domainEvent } = setup({ summaryEngine });

    await svc.create('t1', { ...dto, amount: 1200, currency: 'TRY' }, 'u1');

    expect(tx.collectionOverpayment.create).toHaveBeenCalledWith({
      data: {
        tenantId: 't1',
        caseId: 'c1',
        collectionId: 'col1',
        sourceLedgerEntryId: 'le-overpay',
        amount: 200,
        remainingAmount: 200,
        currency: 'TRY',
        status: 'HELD',
        createdById: 'u1',
        metadata: {
          collectionAmount: 1200,
          allocatedAmount: 1000,
        },
      },
    });

    expect(domainEvent.appendInTransaction).toHaveBeenCalledTimes(2);
    const paymentEvent = domainEvent.appendInTransaction.mock.calls[0][1];
    const overpaymentEvent = domainEvent.appendInTransaction.mock.calls[1][1];
    expect(paymentEvent.header.eventType).toBe('PAYMENT_RECEIVED');
    expect(overpaymentEvent.header).toMatchObject({
      aggregateType: 'Case',
      aggregateId: 'c1',
      eventType: 'OVERPAYMENT_RECORDED',
      occurredAtConfidence: 'SYSTEM_VERIFIED',
      tenantId: 't1',
      causedBy: paymentEvent.header.eventId,
    });
    expect(overpaymentEvent.header.actor).toMatchObject({
      type: 'SYSTEM',
      reason: 'COLLECTION_OVERPAYMENT_PROJECTION',
    });
    expect(overpaymentEvent.payload).toMatchObject({
      collectionId: 'col1',
      sourceLedgerEntryId: 'le-overpay',
      amount: 200,
      remainingAmount: 200,
      currency: 'TRY',
      collectionAmount: 1200,
      allocatedAmount: 1000,
    });
  });

  it('ClaimItem yoksa: diagnostic warn, akış kırılmaz, THROW yok', async () => {
    const summaryEngine = {
      allocatePaymentToLedgerInTx: jest.fn(async () => ({
        allocated: false,
        reason: 'NO_CLAIM_ITEMS',
        ledgerEntry: null,
        allocations: [],
      })),
    };
    const { svc, tx, domainEvent, autoSpy, warnSpy } = setup({ summaryEngine });

    const res = await svc.create('t1', dto, 'u1');

    expect(res).toBeDefined();
    expect(tx.collection.create).toHaveBeenCalled();
    expect(domainEvent.appendInTransaction).toHaveBeenCalled();
    expect(
      domainEvent.appendInTransaction.mock.calls.some(([, event]: any[]) => event.header.eventType === 'OVERPAYMENT_RECORDED'),
    ).toBe(false);
    expect(tx.collectionOverpayment.create).not.toHaveBeenCalled();
    expect(autoSpy).toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('payment not ledger-allocated'));
  });

  it('summaryEngine enjekte değilse: warn, akış kırılmaz', async () => {
    const { svc, tx, warnSpy } = setup({ summaryEngine: undefined });

    await svc.create('t1', dto, 'u1');

    expect(tx.collection.create).toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('SummaryEngine not injected'));
  });
  it('excluded outstanding varsa overpayment projection yazmaz ve diagnostic event üretir', async () => {
    const summaryEngine = {
      allocatePaymentToLedgerInTx: jest.fn(async () => ({
        allocated: true,
        ledgerEntry: { id: 'le-unsafe', tenantId: 't1', caseId: 'c1', currency: 'TRY' },
        allocations: [{ amount: 1000 }],
        diagnostics: [
          {
            code: 'EXCLUDED_OUTSTANDING',
            reason: 'TAX_ITEM_WITHOUT_VALID_PARENT',
            claimItemId: 'tax1',
            itemType: 'TAX_KDV',
            amount: 100,
            message: 'TAX item has no valid taxParentCategory and was excluded from allocation.',
          },
        ],
        excludedOutstanding: 100,
        unsafeForOverpayment: true,
      })),
    };
    const { svc, tx, domainEvent, warnSpy } = setup({ summaryEngine });

    await svc.create('t1', { ...dto, amount: 1200, currency: 'TRY' }, 'u1');

    expect(tx.collectionOverpayment.create).not.toHaveBeenCalled();
    expect(domainEvent.appendInTransaction).toHaveBeenCalledTimes(2);
    const paymentEvent = domainEvent.appendInTransaction.mock.calls[0][1];
    const blockedEvent = domainEvent.appendInTransaction.mock.calls[1][1];
    expect(blockedEvent.header).toMatchObject({
      aggregateType: 'Case',
      aggregateId: 'c1',
      eventType: 'OVERPAYMENT_BLOCKED',
      occurredAtConfidence: 'SYSTEM_VERIFIED',
      tenantId: 't1',
      causedBy: paymentEvent.header.eventId,
    });
    expect(blockedEvent.payload).toMatchObject({
      collectionId: 'col1',
      sourceLedgerEntryId: 'le-unsafe',
      collectionAmount: 1200,
      allocatedAmount: 1000,
      attemptedOverpaymentAmount: 200,
      currency: 'TRY',
      unsafeForOverpayment: true,
      blockedReasons: [
        expect.objectContaining({
          reason: 'EXCLUDED_OUTSTANDING',
          details: expect.objectContaining({
            excludedOutstanding: 100,
            diagnostics: [expect.objectContaining({ claimItemId: 'tax1' })],
          }),
        }),
      ],
    });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('overpayment blocked'));
  });

  it('Collection/Case currency mismatch ilk finansal write öncesi fail-closed olur', async () => {
    const summaryEngine = { allocatePaymentToLedgerInTx: jest.fn() };
    const { svc, tx, domainEvent, autoSpy, journalWriter } = setup({ summaryEngine });

    await expect(
      svc.create('t1', { ...dto, amount: 1200, currency: 'USD' }, 'u1'),
    ).rejects.toMatchObject({
      response: expect.objectContaining({
        code: 'COLLECTION_CURRENCY_MISMATCH',
        collectionCurrency: 'USD',
        caseCurrency: 'TRY',
      }),
    });

    expect(tx.collection.create).not.toHaveBeenCalled();
    expect(journalWriter.write).not.toHaveBeenCalled();
    expect(domainEvent.appendInTransaction).not.toHaveBeenCalled();
    expect(summaryEngine.allocatePaymentToLedgerInTx).not.toHaveBeenCalled();
    expect(tx.collectionOverpayment.create).not.toHaveBeenCalled();
    expect(tx.collectionAllocation.create).not.toHaveBeenCalled();
    expect(tx.auditLog.create).not.toHaveBeenCalled();
    expect(autoSpy).not.toHaveBeenCalled();
  });

  it('aktif ClaimItem currency Case currency ile uyuşmazsa ilk write öncesi reddeder', async () => {
    const summaryEngine = { allocatePaymentToLedgerInTx: jest.fn() };
    const { svc, tx, domainEvent } = setup({
      summaryEngine,
      caseRecord: {
        id: 'c1',
        caseStatus: 'DERDEST',
        currency: 'TRY',
        claimItems: [{ currency: 'USD' }],
      },
    });

    await expect(
      svc.create('t1', { ...dto, currency: 'TRY' }, 'u1'),
    ).rejects.toMatchObject({
      response: expect.objectContaining({
        code: 'COLLECTION_CURRENCY_MISMATCH',
        allocationCurrencies: ['USD'],
      }),
    });

    expect(tx.collection.create).not.toHaveBeenCalled();
    expect(domainEvent.appendInTransaction).not.toHaveBeenCalled();
    expect(summaryEngine.allocatePaymentToLedgerInTx).not.toHaveBeenCalled();
  });

  it('aynı explicit non-TRY currency ile Collection admission devam eder', async () => {
    const { svc, tx, journalWriter } = setup({
      caseRecord: {
        id: 'c1',
        caseStatus: 'DERDEST',
        currency: 'USD',
        claimItems: [{ currency: 'USD' }],
      },
    });

    await svc.create('t1', { ...dto, currency: 'USD' }, 'u1');

    expect(tx.collection.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ currency: 'USD' }),
    }));
    expect(journalWriter.write).toHaveBeenCalledWith(
      expect.objectContaining({ draft: expect.objectContaining({ currency: 'USD' }) }),
      expect.any(Object),
    );
  });

  it('allocator farklı ledger currency döndürürse transaction fail-closed olur', async () => {
    const summaryEngine = {
      allocatePaymentToLedgerInTx: jest.fn(async () => ({
        allocated: true,
        ledgerEntry: { id: 'le-currency', tenantId: 't1', caseId: 'c1', currency: 'USD' },
        allocations: [{ amount: 1000 }],
      })),
    };
    const { svc, tx, domainEvent, autoSpy } = setup({ summaryEngine });

    await expect(
      svc.create('t1', { ...dto, currency: 'TRY' }, 'u1'),
    ).rejects.toMatchObject({
      response: expect.objectContaining({
        code: 'COLLECTION_CURRENCY_MISMATCH',
        collectionCurrency: 'TRY',
        caseCurrency: 'TRY',
        ledgerCurrency: 'USD',
      }),
    });

    expect(tx.collection.create).toHaveBeenCalledTimes(1);
    expect(domainEvent.appendInTransaction).toHaveBeenCalledTimes(1);
    expect(tx.collectionOverpayment.create).not.toHaveBeenCalled();
    expect(autoSpy).not.toHaveBeenCalled();
    expect(tx.auditLog.create).not.toHaveBeenCalled();
  });

  it('ledger tenant/case context mismatch varsa overpayment projection yazmaz', async () => {
    const summaryEngine = {
      allocatePaymentToLedgerInTx: jest.fn(async () => ({
        allocated: true,
        ledgerEntry: { id: 'le-cross', tenantId: 'other-tenant', caseId: 'c1', currency: 'TRY' },
        allocations: [{ amount: 1000 }],
        diagnostics: [],
        excludedOutstanding: 0,
        unsafeForOverpayment: false,
      })),
    };
    const { svc, tx, domainEvent } = setup({ summaryEngine });

    await svc.create('t1', { ...dto, amount: 1200, currency: 'TRY' }, 'u1');

    expect(tx.collectionOverpayment.create).not.toHaveBeenCalled();
    const blockedEvent = domainEvent.appendInTransaction.mock.calls[1][1];
    expect(blockedEvent.header.eventType).toBe('OVERPAYMENT_BLOCKED');
    expect(blockedEvent.payload.blockedReasons).toEqual([
      expect.objectContaining({
        reason: 'LEDGER_CONTEXT_MISMATCH',
        details: expect.objectContaining({
          collectionTenantId: 't1',
          ledgerTenantId: 'other-tenant',
        }),
      }),
    ]);
  });

  it('restricted/earmarked sinyal + kısmi mahsup dönen motor (savunma katmanı): işlem GERİ ALINIR; fazla ödeme ve tanı olayı yazılmaz', async () => {
    // Mahsup motoru normalde bu durumda defteri hiç yazmadan durur (UNRECONCILED_REMAINDER). Motor yine de kısmi mahsup
    // dönerse eski yola (PAYMENT + kısmi mahsup + yalnız OVERPAYMENT_BLOCKED tanısı) DÜŞÜLMEZ: kalan tutar kalıcı kayda
    // alınamadığı için işlem geri alınır (kısmi PAYMENT / mahsup bırakılmaz).
    const summaryEngine = {
      allocatePaymentToLedgerInTx: jest.fn(async () => ({
        allocated: true,
        ledgerEntry: { id: 'le-restricted', tenantId: 't1', caseId: 'c1', currency: 'TRY' },
        allocations: [{ amount: 1000 }],
        diagnostics: [],
        excludedOutstanding: 0,
        unsafeForOverpayment: false,
      })),
    };
    const { svc, tx, domainEvent } = setup({ summaryEngine });

    await expect(
      svc.create(
        't1',
        {
          ...dto,
          amount: 1200,
          currency: 'TRY',
          sourceType: CollectionSource.SALARY_SEIZURE,
          sourceId: 'salary-seizure-1',
          channel: CollectionChannel.HACIZ,
        },
        'u1',
      ),
    ).rejects.toMatchObject({
      response: expect.objectContaining({
        code: 'COLLECTION_RECONCILIATION_FAILED',
        collectionAmount: 1200,
        allocatedAmount: 1000,
        unreconciledAmount: 200,
        reasons: expect.arrayContaining(['RESTRICTED_PAYMENT_UNSUPPORTED']),
      }),
    });

    expect(tx.collectionOverpayment.create).not.toHaveBeenCalled();
    const eventTypes = domainEvent.appendInTransaction.mock.calls.map((call: any[]) => call[1].header.eventType);
    expect(eventTypes).not.toContain('OVERPAYMENT_BLOCKED');
  });
});

describe('CollectionService.create — seçim bağı olmayan kısıtlı ödemede kalıcı kaydı olmayan kalan tutar', () => {
  const unreconciled = (planned: number, excess: number) => ({
    allocated: false,
    reason: 'UNRECONCILED_REMAINDER',
    ledgerEntry: null,
    allocations: [],
    diagnostics: [],
    excludedOutstanding: 0,
    unsafeForOverpayment: false,
    unreconciled: { plannedAllocatedAmount: planned, excessAmount: excess },
  });
  const fitting = () => ({
    allocated: true,
    ledgerEntry: { id: 'le-fit', tenantId: 't1', caseId: 'c1', currency: 'TRY' },
    allocations: [{ amount: 1200 }],
    diagnostics: [],
    excludedOutstanding: 0,
    unsafeForOverpayment: false,
  });

  it('elle girilen, borçlu belirtilmiş ödeme: kesinleşmeden 409 ile reddedilir; bekletme / fazla ödeme / tanı olayı yazılmaz', async () => {
    const summaryEngine = { allocatePaymentToLedgerInTx: jest.fn(async () => unreconciled(1000, 200)) };
    const { svc, tx, domainEvent, autoSpy } = setup({ summaryEngine });

    await expect(
      svc.create('t1', { ...dto, amount: 1200, currency: 'TRY', caseDebtorId: 'cd-1' }, 'u1'),
    ).rejects.toMatchObject({
      response: expect.objectContaining({
        code: 'COLLECTION_DEBTOR_PAYMENT_EXCEEDS_ALLOCATABLE',
        collectionAmount: 1200,
        allocatableAmount: 1000,
        excessAmount: 200,
        reasons: expect.arrayContaining(['NO_SHARE_OR_CAP_SELECTION']),
      }),
    });

    expect(tx.collectionAllocationHold.create).not.toHaveBeenCalled();
    expect(tx.collectionOverpayment.create).not.toHaveBeenCalled();
    expect(autoSpy).not.toHaveBeenCalled();
    expect(domainEvent.appendInTransaction.mock.calls.map((call: any[]) => call[1].header.eventType)).not.toContain('OVERPAYMENT_BLOCKED');
  });

  it('motora kayıt anında bayrak verilir: borçlu belirtilmiş ya da haciz kaynaklı ödemede true; sinyalsiz (dosya düzeyi) ödemede false', async () => {
    const calls: any[] = [];
    const summaryEngine = {
      allocatePaymentToLedgerInTx: jest.fn(async (...args: any[]) => {
        calls.push(args[4]);
        return fitting();
      }),
    };
    await setup({ summaryEngine }).svc.create('t1', { ...dto, amount: 1200, currency: 'TRY', idempotencyKey: 'k-a', caseDebtorId: 'cd-1' }, 'u1');
    await setup({ summaryEngine }).svc.create('t1', { ...dto, amount: 1200, currency: 'TRY', idempotencyKey: 'k-b', channel: CollectionChannel.HACIZ }, 'u1');
    await setup({ summaryEngine }).svc.create('t1', { ...dto, amount: 1200, currency: 'TRY', idempotencyKey: 'k-c' }, 'u1');

    expect(calls.map((options) => options.refuseUnreconcilableRemainder)).toEqual([true, true, false]);
  });

  it.each([
    ['haciz kaynağı (maaş haczi)', { sourceType: CollectionSource.SALARY_SEIZURE, sourceId: 'sz-1', channel: CollectionChannel.HACIZ }],
    ['banka entegrasyonu (borçlu belirtilmiş)', { sourceType: CollectionSource.BANK_INTEGRATION, sourceId: 'bank-1', caseDebtorId: 'cd-1' }],
    ['üçüncü kişi (89 ihbarname)', { sourceType: CollectionSource.THIRD_PARTY, sourceId: 'tp-1', caseDebtorId: 'cd-1' }],
  ])('haricî kaynaklı gerçekleşmiş tahsilat (%s) reddedilmez: kaydedilir, TAMAMI mevcut bekletmeyle tutulur, deftere yazılmaz', async (_ad, extra) => {
    const summaryEngine = { allocatePaymentToLedgerInTx: jest.fn(async () => unreconciled(1000, 200)) };
    const { svc, tx, autoSpy } = setup({ summaryEngine });

    await svc.create('t1', { ...dto, amount: 1200, currency: 'TRY', ...extra }, 'u1');

    expect(tx.collectionAllocationHold.create).toHaveBeenCalledTimes(1);
    const hold = tx.collectionAllocationHold.create.mock.calls[0][0].data;
    expect(hold).toMatchObject({ amount: 1200, status: 'HELD', holdReason: 'ON_BEHALF_DEBTOR_NOT_LIABLE' });
    expect(hold.metadata.details).toMatchObject({
      reasonCode: 'PAYMENT_EXCEEDS_ALLOCATABLE',
      allocatableAmount: 1000,
      excessAmount: 200,
    });
    expect(tx.collectionOverpayment.create).not.toHaveBeenCalled();
    expect(autoSpy).not.toHaveBeenCalled();
  });
});
