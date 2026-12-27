/**
 * UYAP e-takip kod listeleri: programdaki TEK kaynak. Adalet Bakanlığı'nın 11.12.2026 tarihli paketindeki
 * KodluBilgilerData.xml dosyasından makineyle çıkarıldı; elle düzeltilmez. Kod ve adlar resmî dosyada yazdığı gibidir.
 *
 * Bir kodun listede bulunması, dosyamızdaki alacağın o kodla yazılabileceği anlamına GELMEZ; eşleme kuralları
 * `modules/uyap/uyap-kod-eslemesi.ts` ve `uyap-interest-crosswalk.ts` dosyalarındadır.
 */
export const UYAP_KOD_LISTESI_KAYNAGI = Object.freeze({
  paketTarihi: '2026-12-11',
  dosya: 'KodluBilgilerData.xml',
  bayt: 139222,
  sha256: '8dbda33ce01de2214d4ac94a332985bf3db519afe3806aa41c68a726c24126a4',
  dtdBayt: 9364,
  dtdSha256: '41d5152924cab53f6e64031a9395b9b2a53bb247d162851ea37d70584122ea42',
});

/** `faizIsmi`: 39 kayıt. */
export const UYAP_FAIZ_KODLARI = Object.freeze({
  FAIZT00001: 'Reeskont İskonto',
  FAIZT00002: 'Adi Kanuni Faiz',
  FAIZT00003: 'Diğer',
  FAIZT00007: 'Reeskont Avans',
  FAIZT00009: 'ÜFE',
  FAIZT00010: 'TÜFE',
  FAIZT00011: 'Bankalarca 1 Yıla Kadar Vadeli Mevduatlara Fiilen Uygulanan Azami Faiz (TL)',
  FAIZT00012: 'Bankalarca 1 Yıla Kadar Vadeli Mevduatlara Fiilen Uygulanan Azami Faiz (USD)',
  FAIZT00013: 'Bankalarca 1 Yıla Kadar Vadeli Mevduatlara Fiilen Uygulanan Azami Faiz (EUR)',
  FAIZT00014: 'Bankalarca 1 Yıla Kadar Vadeli Mevduatlara Fiilen Uygulanan Azami Faiz (FRF)',
  FAIZT00015: 'Bankalarca 1 Yıla Kadar Vadeli Mevduatlara Fiilen Uygulanan Azami Faiz (DEM)',
  FAIZT00016: '6183 Sayılı K. 51.Madde Gecikme Faizi',
  FAIZT00017: 'TTK.1530. Madde Temerrüt Faizi',
  FAIZT00018: 'Kredi Kartı Azami Akdi Faizi (Türk Lirası)',
  FAIZT00019: 'Kredi Kartı Azami Akdi Faizi (Yabancı Para)',
  FAIZT00020: 'Kredi Kartı Azami Gecikme Faizi (Yabancı Para)',
  FAIZT00021: 'Kredi Kartı Azami Gecikme Faizi (Türk Lirası)',
  FAIZT00026: 'Kamu Bankalarınca 1 Yıla Kadar Vadeli Mevduatlara Fiilen Uygulanan Azami Faiz (TL)',
  FAIZT00027: 'Kamu Bankalarınca 1 Yıla Kadar Vadeli Mevduatlara Fiilen Uygulanan Azami Faiz (USD)',
  FAIZT00028: 'Kamu Bankalarınca 1 Yıla Kadar Vadeli Mevduatlara Fiilen Uygulanan Azami Faiz (EUR)',
  FAIZT00029: 'Kamu Bankalarınca 1 Yıl ve Daha Uzun Vadeli Mevduatlara Fiilen Uygulanan Azami Faiz (TL)',
  FAIZT00030: 'Kamu Bankalarınca 1 Yıl ve Daha Uzun Vadeli Mevduatlara Fiilen Uygulanan Azami Faiz (USD)',
  FAIZT00031: 'Kamu Bankalarınca 1 Yıl ve Daha Uzun Vadeli Mevduatlara Fiilen Uygulanan Azami Faiz (EUR)',
  FAIZT00032: 'Bankalarca 1 Yıl ve Daha Uzun Vadeli Mevduatlara Fiilen Uygulanan Azami Faiz (TL)',
  FAIZT00033: 'Bankalarca 1 Yıl ve Daha Uzun Vadeli Mevduatlara Fiilen Uygulanan Azami Faiz (USD)',
  FAIZT00034: 'Bankalarca 1 Yıl ve Daha Uzun Vadeli Mevduatlara Fiilen Uygulanan Azami Faiz (EUR)',
  FAIZT00035: 'Kredi Kartı Azami Akdi Faizi (25.000TL Altı)',
  FAIZT00036: 'Kredi Kartı Azami Gecikme Faizi (25.000TL Altı)',
  FAIZT00037: 'Kredi Kartı Azami Akdi Faizi (25.000TL-150.000TL Arası)',
  FAIZT00038: 'Kredi Kartı Azami Gecikme Faizi (25.000TL-150.000TL Arası)',
  FAIZT00039: 'Kredi Kartı Azami Akdi Faizi (150.000TL Üzeri)',
  FAIZT00040: 'Kredi Kartı Azami Gecikme Faizi (150.000TL Üzeri)',
  FAIZT00041: 'Bankalarca İşletme Kredilerine Fiilen Uygulanan Azami Faiz',
  FAIZT00042: 'Kredi Kartı Azami Akdi Faizi (30.000TL Altı)',
  FAIZT00043: 'Kredi Kartı Azami Gecikme Faizi (30.000TL Altı)',
  FAIZT00044: 'Kredi Kartı Azami Gecikme Faizi (30.000TL-180.000TL Arası)',
  FAIZT00045: 'Kredi Kartı Azami Akdi Faizi (30.000TL-180.000TL Arası)',
  FAIZT00046: 'Kredi Kartı Azami Akdi Faizi (180.000TL Üzeri)',
  FAIZT00047: 'Kredi Kartı Azami Gecikme Faizi (180.000TL Üzeri)',
} as const);
export type UyapFaizKodu = keyof typeof UYAP_FAIZ_KODLARI;

