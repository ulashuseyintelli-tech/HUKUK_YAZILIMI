import { ConflictException } from '@nestjs/common';
import type { LegalCaseStatus, Prisma } from '@prisma/client';
import { ACCRUED_INTEREST_NOT_COVERED_HOLD_CODE, effectiveAllocationHoldReason, findActiveCollectionAllocationHolds } from '../collection/collection-allocation-hold';
import { assessAccruedInterestCoverage, type CaseBalanceReader } from '../interest-engine/orchestration/accrued-interest-coverage';
import { turkeyCalendarDate } from '../../common/turkey-calendar';
import { isClientFinanceHidden, isOfficeFinanceHidden } from '../work-scope-permission/client-finance-scope';
import { assertCloseFinanceClear, isCaseCloseStatus } from './case-close-finance-block';
import { FINANCIAL_CASE_CLOSE_STATUSES, INTEREST_GATED_CLOSE_STATUSES } from './financial-case-close.constants';

/**
 * Owner kararı 27.12.2026, soru 19-A: işlemiş faizi yazılmamış dosyada tahsilat bekler, faiz kalemini avukat ekler ve dosyanın elle
 * kapatılması avukat onayı ister. Mali kapanış statüleri (Hitam, İnfaz …) zaten her dosyada onaya gider; bu denetim, onaysız kalan
 * kapanışları (Sulh, Feragat, Azil ve eski `Case.status` alanı) kapsar.
 */
export const CASE_CLOSE_INTEREST_UNSETTLED = 'CASE_CLOSE_INTEREST_UNSETTLED';
export const CASE_CLOSE_INTEREST_UNSETTLED_MESSAGE =
  'Dosyada işlemiş faiz alacak kalemi olarak yazılmamış ya da karşılandığı doğrulanamıyor; bu dosya avukat onayı olmadan kapatılamaz.';

/**
 * Soru 61-A: bu ret, dosyada mahsubu bekleyen tahsilat ya da yazılmamış faiz bulunduğunu söyler. Mali izni eksik kişide dosyanın mali
 * durumu HİÇ okunmaz: kapanış her dosyada aynı kod ve iletiyle avukat onayına gider. İzinli kişide 19-A denetimi aynen sürer.
 */
export const CASE_CLOSE_FINANCE_SCOPE_REVIEW = 'CASE_CLOSE_FINANCE_SCOPE_REVIEW';
export const CASE_CLOSE_FINANCE_SCOPE_REVIEW_MESSAGE =
  'Dosyadaki bütün müvekkillerin mali bilgilerini görme izni olmayan kişi dosyayı tek başına kapatamaz; kapanış avukat onayı ister. ' +
  'Bu ileti dosyada mali kayıt ya da eksik bulunduğu anlamına gelmez. Eski durum alanı ve arşiv, dosya onaylı kapanıştan geçtikten sonra kullanılabilir.';

export type CloseReviewReason = typeof CASE_CLOSE_FINANCE_SCOPE_REVIEW | typeof CASE_CLOSE_INTEREST_UNSETTLED;
export const CLOSE_REVIEW_MESSAGES: Record<CloseReviewReason, string> = {
  [CASE_CLOSE_FINANCE_SCOPE_REVIEW]: CASE_CLOSE_FINANCE_SCOPE_REVIEW_MESSAGE,
  [CASE_CLOSE_INTEREST_UNSETTLED]: CASE_CLOSE_INTEREST_UNSETTLED_MESSAGE,
};
export const closeReviewReasonOf = (code: unknown): CloseReviewReason | null =>
  code === CASE_CLOSE_FINANCE_SCOPE_REVIEW || code === CASE_CLOSE_INTEREST_UNSETTLED ? code : null;

type CloseActor = { tenantId: string; caseId: string; actorUserId: string | null | undefined };

/**
 * Kişi dosyanın mali durumunu göremiyor mu? Aktörü olmayan otomatik eylem de göremez sayılır (kapalı kural). Müvekkili yazılmamış
 * dosyanın izni sorulamaz; onu yalnız büronun bütün müvekkillerine izinli kişi görür.
 *
 * <remarks>Çağrıldığı yerler: closeReviewReason(), FinancialCaseCloseApprovalService.requestApproval().</remarks>
 */
export async function closeFinanceHidden(db: Prisma.TransactionClient, { tenantId, caseId, actorUserId }: CloseActor): Promise<boolean> {
  return (await isClientFinanceHidden(db, tenantId, actorUserId, { cases: { id: caseId } }))
    && isOfficeFinanceHidden(db, tenantId, actorUserId);
}

/** Onaysız kapanışı durduran neden; yoksa null. Önce izin, sonra mali durum. */
export async function closeReviewReason(db: Prisma.TransactionClient, balances: CaseBalanceReader | undefined, input: CloseActor): Promise<CloseReviewReason | null> {
  if (await closeFinanceHidden(db, input)) return CASE_CLOSE_FINANCE_SCOPE_REVIEW;
  return (await hasUnsettledInterest(db, balances, input.tenantId, input.caseId)) ? CASE_CLOSE_INTEREST_UNSETTLED : null;
}

/** Eski `Case.status` alanında dosyayı kapatan değerler. */
export const LEGACY_CLOSED: ReadonlySet<string> = new Set(['CLOSED', 'ARCHIVED']);

