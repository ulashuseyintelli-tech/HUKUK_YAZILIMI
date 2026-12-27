/** TCMB kuru ilan birimiyle okunur (JPY 100 birim ilan edilir); geçmiş günün kuru yoksa bugünkü kur onun yerine geçmez. */
import { ExchangeRateService } from '../exchange-rate.service';

const row = (code: string, unit: number, value: string) =>
  `<Currency CrossOrder="0" Kod="${code}" CurrencyCode="${code}"><Unit>${unit}</Unit><Isim>X</Isim><ForexBuying>${value}</ForexBuying><ForexSelling>${value}</ForexSelling><BanknoteBuying>${value}</BanknoteBuying><BanknoteSelling>${value}</BanknoteSelling></Currency>`;
const XML = `<Tarih_Date>${row('USD', 1, '40.0000')}${row('JPY', 100, '25.3000')}</Tarih_Date>`;

describe('ExchangeRateService — ilan birimi ve geçmiş gün', () => {
  const realFetch = global.fetch;
  let service: ExchangeRateService;
  beforeEach(async () => {
    global.fetch = jest.fn(async () => ({ ok: true, text: async () => XML })) as never;
    service = new ExchangeRateService({} as never);
    await service.fetchRatesFromTCMB();
  });
  afterEach(() => { global.fetch = realFetch; });

  it('100 birim ilan edilen kur bir birime çevrilir', () => {
    expect(service.convertToTRY(100_000, 'JPY')).toMatchObject({ tlAmount: 25_300, rate: 0.253 });
    expect(service.convertToTRY(100, 'USD')).toMatchObject({ tlAmount: 4_000, rate: 40 });
  });

  it.each([
    ['tatil günü (404)', async () => ({ ok: false, status: 404 })],
    ['erişim hatası', async () => { throw new Error('zaman aşımı'); }],
  ])('%s: geçmiş gün için bugünkü kur dönmez', async (_name, impl) => {
    global.fetch = jest.fn(impl) as never;
    expect(await service.getHistoricalRate('USD', new Date('2026-04-23'))).toBeNull();
  });
});
