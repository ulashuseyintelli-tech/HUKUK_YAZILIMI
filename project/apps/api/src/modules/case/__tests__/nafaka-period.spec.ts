/** S27: nafakanın her ayı ayrı kalemdir; faiz o ayın vadesinden önce başlamaz, faizsizliğin gerekçesi yazılır. Değerler sentetiktir. */
import { buildClaimItemData } from '../due-to-claim-item.mapper';
import { assertNafakaClaimChange, assertNafakaInterestStart, assertNafakaMonthUnchanged, assertNafakaPeriods } from '../nafaka-period';
import { balance, payment, principal } from '../../interest-engine/orchestration/__tests__/r06f-balance.fixture';

const ay = (extra: Record<string, unknown> = {}) => ({
  type: 'PRINCIPAL', amount: 777.43, dueDate: '2026-01-05', nafakaPeriodKey: 'ISTIRAK:1. çocuk:2026-01', interestTypeCode: 'LEGAL_3095', interestStartDate: '2026-01-05', ...extra,
});
const codeOf = (dues: object[]): string | null => {
  try {
    assertNafakaPeriods(dues as never);
    return null;
  } catch (error) {
    return (error as { getResponse(): { code: string } }).getResponse().code;
  }
};

describe('aylık nafaka kabul kuralları', () => {
  it.each<[string, object[], string | null]>([
    ['geçerli ay', [ay()], null],
    ['faiz ilamdaki sonraki günden', [ay({ interestStartDate: '2026-03-10' })], null],
    ['aynı ayda iki ayrı nafaka', [ay(), ay({ nafakaPeriodKey: 'ISTIRAK:2. çocuk:2026-01' })], null],
    ['gerekçeli faizsiz ay', [ay({ interestTypeCode: null, interestStartDate: undefined, interestAccrualStatus: 'NO_INTEREST', noInterestReason: 'Müvekkil faiz istemiyor.' })], null],
    ['nafaka anahtarı olmayan kalem', [{ type: 'PRINCIPAL', amount: 1, dueDate: '2020-01-01' }], null],
    ['aynı ay iki kez', [ay(), ay()], 'NAFAKA_AYI_YINELENDI'],
    ['gerekçesiz faizsiz ay', [ay({ interestAccrualStatus: 'NO_INTEREST', noInterestReason: ' ' })], 'NAFAKA_FAIZSIZLIK_GEREKCESI_GEREKLI'],
    ['faiz seçilmemiş', [ay({ interestTypeCode: undefined })], 'NAFAKA_FAIZ_SECIMI_GEREKLI'],
    ['faiz vadeden önce', [ay({ interestStartDate: '2026-01-04' })], 'NAFAKA_FAIZ_VADEDEN_ONCE'],
    ['vade aydan önce', [ay({ dueDate: '2025-12-31', interestStartDate: undefined })], 'NAFAKA_VADESI_AYDAN_ONCE'],
    ['masraf türünde', [ay({ type: 'EXPENSE' })], 'NAFAKA_KALEM_TURU'],
    ['döviz', [ay({ currency: 'USD' })], 'NAFAKA_PARA_BIRIMI'],
    ['on üçüncü ay', [ay({ nafakaPeriodKey: 'ISTIRAK::2026-13' })], 'NAFAKA_AYI_GECERSIZ'],
  ])('%s', (_ad, dues, code) => {
    expect(codeOf(dues)).toBe(code);
  });

  it.each<[string, Record<string, unknown>, string | null]>([
    ['aynı kalem', {}, null],
    ['tür', { itemType: 'EXPENSE' }, 'türü değiştirilemez'],
    ['para birimi', { currency: 'USD' }, 'yalnız Türk Lirası'],
    ['vade aydan önce', { dueDate: '2025-12-31' }, 'o aydan önce olamaz'],
    ['vade boş', { dueDate: null }, 'vadesi boşaltılamaz'],
    ['faiz vadeden önce', { interestStartDate: new Date('2026-01-04') }, 'vadesinden önce'],
  ])('kayıtlı nafaka kaleminde değişiklik: %s', (_ad, change, reason) => {
    const run = (key: string | null) => () => assertNafakaClaimChange(key, { itemType: 'PRINCIPAL', currency: 'TRY', dueDate: new Date('2026-01-05'), interestStartDate: '2026-01-05', ...change });
    if (reason) expect(run('ISTIRAK::2026-01')).toThrow(reason);
    else expect(run('ISTIRAK::2026-01')).not.toThrow();
    expect(run(null)).not.toThrow();
  });

  it('kayıtlı ay değiştirilemez; gönderilmeyen ya da aynı ay kabul edilir', () => {
    expect(() => assertNafakaMonthUnchanged('ISTIRAK::2026-01', undefined)).not.toThrow();
    expect(() => assertNafakaMonthUnchanged('ISTIRAK::2026-01', 'ISTIRAK::2026-01')).not.toThrow();
    expect(() => assertNafakaMonthUnchanged(undefined, null)).not.toThrow();
    for (const key of ['ISTIRAK::2026-02', null]) expect(() => assertNafakaMonthUnchanged('ISTIRAK::2026-01', key)).toThrow('değiştirilemez');
    expect(() => assertNafakaMonthUnchanged(null, 'ISTIRAK::2026-01')).toThrow('değiştirilemez');
  });

  it('kalem değişikliğinde de faiz vadeden önceye alınamaz; nafaka olmayan kaleme karışılmaz', () => {
    expect(() => assertNafakaInterestStart('ISTIRAK::2026-01', new Date('2026-01-05'), new Date('2026-01-04'))).toThrow('vadesinden önce');
    expect(() => assertNafakaInterestStart(null, new Date('2026-01-05'), new Date('2025-01-04'))).not.toThrow();
  });

  it('anahtar alacak kalemine taşınır', () => {
    expect(buildClaimItemData('t1', 'c1', ay() as never, 'PRINCIPAL')).toMatchObject({ itemType: 'PRINCIPAL', amount: 777.43, nafakaPeriodKey: 'ISTIRAK:1. çocuk:2026-01' });
    expect(buildClaimItemData('t1', 'c1', ay({ nafakaPeriodKey: undefined }) as never, 'PRINCIPAL')).not.toHaveProperty('nafakaPeriodKey');
  });
});

it('her ayın faizi kendi başlangıcından işler; ödeme aylara ayrı ayrı düşer', async () => {
  const aylar = [principal('ocak', 1000, '2025-01-11'), principal('subat', 2000, '2025-02-10')];
  // yüzde 36,5: 1.000 TL için günde 1 TL
  const odemesiz = await balance({ items: aylar }, '2025-02-20');
  expect(odemesiz.currencyResults[0].result).toMatchObject({ totalInterest: 60 });
  // 10.02'de 1.030 TL: önce ocağın 30 TL faizi, sonra ocağın 1.000 TL'si kapanır; şubat ayakta kalır
  const odemeli = await balance({ items: aylar, payments: [payment('o1', '2025-02-10', 1030)] }, '2025-02-20');
  expect(odemeli.currencyResults[0].result).toMatchObject({ totalInterest: 50 });
  const kalan = JSON.stringify(odemeli.currencyResults[0].result);
  expect(kalan).toContain('"subat"');
});
