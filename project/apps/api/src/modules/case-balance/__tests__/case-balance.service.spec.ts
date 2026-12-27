import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CaseBalanceService } from '../case-balance.service';
import { withFakeFinance } from '../../../../test/finance-access-tx';
import { withOwnerReads } from './owner-reads.fixture';

const D = (value: number | string) => new Prisma.Decimal(value);
const CREATED_AT = new Date('2026-06-30T09:10:11.000Z');

function buildHarness(options: { balance?: Prisma.Decimal } = {}) {
  const balance = {
    id: 'case-balance-1',
    tenantId: 'tenant-1',
    caseId: 'case-1',
    balance: options.balance ?? D(1000),
    currency: 'TRY',
    lowThreshold: D(500),
  };
  const tx = {
    balanceLedger: { create: jest.fn(), findUnique: jest.fn().mockResolvedValue(null) },
    caseBalance: { update: jest.fn(), updateMany: jest.fn().mockResolvedValue({count:1}), findUniqueOrThrow: jest.fn().mockResolvedValue({balance:D(960),lowThreshold:D(500)}) },
  };
  const prisma = {
    case: {
      // Gider yalnız müvekkili bağlı dosyada yazılır (R06b A4).
      findFirst: jest.fn().mockResolvedValue({ id: balance.caseId, clientId: 'client-1' }),
    },
    caseBalance: {
      findUnique: jest.fn().mockResolvedValue(balance),
      create: jest.fn().mockResolvedValue(balance),
    },
    $transaction: jest.fn().mockImplementation(async (callback: (txArg: any) => Promise<unknown>) => callback(tx)),
  };
  const journalWriter = {
    write: jest.fn().mockResolvedValue({
      ok: true,
      output: {
        status: 'CREATED',
        journalEntryId: 'journal-1',
        idempotencyKey: 'idem-1',
        sourceVersion: 'version-1',
        lineCount: 2,
      },
    }),
  };
  Object.assign(tx, { user: { findFirst: jest.fn().mockResolvedValue({role:'USER',lawyer:{tenantId:'tenant-1',isActive:true,lawyerRank:'PARTNER'},staffMember:null}) }, case: prisma.case, $executeRaw: jest.fn().mockResolvedValue(1) });
  Object.assign(tx.caseBalance, { findUnique: prisma.caseBalance.findUnique, create: prisma.caseBalance.create });
  withOwnerReads(tx);
  withFakeFinance(tx, { tenantId: 'tenant-1', views: { 'user-1': ['client-1'], 'user-2': ['client-1'] } }, [{ id: 'case-1', tenantId: 'tenant-1', clientId: 'client-1' }]);
  const service = new CaseBalanceService(prisma as never, journalWriter as never);

  return { balance, tx, prisma, journalWriter, service };
}

