/**
 * Dosya hesabının okunur dökümü: motor bakiyesi (`CaseBalanceResult`) → para birimi bazında toplamlar, dönemler ve hesabın
 * yapılamama nedenleri (K-07, K-08, K-44). SAF; hesap yapmaz, yalnız motorun sonucunu düzenler.
 *
 * Kural: motor sonuç vermediyse tutar `null`dur ve `gerekceler` doludur; bilinmeyen tutar sıfır yazılmaz.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - loadEngineAccount() → CaseService.getCalculationSummary() (`motorHesabi`), CalculationRecordService
 * </remarks>
 */
import type { PrincipalStopCode } from '../assembler/claim-bucket-assembler';
import type { CaseBalanceResult } from '../orchestration/case-balance.service';
import type { Segment } from '../types/domain.types';
import { PRE_FILING_SUFFIX } from '../orchestration/fx-claim-conversion';
import { InterestEngineErrorCode } from '../errors/interest-engine-errors';
import { INTEREST_TYPE_NAMES } from '../rates/interest-rate-unavailable';

export interface EngineAccountPeriod {
  /** Dönemin alacağı (birden çok alacak varsa ayırt etmek için). */
  alacakId: string;
  alacak: string | null;
  asama: 'TAKIP_ONCESI' | 'TAKIP_SONRASI' | null;
  baslangic: string;
  /** Bu gün faize dahil değildir. */
  bitis: string;
  gun: number;
  /** Yıllık yüzde. */
  oranYuzde: number;
  matrah: number;
  tutar: number;
  oranSatiriId: string;
  /** Oranın kaynağı; birden çok satır aynı oranla birleştiyse hepsi. */
  kaynak: string | null;
  /** Oran tablosundan gelen satırlar; alacağa yazılı oranda boştur (kaynağı `kaynak`tadır). */
  oranSatirlari: EngineAccountRateSource[];
  /** Matrah alacağın hangi bölümü? `KAYITLI_FAIZ`: gün ve oranla hesaplanmamış, kayıttan gelen tutar. */
  bolum: 'ASIL_ALACAK' | 'MASRAF' | 'FERI' | 'KAYITLI_FAIZ';
  /** Sözleşme çizelgesinden gelen oranda: akdi mi, temerrüt mü. */
  oranNiteligi: 'AKDI' | 'TEMERRUT' | null;
  uyarilar: string[];
}

export interface EngineAccountRateSource {
  id: string;
  kaynak: string;
  baglanti: string | null;
  resmiGazeteGunu: string | null;
  resmiGazeteSayisi: string | null;
  /** Oranın resmî kaynaktan doğrulandığı gün. */
  dogrulamaGunu: string | null;
}

/** Alacağın para birimine çevrilen ödeme bölümü. */
export interface EngineAccountConvertedPayment {
  odemeId: string;
  gun: string;
  tutar: number;
  paraBirimi: string;
  kur: number;
  kurGunu: string;
  kaynak: string;
  /** Alacağın para birimindeki karşılığı. */
  karsilik: number;
}

/** Hesabın yapılamama nedeni. Ekran `kod`a göre yön gösterir; `metin` kullanıcıya yazılan cümledir ve `gerekceler`de aynı sırayla durur. */
export interface EngineReason {
  kod: string;
  metin: string;
}