/** `mahiyetKodu`: 26 kayıt. */
export const UYAP_RESMI_MAHIYET_LISTESI = Object.freeze({
  '1007': 'Telefon(Sabit) - Örnek 7',
  '1036': 'Genel İflas Yolu - İflas Dosyası',
  '1045': 'Nafaka - Örnek 4-5',
  '1107': 'Cocuk Teslimi - Örnek 7',
  '1207': 'Tük.Hakem Heyeti - Örnek 7',
  '1307': 'Belgesiz - Örnek 7',
  '1407': 'Diğer - Örnek 7',
  '2007': 'Telefon(Cep) - Örnek 7',
  '2036': 'Kambiyo Senetlerine Mahsus Yolu - İflas Dosyası',
  '2045': 'Cocuk Teslimi - Örnek 4-5',
  '3007': 'İnternet/Tv - Örnek 7',
  '3036': 'Doğrudan Doğruya İflas Yolu - İflas Dosyası',
  '3045': 'Tük.Hakem Heyeti - Örnek 4-5',
  '4007': 'Su - Örnek 7',
  '4036': 'Sermaye Şirketlerinin Doğrudan Doğruya İflası - İflas Dosyası',
  '4045': 'Para Alacağı - Örnek 4-5',
  '5007': 'Elektrik - Örnek 7',
  '5036': 'Terekenin İflas Hükümlerine Göre Tasfiyesi - İflas Dosyası',
  '5045': 'Arabuluculuk - Örnek 4-5',
  '6007': 'Doğal Gaz - Örnek 7',
  '6045': 'Diğer - Örnek 4-5',
  '7007': 'Kredi Kartı - Örnek 7',
  '8008': 'Kredi Sözleşmesi - Örnek 7',
  '9009': 'Nafaka - Örnek 7',
  '9010': 'Bir İşin Yapılması veya Yapılmaması - Örnek 4-5',
  '9011': 'Uzlaştırma - Örnek 4-5',
} as const);
export type UyapMahiyetKodu = keyof typeof UYAP_RESMI_MAHIYET_LISTESI;

export interface UyapKalemKodu {
  readonly ad: string;
  /** `alacakKalemKodTip` */
  readonly tip: string;
  /** `alacakKalemKodTuru` */
  readonly tur: string;
  /** `ilamliIlamsiz`: resmî dosyada açıklaması yok; `takipTuru` ile aynı sayı düzeninden 0 ilamlı, 1 ilamsız okunur. */
  readonly ilamliIlamsiz: string;
}

