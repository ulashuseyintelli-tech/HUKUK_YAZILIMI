/**
 * G3a — SummaryEngineService.allocatePaymentToLedgerInTx unit testleri.
 *
 * tx-aware kanonik ledger yazımı:
 *  - LEDGER_DISABLED → yazma yok
 *  - NO_CLAIM_ITEMS (S5(i)) → ledger YAZILMAZ, diagnostic döner
 *  - ClaimItem var → LedgerEntry+LedgerAllocation + collectedAmount güncelle
 */

import { withCoveredInterest } from '../../../../test/interest-claim-seeds';
import { SummaryEngineService } from '../summary-engine.service';
import { TBK100AllocatorService } from '../../interest-engine/allocation/tbk100-allocator.service';

function buildService(opts: { enabled?: boolean; allocator?: any } = {}) {
  const svc = withCoveredInterest(new SummaryEngineService({} as any, opts.allocator));
  // onModuleInit/YAML'a bağımlı olmadan kuralları doğrudan ver.
  (svc as any).rules = {
    ledger_allocation: { enabled: opts.enabled ?? true },
    policies: { allocation_order: ['FEE', 'INTEREST', 'PRINCIPAL'] },
  };
  return svc;
}

function mockTx(
  claimItems: any[],
  options: {
    persistedAllocationTransform?: (row: any) => any;
    existingLedgerAllocations?: Array<{ claimItemId: string; amount: number }>;
  } = {},
) {
  const mutableClaimItems = claimItems.map((item) => ({ ...item }));
  const persistedAllocations = [...(options.existingLedgerAllocations ?? [])];
  return {
    case: { findFirst: jest.fn(async () => ({ id: 'c1', currency: 'TRY', claimItems: mutableClaimItems })) },
    ledgerEntry: {
      findMany: async () => [],
      create: jest.fn(async ({ data }: any) => {
        const rows = (data.allocations?.create ?? []).map(
          (row: any) => options.persistedAllocationTransform?.(row) ?? row,
        );
        persistedAllocations.push(
          ...rows.map((row: any) => ({
            claimItemId: row.claimItemId,
            amount: row.amount,
          })),
        );
        return { id: 'le1', currency: data.currency, allocations: rows };
      }),
    },
    ledgerAllocation: {
      findMany: jest.fn(async () => persistedAllocations),
    },
    // Seçimlik sorumluluk: etkin seçim yok → mahsup kapsamı mevcut kuralla çözülür.
    claimItemLiabilitySet: { findMany: jest.fn(async () => []) },
    claimItem: {
      update: jest.fn(async ({ where, data }: any) => {
        const item = mutableClaimItems.find((candidate) => candidate.id === where.id);
        if (item && data.collectedAmount?.increment !== undefined) {
          item.collectedAmount =
            Number(item.collectedAmount ?? 0) + Number(data.collectedAmount.increment);
        }
        return item ?? {};
      }),
      findMany: jest.fn(async () =>
        mutableClaimItems.map((item) => ({
          id: item.id,
          collectedAmount: item.collectedAmount,
        })),
      ),
    },
  } as any;
}

const sumAmounts = (rows: Array<{ amount: number }>) =>
  rows.reduce((sum, row) => sum + Number(row.amount), 0);

