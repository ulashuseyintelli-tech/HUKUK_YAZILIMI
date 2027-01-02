/**
 * Faiz türü listesi: hangi tür hesaplanır, hangisi hesaplanmaz ve neden (K-19, K-27).
 *
 * TEK KAYNAK. Formlar seçeneklerini `GET /interest-engine/types` ile buradan alır; ön izleme desteklenmeyen türü buradaki
 * nedenle geri çevirir. Yeni tür eklerken yalnız bu dosya değişir.
 *
 * DESTEKLENMİYOR davranışı: hesap yapılmaz, benzer bir türe düşülmez, neden yazılır. Kayıtta duran eski seçim silinmez.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - InterestEngineController.getTypes() → GET /interest-engine/types
 * - InterestEngineService.previewCalculation() → form ön izlemesi
 * - CaseBalanceService.computeCaseBalance() → dosya hesabı (Hesap Özeti, bakiye, belge ve rapor faizi)
 * </remarks>
 */
import { InterestTypeCode } from '../types/domain.types';

export type CatalogCurrency = 'TRY' | 'USD' | 'EUR' | 'GBP' | 'CHF';

const ALL_CURRENCIES: readonly CatalogCurrency[] = ['TRY', 'USD', 'EUR', 'GBP', 'CHF'];
const TRY_ONLY: readonly CatalogCurrency[] = ['TRY'];

/** Alacak kaleminde kodu olan tür. */
export interface InterestTypeCatalogItem {
  kod: InterestTypeCode;
  /** Formdaki kısa kod (`lib/interest-type-resolver.ts`). */
  formKodu: string;
  ad: string;
  aciklama: string;
  dayanak: string;
  /** Türün uygulanabildiği alacak para birimleri. */
  paraBirimleri: readonly CatalogCurrency[];
  /** Yıllık oranı avukat mı yazar? (yoksa oran tablosundan gelir) */
  oranKullanicidan: boolean;
  destekleniyor: boolean;
  /** Oran tablosundan hesaplanmaz; kaynağı yazılı banka oranı alacağın oran çizelgesine onayla girilince hesaplanır. */
  bankaYazisiyla?: true;
  /** Yalnız desteklenmeyen türde: neden. */
  neden?: string;
  /** Seçilince gösterilecek hukuki uyarı; seçimi engellemez. */
  uyari?: string;
}

/** Alacak kaleminde kodu da olmayan talep çeşidi: yalnız bilgi olarak gösterilir. */
export interface UnsupportedInterestClaim {
  kod: string;
  ad: string;
  dayanak: string;
  neden: string;
}

const FX_DEPOSIT_REASON =
  'TCMB\'nin yayımladığı mevduat listesi tek başına dayanak sayılmaz; oran ilgili devlet bankalarından sorulur ve temerrüt gününden başlayan birer yıllık dönemlere uygulanır. Banka yazısındaki oran alacağa bağlanmadan hesap yapılmaz. Yazılı bir sözleşme ya da ilam oranı varsa "Akdi Faiz (Sözleşme)" seçip oranı, dayanağıyla birlikte alacağa yazın.';
const TRY_DEPOSIT_REASON =
  'Kıdem tazminatında ve işçi ücretinde istenen bu faizde oran, bankaların bir yıllık mevduata fiilen uyguladığı en yüksek orandır; kıdem tazminatında fesih gününde sabitlenir ve yılda bir yenilenir. Oran tablosundan hesaplanmaz. Bankadan aldığınız oranı alacağın Oran çizelgesine yıl dönümlerine göre yazın; onaylanınca hesaplanır.';

