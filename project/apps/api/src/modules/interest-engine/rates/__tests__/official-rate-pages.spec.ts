import { reeskontAvansPage, ttk1530Page } from '../../../../../test/official-rate-page-html';
import { parseReeskontAvansPage, parseTtk1530Page } from '../official-rate-pages';
import { TCMB_REESKONT_AVANS_HISTORY } from '../tcmb-reeskont-avans';

describe('TCMB resmî sayfalarının okunması (S3-B; ağ yok)', () => {
  it('iki tablo gün, oran ve TL tutarıyla okunur; menü tablosu atlanır', () => {
    const rates = parseReeskontAvansPage(reeskontAvansPage(['2027-01-05', 30.5, 31.5]));
    expect(rates.slice(-2)).toEqual([{ from: '2026-12-17', reeskont: 36.75, avans: 37.75 }, { from: '2027-01-05', reeskont: 30.5, avans: 31.5 }]);
    expect(rates.slice(1, -1)).toEqual(TCMB_REESKONT_AVANS_HISTORY.changes.map(({ from, reeskont, avans }) => ({ from, reeskont, avans })));
    expect(parseTtk1530Page(ttk1530Page([2027, 40, 2777.43])).slice(-2)).toEqual([
      { year: 2026, percent: 43, minimumRecovery: 2020 }, { year: 2027, percent: 40, minimumRecovery: 2777.43 },
    ]);
  });

  it.each<[string, (html: string) => string, RegExp]>([
    ['tablo başlığı değişmiş', (html) => html.replace('Avans İşlemlerinde', 'Başka İşlemlerde'), /tablosu bulunamadı/],
    ['bir oran okunamıyor', (html) => html.replace('36,75', 'otuz altı'), /satırı okunamadı/],
    ['olmayan gün', (html) => html.replace('17.12.2026', '31.02.2026'), /satırı okunamadı/],
    ['tarih sırası bozuk', (html) => html.replace('17.12.2026', '17.12.2001'), /tarih sırası bozuk/],
    ['eksik sütun', (html) => html.replace('<td>&nbsp;37,75</td>', ''), /satırı okunamadı/],
  ])('%s: hiçbir satır dönmez', (_name, change, message) => {
    const html = change(reeskontAvansPage());
    expect(html).not.toBe(reeskontAvansPage());
    expect(() => parseReeskontAvansPage(html)).toThrow(message);
  });
});