export interface EngineAccountCurrency {
  paraBirimi: string;
  durum: 'HESAPLANDI' | 'HESAPLANMADI';
  gerekceler: string[];
  nedenler: EngineReason[];
  /** Ödemelerden önceki asıl alacak. */
  asilAlacak: number;
  takipOncesiFaiz: number | null;
  takipSonrasiFaiz: number | null;
  toplamFaiz: number | null;
  /** Kayıtlı masraf, harç, vekâlet ücreti ve öteki yan alacak kalemleri. */
  masrafVeFeri: number | null;
  /** Ödemelerden önceki toplam. */
  toplamBorc: number | null;
  /** Hesap gününe kadar borca sayılan tahsilat. */
  borcaSayilanTahsilat: number | null;
  /** Hesap gününe kadarki tahsilatın borcu aşan, hiçbir kaleme sayılmayan kısmı. */
  borcuAsanTahsilat: number | null;
  /** Hesap gününden sonraki tahsilat; bu hesapta yoktur. */
  sonrakiTahsilat: number;
  /** Kayıtlı takip öncesi işlemiş faizin takip öncesi faize ve toplam borca giren kısmı. */
  kayitliFaizDahil: number;
  /** Kayıtlı işlemiş faizin (takip öncesi ya da sonrası) bu hesaba girmeyen kısmı. */
  kayitliFaizHaric: number;
  kalanAnapara: number | null;
  kalanFaiz: number | null;
  kalanBorc: number | null;
  donemler: EngineAccountPeriod[];
  cevrilenOdemeler: EngineAccountConvertedPayment[];
  uyarilar: string[];
}

export interface EngineAccount {
  durum: 'HESAPLANDI' | 'KISMEN' | 'HESAPLANMADI';
  hesapGunu: string;
  /** Dosyanın bütününe ait neden (para birimine bağlı değil). */
  gerekceler: string[];
  nedenler: EngineReason[];
  /** Hesaplanmayan bütün anapara için "faiz istenmiyor" beyanı kayıtlı: faiz bilinmiyor değil, istenmemiş. */
  faizIstenmiyor: boolean;
  paraBirimleri: EngineAccountCurrency[];
  motorSurumu: string | null;
  kuralSurumu: string | null;
  oranTablosuSurumu: string | null;
}

export interface RateRowInfo {
  source: string;
  sourceRef: string | null;
  sourceUrl?: string | null;
  gazetteDate?: Date | null;
  gazetteNumber?: string | null;
  verifiedAt?: Date | null;
}

export interface EngineAccountInput {
  balance: CaseBalanceResult;
  /** `rate_schedule` satırları; motorun yazdığı kaynak adı yerine satırın kendi kaynağı gösterilir. */
  rateRows?: ReadonlyMap<string, RateRowInfo>;
  itemLabels?: ReadonlyMap<string, string>;
  /** Kalemin kayıtlı faiz durumu (`ACCRUES`, `NO_INTEREST`, `UNKNOWN` ya da boş). */
  accrualStatuses?: ReadonlyMap<string, string | null>;
}

const cents = (n: number): number => Math.round((n + Number.EPSILON) * 100);
const round2 = (n: number): number => cents(n) / 100;
const sum = (values: Iterable<number | undefined>): number => {
  let total = 0;
  for (const value of values) total += cents(value ?? 0);
  return total / 100;
};
const amountIn = (rows: ReadonlyArray<{ currency: string; amount: number }> | undefined, currency: string): number =>
  sum((rows ?? []).filter((row) => row.currency === currency).map((row) => row.amount));
const trAmount = (n: number, currency: string): string =>
  `${n.toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency === 'TRY' ? 'TL' : currency}`;
const trDay = (iso: string): string => iso.slice(0, 10).split('-').reverse().join('.');

