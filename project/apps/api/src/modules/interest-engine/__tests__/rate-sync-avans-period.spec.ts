import { fetchWithTimeout } from '../../../common/fetch-with-timeout.util';
import { ttk1530Page } from '../../../../test/official-rate-page-html';
import { RateSyncService } from '../rate-sync.service';
import { TTK_1530_PAGE } from '../rates/ttk-1530-rate-table';
import { TCMB_REESKONT_AVANS_HISTORY } from '../rates/tcmb-reeskont-avans';

jest.mock('../../../common/fetch-with-timeout.util', () => ({ fetchWithTimeout: jest.fn() }));

/** 3095 m.1 ve m.2/2: TCMB'nin yıl içindeki değişikliği dönemi bölmez; satır yılbaşında (ya da 5 puan farkla 1 Temmuz'da) başlar. */
const AVANS = 'COMMERCIAL_AVANS_3095_2_2';
const LEGAL = 'LEGAL_3095';

/** Bu dosya anahtarı tanımlı veri servisini sınar; sayfa okuması official-rate-check.db-gated testindedir. Yazılan her şey ADAYDIR (S3-B). */
describe('RateSyncService — oran adayları dönem kuralıyla hazırlanır', () => {
  const previousKey = process.env.TCMB_EVDS_API_KEY;
  const previousFlag = process.env.OFFICIAL_RATE_CHECK_ENABLED;
  const prepare = jest.fn();
  const report = jest.fn();
  let rows: Array<Record<string, any>>;
  const day = (iso: string) => new Date(`${iso}T00:00:00Z`);
  const row = (interestType: string, validFrom: string, validTo: string | null, annualRate: number, verified = true) => ({
    id: `${interestType}-${validFrom}`, interestType, validFrom: day(validFrom), validTo: validTo ? day(validTo) : null, annualRate, source: 'TCMB', sourceRef: null,
    versionHash: 'h', createdAt: day('2026-01-01'), createdBy: null, gazetteDate: null, gazetteNumber: null, verificationMethod: null,
    sourceUrl: verified ? 'https://www.tcmb.gov.tr' : null, verifiedAt: verified ? day('2026-12-27') : null, status: verified ? 'DOGRULANDI' : null, approvedById: verified ? 'sentetik' : null,
  });
  /** [gün, avans]; reeskont her zaman bir puan altta (TCMB tarihçesindeki son satırlarla aynı). */
  type Item = [string, string | null];
  const iso = (tarih: string) => tarih.split('-').reverse().join('-');
  /** İstek 01.01.2020'den başlar: tam yanıt, verilen ilk günden önceki bilinen değişiklikleri de içerir. */
  const withKnown = (items: Item[]): Item[] => items.length === 0 ? [] : [
    ...TCMB_REESKONT_AVANS_HISTORY.changes.filter((c) => c.from >= '2020-01-01' && c.from < iso(items[0][0])).map((c): Item => [iso(c.from), String(c.avans)]),
    ...items,
  ];
  /** Veri servisi yanıtı: gövde gerçek akıştır. */
  const reply = (body: unknown, redirected = false) => ({ ok: true, redirected, body: new Response(typeof body === 'string' ? body : JSON.stringify(body)).body });
  const answer = (given: Item[], names = ['TP.PY.AVANS', 'TP.PY.REESKONT']) => async (url: string) => {
    const avans = url.includes('AVANS');
    const items = withKnown(given);
    return reply({
      items: items.map(([Tarih, value]) => ({ Tarih, [names[avans ? 0 : 1]]: value && !avans ? String(Number(value) - 1) : value })),
    });
  };
  const run = async (today: string, fetchImpl: unknown) => {
    jest.useFakeTimers({ now: new Date(`${today}T09:00:00Z`), doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
    (fetchWithTimeout as jest.Mock).mockReset().mockImplementation((async (url: string) => url === TTK_1530_PAGE
      ? { status: 200, headers: new Headers({ 'content-type': 'text/html' }), body: new Response(ttk1530Page()).body } : (fetchImpl as (url: string) => unknown)(url)) as never);
    const service = new RateSyncService(
      { rateSchedule: { findMany: async ({ where }: any) => rows.filter((r) => r.interestType === where.interestType) }, office: { findUnique: async () => ({ tenantId: 'kiraci-1' }) } } as any,
      { prepare } as any, { report } as any,
    );
    await service.syncRatesForTenant('buro-1');
    return prepare.mock.calls.flatMap(([officeId, candidates]) => candidates.filter((c: any) => [AVANS, LEGAL].includes(c.kind)).map((c: any) => [officeId, c.kind, c.validFrom, c.validTo, c.annualRate]));
  };
  const sync = (today: string, ...items: Item[]) => run(today, answer(items));
  const warning = (): string => { expect(report).toHaveBeenCalledTimes(1); return report.mock.calls[0][0].error.message; };

  beforeEach(() => {
    process.env.TCMB_EVDS_API_KEY = 'gizli-anahtar';
    process.env.OFFICIAL_RATE_CHECK_ENABLED = 'true';
    // TTK adayları bu dosyanın konusu değildir: "zaten bekliyor" sayılır
    prepare.mockReset().mockImplementation(async (_office, candidates) => candidates.filter((c: any) => [AVANS, LEGAL].includes(c.kind)).length);
    report.mockReset().mockResolvedValue(undefined);
    rows = [row(AVANS, '2026-01-01', '2026-12-31', 0.3975), row(LEGAL, '2026-07-31', '2026-12-31', 0.31)];
  });
  afterEach(() => jest.useRealTimers());
  afterAll(() => {
    if (previousKey === undefined) delete process.env.TCMB_EVDS_API_KEY;
    else process.env.TCMB_EVDS_API_KEY = previousKey;
    if (previousFlag === undefined) delete process.env.OFFICIAL_RATE_CHECK_ENABLED;
    else process.env.OFFICIAL_RATE_CHECK_ENABLED = previousFlag;
  });

  it('yıl içindeki değişiklik (17.12.2026) aday üretmez', async () => {
    expect(await sync('2026-12-18', ['20-12-2025', '39.75'], ['17-12-2026', '37.75'])).toEqual([]);
    expect(report).not.toHaveBeenCalled();
  });

  it('31 Aralık gözlenince yeni yılın avans VE kanuni faiz adayı 1 Ocak\'tan başlar; gözlenmeden aday yoktur, uyarı çıkar', async () => {
    expect(await sync('2027-01-02', ['20-12-2025', '39.75'], ['17-12-2026', '37.75'], ['30-12-2026', '37.75'], ['31-12-2026', null])).toEqual([]);
    expect(warning()).toMatch(/avans faizi oranı yok.*31\.12\.2026.*kanuni faiz oranı yok.*31\.12\.2026/s);
    report.mockClear();
    prepare.mockClear();
    expect(await sync('2027-01-11', ['20-12-2025', '39.75'], ['17-12-2026', '37.75'], ['31-12-2026', '37.75'], ['11-01-2027', '37.75'])).toEqual([
      ['buro-1', AVANS, '2027-01-01', '2027-06-30', 0.3775],
      ['buro-1', LEGAL, '2027-01-01', '2027-06-30', 0.294],
    ]);
    // Aday oran değildir: onaylanana kadar bugünün oranı hâlâ yoktur
    expect(warning()).toMatch(/^2 yeni resmî oran adayı onay bekliyor.*Onaylanmadan hesaba girmez\..*onaylı avans faizi oranı yok/s);
  });

  it('31 Aralık görülür görülmez aday hazırlanır (10 Ocak beklenmez); oran ocakta düzeltilirse yeni değerle yeni aday çıkar', async () => {
    const known: Item[] = [['20-12-2025', '39.75'], ['17-12-2026', '37.75']];
    const half = (avans: number, legal: number) => [['buro-1', AVANS, '2027-01-01', '2027-06-30', avans], ['buro-1', LEGAL, '2027-01-01', '2027-06-30', legal]];
    expect(await sync('2027-01-01', ...known, ['31-12-2026', '37.75'])).toEqual(half(0.3775, 0.294));
    prepare.mockClear();
    expect(await sync('2027-01-09', ...known, ['31-12-2026', '35.75'], ['09-01-2027', '35.75'])).toEqual(half(0.3575, 0.278));
  });

  it('dayanak günü iki seride de görülmeden satır yazılmaz: sonraki günün oranı onun yerine geçmez', async () => {
    expect(await sync('2027-02-10', ['20-12-2025', '39.75'], ['17-12-2026', '37.75'], ['30-12-2026', '37.75'], ['31-12-2026', null], ['04-01-2027', '35.75'], ['10-02-2027', '35.75'])).toEqual([]);
    expect(warning()).toContain('Yeni satır için 31.12.2026 günkü TCMB oranı görülmeli ve onaylanmalıdır');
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
    prepare.mockClear();
    rows = [...half];
    expect(await sync('2027-07-01', ['31-12-2026', '37.75'], ['30-06-2027', '32.75'])).toEqual([
      ['buro-1', AVANS, '2027-07-01', '2027-12-31', 0.3275], ['buro-1', LEGAL, '2027-07-01', '2027-12-31', 0.254],
    ]);
  });

  it('eski açık uçlu satırla örtüşen dönem onay bekleyen aday olur ve bildirilir', async () => {
    rows = [row(AVANS, '2025-09-17', null, 0.4225, false), row(LEGAL, '2026-07-31', '2026-12-31', 0.31)];
    expect(await sync('2026-12-18', ['20-12-2025', '39.75'], ['17-12-2026', '37.75'])).toEqual([
      ['buro-1', AVANS, '2026-01-01', '2026-06-30', 0.3975], ['buro-1', AVANS, '2026-07-01', '2026-12-31', 0.3975],
    ]);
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
    ['web sayfasına yönlenme', async () => reply('<html>', true), /veri yerine başka bir sayfa döndürdü/],
    ['yönlenmeden web sayfası', async () => reply('<html>'), /veri yerine başka bir sayfa döndürdü/],
    ['hata kodu', async () => ({ ok: false, status: 403 }), /hata döndürdü \(403\)/],
    ['erişilemiyor', async (url: string) => { throw new Error(`zaman aşımı ${url}`); }, /ulaşılamadı/],
    ['boş yanıt', answer([]), /oranı döndürmedi/],
    ['bir seride dayanak günü boş', async (url: string) => {
      const full = await new Response((await answer([['20-12-2025', '39.75'], ['17-12-2026', '37.75'], ['31-12-2026', '35.75'], ['20-01-2027', '35.75']])(url)).body).json();
      return reply({ items: full.items.map((item: any) => (item.Tarih === '31-12-2026' && url.includes('REESKONT') ? { Tarih: item.Tarih, 'TP.PY.REESKONT': null } : item)) });
    }, /31\.12\.2026 günü.*yalnız birinde/],
    ['bilinen 17.12.2026 değişikliği yanıtta yok', answer([['20-12-2025', '39.75'], ['31-12-2026', '35.75'], ['20-01-2027', '35.75']]), /17\.12\.2026.*içermiyor/],
    ['kayıtlı resmî tarihçeyle çelişen oran', answer([['20-12-2025', '99.75'], ['31-12-2026', '37.75']]), /20\.12\.2025.*uyuşmuyor/],
  ])('TCMB veri servisi — %s: satır yazılmaz, uyarı elle girişi söyler, anahtar ve adres sızmaz', async (_name, fetchImpl, reason) => {
    expect(await run('2027-01-02', fetchImpl)).toEqual([]);
    const text = warning();
    expect(text).toMatch(reason);
    expect(text).toContain('resmî belgesiyle elle girilip onaylanmalıdır');
    expect(text).toContain('Yeni satır için 31.12.2026 günkü TCMB oranı görülmeli ve onaylanmalıdır');
    expect(JSON.stringify(report.mock.calls)).not.toMatch(/gizli-anahtar|https?:|<html>/);
    expect(report.mock.calls[0][0]).toMatchObject({ source: 'CRON', level: 'WARN', tenantId: 'kiraci-1', metadata: { reasonCode: 'RATE_NOT_FOUND' } });
  });

  /** Sonu gelmeyen ya da çok büyük gövde: sınır, gövde belleğe alınırken işler. */
  const stream = (chunks: number, close: boolean) => {
    const seen = { bytes: 0, cancelled: false };
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (seen.bytes >= chunks * 65_536) return close ? controller.close() : new Promise<void>(() => undefined);
        seen.bytes += 65_536;
        controller.enqueue(new Uint8Array(65_536).fill(32));
      },
      cancel() { seen.cancelled = true; },
    });
    return { seen, body };
  };
  const page = (body: unknown) => ({ status: 200, ok: true, redirected: false, headers: new Headers({ 'content-type': 'text/html' }), body, arrayBuffer: async () => new Response(body as never).arrayBuffer(), json: async () => new Response(body as never).json() });
  const start = async (source: 'sayfa' | 'veri servisi', body: unknown) => {
    if (source === 'sayfa') delete process.env.TCMB_EVDS_API_KEY;
    return run('2027-01-02', async (url: string) => {
      if (source === 'veri servisi' && url.includes('REESKONT')) return answer([])(url);
      return page(body);
    });
  };

  it.each(['sayfa', 'veri servisi'] as const)('%s: 2 MB sınırı aşan gövdenin tamamı belleğe alınmaz', async (source) => {
    const { seen, body } = stream(256, true); // 16 MB
    expect(await start(source, body)).toEqual([]);
    expect(seen.bytes).toBeLessThanOrEqual(2 * 1024 * 1024 + 4 * 65_536);
    expect(seen.cancelled).toBe(true);
    if (source === 'sayfa') expect(warning()).toContain('beklenenden büyük');
  });

  it.each(['sayfa', 'veri servisi'] as const)('%s: gövdesi yarıda kalan yanıt süre dolunca bırakılır', async (source) => {
    const { seen, body } = stream(1, false);
    let done = false;
    const running = start(source, body).then(() => { done = true; });
    for (let second = 0; second < 25 && !done; second += 1) {
      await new Promise((resolve) => setImmediate(resolve));
      await jest.advanceTimersByTimeAsync(1_000);
    }
    expect([done, seen.cancelled]).toEqual([true, true]);
    await running;
    expect(warning()).toMatch(/ulaşılamadı/);
  });

  it('denetim varsayılan kapalıdır: istek atılmaz, aday çıkmaz; bugünün oranı varsa uyarı da yoktur, yoksa yazılır', async () => {
    for (const value of [undefined, 'false', '1']) {
      if (value === undefined) delete process.env.OFFICIAL_RATE_CHECK_ENABLED;
      else process.env.OFFICIAL_RATE_CHECK_ENABLED = value;
      expect(await sync('2026-12-27', ['20-12-2025', '39.75'], ['17-12-2026', '37.75'])).toEqual([]);
      expect(report).not.toHaveBeenCalled();
      expect(await sync('2027-01-02', ['20-12-2025', '39.75'], ['17-12-2026', '37.75'], ['31-12-2026', '37.75'])).toEqual([]);
      expect(warning()).toMatch(/onaylı avans faizi oranı yok.*onaylı kanuni faiz oranı yok/s);
      expect(fetchWithTimeout).not.toHaveBeenCalled();
      report.mockClear();
    }
  });

  it('mevduat oranı yazılmaz; oranın banka yazısıyla girileceği bildirilir', async () => {
    const service = new RateSyncService(
      { office: { findMany: async () => [{ id: 'buro-1' }], findUnique: async () => ({ tenantId: 'kiraci-1' }) } } as any, { prepare } as any, { report } as any);
    await service.syncMonthlyMevduatRates();
    expect(prepare).not.toHaveBeenCalled();
    expect(warning()).toMatch(/mevduat faizi.*banka yazısı.*Oran çizelgesi.*faiz bu oranla hesaplanır.*girilmemiş alacakta faiz hesaplanmaz/);
    expect(warning()).not.toContain('desteklenmiyor');
  });
});
