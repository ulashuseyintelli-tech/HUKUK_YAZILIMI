import { explainDebtChange, type DebtDay } from '../debt-change';

/** İki günün borç farkı: satırlar farkı kuruşu kuruşuna verir; vermiyorsa açıklanmış sayılmaz. Değerler sentetik. */
describe('borç değişiminin açıklaması', () => {
  const donem = (over: object = {}) => ({
    alacakId: 'a', alacak: 'Asıl Alacak', asama: 'TAKIP_SONRASI', bolum: 'ASIL_ALACAK', baslangic: '2026-09-01', bitis: '2026-09-11', gun: 10, oranYuzde: 31, matrah: 36_500, tutar: 310, oranSatiriId: 'r1', ...over,
  });
  interface Gun { kalan?: number | null; donemler?: object[]; anapara?: number; masraf?: number; odemeler?: object[]; kapsam?: object[]; bekleyen?: object[]; gerekceler?: string[]; paraBirimi?: string }
  const gun = (asOfDate: string, { kalan = 36_810, donemler = [donem()], anapara = 36_500, masraf = 0, odemeler = [], kapsam = [], bekleyen = [], gerekceler = [], paraBirimi = 'TRY' }: Gun = {}): DebtDay => ({
    account: { gerekceler: [], paraBirimleri: [{ paraBirimi, kalanBorc: kalan, donemler, gerekceler }] },
    balance: {
      asOfDate, paymentsInScope: kapsam, allocationHolds: bekleyen,
      currencyResults: [{ currency: paraBirimi, ...(kalan === null ? {} : { result: { finalDebtStates: [{ claimId: 'a', principal: anapara, accruedInterest: 0, costs: { EXPENSE: masraf }, ancillaries: {} }], allocations: odemeler } }) }],
    },
  }) as unknown as DebtDay;
  const acikla = (ilk: DebtDay, son: DebtDay) => explainDebtChange(ilk, son, new Map([['a', 'Asıl alacak: Sentetik fatura']])).paraBirimleri;

  it('aynı dönem uzadıysa yalnız eklenen günler, yeni oran dönemi bütünüyle yazılır', () => {
    const [satir] = acikla(gun('2026-09-11'), gun('2026-10-11', {
      kalan: 37_840, donemler: [donem({ bitis: '2026-10-01', gun: 30, tutar: 930 }), donem({ baslangic: '2026-10-01', bitis: '2026-10-11', oranYuzde: 41, tutar: 410, oranSatiriId: 'r2' })],
    }));
    expect(satir).toMatchObject({ durum: 'ACIKLANDI', ilkBorc: 36_810, sonBorc: 37_840, fark: 1_030 });
    expect(satir.faizler.map((x) => [x.baslangic, x.bitis, x.gun, x.oranYuzde, x.tutar])).toEqual([['2026-09-11', '2026-10-01', 20, 31, 620], ['2026-10-01', '2026-10-11', 10, 41, 410]]);
  });

  it('tahsilat hangi kaleme sayıldığıyla, borcu aşan kısmı ayrıca yazılır; alacak kalemi değişmiş sayılmaz', () => {
    const [satir] = acikla(gun('2026-09-11'), gun('2026-09-12', {
      kalan: 0, anapara: 0, kapsam: [{ id: 'o1', date: '2026-09-11', amount: 37_000 }],
      odemeler: [{ paymentId: 'o1', paymentDate: '2026-09-11', claimBucketId: 'a', allocations: [{ category: 'INTEREST', amountAllocated: 310 }, { category: 'PRINCIPAL', amountAllocated: 36_500 }] }],
    }));
    expect(satir).toMatchObject({ durum: 'ACIKLANDI', fark: -36_810, kalemler: [], faizler: [] });
    expect(satir.tahsilatlar).toEqual([{ odemeId: 'o1', gun: '2026-09-11', dusulen: 36_810, artan: 190, masraf: 0, faiz: 310, anapara: 36_500 }]);
  });

  it('iki günün kalem tutarı farklıysa kalem kendi adıyla yazılır', () => {
    const [satir] = acikla(gun('2026-09-11'), gun('2026-09-12', { kalan: 37_587.43, masraf: 777.43 }));
    expect(satir).toMatchObject({ durum: 'ACIKLANDI', fark: 777.43, kalemler: [{ alacak: 'Asıl alacak: Sentetik fatura', tutar: 777.43 }] });
  });

  it('satırların toplamı farkı vermiyorsa fark açıklanmış gösterilmez', () => {
    const [satir] = acikla(gun('2026-09-11'), gun('2026-09-12', { kalan: 36_810.01 }));
    expect(satir).toMatchObject({ durum: 'ACIKLANAMADI', fark: 0.01, neden: expect.stringContaining('tutmuyor') });
  });

  it('bir günün hesabı durduysa fark ve satır yazılmaz, o günün nedeni yazılır', () => {
    const [satir] = acikla(gun('2026-09-11'), gun('2026-09-12', { kalan: null, gerekceler: ['Faiz türü seçilmemiş.'] }));
    expect(satir).toMatchObject({ durum: 'HESAPLANMADI', ilkBorc: 36_810, sonBorc: null, fark: null, faizler: [], neden: '12.09.2026: Faiz türü seçilmemiş.' });
  });

  it('yalnız bir günde bulunan para birimi sıfır sayılmaz; mahsubu bekleyen tahsilat yalnız aralıktaysa ve kendi para birimindeyse yazılır', () => {
    const bekleyen = [
      { collectionDate: '2026-09-11', amount: 1, currency: 'USD' }, { collectionDate: '2026-09-12', amount: 777.43, currency: 'USD' }, { collectionDate: '2026-09-12', amount: 5, currency: 'TRY' },
    ];
    const satirlar = acikla(gun('2026-09-11'), gun('2026-09-12', { paraBirimi: 'USD', bekleyen }));
    expect(satirlar.map((x) => [x.paraBirimi, x.durum, x.fark])).toEqual([['TRY', 'HESAPLANMADI', null], ['USD', 'HESAPLANMADI', null]]);
    expect(satirlar[1].bekleyenTahsilatlar).toEqual([{ gun: '2026-09-12', tutar: 777.43 }]);
  });
});
