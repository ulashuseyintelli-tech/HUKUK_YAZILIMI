import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CaseBalanceService } from '../case-balance.service';
import { BalanceLedgerOwnerService } from '../balance-ledger-owner.service';
import { ClientStatementReviewService } from '../../client-statement/client-statement-review.service';
import { F03JournalReportGuard } from '../../../common/f03-read.guard';
import * as policy from '../../../common/f03-boundary';

jest.mock('../../../common/f03-boundary', () => ({ limited: true }));

function harness(threshold: number | null) {
  const db = {
    case: { findFirst: jest.fn().mockResolvedValue({ id: 'd' }) },
    caseBalance: { findUnique: jest.fn().mockResolvedValue({
      id: 'b', caseId: 'd', tenantId: 't', currency: 'TRY',
      balance: new Prisma.Decimal('25.00'),
      lowThreshold: threshold === null ? null : new Prisma.Decimal(threshold),
    }) },
    balanceLedger: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const service = new CaseBalanceService(db as unknown as ConstructorParameters<typeof CaseBalanceService>[0]);
  return { db, service };
}

describe('F03 case accounting read', () => {
  it.each([[26, true], [25, false], [0, false], [null, true]] as const)(
    'retains the existing low-balance rule for threshold %s', async (threshold, isLow) => {
      const { db, service } = harness(threshold);
      const result = await service.getBalance('t', 'd');
      expect(result).toMatchObject({ exists: true, isLow });
      expect(db.caseBalance.findUnique).toHaveBeenCalledWith({
        where: { caseId: 'd' },
        select: { id: true, tenantId: true, caseId: true, balance: true, currency: true, lowThreshold: true },
      });
      expect(db.balanceLedger.findMany).toHaveBeenCalledWith({
        where: { tenantId: 't', caseBalanceId: 'b' },
        select: { id: true, type: true, amount: true, currency: true, createdAt: true },
        orderBy: { createdAt: 'desc' }, take: 5,
      });
    },
  );

  it('FINAL R04: sahip durumu ve etkilenen ekstre listesi kısıtlı profilde tablo okumadan kodlu 403 verir', async () => {
    const db = new Proxy({}, { get: () => { throw new Error('veritabanı okunmamalıydı'); } });
    await expect(new BalanceLedgerOwnerService(db as never, {} as never).list('t', 'd', 'u')).rejects.toMatchObject({ response: { code: 'F03_READ_ONLY' } });
    await expect(new ClientStatementReviewService(db as never, {} as never).list('t', 'u')).rejects.toMatchObject({ response: { code: 'F03_READ_ONLY' } });
  });

  it('returns absence without querying movements', async () => {
    const { db, service } = harness(null);
    db.caseBalance.findUnique.mockResolvedValue(null);
    expect(await service.getBalance('t', 'd')).toEqual({
      exists: false, caseId: 'd', currency: null, balance: null, lowThreshold: null, isLow: null, recentLedger: [],
    });
    expect(db.balanceLedger.findMany).not.toHaveBeenCalled();
  });

  it('fails closed on a mismatched owner before reading movements', async () => {
    const { db, service } = harness(25);
    db.caseBalance.findUnique.mockResolvedValue({ tenantId: 'elsewhere' });
    await expect(service.getBalance('t', 'd')).rejects.toBeInstanceOf(ForbiddenException);
    expect(db.balanceLedger.findMany).not.toHaveBeenCalled();
  });

  it('keeps the office reports and full read shape restricted only in the limited profile', async () => {
    const guard = new F03JournalReportGuard();
    expect(() => guard.canActivate()).toThrow(ForbiddenException);
    try {
      Object.assign(policy, { limited: false });
      expect(guard.canActivate()).toBe(true);
      const { db, service } = harness(20);
      await service.getBalance('t', 'd');
      expect(db.caseBalance.findUnique).toHaveBeenCalledWith({ where: { caseId: 'd' } });
      expect(db.balanceLedger.findMany.mock.calls[0][0]).not.toHaveProperty('select');
    } finally {
      Object.assign(policy, { limited: true });
    }
  });
});
