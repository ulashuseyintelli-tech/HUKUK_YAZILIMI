import { isISO8601, ValidateBy } from 'class-validator';
import { toTurkeyCalendarDay } from './turkey-calendar';

/**
 * İstek gövdesindeki gün: takvimde olan, yılı, ayı ve günü tam yazılmış gün (`toTurkeyCalendarDay`). `new Date` "2026" ile "2026-01"i ayın
 * birine tamamlar, "2026-02-30"u ileri kaydırır; "20260115" ve "2026-W03" ise veritabanı hatası olurdu.
 *
 * <remarks>Çağrıldığı yerler: case-instrument/dto/write-instrument.dto.ts; case/dto/case.dto.ts.</remarks>
 */
export const IsCalendarDay = (label: string) => ValidateBy({
  name: 'isCalendarDay',
  validator: {
    validate: (value) => typeof value === 'string' && value.length <= 40 && toTurkeyCalendarDay(value) !== null,
    defaultMessage: () => `${label} takvimde olan bir gün olmalı (YYYY-AA-GG).`,
  },
});

/** Ayrıca ISO biçimi ister ("Jan 15 2026" geçmez); adı verilmeyen alan iletide kendi adıyla anılır. Çağrıldığı yer: case/dto/case.dto.ts. */
export const IsIsoCalendarDay = (label?: string) => ValidateBy({
  name: 'isIsoCalendarDay',
  validator: {
    validate: (value) => isISO8601(value, { strict: true }) && toTurkeyCalendarDay(value) !== null,
    defaultMessage: (args) => `${label ?? `Tarih (${args?.property})`} takvimde olan bir gün olmalı (YYYY-AA-GG).`,
  },
});
