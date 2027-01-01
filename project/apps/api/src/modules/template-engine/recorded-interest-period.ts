import { BadRequestException } from '@nestjs/common';
import { toISO } from '../interest-engine/orchestration/claim-item-input';
import { describedDays, type DescribedDay } from './interest-description-days';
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

/**
 * Oranın değiştiği ara günler: bitişik dilimler ("15.11 - 30.11, 01.12 - 15.12") birlikte tek dönem söyler; yalnız ilk başlangıç ve son
 * bitiş kayıtla karşılaştırılır. Dilimler arasında boşluk ya da çakışma varsa her gün ayrı bakılır.
 */
function periodDays(days: DescribedDay[]): DescribedDay[] {
  const ranged = days.filter((day) => day.range !== undefined);
  const contiguous = ranged.every((day, i) => i === 0 || (day.role === 'BITIS' ? day.iso > ranged[i - 1].iso : [0, 1].includes((Date.parse(day.iso) - Date.parse(ranged[i - 1].iso)) / 86_400_000)));
  return contiguous ? days.filter((day) => day.range === undefined || day === ranged[0] || day === ranged[ranged.length - 1]) : days;
}

/** Günün kayıtla uyuşmama nedeni; uyumluysa ya da alacağın kendi günüyse null. */
function dayConflict({ iso, role, notAfter, included, filing }: DescribedDay, start: string | null, end: string | null, filingDate: string | null | undefined): string | null {
  const said = trDate(iso);
  const recordedAs = iso === start ? `; ${said} kayıtta başlangıç günüdür` : iso === end ? `; ${said} kayıtta bitiş günüdür` : '';
  const differs = (name: string, recorded: string) => `açıklama ${name} için ${said}, kayıt ise ${trDate(recorded)} diyor${recordedAs}`;
  if (role === 'ALACAK') {
    const bound = notAfter && (notAfter === 'BASLANGIC' ? start : end ?? filingDate);
    return bound && iso > bound ? `açıklama faizin ${notAfter === 'BASLANGIC' ? 'başlangıcını' : 'bitişini'} ${said} tarihli belgeden sonraki bir güne bağlıyor, kayıt ise ${trDate(bound)} diyor` : null;
  }
  if (role === 'BASLANGIC') {
    if (start) return iso === start ? null : differs('faizin başlangıcı', start);
    return iso < end! ? null : `açıklama faizin başlangıcı için ${said} diyor, kayıttaki bitiş ise ${trDate(end!)}`;
  }
  if (included && iso === (end ?? filingDate)) return `açıklama bitiş gününü (${said}) faize dahil sayıyor, kayıtta ise bitiş günü faize dahil değildir`;
  if (role === 'BITIS') {
    if (filing && filingDate && iso !== filingDate) return differs('takip günü', filingDate);
    if (end) return iso === end ? null : differs('faizin bitişi', end);
    return iso === filingDate && iso > start! ? null : `açıklama faizin bitişi için ${said} diyor, kayıtta ise bitiş günü yazılı değil${recordedAs}`;
  }
  if (role === 'TAKIP' && filingDate) return iso === filingDate ? null : differs('takip günü', filingDate);
  if ([start, end, filingDate].includes(iso)) return null;
  const period = start && end ? `${trDate(start)} - ${trDate(end)}` : start ? `başlangıç: ${trDate(start)}` : `bitiş: ${trDate(end!)}`;
  return `açıklamadaki ${said} günü kayıttaki faiz dönemiyle (${period}) uyuşmuyor ve neyin günü olduğu yazılı değil`;
}

/**
 * Kaydında faiz günü olan işlemiş faizin açıklamasındaki her açık gün ya kayıtla uyumludur ya da cümlede açıkça alacağın kendisine
 * aittir; değilse hangi dönemin istendiği belirsizdir: iki gün yan yana yazılmaz, biri sessizce seçilmez (soru 28-A), belge durur.
 * Kayıtta hiç faiz günü yoksa karşılaştırılacak dönem yoktur.
 */
/// <remarks>Çağrıldığı yerler: assertFilingOutput() → bütün takip belgeleri ve UYAP çıktıları; TemplateEngineService.normalizeClientDraft().</remarks>
export function assertDescribedPeriodMatches(description: string | null | undefined, type: string, row: RecordedRow, filingDate: string | null | undefined): void {
  const [start, end] = [dayOf(row.interestStartDate), dayOf(row.interestEndDate)];
  if (!description || !isInterestClaimType(type) || (!start && !end)) return;
  const days = periodDays(describedDays(description, [start, end ?? filingDate].filter((day): day is string => Boolean(day))));
  for (const day of days) {
    const conflict = dayConflict(day, start, end, filingDate);
    if (!conflict) continue;
    throw new BadRequestException({
      code: 'ISLEMIS_FAIZ_DONEMI_CELISIYOR',
      message: `Belge üretilmedi: "${description}" kaleminde ${conflict}. Hangi günün istendiği belli değil. Açıklamadaki günü ya da kalemin faiz gününü düzeltin; gün alacağın kendisine aitse açıklamada bunu yazın (örneğin "${trDate(day.iso)} tarihli fatura").`,
    });
  }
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
  const days = describedDays(description, [period.start, period.end ?? filingDate].filter((day): day is string => Boolean(day)));
  const says = (role: DescribedDay['role'], iso: string) => days.some((day) => day.role === role && day.iso === iso);
  const start = says('BASLANGIC', period.start) ? undefined : trDate(period.start);
  const end = !period.end || says('BITIS', period.end) ? undefined : trDate(period.end);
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
