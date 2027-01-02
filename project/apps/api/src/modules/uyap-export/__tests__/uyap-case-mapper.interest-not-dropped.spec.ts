import { UyapCaseMapperService } from '../uyap-case-mapper.service';

/**
 * Owner talimatı 27.12.2026: "Faiz talebi hiçbir koşulda sessizce düşmeyecek." Eşleyici faiz türü ya da başlangıç günü eksik
 * satırı faizsiz yazıyordu; doğrulama ucu durdursa da bu son savunma da durur.
 */
type Harness = { mapDuesToAlacakKalemleri(dues: unknown[]): Array<{ faiz?: { baslangicTarihi: string } }> };
const map = (extra: Record<string, unknown>) =>
  (new UyapCaseMapperService({} as never) as unknown as Harness).mapDuesToAlacakKalemleri([
    { type: 'PRINCIPAL', amount: 777.43, currency: 'TRY', description: 'Sentetik alacak', interestType: null, interestTypeCode: null, interestRate: null, interestStartDate: null, ...extra },
  ])[0];
const START = new Date('2026-02-01');

describe('UYAP eşleyicisi — eksik faiz bilgisi', () => {
  it.each<[string, Record<string, unknown>, string]>([
    ['başlangıç günü yok', { interestType: 'YASAL' }, 'faiz başlangıç günü'],
    ['tür yok, başlangıç günü var', { interestStartDate: START }, 'faiz türü'],
    ['yalnız ayrıntılı tür kodu var', { interestTypeCode: 'MEVDUAT_TL_KAMU', interestStartDate: START }, 'faiz türü'],
    ['yalnız oran var', { interestRate: 12 }, 'faiz türü, faiz başlangıç günü'],
  ])('%s: satır faizsiz yazılmaz, eksik söylenir', (_ad, extra, eksik) => {
    let hata: { getResponse(): unknown } | undefined;
    try {
      map(extra);
    } catch (error) {
      hata = error as never;
    }
    expect(hata?.getResponse()).toMatchObject({ code: 'FAIZ_BILGISI_EKSIK', message: expect.stringContaining(`(${eksik})`) });
  });

  it('bilgisi tam satır faiziyle, hiç faiz bilgisi olmayan satır faizsiz yazılır', () => {
    expect(map({ interestType: 'YASAL', interestStartDate: START }).faiz?.baslangicTarihi).toBe('2026-02-01');
    expect(map({}).faiz).toBeUndefined();
  });
});
