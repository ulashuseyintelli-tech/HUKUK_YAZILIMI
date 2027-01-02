/**
 * Merkezî faiz oranı bulunamadığında kullanılan TEK hata (owner kararı 25.12.2026: "Oran bulunamazsa belge üretimini
 * güvenli şekilde durdur"). Tahmini / varsayılan oran üretilmez; ileti ne yapılacağını söyler.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - RateProviderService.requireRateOnDate() / requireRatesForPeriod()
 * - template-engine/template-interest-info.ts → belge üretimi (Word, PDF, metin, XML, UDF)
 * - InterestEngineService.previewCalculation() → form ön izlemesi
 * - ExpenseRequestService → otomatik masraf matrahı
 * - stopWithoutRate() → takip belgeleri ve UYAP çıktıları
 * - CaseBalanceService (döviz alacağının tanı iletisi), report-interest.ts
 * </remarks>
 */
import { HttpException, HttpStatus } from '@nestjs/common';
import { InterestTypeCode } from '../types/domain.types';
import { unsupportedInterestReason } from '../supported-types/interest-type-catalog';

export type InterestRateUnavailableReason =
  /** O gün için bu türde doğrulanmış satır yok. */
  | 'RATE_NOT_FOUND'
  /** Kiracının büro kaydı yok (oranlar büroya bağlıdır). */
  | 'OFFICE_NOT_FOUND'
  /** Oran kaynağı okunamadı (veritabanı hatası). */
  | 'SOURCE_UNREADABLE'
  | 'UNSUPPORTED_CURRENCY'
  | 'UNSUPPORTED_INTEREST_TYPE'
  | 'FIXED_RATE_REQUIRED'
  /** Kalemin faiz ayarı tek anlamlı çözülemedi. */
  | 'INTEREST_UNRESOLVED'
  | 'INVALID_DATE';

export const INTEREST_RATE_UNAVAILABLE_CODE = 'INTEREST_RATE_UNAVAILABLE';

/** Türkçe tür adları (oran içermez; oran yalnız `rate_schedule`'dadır). */
export const INTEREST_TYPE_NAMES: Readonly<Record<InterestTypeCode, string>> = {
  [InterestTypeCode.LEGAL_3095]: 'yasal faiz (3095 s.K. m.1)',
  [InterestTypeCode.COMMERCIAL_AVANS_3095_2_2]: 'ticari temerrüt faizi (TCMB avans, 3095 s.K. m.2/2)',
  [InterestTypeCode.COMMERCIAL_FIXED]: 'sabit oranlı ticari faiz',
  [InterestTypeCode.TTK_1530]: 'TTK m.1530 geç ödeme faizi',
  [InterestTypeCode.CONTRACTUAL]: 'sözleşme faizi',
  [InterestTypeCode.MEVDUAT_TL_BANKALARCA]: 'bankalarca uygulanan en yüksek TL mevduat faizi',
  [InterestTypeCode.MEVDUAT_USD_BANKALARCA]: 'bankalarca uygulanan en yüksek USD mevduat faizi',
  [InterestTypeCode.MEVDUAT_EUR_BANKALARCA]: 'bankalarca uygulanan en yüksek EUR mevduat faizi',
  [InterestTypeCode.MEVDUAT_TL_KAMU]: 'kamu bankalarınca uygulanan en yüksek TL mevduat faizi',
  [InterestTypeCode.MEVDUAT_USD_KAMU]: 'kamu bankalarınca uygulanan en yüksek USD mevduat faizi',
  [InterestTypeCode.MEVDUAT_EUR_KAMU]: 'kamu bankalarınca uygulanan en yüksek EUR mevduat faizi',
};

/** Oran tablosuna satırı eklenmeyen (hesaplanmayan) tür; tek liste: supported-types/interest-type-catalog. */
export const isUnsupportedDepositRate = (interestType?: string | null): boolean => !!interestType && unsupportedInterestReason(interestType) != null;

/** Oranı eksik türde ne yapılacağı; yapılamayacak iş önerilmez. */
export const missingRateAdvice = (interestType?: string | null): string =>
  isUnsupportedDepositRate(interestType)
    ? `Bu faiz türü şu anda desteklenmiyor: ${unsupportedInterestReason(interestType!)}`
    : 'Oranı büronun mali yetki sahibi, resmî kaynak belgesiyle onaylamalıdır (Ayarlar > Faiz Oranları); sonra yeniden deneyin.';

