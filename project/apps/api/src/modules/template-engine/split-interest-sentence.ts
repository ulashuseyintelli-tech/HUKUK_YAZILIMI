import { BadRequestException } from '@nestjs/common';
import { itemDemandsInterest, type InterestDemandItem } from './interest-rate-gate';
import { getClaimItemTypeLabel, isInterestClaimType, isPrincipalClaimType } from './template-case-classification';

/**
 * Faizli ve faizsiz kalemin ayrı hesabı ve ayrı cümlesi (owner kararı 27.12.2026, soru 53-A). SAF.
 *
 * Cümlenin SON METNİ onaylanmadı: `splitInterestSentenceApproved()` false kaldıkça karma dosyanın takip talebi ve UYAP çıktısı
 * üretilmez. YOLU AÇMAK: owner aşağıdaki metni onayladıktan sonra yalnız o işlev true döndürür. Program XML'i ve UDF tek faiz
 * bölümü taşıdığından karma dosyada onaydan sonra da kapalı kalır.
 */
export function splitInterestSentenceApproved(): boolean {
  return false;
}

export const MIXED_INTEREST_PENDING_CODE = 'KARMA_FAIZ_METNI_ONAY_BEKLIYOR';
export const MIXED_INTEREST_PENDING_MESSAGE =
  'Dosyada faiz istenen ve istenmeyen alacak kalemleri birlikte var. Bunları ayrı yazan talep cümlesi henüz onaylanmadığı için belge üretilmedi; faizsiz kaleme faiz istenmiş ya da faiz isteği düşmüş olmasın diye belge bekletilir.';

export function mixedInterestPendingError(): BadRequestException {
  return new BadRequestException({ code: MIXED_INTEREST_PENDING_CODE, message: MIXED_INTEREST_PENDING_MESSAGE });
}

export interface SplitInterestPart {
  readonly amount: number;
  /** Kalem türü adları, dosyadaki sırayla ve yinelenmeden. */
  readonly labels: readonly string[];
}

export interface SplitInterestDemand {
  readonly withInterest: SplitInterestPart;
  readonly withoutInterest: SplitInterestPart;
}

const part = (items: ReadonlyArray<InterestDemandItem & { readonly amount: number }>): SplitInterestPart => ({
  amount: Math.round(items.reduce((sum, item) => sum + item.amount * 100, 0)) / 100,
  labels: [...new Set(items.map((item) => getClaimItemTypeLabel(item.type)))],
});

/**
 * Karma dosyanın ayrı hesabı; karma değilse null. Karma: bir kalem faiz isterken başka bir kalem istemiyor ya da faizi asıl alacak
 * dışında bir kalem istiyor ("asıl alacağa işleyecek" cümlesi ikisini de yanlış anlatır). İşlemiş faiz tutarı kendi başına karma
 * saymaz: ona yeniden faiz istenmez, ayrı hesapta faizsiz kısımda kalır.
 */
/// <remarks>
/// Çağrıldığı yerler:
/// - TemplateEngineService.getCaseData()
/// </remarks>
export function splitInterestDemand(items: ReadonlyArray<InterestDemandItem & { readonly amount: number }>): SplitInterestDemand | null {
  const demanding = items.filter(itemDemandsInterest);
  const others = items.filter((item) => !itemDemandsInterest(item));
  if (demanding.length === 0) return null;
  const mixed = others.some((item) => !isInterestClaimType(item.type)) || demanding.some((item) => !isPrincipalClaimType(item.type));
  return mixed ? { withInterest: part(demanding), withoutInterest: part(others) } : null;
}

/** Karma dosyada takip talebinin faiz isteyeceği tutarın dağılımı; UYAP satırlarıyla karşılaştırılır (soru 23-A + 53-A). */
export interface SplitInterestAmounts {
  readonly principal: number;
  readonly side: number;
}

/// <remarks>
/// Çağrıldığı yerler:
/// - TemplateEngineService.getCaseData()
/// </remarks>
export function splitInterestAmounts(items: ReadonlyArray<InterestDemandItem & { readonly amount: number }>): SplitInterestAmounts {
  const demanding = items.filter(itemDemandsInterest);
  return { principal: part(demanding.filter((item) => isPrincipalClaimType(item.type))).amount, side: part(demanding.filter((item) => !isPrincipalClaimType(item.type))).amount };
}

/** Takip talebinin tek cümlesini faizli ve faizsiz kısım ayrı görünecek biçimde yazar; cümlenin geri kalanı (saklı haklar, TBK 100) aynen kalır. */
export function withSplitInterestSentence(text: string, split: SplitInterestDemand, money: (amount: number) => string): string {
  return text.replace(
    /icra gideri, vek\.ücr\.(, %10 çek tazminatı)? ve (takip|vade) tarihinden itibaren asıl alacağa işleyecek (.*?) ?faizi ile tahsili(.*?) talebidir\./g,
    (_match, penalty: string | undefined, start: string, rate: string, more: string) => {
      const costs = penalty ? 'icra gideri, vek.ücr. ve %10 çek tazminatı ile' : 'icra gideri ve vek.ücr. ile';
      const rest =
        split.withoutInterest.amount > 0
          ? ` Kalan ${money(split.withoutInterest.amount)} (${split.withoutInterest.labels.join(', ')}) için faiz istenmemektedir.`
          : '';
      return (
        `${costs} tahsili${more}; yalnız ${money(split.withInterest.amount)} tutarındaki kısmına (${split.withInterest.labels.join(', ')}) ` +
        `${start} tarihinden itibaren ${rate} faiz işletilmesi talebidir.${rest}`
      );
    },
  );
}
