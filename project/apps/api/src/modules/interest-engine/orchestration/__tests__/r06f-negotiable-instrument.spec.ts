/** Çek ve senet kaydına bağlı alacak: faiz başlangıcı, komisyon ve çek tazminatı sınırı. 10.000 TL → günde 10 TL. */
import { buildEngineAccount } from '../../engine-account/engine-account';
import { balance, day, feri, interestFree, principal } from './r06f-balance.fixture';

const cek = (extra: Record<string, unknown> = {}) => ({ id: 'k1', instrumentType: 'CEK', maturityDate: null, presentmentDate: day('2025-01-10'), presentmentDateSource: 'Sentetik banka şerhi', ...extra });
const senet = (extra: Record<string, unknown> = {}) => ({ id: 'k1', instrumentType: 'SENET', maturityDate: day('2025-01-10'), presentmentDate: null, ...extra });
const linked = { instrumentId: 'k1' };
const run = (instrument: Record<string, unknown>, items: Array<Record<string, unknown>>) => balance({ items, tables: { caseInstrument: [instrument] } }, '2025-01-20');
type Raw = Awaited<ReturnType<typeof balance>>;
const codes = (raw: Raw) => raw.diagnostics.perCurrency.map((d) => d.code);

describe('çek ve senette faiz başlangıcı', () => {
  it.each<[string, Record<string, unknown>]>([['çek: ibraz günü', cek()], ['senet: vade günü', senet()], ['vadesi yazılmamış senet (görüldüğünde)', senet({ maturityDate: null })]])('%s → hesaplanır', async (_ad, instrument) => {
    const raw = await run(instrument, [principal('a', 10000, '2025-01-10', linked)]);
    expect(raw.currencyResults[0].result).toMatchObject({ totalInterest: 100 });
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['çek: ibrazdan önce', cek({ presentmentDate: day('2025-01-11') }), 'CHECK_START_BEFORE_PRESENTMENT'],
    ['çek: ibraz günü yazılmamış', cek({ presentmentDate: null }), 'CHECK_PRESENTMENT_MISSING'],
    // S41: vadeden kopyalanmış, dayanağı yazılmamış gün ibraz günü sayılmaz
    ['çek: ibraz günü dayanaksız', cek({ presentmentDateSource: null }), 'CHECK_PRESENTMENT_MISSING'],
    ['çek: dayanak boşluktan ibaret', cek({ presentmentDateSource: '  ' }), 'CHECK_PRESENTMENT_MISSING'],
    ['senet: vadeden önce', senet({ maturityDate: day('2025-01-11') }), 'NOTE_START_BEFORE_MATURITY'],
  ])('%s → hesap durur', async (_ad, instrument, code) => {
    const raw = await run(instrument, [principal('a', 10000, '2025-01-10', linked)]);
    expect(raw.currencyResults[0]).toMatchObject({ result: null, skippedReason: 'INTEREST_UNRESOLVED' });
    expect(codes(raw)).toContain(code);
    expect(buildEngineAccount({ balance: raw }).paraBirimleri[0].gerekceler.join(' ')).not.toMatch(/faiz ayarı çözülemedi/);
  });

  it('faiz istenmeyen çekte ibraz günü aranmaz; çek kaydına bağlı olmayan alacak denetlenmez', async () => {
    expect((await run(cek({ presentmentDate: null }), [interestFree('a', 10000, linked)])).currencyResults[0].result).not.toBeNull();
    expect((await run(cek(), [principal('a', 10000, '2025-01-02')])).currencyResults[0].result).not.toBeNull();
  });
});

