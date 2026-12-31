import { toTurkeyCalendarDay } from '../../common/turkey-calendar';

/**
 * Avukatlık Asgari Ücret Tarifesi (AAÜT) — icra takibi vekâlet ücretinin TEK kaynağı (S42).
 *
 * Tutarlar Resmî Gazete metinlerinden okundu (okuma 31.12.2026). Yeni tarife çıkınca listeye yeni sürüm EKLENİR; eskisi
 * değiştirilmez. Her tarife yayımı günü yürürlüğe girer (m.24) ve hukuki yardımın tamamlandığı ya da hükmün verildiği
 * gündeki tarife uygulanır (m.21): bu yüzden sürüm takvim yılına göre değil güne göre seçilir.
 */
export interface AttorneyFeeTariff {
  /** Yürürlük günü (YYYY-MM-DD); bir sonraki sürümün gününe kadar geçerlidir. */
  readonly yururluk: string;
  readonly kaynak: string;
  /** İkinci kısım, ikinci bölüm: icra dairelerinde yapılan takipler. */
  readonly maktu: number;
  /** m.11/1: takip miktarı bu tutara kadar (dahil) ise maktu ücret. */
  readonly maktuSinir: number;
  /** m.11/5: tahliyeye ilişkin icra takibi. */
  readonly tahliyeMaktu: number;
  /** m.11/1 son cümle: maktu ücret bu miktarı geçemez. */
  readonly tavan: 'ASIL_ALACAK' | 'KESINLESEN_MIKTAR';
  /** Üçüncü kısım: genişlik kadar matraha oran uygulanır. `genislik: null` üst dilimdir. */
  readonly dilimler: ReadonlyArray<{ readonly genislik: number | null; readonly oran: number }>;
}

const dilimler = (...satirlar: Array<[number | null, number]>) => satirlar.map(([genislik, yuzde]) => ({ genislik, oran: yuzde / 100 }));

export const ATTORNEY_FEE_TARIFFS: readonly AttorneyFeeTariff[] = [
  {
    yururluk: '2023-09-21',
    kaynak: 'https://www.resmigazete.gov.tr/eskiler/2023/09/20230921-4.htm',
    maktu: 3600, maktuSinir: 22500, tahliyeMaktu: 7400, tavan: 'ASIL_ALACAK',
    // Resmî metinde dilimlerin toplamı 5.800.000, son satır "5.600.000 TL'den yukarısı": iki okuma farklı sonuç verir.
    // 5.600.000 üstü bu yüzden hesaplanmaz (üst dilim bilerek yok).
    dilimler: dilimler([200000, 16], [200000, 15], [400000, 14], [600000, 11], [800000, 8], [1000000, 5], [1200000, 3], [1200000, 2]),
  },
  {
    yururluk: '2024-10-03',
    kaynak: 'https://www.resmigazete.gov.tr/eskiler/2024/10/20241003-4-1.htm',
    maktu: 6000, maktuSinir: 37500, tahliyeMaktu: 13500, tavan: 'ASIL_ALACAK',
    dilimler: dilimler([400000, 16], [400000, 15], [800000, 14], [1200000, 11], [1600000, 8], [2000000, 5], [2400000, 3], [2800000, 2], [null, 1]),
  },
  {
    yururluk: '2025-11-04',
    kaynak: 'https://www.resmigazete.gov.tr/eskiler/2025/11/20251104-9.htm',
    maktu: 9000, maktuSinir: 56250, tahliyeMaktu: 20000, tavan: 'ASIL_ALACAK',
    dilimler: dilimler([600000, 16], [600000, 15], [1200000, 14], [1200000, 13], [1800000, 11], [2400000, 8], [3000000, 5], [3600000, 3], [4200000, 2], [null, 1]),
  },
  {
    yururluk: '2026-11-03',
    kaynak: 'https://www.resmigazete.gov.tr/eskiler/2026/11/20261103-3.htm',
    maktu: 12500, maktuSinir: 78125, tahliyeMaktu: 26000, tavan: 'KESINLESEN_MIKTAR',
    dilimler: dilimler([800000, 16], [800000, 15], [1600000, 14], [1600000, 13], [2400000, 11], [3200000, 8], [4000000, 5], [4800000, 3], [5600000, 2], [null, 1]),
  },
];

export interface EnforcementAttorneyFeeInput {
  /** Tarifenin seçileceği gün (hesap günü). */
  readonly gun: string;
  /** Takip miktarı: asıl alacak + takip gününe kadar işlemiş faiz ve fer'iler. Takipten sonra işleyen faiz girmez. */
  readonly takipMiktari: number;
  readonly asilAlacak: number;
  /** Takipte kesinleşen miktar; kısmi itiraz bilinmiyorsa verilmez ve takip miktarı esas alınır. */
  readonly kesinlesenMiktar?: number;
  readonly tahliye?: boolean;
}

