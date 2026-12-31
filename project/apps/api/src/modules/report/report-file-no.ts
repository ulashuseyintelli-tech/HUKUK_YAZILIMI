/** Dosya numarasının karşılaştırma biçimi: Türkçe büyük / küçük harf ayrımı yok, i ile ı aynı sayılır. */
export const foldFileNo = (value: string): string => value.normalize('NFC').toLocaleLowerCase('tr-TR').replace(/ı/g, 'i');

/**
 * Numaranın veritabanı deseni. Prisma'nın harf duyarsız eşitliği ILIKE çalıştırır: `%`, `_` ve `\` kaçırılır. ILIKE'ın harf eşlemesi
 * veritabanı yereline bağlı olduğundan i / ı ve ASCII dışı harfler tek karakterlik joker olur; kesin eşleşme `foldFileNo` ile süzülür.
 *
 * <remarks>Çağrıldığı yerler: ReportService.getCasesWithSummary() → GET /reports/cases-with-summary?fileNo=</remarks>
 */
export const fileNoPattern = (value: string): string =>
  Array.from(value.normalize('NFC'), (char) => (/[\\%_]/.test(char) ? `\\${char}` : /[iIıİ]|[^\x00-\x7f]/.test(char) ? '_' : char)).join('');
