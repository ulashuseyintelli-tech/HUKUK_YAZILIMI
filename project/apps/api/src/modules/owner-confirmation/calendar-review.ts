import type { Prisma } from '@prisma/client';
import { OFFICIAL_CALENDAR_YEARS, officialCalendarOf } from '../legal-deadline/execution-period';
import { confirmedSubjects, type ReviewContent } from './confirmation-record';

/**
 * Tatil takviminin onaya sunulan içeriği (S35-A: takvimi yalnız yetkili kişi onaylar). İki ayrı konu vardır:
 * - CALENDAR: kanuni son günü ve büro içi güvenli işlem gününü hesaplayan resmî liste.
 * - OFFICE_CALENDAR: büronun Özel Günler ekranında girdiği tatiller; yalnız görev uyarılarının iş günü sayımında kullanılır.
 */
export const calendarSubject = (year: number) => `CALENDAR:${year}`;
export const officeCalendarSubject = (year: number) => `OFFICE_CALENDAR:${year}`;

/** Büro satırının okunan alanları; tebrik modülündeki satırla yapısal olarak aynıdır. */
export interface OfficeHoliday {
  type?: string;
  name?: string;
  month: number;
  day: number;
  isVariable?: boolean;
  year?: number | null;
}

const two = (value: number) => String(value).padStart(2, '0');
const showIso = (day: string) => day.split('-').reverse().join('.');
const WEEKDAYS = ['pazar', 'pazartesi', 'salı', 'çarşamba', 'perşembe', 'cuma', 'cumartesi'];
const label = (day: string) => `${showIso(day)} ${WEEKDAYS[new Date(`${day}T00:00:00.000Z`).getUTCDay()] ?? '(bu yıl takvimde yok)'}`;

export function calendarContent(year: number): ReviewContent | null {
  const calendar = officialCalendarOf(year);
  return calendar && {
    title: `${year} resmî tatil takvimi`,
    effect: 'Tebliğ süresinin kanuni son günü ve büro içi güvenli işlem günü bu listeyle hesaplanır. Onay yokken süre yine hesaplanır, yanında takvimin onaylanmadığı yazar.',
    lines: calendar.map(({ day, name, half }) => ({ label: label(day), value: half ? `${name} (yarım gün, 13.00'ten sonra tatil)` : name })),
    warnings: [
      '28 Ekim ve arife yarım gün sayılır: güvenli işlem günü olarak gösterilmez; kanuni son gün bu güne rastlarsa süre kendiliğinden uzatılmaz, avukata sorulur.',
      'Cumartesi resmî tatil değildir ve listede yazmaz; son gün cumartesiye rastlarsa süre izleyen iş günü biter (Yargıtay 12. HD 2018/8945 E., 2018/5010 K.).',
      'İdari izin ve sonradan ilan edilen tatiller listede yoktur.',
    ],
    sources: ['2429 sayılı Kanun m.1-3', 'Diyanet İşleri Başkanlığı dinî günler listesi (vakithesaplama.diyanet.gov.tr)'],
  };
}

const inYear = (row: OfficeHoliday, year: number) => !row.isVariable || row.year === year;