describe('komisyon ve çek tazminatı sınırı', () => {
  const alacak = principal('a', 10000, '2025-01-10', linked);
  it.each<[string, Record<string, unknown>, string | null]>([
    ['komisyon binde üç', feri('k', 'EXPENSE', 30, { description: 'Çek komisyonu' }), null],
    ['komisyon binde üçü aşıyor', feri('k', 'EXPENSE', 30.01, { description: 'ÇEK KOMİSYONU' }), 'INSTRUMENT_COMMISSION_LIMIT'],
    ['banka havale komisyonu kambiyo komisyonu değildir', feri('k', 'EXPENSE', 50, { description: 'Banka havale komisyonu' }), null],
    ['tazminat yüzde on', feri('t', 'CHECK_PENALTY', 1000, linked), null],
    ['tazminat yüzde onu aşıyor', feri('t', 'CHECK_PENALTY', 1000.01, linked), 'CHECK_PENALTY_LIMIT'],
    ['kaydı yazılmamış tazminat bütün çeklerle ölçülür', feri('t', 'CHECK_PENALTY', 1000.01), 'CHECK_PENALTY_LIMIT'],
    ['adındaki "Kartal" yer adıdır, kart komisyonu sayılmaz', feri('k', 'EXPENSE', 100, { description: 'Komisyon (Kartal Şubesi)' }), 'INSTRUMENT_COMMISSION_LIMIT'],
  ])('%s', async (_ad, item, code) => {
    const raw = await run(cek(), [alacak, item]);
    if (!code) {
      expect(raw.currencyResults[0].result).not.toBeNull();
      return;
    }
    expect(raw.currencyResults[0]).toMatchObject({ result: null, skippedReason: 'INTEREST_UNRESOLVED' });
    expect(codes(raw)).toContain(code);
  });

  it('sınır kuruşa yuvarlanır: 101,70 TL çekte 0,31 TL komisyon ve 10,17 TL tazminat sınırı aşmaz, bir kuruş fazlası aşar', async () => {
    const small = principal('a', 101.7, '2025-01-10', linked);
    const fees = (commission: number, penalty: number) => [small, feri('k', 'EXPENSE', commission, { description: 'Komisyon alacağı' }), feri('t', 'CHECK_PENALTY', penalty, linked)];
    expect((await run(cek(), fees(0.31, 10.17))).currencyResults[0].result).not.toBeNull();
    expect(codes(await run(cek(), fees(0.32, 10.18)))).toEqual(expect.arrayContaining(['INSTRUMENT_COMMISSION_LIMIT', 'CHECK_PENALTY_LIMIT']));
  });

  it('çek kaydına bağlı alacağı olmayan dosyada sınır denetlenmez; komisyon toplamı ölçülür', async () => {
    expect((await balance({ items: [principal('a', 10000, '2025-01-10'), feri('k', 'EXPENSE', 90, { description: 'Komisyon' })] }, '2025-01-20')).currencyResults[0].result).not.toBeNull();
    const two = [feri('k1x', 'EXPENSE', 20, { description: 'Komisyon' }), feri('k2x', 'EXPENSE', 20, { description: 'Komisyon' })];
    expect(codes(await run(senet(), [alacak, ...two]))).toContain('INSTRUMENT_COMMISSION_LIMIT');
  });

  it('çeke bağlı tazminatla çeki yazılmamış tazminat birlikte yüzde onu aşamaz', async () => {
    const penalties = (free: number) => [alacak, feri('t', 'CHECK_PENALTY', 600, linked), feri('t2', 'CHECK_PENALTY', free)];
    expect((await run(cek(), penalties(400))).currencyResults[0].result).not.toBeNull();
    const over = await run(cek(), penalties(400.01));
    expect(over.currencyResults[0]).toMatchObject({ result: null, skippedReason: 'INTEREST_UNRESOLVED' });
    expect(codes(over)).toEqual(['CHECK_PENALTY_LIMIT']);
  });
});

