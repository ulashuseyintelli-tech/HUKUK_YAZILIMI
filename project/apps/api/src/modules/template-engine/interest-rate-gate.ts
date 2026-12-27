import { BadRequestException } from '@nestjs/common';
import type { CaseDocumentType } from './case-document-requirements';
import { isKambiyoKind, isPrincipalClaimType, type ProceedingKind } from './template-case-classification';

/**
 * Faiz oranı basan takip belgesi, oran doğrulanana kadar üretilmez; faiz istenmeyen dosyanın belgesi faiz cümlesi olmadan çıkar
 * (owner kararı 27.12.2026, soru 6-A). SAF kurallar; oranın kaynağı ve yolun açılışı yalnız `verified-interest-rate.ts`.
 */
export const INTEREST_RATE_UNVERIFIED_CODE = 'FAIZ_ORANI_DOGRULANMADI';
export const INTEREST_RATE_UNVERIFIED_MESSAGE =
  'Bu belgeye yazılacak faiz oranı henüz doğrulanmadığı için belge üretilmedi. Doğrulanmış oranlar yüklendiğinde belge yeniden alınabilir. Faiz istenmeyen dosyaların belgesi alınabilir.';

export type DocumentFormat = 'TEXT' | 'PDF' | 'DOCX' | 'UDF' | 'XML';

export function interestRateUnverifiedError(): BadRequestException {
  return new BadRequestException({ code: INTEREST_RATE_UNVERIFIED_CODE, message: INTEREST_RATE_UNVERIFIED_MESSAGE });
}

/** "Faiz işler" beyanı ikinci kişinin onayını beklerken belge sessizce faizsiz çıkmaz. */
export const INTEREST_DECLARATION_PENDING_CODE = 'FAIZ_BEYANI_ONAY_BEKLIYOR';
export const INTEREST_DECLARATION_PENDING_MESSAGE =
  'Dosyada bir alacak kalemi için verilen "faiz işler" beyanı ya da seçilen faiz türü onay bekliyor. Onay sonuçlanmadan üretilecek belge faizsiz çıkacağı için belge üretilmedi.';

export function interestDeclarationPendingError(): BadRequestException {
  return new BadRequestException({ code: INTEREST_DECLARATION_PENDING_CODE, message: INTEREST_DECLARATION_PENDING_MESSAGE });
}

/** Kalemin HAM kaydı: varsayılan faiz türü konmuş belge verisi buraya verilmez. */
export interface InterestDemandItem {
  readonly type: string;
  readonly interestAccrualStatus?: string | null;
  readonly interestType?: string | null;
  readonly interestTypeCode?: string | null;
}

/**
 * Kalem faiz istiyor mu? "Faiz işlemez" kayıtlı kalem istemez. Ötekilerde "faiz işler" kaydı, seçilmiş faiz türü ya da kalemin
 * asıl alacak olması faiz isteğidir: "belirlenmedi" istenmiyor sayılmaz. Türü de seçilmemiş belirsiz yan kalem istemez.
 */
function itemDemandsInterest(item: InterestDemandItem): boolean {
  if (item.interestAccrualStatus === 'NO_INTEREST') return false;
  return item.interestAccrualStatus === 'ACCRUES' || Boolean(item.interestType || item.interestTypeCode) || isPrincipalClaimType(item.type);
}

export function isInterestDemanded(items: readonly InterestDemandItem[]): boolean {
  return items.some(itemDemandsInterest);
}

/**
 * Faiz istenen kalem ile "faiz işlemez" kayıtlı kalem birlikte mi? Kambiyo metni oran basmaz ama toplam tutar için faiz ister;
 * karma dosyada bu cümle yanlıştır ve belge üretilmez.
 */
export function hasMixedInterestDemand(items: readonly InterestDemandItem[]): boolean {
  return isInterestDemanded(items) && items.some((item) => item.interestAccrualStatus === 'NO_INTEREST');
}

/** Belge faiz isteği (cümle ya da faiz bölümü) taşır mı? Ödeme / icra emrinin metin biçimleri taşımaz. */
export function printsInterestDemand(documentType: CaseDocumentType, format: DocumentFormat): boolean {
  return documentType === 'takip-talebi' || format === 'XML' || format === 'UDF';
}

/** Belge bu biçimde faiz oranı basar mı? XML / UDF her belge türünde basar; ödeme / icra emri metni ve kambiyo talebinin metin biçimi basmaz. */
export function printsInterestRate(kind: ProceedingKind, documentType: CaseDocumentType, format: DocumentFormat): boolean {
  return printsInterestDemand(documentType, format) && !(format === 'TEXT' && isKambiyoKind(kind));
}

/** Faiz istenmeyen dosyada takip talebi cümlesinden yalnız faiz isteği çıkar; kalan metin aynen kalır. */
export function withoutInterestDemand(text: string): string {
  return text
    .replace(
      /icra gideri, vek\.ücr\.(, %10 çek tazminatı)? ve (?:takip|vade) tarihinden itibaren asıl alacağa işleyecek .*?faizi ile tahsili/g,
      (_match, penalty?: string) => (penalty ? 'icra gideri, vek.ücr. ve %10 çek tazminatı ile tahsili' : 'icra gideri ve vek.ücr. ile tahsili'),
    )
    .replace(/\(Fazlaya dair ve faiz oranlarındaki artıştan doğan talep hakkımız saklıdır\)/g, '(Fazlaya dair talep hakkımız saklıdır)');
}