/** Alacak kaleminin faizinin neden hesaplanamadığı (assembler neden kodu → kullanıcı cümlesi). */
const ITEM_REASONS: Readonly<Record<string, string> & Record<PrincipalStopCode, string>> = {
  NO_INTEREST_DECLARED: 'faiz istenmiyor olarak kayıtlı; motor bu kalemi hesaplamadı',
  MISSING_INTEREST_CONFIG: 'faiz türü seçilmemiş',
  AMBIGUOUS_INTEREST_CONFIG: 'faiz türü kayıtları birbiriyle çelişiyor',
  MISSING_START_DATE: 'faiz başlangıç günü yok',
  MISSING_START_DATE_SOURCE_VALUE: 'faiz takip tarihinden başlayacak ama takip tarihi kayıtlı değil',
  FIXED_RATE_REQUIRED: 'sabit oranlı faiz seçilmiş ama oran yazılmamış',
  UNSUPPORTED_INTEREST_TYPE: 'seçilen faiz türü hesaplanmıyor',
  NO_INTEREST_AUTHORITY_CONFLICT: 'hem "faiz istenmiyor" hem faiz türü kayıtlı',
  NO_INTEREST_AUDIT_INCOMPLETE: '"faiz istenmiyor" kaydının gerekçesi ya da onayı eksik',
  INTEREST_POLICY_HOLD: 'faiz ayarı onay bekliyor',
  RATE_COVERAGE_MISSING: 'faiz döneminin bir bölümü için oran kayıtlı değil',
  RATE_CURRENCY_UNSUPPORTED: 'seçilen faiz türü bu para birimine uygulanmaz',
  INTEREST_TYPE_CHOICE_REQUIRED: 'faiz türü seçilmemiş; avukatın seçmesi gerekiyor',
  INTEREST_END_BEFORE_START: 'faiz bitiş günü başlangıç gününden sonra değil',
  FINALITY_RECORD_MISSING: 'faiz kesinleşmeden başlatılmış ama kesinleşme tarihi ilam kaydında yok',
  RECORDED_INTEREST_FILING_DATE_MISSING: 'takip öncesi faiz kayıtlı ama takip günü kayıtlı değil',
  RECORDED_INTEREST_PERIOD_AFTER_FILING: 'kayıtlı takip öncesi faizin dönemi takip gününden sonraya taşıyor',
  RECORDED_INTEREST_PERIODS_OVERLAP: 'kayıtlı takip öncesi faizlerin dönemleri çakışıyor',
  RECORDED_INTEREST_PERIOD_UNKNOWN: 'birden çok takip öncesi faiz kaydı var ve en az birinin dönemi yazılmamış',
  RECORDED_INTEREST_START_INSIDE_PERIOD: 'yazılı faiz başlangıcı, kayıtlı takip öncesi faizin döneminin içinde',
  RECORDED_INTEREST_BEARS_INTEREST: 'işlemiş faiz kaydına ayrıca faiz istenmiş; faize faiz işletilmez (TBK m.121)',
  RECORDED_INTEREST_CURRENCY_WITHOUT_PRINCIPAL: 'kayıtlı takip öncesi faizin para biriminde asıl alacak yok',
  PAYMENT_BEFORE_FILING_WITH_RECORDED_INTEREST: 'takipten önce ödeme ve kayıtlı takip öncesi faiz birlikte var; ödemenin bu faizden düşülüp düşülmediği bilinmiyor',
  RECORDED_INTEREST_AFTER_AS_OF: 'hesap günü takip gününden önce; kayıtlı takip öncesi faizin o güne ait kısmı bilinmiyor',
  FEE_DAY_MISSING: 'masraf ya da yan alacağın günü yazılmamış ve kalem girilmeden önce alınmış ödeme var',
  TAX_PARENT_UNSUPPORTED: 'ayrı yazılmış vergi kalemi (KDV, BSMV, KKDF) var ve hesap motoru bu kalemi borca katamıyor',
  COLLECTION_ALLOCATION_MISSING: 'dosyada mahsup kaydı olmayan eski tahsilat var; hesap bu tahsilat deftere işlenene kadar durdu',
  PAYMENT_CONVERSION_REQUIRED: 'farklı para biriminde ödeme var; ödeme günü kuru ve kaynağı kayıtlı değil',
  COLLECTION_RATE_PENDING: 'dosyada ödeme günü kuru yazılmamış tahsilat var; hesap ve borç belgeleri kur yazılana kadar durdu',
  CHECK_PRESENTMENT_MISSING: 'çekin ibraz günü kayıtlı değil ya da dayanağı yazılmamış',
  CHECK_START_BEFORE_PRESENTMENT: 'faiz çekin ibraz gününden önce başlatılmış',
  NOTE_START_BEFORE_MATURITY: 'faiz senedin vadesinden önce başlatılmış',
  INSTRUMENT_COMMISSION_LIMIT: 'komisyon binde üçü aşıyor',
  CHECK_PENALTY_LIMIT: 'çek tazminatı yüzde onu aşıyor',
  PRE_FILING_START_UNCONFIRMED: 'faiz takipten önce başlıyor ama faiz başlangıcının dayanağı seçilmemiş',
  JUDGMENT_FEE_TYPE_UNCONFIRMED: 'ilam vekâlet ücreti ya da yargılama giderine yasal faizden başka tür seçilmiş, ilamdaki dayanağı yazılmamış',
  CONTRACT_RATE_OVER_MANDATORY_LIMIT: 'Yazılı sözleşme oranı Türk Borçlar Kanunu sınırını aşıyor; Faiz karşılaştırması ile yeniden seçim gerekir',
  TTK1530_TERMS_MISSING: 'TTK m.1530 faizinin koşulları (ticari işletmeler, tedarik, ifa, ödeme günü) kayıtlı değil',
  TTK1530_START_TOO_EARLY: 'faiz TTK m.1530’un izin verdiği ilk günden önce başlatılmış',
  CONTRACT_RATE_PERIODS_OVERLAP: 'akdi faiz ile temerrüt faizinin dönemleri çakışıyor',
  FX_CLAIM_FORM_MISSING: 'döviz talep biçimi seçilmemiş',
  FX_TL_EQUIVALENT_NOT_SPLIT: 'yazılan Türk Lirası karşılığının ne kadarının asıl alacak olduğu belli değil',
  FX_RATE_MISSING: 'alacağı Türk Lirasına çevirecek kur, günü, türü ya da kaynağı yazılmamış',
  FX_RATE_DAY_MISMATCH: 'kur günü seçilen talep biçimine uymuyor',
  FX_RATE_CURRENCY_MISMATCH: 'kayıtlı kur başka bir dövize ait',
  FX_RATE_DAY_AFTER_AS_OF: 'hesap günü kur gününden önce',
  FX_TL_INTEREST_TYPE_MISSING: 'Türk Lirasına uygulanacak faiz türü seçilmemiş',
  FX_START_BEFORE_MATURITY: 'vade kuru seçili ama faiz vadeden önce başlatılmış',
  FX_RECORDED_INTEREST_CONVERSION: 'döviz olarak kayıtlı işlemiş faizin hangi kurla çevrileceği belli değil',
  FX_COMPONENT_NOT_CONVERTED: 'alacak Türk Lirasına çevrilirken bu kalem dövizle yazılmış',
  FX_PAYMENT_BEFORE_CONVERSION: 'takip kuru seçili ve takipten önce ödeme var',
  FOREIGN_RATE_SOURCE_MISSING: 'döviz alacağının faiz oranı ve yazılı kaynağı kayıtlı değil',
};

