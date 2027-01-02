/**
 * Hesap motorunun durma nedeni → bilginin girileceği alan. Sunucu durma nedenini koduyla verir (`EngineReason`,
 * `interest-engine/engine-account/engine-account.ts`); yön kodla bulunur, cümle değişse de kaybolmaz. Kodu olmayan uyarılar
 * cümleden eşleşir. Sunucunun her nedeninin burada karşılığı olduğunu `engine-reason-guide.test.ts` sunucu dosyasından okuyarak denetler.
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

const ORAN_CIZELGESI: ReasonGuide = { metin: "Alacak Kalemleri, Oran çizelgesi: dönemi, oranı ve kaynağını yazın.", hedef: KALEMLER };
const ILAM_FAIZI: ReasonGuide = { metin: "Alacak Kalemleri, Düzenle: yasal faizi seçin. İlam bu kaleme açıkça başka tür yazıyorsa İlam faizi alanına hükümdeki yerini yazın.", hedef: KALEMLER };
const TTK1530_KOSULLARI: ReasonGuide = { metin: "Alacak Kalemleri, TTK 1530 koşulları: tarafları, tedariki, ifayı ve ödeme gününü yazın. Koşullar yoksa başka bir faiz türü seçin.", hedef: KALEMLER };
const FAIZ_SECIMI: ReasonGuide = { metin: "Alacak Kalemleri, Faiz karşılaştırması: iki hesabı karşılaştırıp gerekçesiyle seçin.", hedef: KALEMLER };
const EKSIK_ORAN: ReasonGuide = { metin: "Sözleşme oranında eksik dönemi Alacak Kalemleri, Oran çizelgesi alanına yazın. Resmî oran eksikse büronun mali yetki sahibi Ayarlar > Faiz Oranları ekranında onaylar.", hedef: KALEMLER };
const ODEME_KURU: ReasonGuide = { metin: "Alacak Kalemleri, Ödeme kuru: ödemenin kur gününü, kuru ve kaynağını yazın.", hedef: KALEMLER };
/** S7-A: TL tahsilatın kuru alacak kaleminden değil, tahsilatın kendisinden yazılır. */
const TAHSILAT_KURU: ReasonGuide = { metin: "Ödemeler bölümünde “Ödeme günü kuru bekliyor” yazan tahsilatı açıp kuru, gününü ve kaynağını yazın.", hedef: bolum(CASE_SECTIONS.ODEMELER) };
const KALEM_GUNU: ReasonGuide = { metin: "Alacak Kalemleri, Kalemin günü: masrafın ya da yan alacağın gününü ve dayanağını yazın.", hedef: KALEMLER };
const IBRAZ_GUNU: ReasonGuide = { metin: "Alacak Kalemleri, Çeklerin ibraz günü: ibraz gününü ve dayanağını yazın.", hedef: KALEMLER };
const KALEM_TUTARI: ReasonGuide = { metin: "Kalemin tutarını çek ya da senetle karşılaştırın; tutar dosya sayfasının üstündeki Alacak Kalemleri listesinden değiştirilir.", hedef: TUTARLAR };
const VERGI_KALEMI: ReasonGuide = { metin: "Dosya sayfasının üstündeki Alacak Kalemleri listesinde ayrı yazılmış vergi kalemini kontrol edin; vergi, ait olduğu alacağın tutarına dahil edilerek yazılır.", hedef: TUTARLAR };
const DOVIZ_TALEBI: ReasonGuide = { metin: "Döviz talebi bölümünde talep biçimini, kuru, gününü ve kaynağını kontrol edin.", hedef: DOVIZ };
const TAKIP_GUNU: ReasonGuide = { metin: "Takibin Yaşamı bölümünde açılış tarihini yazın.", hedef: bolum(CASE_SECTIONS.TAKIP_GUNU) };
const KESINLESME: ReasonGuide = { metin: "İlam ya da ilam niteliğindeki belge bölümünde kesinleşme tarihini yazın.", hedef: bolum(CASE_SECTIONS.BELGE) };
const HESAP_GUNU: ReasonGuide = { metin: "Hesap Özeti'nde daha ileri bir hesap tarihi seçin." };
const ONCEKI_FAIZ: ReasonGuide = { metin: "Alacak Kalemleri'nde takip öncesi faiz kalemini açın (Düzenle); dönemini, para birimini ve faiz durumunu kontrol edin.", hedef: KALEMLER };
const ODEMELER: ReasonGuide = { metin: "Ödemeler bölümünde kayıtların para birimini ve iptal durumunu kontrol edin.", hedef: bolum(CASE_SECTIONS.ODEMELER) };
/** Soru 50-A: defterde karşılığı olmayan eski tahsilat. */
const ESKI_TAHSILAT: ReasonGuide = { metin: "Ödemeler bölümünde eski tahsilat kaydını inceleyin. Mahsup kaydı tamamlanana kadar borç, faiz ve borç belgesi yazılmaz.", hedef: bolum(CASE_SECTIONS.ODEMELER) };
const FAIZ_GUNLERI: ReasonGuide = { metin: "Alacak Kalemleri, Düzenle: faizin başlangıcını, bitişini ve dayanağını kontrol edin.", hedef: KALEMLER };
const FAIZ_ORANI: ReasonGuide = { metin: "Alacak Kalemleri, Düzenle: faiz oranını yazın. Oran dönemden döneme değişiyorsa Oran çizelgesi'ni kullanın.", hedef: KALEMLER };
const FAIZ_DURUMU: ReasonGuide = { metin: "Alacak Kalemleri, Düzenle: faiz durumunu, türünü ve başlangıcının dayanağını seçin.", hedef: KALEMLER };
const KALEM_YOK: ReasonGuide = { metin: "Dosya sayfasının üstündeki Alacak Kalemleri listesinde kalemi ve para birimini kontrol edin.", hedef: TUTARLAR };
const YENILE: ReasonGuide = { metin: "Sayfayı yenileyip yeniden hesaplayın; sürerse sistem yöneticinize başvurun." };

