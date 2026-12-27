import { BadRequestException } from '@nestjs/common';
import { ClaimItemType } from './dto/claim-item.dto';

/**
 * Masraf / yan alacağın günü ve dayanağı. Gün `ClaimItem.issueDate`, dayanak `ClaimItem.metadata.issueDateSource` alanında
 * durur. Hesap motoru günü `orchestration/fee-buckets.ts feeDayOf` ile okur; gün yoksa eski tarihli ödemede hesap durur.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ClaimItemService.updateFromUser() → PUT /claim-items/:id
 * - OfficeApprovalDomainSyncService.applyClaimItemUpdateOrDelete() → onaylanan değişikliğin yazımı
 * </remarks>
 */
const TYPES_WITHOUT_FEE_DAY: ReadonlySet<string> = new Set([
  ClaimItemType.PRINCIPAL,
  ClaimItemType.INTEREST,
  ClaimItemType.PRE_INTEREST,
  ClaimItemType.POST_INTEREST,
]);

/** Günü ve dayanağı denetler, yamada kanonik biçime çevirir. Alanlar yamada yoksa hiçbir şey yapmaz. */
export function normalizeFeeDay(patch: Record<string, unknown>, itemType: unknown, today: string): void {
  if (!('issueDate' in patch) && !('issueDateSource' in patch)) return;
  if (TYPES_WITHOUT_FEE_DAY.has(String(itemType))) {
    throw new BadRequestException('Kalemin günü yalnız masraf ve yan alacak kalemlerinde yazılır.');
  }
  const day = typeof patch.issueDate === 'string' ? patch.issueDate.slice(0, 10) : '';
  if (!day) throw new BadRequestException('Masraf ya da yan alacağın günü yazılmalıdır.');
  if (day > today) throw new BadRequestException('Masraf ya da yan alacağın günü bugünden sonra olamaz.');
  const source = typeof patch.issueDateSource === 'string' ? patch.issueDateSource.trim() : '';
  if (source.length < 3 || source.length > 300) {
    throw new BadRequestException('Günün dayanağı (makbuz, karar ya da belge) 3 ile 300 karakter arasında yazılmalıdır.');
  }
  patch.issueDate = day;
  patch.issueDateSource = source;
}

export const issueDateSourceOf = (metadata: unknown): string | null => {
  const value = (metadata as Record<string, unknown> | null | undefined)?.issueDateSource;
  return typeof value === 'string' ? value : null;
};
