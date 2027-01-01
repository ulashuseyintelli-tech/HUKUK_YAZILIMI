/**
 * Dövizli takip talebinde yazılması zorunlu bilgiler (H-05, K-20): talep biçimi, kur türü, kur, kur günü, kaynak ve Türk Lirası
 * karşılığı. SAF; yalnız dosyada kayıtlı değerleri okur. Biri eksik ya da birbiriyle uyuşmuyorsa belge durur; yeri noktayla boş
 * bırakılmaz, kur tahmin edilmez.
 */
import { BadRequestException } from '@nestjs/common';
import { DEFAULT_CASE_INTEREST_DESCRIPTION } from '../../common/case-interest-type-source';
import { FX_CLAIM_FORM_OPTIONS, FX_CLAIM_FORMS, FX_RATE_TYPES, fxClaimSentence, legacyFxClaimSentence, type FxClaimForm, type FxRateType } from '../case/fx-claim/fx-claim';
import { toISO } from '../interest-engine/orchestration/claim-item-input';
import { toTry } from '../interest-engine/orchestration/fx-claim-conversion';
import { templateTotalsBucket } from './template-case-classification';

export const FX_OUTPUT_MISSING_CODE = 'DOVIZ_TALEP_BILGISI_EKSIK';
export const FX_OUTPUT_MISMATCH_CODE = 'DOVIZ_TALEP_BILGISI_CELISKILI';

export interface FxClaimOutput {
  form: FxClaimForm;
  formName: string;
  rateType: FxRateType;
  rateTypeName: string;
  /** Bir döviz biriminin Türk Lirası karşılığı. */
  rate: number;
  rateDay: string;
  rateSource: string;
  /** Talep toplamının Türk Lirası karşılığı. */
  tlEquivalent: number;
}

/** Takipte Türk Lirasına çevrilen talep biçimleri: takipten sonra döviz faizi değil TL faizi istenir. */
export const isConvertingForm = (form: unknown): form is 'TAKIP_TARIHI_KURU' | 'VADE_KURU' => form === 'TAKIP_TARIHI_KURU' || form === 'VADE_KURU';

export const isForeignCurrency = (currency: string | null | undefined): boolean => Boolean(currency) && currency !== 'TRY' && currency !== 'TL';

const RATE_TYPE_NAMES: Readonly<Record<FxRateType, string>> = { EFEKTIF_SATIS: 'efektif satış kuru', DOVIZ_SATIS: 'döviz satış kuru' };
const trDate = (iso: string): string => iso.split('-').reverse().join('.');
const trNumber = (value: number, min: number, max: number): string => value.toLocaleString('tr-TR', { minimumFractionDigits: min, maximumFractionDigits: max });
const mismatch = (message: string): BadRequestException => new BadRequestException({ code: FX_OUTPUT_MISMATCH_CODE, message: `Belge üretilmedi: ${message}` });

/** Kur ile karşılığın çelişkisi; iletisi tutar yazar. Mali izni olmayan kişiye `WITHOUT_AMOUNTS` söylenir (bkz. withoutHiddenFxAmounts). */
export class FxEquivalentMismatch extends BadRequestException {
  static readonly WITHOUT_AMOUNTS = 'Belge üretilmedi: kayıtlı Türk Lirası karşılığı kayıtlı kurla bulunan tutarla uyuşmuyor. Kuru ya da karşılığı düzeltin.';
  constructor(message: string) {
    super({ code: FX_OUTPUT_MISMATCH_CODE, message: `Belge üretilmedi: ${message}` });
  }
}

/**
 * <remarks>
 * Çağrıldığı yerler:
 * - assertFilingOutput() → takip talebi, ödeme / icra emri, /documents ödeme emri ve UYAP çıktılarının kapısı
 * </remarks>
 */
