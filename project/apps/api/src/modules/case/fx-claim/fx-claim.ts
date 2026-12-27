/**
 * Dövizli alacakta talep biçimi, kur günü ve Türk Lirası karşılığı (K-20). Seçenekler ve uyarılar tek kaynak buradadır.
 *
 * Seçim avukatındır: hiçbir alan kendiliğinden doldurulmaz. Boş alan "belirlenmedi" demektir (eski dosyalar dahil).
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - InterestEngineController.getTypes() → GET /interest-engine/types (`dovizTalepBicimleri`)
 * - CaseService.create() / update() → POST /cases, PUT /cases/:id
 * </remarks>
 */
import { BadRequestException } from '@nestjs/common';
import { toTurkeyCalendarDay, turkeyCalendarDate } from '../../../common/turkey-calendar';
import { DEFAULT_CASE_INTEREST_DESCRIPTION } from '../../../common/case-interest-type-source';

export const FX_CLAIM_FORMS = ['FIILI_ODEME_KURU', 'TAKIP_TARIHI_KURU', 'VADE_KURU', 'AYNEN_ODEME', 'TL_KARSILIGI'] as const;
export type FxClaimForm = (typeof FX_CLAIM_FORMS)[number];
export const FX_RATE_TYPES = ['EFEKTIF_SATIS', 'DOVIZ_SATIS'] as const;
export type FxRateType = (typeof FX_RATE_TYPES)[number];

export interface FxClaimFormOption {
  kod: FxClaimForm;
  ad: string;
  aciklama: string;
  /** Takipten sonra 3095 s.K. m.4/a döviz faizi istenebilir mi? */
  dovizFaiziSurer: boolean;
  uyari?: string;
}

const TL_CONVERSION_WARNING =
  "Bu seçimde alacak Türk Lirasına döner; takipten sonra döviz faizi (3095 s.K. m.4/a) istenemez. Türk Lirasına uygulanacak faizi ayrıca seçin (Yargıtay HGK, E. 2022/1326).";

export const FX_CLAIM_FORM_OPTIONS: readonly FxClaimFormOption[] = [
  {
    kod: 'FIILI_ODEME_KURU',
    ad: 'Fiilî ödeme günündeki kur',
    aciklama: 'Alacak dövizde kalır, borçlu ödeme günündeki kurdan Türk Lirası öder. Döviz faizi ödeme gününe kadar işler.',
    dovizFaiziSurer: true,
  },
  {
    kod: 'TAKIP_TARIHI_KURU',
    ad: 'Takip tarihindeki kur',
    aciklama: 'Alacak takip günündeki kurdan Türk Lirasına çevrilir.',
    dovizFaiziSurer: false,
    uyari: TL_CONVERSION_WARNING,
  },
  {
    kod: 'VADE_KURU',
    ad: 'Vade günündeki kur',
    aciklama: 'Alacak vade günündeki kurdan Türk Lirasına çevrilir.',
    dovizFaiziSurer: false,
    uyari: TL_CONVERSION_WARNING,
  },
  {
    kod: 'AYNEN_ODEME',
    ad: 'Aynen (döviz olarak) ödeme',
    aciklama: 'Borçlunun Türk Lirası yerine döviz ödemesi istenir.',
    dovizFaiziSurer: true,
    uyari:
      'Takip iptali riski: borçlunun şikâyeti üzerine aynen ödeme istenen takip iptal edilebilir (Yargıtay 12. HD, E. 2024/9345, oy çokluğu). ' +
      'Yargıtay 3. HD ise itirazın iptali davasında aynen istemi geçerli saymıştır (E. 2024/1922). Bu riski almak istemiyorsanız fiilî ödeme günündeki kuru seçin.',
  },
  {
    kod: 'TL_KARSILIGI',
    ad: 'Belirlediğim Türk Lirası karşılığı',
    aciklama: 'Alacak, yazdığınız günün kuruyla bulunan Türk Lirası tutarı olarak istenir.',
    dovizFaiziSurer: false,
    uyari: TL_CONVERSION_WARNING,
  },
];

export const FX_TL_EQUIVALENT_WARNING =
  "Takip talebinde dövizli alacağın Türk Lirası karşılığı yazılmazsa takip iptal edilebilir; bu eksik sonradan tamamlanamaz (Yargıtay HGK, E. 2024/523, K. 2025/332).";

