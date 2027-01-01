import { BadRequestException } from '@nestjs/common';
import { toISO } from '../interest-engine/orchestration/claim-item-input';
import { isInterestClaimType } from './template-case-classification';

type Day = Date | string | null | undefined;
interface RecordedRow { interestStartDate?: Day; interestEndDate?: Day }

const dayOf = (value: Day): string | null => toISO(value ? new Date(value) : null);
const trDate = (iso: string): string => iso.split('-').reverse().join('.');

/**
 * Kayıtlı işlemiş faiz tutarının dönemi; günler yalnız kalemin kendi kaydından okunur. Başlangıç yazılı değilse ya da günler çelişiyorsa
 * (bitiş başlangıçtan sonra değil; takip öncesi faiz takip gününde ya da sonra başlıyor, takipten sonra bitiyor) dönem yoktur:
 * vade, takip günü ya da başka bir gün yerine konmaz. Takip günü bilinmiyorsa yalnız iki gün birbiriyle karşılaştırılır.
 */
/// <remarks>Çağrıldığı yerler: withRecordedInterestPeriod(), describeWithInterestPeriod().</remarks>
export function recordedInterestPeriod(type: string, row: RecordedRow, filingDate: string | null | undefined): { start: string; end?: string } | null {
  const [start, end] = [dayOf(row.interestStartDate), dayOf(row.interestEndDate)];
  if (!isInterestClaimType(type) || !start || (end && end <= start)) return null;
  const beforeFiling = filingDate && type.toUpperCase() !== 'POST_INTEREST';
  if (beforeFiling && (start >= filingDate || (end && end > filingDate))) return null;
  return { start, ...(end ? { end } : {}) };
}