const SKIP_REASONS: Readonly<Record<string, string>> = {
  NO_BUCKETS: 'Faiz işleyecek asıl alacak kalemi yok.',
  INVALID_CURRENCY: 'Alacağın para birimi yazılmamış ya da desteklenmiyor.',
  ENGINE_ERROR: 'Faiz motoru hesabı tamamlayamadı.',
  INTEREST_UNRESOLVED: 'Asıl alacağın faizi hesaplanamadı.',
  NON_ACCRUING_NOT_SIMULATED: 'Faiz istenmeyen asıl alacak var; motor bu alacağın bakiyesini hesaplamıyor.',
  NO_PRINCIPAL_BASIS: 'Dosyada asıl alacak kalemi yok; yalnız masraf ve yan alacak kalemleri var.',
};

const FATAL_REASONS: Readonly<Record<string, string>> = {
  CASE_NOT_FOUND: 'Dosya bulunamadı.',
  REVERSAL_INTEGRITY_INVALID: 'Tahsilat iptal kayıtları birbiriyle tutmuyor; önce tahsilat kayıtlarını düzeltin.',
  CURRENCY_MISSING: 'Para birimi yazılmamış alacak ya da tahsilat kaydı var.',
  CURRENCY_UNSUPPORTED: 'Para birimi desteklenmeyen alacak ya da tahsilat kaydı var.',
};