describe('SummaryEngineService.allocatePaymentToLedgerInTx (G3a)', () => {
  it('LEDGER_DISABLED → hiçbir yazma/okuma yapmaz', async () => {
    const svc = buildService({ enabled: false });
    const tx = mockTx([]);
    const r = await svc.allocatePaymentToLedgerInTx(tx, 't1', 'c1', 1000, { collectionId: 'col1' });
    expect(r.allocated).toBe(false);
    expect(r.reason).toBe('LEDGER_DISABLED');
    expect(tx.case.findFirst).not.toHaveBeenCalled();
    expect(tx.ledgerEntry.create).not.toHaveBeenCalled();
  });

  it('NO_CLAIM_ITEMS (S5(i)) → ledger YAZILMAZ, diagnostic döner', async () => {
    const svc = buildService({ enabled: true });
    const tx = mockTx([]); // ACTIVE ClaimItem yok
    const r = await svc.allocatePaymentToLedgerInTx(tx, 't1', 'c1', 1000, { collectionId: 'col1' });
    expect(r.allocated).toBe(false);
    expect(r.reason).toBe('NO_CLAIM_ITEMS');
    expect(r.ledgerEntry).toBeNull();
    expect(tx.ledgerEntry.create).not.toHaveBeenCalled();
    expect(tx.claimItem.update).not.toHaveBeenCalled();
  });

  it('ClaimItem var → LedgerEntry+allocation yazılır, collectedAmount güncellenir', async () => {
    const allocator = {
      allocate: (amount: number) => ({ allocations: [{ category: 'PRINCIPAL', amountAllocated: amount }] }),
    };
    const svc = buildService({ enabled: true, allocator });
    const tx = mockTx([{ id: 'ci1', itemType: 'PRINCIPAL', demandedAmount: 1000, collectedAmount: 0, amount: 1000 }]);

    const r = await svc.allocatePaymentToLedgerInTx(tx, 't1', 'c1', 1000, { collectionId: 'col1' });

    expect(r.allocated).toBe(true);
    expect(tx.ledgerEntry.create).toHaveBeenCalledTimes(1);
    const data = (tx.ledgerEntry.create as jest.Mock).mock.calls[0][0].data;
    expect(data.entryType).toBe('PAYMENT');
    expect(data.collectionId).toBe('col1');
    expect(data.allocations.create[0].claimItemId).toBe('ci1');
    expect(data.allocations.create[0].amount).toBe(1000);
    expect(tx.claimItem.update).toHaveBeenCalledWith({
      where: { id: 'ci1' },
      data: { collectedAmount: { increment: 1000 } },
    });
    expect(r.authorityEvidence).toMatchObject({
      allocatorMode: 'TBK100',
      runtimePersisted: { classification: 'EQUALITY' },
      ledgerCollectedAmount: { classification: 'EQUALITY' },
    });
  });

  it('kısmi ödeme → yalnız allocate edilen tutar kadar LedgerAllocation ve collectedAmount increment üretir', async () => {
    const svc = buildService({ enabled: true, allocator: new TBK100AllocatorService() });
    const tx = mockTx([
      {
        id: 'ci-principal',
        itemType: 'PRINCIPAL',
        demandedAmount: 1000,
        collectedAmount: 0,
        amount: 1000,
      },
    ]);

    const r = await svc.allocatePaymentToLedgerInTx(tx, 'tenant-1', 'case-partial', 400, {
      collectionId: 'col-partial',
    });

    expect(r.allocated).toBe(true);
    expect(tx.case.findFirst).toHaveBeenCalledWith({
      where: { id: 'case-partial', tenantId: 'tenant-1' },
      include: {
        claimItems: {
          where: { status: 'ACTIVE' },
          orderBy: { sortOrder: 'asc' },
        },
      },
    });

    const data = (tx.ledgerEntry.create as jest.Mock).mock.calls[0][0].data;
    expect(data).toMatchObject({
      tenantId: 'tenant-1',
      caseId: 'case-partial',
      collectionId: 'col-partial',
      entryType: 'PAYMENT',
      amount: 400,
    });
    expect(data.allocations.create).toEqual([
      { claimItemId: 'ci-principal', amount: 400, allocationOrder: 1 },
    ]);
    expect(sumAmounts(data.allocations.create)).toBe(400);
    expect(tx.claimItem.update).toHaveBeenCalledTimes(1);
    expect(tx.claimItem.update).toHaveBeenCalledWith({
      where: { id: 'ci-principal' },
      data: { collectedAmount: { increment: 400 } },
    });
  });

  it('multi ClaimItem → TBK100 sırası ile per-ClaimItem increment üretir', async () => {
    const svc = buildService({ enabled: true, allocator: new TBK100AllocatorService() });
    const tx = mockTx([
      { id: 'ci-fee', itemType: 'FEE', demandedAmount: 100, collectedAmount: 0, amount: 100 },
      { id: 'ci-attorney', itemType: 'ATTORNEY_FEE', demandedAmount: 200, collectedAmount: 0, amount: 200 },
      { id: 'ci-interest', itemType: 'INTEREST', demandedAmount: 300, collectedAmount: 0, amount: 300 },
      { id: 'ci-principal', itemType: 'PRINCIPAL', demandedAmount: 1000, collectedAmount: 0, amount: 1000 },
    ]);

    const r = await svc.allocatePaymentToLedgerInTx(tx, 'tenant-1', 'case-matrix', 750, {
      collectionId: 'col-matrix',
    });

    expect(r.allocated).toBe(true);
    const data = (tx.ledgerEntry.create as jest.Mock).mock.calls[0][0].data;
    expect(data).toMatchObject({
      tenantId: 'tenant-1',
      caseId: 'case-matrix',
      collectionId: 'col-matrix',
      entryType: 'PAYMENT',
      amount: 750,
    });
    expect(data.allocations.create).toEqual([
      { claimItemId: 'ci-fee', amount: 100, allocationOrder: 1 },
      { claimItemId: 'ci-attorney', amount: 200, allocationOrder: 2 },
      { claimItemId: 'ci-interest', amount: 300, allocationOrder: 3 },
      { claimItemId: 'ci-principal', amount: 150, allocationOrder: 4 },
    ]);
    expect(sumAmounts(data.allocations.create)).toBe(750);
    expect(tx.claimItem.update).toHaveBeenNthCalledWith(1, {
      where: { id: 'ci-fee' },
      data: { collectedAmount: { increment: 100 } },
    });
    expect(tx.claimItem.update).toHaveBeenNthCalledWith(2, {
      where: { id: 'ci-attorney' },
      data: { collectedAmount: { increment: 200 } },
    });
    expect(tx.claimItem.update).toHaveBeenNthCalledWith(3, {
      where: { id: 'ci-interest' },
      data: { collectedAmount: { increment: 300 } },
    });
    expect(tx.claimItem.update).toHaveBeenNthCalledWith(4, {
      where: { id: 'ci-principal' },
      data: { collectedAmount: { increment: 150 } },
    });
  });

  it('persisted LedgerAllocation runtime sonucundan saparsa write-time drift ile fail-closed kalır', async () => {
    const svc = buildService({ enabled: true, allocator: new TBK100AllocatorService() });
    const tx = mockTx(
      [{ id: 'ci1', itemType: 'PRINCIPAL', demandedAmount: 1000, collectedAmount: 0, amount: 1000 }],
      {
        persistedAllocationTransform: (row) => ({ ...row, amount: row.amount - 0.01 }),
      },
    );

    await expect(
      svc.allocatePaymentToLedgerInTx(tx, 't1', 'c1', 1000, { collectionId: 'col-drift' }),
    ).rejects.toMatchObject({
      code: 'ALLOCATION_DRIFT_DETECTED',
      boundary: 'RUNTIME_ALLOCATION_TO_PERSISTED_LEDGER_ALLOCATION',
    });
    expect(tx.claimItem.update).not.toHaveBeenCalled();
  });

  it('LedgerAllocation ile collectedAmount geçmişten drift ise yeni financial write fail-closed kalır', async () => {
    const svc = buildService({ enabled: true, allocator: new TBK100AllocatorService() });
    const tx = mockTx(
      [{ id: 'ci1', itemType: 'PRINCIPAL', demandedAmount: 1000, collectedAmount: 0, amount: 1000 }],
      {
        existingLedgerAllocations: [{ claimItemId: 'ci1', amount: 100 }],
      },
    );

    await expect(
      svc.allocatePaymentToLedgerInTx(tx, 't1', 'c1', 100, { collectionId: 'col-cache-drift' }),
    ).rejects.toMatchObject({
      code: 'ALLOCATION_DRIFT_DETECTED',
      boundary: 'LEDGER_ALLOCATION_TO_CLAIM_ITEM_COLLECTED_AMOUNT',
    });
  });

  it('legacy allocator activation sessiz kalmaz ve explicit diagnostic üretir', async () => {
    const svc = buildService({ enabled: true });
    const tx = mockTx([
      { id: 'ci1', itemType: 'PRINCIPAL', demandedAmount: 100, collectedAmount: 0, amount: 100 },
    ]);

    const result = await svc.allocatePaymentToLedgerInTx(
      tx,
      't1',
      'c1',
      100,
      { collectionId: 'col-legacy' },
    );

    expect(result.authorityEvidence.allocatorMode).toBe('LEGACY');
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: 'LEGACY_ALLOCATOR_ACTIVE',
      reason: 'LEGACY_ALLOCATOR_FALLBACK',
    }));
  });
});

