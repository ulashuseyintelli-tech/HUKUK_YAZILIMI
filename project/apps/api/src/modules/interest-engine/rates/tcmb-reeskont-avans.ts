/**
 * TCMB kısa vadeli reeskont ve avans faiz oranları — resmî değişiklik tarihçesi (yüzde; `from` = yürürlük günü).
 *
 * Kaynak: https://www.tcmb.gov.tr/wps/wcm/connect/TR/TCMB+TR/Main+Menu/Temel+Faaliyetler/Para+Politikasi/Reeskont+ve+Avans+Faiz+Oranlari
 * Sayfa SHA-256: 59e5bdbb1677640e81db4ffb713f8e519a2458bc31bae75d705a32b140fe0f4f (24.12.2026 22:42 UTC;
 * 27.12.2026 ve 31.12.2026 07:56 UTC'de yeniden görüldü, özet aynı). 17.12.2026 satırı tebliğ metninden de okundu:
 * https://www.resmigazete.gov.tr/eskiler/2026/12/20261217-4.pdf (reeskont 36,75, avans 37,75; yayım günü yürürlükte). `gazette`: tebliğin Resmî Gazete günü ve sayısı.
 * 2004 öncesi satırlar yalnız sayfada görüldü, tebliğ metni açılmadı; bu yüzden tabloya alınmadı.
 *
 * YALNIZ VERİ: `derive3095RateRows` girdisidir (rates/verified-rate-catalog.ts) ve eşitlemede TCMB yanıtını denetler. Yeni TCMB kararı SONA eklenir, eski satır değişmez;
 * `observedThrough` yalnız sayfa yeniden görülüp özeti yazıldığında ilerletilir (2027 satırı 31.12.2026 görülünce türetilir).
 */
import type { TcmbRateHistory } from './derive-3095-rates';

export const TCMB_REESKONT_AVANS_PAGE =
  'https://www.tcmb.gov.tr/wps/wcm/connect/TR/TCMB+TR/Main+Menu/Temel+Faaliyetler/Para+Politikasi/Reeskont+ve+Avans+Faiz+Oranlari';
/** Tarihçenin resmî sayfayla karşılaştırıldığı gün. */
export const TCMB_REESKONT_AVANS_VERIFIED_AT = '2026-12-27';

export const TCMB_REESKONT_AVANS_HISTORY: TcmbRateHistory = {
  observedThrough: '2026-12-24',
  changes: [
    { from: '2004-06-15', reeskont: 38, avans: 42, gazette: ['2004-06-15', '25493'] },
    { from: '2005-01-13', reeskont: 32, avans: 35, gazette: ['2005-01-13', '25699'] },
    { from: '2005-05-25', reeskont: 28, avans: 30, gazette: ['2005-05-25', '25825'] },
    { from: '2005-12-20', reeskont: 23, avans: 25, gazette: ['2005-12-20', '26029'] },
    { from: '2006-12-20', reeskont: 27, avans: 29, gazette: ['2006-12-20', '26382'] },
    { from: '2007-12-28', reeskont: 25, avans: 27, gazette: ['2007-12-28', '26740'] },
    { from: '2009-04-09', reeskont: 19, avans: 20, gazette: ['2009-04-09', '27195'] },
    { from: '2009-06-12', reeskont: 18, avans: 19, gazette: ['2009-06-12', '27256'] },
    { from: '2009-12-22', reeskont: 15, avans: 16, gazette: ['2009-12-22', '27440'] },
    { from: '2010-12-30', reeskont: 14, avans: 15, gazette: ['2010-12-30', '27801'] },
    { from: '2011-12-29', reeskont: 17, avans: 17.75, gazette: ['2011-12-29', '28157'] },
    { from: '2012-06-19', reeskont: 16, avans: 16.5, gazette: ['2012-06-19', '28328'] },
    { from: '2012-12-20', reeskont: 13.5, avans: 13.75, gazette: ['2012-12-20', '28503'] },
    { from: '2013-06-21', reeskont: 9.5, avans: 11, gazette: ['2013-06-21', '28684'] },
    { from: '2013-12-27', reeskont: 10.25, avans: 11.75, gazette: ['2013-12-27', '28864'] },
    { from: '2014-12-14', reeskont: 9, avans: 10.5, gazette: ['2014-12-14', '29205'] },
    { from: '2016-12-31', reeskont: 8.75, avans: 9.75, gazette: ['2016-12-31', '29935'] },
    { from: '2018-06-29', reeskont: 18.5, avans: 19.5, gazette: ['2018-06-29', '30463'] },
    { from: '2019-10-11', reeskont: 17.25, avans: 18.25, gazette: ['2019-10-11', '30915'] },
    { from: '2019-12-21', reeskont: 12.75, avans: 13.75, gazette: ['2019-12-21', '30985'] },
    { from: '2020-06-13', reeskont: 9, avans: 10, gazette: ['2020-06-13', '31154'] },
    { from: '2020-12-19', reeskont: 15.75, avans: 16.75, gazette: ['2020-12-19', '31339'] },
    { from: '2021-12-31', reeskont: 14.75, avans: 15.75, gazette: ['2022-01-02', '31707'] },
    { from: '2022-12-31', reeskont: 9.75, avans: 10.75, gazette: ['2022-12-31', '32060'] },
    { from: '2023-06-24', reeskont: 15.75, avans: 16.75, gazette: ['2023-06-24', '32231'] },
    { from: '2023-09-01', reeskont: 25.75, avans: 26.75, gazette: ['2023-09-01', '32296'] },
    { from: '2023-09-28', reeskont: 30.75, avans: 31.75, gazette: ['2023-09-28', '32323'] },
    { from: '2023-11-01', reeskont: 35.75, avans: 36.75, gazette: ['2023-11-01', '32356'] },
    { from: '2023-12-01', reeskont: 40.75, avans: 41.75, gazette: ['2023-12-01', '32386'] },
    { from: '2023-12-23', reeskont: 43.25, avans: 44.25, gazette: ['2023-12-23', '32408'] },
    { from: '2024-04-01', reeskont: 50.75, avans: 51.75, gazette: ['2024-04-01', '32507'] },
    { from: '2024-12-28', reeskont: 48.25, avans: 49.25, gazette: ['2024-12-28', '32766'] },
    { from: '2025-03-08', reeskont: 43.25, avans: 44.25, gazette: ['2025-03-08', '32835'] },
    { from: '2025-09-17', reeskont: 41.25, avans: 42.25, gazette: ['2025-09-17', '33020'] },
    { from: '2025-12-20', reeskont: 38.75, avans: 39.75, gazette: ['2025-12-20', '33113'] },
    { from: '2026-12-17', reeskont: 36.75, avans: 37.75, gazette: ['2026-12-17', '33463'] },
  ],
};
