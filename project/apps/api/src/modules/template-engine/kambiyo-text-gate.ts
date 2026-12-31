import { BadRequestException } from '@nestjs/common';
import { checkDrawerIndex, checkDrawnByAnother, type CheckDrawerRow } from './document-party';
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

interface PenaltyDebtorRow extends CheckDrawerRow { readonly debtorId: string; readonly role: string; readonly avalForDebtorId?: string | null }
interface PenaltyCheck { readonly drawerName?: string | null; readonly drawerIdentity?: string | null; readonly isBounced?: boolean | null }

/**
 * Tazminat istenen dosyada ondan sorumlu olmayan bir borçlu da takip ediliyor mu? Sorumlu olan yalnız çeki düzenleyen ile onun lehine aval
 * verendir; ciranta, kefil, müşterek borçlu, lehdar ve düzenleyen olduğu belirlenemeyen borçlu değildir. Düzenleyen önce çekteki kayıttan,
 * o belirlemiyorsa "keşideci" rolünden (tek borçluda "asıl borçlu" da) okunur; çekte açıkça başka kişi yazılıysa rol yetmez. Birden çok
 * çekte borçlu hepsinden sorumlu olmalıdır.
 */
/// <remarks>Çağrıldığı yerler: TemplateEngineService.getCaseData() ve resolveDraftInterest(), DocumentTemplateService.generateDocument().</remarks>
export function needsPenaltyNote(items: ReadonlyArray<{ readonly type: string }>, debtors: readonly PenaltyDebtorRow[], checks: readonly PenaltyCheck[] = []): boolean {
  if (!hasCheckPenaltyItem(items)) return false;
  const byRole = debtors.filter(({ role }) => role === 'KESIDECI' || (debtors.length === 1 && role === 'ASIL_BORCLU'));
  const bounced = checks.filter(({ isBounced }) => isBounced);
  const penalised: readonly PenaltyCheck[] = bounced.length > 0 ? bounced : checks.length > 0 ? checks : [{}];
  return penalised.some((check) => {
    const index = checkDrawerIndex(debtors, check);
    const drawers = new Set((index === null ? byRole.filter(({ debtor }) => !checkDrawnByAnother(debtor, check)) : [debtors[index]]).map(({ debtorId }) => debtorId));
    return debtors.some(({ debtorId, role, avalForDebtorId }) => !drawers.has(debtorId) && !(role === 'AVAL' && avalForDebtorId && drawers.has(avalForDebtorId)));
  });
}

/** Çek tazminatının sorumlusunu yazamayan UYAP biçimi. */
/// <remarks>Çağrıldığı yerler: TemplateEngineService.getCaseData() ve resolveDraftInterest().</remarks>
export const penaltyUyapFormatError = (): BadRequestException =>
  new BadRequestException({ code: 'CEK_TAZMINATI_UYAP_BICIMI_YOK', message: 'Çek tazminatı yalnız keşideci ile onun avalistinden istenebilir; bu biçim borçlular arasındaki ayrımı yazamıyor, belge üretilmedi. Metin, PDF ya da Word biçimini alın; çekteki keşideci ile borçlu kaydının aynı kişiyi gösterdiğini de kontrol edin.' });
