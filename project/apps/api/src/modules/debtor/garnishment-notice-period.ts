import { turkeyCalendarDate, turkeyToday } from '@/common/turkey-calendar';
import { addCalendarDays, calendarDay, executionPeriod, showDay } from '../legal-deadline/execution-period';
import { GARNISHMENT_NOTICE_PERIODS } from '../legal-deadline/legal-period-rule-matrix';

/**
 * 89 ihbarnamelerinin süresi (2004 s. İİK m. 89; mevzuat.gov.tr, 31.12.2026'da okundu): üçüncü kişi, ihbarnamenin KENDİSİNE TEBLİĞİNDEN
 * itibaren birinci ve ikincide yedi, üçüncüde on beş gün içinde itiraz eder, öder ya da dava açar. Gönderim günü süreyi başlatmaz.
 * Tebliğ günü kayıtlı değilse süre başlamamış sayılır ve sonraki ihbarname üretilmez.
 */
export type NoticeStage = '89_1' | '89_2' | '89_3';
export type NoticeRecord = { readonly [K in `ihbarname${NoticeStage}_${'date' | 'served_on'}`]?: Date | string | null } & { readonly responseDate?: Date | string | null };

const DAYS: Record<NoticeStage, number> = { '89_1': GARNISHMENT_NOTICE_PERIODS.first, '89_2': GARNISHMENT_NOTICE_PERIODS.second, '89_3': GARNISHMENT_NOTICE_PERIODS.third };
export const NEXT_NOTICE: Record<NoticeStage, NoticeStage | null> = { '89_1': '89_2', '89_2': '89_3', '89_3': null };

export const noticeName = (stage: NoticeStage): string => stage.replace('_', '/');
const dayOf = (value: Date | string | null | undefined): string | null => (value ? turkeyCalendarDate(new Date(value)) : null);
export const noticeDayOf = (record: NoticeRecord, stage: NoticeStage): string | null => dayOf(record[`ihbarname${stage}_date`]);
export const servedDayOf = (record: NoticeRecord, stage: NoticeStage): string | null => dayOf(record[`ihbarname${stage}_served_on`]);

export interface NoticePeriod {
  /** Sürenin ilk günü (YYYY-MM-DD): tebliğin ertesi. */
  readonly firstDay: string;
  /** Sürenin son günü (YYYY-MM-DD); resmî tatile ya da cumartesiye rastlıyorsa izleyen iş günü. */
  readonly lastDay: string;
  /** Bugünden son güne kalan gün; son gün 0, süre dolduysa eksi. */
  readonly daysLeft: number;
  readonly holidayNote: string | null;
}

/**
 * İhbarnamenin süresi; tebliğ günü yoksa null (süre başlamadı).
 *
 * <remarks>Çağrıldığı yerler: ThirdPartyService.getIhbarnameStatus() / getOverdueIhbarnames(), previousNoticeBlock().</remarks>
 */
export function noticePeriod(record: NoticeRecord, stage: NoticeStage): NoticePeriod | null {
  const served = servedDayOf(record, stage);
  if (!served) return null;
  const { firstDay, lastDay, holidayNote } = executionPeriod(new Date(`${served}T00:00:00.000Z`), DAYS[stage]);
  const today = new Date(`${turkeyToday()}T00:00:00.000Z`);
  return { firstDay: firstDay.toISOString().slice(0, 10), lastDay: lastDay.toISOString().slice(0, 10), daysLeft: Math.round((lastDay.getTime() - today.getTime()) / 86_400_000), holidayNote };
}

/**
 * Üçüncü kişinin cevabı bu ihbarnameye süresinde verilmiş mi? İkinci ve üçüncü ihbarnamenin gününden ÖNCEKİ cevap o ihbarnameye verilmiş
 * sayılmaz; tebliğ gününden önceki cevap, ihbarname çıkmışsa sayılır (kuşkuda sonraki ihbarname kapalı kalır). Tebliğ günü yoksa sürenin
 * dolduğu söylenemez, cevap süresinde kabul edilir.
 */
/// <remarks>Çağrıldığı yerler: timelyAnswerStage(), previousNoticeBlock().</remarks>
function answeredInTime(record: NoticeRecord, stage: NoticeStage): boolean {
  const answered = dayOf(record.responseDate);
  const sent = noticeDayOf(record, stage);
  if (!answered || !sent || (stage !== '89_1' && answered < sent)) return false;
  const period = noticePeriod(record, stage);
  return !period || answered <= period.lastDay;
}

/** Cevabın süresinde verildiği ihbarname; cevap yoksa ya da çıkan bütün ihbarnamelere göre geçse null. */
/// <remarks>Çağrıldığı yerler: ThirdPartyService.getIhbarnameStatus() / getOverdueIhbarnames().</remarks>
export const timelyAnswerStage = (record: NoticeRecord): NoticeStage | null => (['89_1', '89_2', '89_3'] as const).find((stage) => answeredInTime(record, stage)) ?? null;

export interface NoticeBlock { readonly code: 'IHBARNAME_TARIHI_EKSIK' | 'TEBLIG_GUNU_EKSIK' | 'IHBARNAME_SURESI_DOLMADI' | 'IHBARNAMEYE_CEVAP_VAR'; readonly message: string }

