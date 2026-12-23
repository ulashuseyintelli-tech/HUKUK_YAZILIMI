/**
 * Müvekkilin vekâlet süresinin durumu — TEK tanım (F09 Y-20). Kural yeni değildir: çalışma alanı özetinin bugünkü kuralıdır
 * (etkin durum + geçmemiş bitiş; en yakın bitişe 30 gün ya da daha az → "yakın"); liste rozeti de buradan beslenir.
 *
 * @remarks Çağrıldığı yerler:
 * - ClientService → GET /clients/:id/operating-snapshot (özet)
 * - presentInternalClient (LIST) → GET /clients (`poaValidity`)
 */
export interface PoaValidityLike {
  readonly status?: string | null;
  readonly validUntil?: Date | string | null;
}

const EXPIRING_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

function endOf(poa: PoaValidityLike): number | null {
  if (!poa.validUntil) return null;
  const time = new Date(poa.validUntil).getTime();
  return Number.isNaN(time) ? null : time;
}
const statusOf = (poa: PoaValidityLike) => String(poa.status ?? '').toUpperCase();

export function activePoaWindow<T extends PoaValidityLike>(poas: readonly T[], now: Date): { active: T[]; nearestValidUntil: string | null; expiring: boolean } {
  const active = poas.filter((poa) => statusOf(poa) === 'ACTIVE' && (endOf(poa) ?? now.getTime()) >= now.getTime());
  const ends = active.map(endOf).filter((end): end is number => end !== null);
  const nearest = ends.length > 0 ? Math.min(...ends) : null;
  return {
    active,
    nearestValidUntil: nearest === null ? null : new Date(nearest).toISOString(),
    expiring: nearest !== null && nearest <= now.getTime() + EXPIRING_WINDOW_MS,
  };
}

/** `UNKNOWN`: kayıt var ama süresi bilinmiyor (bitiş tarihi yok) ya da süre dışında bir nedenle etkin değil. */
export type ClientPoaValidity = 'EXPIRED' | 'EXPIRING' | 'VALID' | 'UNKNOWN';

/** Vekâlet kaydı yoksa `null`. "Geçerli" yalnız ileride bir bitiş tarihi kayıtlıysa söylenir. */
export function clientPoaValidity(poas: readonly PoaValidityLike[], now: Date): ClientPoaValidity | null {
  if (poas.length === 0) return null;
  const { active, nearestValidUntil, expiring } = activePoaWindow(poas, now);
  if (expiring) return 'EXPIRING';
  if (nearestValidUntil !== null) return 'VALID';
  if (active.length > 0) return 'UNKNOWN';
  const expired = poas.some((poa) => statusOf(poa) === 'EXPIRED' || (statusOf(poa) === 'ACTIVE' && endOf(poa) !== null));
  return expired ? 'EXPIRED' : 'UNKNOWN';
}
