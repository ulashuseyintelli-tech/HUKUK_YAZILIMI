/** Çek ve senet kaydına bağlı alacak: faiz başlangıcı, komisyon ve çek tazminatı sınırı. 10.000 TL → günde 10 TL. */
import { buildEngineAccount } from '../../engine-account/engine-account';
import { balance, day, feri, interestFree, principal } from './r06f-balance.fixture';

const cek = (extra: Record<string, unknown> = {}) => ({ id: 'k1', instrumentType: 'CEK', maturityDate: null, presentmentDate: day('2025-01-10'), ...extra });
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
});
