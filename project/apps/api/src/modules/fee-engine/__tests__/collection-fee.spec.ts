import { COLLECTION_FEE_RATES, collectionFeeEstimate } from '../collection-fee';

/** Tahsil harcı kestirimi (S42): (1) sayılı tarife B/I-3; peşin harç asıl harca mahsup edilir (492 s. Kanun m.29). */
describe('collectionFeeEstimate', () => {
  it('oran ve tutar takip miktarından; peşin harç düşülür', () => {
    expect(collectionFeeEstimate(777.43, 3.89)).toEqual({ oran: 0.0455, tutar: 35.37, pesinHarcDusulmus: 31.48 });
  });

  it('peşin harç tahsil harcını aşarsa sonuç eksiye düşmez', () => {
    expect(collectionFeeEstimate(100, 50).pesinHarcDusulmus).toBe(0);
  });

  it('resmî oranlar', () => {
    expect(COLLECTION_FEE_RATES.map(({ oran }) => oran)).toEqual([0, 0.0227, 0.0455, 0.091, 0.1138]);
  });
});
