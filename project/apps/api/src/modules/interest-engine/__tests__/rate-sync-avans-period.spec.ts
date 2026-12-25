import { fetchWithTimeout } from '../../../common/fetch-with-timeout.util';
import { RateSyncService } from '../rate-sync.service';

jest.mock('../../../common/fetch-with-timeout.util', () => ({ fetchWithTimeout: jest.fn() }));

/** 3095 md. 2/2: TCMB'nin yıl içindeki değişikliği dönemi bölmez; satır yılbaşında (ya da 5 puan farkla 1 Temmuz'da) başlar. */
describe('RateSyncService — avans oranı dönem kuralıyla yazılır', () => {
  const previousKey = process.env.TCMB_EVDS_API_KEY;
  const addRateIfNew = jest.fn().mockResolvedValue(true);
  // Kayıtlı satır (kolonların tamamı zorunludur; validTo null = eskiden açık uçlu yazılmış satır)
  let newest: { validFrom: Date; validTo: Date | null; annualRate: number };

  async function sync(today: string, ...items: Array<[string, string | null]>) {
    jest.useFakeTimers({ now: new Date(`${today}T09:00:00Z`) });
    (fetchWithTimeout as jest.Mock).mockImplementation(async (url: string) => ({
      ok: true,
      json: async () => ({ items: url.includes('TP.PY.AVANS') ? items.map(([Tarih, value]) => ({ Tarih, 'TP.PY.AVANS': value })) : [] }),
    }));
    const service = new RateSyncService(
      { rateSchedule: { findFirst: async () => newest }, office: { findUnique: async () => ({ tenantId: 'kiraci-1' }) } } as any,
      { addRateIfNew } as any,
      { report: async () => undefined } as any,
    );
    await service.syncRatesForTenant('buro-1');
    return addRateIfNew.mock.calls.map(([entry, tenantId]) => [tenantId, entry.interestType, entry.validFrom, entry.annualRate]);
  }

  beforeEach(() => {
    process.env.TCMB_EVDS_API_KEY = 'sentetik';
    addRateIfNew.mockClear();
    newest = { validFrom: new Date('2026-01-01'), validTo: null, annualRate: 0.3975 };
  });
  afterEach(() => jest.useRealTimers());
  afterAll(() => {
    if (previousKey === undefined) delete process.env.TCMB_EVDS_API_KEY;
    else process.env.TCMB_EVDS_API_KEY = previousKey;
  });

  it('yıl içindeki değişiklik (17.12.2026) satır eklemez', async () => {
    expect(await sync('2026-12-18', ['20-12-2025', '39.75'], ['17-12-2026', '37.75'])).toEqual([]);
  });

  it('31 Aralık gözlenince yeni yılın satırı 1 Ocak\'tan başlar; gözlenmeden eklenmez', async () => {
    expect(await sync('2027-01-02', ['20-12-2025', '39.75'], ['17-12-2026', '37.75'], ['30-12-2026', '37.75'], ['31-12-2026', null])).toEqual([]);
    expect(await sync('2027-01-02', ['20-12-2025', '39.75'], ['17-12-2026', '37.75'], ['31-12-2026', '37.75'])).toEqual([
      ['buro-1', 'COMMERCIAL_AVANS_3095_2_2', '2027-01-01', 0.3775],
    ]);
  });

  it('30 Haziran farkı beş puanın altındaysa eklenmez, beş puansa 1 Temmuz satırı eklenir', async () => {
    newest = { validFrom: new Date('2027-01-01'), validTo: null, annualRate: 0.3775 };
    expect(await sync('2027-07-01', ['31-12-2026', '37.75'], ['30-06-2027', '32.80'])).toEqual([]);
    expect(await sync('2027-07-01', ['31-12-2026', '37.75'], ['30-06-2027', '32.75'])).toEqual([
      ['buro-1', 'COMMERCIAL_AVANS_3095_2_2', '2027-07-01', 0.3275],
    ]);
  });

  it('geçmiş dönemin sonucunu değiştirecek satır eklenmez', async () => {
    newest = { validFrom: new Date('2025-09-17'), validTo: null, annualRate: 0.4225 };
    expect(await sync('2026-12-18', ['20-12-2025', '39.75'], ['17-12-2026', '37.75'])).toEqual([]);
  });
});
