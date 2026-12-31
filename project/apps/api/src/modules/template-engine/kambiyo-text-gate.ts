import { BadRequestException } from '@nestjs/common';
import { CLIENT_PENALTY_TYPES } from './template-case-classification';

/**
 * Çek tazminatı belgede yalnız alacak kalemi olarak istenir; istenmemişse hiç anılmaz. Tazminattan yalnız çeki düzenleyen ile onun
 * avalisti sorumludur (TTK m. 783/3, m. 810). SAF.
 */

export const CHECK_PENALTY_MISSING_CODE = 'CEK_TAZMINATI_KALEMI_YOK';

export const hasCheckPenaltyItem = (items: ReadonlyArray<{ readonly type: string }>): boolean => items.some((item) => CLIENT_PENALTY_TYPES.has(String(item.type).toUpperCase()));

/**
 * Dosyasız taslakta kullanıcının istediği tazminat hesaplanamadıysa metin durur: isteğin düştüğü gizlenmez (PDF ve Word aynı nedeni
 * belgenin üstüne yazar). Tazminat istenmemişse engel yoktur.
 */
/// <remarks>
/// Çağrıldığı yerler:
///  - TemplateEngineService.resolveDraftInterest() (dosyasız çek taslağının metni)
/// </remarks>
export function assertDraftPenaltyWritten(items: ReadonlyArray<{ readonly type: string }>, draftNotice?: string): void {
  if (!draftNotice || hasCheckPenaltyItem(items)) return;
  throw new BadRequestException({ code: CHECK_PENALTY_MISSING_CODE, message: `İstenen çek tazminatı taslağa yazılamadığı için metin üretilmedi. ${draftNotice}` });
}

/** Tazminat istenen dosyada ondan sorumlu olmayan bir borçlu (ciranta ya da keşideci dışındaki kişinin avalisti) da takip ediliyor mu? */
/// <remarks>Çağrıldığı yerler: TemplateEngineService.getCaseData().</remarks>
export function needsPenaltyNote(items: ReadonlyArray<{ readonly type: string }>, debtors: ReadonlyArray<{ readonly debtorId: string; readonly role: string; readonly avalForDebtorId?: string | null }>): boolean {
  if (!hasCheckPenaltyItem(items)) return false;
  const drawers = new Set(debtors.filter(({ role }) => role === 'KESIDECI').map(({ debtorId }) => debtorId));
  const liable = new Set(debtors.filter((row) => row.role === 'KESIDECI' || (row.role === 'AVAL' && row.avalForDebtorId && drawers.has(row.avalForDebtorId))).map(({ debtorId }) => debtorId));
  return debtors.some(({ role, debtorId }) => ['CIRANTA', 'AVAL'].includes(role) && !liable.has(debtorId));
}
