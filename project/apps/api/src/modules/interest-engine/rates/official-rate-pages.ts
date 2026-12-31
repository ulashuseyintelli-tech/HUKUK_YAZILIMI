/**
 * TCMB'nin iki resmî sayfasını okuyan saf ayrıştırıcı (ağ yok): "Reeskont ve Avans Faiz Oranları" ve "TTK Md. 1530".
 * Başlık, sütun sayısı, tarih ya da sayı beklenenden farklıysa HİÇBİR satır dönmez, hata verir: eksik okunan tablodan aday çıkmaz.
 *
 * <remarks>Çağrıldığı yer: RateSyncService (resmî kaynak denetimi).</remarks>
 */
import type { TcmbRateChange } from './derive-3095-rates';

export class OfficialPageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OfficialPageError';
  }
}

const cellText = (html: string): string => html.replace(/<[^>]*>/g, ' ').replace(/&nbsp;|&#160;|\u00a0/gi, ' ').replace(/\s+/g, ' ').trim();

/** Başlığı tanınan tablonun [tarih, sayı, sayı] satırları; tarihe göre artan. */
function tableRows(html: string, titles: readonly [RegExp, RegExp, RegExp]): Array<[string, number, number]> {
  for (const [table] of html.matchAll(/<table\b[\s\S]*?<\/table>/gi)) {
    const rows = [...table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map(([, row]) => [...row.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(([, cell]) => cellText(cell)));
    const [header, ...body] = rows;
    if (header?.length !== 3 || !titles.every((title, i) => title.test(header[i]))) continue;
    const parsed = body.map((cells): [string, number, number] => {
      const day = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(cells[0] ?? '');
      const iso = day ? `${day[3]}-${day[2]}-${day[1]}` : '';
      const numbers = cells.slice(1).map((cell) => (/^(\d{1,3}(\.\d{3})+|\d+)(,\d{1,2})?$/.test(cell) ? Number(cell.replace(/\./g, '').replace(',', '.')) : NaN));
      if (cells.length !== 3 || !day || Number.isNaN(Date.parse(iso)) || !new Date(iso).toISOString().startsWith(iso) || !numbers.every((n) => n > 0)) {
        throw new OfficialPageError('resmî sayfadaki tablonun bir satırı okunamadı');
      }
      return [iso, numbers[0], numbers[1]];
    });
    if (parsed.length === 0 || parsed.some(([day], i) => i > 0 && day <= parsed[i - 1][0])) throw new OfficialPageError('resmî sayfadaki tablo boş ya da tarih sırası bozuk');
    return parsed;
  }
  throw new OfficialPageError('resmî sayfada beklenen oran tablosu bulunamadı');
}

export const parseReeskontAvansPage = (html: string): TcmbRateChange[] =>
  tableRows(html, [/Tarihi/i, /Reeskont.*Oran/i, /Avans.*Oran/i]).map(([from, reeskont, avans]) => {
    if (reeskont >= 100 || avans >= 100) throw new OfficialPageError('resmî sayfadaki oran yüzde olarak okunamadı');
    return { from, reeskont, avans };
  });

export interface Ttk1530PageRow {
  year: number;
  percent: number;
  minimumRecovery: number;
}

export const parseTtk1530Page = (html: string): Ttk1530PageRow[] =>
  tableRows(html, [/Tarihi/i, /Temerr.t Faiz Oran/i, /Asgari Giderim Tutar/i]).map(([from, percent, minimumRecovery]) => {
    if (!from.endsWith('-01-01') || percent >= 100) throw new OfficialPageError('resmî sayfadaki TTK m.1530 satırı beklenen biçimde değil');
    return { year: Number(from.slice(0, 4)), percent, minimumRecovery };
  });