/** `alacakKalemKodlar`: 65 kayıt. */
export const UYAP_KALEM_KODLARI = Object.freeze({
  '1': { ad: 'Rehin Asıl Alacağı', tip: '1', tur: '1', ilamliIlamsiz: '1' },
  '2': { ad: 'Kontrat Asıl Alacağı', tip: '2', tur: '1', ilamliIlamsiz: '1' },
  '3': { ad: 'Diğer Asıl Alacağı', tip: '3', tur: '1', ilamliIlamsiz: '1' },
  '4': { ad: 'Rehin Faiz Alacağı', tip: '1', tur: '2', ilamliIlamsiz: '1' },
  '5': { ad: 'Diğer Masraf Alacağı', tip: '3', tur: '0', ilamliIlamsiz: '1' },
  '6': { ad: 'Diğer Faiz Alacağı', tip: '3', tur: '2', ilamliIlamsiz: '1' },
  '7': { ad: 'Rehin Masraf Alacağı', tip: '1', tur: '0', ilamliIlamsiz: '1' },
  '8': { ad: 'Kontrat Masraf Alacağı', tip: '2', tur: '0', ilamliIlamsiz: '1' },
  '9': { ad: 'Kontrat Faiz Alacağı', tip: '2', tur: '2', ilamliIlamsiz: '1' },
  '6401': { ad: 'Mal', tip: '0', tur: '0', ilamliIlamsiz: '0' },
  '6658': { ad: 'TİS Tazminatı', tip: '0', tur: '0', ilamliIlamsiz: '0' },
  '6659': { ad: 'Haftasonu Tazminatı', tip: '0', tur: '1', ilamliIlamsiz: '0' },
  '6661': { ad: 'Avukatlık Ücreti', tip: '0', tur: '1', ilamliIlamsiz: '0' },
  '6664': { ad: 'İhbar Tazminatı', tip: '0', tur: '1', ilamliIlamsiz: '0' },
  '6666': { ad: 'Haftasonu Tazminatı', tip: '0', tur: '1', ilamliIlamsiz: '1' },
  '6668': { ad: 'Avukatlık Ücreti', tip: '0', tur: '1', ilamliIlamsiz: '1' },
  '6913': { ad: 'Kira Alacağı', tip: '0', tur: '1', ilamliIlamsiz: '1' },
  '7168': { ad: 'Asıl Alacak', tip: '0', tur: '1', ilamliIlamsiz: '1' },
  '7169': { ad: 'Protesto masrafı', tip: '0', tur: '1', ilamliIlamsiz: '1' },
  '7172': { ad: 'Asıl Alacak', tip: '0', tur: '1', ilamliIlamsiz: '0' },
  '7173': { ad: 'İhtiyati Haciz Masrafı', tip: '0', tur: '0', ilamliIlamsiz: '1' },
  '7174': { ad: 'Komisyon', tip: '0', tur: '0', ilamliIlamsiz: '1' },
  '7176': { ad: 'Çek Tazminatı', tip: '0', tur: '0', ilamliIlamsiz: '1' },
  '7177': { ad: 'BSMV', tip: '0', tur: '0', ilamliIlamsiz: '1' },
  '7178': { ad: 'BSMV', tip: '0', tur: '0', ilamliIlamsiz: '0' },
  '7179': { ad: 'KKDF', tip: '0', tur: '0', ilamliIlamsiz: '1' },
  '7180': { ad: 'KDV', tip: '0', tur: '0', ilamliIlamsiz: '1' },
  '7181': { ad: 'KDV', tip: '0', tur: '0', ilamliIlamsiz: '0' },
  '7182': { ad: 'Geçmiş Gün Faizi', tip: '0', tur: '2', ilamliIlamsiz: '0' },
  '7184': { ad: 'Gecikme Zammı', tip: '0', tur: '0', ilamliIlamsiz: '1' },
  '7185': { ad: 'Gecikme Zammı', tip: '0', tur: '0', ilamliIlamsiz: '0' },
  '7186': { ad: 'Tebliğ Masrafı', tip: '0', tur: '0', ilamliIlamsiz: '0' },
  '7188': { ad: 'Mahkeme vekalet Ücreti', tip: '0', tur: '1', ilamliIlamsiz: '0' },
  '8705': { ad: 'Vekalet Ücreti', tip: '0', tur: '1', ilamliIlamsiz: '0' },
  '8708': { ad: 'Vekalet ücreti', tip: '0', tur: '1', ilamliIlamsiz: '0' },
  '8709': { ad: 'Yargı giderleri', tip: '0', tur: '1', ilamliIlamsiz: '0' },
  '8714': { ad: 'Yargı Giderleri', tip: '0', tur: '1', ilamliIlamsiz: '1' },
  '8719': { ad: 'Kıdem Tazminatı', tip: '0', tur: '1', ilamliIlamsiz: '0' },
  '8721': { ad: 'Yıllık İzin Ücreti', tip: '0', tur: '1', ilamliIlamsiz: '0' },
  '8723': { ad: 'Fazla Mesai', tip: '0', tur: '1', ilamliIlamsiz: '0' },
  '8732': { ad: 'Harç', tip: '0', tur: '0', ilamliIlamsiz: '0' },
  '8733': { ad: 'Harç', tip: '0', tur: '0', ilamliIlamsiz: '1' },
  '8960': { ad: 'Peşin Harç', tip: '0', tur: '1', ilamliIlamsiz: '0' },
  '8962': { ad: 'Karar Harcı', tip: '0', tur: '0', ilamliIlamsiz: '0' },
  '9216': { ad: 'Kıdem Tazminatı (Net)', tip: '0', tur: '1', ilamliIlamsiz: '0' },
  '9217': { ad: 'İhbar Tazminatı (Net)', tip: '0', tur: '1', ilamliIlamsiz: '0' },
  '9220': { ad: 'UBGT UCRETİ', tip: '0', tur: '1', ilamliIlamsiz: '0' },
  '9227': { ad: 'kötü niyet tazminatı', tip: '0', tur: '1', ilamliIlamsiz: '0' },
  '9472': { ad: 'İnkar Tazminatı', tip: '0', tur: '1', ilamliIlamsiz: '0' },
  '9728': { ad: 'Masraf', tip: '0', tur: '0', ilamliIlamsiz: '1' },
  '9984': { ad: 'işçi ücret alacağı', tip: '0', tur: '1', ilamliIlamsiz: '0' },
  '10496': { ad: 'Diğer Alacaklar', tip: '0', tur: '0', ilamliIlamsiz: '0' },
  '10753': { ad: 'Geçmiş Gün Faizi', tip: '0', tur: '2', ilamliIlamsiz: '1' },
  '11009': { ad: 'Takibe Kadarki Faiz Alacağı', tip: '0', tur: '2', ilamliIlamsiz: '1' },
  '11010': { ad: 'TTK.M.637', tip: '0', tur: '1', ilamliIlamsiz: '1' },
  '11266': { ad: 'Faiz Alacağı', tip: '0', tur: '2', ilamliIlamsiz: '1' },
  '11776': { ad: 'Tahliye Harcı', tip: '0', tur: '0', ilamliIlamsiz: '0' },
  '11777': { ad: 'Tahliye Harcı', tip: '0', tur: '0', ilamliIlamsiz: '1' },
  '12032': { ad: 'Manevi Tazminat', tip: '0', tur: '1', ilamliIlamsiz: '0' },
  '12288': { ad: 'Munzam Zarar Alacağı', tip: '0', tur: '1', ilamliIlamsiz: '0' },
  '12289': { ad: 'Gecikme Faizinin KDV si', tip: '0', tur: '0', ilamliIlamsiz: '1' },
  '12290': { ad: 'BTV', tip: '0', tur: '1', ilamliIlamsiz: '1' },
  '12291': { ad: 'Açma Ücreti', tip: '0', tur: '1', ilamliIlamsiz: '1' },
  '12800': { ad: 'Maddi Tazminat', tip: '0', tur: '1', ilamliIlamsiz: '0' },
  '13056': { ad: 'Karar Tebliğ Masrafı', tip: '0', tur: '0', ilamliIlamsiz: '0' },
} as const satisfies Record<string, UyapKalemKodu>);
export type UyapKalemKoduNo = keyof typeof UYAP_KALEM_KODLARI;

/** `tutarTur`: yalnız programın tanıdığı para birimlerinin kodları. Resmî addaki bozuk harfler alınmadı. */
export const UYAP_PARA_KODLARI = Object.freeze({ TRY: 'PRBRMTL', USD: 'PRBRMUSD', EUR: 'PRBRMEUR', CHF: 'PRBRMCHF' } as const);
