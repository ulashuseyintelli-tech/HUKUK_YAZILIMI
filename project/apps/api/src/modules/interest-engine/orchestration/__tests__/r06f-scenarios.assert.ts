import type { CaseBalanceResult } from '../case-balance.service';
import type { R06fScenario } from './r06f-scenarios.fixture';

/** Tek para birimi, tutarlar ve dönem dökümü (gün, oran, matrah, faiz, kaynak) kuruşu kuruşuna. */
export function expectScenario(raw: CaseBalanceResult, s: R06fScenario): void {
  expect(raw.currencyResults.map((r) => [r.currency, r.skippedReason ?? null])).toEqual([[s.expected.currency ?? 'TRY', null]]);
  const result = raw.currencyResults[0].result!;
  expect(result.totalInterest).toBe(s.expected.totalInterest);
  expect(result.totalDue).toBe(s.expected.totalDue);
  const cents = (value: number): number => Math.round(value * 100);
  const paid = (raw.paymentsInScope ?? []).reduce((sum, row) => sum + cents(row.amount), 0);
  const applied = (result.allocations ?? []).flatMap((step) => step.allocations).reduce((sum, part) => sum + cents(part.amountAllocated), 0);
  expect(paid - applied).toBe(cents(s.expected.overpayment ?? 0));
  if (s.expected.pre !== undefined) expect([result.preEnforcementInterest, result.postEnforcementInterest]).toEqual([s.expected.pre, s.expected.post]);
  const key = (id: string): string => id.replace(/^.*-(?=[a-z]\d$)/, '');
  expect(result.segments.map((x) => [key(x.claimBucketId), x.periodStart, x.periodEnd, x.days, x.rate, x.principal, x.segmentInterest]).sort()).toEqual([...s.periods].sort());
  expect(result.segments.every((x) => x.rateSource.length > 0)).toBe(true);
}
