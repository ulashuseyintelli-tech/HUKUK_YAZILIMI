/**
 * Hesap motorunun durma nedeni → bilginin girileceği alan. Sunucu nedeni cümle olarak verir
 * (`interest-engine/engine-account/engine-account.ts`, `orchestration/fee-buckets.ts`); eşleşme o cümleyledir. Sunucunun her
 * nedeninin burada karşılığı olduğunu `engine-reason-guide.test.ts` sunucu dosyasından okuyarak denetler.
 *
 * Çağrıldığı yer: MotorHesabiPanel.
 */
export interface ReasonGuide {
  /** Kullanıcının gideceği alan ve yapacağı iş. */
  metin: string;
  /** Dosya sayfasındaki bölüm ya da uygulama yolu; yoksa gidilecek alan yoktur. */
  hedef?: string;
}

/** Dosya sayfasındaki bölüm kimlikleri (`cases/[id]/page.tsx`). */
export const CASE_SECTIONS = {
  KALEMLER: "alacak-kalemleri",
  /** Tutarın değiştirildiği alacak listesi. */
  TUTARLAR: "alacak-tutarlari",
  ODEMELER: "odemeler",
  DOVIZ: "doviz-talebi",
  TAKIP_GUNU: "takip-tarihi",
  BELGE: "dayanak-belge",
} as const;

const bolum = (id: string) => `#${id}`;
const KALEMLER = bolum(CASE_SECTIONS.KALEMLER);
const TUTARLAR = bolum(CASE_SECTIONS.TUTARLAR);
const DOVIZ = bolum(CASE_SECTIONS.DOVIZ);

/** Sıra önemlidir: ilk eşleşen satır geçerlidir. */
const GUIDES: ReadonlyArray<[RegExp, ReasonGuide]> = [
  [/döviz alacağının faiz oranı ve yazılı kaynağı/, { metin: "Alacak Kalemleri, Oran çizelgesi: dönemi, oranı ve kaynağını yazın.", hedef: KALEMLER }],
  [/bir bölümü için oran kayıtlı değil/, { metin: "Sözleşme oranında eksik dönemi Alacak Kalemleri, Oran çizelgesi alanına yazın. Kanuni oran eksikse sistem yöneticinize başvurun.", hedef: KALEMLER }],
  [/ödeme günü kuru/, { metin: "Alacak Kalemleri, Ödeme kuru: ödemenin kur gününü, kuru ve kaynağını yazın.", hedef: KALEMLER }],
  [/(yan alacağın|kalemin) günü yazılmamış/, { metin: "Alacak Kalemleri, Kalemin günü: masrafın ya da yan alacağın gününü ve dayanağını yazın.", hedef: KALEMLER }],
  [/çekin ibraz günü kayıtlı değil/, { metin: "Çekin ibraz günü dosya açılışında yazılır; açılmış dosyada bu alan yoktur. Sistem yöneticinize başvurun." }],
  [/komisyon binde üçü|çek tazminatı yüzde onu/, { metin: "Kalemin tutarını çek ya da senetle karşılaştırın; tutar dosya sayfasının üstündeki Alacak Kalemleri listesinden değiştirilir.", hedef: TUTARLAR }],
  [/döviz talep biçimi|Türk Lirası karşılığının|alacağı Türk Lirasına çevirecek kur|kur günü seçilen|kayıtlı kur başka|hesap günü kur gününden|Türk Lirasına uygulanacak faiz türü|döviz olarak kayıtlı işlemiş faiz|alacak Türk Lirasına çevrilirken|takip kuru seçili|vade kuru seçili/, { metin: "Döviz talebi bölümünde talep biçimini, kuru, gününü ve kaynağını kontrol edin.", hedef: DOVIZ }],
  [/takip tarihi kayıtlı değil|takip günü kayıtlı değil/, { metin: "Takibin Yaşamı bölümünde açılış tarihini yazın.", hedef: bolum(CASE_SECTIONS.TAKIP_GUNU) }],
  [/kesinleşme tarihi ilam kaydında yok|kesinleşmiş ilam kaydı yok/, { metin: "İlam ya da ilam niteliğindeki belge bölümünde kesinleşme tarihini yazın.", hedef: bolum(CASE_SECTIONS.BELGE) }],
  [/hesap günü takip gününden önce|daha ileri bir hesap günü/, { metin: "Hesap Özeti'nde daha ileri bir hesap tarihi seçin." }],
  [/kayıtlı takip öncesi faiz|takip öncesi faiz kaydı|işlemiş faiz kaydına ayrıca faiz/, { metin: "Alacak Kalemleri'nde takip öncesi faiz kalemini açın (Düzenle); dönemini, para birimini ve faiz durumunu kontrol edin.", hedef: KALEMLER }],
  [/Tahsilat iptal kayıtları|Para birimi (yazılmamış|desteklenmeyen) alacak ya da tahsilat/, { metin: "Ödemeler bölümünde kayıtların para birimini ve iptal durumunu kontrol edin.", hedef: bolum(CASE_SECTIONS.ODEMELER) }],
  [/faiz başlangıç günü|ibraz gününden önce başlatılmış|vadesinden önce başlatılmış|faiz bitiş günü|faiz başlangıcının dayanağı/, { metin: "Alacak Kalemleri, Düzenle: faizin başlangıcını, bitişini ve dayanağını kontrol edin.", hedef: KALEMLER }],
  [/oran yazılmamış|sözleşme oranı/, { metin: "Alacak Kalemleri, Düzenle: faiz oranını yazın. Oran dönemden döneme değişiyorsa Oran çizelgesi'ni kullanın.", hedef: KALEMLER }],
  [/faiz türü|faiz istenmiyor|faiz ayarı|faiz işleyip işlemeyeceği|faizi politika onayı|faiz dayanağı belirlenmedi|faizi hesaplanamadı|Faiz istenmeyen asıl alacak|faizi hesaba katılmadı/, { metin: "Alacak Kalemleri, Düzenle: faiz durumunu, türünü ve başlangıcının dayanağını seçin.", hedef: KALEMLER }],
  [/asıl alacak kalemi yok|hesaplanacak alacak kalemi yok|Alacağın para birimi/, { metin: "Dosya sayfasının üstündeki Alacak Kalemleri listesinde kalemi ve para birimini kontrol edin.", hedef: TUTARLAR }],
  [/Dosya bulunamadı|Faiz motoru/, { metin: "Sayfayı yenileyip yeniden hesaplayın; sürerse sistem yöneticinize başvurun." }],
];

export const reasonGuide = (neden: string): ReasonGuide | null => GUIDES.find(([kalip]) => kalip.test(neden))?.[1] ?? null;
