import { InterestTypeCode } from '../../interest-engine/types/domain.types';
import { itemDemandsWritable, itemInterestDemands, type TemplateInterestInfo } from '../template-interest-info';

/** Takip talebinin cümlesi her kalemin gününü ve oranını doğru anlatabiliyor mu (GO-06H, 2). Değerler sentetiktir. */
const LEGAL = InterestTypeCode.LEGAL_3095;
const AVANS = InterestTypeCode.COMMERCIAL_AVANS_3095_2_2;
const bilesen = (amount: number, interestTypeCode: InterestTypeCode, rate: number) => ({ amount, currency: 'TRY', interestTypeCode, rate, variableRate: true });
const gun = (amount: number, date: string) => ({ amount, currency: 'TRY', date });
const bilgi = (extra: Partial<TemplateInterestInfo>): TemplateInterestInfo => ({ type: 'KARMA', description: 'x', variableRate: true, accrual: 'ACCRUES', ...extra });

describe('itemDemandsWritable', () => {
  const gunler = [gun(100, '2026-01-10'), gun(61.17, '2026-01-20')];
  const oranlar = [bilesen(100, LEGAL, 24), bilesen(61.17, AVANS, 39.75)];
  it.each<[string, Partial<TemplateInterestInfo>, boolean]>([
    ['yalnız gün farklı', { interestTypeCode: LEGAL, rate: 24, startsFrom: 'DATES', startDates: gunler }, true],
    ['yalnız gün farklı, tutarlar eşit', { interestTypeCode: LEGAL, rate: 24, startsFrom: 'DATES', startDates: [gun(100, '2026-01-10'), gun(100, '2026-01-20')] }, true],
    ['yalnız oran farklı', { components: oranlar }, true],
    ['ikisi de farklı, her tutar tek kalemin', { components: oranlar, startsFrom: 'DATES', startDates: gunler }, true],
    ['ikisi de farklı, tutarlar eşit', { components: [bilesen(100, LEGAL, 24), bilesen(100, AVANS, 39.75)], startsFrom: 'DATES', startDates: [gun(100, '2026-01-10'), gun(100, '2026-01-20')] }, false],
    ['ikisi de farklı, bir oran iki kalemi birden topluyor', { components: [bilesen(161.17, LEGAL, 24), bilesen(50, AVANS, 39.75)], startsFrom: 'DATES', startDates: [...gunler, gun(50, '2026-01-10')] }, false],
  ])('%s', (_ad, extra, yazilir) => expect(itemDemandsWritable(bilgi(extra))).toBe(yazilir));
});

describe('itemInterestDemands', () => {
  const satir = (claimItemId: string, amount: number, dueDate?: string) => ({ claimItemId, amount, currency: 'TRY', kind: 'VARIABLE' as const, interestTypeCode: LEGAL, dueDate });
  const tek = { type: 'YASAL', interestTypeCode: LEGAL, rate: 24 };
  it('bütün kalemler aynıysa boştur; farklıysa her kalem kendi değerini taşır', () => {
    expect(itemInterestDemands(bilgi(tek), [satir('a', 1), satir('b', 2)], '2026-02-01')).toBeUndefined();
    expect(itemInterestDemands(bilgi({ ...tek, startsFrom: 'VADE' }), [satir('a', 1, '2026-01-10'), satir('b', 2)], '2026-02-01')).toEqual([
      { claimItemId: 'a', interestTypeCode: LEGAL, rate: 24, startDate: '2026-01-10' }, { claimItemId: 'b', interestTypeCode: LEGAL, rate: 24, startDate: null },
    ]);
  });
});