/**
 * Bu aşamanın ihbarnamesini engelleyen neden: önceki ihbarnamenin tarihi ya da tebliğ günü yok, ya da süresi dolmadı. Engel yoksa null.
 * Üçüncü kişi önceki ihbarnameye süresinde cevap vermişse sonraki ihbarname çıkmaz (İİK m. 89/3: "itiraz etmezse"). 89/1'e geç verilen
 * cevap 89/2'ye verilmiş sayılmaz.
 * Süre, bu aşamanın kayıtlı ihbarname gününe (yoksa bugüne) göre dolmuş olmalıdır; ileri tarihli kayıt bugünden sonrasını açmaz.
 *
 * <remarks>
 * Çağrıldığı yerler: ThirdPartyService.getIhbarnameStatus() / recordIhbarname(), DocumentService.ihbarname89_2() / ihbarname89_3(),
 * SchedulerService.checkIhbarnameDeadlines() ve getStatus().
 * </remarks>
 */
export function previousNoticeBlock(record: NoticeRecord, stage: NoticeStage): NoticeBlock | null {
  const name = noticeName(stage);
  for (const previous of (['89_1', '89_2'] as const).filter((candidate) => candidate < stage)) {
    if (!noticeDayOf(record, previous)) {
      return { code: 'IHBARNAME_TARIHI_EKSIK', message: `${noticeName(previous)} ihbarnamesinin tarihi girilmemiş: ${name} hazırlanamaz.` };
    }
    const period = noticePeriod(record, previous);
    if (!period) return { code: 'TEBLIG_GUNU_EKSIK', message: `${noticeName(previous)} tebliğ günü girilmemiş: süre başlamadı, ${name} hazırlanamaz.` };
    if (answeredInTime(record, previous)) {
      return { code: 'IHBARNAMEYE_CEVAP_VAR', message: `Üçüncü kişi ${noticeName(previous)} ihbarnamesine süresinde, ${showDay(new Date(dayOf(record.responseDate)!))} günü cevap vermiş: ${name} hazırlanamaz. Cevabı değerlendirin.` };
    }
    const today = turkeyToday();
    const recorded = noticeDayOf(record, NEXT_NOTICE[previous]!);
    const day = recorded && recorded < today ? recorded : today;
    if (day <= period.lastDay) {
      return { code: 'IHBARNAME_SURESI_DOLMADI', message: `${noticeName(previous)} süresi ${showDay(new Date(period.lastDay))} günü bitiyor: ${name} bu gün geçmeden hazırlanamaz.${period.holidayNote ? ` ${period.holidayNote}` : ''}` };
    }
  }
  return null;
}

/**
 * Önceki ihbarnamenin süresi dolmadan çıkmış görünen ihbarname: tebliğ günü sonradan düzeltilince kayıtlı sıra bozulabilir. Yoksa null.
 *
 * <remarks>Çağrıldığı yerler: ThirdPartyService.getIhbarnameStatus().</remarks>
 */
export function earlyNoticeWarning(record: NoticeRecord, stage: NoticeStage): string | null {
  for (const previous of (['89_1', '89_2'] as const).filter((candidate) => candidate < stage)) {
    const next = NEXT_NOTICE[previous]!;
    const day = noticeDayOf(record, next);
    const period = noticePeriod(record, previous);
    if (day && period && day <= period.lastDay) {
      return `${noticeName(next)} günü (${showDay(new Date(day))}), ${noticeName(previous)} süresi ${showDay(new Date(period.lastDay))} günü dolmadan önce. Sonraki adım kapalı; günleri kontrol edin, avukat değerlendirsin.`;
    }
  }
  return null;
}

/**
 * Cevabın ait olduğu aşama: cevap günü yürüyen son ihbarname. Cevap günü bütün ihbarnamelerden önceyse ilk kayıtlı aşama; ihbarname yoksa null.
 *
 * <remarks>Çağrıldığı yerler: ThirdPartyService.recordResponse(), lateResponseNote().</remarks>
 */
export function answeredStage(record: NoticeRecord, responseDay: string): NoticeStage | null {
  const sent = (['89_1', '89_2', '89_3'] as const).filter((stage) => noticeDayOf(record, stage));
  return sent.filter((stage) => noticeDayOf(record, stage)! <= responseDay).at(-1) ?? sent[0] ?? null;
}

/**
 * Zinciri tamamlayan cevabın süresi bilinmiyorsa ya da günü ihbarnameyle bağdaşmıyorsa bunu söyler. Geç cevap zinciri tamamlamaz; notu
 * getIhbarnameStatus() yazar.
 *
 * <remarks>Çağrıldığı yerler: ThirdPartyService.getIhbarnameStatus().</remarks>
 */
export function lateResponseNote(record: NoticeRecord, response: Date | string): string {
  const day = dayOf(response)!;
  const stage = answeredStage(record, day);
  if (!stage) return '. Kayıtlı ihbarname yok; kaydı kontrol edin.';
  const before = ([['gününden', noticeDayOf(record, stage)], ['tebliğ gününden', servedDayOf(record, stage)]] as const).find(([, start]) => start && day < start);
  if (before) return `. Cevap günü ${showDay(new Date(day))}, ${noticeName(stage)} ${before[0]} (${showDay(new Date(before[1]!))}) önce; kaydı kontrol edin.`;
  if (!noticePeriod(record, stage)) return `. ${noticeName(stage)} tebliğ günü girilmediği için cevabın süresinde olup olmadığı bilinmiyor.`;
  return '';
}

/**
 * Süresi dolmuş OLABİLECEK kayıtların veritabanı süzgeci: tebliğ günü var ve üstünden süre kadar gün geçmiş. Tatile rastlayan son gün
 * burada bilinmez; kesin sonuç `noticePeriod()` ile alınır.
 *
 * <remarks>Çağrıldığı yerler: ThirdPartyService.getOverdueIhbarnames(), SchedulerService.checkIhbarnameDeadlines() ve getStatus().</remarks>
 */
export const servedLongEnough = (stage: NoticeStage): { not: null; lt: Date } => ({ not: null, lt: addCalendarDays(calendarDay(new Date()), -DAYS[stage]) });
