import { describe, expect, it } from 'vitest';
import type { ClientAccountingNativeGroup, ClientAccountingSummary, ClientCaseBreakdownItem } from '@/lib/api/client-accounting';
import type { OffsetEligibility } from '@/lib/api/client-offset';
import { offsetBlockedExpenses } from '@/components/client-accounting/offset-blocked-expenses';
import { hasNoAdvanceAccount } from '@/components/client-accounting/AdvanceAmount';

/**
 * FINAL-R03 Z-5 — sunucunun döndüğü `offsetBlockedExpenseRequests` ve `advanceAccountExists` alanları ortak API tiplerindedir.
 * Sabitler tip dökümü (`as`) içermez: alan tipten düşerse `tsc --noEmit` kırılır. Eski sunucuda alanlar yoktur (opsiyonel).
 */
const TUTARLAR = { debtorCollection: '0', pendingDistribution: '0', advanceBalance: '0' };
const SATIR: ClientCaseBreakdownItem = {
  caseId: 'c1', caseNumber: '2026/1', executionFileNumber: null, role: 'ALACAKLI',
  payableNet: '0', paidToClient: '0', expenseRequested: '0', expensePaid: '0', needsReview: false, ...TUTARLAR,
};
const UYGUNLUK: OffsetEligibility = { clientId: 'm1', currency: 'TRY', canApply: true, eligiblePayableBuckets: [], eligibleExpenseRequests: [] };

describe('Z-5 — cari ekran sözleşme tipleri', () => {
  it('mahsuba kapalı masraf, kodu ve nedeniyle uygunluk yanıtının parçasıdır; eski sunucuda alan yoktur', () => {
    const yanit: OffsetEligibility = {
      ...UYGUNLUK,
      offsetBlockedExpenseRequests: [{
        expenseCaseId: 'c1', expenseRequestId: 'e1', clientId: 'm1', currency: 'TRY', unpaidAmount: '10', caseNumber: '2026/1',
        requestStatus: 'SENT', blockedCode: 'OFFSET_EXPENSE_NOT_APPROVED', blockedReason: 'Sentetik neden',
      }],
    };
    expect(offsetBlockedExpenses(yanit).map((r) => [r.expenseRequestId, r.blockedCode, r.blockedReason]))
      .toEqual([['e1', 'OFFSET_EXPENSE_NOT_APPROVED', 'Sentetik neden']]);
    expect(offsetBlockedExpenses(UYGUNLUK)).toEqual([]);
  });

  it('avans hesabı beyanı dosya satırında, müvekkil özetinde ve para birimi grubunda taşınır', () => {
    const satir: ClientCaseBreakdownItem = { ...SATIR, advanceAccountExists: false };
    const ozet: ClientAccountingSummary['caseScopedContext'] = { ...TUTARLAR, advanceAccountExists: false };
    const grup: ClientAccountingNativeGroup['caseScopedContext'] = {
      ...TUTARLAR, allocationHeld: '0', pendingDistributionExcludingHeld: '0', advanceAccountExists: false,
    };
    expect([satir, ozet, grup].map(hasNoAdvanceAccount)).toEqual([true, true, true]);
  });

  it('eski sunucu yanıtı (alan yok) geçerli tiptir ve "hesap yok" sayılmaz', () => {
    const grup: ClientAccountingNativeGroup['caseScopedContext'] = { ...TUTARLAR, allocationHeld: '0', pendingDistributionExcludingHeld: '0' };
    expect([SATIR, grup].map(hasNoAdvanceAccount)).toEqual([false, false]);
  });
});