export const INTEREST_TYPE_CATALOG: readonly InterestTypeCatalogItem[] = [
  {
    kod: InterestTypeCode.LEGAL_3095,
    formKodu: 'YASAL',
    ad: 'Yasal Faiz (değişen oran)',
    aciklama: 'Sözleşmede oran yoksa uygulanan kanuni faiz; dönemin oranı oran tablosundan gelir.',
    dayanak: '3095 s.K. m.1',
    paraBirimleri: TRY_ONLY,
    oranKullanicidan: false,
    destekleniyor: true,
    uyari:
      'Kanuni oran 31.07.2026 gününde değişti ve hesap bu günden sonra yeni oranı kullanır. Alacak bu günden önce ödeme planına bağlandıysa eski oranın sürüp sürmeyeceği açık değildir (3095 s.K. geçici m.1); avukat değerlendirmelidir.',
  },
  {
    kod: InterestTypeCode.COMMERCIAL_AVANS_3095_2_2,
    formKodu: 'TICARI_DEGISEN',
    ad: 'Ticari - TCMB Avans (değişen oran)',
    aciklama: 'Ticari işlerde istenebilen temerrüt faizi; dönemin oranı oran tablosundan gelir.',
    dayanak: '3095 s.K. m.2/2',
    paraBirimleri: TRY_ONLY,
    oranKullanicidan: false,
    destekleniyor: true,
  },
  {
    kod: InterestTypeCode.COMMERCIAL_FIXED,
    formKodu: 'TICARI_SABIT',
    ad: 'Ticari - Sabit Oran',
    aciklama: 'Yıllık oranı siz yazarsınız. Oran dönemden döneme değişiyorsa oran çizelgesine yazın.',
    dayanak: 'Sözleşme',
    paraBirimleri: ALL_CURRENCIES,
    oranKullanicidan: true,
    destekleniyor: true,
  },
  {
    kod: InterestTypeCode.TTK_1530,
    formKodu: 'TTK_1530',
    ad: 'TTK 1530 Geç Ödeme Faizi',
    aciklama: 'Ticari işletmeler arasındaki mal tedarikinde geç ödeme faizi; oranı TCMB her ocakta ilan eder.',
    dayanak: 'TTK m.1530/7',
    paraBirimleri: TRY_ONLY,
    oranKullanicidan: false,
    destekleniyor: true,
    uyari:
      'Yargıtay 6. Hukuk Dairesi bu maddeyi yalnız mal tedarikine uyguluyor (E.2024/124 K.2025/524); hizmet ve eser işinde riskli. Bazı dönemlerde oranı avans faizinin altında kalır (2018, 2023 ve 2024 ikinci yarıları). Koşullarını dosya açıldıktan sonra Alacak Kalemleri bölümünde kaydedin; kayıt yoksa hesap durur.',
  },
  {
    kod: InterestTypeCode.CONTRACTUAL,
    formKodu: 'AKDI',
    ad: 'Akdi Faiz (Sözleşme)',
    aciklama: 'Sözleşmede ya da ilamda yazılı yıllık oran; oranı siz yazarsınız. Dönemden döneme değişiyorsa oran çizelgesine yazın.',
    dayanak: 'TBK m.88, m.120; 3095 s.K. m.4/a',
    paraBirimleri: ALL_CURRENCIES,
    oranKullanicidan: true,
    destekleniyor: true,
    uyari: 'Ticari olmayan işte sözleşme oranının TBK m.88 ve m.120 sınırlarını aşan kısmı itiraza açıktır.',
  },
  {
    kod: InterestTypeCode.MEVDUAT_TL_BANKALARCA,
    formKodu: 'BANKA_TL',
    ad: 'Bankalarca Uygulanan En Yüksek TL Mevduat Faizi',
    aciklama: 'Kıdem tazminatında ve işçi ücretinde uygulanan faiz.',
    dayanak: '1475 s.K. m.14; 4857 s.K. m.34',
    paraBirimleri: TRY_ONLY,
    oranKullanicidan: false,
    destekleniyor: false,
    bankaYazisiyla: true as const,
    neden: TRY_DEPOSIT_REASON,
  },
  {
    kod: InterestTypeCode.MEVDUAT_TL_KAMU,
    formKodu: 'KAMU_BANKA_TL',
    ad: 'Kamu Bankalarınca Uygulanan En Yüksek TL Mevduat Faizi',
    aciklama: 'Kamu bankalarının TL mevduat oranı.',
    dayanak: '1475 s.K. m.14',
    paraBirimleri: TRY_ONLY,
    oranKullanicidan: false,
    destekleniyor: false,
    bankaYazisiyla: true as const,
    neden: TRY_DEPOSIT_REASON,
  },
  ...(
    [
      [InterestTypeCode.MEVDUAT_USD_KAMU, 'USD', 'Devlet Bankalarının USD Mevduat Faizi'],
      [InterestTypeCode.MEVDUAT_EUR_KAMU, 'EUR', 'Devlet Bankalarının EUR Mevduat Faizi'],
      [InterestTypeCode.MEVDUAT_USD_BANKALARCA, 'USD', 'Bankalarca Uygulanan USD Mevduat Faizi'],
      [InterestTypeCode.MEVDUAT_EUR_BANKALARCA, 'EUR', 'Bankalarca Uygulanan EUR Mevduat Faizi'],
    ] as const
  ).map(([kod, para, ad]) => ({
    kod,
    formKodu: kod,
    ad,
    aciklama: 'Yabancı para alacağında, sözleşme oranı yoksa uygulanan faiz.',
    dayanak: '3095 s.K. m.4/a',
    paraBirimleri: [para],
    oranKullanicidan: false,
    destekleniyor: false,
    bankaYazisiyla: true as const,
    neden: FX_DEPOSIT_REASON,
  })),
];

