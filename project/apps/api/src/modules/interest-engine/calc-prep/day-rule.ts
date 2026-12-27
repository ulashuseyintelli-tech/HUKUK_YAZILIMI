/**
 * Faiz gün kuralı — TEK yer. Hesap motoru, ön izleme, anaparasız kalem ve ödeme sonrası devam hesabı buradan okur.
 *
 * - Gün sayısı takvimdeki GERÇEK gündür, yıl 365 gündür (artık yılda da; 29 Şubat bir gün sayılır, bölen değişmez).
 * - Başlangıç günü sayılır; bitiş günü ve ödeme günü sayılmaz: [başlangıç, bitiş).
 * - Oran değişim günü YENİ orana aittir; takip günü takip sonrası döneme aittir.
 *
 * Dayanak (yıl 365 gün): Yargıtay 12. HD 2007/23727 E. – 2008/2129 K.; 8. HD 2013/17353 E. – 2014/6627 K.
 *
 * <remarks>Çağrıldığı yerler: assembleClaimBuckets(), resolvePrincipalFreeInterestBucket(), CaseBalanceService,
 * InterestEngineService.previewCalculation(), generateTimeline().</remarks>
 */
import { SameDayPaymentRule } from '../types/common.types';

export const INTEREST_DAY_RULE = {
  dayCountBasis: 365,
  sameDayPaymentRule: SameDayPaymentRule.START_OF_DAY,
} as const;
