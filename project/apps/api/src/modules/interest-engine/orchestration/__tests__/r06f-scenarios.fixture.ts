/**
 * Görevde sayılan on durumun sentetik dosyaları ve ELLE hesaplanmış sonuçları. Aynı tablo hem bellekte (birim) hem gerçek
 * PostgreSQL'de koşar. Kolaylık: 1.000,00 anapara × %36,5 = günde 1,00 TL.
 */
import { interestFree, payment, principal, rate, feri } from './r06f-balance.fixture';

export interface R06fScenario {
  name: string;
  caseDate?: string;
  asOf: string;
  items: Array<Record<string, unknown>>;
  payments?: Array<ReturnType<typeof payment>>;
  rates?: Array<ReturnType<typeof rate>>;
  /** [asıl alacak kovası, dönem başı, dönem sonu (hariç), gün, yıllık oran, matrah, faiz] */
  periods: Array<[string, string, string, number, number, number, number]>;
  expected: { currency?: string; totalInterest: number; totalDue: number; pre?: number; post?: number; overpayment?: number };
}

const DUE = { interestStartDateProvenance: 'CONTRACTUAL_DUE_DATE' };
const p = (id: string, amount: number, start: string, extra: Record<string, unknown> = {}) => principal(id, amount, start, { ...DUE, ...extra });
const schedule = (kind: string, currency: string, validFrom: string, validTo: string | null, annualRatePercent: number) =>
  [{ kind, currency, validFrom, validTo, annualRatePercent, sourceReference: 'Sentetik kaynak' }];

export const R06F_SCENARIOS: R06fScenario[] = [
  {
    name: 'kısmi ödeme: 110,00 önce 10,00 faize, kalan 100,00 anaparaya',
    asOf: '2025-01-21',
    items: [p('p1', 1000, '2025-01-01')],
    payments: [payment('o1', '2025-01-11', 110)],
    periods: [['p1', '2025-01-01', '2025-01-11', 10, 0.365, 1000, 10], ['p1', '2025-01-11', '2025-01-21', 10, 0.365, 900, 9]],
    expected: { totalInterest: 19, totalDue: 909 },
  },
  {
    name: 'mahsup: 100,00 ödeme → 50,00 masraf, 10,00 faiz, 40,00 anapara',
    asOf: '2025-01-21',
    items: [p('p1', 1000, '2025-01-01'), feri('m1', 'EXPENSE', 50, { createdAt: new Date('2025-01-02T09:00:00Z') })],
    payments: [payment('o1', '2025-01-11', 100)],
    periods: [['p1', '2025-01-01', '2025-01-11', 10, 0.365, 1000, 10], ['p1', '2025-01-11', '2025-01-21', 10, 0.365, 960, 9.6]],
    expected: { totalInterest: 19.6, totalDue: 969.6 },
  },
  {
    name: 'çoklu anapara, farklı başlangıç',
    asOf: '2025-01-21',
    items: [p('p1', 1000, '2025-01-01'), p('p2', 2000, '2025-01-11')],
    periods: [['p1', '2025-01-01', '2025-01-21', 20, 0.365, 1000, 20], ['p2', '2025-01-11', '2025-01-21', 10, 0.365, 2000, 20]],
    expected: { totalInterest: 40, totalDue: 3040 },
  },
  {
    name: 'artık yıl: 29 Şubat sayılır, payda 365 kalır',
    caseDate: '2024-01-01',
    asOf: '2024-03-01',
    items: [p('p1', 1000, '2024-02-01')],
    periods: [['p1', '2024-02-01', '2024-03-01', 29, 0.365, 1000, 29]],
    expected: { totalInterest: 29, totalDue: 1029 },
  },
  {
    name: 'kuruş: 333,33 × %36,5 × 7 / 365 = 2,33331 → 2,33',
    asOf: '2025-01-08',
    items: [p('p1', 333.33, '2025-01-01')],
    periods: [['p1', '2025-01-01', '2025-01-08', 7, 0.365, 333.33, 2.33]],
    expected: { totalInterest: 2.33, totalDue: 335.66 },
  },
  {
    name: 'faizsiz alacak bakiyeye girer, faiz işletmez',
    asOf: '2025-01-11',
    items: [p('p1', 1000, '2025-01-01'), interestFree('n1', 500)],
    periods: [['p1', '2025-01-01', '2025-01-11', 10, 0.365, 1000, 10]],
    expected: { totalInterest: 10, totalDue: 1510 },
  },
  {
    name: 'karma: oranı değişen yasal faiz ile dönemli sözleşme temerrüdü',
    asOf: '2025-01-21',
    items: [
      p('p1', 1000, '2025-01-01'),
      p('p2', 1000, '2025-01-01', { interestTypeCode: 'CONTRACTUAL', interestRate: 10, interestRateSchedule: schedule('TEMERRUT', 'TRY', '2025-01-01', null, 73) }),
    ],
    rates: [rate('l1', '2024-01-01', '2025-01-10', 36.5), rate('l2', '2025-01-11', null, 18.25)],
    periods: [
      ['p1', '2025-01-01', '2025-01-11', 10, 0.365, 1000, 10], ['p1', '2025-01-11', '2025-01-21', 10, 0.1825, 1000, 5],
      ['p2', '2025-01-01', '2025-01-21', 20, 0.73, 1000, 40],
    ],
    expected: { totalInterest: 55, totalDue: 2055 },
  },
  {
    name: 'geçmiş tarihli takip: faiz takip gününde ikiye ayrılır',
    caseDate: '2024-06-01',
    asOf: '2024-06-11',
    items: [p('p1', 1000, '2024-05-22')],
    periods: [['p1', '2024-05-22', '2024-06-01', 10, 0.365, 1000, 10], ['p1', '2024-06-01', '2024-06-11', 10, 0.365, 1000, 10]],
    expected: { totalInterest: 20, totalDue: 1020, pre: 10, post: 10 },
  },
  {
    name: 'tahsilat sonrası kalan: tam ödemeden sonra faiz işlemez, fazla ödeme ayrı',
    asOf: '2025-01-21',
    items: [p('p1', 1000, '2025-01-01')],
    payments: [payment('o1', '2025-01-11', 1100)],
    periods: [['p1', '2025-01-01', '2025-01-11', 10, 0.365, 1000, 10]],
    expected: { totalInterest: 10, totalDue: 0, overpayment: 90 },
  },
  {
    name: 'döviz: banka yazısı oranı, TL ödeme ödeme günü kuruyla (10.000 / 40 = 250 USD)',
    asOf: '2025-01-21',
    items: [p('p1', 1000, '2025-01-01', {
      currency: 'USD', interestTypeCode: 'MEVDUAT_USD_KAMU',
      interestRateSchedule: schedule('DOVIZ_BANKA', 'USD', '2025-01-01', '2025-12-31', 3.65),
      paymentConversions: [{ paymentId: 'o1', paymentCurrency: 'TRY', rateDate: '2025-01-11', rate: 40, sourceReference: 'Sentetik kur bülteni' }],
    })],
    payments: [payment('o1', '2025-01-11', 10_000)],
    periods: [['p1', '2025-01-01', '2025-01-11', 10, 0.0365, 1000, 1], ['p1', '2025-01-11', '2025-01-21', 10, 0.0365, 751, 0.75]],
    expected: { currency: 'USD', totalInterest: 1.75, totalDue: 751.75 },
  },
];
