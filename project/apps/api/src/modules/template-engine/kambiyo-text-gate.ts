import { BadRequestException } from '@nestjs/common';
import { checkDrawerIndex, checkDrawnByAnother, drawerNumberMatches, type CheckDrawerRow } from './document-party';
import { CLIENT_PENALTY_TYPES } from './template-case-classification';

/**
 * Çek tazminatı belgede yalnız alacak kalemi olarak istenir; istenmemişse hiç anılmaz. Tazminattan yalnız çeki düzenleyen ile onun
 * avalisti sorumludur (TTK m. 783/3, m. 810). SAF.
 */

export const CHECK_PENALTY_MISSING_CODE = 'CEK_TAZMINATI_KALEMI_YOK';

export const hasCheckPenaltyItem = (items: ReadonlyArray<{ readonly type: string }>): boolean => items.some((item) => CLIENT_PENALTY_TYPES.has(String(item.type).toUpperCase()));

/**
 * Dosyasız taslakta kullanıcının istediği tazminat hesaplanamadıysa metin durur: isteğin düştüğü gizlenmez (PDF, Word, XML ve UDF
 * aynı nedeni belgeye yazar). Tazminat istenmemişse engel yoktur.
 */
/// <remarks>
/// Çağrıldığı yerler:
///  - TemplateEngineService.resolveDraftInterest() (dosyasız çek taslağının metni)
/// </remarks>
export function assertDraftPenaltyWritten(items: ReadonlyArray<{ readonly type: string }>, draftNotice?: string): void {
  if (!draftNotice || hasCheckPenaltyItem(items)) return;
  throw new BadRequestException({ code: CHECK_PENALTY_MISSING_CODE, message: `İstenen çek tazminatı taslağa yazılamadığı için metin üretilmedi. ${draftNotice}` });
}

interface PenaltyDebtorRow extends CheckDrawerRow { readonly debtorId: string; readonly createdAt?: Date | null; readonly role: string; readonly avalForDebtorId?: string | null }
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
  return penalisedChecks(checks).some((check) => unliableDebtors(debtors, penaltyDrawersOf(debtors, check)).length > 0);
}

/**
 * Tazminattan sorumlu tutulan borçlular (kimlikle, tazminatı istenen çek başına, yinelenmeden) ve hiçbir çekten sorumlu olmayanlar.
 * Tazminat istenmiyorsa null. Sorumlu olmayan borçlunun eklenmesi ya da çıkması ilk listeyi değiştirmez.
 * `possible`: sorumluluğu kayıttaki eksik bilgi yüzünden kesin olmayanlar. Düzenleyeni belirlenemeyen ya da birden çok kişi görünen çekte
 * keşideci / asıl borçlu ile avalisti; hiçbiri karşılıksız işaretli olmayan, sorumluları farklı çeklerde herkes. `unlinked`: kimin lehine
 * verdiği yazılmamış avalistler.
 */
/// <remarks>Çağrıldığı yerler: TemplateEngineService.getCaseData() (takip talebi ile emrin karşılaştırılması).</remarks>
export function penaltyLiability<T extends PenaltyDebtorRow>(items: ReadonlyArray<{ readonly type: string }>, debtors: readonly T[], checks: readonly PenaltyCheck[] = []): { liable: string[][]; unliable: T[]; possible: string[]; unlinked: string[] } | null {
  if (!hasCheckPenaltyItem(items)) return null;
  const withDrawers = (drawers: readonly PenaltyDebtorRow[]) => {
    const free = new Set(unliableDebtors(debtors, drawers).map(({ debtorId }) => debtorId));
    return debtors.filter(({ debtorId }) => !free.has(debtorId)).map(({ debtorId }) => debtorId).sort();
  };
  const penalised = penalisedChecks(checks);
  const perCheck = penalised.map((check) => withDrawers(penaltyDrawersOf(debtors, check)));
  const liable = [...new Set(perCheck.map((ids) => ids.join('|')))].sort().map((ids) => ids.split('|').filter(Boolean));
  const unmarked = liable.length > 1 && !checks.some(({ isBounced }) => isBounced);
  const possible = penalised.flatMap((check, index) => {
    const drawers = penaltyDrawersOf(debtors, check);
    if (drawers.length === 0) return withDrawers(debtors.filter(({ role, debtor }) => ['KESIDECI', 'ASIL_BORCLU'].includes(role) && !checkDrawnByAnother(debtor, check)));
    return drawers.length > 1 || unmarked ? perCheck[index] : [];
  });
  const unlinked = debtors.filter(({ role, avalForDebtorId }) => role === 'AVAL' && !avalForDebtorId).map(({ debtorId }) => debtorId).sort();
  return { liable, possible: [...new Set(possible)].sort(), unlinked, unliable: debtors.filter(({ debtorId }) => !perCheck.some((ids) => ids.includes(debtorId))) };
}

/** Tazminatı istenen çekler: karşılıksız işaretliler, işaretli yoksa hepsi; çek kaydı yoksa bilgisiz tek çek. */
/// <remarks>Çağrıldığı yerler: needsPenaltyNote(), penaltyLiability(), assertPenaltyHeirsClear().</remarks>
function penalisedChecks(checks: readonly PenaltyCheck[]): readonly PenaltyCheck[] {
  const bounced = checks.filter(({ isBounced }) => isBounced);
  return bounced.length > 0 ? bounced : checks.length > 0 ? checks : [{}];
}

