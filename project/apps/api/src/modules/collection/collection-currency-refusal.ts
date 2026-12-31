export const COLLECTION_CURRENCY_MISMATCH = 'COLLECTION_CURRENCY_MISMATCH';

export interface CollectionCurrencyRefusal {
  code: typeof COLLECTION_CURRENCY_MISMATCH;
  message: string;
  collectionCurrency: string;
  caseCurrency: string;
  allocationCurrencies?: string[];
}

const LIRA_ON_FX_CASE = 'Türk Lirası ödeme yalnız "Fiilî ödeme günündeki kur" ile istenen döviz alacağında kaydedilir.';

/** S7-A: fiilî ödeme günü kuruyla istenen döviz alacağına, para birimi açıkça yazılmış Türk Lirası ödeme mi? */
export const isLiraPaymentOnFxCase = (input: { collectionCurrency?: string | null; caseCurrency?: string | null; fxClaimForm?: string | null }): boolean =>
  input.collectionCurrency === 'TRY' && (input.caseCurrency || 'TRY') !== 'TRY' && input.fxClaimForm === 'FIILI_ODEME_KURU';

/**
 * RCV-COL-CURRENCY-BOUNDARY-01 — ödeme, dosya ve etkin alacak kalemleri tek para birimindeyse null; değilse ret nedeni.
 * Kur tahmin edilmez, tutar çevrilmez. Yazılmayan para birimi TRY sayılır (kayıt yolunun kuralı); döviz dosyasında açıkça yazılmalıdır.
 * S7-A istisnası: fiilî ödeme günü kuruyla istenen döviz alacağına Türk Lirası ödeme kabul edilir, kuru yazılana kadar bekletilir.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - CollectionService.create() → dosya denetiminde ve dosya kilidi altında kalemlerle
 * - CasePaymentPreviewService.preview() → aynı neden kayıttan önce gösterilir
 * </remarks>
 */
export function collectionCurrencyRefusal(input: {
  collectionCurrency?: string | null;
  caseCurrency?: string | null;
  itemCurrencies?: ReadonlyArray<string | null | undefined>;
  fxClaimForm?: string | null;
}): CollectionCurrencyRefusal | null {
  const collectionCurrency = String(input.collectionCurrency || 'TRY');
  const caseCurrency = String(input.caseCurrency || 'TRY');
  if (collectionCurrency !== caseCurrency && !isLiraPaymentOnFxCase(input)) {
    return {
      code: COLLECTION_CURRENCY_MISMATCH,
      message:
        `Dosyanın para birimi ${caseCurrency}, ödemenin para birimi ${collectionCurrency}. ` +
        'Dosyadan farklı para birimindeki ödeme şu an kaydedilemiyor; ödeme kaydedilmedi.' +
        (collectionCurrency === 'TRY'
          ? ` Tutarı kendiniz dövize çevirip yazmayın. ${input.collectionCurrency ? LIRA_ON_FX_CASE : 'Ödemenin para birimini açıkça seçin.'}`
          : ''),
      collectionCurrency,
      caseCurrency,
    };
  }
  const allocationCurrencies = Array.from(new Set((input.itemCurrencies ?? []).map((c) => String(c || 'TRY')))).sort();
  const others = allocationCurrencies.filter((c) => c !== caseCurrency);
  if (others.length === 0) return null;
  return {
    code: COLLECTION_CURRENCY_MISMATCH,
    message:
      `Dosyanın para birimi ${caseCurrency}, ama etkin alacak kalemlerinden bazıları ${others.join(', ')}. ` +
      'Kalemlerin para birimi dosyayla aynı olmadan ödeme borca sayılamaz; ödeme kaydedilmedi.',
    collectionCurrency,
    caseCurrency,
    allocationCurrencies,
  };
}