const MONTHS = ['ocak', 'şubat', 'mart', 'nisan', 'mayıs', 'haziran', 'temmuz', 'ağustos', 'eylül', 'ekim', 'kasım', 'aralık'];
const WRITTEN_DAY = new RegExp(`(?<!\\d)(?:(\\d{4})-(\\d{2})-(\\d{2})|(\\d{1,2})[./-](\\d{1,2})[./-](\\d{4}|\\d{2})|(\\d{1,2}) (${MONTHS.join('|')}) (\\d{4}))(?!\\d)`, 'g');
const OF_DOCUMENT = /^(?: [a-zçğıöşü]{1,12})? (?:tarihli|vadeli|günlü)/;
/** "vade / temerrüt tarihinden itibaren" ve "(gün - takip tarihi)" da başlangıç söyler. */
const STARTS_AFTER = /^(?:(?:['’][dt][ae]n| tarihinden| gününden| itibaren)(?! önce)|(?: [a-zçğıöşü]{1,12}){1,2} (?:tarihinden|gününden) itibaren| ?[-–—] ?(?:takip|dava) (?:tarihi|günü))/;
const STARTS_BEFORE = /başla(?:ngıç|ngıcı|ma)(?: tarihi| günü)? ?[:=(]? ?$/;
/** "… tarihi itibarıyla işlemiş faiz" o güne kadar birikeni anlatır; başka "itibarıyla" yazımlarının rolü belirsizdir. */
const ENDS_AFTER = /^(?:(?: tarihi| günü)? itibar[ıi]yl[ae] işlemiş|['’]y?[ae](?![a-zçğıöşü])| tarihine| gününe| kadar)/;
const ENDS_BEFORE = /bitiş(?:i)?(?: tarihi| günü)? ?[:=(]? ?$/;

/** Açıklamanın faiz dönemi olarak söylediği günler. Belge günü ("… tarihli fatura") ve rolü anlaşılmayan gün dönem sayılmaz. */
/// <remarks>Çağrıldığı yerler: describeWithInterestPeriod(), assertDescribedPeriodMatches().</remarks>
function describedPeriod(description: string): { start?: string; end?: string } {
  const text = description.toLocaleLowerCase('tr-TR').split(/\s+/).join(' ');
  const days = [...text.matchAll(WRITTEN_DAY)].map((m) => {
    const [year, month, day] = m[1] ? [m[1], m[2], m[3]] : m[4] ? [m[6].length === 2 ? `20${m[6]}` : m[6], m[5], m[4]] : [m[9], String(MONTHS.indexOf(m[8]) + 1), m[7]];
    return { iso: `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`, from: m.index!, to: m.index! + m[0].length };
  });
  const [starts, ends]: [string[], string[]] = [[], []];
  days.forEach(({ iso, from, to }, index) => {
    const [before, after, next] = [text.slice(Math.max(0, from - 25), from), text.slice(to), days[index + 1]];
    if (OF_DOCUMENT.test(after)) return;
    const between = next ? text.slice(to, next.from) : '';
    const afterNext = next ? text.slice(next.to) : '';
    const range = next && !OF_DOCUMENT.test(afterNext) && (/^ ?[-–—] ?$/.test(between) || (/^(?: tarihi)? (?:ile|ilâ|ila|ve) $/.test(between) && /^(?: tarihi| tarihleri| günleri)? aras/.test(afterNext)));
    if (range) {
      starts.push(iso);
      ends.push(next.iso);
    } else if (STARTS_AFTER.test(after) || STARTS_BEFORE.test(before) || (/faizi? ?\($/.test(before) && after.startsWith(')'))) starts.push(iso);
    else if (ENDS_AFTER.test(after) || ENDS_BEFORE.test(before)) ends.push(iso);
  });
  return { start: starts.sort()[0], end: ends.sort()[ends.length - 1] };
}

/**
 * İşlemiş faizin açıklaması kayıttakinden başka bir dönem söylüyorsa hangisinin istendiği belirsizdir: iki gün yan yana yazılmaz,
 * biri sessizce seçilmez (soru 28-A), belge durur. Kayıtta olmayan gün çelişki değildir.
 */
/// <remarks>Çağrıldığı yerler: assertFilingOutput() → bütün takip belgeleri ve UYAP çıktıları; TemplateEngineService.normalizeClientDraft().</remarks>
export function assertDescribedPeriodMatches(description: string | null | undefined, type: string, row: RecordedRow): void {
  if (!description || !isInterestClaimType(type)) return;
  const written = describedPeriod(description);
  const differs = ([['başlangıcı', written.start, dayOf(row.interestStartDate)], ['bitişi', written.end, dayOf(row.interestEndDate)]] as const)
    .find(([, said, recorded]) => said && recorded && said !== recorded);
  if (!differs) return;
  const [name, said, recorded] = differs;
  throw new BadRequestException({
    code: 'ISLEMIS_FAIZ_DONEMI_CELISIYOR',
    message: `Belge üretilmedi: "${description}" kaleminde açıklama faizin ${name} için ${trDate(said!)}, kayıt ise ${trDate(recorded!)} diyor. Hangi günün istendiği belli değil; açıklamayı ya da kalemin faiz gününü düzeltin.`,
  });
}

/** İşlemiş faiz satırının adı, dönemiyle birlikte. Açıklamanın zaten söylediği gün ikinci kez yazılmaz, yalnız eksik gün eklenir. */
/// <remarks>
/// Çağrıldığı yerler:
/// - withRecordedInterestPeriod() → takip talebi, ödeme / icra emri (bütün biçimler) ve taslak
/// - UyapXmlService.buildAlacakKalemleri(), exportedClaims() → UYAP çıktılarının kalem açıklaması
/// </remarks>
export function describeWithInterestPeriod(description: string, type: string, row: RecordedRow, filingDate: string | null | undefined): string {
  const period = recordedInterestPeriod(type, row, filingDate);
  if (!period) return description;
  const written = describedPeriod(description);
  const start = written.start === period.start ? undefined : trDate(period.start);
  const end = !period.end || written.end === period.end ? undefined : trDate(period.end);
  if (!start && !end) return description;
  return `${description} (${start && end ? `${start} - ${end}` : start ? `başlangıç: ${start}` : `bitiş: ${end}`})`;
}

/**
 * Belgeye yazılacak kalem satırı: işlemiş faizde dönem satırın adına girer, kalemin vadesi düşer (vade faizin günü değildir; belgede
 * satırın yanındaki gün faizin günü diye okunur). Öteki satırlar değişmez.
 */
/// <remarks>Çağrıldığı yerler: filingClaimsOf(), TemplateEngineService.normalizeClientDraft().</remarks>
export function withRecordedInterestPeriod<T extends { type: string; description: string; dueDate?: string; interestStartDate?: string; interestEndDate?: string }>(row: T, filingDate: string): T {
  if (!isInterestClaimType(row.type)) return row;
  const period = recordedInterestPeriod(row.type, row, filingDate);
  return {
    ...row,
    description: describeWithInterestPeriod(row.description, row.type, row, filingDate),
    dueDate: undefined,
    interestStartDate: period?.start,
    interestEndDate: period?.end,
  };
}