/** Çeki düzenleyen sayılan borçlular. */
/// <remarks>Çağrıldığı yerler: needsPenaltyNote(), penaltyLiability(), assertPenaltyHeirsClear().</remarks>
function penaltyDrawersOf(debtors: readonly PenaltyDebtorRow[], check: PenaltyCheck): readonly PenaltyDebtorRow[] {
  const index = checkDrawerIndex(debtors, check);
  if (index !== null) return [debtors[index]];
  return debtors.filter(({ role, debtor }) => (role === 'KESIDECI' || (debtors.length === 1 && role === 'ASIL_BORCLU')) && !checkDrawnByAnother(debtor, check));
}

/** Ne düzenleyen ne de onun avalisti olan borçlular. */
/// <remarks>Çağrıldığı yerler: needsPenaltyNote(), penaltyLiability(), assertPenaltyHeirsClear().</remarks>
function unliableDebtors(debtors: readonly PenaltyDebtorRow[], drawers: readonly PenaltyDebtorRow[]): readonly PenaltyDebtorRow[] {
  const ids = new Set(drawers.map(({ debtorId }) => debtorId));
  return debtors.filter(({ debtorId, role, avalForDebtorId }) => !ids.has(debtorId) && !(role === 'AVAL' && avalForDebtorId && ids.has(avalForDebtorId)));
}

/**
 * "Tazminat yalnız keşideci ile avalistinden istenir, öteki borçlulardan istenmez" cümlesi ölen keşidecinin terekesine ya da mirasçısına
 * karşı takipte yanlış anlam verir: takip edilen, keşidecinin kendisi değil onun yerine geçendir. Cümle gerekecekse ve düzenleyen (ya da
 * avalisti) ölmüşse yahut borçlunun onun yerine geçip geçmediği kayıttan anlaşılamıyorsa belge nedenini söyleyerek durur.
 */
/// <remarks>Çağrıldığı yerler: TemplateEngineService.getCaseData() ve resolveDraftInterest().</remarks>
export function assertPenaltyHeirsClear(items: ReadonlyArray<{ readonly type: string }>, debtors: readonly PenaltyDebtorRow[], checks: readonly PenaltyCheck[] = []): void {
  if (!hasCheckPenaltyItem(items)) return;
  const isEstate = ({ debtor }: PenaltyDebtorRow) => debtor?.type === 'ESTATE';
  for (const check of penalisedChecks(checks)) {
    const drawers = penaltyDrawersOf(debtors, check);
    const unliable = unliableDebtors(debtors, drawers);
    if (unliable.length === 0) continue;
    if (debtors.some((row) => isEstate(row) && !unliable.includes(row))) {
      throw heirsUnclearError('çeki düzenleyen ya da onun avalisti ölmüş (borçlu tereke olarak kayıtlı) ve dosyada tazminattan sorumlu olmayan ya da sorumluluğu belirlenemeyen başka borçlu da var; tazminatın terekeden istendiğini, ötekilerden istenmediğini yazan bir belge metni yok. Tazminat kalemini çıkarın ya da terekeye karşı takibi ayrı dosyada açın.');
    }
    // Düzenleyen yaşayan bir borçluysa tereke ya da mirasçı onun yerine geçmiş olamaz
    if (drawers.length > 0) continue;
    const unclear = unliable.some((row) => (isEstate(row) ? ['KESIDECI', 'ASIL_BORCLU', 'MIRASCI'].includes(row.role) && drawerNumberMatches(row.debtor, check) === null : row.role === 'MIRASCI'));
    if (unclear) {
      throw heirsUnclearError('takip terekeye ya da mirasçıya karşı, ama çeki murisin düzenleyip düzenlemediği kayıttan anlaşılamıyor. Çeki muris düzenlediyse borçluyu tereke olarak girin; çekteki keşideci adı ve kimlik numarası ile borçlu kaydındaki muris adını ve kimlik numarasını aynı yazın. Çeki başkası düzenlediyse tazminat kalemini çıkarın.');
    }
  }
}

const heirsUnclearError = (reason: string): BadRequestException =>
  new BadRequestException({ code: 'CEK_TAZMINATI_MIRASCI_BELIRSIZ', message: `Belge üretilmedi: çek tazminatı isteniyor; ${reason}` });

/** Çek tazminatının sorumlusunu yazamayan UYAP biçimi. */
/// <remarks>Çağrıldığı yerler: TemplateEngineService.getCaseData() ve resolveDraftInterest().</remarks>
export const penaltyUyapFormatError = (): BadRequestException =>
  new BadRequestException({ code: 'CEK_TAZMINATI_UYAP_BICIMI_YOK', message: 'Çek tazminatı yalnız keşideci ile onun avalistinden istenebilir; bu biçim borçlular arasındaki ayrımı yazamıyor, belge üretilmedi. Metin, PDF ya da Word biçimini alın; çekteki keşideci ile borçlu kaydının aynı kişiyi gösterdiğini de kontrol edin.' });