export const UNSUPPORTED_INTEREST_CLAIMS: readonly UnsupportedInterestClaim[] = [
  { kod: 'TIS_ISLETME_KREDISI', ad: 'Toplu iş sözleşmesi alacağında işletme kredisi faizi', dayanak: '6356 s.K. m.53/2', neden: 'Bankaların işletme kredisi oranı oran tablosunda yok.' },
  { kod: 'GECIKME_ZAMMI', ad: 'Kamu alacağında gecikme zammı ve tecil faizi', dayanak: '6183 s.K.', neden: 'Oran aylıktır ve ayrı bir gün hesabı kullanır; yıllık orana çevrilerek hesaplanmaz.' },
  { kod: 'SGK_GECIKME', ad: 'Sosyal güvenlik primi gecikme cezası ve zammı', dayanak: '5510 s.K. m.89', neden: 'Kendi oranı ve hesap yöntemi vardır; programda tanımlı değil.' },
  { kod: 'AIDAT_GECIKME', ad: 'Aidatta aylık %5 gecikme tazminatı', dayanak: '634 s.K. m.20', neden: 'Bu bir faiz değil, aylık gecikme tazminatıdır; kesirli ayın nasıl sayılacağı kararlaştırılmadı. "Akdi Faiz" seçip yıllık %60 yazmak aynı sonucu vermez.' },
  { kod: 'KREDI_KARTI', ad: 'Kredi kartı ve kredili mevduat hesabı faizi', dayanak: '5464 s.K. m.26', neden: 'Oran TCMB\'nin aylık azami oranıyla sınırlıdır ve bileşik faiz yasaktır; bu oranlar oran tablosunda yok.' },
  { kod: 'TUKETICI_KREDISI', ad: 'Tüketici kredisinde gecikme faizi', dayanak: '6502 s.K.', neden: 'Oran sözleşme faizine bağlı üst sınırla belirlenir; program bu sınırı denetlemez.' },
  { kod: 'REESKONT', ad: 'Reeskont faizi', dayanak: '3095 s.K. m.1', neden: 'Reeskont oranı doğrudan istenen bir faiz türü değildir; yasal faizin oranı ondan hesaplanır. Alacağa göre "Yasal Faiz" ya da "Ticari - TCMB Avans" seçin.' },
  { kod: 'TABAN_ORANLI', ad: '"%... oranından aşağı olmamak üzere" değişen faiz', dayanak: 'Talep ya da ilam', neden: 'Hesap her dönem için iki orandan yüksek olanı seçmez. Değişen oranı ya da sabit oranı tek başına seçmek talebi değiştirir.' },
  { kod: 'KAMULASTIRMA', ad: 'Kamulaştırma bedelinde en yüksek faiz', dayanak: 'Anayasa m.46', neden: 'Kamu alacaklarına uygulanan en yüksek faiz oranı oran tablosunda yok.' },
  { kod: 'IDARI_YARGI', ad: 'İdari yargı kararlarında gecikme faizi', dayanak: '2577 s.K. m.28/6', neden: 'Oran kamu alacağının tecil faizine bağlıdır; programda tanımlı değil.' },
  { kod: 'DEGISKEN_AKDI', ad: 'Sözleşmede değişen oranlı faiz', dayanak: 'Sözleşme', neden: 'Ayrı bir faiz türü değildir. "Akdi Faiz (Sözleşme)" seçip her dönemi ve sözleşme maddesini oran çizelgesine yazın; hesap onaylanan çizelgeyi kullanır.' },
  { kod: 'BILESIK', ad: 'Bileşik faiz ve cari hesap faizi', dayanak: 'TTK m.8/2', neden: 'Program faize faiz yürütmez.' },
  { kod: 'AKDI_FAIZE_TEMERRUT', ad: 'İşlemiş akdi faize temerrüt faizi', dayanak: 'TBK m.121/1', neden: 'Takip ya da dava gününden istenebilir; ancak program işlemiş faize kendiliğinden faiz yürütmez.' },
  { kod: 'BEDENSEL_ZARAR', ad: 'Bedensel zarar ve destekten yoksun kalma tazminatında iki dönemli faiz', dayanak: 'TBK m.55', neden: 'Zararın dönemlerine göre ayrı başlangıç günü tanımlanamıyor.' },
  { kod: 'IFLAS_KONKORDATO', ad: 'İflas ve konkordatoda faizin durması', dayanak: 'İİK m.195, m.196, m.294', neden: 'İflasın açılması ya da kesin mühlet hesabı kendiliğinden durdurmaz; hesap gününü siz seçin.' },
  { kod: 'CEK_BANKA_CEZASI', ad: 'Çekte bankanın gecikme cezası', dayanak: '5941 s.K. m.3/7', neden: 'Günlük binde üç üzerinden hesaplanan bir cezadır; faiz türü olarak tanımlı değil.' },
  { kod: 'TTK_1530_GIDERIM', ad: 'TTK 1530 asgari giderim tutarı', dayanak: 'TTK m.1530/7', neden: 'Faiz değil, sabit tutardır. Dosya açıldıktan ve koşulları onaylandıktan sonra alacağın Asgari giderim düğmesiyle ayrı kalem olarak istenir.' },
  { kod: 'BASIN_IS', ad: 'Basın iş alacağında geciken ücrete günlük fazla ödeme', dayanak: '5953 s.K. m.14', neden: 'Günlük fazla ödeme bir faiz türü değildir; programda tanımlı değil.' },
];

export const findCatalogType = (kod: string): InterestTypeCatalogItem | undefined => INTEREST_TYPE_CATALOG.find((item) => item.kod === kod);

/** Türün hesaplanmama nedeni; hesaplanıyorsa null. */
export function unsupportedInterestReason(kod: string): string | null {
  const item = findCatalogType(kod);
  if (item) return item.destekleniyor ? null : `${item.ad} hesaplanmıyor. ${item.neden}`;
  const claim = UNSUPPORTED_INTEREST_CLAIMS.find((entry) => entry.kod === kod);
  return claim ? `${claim.ad} hesaplanmıyor. ${claim.neden}` : null;
}
