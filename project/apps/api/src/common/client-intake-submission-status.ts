import { ClientIntakeSubmissionStatus } from '@prisma/client';

/**
 * F08 R03 PR-4 (§3.11) — gönderim durumunun TEK hesap kuralı (saf; durum değerleri değişmez).
 *
 * - `COMPLETED` ⇔ bekleyen alan yok ∧ en az bir onaylı alan var ∧ onaylı alanların tamamı aktarılmış.
 * - Onaylı alan varsa ama kural tutmuyorsa `PARTIALLY_PROMOTED` (bekleyen ya da onaylanıp
 *   aktarılmamış alan kalmıştır; inceleme sürebilir). Onaylı alanların hiçbiri aktarılamamışsa da
 *   (ör. yalnız atlanan ADRES alanı) sonuç budur — eski kuralın F46-K4 sözleşmesi aynen korunur.
 * - Onaylı alan yoksa çağıranın verdiği durum korunur.
 *
 * Eski kuraldan TEK fark bekleyen sayımıdır. Eski kural bekleyen alanı saymıyordu: beş alandan biri onaylanıp aktarılınca, dördü beklerken
 * gönderim "tamamlandı" oluyor ve inceleme donuyordu.
 *
 * @remarks Çağrıldığı yerler:
 * - ClientIntakePromotionService.recomputeSubmissionStatus() (üç aktarım yolu, kaynak kilidi altında)
 * - ClientIntakeReviewService alan kararı sonrası (kısmen aktarılmış gönderimde)
 */
export function computeClientIntakeSubmissionStatus(
  counts: { pending: number; approved: number; promoted: number },
  current: ClientIntakeSubmissionStatus,
): ClientIntakeSubmissionStatus {
  if (counts.approved <= 0) return current;
  if (counts.pending === 0 && counts.promoted >= counts.approved) {
    return ClientIntakeSubmissionStatus.COMPLETED;
  }
  return ClientIntakeSubmissionStatus.PARTIALLY_PROMOTED;
}
