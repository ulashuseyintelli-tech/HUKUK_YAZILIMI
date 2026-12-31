import { accruedBeforeFiling, assertNoInterestOnInterest, withAccruedInterest, type AccruedBeforeFiling } from '../accrued-interest';
import type { FilingClaims } from '../filing-claims';
import type { TemplateInterestInfo } from '../template-interest-info';

/** Owner kararı 31.12.2026, soru 13-A: takip öncesi işlemiş faiz ayrı kalemdir; hesaplanamıyorsa belge durur, aynı dönem iki kez istenmez. */
const TAKIP = '2026-02-01';
const segment = (claimBucketId: string, periodStart: string, segmentInterest: number, extra: object = {}) => ({ claimBucketId, periodStart, segmentInterest, days: 10, phase: 'PRE_ENFORCEMENT', component: 'PRINCIPAL', ...extra });
const bakiye = (segments: object[], preEnforcementInterest: number, paymentsInScope: object[] | undefined = []) =>
  ({ currencyResults: [{ currency: 'TRY', result: { segments, preEnforcementInterest } }], paymentsInScope }) as never;

describe('motorun takip öncesi faizi', () => {
  it('kalemin dönemleri toplanır, tek kuruşa yuvarlanır; takip sonrası dönem ve yan alacak girmez', () => {
    const accrued = accruedBeforeFiling(bakiye([segment('a', '2026-01-16', 10.224), segment('a', '2026-01-01', 12.78), segment('a', TAKIP, 99, { phase: 'POST_ENFORCEMENT' })], 23), TAKIP);
    expect([...accrued!]).toEqual([['a', { from: '2026-01-01', amount: 23, currency: 'TRY' }]]);
  });

  it.each([
    ['takipten önce ödeme var', bakiye([segment('a', '2026-01-01', 23)], 23, [{ date: '2026-01-31' }])],
    ['ödeme kümesi bilinmiyor', { currencyResults: [], paymentsInScope: undefined } as never],
    ['motorun toplamı kalemleri tutmuyor (yan alacak faizi)', bakiye([segment('a', '2026-01-01', 23), segment('b', '2026-01-01', 5, { component: 'ANCILLARY' })], 28)],
  ])('%s: tutar tahmin edilmez', (_ad, balance) => expect(accruedBeforeFiling(balance, TAKIP)).toBeNull());

  it('takip günündeki ödeme takip öncesi faizi değiştirmez', () => expect(accruedBeforeFiling(bakiye([segment('a', '2026-01-01', 23)], 23, [{ date: TAKIP }]), TAKIP)?.size).toBe(1));
});

describe('belgeye yazılacak talep', () => {
  const claims = { filingDate: TAKIP, claimItems: [{ type: 'PRINCIPAL', description: 'Fatura', amount: 777.43, currency: 'TRY' }], totals: { principal: 777.43, interest: 0, fees: 0, total: 777.43, currency: 'TRY' } } as FilingClaims;
  const info = (...dates: string[]) =>
    ({ type: 'YASAL', description: 'x', variableRate: true, accrual: 'ACCRUES', startsFrom: 'DATES', startDates: [], itemStarts: dates.map((date, i) => ({ claimItemId: 'ab'[i], amount: 100, currency: 'TRY', date })) }) as TemplateInterestInfo;
  const accrued = new Map<string, AccruedBeforeFiling>([['a', { from: '2026-01-01', amount: 15.85, currency: 'TRY' }]]);

  it('tutar ayrı satır ve toplam olur; cümle takip gününden başlar', () => {
    const { claims: yazilan, interestInfo } = withAccruedInterest({ claims, interestInfo: info('2026-01-01') }, accrued);
    expect(yazilan.claimItems[1]).toEqual({ type: 'INTEREST', description: 'İşlemiş faiz (01.01.2026 - 01.02.2026)', amount: 15.85, currency: 'TRY' });
    expect(yazilan.totals).toEqual({ principal: 777.43, interest: 15.85, fees: 0, total: 793.28, currency: 'TRY' });
    for (const alan of ['startsFrom', 'startDates', 'itemStarts']) expect(interestInfo).not.toHaveProperty(alan);
    expect(claims.claimItems).toHaveLength(1);
  });

  it('takipten sonra başlayan kalem kendi gününde kalır', () => {
    const { interestInfo } = withAccruedInterest({ claims, interestInfo: info('2026-01-01', '2026-03-01') }, accrued);
    expect(interestInfo.startDates!.map(({ date }) => date)).toEqual([TAKIP, '2026-03-01']);
    expect(interestInfo).not.toHaveProperty('itemStarts');
  });

  it.each([
    ['motor sonucu yok', null], ['kalem motorda yok', new Map()],
    ['motor başka günden hesaplamış', new Map([['a', { from: '2026-01-05', amount: 15.85, currency: 'TRY' }]])],
    ['para birimi farklı', new Map([['a', { from: '2026-01-01', amount: 15.85, currency: 'USD' }]])],
    ['tutar sıfır', new Map([['a', { from: '2026-01-01', amount: 0, currency: 'TRY' }]])],
  ])('%s: belge durur', (_ad, kaynak) => {
    expect(() => withAccruedInterest({ claims, interestInfo: info('2026-01-01') }, kaynak as never)).toThrow(/ayrı alacak kalemi olarak ekleyin/);
  });
});

describe('işlemiş faize faiz (6098 s.K. m.121/3)', () => {
  const asil = { itemType: 'PRINCIPAL', interestTypeCode: 'LEGAL_3095', demandedAmount: 777.43, amount: 777.43 };
  const faiz = { itemType: 'INTEREST', demandedAmount: 11.11, amount: 11.11, description: 'Kayıtlı faiz' };
  it('faiz türü yazılı işlemiş faiz belgeyi durdurur; türü yazılı olmayan, vazgeçilen ya da faizsiz kayıt durdurmaz', () => {
    expect(() => assertNoInterestOnInterest({ claimItems: [asil, { ...faiz, interestTypeCode: 'LEGAL_3095' }] })).toThrow(/Faize faiz/);
    for (const row of [faiz, { ...faiz, interestTypeCode: 'LEGAL_3095', status: 'WAIVED' }, { ...faiz, interestTypeCode: 'LEGAL_3095', interestAccrualStatus: 'NO_INTEREST' }]) {
      expect(() => assertNoInterestOnInterest({ claimItems: [asil, row] })).not.toThrow();
    }
  });
});