/** Ödemenin varlığını söyleyen nedenler: mali izin aranmayan belgede olduğu gibi yazılmaz. */
export const PAYMENT_REASON_CODES: ReadonlySet<string> = new Set([
  'PAYMENT_BEFORE_FILING_WITH_RECORDED_INTEREST', 'FEE_DAY_MISSING', 'PAYMENT_CONVERSION_REQUIRED', 'FX_PAYMENT_BEFORE_CONVERSION',
  'COLLECTION_ALLOCATION_MISSING', 'COLLECTION_RATE_PENDING',
]);

const reason = (kod: string, metin: string): EngineReason => ({ kod, metin });
/** Aynı cümle bir kez yazılır; ilk kod kalır. */
const uniqueReasons = (rows: EngineReason[]): EngineReason[] => rows.filter((row, i) => rows.findIndex((other) => other.metin === row.metin) === i);

/** Tanı metnindeki kayıt kimlikleri (yalnız bütün sözcük) ve tür kodları kullanıcı adlarıyla değiştirilir. */
function readable(message: string, labels: ReadonlyMap<string, string>): string {
  let text = message;
  text = text.replace(/[\p{L}\p{N}_-]+/gu, (word) => (labels.has(word) ? `"${labels.get(word)}"` : word));
  for (const [code, name] of Object.entries(INTEREST_TYPE_NAMES)) if (text.includes(code)) text = text.split(code).join(name);
  return text;
}