export interface InterestRateUnavailableContext {
  interestType?: InterestTypeCode | null;
  /** ISO gün. */
  date?: string | null;
  currency?: string | null;
  /** Kayıtta duran, tanınmayan ham tür. */
  rawInterestType?: string | null;
}

const trDate = (iso?: string | null): string => (iso ? iso.split('-').reverse().join('.') : 'belirtilen gün');

function explain(reason: InterestRateUnavailableReason, ctx: InterestRateUnavailableContext): string {
  const type = ctx.interestType ? INTEREST_TYPE_NAMES[ctx.interestType] : 'faiz';
  switch (reason) {
    case 'RATE_NOT_FOUND':
      return `${trDate(ctx.date)} günü için ${type} oranı büronun oran tablosunda doğrulanmış olarak yok. ${missingRateAdvice(ctx.interestType)}`;
    case 'OFFICE_NOT_FOUND':
      return 'Faiz oranları büroya bağlıdır; hesabınızın büro kaydı bulunamadı. Büro kaydı için sistem yöneticinize başvurun, sonra yeniden deneyin.';
    case 'SOURCE_UNREADABLE':
      return 'Faiz oranı tablosu şu anda okunamıyor. Biraz sonra yeniden deneyin; sürerse sistem yöneticinize başvurun.';
    case 'UNSUPPORTED_CURRENCY':
      return ctx.currency === 'TRY'
        ? `TL alacağına ${type} uygulanmaz. Alacak kaleminde TL alacağına uygun bir faiz türü seçin.`
        : `${ctx.currency ?? 'Bu'} alacağı için ${type} oranı tanımlı değil; TL oranı dövize uygulanmaz. Sözleşmede ya da ilamda yazılı yıllık oran varsa alacak kaleminde "Akdi Faiz (Sözleşme)" seçip oranı yazın ve dayanağını (sözleşme maddesi ya da ilam) oran çizelgesine ekleyin. Döviz mevduat faizi alacak formundan henüz seçilemiyor.`;
    case 'UNSUPPORTED_INTEREST_TYPE':
      return `Seçilen faiz türü (${ctx.rawInterestType || 'boş'}) için oran kaynağı tanımlı değil. Alacak kaleminde desteklenen bir faiz türü seçin.`;
    case 'FIXED_RATE_REQUIRED':
      return `Alacak kaleminde ${type} seçilmiş ama oran yazılmamış. Sözleşmedeki ya da ilamdaki yıllık oranı kaleme yazın.`;
    case 'INTEREST_UNRESOLVED':
      return 'Asıl alacağın faiz ayarı tek anlamlı çözülemiyor. Alacak kaleminde faiz türünü seçin ya da "faiz istenmiyor" olarak işaretleyin.';
    case 'INVALID_DATE':
      return 'Takip tarihi geçerli bir gün değil; faiz oranı takip tarihine göre bulunur. Takip tarihini düzeltin.';
  }
}

export class InterestRateUnavailableError extends Error {
  constructor(
    readonly reason: InterestRateUnavailableReason,
    readonly context: InterestRateUnavailableContext = {},
  ) {
    super(explain(reason, context));
    this.name = 'InterestRateUnavailableError';
  }

  /** İstemciye dönen tek biçim. `prefix`: neyin yapılmadığı ("Belge üretilmedi"). */
  toHttp(prefix: string): HttpException {
    return new HttpException(
      {
        code: INTEREST_RATE_UNAVAILABLE_CODE,
        reason: this.reason,
        message: `${prefix}: ${this.message}`,
        ...(this.context.interestType ? { interestType: this.context.interestType } : {}),
        ...(this.context.date ? { date: this.context.date } : {}),
      },
      HttpStatus.BAD_REQUEST,
    );
  }
}

/**
 * Belge ya da UYAP çıktısı üretimi: faiz çözülemiyorsa istemciye dönen 400 (`INTEREST_RATE_UNAVAILABLE`).
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - TemplateEngineService.getCaseData() / resolveDraftInterest() → takip belgeleri ve taslaklar
 * - requireFilingInterest() → iki UYAP çıktısı
 * </remarks>
 */
export async function stopWithoutRate<T>(resolve: () => Promise<T>): Promise<T> {
  try {
    return await resolve();
  } catch (error) {
    if (error instanceof InterestRateUnavailableError) throw error.toHttp('Belge üretilmedi');
    throw error;
  }
}
