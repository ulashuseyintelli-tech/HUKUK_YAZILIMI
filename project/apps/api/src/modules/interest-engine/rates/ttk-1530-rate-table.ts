/**
 * TTK m.1530/7 — TCMB'nin her yıl ocak ayında ilan ettiği geç ödeme faiz oranı (yüzde) ve asgari giderim tutarı (TL), kaynağıyla.
 * İkisi de avanstan TÜRETİLMEZ; ayrı ayrı onaylanır.
 *
 * Kaynak: TCMB "TTK Md. 1530" sayfası (`TTK_1530_PAGE`, SHA-256
 * a42a15db9ab0cd01a3934c22f830446d5136d009fe2b24b11587e10519ea7113) + satırdaki Resmî Gazete tebliği; 27.12.2026'da görüldü,
 * 31.12.2026'da sayfanın özeti aynıydı.
 * 01.07.2012 – 31.12.2012 dönemi doğrulanamadı: satırı yoktur, o dönemde hesap durur. Yeni yıl tebliğ görülmeden eklenmez.
 *
 * YALNIZ VERİ. Tüketici: rates/verified-rate-catalog.ts.
 */
export const TTK_1530_PAGE = 'https://www.tcmb.gov.tr/wps/wcm/connect/TR/TCMB+TR/Main+Menu/Istatistikler/Piyasa+Verileri/TTK+Md.+1530';
export const TTK_1530_VERIFIED_AT = '2026-12-27';

export interface Ttk1530YearRate {
  year: number;
  /** Yüzde. */
  percent: number;
  /** Alacağın tahsili masrafları için istenebilecek asgari giderim tutarı (TL). */
  minimumRecovery: number;
  /** Tebliğin Resmî Gazete günü (ISO) ve sayısı. */
  gazette: readonly [date: string, number: string];
  url: string;
}

export const TTK_1530_RATE_TABLE: readonly Ttk1530YearRate[] = [
  { year: 2013, percent: 15, minimumRecovery: 95, gazette: ['2012-12-29', '28512'], url: 'https://www.resmigazete.gov.tr/eskiler/2012/12/20121229-21.htm' },
  { year: 2014, percent: 12.75, minimumRecovery: 120, gazette: ['2014-01-25', '28893'], url: 'https://www.resmigazete.gov.tr/eskiler/2014/01/20140125-14.htm' },
  { year: 2015, percent: 11.5, minimumRecovery: 120, gazette: ['2015-01-01', '29223'], url: 'https://www.resmigazete.gov.tr/eskiler/2015/01/20150101-14.htm' },
  { year: 2016, percent: 11.5, minimumRecovery: 130, gazette: ['2015-12-31', '29579 (4. mükerrer)'], url: 'https://www.resmigazete.gov.tr/eskiler/2015/12/20151231M4-37.htm' },
  { year: 2017, percent: 10.75, minimumRecovery: 150, gazette: ['2017-01-02', '29936'], url: 'https://www.resmigazete.gov.tr/eskiler/2017/01/20170102-8.htm' },
  { year: 2018, percent: 10.75, minimumRecovery: 185, gazette: ['2018-01-01', '30288'], url: 'https://www.resmigazete.gov.tr/eskiler/2018/01/20180101-7.htm' },
  { year: 2019, percent: 21.25, minimumRecovery: 245, gazette: ['2019-01-02', '30643'], url: 'https://www.resmigazete.gov.tr/eskiler/2019/01/20190102-1.pdf' },
  { year: 2020, percent: 15, minimumRecovery: 260, gazette: ['2020-01-02', '30996'], url: 'https://www.resmigazete.gov.tr/eskiler/2020/01/20200102-4.pdf' },
  { year: 2021, percent: 18.25, minimumRecovery: 385, gazette: ['2021-01-02', '31352'], url: 'https://www.resmigazete.gov.tr/eskiler/2021/01/20210102-6.pdf' },
  { year: 2022, percent: 17.25, minimumRecovery: 555, gazette: ['2022-01-02', '31707'], url: 'https://www.resmigazete.gov.tr/eskiler/2022/01/20220102-6.pdf' },
  { year: 2023, percent: 11.75, minimumRecovery: 800, gazette: ['2023-01-02', '32061'], url: 'https://www.resmigazete.gov.tr/eskiler/2023/01/20230102-3.pdf' },
  { year: 2024, percent: 48, minimumRecovery: 1310, gazette: ['2024-01-02', '32417'], url: 'https://www.resmigazete.gov.tr/eskiler/2024/01/20240102-3.pdf' },
  { year: 2025, percent: 53.25, minimumRecovery: 1475, gazette: ['2025-01-02', '32770'], url: 'https://www.resmigazete.gov.tr/eskiler/2025/01/20250102-5.pdf' },
  { year: 2026, percent: 43, minimumRecovery: 2020, gazette: ['2026-01-02', '33125'], url: 'https://www.resmigazete.gov.tr/eskiler/2026/01/20260102-3.pdf' },
];
