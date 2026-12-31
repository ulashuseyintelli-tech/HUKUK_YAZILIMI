/** S26: bankalarca uygulanan en yüksek TL mevduat faizi yalnız banka yazısıyla, yıl dönümünde yenilenerek hesaplanır. Oranlar sentetik. */
import { INTEREST_TYPE_CATALOG, UNSUPPORTED_INTEREST_CLAIMS } from '../../supported-types/interest-type-catalog';
import { ClaimRateRecordError, parseClaimRateSchedule } from '../../calc-prep/claim-rate-records';
import { balance, day, feri, principal, rate } from './r06f-balance.fixture';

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

  describe('U-MALI-2: önceki dönem ayrı işlemiş faiz kaydıysa yıl dönümü faizin asıl başlangıcından sayılır', () => {
    const [START, FILING] = ['2024-08-15', '2025-06-01'];
    const ROWS = [row(START, '2025-08-14', 36.5), row('2025-08-15', '2026-08-14', 40)];
    const own = (rows: unknown[], start = FILING, extra = {}) => principal('k1', 177_777.43, start, {
      interestTypeCode: 'MEVDUAT_TL_BANKALARCA', interestRateSchedule: rows, interestStartDateProvenance: start === FILING ? 'ENFORCEMENT_PROCEEDING_DATE' : 'DUE_DATE', ...extra,
    });
    const recorded = feri('i1', 'INTEREST', 50_111.43, { interestStartDate: day(START), interestEndDate: day(FILING) });
    const read = (items: Array<Record<string, unknown>>) => balance({ items, rates: [], caseRow: { caseDate: day(FILING) } }, '2026-01-10');
    const messages = (got: Awaited<ReturnType<typeof read>>) => got.diagnostics.perCurrency.map((d) => d.message).join('\n');

    it('takip gününden yazılmış alacak, asıl başlangıçtan yazılmış alacakla aynı tutarı verir', async () => {
      const got = await read([own(ROWS), recorded]);
      expect(got.currencyResults[0].result?.totalInterest).toBe(92_278.78);
      expect((await read([own(ROWS, START), recorded])).currencyResults[0].result?.totalInterest).toBe(92_278.78);
    });

    it('takip gününde yenilenen çizelge durur; ileti asıl başlangıcı söyler', async () => {
      for (const rows of [[row(FILING, '2026-05-31', 40)], [row(START, '2025-05-31', 36.5), row(FILING, '2026-05-31', 40)]]) {
        const got = await read([own(rows), recorded]);
        expect(got.currencyResults[0]).toMatchObject({ result: null, skippedReason: 'INTEREST_UNRESOLVED' });
        expect(messages(got)).toContain('faiz başlangıcı olan 15.08.2024 gününde');
      }
    });

    it('kaydın hangi alacağa ait olduğu belli değilse durma nedeni asıl başlangıcı ister, uyan çizelgede uyarı verilir', async () => {
      const second = principal('k2', 100.43, FILING, { interestTypeCode: 'MEVDUAT_TL_BANKALARCA', interestRateSchedule: [row(FILING, '2026-05-31', 40)], interestStartDateProvenance: 'ENFORCEMENT_PROCEEDING_DATE' });
      const stopped = await read([own(ROWS), second, recorded]);
      expect(stopped.currencyResults[0].result).toBeNull();
      expect(messages(stopped)).toContain('faizin gerçekten başladığı günü yazın');
      expect(messages(stopped)).not.toContain('Dönemleri yıl dönümlerine göre yazın');
      const warned = await read([own([row(FILING, '2026-05-31', 40)]), second, recorded]);
      expect(warned.currencyResults[0].result).not.toBeNull();
      expect(warned.diagnostics.perCurrency.map((d) => d.code)).toContain('DEPOSIT_RATE_PERIOD_NOT_CHECKED');
    });
  });

  it('DOG-2: ikinci alacak kaydın gününde başlıyorsa ileti asıl başlangıcı ister; takip gününden yazılan çizelge uyarısız hesaplanmaz', async () => {
    const [START, FILING] = ['2024-08-15', '2025-06-01'];
    const rows = [row(START, '2025-08-14', 36.5), row('2025-08-15', '2026-08-14', 40)];
    const second = principal('k2', 100.43, START, {});
    const recorded = feri('i1', 'INTEREST', 50_111.43, { interestStartDate: day(START), interestEndDate: day(FILING) });
    const read = (schedule: unknown[], start = FILING) => balance({
      items: [principal('k1', 177_777.43, start, { interestTypeCode: 'MEVDUAT_TL_BANKALARCA', interestRateSchedule: schedule, interestStartDateProvenance: start === FILING ? 'ENFORCEMENT_PROCEEDING_DATE' : 'DUE_DATE' }), second, recorded],
      rates: [rate('l', '2020-01-01', null, 24)], caseRow: { caseDate: day(FILING) },
    }, '2026-01-10');
    const stopped = await read(rows);
    const text = stopped.diagnostics.perCurrency.map((d) => d.message).join();
    expect(stopped.currencyResults[0]).toMatchObject({ result: null, skippedReason: 'INTEREST_UNRESOLVED' });
    expect(text).toContain('faizin gerçekten başladığı günü yazın');
    expect(text).not.toContain('Dönemleri yıl dönümlerine göre yazın');
    const warned = await read([row(FILING, '2026-05-31', 40)]);
    expect(warned.currencyResults[0].result).not.toBeNull();
    expect(warned.diagnostics.perCurrency.map((d) => d.code)).toContain('DEPOSIT_RATE_PERIOD_NOT_CHECKED');
    // İletiye uyulunca: k1 42.167,35 + k2 100,43 × %24 × 223 / 365 + kayıtlı 50.111,43
    const fixed = await read(rows, START);
    expect(fixed.currencyResults[0].result?.totalInterest).toBe(92_293.51);
    expect(fixed.diagnostics.perCurrency.map((d) => d.code)).not.toContain('DEPOSIT_RATE_PERIOD_NOT_CHECKED');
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
