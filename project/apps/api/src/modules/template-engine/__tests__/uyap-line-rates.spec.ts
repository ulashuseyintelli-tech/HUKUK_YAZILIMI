import { InterestRateUnavailableError } from '../../interest-engine/rates/interest-rate-unavailable';
import { compareInterestClaims, type UyapInterestLine } from '../takip-talebi-interest-parity';
import { withScheduleRates } from '../uyap-line-rates';

/** UYAP satırının oranı kendi türünden okunur; takip talebinin oranı satıra kopyalanmaz (owner talimatı 27.12.2026, 7. madde). */
const TABLO: Record<string, number> = { LEGAL_3095: 0.24, COMMERCIAL_AVANS_3095_2_2: 0.3975, TTK_1530: 0.4125 };
const GUN = '2026-02-01';
const rates = {
  requireRateOnDate: jest.fn(async ({ interestType, currency, date }: { interestType: string; currency?: string; date: string }) => {
    if (currency !== 'TRY' || date !== GUN || !TABLO[interestType]) throw new InterestRateUnavailableError('RATE_NOT_FOUND');
    return { annualRate: TABLO[interestType] };
  }),
} as never;
const SATIR: UyapInterestLine = { principal: true, amount: 1000, currency: 'TRY', interestType: 'YASAL', interestRate: null, interestStartDate: GUN };
const oku = async (satir: Partial<UyapInterestLine>, gun: string | null = GUN) => (await withScheduleRates(rates, 'buro', gun, [{ ...SATIR, ...satir }]))[0];
const TALEP = { demanded: true, type: 'YASAL', rate: 24, startDate: GUN, currency: 'TRY', principal: 1000 };

describe('withScheduleRates', () => {
  it.each([['YASAL', 24], ['LEGAL_3095', 24], ['AVANS', 39.75], ['TICARI', 39.75], ['TTK_1530', 41.25]])('%s: takip gününün doğrulanmış oranı', async (interestType, oran) => {
    expect((await oku({ interestType })).interestRate).toBe(oran);
  });

  it('satırda yazılı oran ezilmez; fark olarak görünür', async () => {
    const satir = await oku({ interestRate: 25 });
    expect(satir.interestRate).toBe(25);
    expect(compareInterestClaims(TALEP, [satir]).map((d) => d.alan)).toEqual(['faiz oranı']);
  });

  it.each<[string, Partial<UyapInterestLine>, (string | null)?]>([
    ['doğrulanmış satırı olmayan gün', {}, '2027-01-04'], ['takip günü bilinmiyor', {}, null], ['döviz satırı', { currency: 'USD' }],
    ['faiz istenmeyen satır', { interestType: null }], ['tanınmayan tür', { interestType: 'TEMERRUT' }], ['sözleşme oranı', { interestType: 'CONTRACTUAL' }], ['sabit oran', { interestType: 'SABIT' }],
  ])('%s: oran boş kalır, tahmin edilmez', async (_ad, satir, gun = GUN) => {
    expect((await oku(satir, gun)).interestRate).toBeNull();
  });

  it('aynı satır uyuşur; tür, oran, gün, matrah oynatılınca her biri farktır (değer kendisiyle karşılaştırılmaz)', async () => {
    const alanlar = async (satir: Partial<UyapInterestLine>) => compareInterestClaims(TALEP, [await oku(satir)]).map((d) => d.alan);
    expect(await alanlar({})).toEqual([]);
    expect(await alanlar({ interestType: 'AVANS' })).toEqual(['faiz türü', 'faiz oranı']);
    expect(await alanlar({ interestStartDate: '2026-01-31' })).toEqual(['faiz başlangıç günü']);
    expect(await alanlar({ amount: 999.99 })).toEqual(['faiz uygulanan tutar']);
    expect(compareInterestClaims({ ...TALEP, rate: 24.5 }, [await oku({})])).toEqual([{ alan: 'faiz oranı', takipTalebi: 'yıllık %24,5', uyap: 'yıllık %24' }]);
  });

  it('kaynak okunamıyorsa hata yutulmaz', async () => {
    await expect(withScheduleRates({ requireRateOnDate: async () => { throw new Error('yetki'); } } as never, 'buro', GUN, [SATIR])).rejects.toThrow('yetki');
  });
});