/** Sunucunun durma nedeni kodu → yön. Yönü olmayan bilinen kod null'dur. */
const BY_CODE: Readonly<Record<string, ReasonGuide | null>> = {
  FOREIGN_RATE_SOURCE_MISSING: ORAN_CIZELGESI,
  CONTRACT_RATE_PERIODS_OVERLAP: ORAN_CIZELGESI,
  JUDGMENT_FEE_TYPE_UNCONFIRMED: ILAM_FAIZI,
  TTK1530_TERMS_MISSING: TTK1530_KOSULLARI,
  CONTRACT_RATE_OVER_MANDATORY_LIMIT: FAIZ_SECIMI,
  RATE_COVERAGE_MISSING: EKSIK_ORAN,
  PAYMENT_CONVERSION_REQUIRED: ODEME_KURU,
  FEE_DAY_MISSING: KALEM_GUNU,
  TAX_PARENT_UNSUPPORTED: VERGI_KALEMI,
  CHECK_PRESENTMENT_MISSING: IBRAZ_GUNU,
  INSTRUMENT_COMMISSION_LIMIT: KALEM_TUTARI,
  CHECK_PENALTY_LIMIT: KALEM_TUTARI,
  FX_CLAIM_FORM_MISSING: DOVIZ_TALEBI,
  FX_TL_EQUIVALENT_NOT_SPLIT: DOVIZ_TALEBI,
  FX_RATE_MISSING: DOVIZ_TALEBI,
  FX_RATE_DAY_MISMATCH: DOVIZ_TALEBI,
  FX_RATE_CURRENCY_MISMATCH: DOVIZ_TALEBI,
  FX_RATE_DAY_AFTER_AS_OF: DOVIZ_TALEBI,
  FX_TL_INTEREST_TYPE_MISSING: DOVIZ_TALEBI,
  FX_START_BEFORE_MATURITY: DOVIZ_TALEBI,
  FX_RECORDED_INTEREST_CONVERSION: DOVIZ_TALEBI,
  FX_COMPONENT_NOT_CONVERTED: DOVIZ_TALEBI,
  FX_PAYMENT_BEFORE_CONVERSION: DOVIZ_TALEBI,
  MISSING_START_DATE_SOURCE_VALUE: TAKIP_GUNU,
  RECORDED_INTEREST_FILING_DATE_MISSING: TAKIP_GUNU,
  FINALITY_RECORD_MISSING: KESINLESME,
  RECORDED_INTEREST_AFTER_AS_OF: HESAP_GUNU,
  INTEREST_STARTS_AFTER_AS_OF: HESAP_GUNU,
  RECORDED_INTEREST_PERIOD_AFTER_FILING: ONCEKI_FAIZ,
  RECORDED_INTEREST_PERIODS_OVERLAP: ONCEKI_FAIZ,
  RECORDED_INTEREST_PERIOD_UNKNOWN: ONCEKI_FAIZ,
  RECORDED_INTEREST_START_INSIDE_PERIOD: ONCEKI_FAIZ,
  RECORDED_INTEREST_BEARS_INTEREST: ONCEKI_FAIZ,
  RECORDED_INTEREST_CURRENCY_WITHOUT_PRINCIPAL: ONCEKI_FAIZ,
  PAYMENT_BEFORE_FILING_WITH_RECORDED_INTEREST: ONCEKI_FAIZ,
  REVERSAL_INTEGRITY_INVALID: ODEMELER,
  COLLECTION_ALLOCATION_MISSING: ESKI_TAHSILAT,
  COLLECTION_RATE_PENDING: TAHSILAT_KURU,
  CURRENCY_MISSING: ODEMELER,
  CURRENCY_UNSUPPORTED: ODEMELER,
  MISSING_START_DATE: FAIZ_GUNLERI,
  PRE_FILING_START_UNCONFIRMED: FAIZ_GUNLERI,
  TTK1530_START_TOO_EARLY: FAIZ_GUNLERI,
  INTEREST_END_BEFORE_START: FAIZ_GUNLERI,
  CHECK_START_BEFORE_PRESENTMENT: FAIZ_GUNLERI,
  NOTE_START_BEFORE_MATURITY: FAIZ_GUNLERI,
  FIXED_RATE_REQUIRED: FAIZ_ORANI,
  NO_INTEREST_DECLARED: FAIZ_DURUMU,
  MISSING_INTEREST_CONFIG: FAIZ_DURUMU,
  AMBIGUOUS_INTEREST_CONFIG: FAIZ_DURUMU,
  UNSUPPORTED_INTEREST_TYPE: FAIZ_DURUMU,
  NO_INTEREST_AUTHORITY_CONFLICT: FAIZ_DURUMU,
  NO_INTEREST_AUDIT_INCOMPLETE: FAIZ_DURUMU,
  INTEREST_POLICY_HOLD: FAIZ_DURUMU,
  RATE_CURRENCY_UNSUPPORTED: FAIZ_DURUMU,
  INTEREST_TYPE_CHOICE_REQUIRED: FAIZ_DURUMU,
  CASE_INTEREST_TYPE_UNCONFIRMED: FAIZ_DURUMU,
  INTEREST_UNRESOLVED: FAIZ_DURUMU,
  NON_ACCRUING_NOT_SIMULATED: FAIZ_DURUMU,
  NO_BUCKETS: KALEM_YOK,
  NO_PRINCIPAL_BASIS: KALEM_YOK,
  INVALID_CURRENCY: KALEM_YOK,
  NO_CLAIM_ITEM: KALEM_YOK,
  CASE_NOT_FOUND: YENILE,
  ENGINE_ERROR: YENILE,
  ENGINE_UNAVAILABLE: YENILE,
  // Mahsup kaydını avukat inceler; doldurulacak alan yoktur, cümle bunu söyler
  PAYMENT_SPLIT_UNVERIFIED: null,
};

