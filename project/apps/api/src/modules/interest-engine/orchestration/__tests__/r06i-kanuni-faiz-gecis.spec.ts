/**
 * S21-A: 31.07.2026 kanuni faiz değişikliği dönem dönem uygulanır; doğrulanamayan geçiş istisnası uyarıyla bildirilir.
 * 100.000 TL, 100 gün: %24 → 6.575,34; %31 → 8.493,15.
 */
import { LEGAL_3095_RATE_TABLE } from '../../rates/legal-3095-rate-table';
import { balance, principal, rate } from './r06f-balance.fixture';

const rates = LEGAL_3095_RATE_TABLE.map((row, i) => ({ ...rate(`k${i}`, row.validFrom, row.validTo, 1), annualRate: row.annualRate }));
const run = async (from: string, to: string, extra: Record<string, unknown> = {}) => {
  const raw = await balance({ items: [principal('p1', 100_000, from, extra)], rates: [...rates, rate('a', '2020-01-01', null, 39.75, 'COMMERCIAL_AVANS_3095_2_2')] }, to);
  const result = raw.currencyResults[0].result!;
  return { faiz: result.totalInterest, uyari: result.policyWarnings.find((w) => w.code === 'LEGAL_RATE_TRANSITION')?.message, oranlar: result.segments.map((s) => s.rate) };
};

it.each([
  ['değişiklikten önce biten dönem', '2026-04-22', '2026-07-31', 6_575.34, [0.24], false],
  ['değişiklik günü başlayan dönem', '2026-07-31', '2026-11-08', 8_493.15, [0.31], false],
  ['iki yana yayılan dönem (50 + 50 gün)', '2026-06-11', '2026-09-19', 7_534.25, [0.24, 0.31], true],
])('%s', async (_ad, from, to, faiz, oranlar, uyarili) => {
  const sonuc = await run(from as string, to as string);
  expect(sonuc.faiz).toBeCloseTo(faiz as number, 2);
  expect(sonuc.oranlar).toEqual(oranlar);
  expect(Boolean(sonuc.uyari)).toBe(uyarili);
});

it('uyarı hangi istisnanın doğrulanamadığını ve ne yapılacağını söyler', async () => {
  const { uyari } = await run('2026-06-11', '2026-09-19');
  for (const parca of ['31.07.2026', 'geçici m.1', 'ödeme planına', 'karar bulunamadı', 'avukat']) expect(uyari).toContain(parca);
});

it.each<[string, Record<string, unknown>]>([
  ['avans faizi', { interestTypeCode: 'COMMERCIAL_AVANS_3095_2_2' }],
  ['sözleşme oranı', { interestTypeCode: 'CONTRACTUAL', interestRate: 36.5 }],
])('kanuni faize dayanmayan alacakta uyarı yok ve oran değişmez: %s', async (_ad, extra) => {
  const sonuc = await run('2026-06-11', '2026-09-19', extra);
  expect(sonuc.uyari).toBeUndefined();
  expect(new Set(sonuc.oranlar).size).toBe(1);
});
