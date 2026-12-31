import type { Prisma } from '@prisma/client';
import { isUsableRateRow, ratePeriods, addIsoDays } from './rate-selection';

/** Hesabın okuduğu sütunlar: kısıtlı rolün okuma hakkı bu listeyle ölçülür. */
export const RATE_ROW_SELECT = {
  id: true, interestType: true, validFrom: true, validTo: true, annualRate: true, source: true, sourceRef: true, versionHash: true,
  createdAt: true, createdBy: true, sourceUrl: true, gazetteDate: true, gazetteNumber: true, verifiedAt: true, verificationMethod: true, status: true, approvedById: true,
} as const;

export interface StoredRateRow {
  id: string;
  interestType: string;
  validFrom: string;
  validTo: string | null;
  annualRate: number;
  source: string;
  sourceRef: string | null;
  versionHash: string;
  createdAt: string;
  createdBy: string | null;
  sourceUrl: string | null;
  gazetteDate: string | null;
  gazetteNumber: string | null;
  verifiedAt: string | null;
  verificationMethod: string | null;
  status: string | null;
  /** Boşsa satır onaylanmamıştır, hesaba girmez. */
  approvedById: string | null;
}

const isoDay = (date: Date | null | undefined): string | null => date?.toISOString().slice(0, 10) ?? null;

export const toStoredRateRow = (r: Prisma.RateScheduleGetPayload<{ select: typeof RATE_ROW_SELECT }>): StoredRateRow => ({
  id: r.id,
  interestType: r.interestType,
  validFrom: isoDay(r.validFrom)!,
  validTo: isoDay(r.validTo),
  annualRate: Number(r.annualRate),
  source: r.source,
  sourceRef: r.sourceRef ?? null,
  versionHash: r.versionHash,
  createdAt: r.createdAt.toISOString(),
  createdBy: r.createdBy ?? null,
  sourceUrl: r.sourceUrl ?? null,
  gazetteDate: isoDay(r.gazetteDate),
  gazetteNumber: r.gazetteNumber ?? null,
  verifiedAt: isoDay(r.verifiedAt),
  verificationMethod: r.verificationMethod ?? null,
  status: r.status ?? null,
  approvedById: r.approvedById ?? null,
});

type RateReader = { rateSchedule: Pick<Prisma.TransactionClient['rateSchedule'], 'findMany'> };

/** Büronun bu türdeki, `through` gününe kadar başlayan ve hesaba girebilen (doğrulanmış + onaylı + kapalı) satırları; başlangıca göre artan. */
export async function readUsableRates(db: RateReader, officeId: string, interestType: string, through?: string): Promise<StoredRateRow[]> {
  const rows = await db.rateSchedule.findMany({
    where: { tenantId: officeId, interestType, ...(through ? { validFrom: { lte: new Date(through) } } : {}) },
    orderBy: { validFrom: 'asc' },
    select: RATE_ROW_SELECT,
  });
  return rows.map(toStoredRateRow).filter(isUsableRateRow);
}

/**
 * [startDate, endDate] döneminin (iki uç dahil) en az bir gününde geçerli olan satırlar. Süresi dolmuş yeni satırın ardından
 * eski satır geçerli sayılmaz; bu yüzden bitişe göre süzme veritabanında değil, seçim kuralından SONRA yapılır.
 *
 * <remarks>Çağrıldığı yerler: RateProviderService.fetchRatesFromPrisma().</remarks>
 */
export async function readRatesForPeriod(
  db: RateReader, officeId: string, interestType: string, startDate: string, endDate: string,
): Promise<StoredRateRow[]> {
  const rows = await readUsableRates(db, officeId, interestType, endDate);
  const governing = new Set(ratePeriods(startDate, addIsoDays(endDate, 1), rows).map((period) => period.row));
  return rows.filter((row) => governing.has(row));
}