const RATE_TYPE_TEXT: Record<FxRateType, string> = { EFEKTIF_SATIS: 'efektif satış ', DOVIZ_SATIS: 'döviz satış ' };
const CURRENCY_TEXT: Record<string, string> = {
  USD: 'ABD Doları', EUR: 'Euro', GBP: 'İngiliz Sterlini', CHF: 'İsviçre Frangı',
};

export interface FxClaimFields {
  currency?: string | null;
  subCategory?: string | null;
  caseDate?: Date | string | null;
  exchangeDate?: Date | string | null;
  fxClaimForm?: string | null;
  fxRateType?: string | null;
  fxRate?: unknown;
  fxRateSource?: string | null;
  fxTlEquivalent?: unknown;
  /** Dosyanın döviz cinsinden asıl alacağı; bilinmiyorsa Türk Lirası karşılığı kurla karşılaştırılmaz. */
  principal?: number | null;
}

export const FX_CLAIM_KEYS = ['exchangeDate', 'fxClaimForm', 'fxRateType', 'fxRate', 'fxRateSource', 'fxTlEquivalent'] as const;

const dayOf = (value: Date | string | null | undefined): string | null =>
  value ? (value instanceof Date ? value.toISOString() : value).slice(0, 10) : null;
const present = (value: unknown): boolean => value !== undefined && value !== null && value !== '';
const trAmount = (value: number): string => value.toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const reject = (message: string): never => {
  throw new BadRequestException({ code: 'FX_CLAIM_INVALID', message });
};

/** Sütunun sakladığı hane sayısı ve üst sınırı: `fxRate` DECIMAL(18,6), `fxTlEquivalent` DECIMAL(18,2). */
const STORED_AMOUNTS = [
  { key: 'fxRate', label: 'Kur', digits: 6, limit: 1e12 },
  { key: 'fxTlEquivalent', label: 'Türk Lirası karşılığı', digits: 2, limit: 1e16 },
] as const;

/**
 * Kur günü takip tarihiyle aynı mı (yalnız takip tarihi kuru seçiliyken)? Takip tarihi tek başına değişirken de çağrılır.
 * Takip günü Türkiye takviminden okunur; hesap motoruyla aynı gündür.
 */
export function assertFxRateDayMatchesFiling(fields: FxClaimFields): void {
  const rateDay = dayOf(fields.exchangeDate);
  if (fields.fxClaimForm !== 'TAKIP_TARIHI_KURU' || !rateDay || !fields.caseDate) return;
  if (rateDay !== turkeyCalendarDate(new Date(fields.caseDate))) {
    reject(
      'Takip tarihindeki kur seçildi; kur günü takip tarihiyle aynı olmalıdır. Kayıtlı dosyada takip tarihini değiştirecekseniz ' +
        'önce kur gününü, kuru ve Türk Lirası karşılığını boşaltın, sonra takip tarihini değiştirip yeni günün kurunu yazın.',
    );
  }
}

