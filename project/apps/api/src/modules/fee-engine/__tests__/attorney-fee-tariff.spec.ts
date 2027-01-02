import { ATTORNEY_FEE_TARIFFS, enforcementAttorneyFee, attorneyFeeTariffOn } from '../attorney-fee-tariff';

/** S42: Avukatlık Asgari Ücret Tarifesi. Beklenen tutarlar Resmî Gazete metninden elle hesaplandı. */
describe('Avukatlık Asgari Ücret Tarifesi — icra takibi', () => {
  const fee = (gun: string, takipMiktari: number, ek: Partial<Parameters<typeof enforcementAttorneyFee>[0]> = {}) =>
    enforcementAttorneyFee({ gun, takipMiktari, asilAlacak: takipMiktari, ...ek });
  const tutar = (gun: string, miktar: number, ek = {}) => {
    const sonuc = fee(gun, miktar, ek);
    if (!sonuc.hesaplandi) throw new Error(sonuc.neden);
    return sonuc.tutar;
  };

  it.each([
    ['2023-09-21', 3600], ['2024-10-02', 3600], ['2024-10-03', 6000], ['2025-11-03', 6000],
    ['2025-11-04', 9000], ['2026-11-02', 9000], ['2026-11-03', 12500], ['2026-12-31', 12500],
  ])('%s günündeki maktu ücret %d', (gun, beklenen) => {
    expect(tutar(gun, 20777.43)).toBe(beklenen);
  });

  it.each([
    ['2023-10-01', 22500, 3600], ['2024-11-01', 37500, 6000], ['2025-12-01', 56250, 9000], ['2026-11-03', 78125, 12500],
  ])('%s: maktu sınır %d dahil maktu; bir üstü nispi', (gun, sinir, maktu) => {
    expect(tutar(gun, sinir)).toBe(maktu);
    expect(tutar(gun, sinir + 1000)).toBe(maktu + 160);
  });

  it('2026 dilimleri kademeli uygulanır', () => {
    expect(tutar('2026-11-03', 800000)).toBe(128000);
    expect(tutar('2026-11-03', 1600000)).toBe(248000);
    expect(tutar('2026-11-03', 3200777.43)).toBe(472101.07); // 128.000 + 120.000 + 224.000 + 777,43 x %13
    expect(tutar('2026-11-03', 24800000)).toBe(1656000);
    expect(tutar('2026-11-03', 24900000)).toBe(1657000); // üst dilim %1
  });

  it('2025 ve 2024 dilimleri kendi sürümünden okunur', () => {
    expect(tutar('2025-11-04', 1200777.43)).toBe(186108.84);
    expect(tutar('2024-10-03', 800777.43)).toBe(124108.84);
  });

  it('maktu ücretin tavanı: 03.11.2026 öncesi asıl alacak, sonrası takipte kesinleşen miktar', () => {
    expect(tutar('2026-11-02', 8777.43, { asilAlacak: 7000 })).toBe(7000);
    expect(tutar('2026-11-03', 8777.43, { asilAlacak: 7000 })).toBe(8777.43);
    expect(tutar('2026-11-03', 8777.43, { asilAlacak: 7000, kesinlesenMiktar: 5777.43 })).toBe(5777.43);
  });

  it('borçlu ödeme süresinde öderse ücretin dörtte üçü ayrıca bildirilir (maktuda da)', () => {
    expect(fee('2026-11-03', 20777.43)).toMatchObject({ odemeSuresindeTutar: 9375 });
    expect(fee('2026-11-03', 800000)).toMatchObject({ odemeSuresindeTutar: 96000 });
  });

  it('tahliye takibinde ayrı maktu ücret uygulanır', () => {
    expect(tutar('2025-11-04', 0, { tahliye: true })).toBe(20000);
    expect(tutar('2026-11-03', 777.43, { tahliye: true })).toBe(26000);
  });

  it('kapsanmayan gün, geçersiz tutar ve 2023 tarifesinin çelişkili son dilimi hesaplanmaz', () => {
    expect(fee('2023-09-20', 20777.43)).toMatchObject({ hesaplandi: false });
    expect(fee('2026-11-03', 0)).toMatchObject({ hesaplandi: false });
    expect(fee('2026-11-03', Number.NaN)).toMatchObject({ hesaplandi: false });
    expect(fee('bozuk', 777.43)).toMatchObject({ hesaplandi: false });
    expect(tutar('2023-10-01', 5600000)).toBeGreaterThan(0);
    expect(fee('2023-10-01', 5600777.43)).toMatchObject({ hesaplandi: false });
  });

  it('her sürüm resmî kaynağını taşır; sonuçta sürüm ve açıklama görünür', () => {
    for (const tarife of ATTORNEY_FEE_TARIFFS) {
      expect(tarife.kaynak).toMatch(/^https:\/\/www\.resmigazete\.gov\.tr\/eskiler\//);
      expect(attorneyFeeTariffOn(tarife.yururluk)).toBe(tarife);
      // Maktu ücret, sınırın ilk dilim oranıyla çarpımıdır (dört resmî metinde de tutuyor)
      expect(tarife.maktuSinir * tarife.dilimler[0].oran).toBe(tarife.maktu);
    }
    expect(fee('2026-11-03', 20777.43)).toMatchObject({ tarife: { yururluk: '2026-11-03' }, aciklama: expect.stringContaining('03.11.2026') });
  });
});
