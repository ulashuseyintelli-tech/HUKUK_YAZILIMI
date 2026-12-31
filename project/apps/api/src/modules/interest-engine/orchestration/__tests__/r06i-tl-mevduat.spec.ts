/** S26: bankalarca uygulanan en yüksek TL mevduat faizi yalnız banka yazısıyla, yıl dönümünde yenilenerek hesaplanır. Oranlar sentetik. */
import { INTEREST_TYPE_CATALOG, UNSUPPORTED_INTEREST_CLAIMS } from '../../supported-types/interest-type-catalog';
import { ClaimRateRecordError, parseClaimRateSchedule } from '../../calc-prep/claim-rate-records';
import { balance, principal, rate } from './r06f-balance.fixture';

const row = (validFrom: string, validTo: string | null, annualRatePercent: number, kind = 'MEVDUAT_BANKA') => ({ kind, currency: 'TRY', validFrom, validTo, annualRatePercent, sourceReference: 'Sentetik banka yazısı' });
const claim = (rows: unknown[] | null, start = '2023-07-01', extra = {}) =>
  principal('k1', 100_000, start, { interestTypeCode: 'MEVDUAT_TL_BANKALARCA', interestRateSchedule: rows, ...extra });
const run = (item: Record<string, unknown>, asOf: string) => balance({ items: [item], rates: [rate('m', '2020-01-01', null, 99, 'MEVDUAT_TL_BANKALARCA')] }, asOf);

describe('S26: en yüksek TL mevduat faizi', () => {
  it('ilk yıl başlangıç günündeki oran, yıl dönümünden sonra yeni oran uygulanır; oran tablosu okunmaz', async () => {
    const { currencyResults: [got] } = await run(claim([row('2023-07-01', '2024-06-30', 36.5), row('2024-07-01', '2025-06-30', 73)]), '2024-07-11');
    // 366 gün x %36,5 + 10 gün x %73 (365 günlük yıl)
    expect(got.result?.totalInterest).toBe(38_600);
    expect(got.result?.segments.map((s) => [s.periodStart, s.rate])).toEqual([['2023-07-01', 0.365], ['2024-07-01', 0.73]]);
  });

  it('banka yazısı yoksa hesap durur; oran tablosundaki satır kullanılmaz', async () => {
    const got = await run(claim(null), '2024-01-01');
    expect(got.currencyResults[0].result).toBeNull();
    expect(got.diagnostics.perCurrency.map((d) => d.message).join()).toContain('Oran çizelgesine yıl dönümlerine göre yazın');
  });

  it('yıl içinde değişen oran ve yazılmamış yıl hesabı durdurur', async () => {
    const monthly = await run(claim([row('2023-07-01', '2023-12-31', 30), row('2024-01-01', '2024-06-30', 45)]), '2024-05-01');
    expect(monthly.currencyResults[0].result).toBeNull();
    expect(monthly.diagnostics.perCurrency.map((d) => d.message).join()).toContain('01.01.2024 gününde başlayan dönem buna uymuyor');
    const missing = await run(claim([row('2023-07-01', '2024-06-30', 30)]), '2024-08-01');
    expect(missing.currencyResults[0]).toMatchObject({ result: null, skippedReason: 'INTEREST_UNRESOLVED' });
  });

  it('başka faiz türündeki alacağın hesabına girmez', async () => {
    const { currencyResults: [got] } = await balance({ items: [principal('y1', 100_000, '2024-01-01')], rates: [rate('l', '2020-01-01', null, 36.5)] }, '2024-01-11');
    expect(got.result?.totalInterest).toBe(1_000);
  });

  it.each([
    ['bir yıldan uzun satır', [row('2023-07-01', '2024-07-01', 30)], 'TRY', 'en çok bir yıl'],
    ['bitişsiz satır', [row('2023-07-01', null, 30)], 'TRY', 'bitiş günü'],
    ['döviz alacağı', [{ ...row('2023-07-01', '2024-06-30', 30), currency: 'USD' }], 'USD', 'döviz alacağına uygulanmaz'],
    ['sözleşme oranıyla birlikte', [row('2023-07-01', '2024-06-30', 30), row('2023-07-01', null, 40, 'TEMERRUT')], 'TRY', 'aynı çizelgeye yazılmaz'],
  ])('kayıt reddedilir: %s', (_name, rows, currency, text) => {
    expect(() => parseClaimRateSchedule(rows, currency)).toThrow(ClaimRateRecordError);
    expect(() => parseClaimRateSchedule(rows, currency)).toThrow(text);
  });

  it('29 Şubatta başlayan alacakta yıl dönümü 28 Şubat, artık yılda yeniden 29 Şubattır', async () => {
    const rows = [row('2024-02-29', '2025-02-27', 36.5), row('2025-02-28', '2026-02-27', 36.5), row('2026-02-28', '2027-02-27', 36.5), row('2027-02-28', '2028-02-28', 36.5), row('2028-02-29', '2029-02-27', 73)];
    const got = await run(claim(rows, '2024-02-29'), '2028-03-10');
    expect(got.currencyResults[0].result?.totalInterest).toBe(1461 * 100 + 10 * 200);
  });

  it('aidat gecikme tazminatı hesaplanmayanlar listesinde kalır (S26); mevduat türleri banka yazısı ister', () => {
    expect(UNSUPPORTED_INTEREST_CLAIMS.map((t) => t.kod)).toContain('AIDAT_GECIKME');
    expect(INTEREST_TYPE_CATALOG.filter((t) => t.bankaYazisiyla).map((t) => [t.kod, t.destekleniyor]).slice(0, 2)).toEqual([['MEVDUAT_TL_BANKALARCA', false], ['MEVDUAT_TL_KAMU', false]]);
  });
});