export function buildEngineAccount({ balance, rateRows = new Map(), itemLabels = new Map(), accrualStatuses = new Map() }: EngineAccountInput): EngineAccount {
  const versions = balance.currencyResults.find((row) => row.result)?.result ?? null;
  const unsimulated = balance.unsimulatedPrincipals ?? [];
  const unconfirmedType = new Set((balance.diagnostics.assembler ?? []).filter((d) => d.code === 'CASE_INTEREST_TYPE_UNCONFIRMED').map((d) => d.claimItemId));

  const paraBirimleri = balance.currencyResults.map((row): EngineAccountCurrency => {
    const { currency, result } = row;
    const elsewhere = {
      sonrakiTahsilat: amountIn(balance.paymentsAfterAsOf, currency),
      // Motor kayıtlı faizi hesaba kattığında onu bu ayrı listede bildirir; liste yoksa hiçbiri girmemiştir
      kayitliFaizDahil: amountIn(balance.recordedInterestItems, currency),
      kayitliFaizHaric: amountIn(balance.claimedInterestItems, currency),
      cevrilenOdemeler: (balance.paymentsInScope ?? []).flatMap((payment): EngineAccountConvertedPayment[] => {
        const from = payment.currency === currency ? payment.convertedFrom : undefined;
        return from
          ? [{ odemeId: payment.id, gun: payment.date, tutar: from.amount, paraBirimi: from.currency, kur: from.rate, kurGunu: from.rateDate, kaynak: from.source, karsilik: payment.amount }]
          : [];
      }),
    };
    if (!result) {
      const items = unsimulated.filter((item) => item.currency === currency);
      // S7-A: yalnız ödeme kuru bekleniyorsa faiz ayarında eksik yoktur; "faizi hesaplanamadı" cümlesi kullanıcıyı yanlış yere gönderir
      const onlyRatePending = items.length > 0 && items.every((item) => item.reasonCode === 'COLLECTION_RATE_PENDING');
      // Mahsup kaydı olmayan ya da kuru beklenen tahsilatın nedeni kalem satırında yazılıysa ikinci kez yazılmaz
      const messages = balance.diagnostics.perCurrency
        .filter((d) => d.currency === currency && !((d.code === 'COLLECTION_ALLOCATION_MISSING' || d.code === 'COLLECTION_RATE_PENDING') && items.some((item) => item.reasonCode === d.code)))
       .map((d) => reason(d.code, readable(d.message, itemLabels)));
      const nedenler = uniqueReasons([
        ...(onlyRatePending ? [] : [row.interestStartsAfterAsOf
          ? reason('INTEREST_STARTS_AFTER_AS_OF', row.interestStartsAfterAsOf === 'ALL'
            ? `Faiz, ${trDay(balance.asOfDate)} gününden sonra başlıyor; daha ileri bir hesap günü seçin.`
            : `Alacaklardan bir kısmının faizi ${trDay(balance.asOfDate)} gününden sonra başlıyor; daha ileri bir hesap günü seçin.`)
          : reason(row.skippedReason ?? 'UNKNOWN', SKIP_REASONS[row.skippedReason ?? ''] ?? 'Hesap yapılamadı.')]),
        ...items.map((item) => reason(item.reasonCode, `${itemLabels.get(item.claimItemId) ?? 'Alacak kalemi'}: ${ITEM_REASONS[item.reasonCode] ?? 'faiz ayarı çözülemedi'}.`)),
        // Faiz türü yazılmamış kalemde bağlanan dosya türü (yasal) seçilmiş bir tür değildir
        ...items.filter((item) => unconfirmedType.has(item.claimItemId)).map((item) => reason('CASE_INTEREST_TYPE_UNCONFIRMED', `${itemLabels.get(item.claimItemId) ?? 'Alacak kalemi'}: faiz türü yazılmamış; dosyanın varsayılan yasal faizi kesin seçim sayılmaz.`)),
        ...(row.interestStartsAfterAsOf || row.skippedReason === 'NO_PRINCIPAL_BASIS' ? [] : messages),
      ]);
      return {
        paraBirimi: currency,
        durum: 'HESAPLANMADI',
        gerekceler: nedenler.map((row) => row.metin),
        nedenler,
        asilAlacak: round2(row.grossPrincipal + (row.unsimulatedPrincipal ?? 0)),
        takipOncesiFaiz: null,
        takipSonrasiFaiz: null,
        toplamFaiz: null,
        masrafVeFeri: projectedCosts(balance, currency),
        toplamBorc: null,
        borcaSayilanTahsilat: null,
        borcuAsanTahsilat: null,
        ...elsewhere,
        kalanAnapara: null,
        kalanFaiz: null,
        kalanBorc: null,
        donemler: [],
        uyarilar: [],
      };
    }

    const states = (result.finalDebtStates ?? []).filter((state) => state.currency === currency);
    const steps = result.allocations ?? [];
    const applied = sum(steps.flatMap((step) => step.allocations.map((a) => a.amountAllocated)));
    const engineCostsRemaining = sum(states.flatMap((state) => [...Object.values(state.costs ?? {}), ...Object.values(state.ancillaries ?? {})]));
    const engineCostsPaid = sum(
      steps.flatMap((step) => step.allocations.filter((a) => a.category !== 'INTEREST' && a.category !== 'PRINCIPAL').map((a) => a.amountAllocated)),
    );
    // Motor masraf ve yan alacakları hesaba kendisi kattıysa kayıtlı tutar ikinci kez eklenmez
    const inEngine = engineCostsRemaining + engineCostsPaid > 0;
    const projected = projectedCosts(balance, currency);
    const masrafVeFeri = inEngine ? round2(engineCostsRemaining + engineCostsPaid) : projected;
    const kalanAnapara = states.length > 0 ? sum(states.map((s) => s.principal)) : null;
    const kalanFaiz = states.length > 0 ? sum(states.map((s) => s.accruedInterest)) : null;
    const kalanBorc =
      kalanAnapara == null || kalanFaiz == null || masrafVeFeri == null
        ? null
        : round2(kalanAnapara + kalanFaiz + (inEngine ? engineCostsRemaining : masrafVeFeri));
    const toplamBorc = masrafVeFeri == null ? null : round2(row.grossPrincipal + result.totalInterest + masrafVeFeri);

    // Oransız gün varsa motor hiç sonuç vermez (RATE_COVERAGE_MISSING). Sonuç varken gelen boşluk uyarısı, oranın son gününü
    // aralık dışı sayan eski denetimden gelir ve her oran değişikliğinde yanlış alarm verir; gösterilmez.
    const uyarilar = (result.policyWarnings ?? []).filter((w) => w.severity !== 'INFO' && w.code !== InterestEngineErrorCode.E_RATE_GAP).map((w) => readable(w.message, itemLabels));
    if (row.interestStartsAfterAsOf) {
      const whose = row.interestStartsAfterAsOf === 'ALL' ? 'Faiz' : 'Alacaklardan bir kısmının faizi';
      uyarilar.push(`${whose}, ${trDay(balance.asOfDate)} gününden sonra başlıyor; bu hesapta henüz faiz işlemedi.`);
    }
    uyarilar.push(...feeInterestWarnings(balance, currency, new Set(states.map((state) => state.claimId)), itemLabels, accrualStatuses));
    if (elsewhere.kayitliFaizHaric > 0) {
      uyarilar.push(`Kayıtlı işlemiş faiz (${trAmount(elsewhere.kayitliFaizHaric, currency)}) bu hesaba girmedi; toplam borca eklenmedi.`);
    }
    if (masrafVeFeri == null) uyarilar.push('Masraf ve yan alacak kalemlerinden birinin tutarı ya da para birimi eksik; toplam yazılmadı.');
    if (toplamBorc != null && kalanBorc != null && Math.abs(cents(toplamBorc - applied) - cents(kalanBorc)) > 1) {
      uyarilar.push('Toplam borç, tahsilat ve kalan borç birbirini tutmuyor; hesabı belgeye taşımadan önce kontrol edin.');
    }
    if (!inEngine && applied > 0 && (projected ?? 0) > 0) {
      uyarilar.push('Tahsilat yalnız faiz ve asıl alacağa sayıldı; masraf ve yan alacaklar tahsilattan düşülmedi.');
    }
    return {
      paraBirimi: currency,
      durum: 'HESAPLANDI',
      gerekceler: [],
      nedenler: [],
      asilAlacak: round2(row.grossPrincipal),
      takipOncesiFaiz: result.preEnforcementInterest ?? null,
      takipSonrasiFaiz: result.postEnforcementInterest ?? null,
      toplamFaiz: round2(result.totalInterest),
      masrafVeFeri,
      toplamBorc,
      borcaSayilanTahsilat: applied,
      borcuAsanTahsilat: Math.max(0, round2(amountIn(balance.paymentsInScope, currency) - applied)),
      ...elsewhere,
      kalanAnapara,
      kalanFaiz,
      kalanBorc,
      donemler: result.segments.map((segment) => periodOf(segment, rateRows, itemLabels)),
      uyarilar: [...new Set(uyarilar)],
    };
  });

  const computed = paraBirimleri.filter((row) => row.durum === 'HESAPLANDI').length;
  const nedenler = uniqueReasons(balance.diagnostics.fatal.filter((d) => FATAL_REASONS[d.code]).map((d) => reason(d.code, FATAL_REASONS[d.code])));
  if (paraBirimleri.length === 0 && nedenler.length === 0) nedenler.push(reason('NO_CLAIM_ITEM', 'Dosyada hesaplanacak alacak kalemi yok.'));
  return {
    durum: computed === 0 ? 'HESAPLANMADI' : computed === paraBirimleri.length ? 'HESAPLANDI' : 'KISMEN',
    hesapGunu: balance.asOfDate,
    gerekceler: nedenler.map((row) => row.metin),
    nedenler,
    faizIstenmiyor:
      computed === 0 && unsimulated.length > 0 && unsimulated.every((item) => item.kind === 'NON_ACCRUING') &&
      paraBirimleri.every((row) => unsimulated.some((item) => item.currency === row.paraBirimi)),
    paraBirimleri,
    motorSurumu: versions?.engineVersion ?? null,
    kuralSurumu: versions?.ruleVersion ?? null,
    oranTablosuSurumu: versions?.rateTableVersion ?? null,
  };
}