describe('sınırı denetlenemeyen komisyon ve tazminat sessiz geçmez (SD-2, SD-3)', () => {
  const alacak = principal('a', 10000, '2025-01-10', linked);
  const UNCLEAR = 'INSTRUMENT_COMMISSION_NOT_CHECKED';
  const PENALTY = 'CHECK_PENALTY_NOT_CHECKED';
  const expense = (amount: number, description: string | null) => feri('k', 'EXPENSE', amount, { description });

  it.each<[string, Array<Record<string, unknown>>, string | null]>([
    ['adı boş masraf sınırı aşıyor', [alacak, expense(100, null)], UNCLEAR],
    ['adında banka geçen çek komisyonu', [alacak, expense(100, 'Çek komisyonu (Sentetik Bankası)')], UNCLEAR],
    ['aksansız yazılmış çek komisyonu', [alacak, expense(100, 'cek komisyonu (banka havalesi)')], UNCLEAR],
    ['adında "Kartal" ve banka geçen komisyon', [alacak, expense(100, 'Banka komisyonu - Kartal')], UNCLEAR],
    ['kredi kartı komisyonu', [alacak, expense(100, 'Kredi kartı komisyonu')], null],
    ['adı yalnız "Banka komisyonu"', [alacak, expense(100, 'BANKA KOMİSYONU')], UNCLEAR],
    ['adı boş masraf komisyonla birlikte sınırı aşıyor', [alacak, expense(20, null), feri('k2', 'EXPENSE', 20, { description: 'Komisyon' })], UNCLEAR],
    ['adı boş masraf sınırı aşmıyor', [alacak, expense(30, ' ')], null],
    ['havale komisyonu', [alacak, expense(100, 'Banka havale komisyonu')], null],
    ['adı komisyon olmayan masraf', [alacak, expense(100, 'Posta gideri')], null],
    ['asıl alacak çeke bağlı değil, çek komisyonu yazılmış', [principal('a', 10000, '2025-01-10'), expense(100, 'Çek komisyonu')], UNCLEAR],
    ['çeksiz dosyada komisyon', [principal('a', 10000, '2025-01-10'), expense(100, 'Komisyon')], null],
    ['çeksiz dosyada adı boş masraf', [principal('a', 10000, '2025-01-10'), expense(100, null)], null],
    ['asıl alacak çeke bağlı değil, tazminat bağlı', [principal('a', 10000, '2025-01-10'), feri('t', 'CHECK_PENALTY', 2000, linked)], PENALTY],
    ['tazminat asıl alacağı olmayan başka çeke bağlı', [alacak, feri('t', 'CHECK_PENALTY', 2000, { instrumentId: 'k2' })], PENALTY],
    ['tazminat senede bağlı', [principal('a', 10000, '2025-01-10', { instrumentId: 'k3' }), feri('t', 'CHECK_PENALTY', 500, { instrumentId: 'k3' })], PENALTY],
  ])('%s', async (_ad, items, code) => {
    const raw = await balance({ items, tables: { caseInstrument: [cek(), cek({ id: 'k2' }), senet({ id: 'k3' })] } }, '2025-01-20');
    expect(raw.currencyResults[0].result).not.toBeNull();
    const warned = buildEngineAccount({ balance: raw }).paraBirimleri[0].uyarilar.filter((text) => text.includes('sınırı denetlenemedi'));
    expect(warned).toHaveLength(code ? 1 : 0);
    expect(codes(raw).filter((item) => item === UNCLEAR || item === PENALTY)).toEqual(code ? [code] : []);
  });

  it('başka para birimindeki tazminat da söylenir; sınırı aşan komisyon ayrıca denetlenemedi diye yazılmaz', async () => {
    const usd = feri('t', 'CHECK_PENALTY', 500, { currency: 'USD', ...linked });
    expect((await run(cek(), [alacak, usd])).diagnostics.perCurrency).toContainEqual(expect.objectContaining({ code: PENALTY, currency: 'USD' }));
    const over = await run(cek(), [alacak, expense(100, null), feri('k2', 'EXPENSE', 31, { description: 'Komisyon' })]);
    expect(codes(over)).toContain('INSTRUMENT_COMMISSION_LIMIT');
    expect(codes(over)).not.toContain(UNCLEAR);
  });
});
