/**
 * Asıl alacağın kendi kayıtlarıyla çelişen faiz isteği. SAF; tutar değiştirmez, düzeltilecek kaydı gösterip durdurur.
 *
 * - Akdi ve temerrüt oran satırları aynı günlere yazılmışsa hangi oranın geçerli olduğu bilinmez (AKDI-06).
 *
 * <remarks>Çağrıldığı yerler: CaseBalanceService.computeCaseBalance().</remarks>
 */
import type { PrincipalStopCode } from '../assembler/claim-bucket-assembler';
import { contractPeriodOverlap, overlapMessage } from '../calc-prep/rate-warnings';
import type { ClaimBucket } from '../types/domain.types';
import type { ComponentWarning } from './fee-buckets';

export type RecordStop = Extract<PrincipalStopCode, 'CONTRACT_RATE_PERIODS_OVERLAP'>;

export function checkPrincipalRecords(buckets: readonly ClaimBucket[], asOfDate: string): { stops: ReadonlyMap<string, RecordStop>; warnings: ComponentWarning[] } {
  const stops = new Map<string, RecordStop>();
  const warnings: ComponentWarning[] = [];
  for (const bucket of buckets) {
    const stop = (code: RecordStop, message: string): void => {
      stops.set(bucket.id, code);
      warnings.push({ claimItemId: bucket.id, currency: bucket.currency, code, message });
    };
    const overlap = contractPeriodOverlap(bucket, asOfDate);
    if (overlap) stop('CONTRACT_RATE_PERIODS_OVERLAP', overlapMessage(overlap));
  }
  return { stops, warnings };
}
