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

/** İşlemiş faiz satırının adı, dönemiyle birlikte. Avukatın yazdığı açıklama günleri zaten söylüyorsa ikinci kez yazılmaz. */
/// <remarks>
/// Çağrıldığı yerler:
/// - withRecordedInterestPeriod() → takip talebi, ödeme / icra emri (bütün biçimler) ve taslak
/// - UyapXmlService.buildAlacakKalemleri(), exportedClaims() → UYAP çıktılarının kalem açıklaması
/// </remarks>
export function describeWithInterestPeriod(description: string, type: string, row: RecordedRow, filingDate: string | null | undefined): string {
  const period = recordedInterestPeriod(type, row, filingDate);
  if (!period) return description;
  const days = [period.start, ...(period.end ? [period.end] : [])].map(trDate);
  if (days.every((day) => description.includes(day))) return description;
  return `${description} (${days.length === 2 ? days.join(' - ') : `başlangıç: ${days[0]}`})`;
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