export function readFxClaimOutput(
  caseRecord: any,
  claims: { filingDate: string; totals: { total: number; currency: string }; claimItems: ReadonlyArray<{ type: string; amount: number }> },
  principalDueDates: ReadonlyArray<string | null>,
): FxClaimOutput | null {
  const { totals, filingDate } = claims;
  if (!isForeignCurrency(totals.currency)) return null;
  const form = FX_CLAIM_FORMS.find((value) => value === caseRecord.fxClaimForm);
  const rateType = FX_RATE_TYPES.find((value) => value === caseRecord.fxRateType);
  const rate = Number(caseRecord.fxRate ?? 0);
  const rateDay = toISO(caseRecord.exchangeDate);
  const rateSource = String(caseRecord.fxRateSource ?? '').trim();
  const tlEquivalent = Number(caseRecord.fxTlEquivalent ?? 0);
  const missing = [
    ...(form ? [] : ['talep biçimi']), ...(rateType ? [] : ['kur türü']), ...(rate > 0 ? [] : ['kur']), ...(rateDay ? [] : ['kur günü']),
    ...(rateSource ? [] : ['kurun kaynağı']), ...(tlEquivalent > 0 ? [] : ['Türk Lirası karşılığı']),
  ];
  if (!form || !rateType || !rateDay || missing.length > 0) {
    throw new BadRequestException({
      code: FX_OUTPUT_MISSING_CODE,
      message: `Belge üretilmedi: dövizli alacakta şu bilgiler kayıtlı değil: ${missing.join(', ')}. Dosyanın döviz talep bilgisini doldurun; Türk Lirası karşılığı yazılmayan takip iptal edilebilir.`,
      eksikler: missing,
    });
  }
  if (form === 'TAKIP_TARIHI_KURU' && rateDay !== filingDate) {
    throw mismatch(`takip tarihindeki kur seçilmiş ama kur günü (${trDate(rateDay)}) takip günü değil. Kur gününü, kuru ve karşılığı düzeltin.`);
  }
  if (form === 'VADE_KURU' && principalDueDates.some((day) => day !== rateDay)) {
    throw mismatch(`vade günündeki kur seçilmiş ama kur günü (${trDate(rateDay)}) bütün asıl alacakların vade günü değil. Vadeleri ya da talep biçimini düzeltin.`);
  }
  const expected = toTry(totals.total, rate);
  // Kalem kalem yuvarlanan karşılık kuruş farkı verebilir
  if (Math.abs(expected - tlEquivalent) > 0.01 * Math.max(1, claims.claimItems.length) + 1e-6) {
    const withInterest = claims.claimItems.some(({ type }) => templateTotalsBucket(type) === 'interest');
    throw new FxEquivalentMismatch(
      `kayıtlı Türk Lirası karşılığı (${trNumber(tlEquivalent, 2, 2)} TL) talep toplamının${withInterest ? ' (takip gününe kadar işlemiş faiz dahil)' : ''} kayıtlı kurla bulunan tutarı (${trNumber(expected, 2, 2)} TL) değil. Kuru ya da karşılığı düzeltin.`,
    );
  }
  return {
    form, formName: FX_CLAIM_FORM_OPTIONS.find((option) => option.kod === form)!.ad, rateType, rateTypeName: RATE_TYPE_NAMES[rateType], rate, rateDay, rateSource, tlEquivalent,
  };
}

/**
 * Belgede toplamın altına basılan satırlar; bütün biçimler aynı metni kullanır.
 *
 * <remarks>Çağrıldığı yerler: TemplateEngineService (metin, PDF, Word), TemplateService.getPaymentOrderTemplate().</remarks>
 */
export function fxClaimLines(fx: FxClaimOutput, currency: string): string[] {
  return [
    `Türk Lirası karşılığı: ${trNumber(fx.tlEquivalent, 2, 2)} TL`,
    `Kur: 1 ${currency} = ${trNumber(fx.rate, 4, 6)} TL (${trDate(fx.rateDay)} günlü ${fx.rateTypeName}; kaynak: ${fx.rateSource})`,
    `Talep biçimi: ${fx.formName}`,
  ];
}

/** Belgede yazılan kur ve karşılık: aynı değer her yerde aynı yazılır. */
export const fxRateLabel = (rate: number): string => `${trNumber(rate, 4, 6)} TL`;
export const fxRateTypeLabel = (type: unknown): string => RATE_TYPE_NAMES[type as FxRateType] ?? '';
export const fxClaimFormLabel = (form: unknown): string => FX_CLAIM_FORM_OPTIONS.find((option) => option.kod === form)?.ad ?? '';

/** Taslakta kur kaydı yoktur; karşılık uydurulmaz ve yeri boş bırakılmaz. */
export const DRAFT_FX_NOTICE = 'Taslakta Türk Lirası karşılığı yoktur; dosyaya kaydedilen kur bilgisiyle takip talebine yazılır.';

/**
 * Dövizli dosyanın ödeme cümlesi. Sistemin kendi yazdığı cümle, seçilen biçimden yeniden kurulur (biçim sonradan değişmiş
 * olabilir); avukatın yazdığı cümle aynen kalır.
 *
 * <remarks>Çağrıldığı yerler: filingInterestOf().</remarks>
 */
export function fxStatementOf(caseRecord: any, currency: string): string | null {
  if (!isForeignCurrency(currency)) return null;
  const stored = String(caseRecord.interestDescription ?? '').trim();
  const generated = [
    DEFAULT_CASE_INTEREST_DESCRIPTION,
    legacyFxClaimSentence(currency),
    ...FX_CLAIM_FORMS.flatMap((fxClaimForm) => [undefined, ...FX_RATE_TYPES].map((fxRateType) => fxClaimSentence({ currency, fxClaimForm, fxRateType }))),
  ];
  if (stored && !generated.includes(stored)) return stored;
  return caseRecord.fxClaimForm ? fxClaimSentence({ currency, fxClaimForm: caseRecord.fxClaimForm, fxRateType: caseRecord.fxRateType }) : null;
}
