import { fetchWithTimeout } from '../../../common/fetch-with-timeout.util';
import { RateSyncService } from '../rate-sync.service';
import { TCMB_REESKONT_AVANS_HISTORY } from '../rates/tcmb-reeskont-avans';

jest.mock('../../../common/fetch-with-timeout.util', () => ({ fetchWithTimeout: jest.fn() }));

/** 3095 m.1 ve m.2/2: TCMB'nin yıl içindeki değişikliği dönemi bölmez; satır yılbaşında (ya da 5 puan farkla 1 Temmuz'da) başlar. */
const AVANS = 'COMMERCIAL_AVANS_3095_2_2';
const LEGAL = 'LEGAL_3095';

describe('RateSyncService — oranlar dönem kuralıyla yazılır', () => {
  const previousKey = process.env.TCMB_EVDS_API_KEY;
  const addRate = jest.fn();
  const report = jest.fn();
  let rows: Array<Record<string, any>>;
  const day = (iso: string) => new Date(`${iso}T00:00:00Z`);
  const row = (interestType: string, validFrom: string, validTo: string | null, annualRate: number, verified = true) => ({
    id: `${interestType}-${validFrom}`, interestType, validFrom: day(validFrom), validTo: validTo ? day(validTo) : null, annualRate, source: 'TCMB', sourceRef: null,
    versionHash: 'h', createdAt: day('2026-01-01'), createdBy: null, gazetteDate: null, gazetteNumber: null, verificationMethod: null,
    sourceUrl: verified ? 'https://www.tcmb.gov.tr' : null, verifiedAt: verified ? day('2026-12-27') : null, status: verified ? 'DOGRULANDI' : null,
  });
  /** [gün, avans]; reeskont her zaman bir puan altta (TCMB tarihçesindeki son satırlarla aynı). */
  type Item = [string, string | null];
  const iso = (tarih: string) => tarih.split('-').reverse().join('-');
  /** İstek 01.01.2020'den başlar: tam yanıt, verilen ilk günden önceki bilinen değişiklikleri de içerir. */
  const withKnown = (items: Item[]): Item[] => items.length === 0 ? [] : [
    ...TCMB_REESKONT_AVANS_HISTORY.changes.filter((c) => c.from >= '2020-01-01' && c.from < iso(items[0][0])).map((c): Item => [iso(c.from), String(c.avans)]),
    ...items,
  ];
  const answer = (given: Item[], names = ['TP.PY.AVANS', 'TP.PY.REESKONT']) => async (url: string) => {
    const avans = url.includes('AVANS');
    const items = withKnown(given);
    return { ok: true, redirected: false, json: async () => ({
      items: items.map(([Tarih, value]) => ({ Tarih, [names[avans ? 0 : 1]]: value && !avans ? String(Number(value) - 1) : value })),
    }) };
  };
  const run = async (today: string, fetchImpl: unknown) => {
    jest.useFakeTimers({ now: new Date(`${today}T09:00:00Z`) });
    (fetchWithTimeout as jest.Mock).mockReset().mockImplementation(fetchImpl as never);
    const service = new RateSyncService(
      { rateSchedule: { findMany: async ({ where }: any) => rows.filter((r) => r.interestType === where.interestType) }, office: { findUnique: async () => ({ tenantId: 'kiraci-1' }) } } as any,
      { addRate } as any, { report } as any,
    );
    await service.syncRatesForTenant('buro-1');
    return addRate.mock.calls.map(([rate, officeId]) => [officeId, rate.interestType, rate.validFrom, rate.validTo, rate.annualRate]);
  };
  const sync = (today: string, ...items: Item[]) => run(today, answer(items));
  const warning = (): string => { expect(report).toHaveBeenCalledTimes(1); return report.mock.calls[0][0].error.message; };

  beforeEach(() => {
    process.env.TCMB_EVDS_API_KEY = 'gizli-anahtar';
    addRate.mockReset().mockImplementation(async (rate) => { rows.push(row(rate.interestType, rate.validFrom, rate.validTo, rate.annualRate)); });
    report.mockReset().mockResolvedValue(undefined);
    rows = [row(AVANS, '2026-01-01', '2026-12-31', 0.3975), row(LEGAL, '2026-07-31', '2026-12-31', 0.31)];
  });
  afterEach(() => jest.useRealTimers());
  afterAll(() => {
    if (previousKey === undefined) delete process.env.TCMB_EVDS_API_KEY;
    else process.env.TCMB_EVDS_API_KEY = previousKey;
  });

  it('yıl içindeki değişiklik (17.12.2026) satır eklemez', async () => {
    expect(await sync('2026-12-18', ['20-12-2025', '39.75'], ['17-12-2026', '37.75'])).toEqual([]);
    expect(report).not.toHaveBeenCalled();
  });

  it('31 Aralık gözlenince yeni yılın avans VE kanuni faiz satırı 1 Ocak\'tan başlar; gözlenmeden eklenmez, uyarı çıkar', async () => {
    expect(await sync('2027-01-02', ['20-12-2025', '39.75'], ['17-12-2026', '37.75'], ['30-12-2026', '37.75'], ['31-12-2026', null])).toEqual([]);
    expect(warning()).toMatch(/avans faizi oranı yok.*31\.12\.2026.*kanuni faiz oranı yok.*31\.12\.2026/s);
    report.mockClear();
    expect(await sync('2027-01-11', ['20-12-2025', '39.75'], ['17-12-2026', '37.75'], ['31-12-2026', '37.75'], ['11-01-2027', '37.75'])).toEqual([
      ['buro-1', AVANS, '2027-01-01', '2027-06-30', 0.3775],
      ['buro-1', LEGAL, '2027-01-01', '2027-06-30', 0.294],
    ]);
    expect(report).not.toHaveBeenCalled();
  });

  it('31 Aralık oranı ocak başında geriye dönük düzeltilebilir (31.12.2021 örneği): 10 Ocak görülmeden satır yazılmaz, sonra düzeltilmiş oran yazılır', async () => {
    const known: Item[] = [['20-12-2025', '39.75'], ['17-12-2026', '37.75']];
    expect(await sync('2027-01-01', ...known, ['31-12-2026', '37.75'])).toEqual([]);
    expect(warning()).toContain('10.01.2027 gününe kadar görülmeden');
    expect(await sync('2027-01-09', ...known, ['31-12-2026', '35.75'], ['09-01-2027', '35.75'])).toEqual([]);
    expect(await sync('2027-01-10', ...known, ['31-12-2026', '35.75'], ['10-01-2027', '35.75'])).toEqual([
      ['buro-1', AVANS, '2027-01-01', '2027-06-30', 0.3575],
      ['buro-1', LEGAL, '2027-01-01', '2027-06-30', 0.278],
    ]);
  });

  it('dayanak günü iki seride de görülmeden satır yazılmaz: sonraki günün oranı onun yerine geçmez', async () => {
    expect(await sync('2027-02-10', ['20-12-2025', '39.75'], ['17-12-2026', '37.75'], ['30-12-2026', '37.75'], ['31-12-2026', null], ['04-01-2027', '35.75'], ['10-02-2027', '35.75'])).toEqual([]);
    expect(warning()).toContain('Yeni satır için 31.12.2026 günkü TCMB oranı görülmelidir');
    report.mockClear();
    rows = [row(AVANS, '2027-01-01', '2027-06-30', 0.3775), row(LEGAL, '2027-01-01', '2027-06-30', 0.294)];
    expect(await sync('2027-07-05', ['31-12-2026', '37.75'], ['02-07-2027', '30.00'])).toEqual([]);
    expect(warning()).toContain('30.06.2027');
  });

  it('30 Haziran farkı beş puanın altındaysa aynı oran sürer, beş puansa yeni oran 1 Temmuz\'da başlar', async () => {
    const half = [row(AVANS, '2027-01-01', '2027-06-30', 0.3775), row(LEGAL, '2027-01-01', '2027-06-30', 0.294)];
    rows = [...half];
    expect(await sync('2027-07-01', ['31-12-2026', '37.75'], ['30-06-2027', '32.80'])).toEqual([
      ['buro-1', AVANS, '2027-07-01', '2027-12-31', 0.3775], ['buro-1', LEGAL, '2027-07-01', '2027-12-31', 0.294],
    ]);
    addRate.mockClear();
    rows = [...half];
    expect(await sync('2027-07-01', ['31-12-2026', '37.75'], ['30-06-2027', '32.75'])).toEqual([
      ['buro-1', AVANS, '2027-07-01', '2027-12-31', 0.3275], ['buro-1', LEGAL, '2027-07-01', '2027-12-31', 0.254],
    ]);
  });

  it('eski açık uçlu satırla örtüşen dönem yazılmaz, bildirilir', async () => {
    rows = [row(AVANS, '2025-09-17', null, 0.4225, false), row(LEGAL, '2026-07-31', '2026-12-31', 0.31)];
    expect(await sync('2026-12-18', ['20-12-2025', '39.75'], ['17-12-2026', '37.75'])).toEqual([]);
    expect(warning()).toMatch(/17\.09\.2025 gününden beri kayıtlı eski satırın \(%42,25\).*kullanılmıyor/);
  });

  it('yönlendirme izlenmez: anahtar başka adrese taşınamaz', async () => {
    await run('2026-12-18', answer([['20-12-2025', '39.75'], ['17-12-2026', '37.75']]));
    for (const [, init] of (fetchWithTimeout as jest.Mock).mock.calls) expect(init).toMatchObject({ redirect: 'manual' });
    report.mockClear();
    expect(await run('2026-12-18', async () => ({ ok: false, status: 302, redirected: false }))).toEqual([]);
    expect(warning()).toContain('başka bir sayfa');
  });

  it('alan adı alt çizgili gelse de okunur', async () => {
    rows = [];
    expect(await run('2026-12-18', answer([['20-12-2025', '39.75'], ['17-12-2026', '37.75']], ['TP_PY_AVANS', 'TP_PY_REESKONT']))).toHaveLength(3);
  });

  it.each<[string, unknown, RegExp]>([
    ['web sayfasına yönlenme', async () => ({ ok: true, redirected: true, json: async () => { throw new SyntaxError('<html>'); } }), /veri yerine başka bir sayfa döndürdü/],
    ['yönlenmeden web sayfası', async () => ({ ok: true, redirected: false, json: async () => { throw new SyntaxError('<html>'); } }), /veri yerine başka bir sayfa döndürdü/],
    ['hata kodu', async () => ({ ok: false, status: 403 }), /hata döndürdü \(403\)/],
    ['erişilemiyor', async (url: string) => { throw new Error(`zaman aşımı ${url}`); }, /ulaşılamadı/],
    ['boş yanıt', answer([]), /oranı döndürmedi/],
    ['bir seride dayanak günü boş', async (url: string) => {
      const full = await (await answer([['20-12-2025', '39.75'], ['17-12-2026', '37.75'], ['31-12-2026', '35.75'], ['20-01-2027', '35.75']])(url)).json();
      return { ok: true, redirected: false, json: async () => ({ items: full.items.map((item: any) => (item.Tarih === '31-12-2026' && url.includes('REESKONT') ? { Tarih: item.Tarih, 'TP.PY.REESKONT': null } : item)) }) };
    }, /31\.12\.2026 günü.*yalnız birinde/],
    ['bilinen 17.12.2026 değişikliği yanıtta yok', answer([['20-12-2025', '39.75'], ['31-12-2026', '35.75'], ['20-01-2027', '35.75']]), /17\.12\.2026.*içermiyor/],
    ['kayıtlı resmî tarihçeyle çelişen oran', answer([['20-12-2025', '99.75'], ['31-12-2026', '37.75']]), /20\.12\.2025.*uyuşmuyor/],
  ])('TCMB veri servisi — %s: satır yazılmaz, uyarı elle girişi söyler, anahtar ve adres sızmaz', async (_name, fetchImpl, reason) => {
    expect(await run('2027-01-02', fetchImpl)).toEqual([]);
    const text = warning();
    expect(text).toMatch(reason);
    expect(text).toContain('Oranlar otomatik güncellenmiyor');
    expect(text).toContain('Yeni satır için 31.12.2026 günkü TCMB oranı görülmelidir');
    expect(JSON.stringify(report.mock.calls)).not.toMatch(/gizli-anahtar|https?:|<html>/);
    expect(report.mock.calls[0][0]).toMatchObject({ source: 'CRON', level: 'WARN', tenantId: 'kiraci-1', metadata: { reasonCode: 'RATE_NOT_FOUND' } });
  });

  it('anahtar yoksa istek atılmaz, uyarı yazılır', async () => {
    delete process.env.TCMB_EVDS_API_KEY;
    expect(await sync('2026-12-27')).toEqual([]);
    expect(fetchWithTimeout).not.toHaveBeenCalled();
    expect(warning()).toMatch(/anahtarı tanımlı değil.*otomatik güncellenmiyor/);
  });

  it('mevduat oranı yazılmaz; otomatik yüklenmediği bildirilir', async () => {
    const service = new RateSyncService(
      { office: { findMany: async () => [{ id: 'buro-1' }], findUnique: async () => ({ tenantId: 'kiraci-1' }) } } as any, { addRate } as any, { report } as any);
    await service.syncMonthlyMevduatRates();
    expect(addRate).not.toHaveBeenCalled();
    expect(warning()).toMatch(/mevduat faizi.*desteklenmiyor/);
  });
});
