/**
 * F08 R03 PR-4 (§3.11) — gönderim durumunun tek hesap kuralı (saf).
 *
 * Eski kuraldan TEK fark bekleyen sayımıdır; "onaylı var ama hiçbiri aktarılamadı" (ör. yalnız
 * atlanan ADRES alanı) durumu eskisi gibi PARTIALLY_PROMOTED kalır (F46-K4 sözleşmesi).
 */
import { ClientIntakeSubmissionStatus as S } from '@prisma/client';
import { computeClientIntakeSubmissionStatus } from './client-intake-submission-status';

/** Eski kural (PR-4 öncesi recomputeSubmissionStatus), karşılaştırma için. */
const legacy = (approved: number, promoted: number, current: S): S =>
  approved > 0 ? (promoted >= approved ? S.COMPLETED : S.PARTIALLY_PROMOTED) : current;

describe('F08 PR-4 — computeClientIntakeSubmissionStatus', () => {
  it.each([
    // bekleyen, onaylı, aktarılmış, mevcut, beklenen
    [0, 1, 1, S.IN_REVIEW, S.COMPLETED],
    [0, 3, 3, S.PARTIALLY_PROMOTED, S.COMPLETED],
    [4, 1, 1, S.IN_REVIEW, S.PARTIALLY_PROMOTED], // eski kural burada COMPLETED yazıyordu
    [1, 2, 2, S.PARTIALLY_PROMOTED, S.PARTIALLY_PROMOTED],
    [0, 2, 1, S.IN_REVIEW, S.PARTIALLY_PROMOTED],
    [0, 1, 0, S.IN_REVIEW, S.PARTIALLY_PROMOTED], // yalnız atlanan alan: eski sözleşme korunur
    [2, 1, 0, S.IN_REVIEW, S.PARTIALLY_PROMOTED],
    [0, 0, 0, S.IN_REVIEW, S.IN_REVIEW],
    [3, 0, 0, S.PARTIALLY_PROMOTED, S.PARTIALLY_PROMOTED],
  ] as const)('bekleyen=%i onaylı=%i aktarılmış=%i (%s) → %s', (pending, approved, promoted, current, expected) => {
    expect(computeClientIntakeSubmissionStatus({ pending, approved, promoted }, current)).toBe(expected);
  });

  it('bekleyen alan yokken eski kuralla AYNI sonucu verir (tek fark bekleyen sayımı)', () => {
    for (const current of [S.IN_REVIEW, S.PARTIALLY_PROMOTED]) {
      for (let approved = 0; approved <= 4; approved += 1) {
        for (let promoted = 0; promoted <= approved; promoted += 1) {
          expect(computeClientIntakeSubmissionStatus({ pending: 0, approved, promoted }, current)).toBe(legacy(approved, promoted, current));
        }
      }
    }
  });

  it('bekleyen alan varken hiçbir girdi COMPLETED üretmez', () => {
    for (let approved = 0; approved <= 4; approved += 1) {
      for (let promoted = 0; promoted <= approved; promoted += 1) {
        expect(computeClientIntakeSubmissionStatus({ pending: 1, approved, promoted }, S.IN_REVIEW)).not.toBe(S.COMPLETED);
      }
    }
  });
});
