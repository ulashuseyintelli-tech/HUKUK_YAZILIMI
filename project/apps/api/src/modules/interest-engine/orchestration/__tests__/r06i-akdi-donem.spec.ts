/**
 * R06i FAIZ-1 / AKDI-05: bitişi yazılı akdi dönem, ardından seçilen türün temerrüt oranı.
 * Elle hesap: 100.000 × %15 × 181 / 365 = 7.438,36 (01.01–30.06.2026) ve 01.07–30.09.2026 kanuni faiz. Dosyalar sentetiktir.
 */
import { verifiedRateCatalog } from '../../rates/verified-rate-catalog';
import { InterestTypeCode } from '../../types/domain.types';
import { balance, principal, rate } from './r06f-balance.fixture';

type Raw = Awaited<ReturnType<typeof balance>>;
const akdi = (percent: number, validFrom: string, validTo: string | null, extra: Record<string, unknown> = {}) =>
  ({ kind: 'AKDI', currency: 'TRY', validFrom, validTo, annualRatePercent: percent, sourceReference: 'Sentetik sözleşme m.4', ...extra });
const result = (raw: Raw) => raw.currencyResults[0].result!;
const codes = (raw: Raw) => result(raw).policyWarnings.map((w) => w.code);
const segments = (raw: Raw) => result(raw).segments.map((s) => [s.periodStart, s.periodEnd, s.rate, s.segmentInterest, s.rateKind]);
const KANUNI = verifiedRateCatalog(InterestTypeCode.LEGAL_3095).map((r, i) => rate(`k${i}`, r.validFrom, r.validTo, Number((r.annualRate * 100).toFixed(4))));

describe('AKDI-05: vadeye kadar akdi, sonra kanuni faiz', () => {
  it('114.676,71 TL çıkar; vadeden önceki günlere kanuni oran yürütülmez (119.139,72 değil)', async () => {
    const raw = await balance({ items: [principal('p1', 100000, '2026-01-01', { interestRateSchedule: [akdi(15, '2026-01-01', '2026-06-30')] })], rates: KANUNI }, '2026-10-01');
    expect(result(raw).totalDue).toBe(114676.71);
    expect(result(raw).totalDue).not.toBe(119139.72);
    expect(segments(raw)[0]).toEqual(['2026-01-01', '2026-07-01', 0.15, 7438.36, 'AKDI']);
    expect(result(raw).segments[0].warnings!.join()).toContain('30.06.2026 gününe kadar');
    expect(codes(raw)).not.toContain('CONTRACT_RATE_NOT_APPLIED');
  });

  const run = (rows: unknown[], extra: Record<string, unknown> = {}) => balance({ items: [principal('p1', 1000, '2025-01-01', { interestRateSchedule: rows, ...extra })], rates: [rate('l', '2024-01-01', null, 36.5)] }, '2025-01-11');

  it('kapanan akdi dönemin oranı kanuni orandan yüksekse sonrası için m.2/3 uyarısı verilir; oran kendiliğinden yükseltilmez', async () => {
    const raw = await run([akdi(73, '2025-01-01', '2025-01-05')]);
    expect(segments(raw)).toEqual([['2025-01-01', '2025-01-06', 0.73, 10, 'AKDI'], ['2025-01-06', '2025-01-11', 0.365, 5, undefined]]);
    expect(result(raw).policyWarnings.find((w) => w.code === 'CONTRACT_RATE_FLOOR_AFTER_PERIOD')?.message).toMatch(/06\.01\.2025.*m\.2\/3/);
    expect(codes(await run([akdi(15, '2025-01-01', '2025-01-05')]))).not.toContain('CONTRACT_RATE_FLOOR_AFTER_PERIOD');
  });

  it('bitişi açık akdi satır temerrüt tabanıdır: dönemli çizelgede de yüksek oran uygulanır, düşük oran uygulanmaz', async () => {
    expect(segments(await run([akdi(15, '2025-01-01', '2025-01-05'), akdi(73, '2025-01-06', null)]))).toEqual([
      ['2025-01-01', '2025-01-06', 0.365, 5, undefined], ['2025-01-06', '2025-01-11', 0.73, 10, 'TEMERRUT'],
    ]);
  });

  it('akdi dönem faiz başlangıcından önce bittiyse hesap değişmez', async () => {
    expect(result(await run([akdi(15, '2024-01-01', '2024-12-31')])).totalInterest).toBe(10);
  });

  it('kanuni oranın kayıtlı olmadığı güne düşen akdi dönem kendi oranıyla hesaplanır, sonraki oransız gün durur', async () => {
    const items = [principal('p1', 1000, '2025-01-01', { interestRateSchedule: [akdi(36.5, '2025-01-01', '2025-01-05')] })];
    expect(result(await balance({ items, rates: [rate('l', '2025-01-06', null, 36.5)] }, '2025-01-11')).totalInterest).toBe(10);
    expect((await balance({ items, rates: [rate('l', '2025-01-08', null, 36.5)] }, '2025-01-11')).currencyResults[0].result).toBeNull();
  });
});
