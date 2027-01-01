import { applyDecorators, BadRequestException } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { isISO8601, ValidateBy } from 'class-validator';
import { toTurkeyCalendarDay } from './turkey-calendar';

const notADay = (label: string) => `${label} takvimde olan bir gün olmalı (YYYY-AA-GG).`;

/**
 * İstek gövdesindeki gün: takvimde olan, yılı, ayı ve günü tam yazılmış gün. `new Date` "2026" ile "2026-01"i ayın birine tamamlar,
 * "2026-02-30"u ileri kaydırır; "20260115" ve "2026-W03" ise veritabanı hatası olurdu.
 *
 * ISO biçiminde yazılmış günün Türkiye takvimindeki karşılığı (YYYY-AA-GG); saatli girdi Türkiye gününe iner. Eksik, bozuk ya da ISO dışı
 * ("Jan 15 2026", "01.02.2026") girdi null döner.
 *
 * <remarks>Çağrıldığı yerler: requireIsoCalendarDay(), IsIsoCalendarDay(); pledgeWriteData(); enteredDay() (tebligat); DebtorService.updateServiceStatus(); debtorDateInput(); ClaimItemController (kalem günü); CaseFeeAgreementService (sözleşme başlangıcı).</remarks>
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
 * - dayInput(); instantInput(); NotificationController.getCollectionTemplates(); RelatedLawsuitsController.prepareKarsiliksizCek(); ExportImportService.importClientsFromExcel() (hücre metni)
 * </remarks>
 */
export function requireIsoCalendarDay(value: unknown, label: string): string {
  const day = isoCalendarDay(value);
  if (!day) throw new BadRequestException({ code: 'INVALID_DATE', message: notADay(label) });
  return day;
}

/**
 * Doğrulayıcıdan geçmeyen gövdedeki isteğe bağlı gün, gün sütununa yazılacak biçimde (Türkiye günü, 00.00Z). Verilmeyen alan `undefined`,
 * boş ya da `null` değer `null` döner; geçersiz gün 400. Kodun kendi ürettiği `Date` olduğu gibi kalır.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - PrecautionaryOrderService, CaseLeaseService, CaseCollateralService, CalendarService: create() / update()
 * - AddressService.recordTK21_2(); CaseService.updateCaseDebtorNotification(); ClientService.create() / update(); projectPoaWritableInput()
 * - LimitationEngineController (check, recommend, log-risk); RelatedLawsuitsController (check-available, recommendations)
 * </remarks>
 */
export function dayInput(value: string | Date | null | undefined, label: string): Date | null | undefined {
  if (value === undefined || value instanceof Date) return value;
  return value === null || value === '' ? null : new Date(`${requireIsoCalendarDay(value, label)}T00:00:00.000Z`);
}

/**
 * Doğrulayıcıdan geçmeyen gövdedeki isteğe bağlı an: bozuk, eksik ya da ISO dışı değer 400, saat gönderildiği gibi kalır. Verilmeyen, boş ya da
 * `null` değer `undefined`.
 *
 * <remarks>Çağrıldığı yerler: NotificationController.updateStatus() (teslim anı); BankController.syncTransactions() (eşitleme aralığı).</remarks>
 */
export function instantInput(value: unknown, label: string): Date | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  requireIsoCalendarDay(value, label);
  return new Date(value as string);
}

/** `dayInput` ile aynı ölçü; gün zorunludur, boş değer de 400. */
export const requiredDayInput = (value: string | Date | null | undefined, label: string): Date =>
  dayInput(value, label) ?? new Date(requireIsoCalendarDay(value, label));

/**
 * Gün `isoCalendarDay` ile denetlenir, değer yazıldığı gibi kalır: saatli girdiyi kendi kuralı geri çeviren alan içindir.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - IsIsoCalendarDay(); case/dto/case.dto.ts exchangeDate (saatli kur gününü fx-claim.ts reddeder)
 * - Saat taşıyan alanlar: görev son tarihi, KVKK kayıt anları, onay ve form bağlantısı bitişi, iletişim izni aralığı, banka gözlem anı
 * - tebligat.dto.ts (gün, enteredDay() içinde Türkiye gününe iner)
 * </remarks>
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
 * <remarks>Çağrıldığı yerler: case/dto/case.dto.ts; collection/dto/collection.dto.ts; case-security-deposit.dto.ts; claim-item/dto/claim-item.dto.ts;
 * case-instrument/dto/write-instrument.dto.ts; template-engine.controller.ts (taslak günleri); tebligat.dto.ts sentAt; third-party.dto.ts statusOccurredAt.</remarks>
 */
export const IsIsoCalendarDay = (label?: string) => applyDecorators(
  Transform(({ value }) => isoCalendarDay(value) ?? value),
  IsIsoCalendarDayAsWritten(label),
);
