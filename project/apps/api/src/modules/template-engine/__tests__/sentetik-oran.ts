import { InterestRateUnavailableError } from '../../interest-engine/rates/interest-rate-unavailable';
import { InterestTypeCode } from '../../interest-engine/types/domain.types';

/** Birim testleri için sentetik oran kaynağı (yüzde). Gerçek kaynak gibi yalnız TL alacağa oran verir. */
export function sentetikOran(percents: Partial<Record<InterestTypeCode, number>> = {}): any {
  const table = { [InterestTypeCode.LEGAL_3095]: 24, [InterestTypeCode.COMMERCIAL_AVANS_3095_2_2]: 48, ...percents } as Partial<Record<InterestTypeCode, number>>;
  return {
    requireRateOnDate: jest.fn(async ({ interestType, currency = 'TRY', date }: { interestType: InterestTypeCode; currency?: string; date: string }) => {
      if (currency !== 'TRY') throw new InterestRateUnavailableError('UNSUPPORTED_CURRENCY', { interestType, currency });
      const percent = table[interestType];
      if (percent == null) throw new InterestRateUnavailableError('RATE_NOT_FOUND', { interestType, date });
      return { id: `sentetik-${interestType}`, interestType, annualRate: percent / 100, validFrom: '2020-01-01', validTo: null, sourceId: 'sentetik', sourceName: 'TCMB' };
    }),
  };
}
