import { TCMB_REESKONT_AVANS_HISTORY } from '../src/modules/interest-engine/rates/tcmb-reeskont-avans';
import { TTK_1530_RATE_TABLE } from '../src/modules/interest-engine/rates/ttk-1530-rate-table';

/**
 * TCMB'nin iki oran sayfasının sentetik karşılığı: gerçek sayfayla aynı tablo biçimi (31.12.2026'da görüldü), kayıtlı tarihçe + testin
 * eklediği satırlar. Gerçek sunucuya istek atılmaz.
 */
const day = (iso: string) => iso.split('-').reverse().join('.');
const number = (value: number) => value.toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const page = (header: string[], rows: string[][]) =>
  `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><table><tr><td>menü</td></tr></table><table id="midTable">
<tr class="MerkezBankasiTableHeader">${header.map((cell) => `<td><p>${cell}</p></td>`).join('')}</tr>
${rows.map((row) => `<tr>${row.map((cell) => `<td>&nbsp;${cell}</td>`).join('')}</tr>`).join('\n')}
</table></body></html>`;

/** [gün, reeskont, avans] */
export const reeskontAvansPage = (...extra: Array<[string, number, number]>): string => page(
  ['Yürürlük Tarihi', 'Reeskont İşlemlerinde Uygulanan İskonto Oranı (%)', 'Avans İşlemlerinde Uygulanan Faiz Oranı (%)'],
  [['1990-01-01', 40, 45] as [string, number, number], ...TCMB_REESKONT_AVANS_HISTORY.changes.map((c): [string, number, number] => [c.from, c.reeskont, c.avans]), ...extra]
    .map(([from, reeskont, avans]) => [day(from), number(reeskont), number(avans)]),
);

/** [yıl, oran, asgari giderim] */
export const ttk1530Page = (...extra: Array<[number, number, number]>): string => page(
  ['Yürürlük Tarihi', 'Temerrüt Faiz Oranı (%)', 'Asgari Giderim Tutarı (TL)'],
  [...TTK_1530_RATE_TABLE.map((r): [number, number, number] => [r.year, r.percent, r.minimumRecovery]), ...extra]
    .map(([year, percent, amount]) => [`01.01.${year}`, number(percent), number(amount)]),
);
