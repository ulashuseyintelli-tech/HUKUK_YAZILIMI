/**
 * Asıl alacağın kendi kayıtlarıyla çelişen faiz isteği. SAF; tutar değiştirmez, düzeltilecek kaydı gösterip durdurur.
 *
 * - Akdi ve temerrüt oran satırları aynı günlere yazılmışsa hangi oranın geçerli olduğu bilinmez (AKDI-06).
 * - TTK m.1530 seçilmiş ama koşulları kayıtlı değil ya da faiz kanunun ilk gününden önce başlatılmış (TTK_1530-04, -05).
 *
 * <remarks>Çağrıldığı yerler: CaseBalanceService.computeCaseBalance().</remarks>
 */
import type { PrincipalStopCode } from '../assembler/claim-bucket-assembler';
import { contractPeriodOverlap, overlapMessage } from '../calc-prep/rate-warnings';
import { ttk1530Stop } from '../calc-prep/ttk1530-terms';
import type { ClaimBucket } from '../types/domain.types';
import type { ComponentWarning } from './fee-buckets';

export type RecordStop = Extract<PrincipalStopCode, 'CONTRACT_RATE_PERIODS_OVERLAP' | 'TTK1530_TERMS_MISSING' | 'TTK1530_START_TOO_EARLY'>;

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
    const ttk1530 = ttk1530Stop(bucket);
    if (ttk1530) stop(ttk1530.code, ttk1530.message);
  }
  return { stops, warnings };
}