const PARTS = { PRINCIPAL: 'ASIL_ALACAK', COST: 'MASRAF', ANCILLARY: 'FERI', RECORDED_INTEREST: 'KAYITLI_FAIZ' } as const;
const isoDay = (date: Date | null | undefined): string | null => date?.toISOString().slice(0, 10) ?? null;

function periodOf(segment: Segment, rateRows: ReadonlyMap<string, RateRowInfo>, labels: ReadonlyMap<string, string>): EngineAccountPeriod {
  const oranSatirlari = rateIdsOf(segment).flatMap((id): EngineAccountRateSource[] => {
    const row = rateRows.get(id);
    return row
      ? [{
          id, kaynak: row.sourceRef || row.source, baglanti: row.sourceUrl ?? null, resmiGazeteGunu: isoDay(row.gazetteDate),
          resmiGazeteSayisi: row.gazetteNumber ?? null, dogrulamaGunu: isoDay(row.verifiedAt),
        }]
      : [];
  });
  return {
    alacakId: segment.claimBucketId,
    alacak: labels.get(segment.claimBucketId) ?? labels.get(segment.claimBucketId.replace(PRE_FILING_SUFFIX, '')) ?? null,
    asama: segment.phase === 'PRE_ENFORCEMENT' ? 'TAKIP_ONCESI' : segment.phase === 'POST_ENFORCEMENT' ? 'TAKIP_SONRASI' : null,
    baslangic: segment.periodStart,
    bitis: segment.periodEnd,
    gun: segment.days,
    oranYuzde: Math.round(segment.rate * 1_000_000) / 10_000,
    matrah: segment.principal,
    tutar: segment.segmentInterest,
    oranSatiriId: segment.rateId,
    kaynak:
      segment.rateId === 'FIXED'
        ? 'Alacak kaleminde yazılı oran'
        : [...new Set(oranSatirlari.map((row) => row.kaynak))].join('; ') || segment.rateSource || null,
    oranSatirlari,
    bolum: PARTS[segment.component ?? 'PRINCIPAL'],
    oranNiteligi: segment.rateKind ?? null,
    uyarilar: segment.warnings ?? [],
  };
}