/** Kodsuz uyarılar için cümle eşleşmesi. Sıra önemlidir: ilk eşleşen satır geçerlidir. */
const BY_TEXT: ReadonlyArray<[RegExp, ReasonGuide]> = [
  [/ödeme günü kuru yazılmamış (Türk Lirası )?tahsilat/, TAHSILAT_KURU],
  [/döviz alacağının faiz oranı ve yazılı kaynağı|temerrüt faizinin dönemleri çakışıyor/, ORAN_CIZELGESI],
  [/yasal faizden başka/, ILAM_FAIZI],
  [/TTK m\.1530 (faizinin )?koşulları/, TTK1530_KOSULLARI],
  [/Faiz karşılaştırması/, FAIZ_SECIMI],
  [/bir bölümü için oran kayıtlı değil/, EKSIK_ORAN],
  [/mahsup kaydı olmayan eski tahsilat/, ESKI_TAHSILAT],
  [/ödeme günü kuru/, ODEME_KURU],
  [/(yan alacağın|kalemin) günü yazılmamış/, KALEM_GUNU],
  [/ayrı yazılmış vergi kalemi/, VERGI_KALEMI],
  [/çekin ibraz günü kayıtlı değil/, IBRAZ_GUNU],
  [/komisyon binde üçü|çek tazminatı yüzde onu/, KALEM_TUTARI],
  [/döviz talep biçimi|Türk Lirası karşılığının|alacağı Türk Lirasına çevirecek kur|kur günü seçilen|kayıtlı kur başka|hesap günü kur gününden|Türk Lirasına uygulanacak faiz türü|döviz olarak kayıtlı işlemiş faiz|alacak Türk Lirasına çevrilirken|takip kuru seçili|vade kuru seçili/, DOVIZ_TALEBI],
  [/takip tarihi kayıtlı değil|takip günü kayıtlı değil/, TAKIP_GUNU],
  [/kesinleşme tarihi ilam kaydında yok|kesinleşmiş ilam kaydı yok/, KESINLESME],
  [/hesap günü takip gününden önce|daha ileri bir hesap günü/, HESAP_GUNU],
  [/kayıtlı takip öncesi faiz|takip öncesi faiz kaydı|işlemiş faiz kaydına ayrıca faiz/, ONCEKI_FAIZ],
  [/Tahsilat iptal kayıtları|Para birimi (yazılmamış|desteklenmeyen) alacak ya da tahsilat/, ODEMELER],
  [/faiz başlangıç günü|izin verdiği ilk günden önce|ibraz gününden önce başlatılmış|vadesinden önce başlatılmış|faiz bitiş günü|faiz başlangıcının dayanağı/, FAIZ_GUNLERI],
  [/oran yazılmamış|sözleşme oranı/, FAIZ_ORANI],
  [/faiz türü|faiz istenmiyor|faiz ayarı|faiz işleyip işlemeyeceği|faizi politika onayı|faiz dayanağı belirlenmedi|faizi hesaplanamadı|Faiz istenmeyen asıl alacak|faizi hesaba katılmadı/, FAIZ_DURUMU],
  [/asıl alacak kalemi yok|hesaplanacak alacak kalemi yok|Alacağın para birimi/, KALEM_YOK],
  [/Dosya bulunamadı|Faiz motoru/, YENILE],
];

/** Kodu bilinen nedenin yönü kodundan, kodu verilmeyen ya da tanınmayan nedeninki cümlesinden bulunur. */
export const reasonGuide = (neden: string, kod?: string): ReasonGuide | null =>
  kod !== undefined && kod in BY_CODE ? BY_CODE[kod] : BY_TEXT.find(([kalip]) => kalip.test(neden))?.[1] ?? null;
