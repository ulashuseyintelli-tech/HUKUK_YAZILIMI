/**
 * Üretim motoru ↔ bağımsız faiz referansı: 191 sentetik senaryonun hepsi dosya bakiyesi hesabından (CaseBalanceService)
 * geçer; oranlar ürünün doğrulanmış kataloğundan gelir. Tolerans yoktur. Referansın beklenen değeri motora göre değiştirilmez;
 * COKLU_ANAPARA-01 ve -05 beklenenleri S22-A kararıyla (TBK 100-101-102, borç borç) bağımsız yeniden hesaplandı;
 * bilinen farklar faiz-referans.farklar.ts içinde gerekçesiyle ve motorun bugünkü sonucuyla sabittir.
 */
import { REFERANS_SENARYOLARI, kurus, motorMetni, motoruCalistir, siniflandir, type MotorSonucu } from './faiz-referans.bridge';
import { BAGLANAMAYAN, SAYILAR, UYUSMAYAN } from './faiz-referans.farklar';

describe('faiz motoru — bağımsız referans', () => {
  it.each(REFERANS_SENARYOLARI.map((s) => [s.id, s.baslik, s] as const))('%s %s', async (id, _baslik, s) => {
    const motor = await motoruCalistir(s);
    const fark = UYUSMAYAN[id] ?? BAGLANAMAYAN[id];
    if (fark) {
      expect({ sinif: siniflandir(s, motor), motor: motorMetni(motor) }).toEqual({ sinif: 'UYUSMAYAN', motor: fark.motor });
      if (fark.uyari) expect(motor.durdu ? [] : motor.uyarilar).toContain(fark.uyari);
      return;
    }
    // Uyuşmazlıkta iki taraf da iletide görünsün
    expect({ sinif: siniflandir(s, motor), motor: motorMetni(motor), beklenen: s.beklenen }).not.toMatchObject({ sinif: 'UYUSMAYAN' });
  });

  it('beş sınıfın sayısı sabittir ve toplamı bütün senaryolardır', async () => {
    const sayi = { KURUSU_KURUSUNA: 0, YALNIZ_YUVARLAMA: 0, DURMA_ESLESEN: 0, UYUSMAYAN: 0, BAGLANAMAYAN: 0 };
    for (const s of REFERANS_SENARYOLARI) sayi[s.id in BAGLANAMAYAN ? 'BAGLANAMAYAN' : siniflandir(s, await motoruCalistir(s))]++;
    expect(sayi).toEqual(SAYILAR);
    expect(REFERANS_SENARYOLARI).toHaveLength(191);
    expect(new Set(REFERANS_SENARYOLARI.map((s) => s.id)).size).toBe(191);
    expect(Object.keys(UYUSMAYAN)).toHaveLength(SAYILAR.UYUSMAYAN);
  });

  it('karşılaştırma bir kuruşu ve yanlış durma nedenini yakalar', () => {
    const bul = (id: string) => REFERANS_SENARYOLARI.find((s) => s.id === id)!;
    const tek = (faiz: string): MotorSonucu => ({
      durdu: false, uyarilar: [],
      dokum: { TRY: { anapara: kurus('100000.00'), yan: 0n, faiz: kurus(faiz), genel: kurus('100000.00') + kurus(faiz), isleyen: kurus(faiz), fazla: 0n } },
    });
    expect(siniflandir(bul('KANUNI-01'), tek('9000.00'))).toBe('KURUSU_KURUSUNA');
    expect(siniflandir(bul('KANUNI-01'), tek('9000.01'))).toBe('UYUSMAYAN');
    expect(siniflandir(bul('KANUNI-02'), tek('2736.98'))).toBe('YALNIZ_YUVARLAMA');
    expect(siniflandir(bul('KANUNI-02'), tek('2736.97'))).toBe('UYUSMAYAN');
    expect(siniflandir(bul('KANUNI-11'), { durdu: true, nedenler: ['MISSING_START_DATE'], metin: '' })).toBe('UYUSMAYAN');
    expect(() => kurus(0.045)).toThrow('Kuruşa yuvarlanmamış');
  });
});