export type EnforcementAttorneyFee =
  | {
      readonly hesaplandi: true;
      readonly tutar: number;
      /** m.11/4 ve 11/5: borçlu ödeme süresi içinde öderse ücretin dörtte üçü. */
      readonly odemeSuresindeTutar: number;
      readonly tarife: { readonly yururluk: string; readonly kaynak: string };
      readonly aciklama: string;
    }
  | { readonly hesaplandi: false; readonly neden: string };

const cents = (value: number): number => Math.round((value + Number.EPSILON) * 100);
const trGun = (gun: string): string => gun.split('-').reverse().join('.');

/**
 * Verilen günde yürürlükte olan tarife; kayıtlı ilk tarifeden önceyse null.
 *
 * <remarks>Çağrıldığı yerler: enforcementAttorneyFee()</remarks>
 */
export function attorneyFeeTariffOn(gun: string): AttorneyFeeTariff | null {
  const day = toTurkeyCalendarDay(String(gun));
  if (!day) return null;
  return [...ATTORNEY_FEE_TARIFFS].reverse().find((tarife) => tarife.yururluk <= day) ?? null;
}

/** Üçüncü kısım. Matrah tarifenin son dilimini aşıyorsa null (yalnız 2023 metnindeki çelişki). */
function nispiKurus(tarife: AttorneyFeeTariff, miktar: number): number | null {
  let kalan = cents(miktar);
  let toplam = 0;
  for (const { genislik, oran } of tarife.dilimler) {
    const pay = genislik === null ? kalan : Math.min(kalan, cents(genislik));
    toplam += pay * oran;
    kalan -= pay;
    if (kalan === 0) return Math.round(toplam);
  }
  return null;
}

/**
 * İcra takibinde karşı taraf vekâlet ücreti (AAÜT m.11). Hesaplanamıyorsa neden döner; yerine sabit tutar konmaz.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - FeeEngineService.previewCalculation() → POST /fee-engine/preview, calc-preview
 * - FeeEngineService.enforcementCosts() → GET /cases/:id/calculation-summary
 * </remarks>
 */
export function enforcementAttorneyFee(input: EnforcementAttorneyFeeInput): EnforcementAttorneyFee {
  const tarife = attorneyFeeTariffOn(input.gun);
  if (!tarife) {
    return { hesaplandi: false, neden: 'Bu tarih için Avukatlık Asgari Ücret Tarifesi kayıtlı değil; vekâlet ücreti hesaplanamadı.' };
  }
  const { takipMiktari, asilAlacak } = input;
  const sonuc = (kurus: number, dayanak: string): EnforcementAttorneyFee => ({
    hesaplandi: true,
    tutar: kurus / 100,
    odemeSuresindeTutar: Math.round(kurus * 0.75) / 100,
    tarife: { yururluk: tarife.yururluk, kaynak: tarife.kaynak },
    aciklama: `${trGun(tarife.yururluk)} yürürlüklü Avukatlık Asgari Ücret Tarifesi, ${dayanak}`,
  });
  if (input.tahliye) return sonuc(cents(tarife.tahliyeMaktu), 'tahliye takibi maktu ücreti (m.11/5).');
  if (![takipMiktari, asilAlacak].every(Number.isFinite) || takipMiktari <= 0) {
    return { hesaplandi: false, neden: 'Takip miktarı bilinmediği için vekâlet ücreti hesaplanamadı.' };
  }
  if (takipMiktari <= tarife.maktuSinir) {
    const kesinlesen = tarife.tavan === 'KESINLESEN_MIKTAR';
    const tavan = cents(kesinlesen ? input.kesinlesenMiktar ?? takipMiktari : asilAlacak);
    const maktu = cents(tarife.maktu);
    return tavan < maktu
      ? sonuc(Math.max(tavan, 0), `maktu ücret; ${kesinlesen ? 'takipte kesinleşen miktarı' : 'asıl alacağı'} geçemez (m.11/1).`)
      : sonuc(maktu, 'maktu ücret (m.11/1).');
  }
  const nispi = nispiKurus(tarife, takipMiktari);
  return nispi === null
    ? { hesaplandi: false, neden: 'Yürürlükteki tarifenin üst dilimi resmî metinde çelişkili; vekâlet ücreti hesaplanamadı.' }
    : sonuc(nispi, 'takip miktarı üzerinden nispi ücret (üçüncü kısım).');
}
