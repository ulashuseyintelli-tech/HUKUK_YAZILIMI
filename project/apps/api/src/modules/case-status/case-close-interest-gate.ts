import { ConflictException } from '@nestjs/common';
import type { LegalCaseStatus, Prisma } from '@prisma/client';
import { ACCRUED_INTEREST_NOT_COVERED_HOLD_CODE, effectiveAllocationHoldReason, findActiveCollectionAllocationHolds } from '../collection/collection-allocation-hold';
import { assessAccruedInterestCoverage, type CaseBalanceReader } from '../interest-engine/orchestration/accrued-interest-coverage';
import { turkeyCalendarDate } from '../../common/turkey-calendar';
import { FINANCIAL_CASE_CLOSE_STATUSES, INTEREST_GATED_CLOSE_STATUSES } from './financial-case-close.constants';

/**
 * Owner kararı 27.12.2026, soru 19-A: işlemiş faizi yazılmamış dosyada tahsilat bekler, faiz kalemini avukat ekler ve dosyanın elle
 * kapatılması avukat onayı ister. Mali kapanış statüleri (Hitam, İnfaz …) zaten her dosyada onaya gider; bu denetim, onaysız kalan
 * kapanışları (Sulh, Feragat, Azil ve eski `Case.status` alanı) kapsar.
 */
export const CASE_CLOSE_INTEREST_UNSETTLED = 'CASE_CLOSE_INTEREST_UNSETTLED';
export const CASE_CLOSE_INTEREST_UNSETTLED_MESSAGE =
  'Dosyada işlemiş faiz alacak kalemi olarak yazılmamış ya da karşılandığı doğrulanamıyor; bu dosya avukat onayı olmadan kapatılamaz.';

/** Eski `Case.status` alanında dosyayı kapatan değerler. */
const LEGACY_CLOSED: ReadonlySet<string> = new Set(['CLOSED', 'ARCHIVED']);

/**
 * İşlemiş faizi yazılmamış mı? Mahsubu bu nedenle bekletilen tahsilat ya da bugüne kadar işleyip kalemlerde karşılanmayan / hesaplanamayan
 * faiz. Alacak kalemi olmayan dosyada faiz sorusu doğmaz. Hesap hata verirse yazılmamış sayılır. Yalnız okur.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - FinancialCaseCloseApprovalService.closeNeedsApproval() / requestApproval() → POST /case-status/:caseId/change
 * - CaseStatusService.changeStatus() → aynı uç, dosya kilidi altında
 * - assertLegacyCloseAllowed() → PUT /cases/:id ve icrabot `update_case_status`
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

export const unsettledInterestRefusal = () => new ConflictException({ code: CASE_CLOSE_INTEREST_UNSETTLED, message: CASE_CLOSE_INTEREST_UNSETTLED_MESSAGE });

/** Onaysız kapatılabilen bir statüyse ve işlemiş faiz yazılmamışsa 409. Onaylı talep (`approved`) geçer. */
export async function assertCloseInterestSettled(
  db: Prisma.TransactionClient,
  balances: CaseBalanceReader | undefined,
  input: { tenantId: string; caseId: string; status: LegalCaseStatus; approved: boolean },
): Promise<void> {
  if (input.approved || !INTEREST_GATED_CLOSE_STATUSES.has(input.status)) return;
  if (await hasUnsettledInterest(db, balances, input.tenantId, input.caseId)) throw unsettledInterestRefusal();
}

/**
 * Eski `Case.status` alanı onay yolunu tanımaz: işlemiş faizi yazılmamış dosya bu alandan kapatılmaz. Dosya onaylı yoldan zaten
 * kapanmışsa (kapanış statüsünde) alan serbestçe eşitlenir.
 */
export async function assertLegacyCloseAllowed(
  db: Prisma.TransactionClient,
  balances: CaseBalanceReader | undefined,
  input: { tenantId: string; caseId: string; status: unknown; currentCaseStatus: string },
): Promise<void> {
  if (!LEGACY_CLOSED.has(String(input.status)) || FINANCIAL_CASE_CLOSE_STATUSES.has(input.currentCaseStatus) || INTEREST_GATED_CLOSE_STATUSES.has(input.currentCaseStatus)) return;
  if (await hasUnsettledInterest(db, balances, input.tenantId, input.caseId)) throw unsettledInterestRefusal();
}
