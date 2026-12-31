import { interestRatesVerified } from '../../engine-account/load-engine-account';
import type { Segment } from '../../types/domain.types';
import { balance, principal, rate } from './r06f-balance.fixture';

// S48-A: elle girilmiş ya da bağımsız doğrulanmamış oranla hesaplanan faizde ekrandaki uyarı bandı kalır.
// Bandın kararı burada gerçek motorun ürettiği dönemler üzerinden ölçülür. Tutarlar sentetiktir.
const TABLO = [
  { id: 'dogrulanmis', verifiedAt: new Date('2026-01-05') },
  { id: 'dogrulanmamis', verifiedAt: null },
];
const prisma = { rateSchedule: { findMany: async ({ where }: any) => TABLO.filter((row) => where.id.in.includes(row.id)) } };

const satir = (kind: string, annualRatePercent: number, extra: object = {}) => ({ kind, validFrom: '2025-01-01', annualRatePercent, sourceReference: 'Sentetik kaynak', ...extra });
const bantsiz = async (item: Record<string, unknown>, rates = [rate('dogrulanmis', '2024-01-01', null, 24)], asOf = '2025-03-01') => {
  const raw = await balance({ items: [principal('p1', 777.43, '2025-01-01', item)], rates }, asOf);
  const segments = raw.currencyResults.flatMap((row) => (row.result?.segments ?? []) as Segment[]);
  expect(segments.length).toBeGreaterThan(0); // hesap durduysa ölçüm boş geçmesin
  expect(raw.currencyResults[0].result!.totalInterest).toBeGreaterThan(0);
  return interestRatesVerified(prisma as never, 't1', segments);
};

describe('elle girilen oranda uyarı bandı (S48)', () => {
  it.each([
    ['tek sözleşme oranı', { interestTypeCode: 'CONTRACTUAL', interestRate: 40 }],
    ['sözleşme oranı çizelgesi', { interestTypeCode: 'CONTRACTUAL', interestRate: 40, interestRateSchedule: [satir('AKDI', 40)] }],
    ['banka yazısındaki TL mevduat oranı', { interestTypeCode: 'MEVDUAT_TL_BANKALARCA', interestRateSchedule: [satir('MEVDUAT_BANKA', 45, { validTo: '2025-12-31' })] }],
  ])('%s: band kalır', async (_ad, item) => {
    expect(await bantsiz(item)).toBe(false);
  });

  it('banka yazısındaki döviz mevduat oranında band kalır', async () => {
    expect(await bantsiz({ currency: 'USD', interestTypeCode: 'MEVDUAT_USD_BANKALARCA', interestRateSchedule: [satir('DOVIZ_BANKA', 3, { validTo: '2025-12-31' })] })).toBe(false);
  });

  it('band yalnız bütün dönemler doğrulanmış satırdan geliyorsa kalkar; bir dönem doğrulanmamışsa kalır', async () => {
    expect(await bantsiz({})).toBe(true);
    expect(await bantsiz({}, [rate('dogrulanmamis', '2024-01-01', null, 24)])).toBe(false);
    expect(await bantsiz({}, [rate('dogrulanmis', '2024-01-01', '2025-01-31', 24), rate('dogrulanmamis', '2025-02-01', null, 30)])).toBe(false);
  });
});
