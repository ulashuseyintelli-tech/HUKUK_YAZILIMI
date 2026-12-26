/**
 * TCMB kısa vadeli reeskont ve avans faiz oranları — resmî değişiklik tarihçesi (yüzde; `from` = yürürlük günü).
 *
 * Kaynak: https://www.tcmb.gov.tr/wps/wcm/connect/TR/TCMB+TR/Main+Menu/Temel+Faaliyetler/Para+Politikasi/Reeskont+ve+Avans+Faiz+Oranlari
 * Sayfa SHA-256: 59e5bdbb1677640e81db4ffb713f8e519a2458bc31bae75d705a32b140fe0f4f (24.12.2026 22:42 UTC).
 *
 * YALNIZ VERİ: çalışma zamanı okumaz; `derive3095RateRows` girdisidir. Yeni TCMB kararı SONA eklenir, eski satır değişmez;
 * `observedThrough` yalnız sayfa yeniden görülüp özeti yazıldığında ilerletilir (2027 satırı 31.12.2026 görülünce türetilir).
 */
import type { TcmbRateHistory } from './derive-3095-rates';

export const TCMB_REESKONT_AVANS_HISTORY: TcmbRateHistory = {
  observedThrough: '2026-12-24',
  changes: [
    { from: '2005-12-20', reeskont: 23, avans: 25 },
    { from: '2006-12-20', reeskont: 27, avans: 29 },
    { from: '2007-12-28', reeskont: 25, avans: 27 },
    { from: '2009-04-09', reeskont: 19, avans: 20 },
    { from: '2009-06-12', reeskont: 18, avans: 19 },
    { from: '2009-12-22', reeskont: 15, avans: 16 },
    { from: '2010-12-30', reeskont: 14, avans: 15 },
    { from: '2011-12-29', reeskont: 17, avans: 17.75 },
    { from: '2012-06-19', reeskont: 16, avans: 16.5 },
    { from: '2012-12-20', reeskont: 13.5, avans: 13.75 },
    { from: '2013-06-21', reeskont: 9.5, avans: 11 },
    { from: '2013-12-27', reeskont: 10.25, avans: 11.75 },
    { from: '2014-12-14', reeskont: 9, avans: 10.5 },
    { from: '2016-12-31', reeskont: 8.75, avans: 9.75 },
    { from: '2018-06-29', reeskont: 18.5, avans: 19.5 },
    { from: '2019-10-11', reeskont: 17.25, avans: 18.25 },
    { from: '2019-12-21', reeskont: 12.75, avans: 13.75 },
    { from: '2020-06-13', reeskont: 9, avans: 10 },
    { from: '2020-12-19', reeskont: 15.75, avans: 16.75 },
    { from: '2021-12-31', reeskont: 14.75, avans: 15.75 },
    { from: '2022-12-31', reeskont: 9.75, avans: 10.75 },
    { from: '2023-06-24', reeskont: 15.75, avans: 16.75 },
    { from: '2023-09-01', reeskont: 25.75, avans: 26.75 },
    { from: '2023-09-28', reeskont: 30.75, avans: 31.75 },
    { from: '2023-11-01', reeskont: 35.75, avans: 36.75 },
    { from: '2023-12-01', reeskont: 40.75, avans: 41.75 },
    { from: '2023-12-23', reeskont: 43.25, avans: 44.25 },
    { from: '2024-04-01', reeskont: 50.75, avans: 51.75 },
    { from: '2024-12-28', reeskont: 48.25, avans: 49.25 },
    { from: '2025-03-08', reeskont: 43.25, avans: 44.25 },
    { from: '2025-09-17', reeskont: 41.25, avans: 42.25 },
    { from: '2025-12-20', reeskont: 38.75, avans: 39.75 },
    { from: '2026-12-17', reeskont: 36.75, avans: 37.75 },
  ],
};