/**
 * İşlemiş faizi yazılmamış mı? Mahsubu bu nedenle bekletilen tahsilat ya da bugüne kadar işleyip kalemlerde karşılanmayan / hesaplanamayan
 * faiz. Alacak kalemi olmayan dosyada faiz sorusu doğmaz. Hesap hata verirse yazılmamış sayılır. Yalnız okur.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - closeReviewReason() → FinancialCaseCloseApprovalService.closeNeedsApproval() (POST /case-status/:caseId/change), assertCloseInterestSettled()
 *   (aynı uç, dosya kilidi altında) ve assertLegacyCloseAllowed() (PUT / PATCH /cases/:id, icrabot `update_case_status`)
 * </remarks>
 */
export async function hasUnsettledInterest(db: Prisma.TransactionClient, balances: CaseBalanceReader | undefined, tenantId: string, caseId: string): Promise<boolean> {
  const holds = await findActiveCollectionAllocationHolds(db, tenantId, caseId);
  if (holds.some((hold) => effectiveAllocationHoldReason(hold) === ACCRUED_INTEREST_NOT_COVERED_HOLD_CODE)) return true;
  if ((await db.claimItem.count({ where: { tenantId, caseId, status: { notIn: ['CANCELLED', 'WAIVED'] } } })) === 0) return false;
  try {
    return !(await assessAccruedInterestCoverage(balances, db, { tenantId, caseId, day: turkeyCalendarDate(new Date()) })).covered;
  } catch {
    return true;
  }
}

const refuseUnreviewedClose = async (db: Prisma.TransactionClient, balances: CaseBalanceReader | undefined, input: CloseActor): Promise<void> => {
  // Soru 49-A: önce izin (izinsiz kişide mali durum okunmaz), sonra onayla da aşılamayan mali engel, sonra yazılmamış faiz
  if (!(await closeFinanceHidden(db, input))) await assertCloseFinanceClear(db, balances, input);
  const code = await closeReviewReason(db, balances, input);
  if (code) throw new ConflictException({ code, message: CLOSE_REVIEW_MESSAGES[code] });
};

/** Onaysız kapatılabilen bir statüyse ve kişi mali durumu göremiyorsa ya da işlemiş faiz yazılmamışsa 409. Onaylı talep (`approved`) geçer. */
export async function assertCloseInterestSettled(
  db: Prisma.TransactionClient,
  balances: CaseBalanceReader | undefined,
  input: CloseActor & { status: LegalCaseStatus; approved: boolean },
): Promise<void> {
  if (input.approved) {
    await assertApprovedCloseClear(db, balances, input);
    return;
  }
  if (!INTEREST_GATED_CLOSE_STATUSES.has(input.status)) return;
  await refuseUnreviewedClose(db, balances, input);
}

export const CASE_CLOSE_APPROVER_SCOPE_MESSAGE =
  'Kapanışı, dosyadaki bütün müvekkillerin mali bilgilerini görme izni olan yetkili onaylayabilir. Bu ileti her dosyada aynıdır; dosyada mali kayıt bulunduğu anlamına gelmez.';

/**
 * Soru 49-A: onay da mali engeli aşmaz. Engel, onayı uygulayan kişinin adına dosya kilidi altında yeniden ölçülür; kişi mali bilgiyi
 * göremiyorsa durum okunmadan her dosyada aynı ret döner. Açık statüye dönüş etkilenmez.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - assertCloseInterestSettled() → onaylanmış statü talebinin yürütücüsü
 * - OfficeApprovalDomainSyncService.approveFinancialCaseClose() → mali kapanış onayı
 * </remarks>
 */
export async function assertApprovedCloseClear(db: Prisma.TransactionClient, balances: CaseBalanceReader | undefined, input: CloseActor & { status: unknown }): Promise<void> {
  if (!isCaseCloseStatus(input.status)) return;
  if (await closeFinanceHidden(db, input)) throw new ConflictException({ code: CASE_CLOSE_FINANCE_SCOPE_REVIEW, message: CASE_CLOSE_APPROVER_SCOPE_MESSAGE });
  await assertCloseFinanceClear(db, balances, input);
}

/**
 * Kapanış isteğinin erken reddi: talep ya da teyit üretilmeden, yalnız mali bilgiyi görebilen kişiye. Kesin denetim kilit altındadır.
 *
 * <remarks>Çağrıldığı yerler: FinancialCaseCloseApprovalService.requestApproval(), CaseStatusService.assertNoPendingFinancialClose().</remarks>
 */
export async function assertCloseRequestClear(db: Prisma.TransactionClient, balances: CaseBalanceReader | undefined, input: CloseActor & { status: unknown }): Promise<void> {
  if (!isCaseCloseStatus(input.status) || (await closeFinanceHidden(db, input))) return;
  await assertCloseFinanceClear(db, balances, input);
}

/**
 * Eski `Case.status` alanı onay yolunu tanımaz: işlemiş faizi yazılmamış dosya bu alandan kapatılmaz. Dosya onaylı yoldan zaten
 * kapanmışsa (kapanış statüsünde) alan serbestçe eşitlenir.
 */
export async function assertLegacyCloseAllowed(
  db: Prisma.TransactionClient,
  balances: CaseBalanceReader | undefined,
  input: CloseActor & { status: unknown; currentCaseStatus: string },
): Promise<void> {
  if (!LEGACY_CLOSED.has(String(input.status)) || FINANCIAL_CASE_CLOSE_STATUSES.has(input.currentCaseStatus) || INTEREST_GATED_CLOSE_STATUSES.has(input.currentCaseStatus)) return;
  await refuseUnreviewedClose(db, balances, input);
}