describe('CaseBalanceService ACCT-1D-1 BalanceLedger journal wiring', () => {
  describe('CL-R13: direct command boundaries', () => {
    it.each([null, { lawyer: null, staffMember: null }, { lawyer: {tenantId:'tenant-1',isActive:true,lawyerRank:'LAWYER'},staffMember:null }, {lawyer:{tenantId:'other',isActive:true,lawyerRank:'PARTNER'},staffMember:null}, {lawyer:{tenantId:'tenant-1',isActive:false,lawyerRank:'PARTNER'},staffMember:null}])('rejects missing/ineligible actor context without writes (%j)', async actor => {
      const h=buildHarness(); (h.tx as any).user.findFirst.mockResolvedValue(actor);
      await expect(h.service.credit('tenant-1','case-1',{amount:100,currency:'TRY',source:'manual'},'user-1',undefined,'key')).rejects.toMatchObject({status:403});
      expect(h.tx.balanceLedger.create).not.toHaveBeenCalled(); expect(h.tx.caseBalance.update).not.toHaveBeenCalled(); expect(h.journalWriter.write).not.toHaveBeenCalled();
    });
    it('requires a stable direct credit key; trusted expense context is a separate path', async () => {
      const h=buildHarness();
      await expect(h.service.credit('tenant-1','case-1',{amount:100,currency:'TRY',source:'manual'},'user-1')).rejects.toMatchObject({status:400,response:{code:'ADVANCE_CREDIT_KEY_REQUIRED'}});
      expect(h.tx.balanceLedger.create).not.toHaveBeenCalled();
    });
    it('replays one matching credit without a second ledger, balance increment or journal', async () => {
      const h=buildHarness(); h.tx.balanceLedger.findUnique.mockResolvedValue({id:'original',caseBalanceId:h.balance.id,type:'CREDIT',amount:D(100),currency:'TRY',source:'manual',sourceId:null,description:'Masraf avansı alındı',createdById:'user-1'} as any);
      await expect(h.service.credit('tenant-1','case-1',{amount:100,currency:'TRY',source:'manual'},'user-1',undefined,'same')).resolves.toMatchObject({success:true,ledgerId:'original'});
      expect(h.tx.balanceLedger.findUnique).toHaveBeenCalledWith({where:{tenantId_postingKey:{tenantId:'tenant-1',postingKey:'advance-credit|same'}}});
      expect(h.tx.balanceLedger.create).not.toHaveBeenCalled(); expect(h.tx.caseBalance.update).not.toHaveBeenCalled(); expect(h.journalWriter.write).not.toHaveBeenCalled();
    });
    it('rejects key reuse with different content', async () => {
      const h=buildHarness(); h.tx.balanceLedger.findUnique.mockResolvedValue({id:'original',caseBalanceId:h.balance.id,type:'CREDIT',amount:D(99),currency:'TRY',source:'manual',sourceId:null,description:'Masraf avansı alındı',createdById:'user-1'} as any);
      await expect(h.service.credit('tenant-1','case-1',{amount:100,currency:'TRY',source:'manual'},'user-1',undefined,'same')).rejects.toMatchObject({status:409});
      expect(h.tx.balanceLedger.create).not.toHaveBeenCalled(); expect(h.journalWriter.write).not.toHaveBeenCalled();
    });
    it('rejects a stale debit at the conditional write, before journaling', async () => {
      const h=buildHarness(); h.tx.caseBalance.updateMany.mockResolvedValue({count:0}); h.tx.balanceLedger.create.mockResolvedValue({id:'ledger-1'});
      await expect(h.service.debit('tenant-1','case-1',{amount:100,currency:'TRY',source:'manual'},'user-1')).rejects.toMatchObject({status:400});
      expect(h.journalWriter.write).not.toHaveBeenCalled();
    });
    // F07 R03 PR-8 (8.1): isteğe bağlı düşüm anahtarı. Sözleşme doğrudan kredi anahtarıyla aynıdır;
    // tek fark anahtarın ZORUNLU olmamasıdır (anahtarsız eski çağrı aynen sürer).
    describe('F07 PR-8: keyed direct debit', () => {
      const debitRow = (over: Record<string, unknown> = {}) => ({
        id: 'original', caseBalanceId: 'case-balance-1', type: 'DEBIT', amount: D(-100), currency: 'TRY', entryKind: null,
        source: 'manual', sourceId: null, description: 'Masraf harcandı', createdById: 'user-1', ...over,
      });
      const dto = { amount: 100, currency: 'TRY', source: 'manual' };

      it('replays one matching debit without a second ledger, balance decrement or journal', async () => {
        const h = buildHarness(); h.tx.balanceLedger.findUnique.mockResolvedValue(debitRow() as any);
        await expect(h.service.debit('tenant-1', 'case-1', dto, 'user-1', 'same')).resolves.toMatchObject({ success: true, ledgerId: 'original', newBalance: 1000 });
        expect(h.tx.balanceLedger.findUnique).toHaveBeenCalledWith({ where: { tenantId_postingKey: { tenantId: 'tenant-1', postingKey: 'advance-debit|same' } } });
        expect(h.tx.balanceLedger.create).not.toHaveBeenCalled(); expect(h.tx.caseBalance.updateMany).not.toHaveBeenCalled();
        expect(h.tx.caseBalance.update).not.toHaveBeenCalled(); expect(h.journalWriter.write).not.toHaveBeenCalled();
      });
      it.each([
        ['amount', { amount: D(-99) }], ['exact decimal amount', { amount: D('-100.01') }], ['source', { source: 'other' }], ['sourceId', { sourceId: 'x' }],
        ['description', { description: 'başka' }], ['actor', { createdById: 'user-2' }], ['account', { caseBalanceId: 'other-balance' }],
        ['currency', { currency: 'USD' }], ['type', { type: 'CREDIT', amount: D(100) }], ['typed entry', { entryKind: 'EXPENSE_ACTUAL' }],
      ])('rejects debit key reuse with different %s and writes nothing', async (_label, over) => {
        const h = buildHarness(); h.tx.balanceLedger.findUnique.mockResolvedValue(debitRow(over) as any);
        await expect(h.service.debit('tenant-1', 'case-1', dto, 'user-1', 'same')).rejects.toMatchObject({ status: 409, response: { code: 'ADVANCE_DEBIT_KEY_CONFLICT' } });
        expect(h.tx.balanceLedger.create).not.toHaveBeenCalled(); expect(h.tx.caseBalance.updateMany).not.toHaveBeenCalled(); expect(h.journalWriter.write).not.toHaveBeenCalled();
      });
      it('replays a processed key even when the remaining balance is below the amount', async () => {
        const h = buildHarness({ balance: D(0) }); h.tx.balanceLedger.findUnique.mockResolvedValue(debitRow() as any);
        await expect(h.service.debit('tenant-1', 'case-1', dto, 'user-1', 'same')).resolves.toMatchObject({ success: true, ledgerId: 'original', newBalance: 0, isLow: true });
        expect(h.tx.balanceLedger.create).not.toHaveBeenCalled(); expect(h.tx.caseBalance.updateMany).not.toHaveBeenCalled();
      });
      it.each(['', 'a b', 'a|b', 'x'.repeat(97), 42 as any, null as any])('rejects malformed debit key %j before the transaction', async key => {
        const h = buildHarness();
        await expect(h.service.debit('tenant-1', 'case-1', dto, 'user-1', key)).rejects.toMatchObject({ status: 400, response: { code: 'ADVANCE_DEBIT_KEY_INVALID' } });
        expect(h.prisma.$transaction).not.toHaveBeenCalled(); expect(h.tx.balanceLedger.create).not.toHaveBeenCalled();
      });
      it('stores the namespaced key on the first keyed debit and serialises on it after the actor check', async () => {
        const h = buildHarness();
        h.tx.balanceLedger.create.mockResolvedValue({ id: 'bl-keyed', tenantId: 'tenant-1', caseBalanceId: 'case-balance-1', type: 'DEBIT', amount: D(-100), currency: 'TRY', source: 'manual', sourceId: null, description: 'Masraf harcandı', createdById: 'user-1', createdAt: CREATED_AT });
        await expect(h.service.debit('tenant-1', 'case-1', dto, 'user-1', 'k')).resolves.toMatchObject({ success: true, ledgerId: 'bl-keyed' });
        const data = h.tx.balanceLedger.create.mock.calls[0][0].data;
        expect(data.postingKey).toBe('advance-debit|k'); expect(data.entryKind).toBeUndefined(); expect(data.amount).toBe(-100);
        // Kilit sırası kredi ile aynı: müvekkil mali izni (soru 17-B) → yetki → anahtar kilidi → dosya para birimi kilidi.
        const locks = ((h.tx as any).$executeRaw as jest.Mock).mock.calls.map(call => String(call[1]));
        expect(locks).toEqual(['finance-authority:tenant-1', 'advance-debit-key|tenant-1|advance-debit|k', 'advance-currency|tenant-1|case-1']);
        expect(((h.tx as any).user.findFirst as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(((h.tx as any).$executeRaw as jest.Mock).mock.invocationCallOrder[1]);
        expect(h.journalWriter.write).toHaveBeenCalledTimes(1);
      });
      it('keeps the legacy keyless debit unchanged: no key lookup, no posting key', async () => {
        const h = buildHarness();
        h.tx.balanceLedger.create.mockResolvedValue({ id: 'bl-legacy', tenantId: 'tenant-1', caseBalanceId: 'case-balance-1', type: 'DEBIT', amount: D(-100), currency: 'TRY', source: 'manual', sourceId: null, description: 'Masraf harcandı', createdById: 'user-1', createdAt: CREATED_AT });
        await expect(h.service.debit('tenant-1', 'case-1', dto, 'user-1')).resolves.toMatchObject({ success: true, ledgerId: 'bl-legacy' });
        expect(h.tx.balanceLedger.findUnique).not.toHaveBeenCalled();
        expect('postingKey' in h.tx.balanceLedger.create.mock.calls[0][0].data).toBe(false);
        expect(((h.tx as any).$executeRaw as jest.Mock).mock.calls.map(call => String(call[1]))).toEqual(['finance-authority:tenant-1', 'advance-currency|tenant-1|case-1']);
      });
    });
    it.each([0,-1,NaN,Infinity,1.001,10000000000000])('rejects invalid direct monetary input %s', async amount => {
      const h=buildHarness(); await expect(h.service.credit('tenant-1','case-1',{amount,currency:'TRY',source:'manual'},'user-1',undefined,'invalid')).rejects.toMatchObject({status:400});
      expect(h.tx.balanceLedger.create).not.toHaveBeenCalled();
    });
    it.each(['expense_payment:forged','disposition_line:forged','expense_request:forged','expense_actual:forged',' expense_request:forged','EXPENSE_PAYMENT:forged'])('cannot suppress a direct journal through a forged internal source %s', async source => {
      const h=buildHarness(); await expect(h.service.credit('tenant-1','case-1',{amount:100,currency:'TRY',source},'user-1',undefined,'forged')).rejects.toMatchObject({status:400});
      expect(h.tx.balanceLedger.create).not.toHaveBeenCalled();
    });
  });
  it.each(['USD', '', undefined, 'try'])('H07 rejects mismatched/missing currency %s before any financial write', async currency => {
    const { service, tx, prisma, journalWriter } = buildHarness();
    await expect(service.credit('tenant-1', 'case-1', { amount: 100, currency: currency as any, source: 'manual' }, 'user-1', undefined, 'unit-credit')).rejects.toMatchObject({ status: currency === 'USD' ? 409 : 400 });
    expect(tx.balanceLedger.create).not.toHaveBeenCalled();
    expect(tx.caseBalance.update).not.toHaveBeenCalled();
    expect(prisma.caseBalance.create).not.toHaveBeenCalled();
    expect(journalWriter.write).not.toHaveBeenCalled();
  });

  it('H07 payment context never creates a missing account and cannot replace source currency', async () => {
    const { service, tx, prisma } = buildHarness();
    prisma.caseBalance.findUnique.mockResolvedValue(null as any);
    await expect(service.credit('tenant-1', 'case-1', { amount: 100, currency: 'TRY', source: 'expense_payment:p1' }, 'user-1', { tx: tx as any, currency: 'TRY', postingKey: 'p1' })).rejects.toMatchObject({ status: 409, response: { code: 'EXPENSE_PAYMENT_ADVANCE_MISSING' } });
    expect(prisma.caseBalance.create).not.toHaveBeenCalled();
    expect(tx.balanceLedger.create).not.toHaveBeenCalled();
  });
  it('credit writes direct BalanceLedger journal in the same transaction', async () => {
    const { tx, journalWriter, service } = buildHarness();
    tx.balanceLedger.create.mockResolvedValue({
      id: 'bl-credit',
      tenantId: 'tenant-1',
      caseBalanceId: 'case-balance-1',
      type: 'CREDIT',
      amount: D(100),
      currency: 'TRY',
      source: 'expense_request:expense-1',
      sourceId: 'expense-1',
      description: 'credit',
      createdById: 'user-1',
      createdAt: CREATED_AT,
    });
    tx.caseBalance.update.mockResolvedValue({ balance: D(1100), lowThreshold: D(500) });

    const result = await service.credit('tenant-1', 'case-1', { currency: 'TRY', amount: 100, source: 'expense_request:expense-1', sourceId: 'expense-1' }, 'user-1', { tx: tx as any, currency: 'TRY', kind: 'EXPENSE_REQUEST' });

    expect(result).toEqual(expect.objectContaining({ success: true, newBalance: 1100, ledgerId: 'bl-credit' }));
    expect(journalWriter.write).toHaveBeenCalledTimes(1);
    expect(journalWriter.write).toHaveBeenCalledWith(
      {
        draft: expect.objectContaining({
          tenantId: 'tenant-1',
          sourceType: 'BALANCE_LEDGER',
          sourceId: 'bl-credit',
          sourceAction: 'posted',
          sourceVersion: '2026-06-30T09:10:11.000Z:bl-credit',
          idempotencyKey: 'acct-journal:v1:tenant-1:BALANCE_LEDGER:bl-credit:posted:2026-06-30T09:10:11.000Z:bl-credit',
          sourceOccurredAt: '2026-06-30T09:10:11.000Z',
          effectiveDate: '2026-06-30',
          entryType: 'CLIENT_ADVANCE_LEDGER_RECORDED',
          metadata: expect.objectContaining({ ledgerType: 'CREDIT', balanceLedgerSource: 'expense_request:expense-1', isIncrease: true }),
          lines: expect.arrayContaining([
            expect.objectContaining({ accountCode: 'CASH_CLEARING', direction: 'DEBIT', amount: '100', balanceLedgerId: 'bl-credit' }),
            expect.objectContaining({ accountCode: 'CLIENT_ADVANCE_BALANCE', direction: 'CREDIT', amount: '100', balanceLedgerId: 'bl-credit' }),
          ]),
        }),
      },
      tx,
    );
  });

  it('debit writes direct BalanceLedger journal with positive amount and reversed directions', async () => {
    const { tx, journalWriter, service } = buildHarness();
    tx.balanceLedger.create.mockResolvedValue({
      id: 'bl-debit',
      tenantId: 'tenant-1',
      caseBalanceId: 'case-balance-1',
      type: 'DEBIT',
      amount: D(-40),
      currency: 'TRY',
      source: 'operation:haciz',
      sourceId: 'operation-1',
      description: 'debit',
      createdById: 'user-1',
      createdAt: CREATED_AT,
    });
    tx.caseBalance.update.mockResolvedValue({ balance: D(960), lowThreshold: D(500) });

    const result = await service.debit('tenant-1', 'case-1', { currency: 'TRY', amount: 40, source: 'operation:haciz', sourceId: 'operation-1' }, 'user-1');

    expect(result).toEqual(expect.objectContaining({ success: true, newBalance: 960, ledgerId: 'bl-debit', isLow: false }));
    const draft = journalWriter.write.mock.calls[0][0].draft;
    expect(draft.sourceVersion).toBe('2026-06-30T09:10:11.000Z:bl-debit');
    expect(draft.idempotencyKey).toBe('acct-journal:v1:tenant-1:BALANCE_LEDGER:bl-debit:posted:2026-06-30T09:10:11.000Z:bl-debit');
    expect(draft.metadata).toEqual(expect.objectContaining({ ledgerType: 'DEBIT', balanceLedgerSource: 'operation:haciz', isIncrease: false }));
    expect(draft.lines).toEqual(expect.arrayContaining([
      expect.objectContaining({ accountCode: 'CLIENT_ADVANCE_BALANCE', direction: 'DEBIT', amount: '40', balanceLedgerId: 'bl-debit' }),
      expect.objectContaining({ accountCode: 'CASH_CLEARING', direction: 'CREDIT', amount: '40', balanceLedgerId: 'bl-debit' }),
    ]));
  });

  it('does not journal correlated disposition_line BalanceLedger rows', async () => {
    const { tx, journalWriter, service } = buildHarness();
    tx.balanceLedger.create.mockResolvedValue({
      id: 'bl-correlated',
      tenantId: 'tenant-1',
      caseBalanceId: 'case-balance-1',
      type: 'CREDIT',
      amount: D(50),
      currency: 'TRY',
      source: 'disposition_line:line-1',
      sourceId: 'line-1',
      description: 'correlated',
      createdById: 'user-1',
      createdAt: CREATED_AT,
    });
    tx.caseBalance.update.mockResolvedValue({ balance: D(1050), lowThreshold: D(500) });

    await service.credit('tenant-1', 'case-1', { currency: 'TRY', amount: 50, source: 'disposition_line:line-1', sourceId: 'line-1' }, 'user-1', { tx: tx as any, currency: 'TRY', kind: 'EXPENSE_REQUEST' });

    expect(journalWriter.write).not.toHaveBeenCalled();
  });
  it('does not journal expense_payment BalanceLedger rows but keeps ledger and balance update', async () => {
    const { tx, journalWriter, service } = buildHarness();
    tx.balanceLedger.create.mockResolvedValue({
      id: 'bl-expense-payment',
      tenantId: 'tenant-1',
      caseBalanceId: 'case-balance-1',
      type: 'CREDIT',
      amount: D(75),
      currency: 'TRY',
      source: 'expense_payment:pay-1',
      sourceId: 'pay-1',
      description: 'expense payment bridge',
      createdById: 'user-1',
      createdAt: CREATED_AT,
    });
    tx.caseBalance.update.mockResolvedValue({ balance: D(1075), lowThreshold: D(500) });

    const result = await service.credit('tenant-1', 'case-1', { currency: 'TRY', amount: 75, source: 'expense_payment:pay-1', sourceId: 'pay-1' }, 'user-1', { tx: tx as any, currency: 'TRY', kind: 'EXPENSE_REQUEST' });

    expect(result).toEqual(expect.objectContaining({ success: true, newBalance: 1075, ledgerId: 'bl-expense-payment' }));
    expect(tx.balanceLedger.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ source: 'expense_payment:pay-1', sourceId: 'pay-1', amount: 75 }),
    }));
    expect(tx.caseBalance.update).toHaveBeenCalledWith(expect.objectContaining({
      data: { balance: { increment: 75 } },
    }));
    expect(journalWriter.write).not.toHaveBeenCalled();
  });
  it('reverses expense_payment credit inside caller transaction without BalanceLedger journal', async () => {
    const { tx, journalWriter, service } = buildHarness();
    tx.balanceLedger.create.mockResolvedValue({
      id: 'bl-expense-payment-reversal',
      tenantId: 'tenant-1',
      caseBalanceId: 'case-balance-1',
      type: 'DEBIT',
      amount: D('-75'),
      currency: 'TRY',
      source: 'expense_payment:pay-1:reversal',
      sourceId: 'pay-1',
      description: 'expense payment reversal bridge',
      createdById: 'user-1',
      createdAt: CREATED_AT,
    });
    tx.caseBalance.update.mockResolvedValue({ balance: D(925), lowThreshold: D(500) });

    const result = await service.reverseExpensePaymentCreditInTransaction(
      tx as never,
      'tenant-1',
      'case-1',
      {
        expensePaymentId: 'pay-1',
        originalBalanceLedgerId: 'bl-expense-payment',
        caseBalanceId: 'case-balance-1',
        amount: D(75),
        currency: 'TRY',
      },
      'user-1',
    );

    expect(result).toEqual({ ledgerId: 'bl-expense-payment-reversal', newBalance: 925 });
    expect(tx.balanceLedger.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        tenantId: 'tenant-1',
        caseBalanceId: 'case-balance-1',
        type: 'DEBIT',
        source: 'expense_payment:pay-1:reversal',
        sourceId: 'pay-1',
        createdById: 'user-1',
      }),
    }));
    expect(tx.balanceLedger.create.mock.calls[0][0].data.amount.toString()).toBe('-75');
    expect(tx.caseBalance.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'case-balance-1' },
      data: { balance: { decrement: expect.any(Prisma.Decimal) } },
    }));
    expect(tx.caseBalance.update.mock.calls[0][0].data.balance.decrement.toString()).toBe('75');
    expect(journalWriter.write).not.toHaveBeenCalled();
  });
  it('does not journal disposition_line correlation carried by sourceId', async () => {
    const { tx, journalWriter, service } = buildHarness();
    tx.balanceLedger.create.mockResolvedValue({
      id: 'bl-correlated-source-id',
      tenantId: 'tenant-1',
      caseBalanceId: 'case-balance-1',
      type: 'CREDIT',
      amount: D(50),
      currency: 'TRY',
      source: 'manual',
      sourceId: 'disposition_line:line-1',
      description: 'correlated via sourceId',
      createdById: 'user-1',
      createdAt: CREATED_AT,
    });
    tx.caseBalance.update.mockResolvedValue({ balance: D(1050), lowThreshold: D(500) });

    await service.credit('tenant-1', 'case-1', { currency: 'TRY', amount: 50, source: 'manual', sourceId: 'disposition_line:line-1' }, 'user-1', { tx: tx as any, currency: 'TRY', kind: 'EXPENSE_REQUEST' });

    expect(journalWriter.write).not.toHaveBeenCalled();
  });

  it('does not journal ADJUST and propagates journal write failures for direct rows', async () => {
    const { tx, journalWriter, service } = buildHarness();
    tx.balanceLedger.create.mockResolvedValue({
      id: 'bl-adjust',
      tenantId: 'tenant-1',
      caseBalanceId: 'case-balance-1',
      type: 'ADJUST',
      amount: D(10),
      currency: 'TRY',
      source: 'manual_adjust',
      sourceId: null,
      description: 'adjust',
      createdById: 'user-1',
      createdAt: CREATED_AT,
    });
    tx.caseBalance.update.mockResolvedValue({ balance: D(1010), lowThreshold: D(500) });

    await service.adjust('tenant-1', 'case-1', 10, 'manual', 'user-1');
    expect(journalWriter.write).not.toHaveBeenCalled();

    const refundDraft = (service as any).buildBalanceLedgerJournalDraft('tenant-1', 'case-1', {
      id: 'bl-refund',
      tenantId: 'tenant-1',
      type: 'REFUND',
      amount: D(-10),
      currency: 'TRY',
      source: 'manual_refund',
      sourceId: null,
      createdById: 'user-1',
      createdAt: CREATED_AT,
    });
    expect(refundDraft).toBeNull();

    tx.balanceLedger.create.mockResolvedValue({
      id: 'bl-credit-fail',
      tenantId: 'tenant-1',
      caseBalanceId: 'case-balance-1',
      type: 'CREDIT',
      amount: D(10),
      currency: 'TRY',
      source: 'manual',
      sourceId: null,
      description: 'credit',
      createdById: 'user-1',
      createdAt: CREATED_AT,
    });
    journalWriter.write.mockResolvedValueOnce({ ok: false, errors: [{ code: 'DB_WRITE_FAILED' }] });

    await expect(service.credit('tenant-1', 'case-1', { currency: 'TRY', amount: 10, source: 'manual' }, 'user-1', undefined, 'unit-credit')).rejects.toBeInstanceOf(ConflictException);

    tx.balanceLedger.create.mockResolvedValue({
      id: 'bl-credit-throw',
      tenantId: 'tenant-1',
      caseBalanceId: 'case-balance-1',
      type: 'CREDIT',
      amount: D(10),
      currency: 'TRY',
      source: 'manual',
      sourceId: null,
      description: 'credit throws',
      createdById: 'user-1',
      createdAt: CREATED_AT,
    });
    journalWriter.write.mockRejectedValueOnce(new Error('journal writer down'));

    await expect(service.credit('tenant-1', 'case-1', { currency: 'TRY', amount: 10, source: 'manual' }, 'user-1', undefined, 'unit-credit')).rejects.toThrow('journal writer down');
  });
});