/** Dönemin dayandığı bütün oran satırları. */
export const rateIdsOf = (segment: Pick<Segment, 'rateId' | 'rateIds'>): string[] => segment.rateIds ?? [segment.rateId];

/** Para birimindeki kayıtlı masraf / yan alacak toplamı; kalem yoksa 0, tutarı ya da para birimi belirsiz kalem varsa null. */
function projectedCosts(balance: CaseBalanceResult, currency: string): number | null {
  const { groups } = balance.feeProjection;
  if (groups.some((group) => group.currency === 'UNKNOWN' && group.lines.length > 0)) return null;
  const lines = groups.filter((group) => group.currency === currency).flatMap((group) => group.lines);
  return lines.some((line) => line.amount == null) ? null : sum(lines.map((line) => line.amount ?? 0));
}

/** Faizi hesaba girmeyen masraf ve yan alacaklar. Motorun kendi kovasıyla hesapladığı kalemin uyarısını motor verir. */
function feeInterestWarnings(
  balance: CaseBalanceResult,
  currency: string,
  inEngine: ReadonlySet<string>,
  labels: ReadonlyMap<string, string>,
  statuses: ReadonlyMap<string, string | null>,
): string[] {
  const lines = balance.feeProjection.groups.filter((group) => group.currency === currency).flatMap((group) => group.lines);
  const ids = [...new Set(lines.map((line) => line.sourceItemId))].filter((id) => !inEngine.has(id) && statuses.get(id) !== 'NO_INTEREST');
  return ids.map((id) => {
    const label = labels.get(id) ?? 'Yan alacak kalemi';
    return statuses.get(id) === 'ACCRUES'
      ? `${label}: bu kalemin faizi hesaba katılmadı.`
      : `${label}: faiz dayanağı belirlenmedi; bu kaleme faiz hesaplanmadı.`;
  });
}

/** Hesap servisi yanıt vermediğinde: tutar yok, neden var. */
export const unavailableEngineAccount = (
  hesapGunu: string,
  neden: EngineReason = { kod: 'ENGINE_UNAVAILABLE', metin: 'Faiz motoru yanıt vermedi. Yeniden hesaplayın; sürerse sistem yöneticinize başvurun.' },
): EngineAccount => ({
  durum: 'HESAPLANMADI',
  hesapGunu,
  gerekceler: [neden.metin],
  nedenler: [neden],
  faizIstenmiyor: false,
  paraBirimleri: [],
  motorSurumu: null,
  kuralSurumu: null,
  oranTablosuSurumu: null,
});
