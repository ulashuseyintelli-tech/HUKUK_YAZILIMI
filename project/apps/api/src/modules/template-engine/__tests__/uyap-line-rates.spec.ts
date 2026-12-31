import { InterestRateUnavailableError } from '../../interest-engine/rates/interest-rate-unavailable';
import { compareInterestClaims, type UyapInterestLine } from '../takip-talebi-interest-parity';
import { comparableLines, withScheduleRates } from '../uyap-line-rates';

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

/** Fark kapısı: oran kaleme bağlı çizelgedeyse satır oradan okunur; Türk Lirasına çevrilen alacak TL üzerinden karşılaştırılır (soru 6-B, 10-B). */
describe('comparableLines', () => {
  const satirlar = (kind: string, annualRatePercent: number, validFrom: string, validTo: string | null) => ({ kind, validFrom, validTo, annualRatePercent, sourceReference: 'Sentetik kaynak 1' });
  const kiyas = async (kalem: Record<string, unknown>, satir: Partial<UyapInterestLine>, tl = false, dosya: Record<string, unknown> = {}) => {
    const item = { id: 'K1', itemType: 'PRINCIPAL', status: 'ACTIVE', amount: 1000, demandedAmount: 1000, currency: 'USD', ...kalem };
    return (await comparableLines(rates, 'buro', { claimItems: [item], ...dosya }, GUN, [{ ...SATIR, ref: 'K1', currency: item.currency as string, ...satir }], tl))[0];
  };
  const BANKA = [satirlar('DOVIZ_BANKA', 3.65, '2026-01-01', '2026-12-31')];
  const MEVDUAT = 'MEVDUAT_USD_KAMU';

  it('döviz mevduatı: banka yazısının takip günündeki oranı okunur', async () => {
    expect((await kiyas({ interestTypeCode: MEVDUAT, interestRateSchedule: BANKA }, { interestType: MEVDUAT })).interestRate).toBe(3.65);
  });

  it('sözleşme: vadeden sonra temerrüt satırının oranı okunur; akdi oran yazılıysa ezilmez, fark kalır', async () => {
    const kalem = { currency: 'TRY', interestTypeCode: 'CONTRACTUAL', interestRateSchedule: [satirlar('AKDI', 30, '2025-01-01', '2025-12-31'), satirlar('TEMERRUT', 45, '2026-01-01', null)] };
    expect((await kiyas(kalem, { interestType: 'CONTRACTUAL' })).interestRate).toBe(45);
    expect((await kiyas(kalem, { interestType: 'CONTRACTUAL', interestRate: 30 })).interestRate).toBe(30);
  });

  it.each<[string, Record<string, unknown>, Partial<UyapInterestLine>]>([
    ['çizelge takip gününü kapsamıyor', { interestTypeCode: MEVDUAT, interestRateSchedule: [satirlar('DOVIZ_BANKA', 3.65, '2025-01-01', '2025-12-31')] }, { interestType: MEVDUAT }],
    ['çizelge yok', { interestTypeCode: MEVDUAT }, { interestType: MEVDUAT }],
    ['satırın türü kalemden farklı', { interestTypeCode: MEVDUAT, interestRateSchedule: BANKA }, { interestType: 'CONTRACTUAL' }],
    ['satır başka kaleme bağlı', { interestTypeCode: MEVDUAT, interestRateSchedule: BANKA }, { interestType: MEVDUAT, ref: 'K2' }],
    ['UYAP kodu doğrulanmış tür: dövize TL türü yazılmış', { interestTypeCode: 'LEGAL_3095', interestRateSchedule: BANKA }, { interestType: 'LEGAL_3095' }],
  ])('%s: oran boş kalır, fark görünür', async (_ad, kalem, satir) => {
    expect((await kiyas(kalem, satir)).interestRate).toBeNull();
  });

  it('çevrilen alacak: döviz türü ve oranı yerine dosyada açıkça seçilmiş TL türü ve tablodaki oranı; para birimi ve gün kaydınkidir', async () => {
    const acik = { interestType: 'YASAL', metadata: { interestTypeSource: 'REQUEST_EXPLICIT' } };
    const kalem = { interestTypeCode: MEVDUAT, interestRateSchedule: BANKA };
    expect(await kiyas(kalem, { interestType: MEVDUAT, interestRate: 3.65 }, true, acik)).toMatchObject({ interestType: 'YASAL', interestRate: 24, currency: 'USD', interestStartDate: GUN });
    // Kalemin kendi TL türü dosyanınkinden önce gelir; açık seçim yoksa tür tahmin edilmez
    expect(await kiyas({ interestTypeCode: 'COMMERCIAL_AVANS_3095_2_2' }, { interestType: 'AVANS' }, true, acik)).toMatchObject({ interestType: 'AVANS', interestRate: 39.75 });
    expect(await kiyas(kalem, { interestType: MEVDUAT }, true, { interestType: 'YASAL' })).toMatchObject({ interestType: MEVDUAT, interestRate: null });
  });
});