/**
 * Seçim bağı (paylı / tutarla sınırlı) olmayan dosyada mahsup edilemeyen kalan tutar kalıcı kayda alınamaz
 * (PaymentDesignation, COL/OD-19 açık): `refuseUnreconcilableRemainder` iken defter YAZILMADAN durulur; önizleme aynı
 * planı salt okuma ile kullanır.
 */
describe('SummaryEngineService — kalıcı kaydı olmayan kalan tutar (refuseUnreconcilableRemainder / planPaymentAllocation)', () => {
  // Gerçek dağıtıcı gibi borcu aşan tutarı mahsup etmez (yalnız borç kadar dağıtır).
  const cappedAllocator = {
    allocate: (amount: number, debt: any) => ({
      allocations: [{ category: 'PRINCIPAL', amountAllocated: Math.min(amount, debt.principal) }],
    }),
  };
  const item = [{ id: 'ci1', itemType: 'PRINCIPAL', demandedAmount: 1000, collectedAmount: 0, amount: 1000 }];

  it('bayrak açık + aşan tutar → defter YAZILMAZ; mahsup edilebilen ve kalan tutar bildirilir', async () => {
    const svc = buildService({ enabled: true, allocator: cappedAllocator });
    const tx = mockTx(item);

    const r = await svc.allocatePaymentToLedgerInTx(tx, 't1', 'c1', 1200, { collectionId: 'col1', refuseUnreconcilableRemainder: true });

    expect(r).toMatchObject({
      allocated: false,
      reason: 'UNRECONCILED_REMAINDER',
      ledgerEntry: null,
      unreconciled: { plannedAllocatedAmount: 1000, excessAmount: 200 },
    });
    expect(tx.ledgerEntry.create).not.toHaveBeenCalled();
    expect(tx.claimItem.update).not.toHaveBeenCalled();
  });

  it('bayrak açık + ödeme tam sığıyor → mevcut davranış: defter yazılır, kalem tahsil tutarı artar', async () => {
    const svc = buildService({ enabled: true, allocator: cappedAllocator });
    const tx = mockTx(item);

    const r = await svc.allocatePaymentToLedgerInTx(tx, 't1', 'c1', 1000, { collectionId: 'col1', refuseUnreconcilableRemainder: true });

    expect(r.allocated).toBe(true);
    expect(tx.ledgerEntry.create).toHaveBeenCalledTimes(1);
    expect(tx.claimItem.update).toHaveBeenCalledWith({ where: { id: 'ci1' }, data: { collectedAmount: { increment: 1000 } } });
  });

  it('bayrak yok (dosya düzeyi ödeme) + aşan tutar → mevcut davranış korunur: defter yazılır, aşan tutar çağıranın fazla ödeme kuralına kalır', async () => {
    const svc = buildService({ enabled: true, allocator: cappedAllocator });
    const tx = mockTx(item);

    const r = await svc.allocatePaymentToLedgerInTx(tx, 't1', 'c1', 1200, { collectionId: 'col1' });

    expect(r.allocated).toBe(true);
    expect(r.reason).toBeUndefined();
    expect(sumAmounts((tx.ledgerEntry.create as jest.Mock).mock.calls[0][0].data.allocations.create)).toBe(1000);
  });

  it('planPaymentAllocation SALT OKUMA: aynı plan, hiçbir yazma yok', async () => {
    const svc = buildService({ enabled: true, allocator: cappedAllocator });
    const tx = mockTx(item);

    const plan = await svc.planPaymentAllocation(tx, 't1', 'c1', 1200);

    expect(plan).toEqual({
      ledgerAllocationEnabled: true,
      hasClaimItems: true,
      selectionBound: false,
      plannedAllocatedAmount: 1000,
      excessAmount: 200,
      excludedOutstanding: 0,
    });
    expect(tx.ledgerEntry.create).not.toHaveBeenCalled();
    expect(tx.claimItem.update).not.toHaveBeenCalled();
  });

  it('planPaymentAllocation: kalem yok ya da defter mahsubu kapalı → engel üretmeyen boş plan', async () => {
    const noItems = await buildService({ enabled: true, allocator: cappedAllocator }).planPaymentAllocation(mockTx([]), 't1', 'c1', 500);
    expect(noItems).toMatchObject({ ledgerAllocationEnabled: true, hasClaimItems: false, excessAmount: 0 });
    const disabled = await buildService({ enabled: false }).planPaymentAllocation(mockTx(item), 't1', 'c1', 500);
    expect(disabled).toMatchObject({ ledgerAllocationEnabled: false, hasClaimItems: false, excessAmount: 0 });
  });
});
