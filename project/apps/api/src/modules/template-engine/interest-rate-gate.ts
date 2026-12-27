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

/**
 * Takip faizi isteniyor mu? Takip talebi faizi asıl alacağa ister: asıl alacaklardan biri kayıtlı olarak "faiz işlemez" değilse
 * istenir. "Belirlenmedi" istenmiyor sayılmaz; faiz işleyen yan kalem de faiz isteğidir.
 */
export function isInterestDemanded(items: ReadonlyArray<{ readonly type: string; readonly interestAccrualStatus?: string | null }>): boolean {
  return items.some((item) => item.interestAccrualStatus === 'ACCRUES' || (isPrincipalClaimType(item.type) && item.interestAccrualStatus !== 'NO_INTEREST'));
}

/** Belge bu biçimde faiz oranı basar mı? XML / UDF her belge türünde basar; ödeme / icra emri metni ve kambiyo talebinin metin biçimi basmaz. */
export function printsInterestRate(kind: ProceedingKind, documentType: CaseDocumentType, format: DocumentFormat): boolean {
  if (format === 'XML' || format === 'UDF') return true;
  return documentType === 'takip-talebi' && !(format === 'TEXT' && isKambiyoKind(kind));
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