/** Döviz talep alanlarının birbiriyle ve dosyayla tutarlılığı. Eksik seçim hata değildir (belirlenmedi). */
export function assertFxClaimFields(fields: FxClaimFields): void {
  // Saatli değer başka güne kayar, takvimde olmayan gün sonraki aya taşar; ikisi de yazılmaz
  if (typeof fields.exchangeDate === 'string' && fields.exchangeDate && toTurkeyCalendarDay(fields.exchangeDate) !== fields.exchangeDate) {
    reject('Kur günü takvimde var olan bir gün olmalıdır; saat yazılmaz.');
  }
  const given = [fields.fxClaimForm, fields.fxRateType, fields.fxRate, fields.fxRateSource, fields.fxTlEquivalent].some(present);
  if (!given) return;
  if ((fields.currency || 'TRY') === 'TRY') reject('Dosyanın para birimi Türk Lirası; döviz talep biçimi ve kur bilgisi yazılamaz.');
  if (present(fields.fxClaimForm) && !FX_CLAIM_FORMS.includes(fields.fxClaimForm as FxClaimForm)) reject('Döviz talep biçimi geçersiz.');
  if (present(fields.fxRateType) && !FX_RATE_TYPES.includes(fields.fxRateType as FxRateType)) reject('Kur türü geçersiz.');
  for (const { key, label, digits, limit } of STORED_AMOUNTS) {
    if (!present(fields[key])) continue;
    const value = Number(fields[key]);
    if (!(value > 0)) reject(`${label} sıfırdan büyük olmalıdır.`);
    const stored = Number(value.toFixed(digits));
    if (stored === 0) reject(`${label} en az ${(10 ** -digits).toFixed(digits).replace('.', ',')} olabilir.`);
    if (stored >= limit) reject(`${label} çok büyük; değeri kontrol edin.`);
  }
  if (present(fields.fxRate) && !(fields.fxRateSource ?? '').trim()) reject('Kurun kaynağını yazın (örneğin yayımlayan kurum ve yayım günü).');
  const rateDay = dayOf(fields.exchangeDate);
  if ((present(fields.fxRate) || present(fields.fxTlEquivalent)) && !rateDay) reject('Kurun hangi güne ait olduğunu seçin; kur günü kendiliğinden belirlenmez.');
  if (fields.fxClaimForm === 'VADE_KURU' && !rateDay) reject('Vade günündeki kur seçildi; kur günü olarak vade gününü yazın.');
  if (fields.fxClaimForm === 'TL_KARSILIGI' && !present(fields.fxTlEquivalent)) reject('Türk Lirası karşılığını yazın.');
  assertFxRateDayMatchesFiling(fields);
  // Karşılık faiz ve yan alacağı da içerebilir; bu yüzden yalnız asıl alacağın karşılığından düşük olan reddedilir
  if (present(fields.fxRate) && present(fields.fxTlEquivalent) && fields.principal) {
    const expected = Math.round(fields.principal * Number(fields.fxRate) * 100);
    if (Math.round(Number(fields.fxTlEquivalent) * 100) < expected - 1) {
      reject(`Türk Lirası karşılığı, asıl alacağın yazdığınız kurla bulunan tutarından (${trAmount(expected / 100)} TL) düşük. Kuru ya da karşılığı düzeltin.`);
    }
  }
}

/** Eski okuyucuların kullandığı `exchangeRateType`; karşılığı olmayan talep biçiminde boştur. */
export const legacyRateTypeFor = (form: string | null | undefined): 'TAKIP_TARIHI' | 'ODEME_TARIHI' | null =>
  form === 'FIILI_ODEME_KURU' ? 'ODEME_TARIHI' : form === 'TAKIP_TARIHI_KURU' ? 'TAKIP_TARIHI' : null;

/** Döviz alt türündeki dosyanın talep cümlesi. Talep biçimi seçilmemişse kur cümlesi kurulmaz. */
export function fxClaimSentence(fields: FxClaimFields): string {
  const currency = CURRENCY_TEXT[fields.currency ?? ''] ?? 'döviz';
  const rate = `T.C. Merkez Bankası ${currency} ${RATE_TYPE_TEXT[fields.fxRateType as FxRateType] ?? ''}kuru`;
  switch (fields.fxClaimForm) {
    case 'FIILI_ODEME_KURU':
      return `fiili ödeme tarihindeki ${rate} üzerinden Türk Lirası karşılığının tahsili talebidir.`;
    case 'TAKIP_TARIHI_KURU':
      return `takip tarihindeki ${rate} üzerinden Türk Lirası karşılığının tahsili talebidir.`;
    case 'VADE_KURU':
      return `vade tarihindeki ${rate} üzerinden Türk Lirası karşılığının tahsili talebidir.`;
    case 'AYNEN_ODEME':
      return `alacağın aynen ${currency} olarak ödenmesi talebidir.`;
    case 'TL_KARSILIGI':
      return 'alacağın Türk Lirası karşılığının tahsili talebidir.';
    default:
      return DEFAULT_CASE_INTEREST_DESCRIPTION;
  }
}

/** Talep biçimi alanı eklenmeden önce sistemin bütün döviz dosyalarına yazdığı cümle. */
export const legacyFxClaimSentence = (currency: string | null | undefined): string =>
  fxClaimSentence({ currency, fxClaimForm: 'FIILI_ODEME_KURU', fxRateType: 'EFEKTIF_SATIS' });
