import { BadRequestException } from '@nestjs/common';

/**
 * S25 — komisyonun hukuki dayanağı. SAF.
 *
 * - KAMBIYO_SENEDI: çek ya da senede dayanan komisyon (TTK m.810/1-d, m.725/1-d); senet bedelinin binde üçüyle sınırlıdır.
 * - DIGER: banka, havale ve benzeri işlem komisyonu; binde üç sınırına girmez.
 * - null: bilinmiyor. Eski kayıtta tür, kalemin adından anlaşılmaya devam eder.
 */
export enum CommissionBasis {
  KAMBIYO_SENEDI = 'KAMBIYO_SENEDI',
  DIGER = 'DIGER',
}

/** Dayanak yalnız masraf türündeki (EXPENSE) kalemde bulunur; veritabanı kısıtıyla aynı kural. Çağrıldığı yerler: ClaimItemService, OfficeApprovalDomainSyncService, buildClaimItemData(), CaseService.assertDueCreationAdmission() */
export function assertCommissionBasisMatchesItemType(itemType: unknown, commissionBasis: unknown): void {
  if (commissionBasis === null || commissionBasis === undefined || itemType === 'EXPENSE') return;
  throw new BadRequestException({ code: 'COMMISSION_BASIS_ITEM_TYPE_MISMATCH', message: 'Komisyon dayanağı yalnız komisyon ya da masraf kaleminde yazılabilir.' });
}