export function officeCalendarContent(rows: readonly OfficeHoliday[], year: number): ReviewContent {
  const own = [...new Map(rows.filter((row) => inYear(row, year)).map((row) => {
    const day = `${year}-${two(row.month)}-${two(row.day)}`;
    return [`${day}|${row.type}|${row.name}`, { day, name: row.name ?? 'Adsız', religious: row.type === 'RELIGIOUS' }] as const;
  })).values()].sort((a, b) => (a.day + a.name).localeCompare(b.day + b.name, 'tr'));
  const official = officialCalendarOf(year);
  const officialDays = new Set((official ?? []).map(({ day }) => day));
  const ownDays = new Set(own.map(({ day }) => day));
  const missing = (official ?? []).filter(({ day, half, religious }) => religious && !half && !ownDays.has(day));
  const extra = own.filter(({ day }) => official && !officialDays.has(day));
  return {
    title: `${year} büro tatil takvimi (Özel Günler ekranı)`,
    effect: 'Görev uyarılarındaki iş günü sayımında kullanılır; kanuni süreleri değiştirmez. Onay yokken büronun eklediği tatiller sayılmaz, uyarı daha erken çıkabilir.',
    lines: own.map(({ day, name }) => ({ label: label(day), value: name })),
    warnings: [
      ...(official ? [] : [`${year} yılının resmî listesi programda yok; karşılaştırılamadı.`]),
      ...(missing.length ? [`Resmî listede olup büro takviminde olmayan bayram günleri: ${missing.map(({ day }) => showIso(day)).join(', ')}.`] : []),
      ...(extra.length ? [`Büro takviminde olup resmî listede olmayan günler: ${extra.map(({ day, name }) => `${showIso(day)} ${name}`).join(', ')}.`] : []),
    ],
    sources: ['Büronun Özel Günler kayıtları', 'Karşılaştırma: 2429 sayılı Kanun ve Diyanet dinî günler listesi'],
  };
}

/** Onaya sunulan yıllar: resmî listesi olan yıllar ile büronun satır girdiği yıllar. Büro hiç gün girmemişse onaylanacak takvim yoktur. */
export const officeCalendarYears = (rows: readonly OfficeHoliday[]): number[] =>
  rows.length === 0 ? [] : [...new Set([...OFFICIAL_CALENDAR_YEARS, ...rows.flatMap((row) => (row.isVariable && row.year ? [row.year] : []))])].sort((a, b) => a - b);

/**
 * İş günü sayımında kullanılabilecek büro tatilleri: yalnız takvimi onaylı yılların satırları. Onaysız yılda hafta sonu ve tarihi sabit resmî
 * tatiller sayılmaya devam eder; beklenen iş geç değil, erken uyarılır.
 *
 * <remarks>Çağrıldığı yerler: TaskService.reviewAlerts, CaseTaskEscalationService.processOverdueReviewAlerts.</remarks>
 */
export async function approvedOfficeHolidays<T extends OfficeHoliday>(
  db: Pick<Prisma.TransactionClient, 'ownerConfirmation'>, tenantId: string, rows: readonly T[],
): Promise<{ rows: T[]; years: Set<number> }> {
  const contents = new Map(officeCalendarYears(rows).map((year) => [officeCalendarSubject(year), officeCalendarContent(rows, year)]));
  const confirmed = await confirmedSubjects(db, tenantId, contents);
  const years = new Set(officeCalendarYears(rows).filter((year) => confirmed.has(officeCalendarSubject(year))));
  return { years, rows: [...years].flatMap((year) => rows.filter((row) => inYear(row, year)).map((row) => ({ ...row, isVariable: true, year }))) };
}

/**
 * Süreye giren, takvimi onaylanmamış yıllar için gösterilen not; yıl yoksa null.
 *
 * <remarks>Çağrıldığı yerler: LegalPeriodCalculationService.termFor(), ThirdPartyService.getIhbarnameStatus().</remarks>
 */
export const calendarApprovalNote = (years: readonly number[]): string | null =>
  years.length ? `${years.join(' ve ')} tatil takvimi henüz onaylanmadı; günler onay bekleyen listeyle hesaplandı.` : null;

/** Sürenin geçtiği yıllardan resmî listesi olup onaylanmamış olanlar. */
export async function unapprovedCalendarYears(db: Pick<Prisma.TransactionClient, 'ownerConfirmation'>, tenantId: string, from: Date, to: Date): Promise<number[]> {
  const years = OFFICIAL_CALENDAR_YEARS.filter((year) => year >= from.getUTCFullYear() && year <= to.getUTCFullYear());
  const confirmed = await confirmedSubjects(db, tenantId, new Map(years.map((year) => [calendarSubject(year), calendarContent(year)!])));
  return years.filter((year) => !confirmed.has(calendarSubject(year)));
}
