import { applyDecorators, BadRequestException } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { isISO8601, ValidateBy } from 'class-validator';
import { toTurkeyCalendarDay } from './turkey-calendar';

const notADay = (label: string) => `${label} takvimde olan bir gün olmalı (YYYY-AA-GG).`;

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
    defaultMessage: () => notADay(label),
  },
});

/**
 * ISO biçiminde yazılmış günün Türkiye takvimindeki karşılığı (YYYY-AA-GG); saatli girdi Türkiye gününe iner. Eksik, bozuk ya da ISO dışı
 * ("Jan 15 2026", "01.02.2026") girdi null döner.
 *
 * <remarks>Çağrıldığı yerler: requireIsoCalendarDay(), IsIsoCalendarDay(); ClaimItemController (kalem günü); CaseFeeAgreementService (sözleşme başlangıcı).</remarks>
 */
export const isoCalendarDay = (value: unknown): string | null =>
  typeof value === 'string' && isISO8601(value, { strict: true }) ? toTurkeyCalendarDay(value) : null;

/**
 * Doğrulayıcıdan geçmeyen (satır içi tipli) gövdedeki gün; geçersizse 400.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - CaseController.createCollection() / updateCollection(); ThirdPartyController.addExternalCaseCollection()
 * - ExpenseRequestController (ödeme günü, son ödeme günü); SummaryEngineController.recordPayment(); CaseJudgmentService (ilam günleri)
 * </remarks>
 */
export function requireIsoCalendarDay(value: unknown, label: string): string {
  const day = isoCalendarDay(value);
  if (!day) throw new BadRequestException({ code: 'INVALID_DATE', message: notADay(label) });
  return day;
}

/**
 * Gün `isoCalendarDay` ile denetlenir, değer yazıldığı gibi kalır: saatli girdiyi kendi kuralı geri çeviren alan içindir.
 *
 * <remarks>Çağrıldığı yerler: IsIsoCalendarDay(); case/dto/case.dto.ts exchangeDate (saatli kur gününü fx-claim.ts reddeder).</remarks>
 */
export const IsIsoCalendarDayAsWritten = (label?: string) => ValidateBy({
  name: 'isIsoCalendarDay',
  validator: {
    validate: (value) => isoCalendarDay(value) !== null,
    defaultMessage: (args) => notADay(label ?? `Tarih (${args?.property})`),
  },
});

/**
 * Gövde sınıfındaki gün: `isoCalendarDay` ile denetlenir ve alana Türkiye günü yazılır. Adı verilmeyen alan iletide kendi adıyla anılır.
 *
 * <remarks>Çağrıldığı yerler: case/dto/case.dto.ts; collection/dto/collection.dto.ts; case-security-deposit.dto.ts; claim-item/dto/claim-item.dto.ts.</remarks>
 */
export const IsIsoCalendarDay = (label?: string) => applyDecorators(
  Transform(({ value }) => isoCalendarDay(value) ?? value),
  IsIsoCalendarDayAsWritten(label),
);
