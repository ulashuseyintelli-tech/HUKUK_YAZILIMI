import { assertNafakaMonthFree, assertNafakaMonthUnchanged, assertNafakaPeriods, type NafakaPeriodInput } from './nafaka-period';
import type { CommissionBasis } from '../claim-item/commission-basis';
import { recordedCommission } from '../interest-engine/orchestration/negotiable-instrument-rules';
import { Injectable, NotFoundException, ConflictException, BadRequestException, ForbiddenException, Logger, Inject, forwardRef, Optional } from "@nestjs/common";
import { lockPeople } from "../office-lifecycle/lifecycle-locks";
import { lockK73CaseSubjectsInTx, revokeLostK73ScopesInTx } from '../client/client-special-category-access';
import { PrismaService } from "@/prisma/prisma.service";
import { addressRows, limited, readsPaymentRates } from "@/common/f03-read-fields";
import { assertNotOffboardingInTx, lastLifecycleAction } from "../office-lifecycle/access-state";
import { buildCheckPenaltySummary, withholdPenaltyRemainder, type CheckInstrumentRow, type CheckPenaltyItemRow } from "./check-penalty-summary";
import { hasPendingCheckPenaltyFormation } from "../claim-item/formation-cek/check-penalty-formation-status";
import { CekAutoGenerateFormationService } from "../claim-item/formation-cek/cek-auto-generate-formation.service";
import {
  CEK_FORMATION_PREVIEW_DRAFT_NOTICE,
  previewCekFormation,
  type CekFormationPreviewResult,
} from "../claim-item/formation-cek/cek-formation-preview";
import { assertAvalBeneficiariesConsistent } from "./case-debtor-aval-consistency";
import { IIK78_STATUTORY_INACTIVITY_DAYS } from "./iik78-inactivity";
import { describeCheckPenaltyFormationRejection } from "./check-penalty-formation-rejection";
import {
  DEBTOR_LEDGER_BALANCE_ITEM_STATUSES,
  buildDebtorLedgerBalances,
  withholdUnverifiedAllocation,
  type DebtorLedgerItemRow,
} from "./debtor-ledger-balance";
import { OfficeApprovalService } from "../office-approval/office-approval.service";
import { maskIban } from "@/common/pii-mask.util";
import { isMissingRow, lockCaseOrderForChange, writeCaseInOrder } from "@/common/case-task-order";
import { resolveClientAddress } from "../client/client-address-resolver";
import { presentInternalClient } from "../client/client-internal-read.presenter";
import { CLIENT_CASE_MEMBERSHIP_ROLES, clientCaseMembershipWhere } from "../client/client-case-membership";
import { loadCasePoaCoverage } from "./case-creditor-clients";
import { loadCaseExpenseSummaries } from "./case-expense-summary";
import { loadCaseClaimSummaries } from "./case-claim-total";
import { canChangeCaseClientVisibility, lockCaseClientVisibilityActor } from "./case-client-visibility";
import { CreateCaseDto, CreateDueDto, UpdateCaseDto, UpdateDueDto, CaseSubCategory, Currency, DueDto, DueType, InterestType, CaseInstrumentInputDto, CaseInstrumentSource, CaseStaffInputDto } from "./dto/case.dto";
import { Prisma, LegalCaseStatus, InterestType as PrismaInterestType, DocumentSourceType, InterestAccrualStatus, InterestTypeCode, type OfficeApprovalRequest } from "@prisma/client";
import { assertMinimumRecoveryUnchanged, buildMinimumRecoveryDue, isMinimumRecoveryReference, minimumRecoveryRequestOf } from "./minimum-recovery-claim";
import { MINIMUM_RECOVERY_KIND, PROPOSAL_STATUS } from "../interest-engine/rates/rate-candidates";
import { mapDueTypeToClaimItemType, buildClaimItemData } from "./due-to-claim-item.mapper";
import { AttorneyFeeBasis, assertAttorneyFeeBasisMatchesItemType } from "../claim-item/attorney-fee-basis";
import { interestWriteData, normalizeInterestWriteIntent } from "../claim-item/interest-write-admission";
import { assertGenericDueTypeTransition } from "./due-type-transition.policy";
import {
  DueBoundClaimItemClosedException,
  DueChangePendingConflictException,
  DueChangeRequiresClaimItemApprovalException,
  DueChangeStaleException,
  DueClaimItemBusyException,
  DueDeleteRequiresClaimItemCancelException,
  DueEditBlockedByPendingClaimItemApprovalException,
  DueWriteForbiddenException,
  isRowLockNotAvailable,
  planDueCanonicalUpdate,
  planDueOnlyEffectiveChange,
} from "./due-canonical-item-guard";
import { DUE_OVERLAY_CLAIM_ITEM_SELECT, overlayDuesWithCanonicalItems } from "./due-canonical-overlay";
import { assertClaimItemLifecycleMutation } from "../claim-item/claim-item-lifecycle-contract";
import { CLAIM_ITEM_CASE_TARGET_TYPE, CLAIM_ITEM_HIGH_IMPACT_ACTION_CODE, CLAIM_ITEM_TARGET_TYPE } from "../claim-item/claim-item-approval.constants";
import {
  CASE_DUE_CREATE_ALREADY_PENDING_MESSAGE,
  CASE_DUE_CREATE_REQUESTED_MESSAGE,
  CASE_DUE_DELETE_OPERATION,
  CASE_DUE_DELETE_REQUESTED_MESSAGE,
  CASE_DUE_UPDATE_OPERATION,
  CASE_DUE_UPDATE_REQUESTED_MESSAGE,
  buildCaseDueCreateIntent,
  buildCaseDueDeleteIntent,
  buildCaseDueUpdateIntent,
  caseDueChangeOperation,
  caseDueCreateDtoFromIntent,
  caseDueCreateIdempotencyKey,
  caseDueDeleteIdempotencyKey,
  caseDueEffectiveSnapshot,
  caseDueStateDigest,
  caseDueUpdateComparable,
  caseDueUpdateIdempotencyKey,
  readCaseDueCreateIntent,
  readCaseDueDeleteIntent,
  readCaseDueUpdateIntent,
  type CaseDueChangeRequestResult,
  type CaseDueCreateRequestResult,
  type CaseDueUpdateSavedIntent,
} from "./due-change-approval";

/** Onay yürütme işleyicisinin okuduğu talep alanları (karar transaction'ındaki kayıt). */
type ApprovedDueChangeRequest = Pick<
  OfficeApprovalRequest,
  "id" | "tenantId" | "targetType" | "targetRef" | "savedIntent" | "requesterUserId" | "approverUserId"
>;
import {
  resolveCaseInstrumentType,
  caseInstrumentRejectionReason,
  buildCaseInstrumentData,
  buildInstrumentPrincipalClaimItemData,
} from "./ocr-instrument-to-case-instrument.mapper";
import { randomUUID } from "crypto";
import {
  createPartyWriteTxContext,
  runAfterCommitJobs,
  type PartyWriteTxContext,
} from "@/common/party-write-tx";
import { isInitialStatus } from "../case-status/case-status.service";
import { AuditService } from "../audit/audit.service";
import { ClientInfoRequestService } from "../address-discovery/client-info-request.service";
import { InterestEngineService } from "../interest-engine/interest-engine.service";
import { CaseBalanceService } from "../interest-engine/orchestration/case-balance.service";
import type { CaseBalanceResult } from "../interest-engine/orchestration/case-balance.service";
import { initialAddressSelection, withCaseDebtorAddressFields } from "../debtor/address-verification-basis";
import { ADDRESS_ORIGIN_SELECT, AddressJustificationInput, foreignSelectionAudit, justifyForeignAddress } from "../debtor/foreign-address-selection";
import { claimRemainingOf, toCaseBalanceDisplay } from "../interest-engine/orchestration/case-balance-display";
import { claimedInterestAmount } from "../interest-engine/assembler/claim-bucket-assembler";
import { INTEREST_CLAIM_ITEM_TYPES } from "../interest-engine/classification/claim-item-classifier";
import {
  buildCaseCalculationSummaryCompatibilityAdapter,
  buildUnavailableCaseCalculationSummaryCompatibilityAdapter,
} from "./case-calculation-summary.compatibility";
import { assertFxClaimFields, assertFxRateDayMatchesFiling, FX_CLAIM_KEYS, fxClaimSentence, legacyFxClaimSentence, legacyRateTypeFor, type FxClaimFields } from "./fx-claim/fx-claim";
import { unavailableEngineAccount } from "../interest-engine/engine-account/engine-account";
import { interestRatesVerified, loadEngineAccount } from "../interest-engine/engine-account/load-engine-account";
import { buildAnaparasizKalemDokumu } from "./case-calculation-summary.principal-free";
import { ANAPARALI_DOKUM_KALEM_SELECT, buildAnaparaliKalemDokumu } from "./case-calculation-summary.principal-legacy";
import { buildCalculationSummaryCurrencyStatus } from "./case-calculation-summary-currency";
import { FeeEngineService, type EnforcementCosts } from '../fee-engine/fee-engine.service';
import { TARIFF_ITEM_MISSING } from '../expense-request/expense-calculator.service';
import { COLLECTION_FEE_RATES } from '../fee-engine/collection-fee';
import { feeCaseTypeOfCase } from '../fee-engine/fee-case-type';
import { withOfficeNoInterestDefault } from "../claim-item/interest-accrual-policy";
import { engineFieldsOf } from "./case-calculation-summary.engine-fields";
import { assertCaseClaimCurrency } from "../claim-item/case-claim-currency-policy";
import { resolveInitialPolicy } from "../interest-engine/interest-strategy.config";
import { mapDtoCaseTypeToInterestCaseType } from "./case-type-mapping";
import { lockOperationOwnerInTx, validateResponsibleSelection } from "./responsible-candidates.service"; // M2-A3a: create'te ortak Dosya Sorumlusu validator
// F02 P3-D1: dosya liste + detay görünüm kapsamı (saf sözleşme) ve büro geneli izin çözümü (DENY > ALLOW > NONE).
import { isTaskViewScopeEnabled, TASK_VIEW_ALL_KEY, taskViewWhereFor } from "../task/task-view-scope";
import { WorkScopePermissionService } from "../work-scope-permission/work-scope-permission.service";
import { isCaseViewScopeEnabled } from "./case-view-scope";
import { CaseViewScopeService, embeddedExpenseScope, requireCaseViewScope } from "./case-view-scope.service";
import { caseRecoveryHidden, hideCaseRecovery, isDemandedClaim, RECOVERY_HIDDEN, RECOVERY_LIFECYCLE_ACTIONS } from "../work-scope-permission/case-recovery-scope";
import { assertClientFinanceVisible, financeVisibleCaseIds, isClientFinanceHidden } from "../work-scope-permission/client-finance-scope";
import { assertClientFinanceVisibleInTx } from "../work-scope-permission/second-finance-approver";
import { assertCaseRecordRemovable, assertPermanentDeleteAllowedFor, CASE_DELETE_RESTRICTED_RELATION, caseHasFinancialMovement } from "./case-permanent-delete";
import { assertNoPendingFinancialClose, auditPendingFinancialCloseRefusal, lockCaseStatus } from "../case-status/pending-financial-close";
import { assertLegacyCloseAllowed } from "../case-status/case-close-interest-gate";
import { caseListSearchWhere } from "./case-list-search";
import { isActorOnCaseTeam } from "../client/client-object-scope";
import { ExpenseRequestService } from "../expense-request/expense-request.service";
import { loadExpenseTargetStatus, EXPENSE_TARGET_MISSING, EXPENSE_TARGET_REQUIRED } from '../expense-request/expense-target';
import type { ExpenseSendApprovalOutcome } from '../client-notification/expense-send-approval.service';
import { INTEREST_RATE_UNAVAILABLE_CODE } from "../interest-engine/rates/interest-rate-unavailable";
import { buildOpeningExpenseNotCreatedOutcome, OpeningExpenseNotCreatedOutcome } from "../expense-request/opening-expense-basis";
import {
  buildOpeningExpenseEmailNotSentOutcome,
  buildOpeningExpenseEmailResultPendingOutcome,
  describeOpeningExpenseEmailFailure,
  OPENING_EXPENSE_EMAIL_WAIT_MS,
  type OpeningExpenseEmailFailure,
  type OpeningExpenseEmailNotSentOutcome,
  type OpeningExpenseEmailReasonCode,
  type OpeningExpenseEmailResultPendingOutcome,
} from "../expense-request/opening-expense-email-outcome";
import { DomainEventIngestService } from "../icrabot/domain-event-ingest";
import { CollectionService } from "../collection/collection.service";
import { debtSideAmount, DEBT_SIDE_LEDGER } from "../../common/collection-confirmed.util";
import { hasUnallocatedPayment } from "../interest-engine/orchestration/collection-split-check";
import { convertedDebtOf, isViewable, viewItemsInDebt } from "../interest-engine/orchestration/converted-debt";
import { sharedLiabilityRefusal } from "../collection/payment-rate";
import { assertFxClaimUnlocked } from "../collection/payment-rate";
import { normalizeSourceIdentityText } from "../collection/collection-source-identity";
import {
  EXCLUDE_ALLOCATION_HELD_COLLECTIONS,
  effectiveAllocationHoldReason,
  findActiveCollectionAllocationHolds,
  heldTotalsByCurrency,
  isPaymentRatePending,
  readActiveAllocationHoldSummary,
} from "../collection/collection-allocation-hold";
import type { ReceiptAuthorizationBasis } from "../collection/receipt-object-scope-authorization.service";
import { loadCaseLiabilityContext } from "../claim-liability/claim-liability.reader";
import { buildClaimLiabilityState, withholdUnverifiedClaimLiability } from "../claim-liability/claim-liability.read-model";
import { isClaimLiabilitySelectionEnabled } from "../claim-liability/claim-liability.flag";
import { CaseOpeningClaimRequestsService, type OpeningClaimRequestsOutcome } from "./case-opening-claim-requests.service";
import { hasOpeningClaimRequests, rebindOpeningClaimPlan, type OpeningClaimPlan } from "./opening-claim-requests";
import {
  assertCollectionPublicUpdateAllowed,
  collectionDeleteDisabled,
  collectionRequiresReversal,
  COLLECTION_METADATA_UPDATE_FIELDS,
  COLLECTION_REQUIRES_REVERSAL_DELETE_MESSAGE,
  COLLECTION_STATUS_PENDING,
  pickDefinedCollectionUpdateData,
} from "../collection/collection-safety.helper";
import {
  COLLECTION_AUDIT_ACTION,
  changedCollectionFields,
  createCollectionMutationTrace,
  logCollectionMutationInTransaction,
} from "../collection/collection-audit";
import { assertReceiptOfDesignationKept, type DebtDesignation } from "../collection/debt-designation";
import { assertUpdateNotSecurityDeposit } from "../case-security-deposit/security-deposit-text";
// RFA-016: case.create içindeki inline taraf oluşturma artık bu guard'lı servislere devredilir
// (tx.client/lawyer/debtor.create duplicate guard'ı atlıyordu → Şükrü-deseninin dış-kapı hali).
import { buildClientMutationActor, ClientService, type ClientMutationActorContext } from "../client/client.service";
import { LawyerService } from "../lawyer/lawyer.service";
import { assertOfficeWriteRole } from "../office-approval/office-write-role.policy";
import { DebtorService } from "../debtor/debtor.service";
import { assertDebtorsInViewScope, DEBTOR_REVIEW_REQUIRED, debtorIdsOutsideViewScope, debtorReviewRequired, resolveIdentityReferences } from "../debtor/debtor-case-binding";
import { lockDebtorIdentitiesInTx } from "../debtor/debtor-identity";
import { DebtorType } from "@prisma/client";
import { ClaimItemWriterRouterService } from "../claim-item/claim-item-writer-router.service";
import { ClaimItemSourceIntegrityException } from "../claim-item/claim-item-source-integrity.guard";
import { turkeyMonthStart, turkeyToday } from "../../common/turkey-calendar";
import { debtUnavailableReason, readCaseDebt, UNVERIFIED_SPLIT_REASON } from "../report/report-interest";
import { filingDayOf } from "../interest-engine/orchestration/claim-item-input";
import { caseInterestTypeSourceForCreate, DEFAULT_CASE_INTEREST_DESCRIPTION, isUnconfirmedDefaultLegalInterest, readCaseInterestTypeSource } from "../../common/case-interest-type-source";
import {
  CASE_OPEN_LAWYER_PERMISSIONS_AUDIT_ACTION,
  decideCaseOpenDefaultPermissions,
} from "./case-lawyer-default-permissions";
import { loadDefaultPermissionManagementBasis } from "../lawyer/lawyer-default-permissions-status";
import {
  batchClassificationDocumentKindConflict,
  findClassificationDocumentKindConflict,
  kambiyoDocumentKindOfSubForm,
  kambiyoSubFormsConflictingWith,
} from "./case-classification-consistency";

// ASSIGN-4b sorumlu-avukat invariant'ının SAF karar fonksiyonları
// (pickResponsibleFallbackIndex / resolveResponsiblePromotion / planResponsible)
// ./case-responsible.helpers'a taşındı: tek-seferlik drift onarım scripti
// (fix-case-lawyer-responsible-drift.ts, tsx ile NestJS-dışı) bunları REUSE edebilsin diye
// (case.service.ts'in @/ path-alias grafiği tsx'te çözülmez). Davranış DEĞİŞMEDİ.
// İç kullanım (create/removeCaseLawyer) için import + geriye-uyum için re-export
// (mevcut `from '../case.service'` import'ları, ör. invariant spec, korunur).
import {
  pickResponsibleFallbackIndex,
  resolveResponsiblePromotion,
  planResponsible,
} from "./case-responsible.helpers";
export { pickResponsibleFallbackIndex, resolveResponsiblePromotion, planResponsible };
import type { HistoricalCaseImportDto } from "./dto/historical-case-import.dto";
import {
  assertHistoricalImportPayload,
  HISTORICAL_IMPORT_ALREADY_EXISTS,
  HISTORICAL_IMPORT_SKIPPED_SIDE_EFFECTS,
  type HistoricalImportMarker,
  type HistoricalImportSource,
} from "./historical-import/case-historical-import";
import { CLIENT_REACTIVATION_UNAVAILABLE } from "../client-notification/inactive-client";
import { dayInput } from "../../common/calendar-day.validator";

/** CaseService.create() seçenekleri. Boş → bugünkü yeni takip açılışı AYNEN. */
export interface CaseCreateOptions {
  /** Tarihsel dosya aktarımı (yalnız CaseService.createHistoricalImport verir). */
  historicalImport?: HistoricalImportSource;
}

type CalculationSummaryCanonicalShadowMatchStatus =
  | "MATCH"
  | "MINOR_DELTA"
  | "MAJOR_DELTA"
  | "LEGACY_ZERO"
  | "CURRENCY_MISMATCH"
  | "ERROR"
  | "UNAVAILABLE";

type CalculationSummaryCanonicalShadowErrorCode =
  | "CASE_BALANCE_SERVICE_UNAVAILABLE"
  | "CANONICAL_SHADOW_COMPUTE_FAILED"
  | "COLLECTION_SPLIT_UNVERIFIED";

type CalculationSummaryCanonicalShadowAlignmentStatus =
  | "SCOPE_MISMATCH"
  | "ALIGNED"
  | "UNKNOWN";

type CalculationSummaryCanonicalShadowComparisonScope =
  | "RAW_LEGACY_SON_BORC_VS_CANONICAL_TOTAL_DUE";

type CalculationSummaryCanonicalShadowProjectionCurrencyScope =
  | "UNSCOPED_CASE_CURRENCY_ASSUMED";

type CalculationSummaryCanonicalShadowMatchStatusInterpretation =
  | "RAW_DELTA_DIAGNOSTIC_ONLY";

type CalculationSummaryCanonicalShadowLegacyField =
  | "toplamBorc"
  | "sonBorc"
  | "kalanBorc";

type CalculationSummaryCanonicalShadowCanonicalScope =
  | "CLAIM_ONLY"
  | "PROJECTED_WITH_COSTS"
  | "PROJECTED_WITH_COSTS_AND_ANCILLARIES";

type CalculationSummaryCanonicalShadowScopeStatus =
  | "CANDIDATE_ONLY"
  | "UNAVAILABLE";

type CalculationSummaryCanonicalShadowPaymentScope =
  | "NET_OF_PAYMENTS"
  | "GROSS_INTEREST"
  | "GROSS_OF_COLLECTIONS"
  | "NET_OF_COLLECTIONS";

type CalculationSummaryCanonicalShadowPaymentScopeAlignment =
  | "MATCH_NET_TO_NET"
  | "POSSIBLE_NET_TO_NET"
  | "MISMATCH_NET_TO_GROSS"
  | "UNKNOWN";

type CalculationSummaryCanonicalShadowLegacyPaymentSource =
  | "COLLECTIONS_STATUS_NOT_CANCELLED";

type CalculationSummaryCanonicalShadowCanonicalPaymentSource =
  | "LEDGER_CONFIRMED_OR_CONFIRMED_COLLECTION_FALLBACK";

type CalculationSummaryCanonicalShadowPaymentSourceParity =
  | "NOT_PROVEN";

type CalculationSummaryCanonicalShadowPaymentSourceParityReason =
  | "LEGACY_COLLECTION_FILTER_DIFFERS_FROM_CANONICAL_PAYMENT_MAPPER";

type CalculationSummaryCanonicalShadowScopeComparison = {
  legacyField: CalculationSummaryCanonicalShadowLegacyField;
  canonicalScope: CalculationSummaryCanonicalShadowCanonicalScope;
  legacyValue: number | null;
  canonicalValue: number | null;
  delta: number | null;
  deltaPercent: number | null;
  scopeStatus: CalculationSummaryCanonicalShadowScopeStatus;
  paymentScopeAlignment: CalculationSummaryCanonicalShadowPaymentScopeAlignment;
  paymentSourceParity: CalculationSummaryCanonicalShadowPaymentSourceParity;
};

type CalculationSummaryCanonicalShadow = {
  status: "OK" | "ERROR" | "UNAVAILABLE";
  source: "computeCaseBalance";
  asOfDate: string;
  alignmentStatus: CalculationSummaryCanonicalShadowAlignmentStatus;
  comparisonScope: CalculationSummaryCanonicalShadowComparisonScope;
  canonicalProjectionCurrencyScope: CalculationSummaryCanonicalShadowProjectionCurrencyScope;
  canonicalProjectionCurrency: string;
  matchStatusInterpretation: CalculationSummaryCanonicalShadowMatchStatusInterpretation;
  canonicalTotalDuePaymentScope: "NET_OF_PAYMENTS";
  canonicalInterestPaymentScope: "GROSS_INTEREST";
  legacyToplamBorcPaymentScope: "GROSS_OF_COLLECTIONS";
  legacySonBorcPaymentScope: "GROSS_OF_COLLECTIONS";
  legacyKalanBorcPaymentScope: "NET_OF_COLLECTIONS";
  legacyPaymentSource: CalculationSummaryCanonicalShadowLegacyPaymentSource;
  canonicalPaymentSource: CalculationSummaryCanonicalShadowCanonicalPaymentSource;
  paymentSourceParity: CalculationSummaryCanonicalShadowPaymentSourceParity;
  paymentSourceParityReason: CalculationSummaryCanonicalShadowPaymentSourceParityReason;
  legacyToplamBorc: number | null;
  legacySonBorc: number | null;
  legacyToplamTahsilat: number;
  legacyKalanBorc: number | null;
  legacyTahsilHarci: number | null;
  legacyIcraMasraflari: number | null;
  legacyVekaletUcreti: number | null;
  legacyCurrency: string;
  canonicalTotalDue?: number | null;
  canonicalProjectionCostsTotal?: number | null;
  canonicalProjectionAncillariesTotal?: number | null;
  canonicalProjectedTotalDue?: number | null;
  canonicalClaimOnlyTotal?: number | null;
  canonicalProjectedWithCosts?: number | null;
  canonicalProjectedWithCostsAndAncillaries?: number | null;
  scopeComparisonMatrix: CalculationSummaryCanonicalShadowScopeComparison[];
  rawDelta?: number | null;
  engineSource?: CaseBalanceResult["source"];
  matchStatus?: CalculationSummaryCanonicalShadowMatchStatus;
  currencyResults?: Array<{
    currency: string;
    totalDue: number | null;
    canonicalTotalDue: number | null;
    totalInterest: number | null;
    preEnforcementInterest: number | null;
    postEnforcementInterest: number | null;
    skippedReason: string | null;
    delta: number | null;
    deltaPercent: number | null;
    rawDelta: number | null;
    alignmentStatus: CalculationSummaryCanonicalShadowAlignmentStatus;
    comparisonScope: CalculationSummaryCanonicalShadowComparisonScope;
    canonicalProjectionCurrencyScope: CalculationSummaryCanonicalShadowProjectionCurrencyScope;
    canonicalProjectionCurrency: string;
    matchStatusInterpretation: CalculationSummaryCanonicalShadowMatchStatusInterpretation;
    matchStatus: CalculationSummaryCanonicalShadowMatchStatus;
  }>;
  diagnostics?: CaseBalanceResult["diagnostics"];
  errorCode?: CalculationSummaryCanonicalShadowErrorCode;
};

type CalculationSummaryCanonicalBalanceResolution =
  | { status: "OK"; balance: CaseBalanceResult }
  | { status: "UNAVAILABLE"; errorCode: "CASE_BALANCE_SERVICE_UNAVAILABLE" | "COLLECTION_SPLIT_UNVERIFIED" }
  | { status: "ERROR"; errorCode: "CANONICAL_SHADOW_COMPUTE_FAILED" };

const CANONICAL_SHADOW_MATCH_EPSILON = 0.01;
const CANONICAL_SHADOW_MINOR_DELTA_PERCENT = 1;
const CANONICAL_SHADOW_COMPARISON_SCOPE: CalculationSummaryCanonicalShadowComparisonScope =
  "RAW_LEGACY_SON_BORC_VS_CANONICAL_TOTAL_DUE";
const CANONICAL_SHADOW_PROJECTION_CURRENCY_SCOPE: CalculationSummaryCanonicalShadowProjectionCurrencyScope =
  "UNSCOPED_CASE_CURRENCY_ASSUMED";
const CANONICAL_SHADOW_MATCH_STATUS_INTERPRETATION: CalculationSummaryCanonicalShadowMatchStatusInterpretation =
  "RAW_DELTA_DIAGNOSTIC_ONLY";
const CANONICAL_TOTAL_DUE_PAYMENT_SCOPE: Extract<
  CalculationSummaryCanonicalShadowPaymentScope,
  "NET_OF_PAYMENTS"
> = "NET_OF_PAYMENTS";
const CANONICAL_INTEREST_PAYMENT_SCOPE: Extract<
  CalculationSummaryCanonicalShadowPaymentScope,
  "GROSS_INTEREST"
> = "GROSS_INTEREST";
const LEGACY_TOPLAM_BORC_PAYMENT_SCOPE: Extract<
  CalculationSummaryCanonicalShadowPaymentScope,
  "GROSS_OF_COLLECTIONS"
> = "GROSS_OF_COLLECTIONS";
const LEGACY_SON_BORC_PAYMENT_SCOPE: Extract<
  CalculationSummaryCanonicalShadowPaymentScope,
  "GROSS_OF_COLLECTIONS"
> = "GROSS_OF_COLLECTIONS";
const LEGACY_KALAN_BORC_PAYMENT_SCOPE: Extract<
  CalculationSummaryCanonicalShadowPaymentScope,
  "NET_OF_COLLECTIONS"
> = "NET_OF_COLLECTIONS";
const LEGACY_PAYMENT_SOURCE: CalculationSummaryCanonicalShadowLegacyPaymentSource =
  "COLLECTIONS_STATUS_NOT_CANCELLED";
const CANONICAL_PAYMENT_SOURCE: CalculationSummaryCanonicalShadowCanonicalPaymentSource =
  "LEDGER_CONFIRMED_OR_CONFIRMED_COLLECTION_FALLBACK";
const PAYMENT_SOURCE_PARITY: CalculationSummaryCanonicalShadowPaymentSourceParity =
  "NOT_PROVEN";
const PAYMENT_SOURCE_PARITY_REASON: CalculationSummaryCanonicalShadowPaymentSourceParityReason =
  "LEGACY_COLLECTION_FILTER_DIFFERS_FROM_CANONICAL_PAYMENT_MAPPER";

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function sumCanonicalProjectionTotal(values: Partial<Record<string, unknown>> | null | undefined): number {
  if (!values) return 0;
  let total = 0;
  for (const value of Object.values(values)) {
    total += Number(value ?? 0);
  }
  return round2(total);
}

function paymentScopeAlignmentForLegacyField(
  legacyField: CalculationSummaryCanonicalShadowLegacyField,
): CalculationSummaryCanonicalShadowPaymentScopeAlignment {
  if (legacyField === "kalanBorc") return "POSSIBLE_NET_TO_NET";
  if (legacyField === "toplamBorc" || legacyField === "sonBorc") return "MISMATCH_NET_TO_GROSS";
  return "UNKNOWN";
}

function buildCanonicalShadowScopeComparisonMatrix(
  legacy: {
    legacyToplamBorc: number | null;
    legacySonBorc: number | null;
    legacyKalanBorc: number | null;
  },
  canonical: {
    canonicalClaimOnlyTotal: number | null;
    canonicalProjectedWithCosts: number | null;
    canonicalProjectedWithCostsAndAncillaries: number | null;
  },
): CalculationSummaryCanonicalShadowScopeComparison[] {
  const legacyFields: Array<{
    legacyField: CalculationSummaryCanonicalShadowLegacyField;
    legacyValue: number | null;
  }> = [
    { legacyField: "toplamBorc", legacyValue: legacy.legacyToplamBorc },
    { legacyField: "sonBorc", legacyValue: legacy.legacySonBorc },
    { legacyField: "kalanBorc", legacyValue: legacy.legacyKalanBorc },
  ];

  const canonicalScopes: Array<{
    canonicalScope: CalculationSummaryCanonicalShadowCanonicalScope;
    canonicalValue: number | null;
  }> = [
    { canonicalScope: "CLAIM_ONLY", canonicalValue: canonical.canonicalClaimOnlyTotal },
    { canonicalScope: "PROJECTED_WITH_COSTS", canonicalValue: canonical.canonicalProjectedWithCosts },
    {
      canonicalScope: "PROJECTED_WITH_COSTS_AND_ANCILLARIES",
      canonicalValue: canonical.canonicalProjectedWithCostsAndAncillaries,
    },
  ];

  return legacyFields.flatMap(({ legacyField, legacyValue }) =>
    canonicalScopes.map(({ canonicalScope, canonicalValue }) => {
      const delta = canonicalValue != null && legacyValue != null ? round2(canonicalValue - legacyValue) : null;
      const deltaPercent =
        delta != null && legacyValue ? round2((delta / legacyValue) * 100) : null;

      return {
        legacyField,
        canonicalScope,
        legacyValue,
        canonicalValue,
        delta,
        deltaPercent,
        scopeStatus: canonicalValue == null ? "UNAVAILABLE" : "CANDIDATE_ONLY",
        paymentScopeAlignment: paymentScopeAlignmentForLegacyField(legacyField),
        paymentSourceParity: PAYMENT_SOURCE_PARITY,
      };
    }),
  );
}

function classifyCanonicalShadowDelta(
  legacyCurrency: string,
  currency: string,
  legacySonBorc: number | null,
  canonicalTotalDue: number | null,
  delta: number | null,
  deltaPercent: number | null,
): CalculationSummaryCanonicalShadowMatchStatus {
  if (currency !== legacyCurrency) return "CURRENCY_MISMATCH";
  if (legacySonBorc === null) return "UNAVAILABLE"; // tarife eksik: karşılaştırılacak eski toplam yok
  if (legacySonBorc === 0) return "LEGACY_ZERO";
  if (canonicalTotalDue == null || delta == null) return "MAJOR_DELTA";
  if (Math.abs(delta) < CANONICAL_SHADOW_MATCH_EPSILON) return "MATCH";
  if (deltaPercent != null && Math.abs(deltaPercent) < CANONICAL_SHADOW_MINOR_DELTA_PERCENT) {
    return "MINOR_DELTA";
  }
  return "MAJOR_DELTA";
}

/** Hesap özetinin tarife okuması için dosya bilgisi (tutarlar ayrı verilir). */
interface EnforcementCostInput {
  readonly caseType: string;
  readonly debtorCount: number;
  readonly takipTarihi: string;
  readonly hesapTarihi: string;
}

export type DueForClaimItemSync = {
  id: string;
  type: string;
  description?: string | null;
  amount: unknown;
  dueDate: Date | string;
  currency?: string | null;
  sortOrder?: number | null;
  interestType?: string | null;
  interestTypeCode?: InterestTypeCode | string | null;
  interestRate?: unknown;
  interestAccrualStatus?: InterestAccrualStatus | null;
  noInterestReason?: string | null;
  noInterestConfirmedById?: string | null;
  noInterestConfirmedAt?: Date | null;
  interestStartDate?: Date | string | null;
  interestEndDate?: Date | string | null;
  interestAmount?: number | null;
  // FATURA (G2-wire) — belge/KDV alanları (sourceDocumentNo/hasKdv/kdvRate Due'da; sourceDocumentType/kdvAmount in-memory)
  sourceDocumentNo?: string | null;
  sourceDocumentType?: DocumentSourceType | null;
  hasKdv?: boolean | null;
  kdvRate?: unknown;
  kdvAmount?: number | null;
  // PR-2c — İLAM/KİRA belge alanları (hiçbiri Due kolonu değil; in-memory taşınır → ClaimItem metadata/referenceNo/issueDate)
  ilamMahkeme?: string | null;
  ilamEsasNo?: string | null;
  ilamKararNo?: string | null;
  davaTarihi?: string | null;
  ilamKesinlesmeTarihi?: string | null;
  issueDate?: string | null;
  kiraDonemBaslangic?: string | null;
  kiraDonemBitis?: string | null;
  // Vekâlet ücretinin hukuki kaynağı (owner K1) — Due kolonu DEĞİL; istekten in-memory taşınır.
  attorneyFeeBasis?: AttorneyFeeBasis | null;
  // Komisyonun hukuki dayanağı (S25) — Due kolonu değil; istekten taşınır.
  commissionBasis?: CommissionBasis | null;
  // Aylık nafaka anahtarı (S27) — Due kolonu değil; istekten taşınır.
  nafakaPeriodKey?: string | null;
};

function normalizeDueInterestRate(value: unknown): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return Number(value);
}

function serializeDueInterestDate(value?: Date | string | null): string | undefined {
  if (!value) return undefined;
  return value instanceof Date ? value.toISOString() : value;
}

/**
 * FATURA (G2-wire) — DB Due'sundan ClaimItem köprüsü için DueDto kurar (SAF, test edilebilir).
 * G2a mapper'ın (buildClaimItemData) okuduğu belge/KDV alanlarını dahil eder → DORMANT G2a CANLI olur.
 *
 * Çağrıldığı yerler:
 * - CaseService.buildDueSyncClaimItemData() → POST /cases (dosya açılışı) + POST /cases/:id/dues (Due→ClaimItem sync)
 */
export function buildSyncDueDto(due: DueForClaimItemSync): DueDto {
  return {
    type: due.type as DueType,
    description: due.description ?? undefined,
    amount: Number(due.amount),
    dueDate: due.dueDate instanceof Date ? due.dueDate.toISOString() : due.dueDate,
    interestType: due.interestType === null ? null : due.interestType ? (due.interestType as InterestType) : undefined,
    interestTypeCode: due.interestTypeCode ? (due.interestTypeCode as InterestTypeCode) : undefined,
    interestRate: normalizeDueInterestRate(due.interestRate),
    interestAccrualStatus: due.interestAccrualStatus ?? undefined,
    noInterestReason: due.noInterestReason ?? undefined,
    interestStartDate: serializeDueInterestDate(due.interestStartDate),
    interestEndDate: serializeDueInterestDate(due.interestEndDate),
    interestAmount: due.interestAmount ?? undefined,
    // FATURA (G2-wire): belge/KDV → DueDto → buildClaimItemData ClaimItem.referenceNo/sourceDocumentType/metadata.kdv
    sourceDocumentNo: due.sourceDocumentNo ?? undefined,
    sourceDocumentType: due.sourceDocumentType ?? undefined,
    hasKdv: due.hasKdv ?? undefined,
    kdvRate: normalizeDueInterestRate(due.kdvRate) ?? undefined,
    kdvAmount: due.kdvAmount ?? undefined,
    // PR-2c (G2-wire deseni): İLAM/KİRA belge alanları → DueDto → buildClaimItemData (metadata.ilam/kira · referenceNo · issueDate)
    ilamMahkeme: due.ilamMahkeme ?? undefined,
    ilamEsasNo: due.ilamEsasNo ?? undefined,
    ilamKararNo: due.ilamKararNo ?? undefined,
    davaTarihi: due.davaTarihi ?? undefined,
    ilamKesinlesmeTarihi: due.ilamKesinlesmeTarihi ?? undefined,
    issueDate: due.issueDate ?? undefined,
    kiraDonemBaslangic: due.kiraDonemBaslangic ?? undefined,
    kiraDonemBitis: due.kiraDonemBitis ?? undefined,
    attorneyFeeBasis: due.attorneyFeeBasis ?? undefined,
    commissionBasis: due.commissionBasis ?? undefined,
    nafakaPeriodKey: due.nafakaPeriodKey ?? undefined,
  };
}

function mergeDueSyncMetadata(
  metadata: Prisma.ClaimItemUncheckedCreateInput["metadata"],
  dueId: string,
): Prisma.InputJsonObject {
  const base =
    metadata && typeof metadata === "object" && !Array.isArray(metadata)
      ? { ...(metadata as Prisma.InputJsonObject) }
      : {};

  return {
    ...base,
    dueSync: {
      sourceDueId: dueId,
      mappedFrom: "Due",
    },
  };
}

/**
 * POST /cases dosya transaction'ının AÇIK süre sınırları (owner GO 2026-09-12).
 *
 * NEDEN AÇIK YAZILIYOR: Prisma varsayılanı `maxWait 2000 ms` / `timeout 5000 ms`'tir ve bu proje
 * hiçbir yerde global `transactionOptions` tanımlamaz. Dar atomiklik yamasıyla satır içi taraf
 * yazmaları (avukat + ofis + audit, müvekkil + iletişim/adres + audit, borçlu + audit) bu
 * transaction'ın İÇİNE girdi: taraf başına ~5-9 ek gidiş-dönüş eklenir. Varsayılan 5 sn, çok
 * taraflı bir "Yeni Takip" sihirbazında ulaşılabilir bir sınırdır ve aşıldığında transaction
 * ROLLBACK olur — yani dosya hiç açılmaz.
 *
 * BU BİR DOĞRULUK ÇÖZÜMÜ DEĞİLDİR (owner kısıtı): atomikliği sağlayan şey ortak transaction'dır,
 * süre sınırı değil. Süre sınırı yalnız MEŞRU bir işin sınırın altında kalmasını sağlar; yarış
 * veya orphan sorununu çözmez. Değer, repodaki iki üretim örneğiyle AYNIDIR
 * (`external-case-status-transition.service.ts`, `office-work-pool.mutation.service.ts`).
 *
 * KİLİT DAVRANIŞI: transaction süresi uzadıkça yazılan satırların satır kilitleri daha uzun tutulur.
 * Burada kilitlenen satırlar YENİ yaratılanlar (Case/CaseClient/CaseLawyer/Due/Lawyer/Client/Debtor)
 * ve reaktivasyonda mevcut taraf satırıdır; bunlar tek bir dosya açılışına özgüdür, sıcak paylaşımlı
 * satır değildir. `Office` satırı tenant başına TEKtir: aynı tenant'ta iki dosya aynı anda ilk kez
 * ofis yaratmaya çalışırsa biri diğerini bekler — bu yeni bir durum değil (ofis yazması AK-2 ardılı
 * ile zaten transaction içindeydi), fakat bekleme artık dosya transaction'ı boyunca sürebilir.
 * `maxWait` (havuzdan bağlantı bekleme) 15 sn, `timeout` (transaction ömrü) 20 sn seçildi: ölçülen
 * gerçek süreyi (bkz. db-gated spec) büyük çarpanla aşar, ama sonsuz beklemeye de izin vermez.
 */
const CASE_CREATE_TRANSACTION_OPTIONS = { maxWait: 15_000, timeout: 20_000 } as const;

/** K3-L Faz 2b: POST /cases içinde oluşturulan çek kaydı (commit sonrası K3 talebi girdisi). */
export interface CreatedCekInstrumentRef {
  readonly id: string;
  readonly amount: number;
  readonly currency: string;
  readonly isBounced: boolean;
  readonly bounceDate: string | null;
}

export interface CheckPenaltyFormationResult {
  readonly instrumentId: string;
  readonly status: 'REQUESTED' | 'REPLAYED' | 'REJECTED' | 'SKIPPED';
  readonly approvalRequestId?: string;
  readonly approvalStatus?: string;
  readonly errorCode?: string;
  readonly message?: string;
}

export interface CheckPenaltyFormationOutcome {
  readonly requested: true;
  /** Tazminat TASLAKTIR: kesin kalem yalnız K3 onayıyla oluşur; iç onay dosyalama değildir */
  readonly taslak: true;
  readonly uyari: string;
  readonly serverPreviewHash: string | null;
  readonly clientPreviewHash: string | null;
  readonly tazminat: unknown;
  readonly results: readonly CheckPenaltyFormationResult[];
  readonly skippedReason?: string;
  readonly message?: string;
}

/**
 * K3-L KP-2 — hesap özetinde dosya faiz türü ve kaynağı. Kaynağı doğrulanamayan YASAL (eski şema varsayılanı olabilir)
 * uyarıyla döner; tür DEĞİŞTİRİLMEZ, geçersiz sayılmaz.
 */
function buildDosyaFaizTuru(interestType: unknown, metadata: unknown): {
  tur: string | null;
  kaynak: "ACIK_SECIM" | "SISTEM_VARSAYILANI" | "DOGRULANAMADI";
  uyari: string | null;
} {
  const source = readCaseInterestTypeSource(metadata);
  const kaynak = source === "REQUEST_EXPLICIT" ? "ACIK_SECIM" : source === "SYSTEM_DEFAULT" ? "SISTEM_VARSAYILANI" : "DOGRULANAMADI";
  return {
    tur: typeof interestType === "string" ? interestType : null,
    kaynak,
    uyari: isUnconfirmedDefaultLegalInterest(interestType, metadata)
      ? kaynak === "SISTEM_VARSAYILANI"
        ? "Dosya faiz türü açılışta seçilmedi; sistem varsayılanı (Yasal) uygulandı. Kesin tercih sayılmaz; hesap Yasal faizle yapılıyor."
        : "Dosya faiz türünün (Yasal) kaynağı doğrulanamadı; eski varsayılan olabilir. Geçersiz sayılmadı ve değiştirilmedi; hesap Yasal faizle yapılıyor."
      : null,
  };
}

/** Mali hareketi olan dosyada kalem silmenin yerine geçen yol (soru 68). */
const DUE_DELETE_INSTEAD = "Kalem yanlışsa düzeltin; istenmeyecekse alacak kalemini iptal edin.";

const ADDED_ORDER = [{ createdAt: "asc" as const }, { id: "asc" as const }];
const NEWEST_FIRST = [{ createdAt: "desc" as const }, { id: "desc" as const }];

@Injectable()
export class CaseService {
  private readonly logger = new Logger(CaseService.name);

  constructor(
    private prisma: PrismaService,
    private auditService: AuditService,
    @Inject(forwardRef(() => ClientInfoRequestService))
    private clientInfoRequestService: ClientInfoRequestService,
    @Inject(forwardRef(() => InterestEngineService))
    private interestEngineService: InterestEngineService,
    @Inject(forwardRef(() => ExpenseRequestService))
    private expenseRequestService: ExpenseRequestService,
    private domainEventIngestService: DomainEventIngestService,
    // G3d: tahsilat create/cancel tek otorite = CollectionService (kanonik yol:
    // closed/duplicate guard + PAYMENT_RECEIVED event + G3a ledger + CollectionAllocation).
    private collectionService: CollectionService,
    // RFA-016: inline taraf (id YOK) resolve/create için guard'lı servisler.
    private clientService: ClientService,
    private lawyerService: LawyerService,
    private debtorService: DebtorService,
    @Optional()
    private canonicalCaseBalance?: CaseBalanceService,
    @Optional()
    private claimItemWriterRouter?: ClaimItemWriterRouterService,
    // K2: dosya avukatı/personel YETKİ verme-değiştirme kapısı (F01 yazma kuralı). Yoksa fail-closed.
    @Optional()
    private officeApproval?: OfficeApprovalService,
    // K3-L Faz 2b: dosya açılışında (commit sonrası) çek tazminatı K3 onay talebi. Yoksa talep açılmaz, yanıtta raporlanır.
    @Optional()
    private cekFormation?: CekAutoGenerateFormationService,
    // F02 P3-D1 / P3-D2: dosya görünüm kapsamının TEK uygulama noktası (`office.cases.view_all` çözümü; belge uçlarıyla
    // ortak). Bayrak açıkken yoksa FAIL-CLOSED.
    @Optional()
    private caseViewScopeService?: CaseViewScopeService,
    // Açılış kalem beyanları ("faiz işler" + borçlu sorumluluğu seçimi): kabul transaction öncesi, onay talepleri commit
    // sonrası. Yoksa beyan içeren açılış FAIL-CLOSED reddedilir (dosya oluşmaz); beyansız açılış etkilenmez.
    @Optional()
    private openingClaimRequests?: CaseOpeningClaimRequestsService,
    @Optional()
    private workScope?: WorkScopePermissionService,
    // S42: harç, masraf ve vekâlet ücreti yalnız tarifeden. Yoksa bu satırlar "hesaplanamadı"dır; sabit tutar yazılmaz.
    @Optional()
    private feeEngine?: FeeEngineService,
  ) {}

  /** Çağıranlar: findAll ve findOneVisible. Dosya erişimi bağlı görevleri görme izni vermez. */
  private async embeddedTaskWhere(tenantId: string, actorUserId?: string): Promise<Prisma.TaskWhereInput> {
    if (!isTaskViewScopeEnabled()) return { tenantId };
    if (!actorUserId || !this.workScope) {
      throw new ForbiddenException({ code: "TASK_VIEW_SCOPE_UNRESOLVED", message: "Görev görünüm kapsamı çözümlenemedi" });
    }
    const resolution = await this.workScope.resolve(this.prisma, tenantId, actorUserId, TASK_VIEW_ALL_KEY);
    const scope = taskViewWhereFor(resolution, tenantId, actorUserId);
    return scope ? { tenantId, AND: [scope] } : { tenantId };
  }

  /**
   * F02 P3-D1 (owner kararı 07.11.2026; OFP-09 ikinci dilimi / E-2) — dosya LİSTE + DETAY görünüm kapsamı.
   * Bayrak (OFFICE_CASE_VIEW_SCOPE_ENABLED) KAPALI → null = bugünkü davranış (büro geneli).
   * AÇIK → `office.cases.view_all` çözümü: ALLOW (DENY yoksa) → büro geneli; DENY / NONE → varsayılan kapsam
   * (aktif Dosya Sorumlusu ∪ oluşturan ∪ CaseLawyer ∪ CaseStaff canView — caseViewScopeWhere). DENY yalnız büro geneli
   * genişlemeyi engeller, varsayılan dosya ilişkilerini kaldırmaz. Aktör kimliği ya da izin servisi yoksa FAIL-CLOSED 403.
   *
   * @remarks Çağrıldığı yerler: findAll() → GET /cases; findOneVisible() → GET /cases/:id. İç `findOne` çağrıları
   * (güncelleme / sayaç yolları) kapsam DIŞIDIR — bu dilim yalnız liste ve detay okumasını daraltır.
   * P3-D2: kural CaseViewScopeService.scopeWhere'e taşındı (belge uçlarıyla AYNI uygulama; davranış değişmedi).
   */
  private async caseViewScope(
    tenantId: string,
    actorUserId?: string,
    // Due yazımları: kapsam, yazma transaction'ı içinde (aktör satırları kilitliyken) aynı istemciyle çözülür.
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<Prisma.CaseWhereInput | null> {
    if (!isCaseViewScopeEnabled()) return null;
    if (!this.caseViewScopeService) {
      throw new ForbiddenException({ code: "CASE_VIEW_SCOPE_UNRESOLVED", message: "Dosya görünüm kapsamı çözümlenemedi" });
    }
    return this.caseViewScopeService.scopeWhere(tenantId, actorUserId, db);
  }

  /**
   * Due (dosya kalemi) yazımının YETKİLİ kararı — owner kararı 18.11.2026 (K3): yalnız aynı büroda bulunmak yetmez.
   * Yazma transaction'ı İÇİNDE, ilk yazımdan ÖNCE çalışır:
   *  1. Aktörün yetkiyi taşıyan satırları `FOR SHARE` kilitlenir: `Lawyer` → `StaffMember` → `User`
   *     (hesap kapatma ve kart bağlama ile aynı sıra) ve bu dosyadaki `CaseLawyer` / `CaseStaff` ataması. İptal (pasifleştirme,
   *     izin kaldırma, ekipten çıkarma) bu satırları UPDATE / DELETE eder: iptal önce commit ettiyse kilitli okuma
   *     yeni durumu görür → ret, yazım yok; bu kilit önce alındıysa iptal yazım commit / rollback olana dek bekler.
   *  2. Dosya kapsamı: dosya aynı büroda VE (bayrak açıksa) aktörün dosya görünüm kapsamında olmalı; değilse 404
   *     (var olmayan dosyayla aynı gövde — varlık sızmaz).
   *  3. Mali yazma yetkisi: kalem insan yazma kapısının AYNI yüklemi (avukat `casePermissions.canEditFinance`;
   *     personel `canSeeFinance` + `CaseStaff.canEdit`). Rütbe / rol / delegasyon kendiliğinden yetki ÜRETMEZ.
   *  4. Yetki geçtikten sonra dosya kilidi (COL-LOCK-001) alınır — Due ve kalem satırlarından ÖNCE (kanonik sıra).
   * Yeni yetki tanımlamaz; VIEWER sınıf düzeyi kapıda (ViewerWriteDenyGuard) zaten elenir.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - CaseService.createDue() → POST /cases/:id/dues
   * - CaseService.updateDue() → PATCH /cases/:id/dues/:dueId
   * - CaseService.deleteDue() → DELETE /cases/:id/dues/:dueId
   * </remarks>
   */
  private async assertDueWriteAuthorityInTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    caseId: string,
    actorUserId: string,
  ) {
    if (typeof actorUserId !== "string" || !actorUserId) {
      throw new DueWriteForbiddenException("HUMAN_ACTOR_NOT_ACTIVE_IN_TENANT");
    }
    await tx.$queryRaw`SELECT "id" FROM "Lawyer" WHERE "tenantId" = ${tenantId} AND "userId" = ${actorUserId} FOR SHARE`;
    await tx.$queryRaw`SELECT "id" FROM "StaffMember" WHERE "tenantId" = ${tenantId} AND "userId" = ${actorUserId} FOR SHARE`;
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "tenantId" = ${tenantId} AND "id" = ${actorUserId} FOR SHARE`;
    await tx.$queryRaw`
      SELECT cl."id" FROM "CaseLawyer" cl
      JOIN "Lawyer" l ON l."id" = cl."lawyerId"
      WHERE cl."caseId" = ${caseId} AND l."userId" = ${actorUserId}
      FOR SHARE OF cl
    `;
    await tx.$queryRaw`
      SELECT cs."id" FROM "CaseStaff" cs
      JOIN "StaffMember" s ON s."id" = cs."staffMemberId"
      WHERE cs."caseId" = ${caseId} AND s."userId" = ${actorUserId}
      FOR SHARE OF cs
    `;

    const scope = await this.caseViewScope(tenantId, actorUserId, tx);
    const caseRow = await tx.case.findFirst({
      where: { id: caseId, tenantId, ...(scope ? { AND: [scope] } : {}) },
    });
    if (!caseRow) throw new NotFoundException("Dosya bulunamadı");

    const decision = await this.requireClaimItemWriterRouter().evaluateHumanCaseFinanceWrite(
      { tenantId, caseId, actorUserId },
      tx,
    );
    if (!decision.allowed) throw new DueWriteForbiddenException(decision.reasonCode);

    // Kilit sırası deponun kanonik sırasıdır: aktör satırları + yetki → dosya kilidi (COL-LOCK-001) → satırlar.
    // Tahsilat mahsubu ve seçim onayı aynı dosya kilidini satırlardan ÖNCE alır; olay kaydı (aggregateVersion) da aynı
    // kilidi kullanır. Due yolu kilidi satırlardan sonra alsaydı bu yollarla karşılıklı kilitlenebilirdi.
    await tx.$executeRaw`
      /* COL-LOCK-001: canonical allocation lock */
      SELECT pg_advisory_xact_lock(hashtextextended(${caseId}, 0))
    `;
    return caseRow;
  }

  /**
   * K2 (owner kararı 2026-09-28) — dosya düzeyinde YETKİ verme/değiştirme (CaseLawyer.casePermissions,
   * imza yetkisi; CaseStaff.canEdit/canApprove/canView) yalnız mevcut F01 yönetim kuralıyla yapılır:
   * `isF01WriteActorAuthorized` (ADMIN veya aynı tenant + tenant ofisine bağlı, personel olmayan
   * PARTNER/MANAGER/delege avukat; VIEWER elenir). Hedef ofis, tenant'ın DB'deki tek ofisidir (B1); hedef
   * dosya/atama ayrıca aynı tenant'ta DB'den doğrulanır. Dosyadaki mali düzenleme izni (canEditFinance)
   * yetki DAĞITMA izni SAYILMAZ. Kontrol her yazmadan ÖNCE yapılır; yetkisiz istekte hiçbir satır yazılmaz.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * ///  - CaseService.updateCaseLawyer() → PATCH /cases/:id/lawyers/:caseLawyerId (casePermissions/canSign/hasSignatureAuthority)
   * ///  - CaseService.updateCaseStaff() → POST/PATCH/DELETE /cases/:id/staff (membership, roleOnCase, canEdit/canApprove/canView)
   * ///  - CaseService.addCaseLawyer() / removeCaseLawyer() → POST / DELETE /cases/:id/lawyers (ekip ÜYELİĞİ; P02 ekran teslimi 18.11.2026)
   * /// </remarks>
   */
  private async assertCanGrantCasePermissions(tenantId: string, actorUserId: string | undefined): Promise<void> {
    const allowed =
      !!actorUserId &&
      !!this.officeApproval &&
      (await this.officeApproval.isF01WriteActorAuthorized(actorUserId, tenantId));
    if (!allowed) {
      throw new ForbiddenException({
        code: "CASE_PERMISSION_GRANT_FORBIDDEN",
        message:
          "Dosya yetkilerini verme/değiştirme yalnız ofis yönetim yetkisi (ADMIN veya PARTNER/MANAGER/yetkilendirilmiş avukat) ile yapılabilir.",
      });
    }
  }

  /**
   * K4-2 (owner GO 2026-09-28) — yetki alanı YAZISI, F01 yetkisinin kilitli yeniden değerlendirmesiyle AYNI
   * transaction'da yapılır. `assertCanGrantCasePermissions` tx dışında ucuz erken-fail olarak kalır; yetkili karar
   * budur. Yetki dağıtımı, sonrasında ClaimItem onayı gerekse bile yetki kapısını AÇTIĞI için bağımsız bir yetki
   * değişikliğidir; iptal edilmiş bir aktörün son dağıtımı kalıcı olamaz. Yetki alanı yoksa yol DEĞİŞMEZ.
   */
  private async withCasePermissionGrantAuthority<T>(
    tenantId: string,
    actorUserId: string | undefined,
    grantsPermission: boolean,
    write: (db: Prisma.TransactionClient | PrismaService) => Promise<T>,
  ): Promise<T> {
    if (!grantsPermission) return write(this.prisma);
    return this.prisma.$transaction(async (tx) => {
      await this.assertCasePermissionGrantAuthorityInTx(tx, tenantId, actorUserId);
      return write(tx);
    });
  }

  /**
   * F01 yönetim yetkisinin KİLİTLİ yeniden değerlendirmesi, çağıranın açtığı transaction içinde. Yazıdan ÖNCE
   * çağrılır; yetki bu arada geri alındıysa yazı yapılmadan 403. `withCasePermissionGrantAuthority` ve kendi
   * transaction'ını açan yollar (ekipten avukat çıkarma: K7.3 kapsam geri alımıyla aynı işlem) bunu kullanır.
   */
  private async assertCasePermissionGrantAuthorityInTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    actorUserId: string | undefined,
  ): Promise<void> {
    const allowed =
      !!actorUserId &&
      !!this.officeApproval &&
      (await this.officeApproval.isF01WriteActorAuthorizedInTx(tx, actorUserId, tenantId));
    if (!allowed) {
      throw new ForbiddenException({
        code: "CASE_PERMISSION_GRANT_FORBIDDEN",
        message:
          "Dosya yetkilerini verme/değiştirme yalnız ofis yönetim yetkisi (ADMIN veya PARTNER/MANAGER/yetkilendirilmiş avukat) ile yapılabilir.",
      });
    }
  }

  /**
   * Çağrıldığı yerler: removeCaseLawyer, removeCaseStaff, updateCaseStaff (canView kaybı).
   * K7.3 öznesi ve aktör F01 denetiminden önce ayrılışla aynı sırada kilitlenir.
   * Boş hesap bağı da kart kilidi altında tekrar doğrulanır.
   */
  private async lockMembershipRevocationInTx(
    tx: Prisma.TransactionClient, tenantId: string, actorUserId: string,
    cardType: "LAWYER" | "STAFF", cardId: string, expectedUserId: string | null,
  ) {
    const card = await lockPeople(tx, { tenantId, actorUserId, cardType, cardId }, []);
    if (card.userId !== expectedUserId) throw new ConflictException("Üyenin hesap bağlantısı değişti. Listeyi yenileyin.");
    await this.assertCasePermissionGrantAuthorityInTx(tx, tenantId, actorUserId);
  }

  /**
   * Çağrıldığı yerler: create, addCaseLawyer, addCaseStaff.
   * Aktör, operasyon sorumlusu ve yeni ekip aynı sırada kilitlenir. F01 ve operasyon
   * kontrolleri User'a geçmeden önce iki kart türü de kilit altında olmalıdır.
   * Hesap bağı veya canBeResponsible, ekip üyeliğine yeni koşul değildir.
   */
  private async lockTeamEntriesInTx(
    tx: Prisma.TransactionClient, tenantId: string, actorId: string,
    input: {
      lawyerIds?: string[]; staffIds?: string[]; opening?: boolean;
      defaultLawyers?: boolean; defaultStaff?: boolean;
      responsibleLawyerId?: string | null; responsibleStaffId?: string | null;
    },
  ) {
    type Row = { id: string; isActive: boolean; isDefaultForNewCases: boolean };
    const lawyerIds = new Set(input.lawyerIds);
    const staffIds = new Set(input.staffIds);
    const lawyers = await tx.$queryRaw<Row[]>`
      SELECT "id", "isActive", "isDefaultForNewCases" FROM "Lawyer" WHERE "tenantId" = ${tenantId}
        AND ("userId" = ${actorId} OR "id" = ${input.responsibleLawyerId ?? null}
          OR "id" = ANY(${[...lawyerIds]}::text[]) OR (${!!input.defaultLawyers} AND "isDefaultForNewCases" AND "isActive"))
        ORDER BY "id" FOR SHARE`;
    const staff = await tx.$queryRaw<Row[]>`
      SELECT "id", "isActive", "isDefaultForNewCases" FROM "StaffMember" WHERE "tenantId" = ${tenantId}
        AND ("userId" = ${actorId} OR "id" = ${input.responsibleStaffId ?? null}
          OR "id" = ANY(${[...staffIds]}::text[]) OR (${!!input.defaultStaff} AND "isDefaultForNewCases" AND "isActive"))
        ORDER BY "id" FOR SHARE`;
    const check = async (kind: 'LAWYER' | 'STAFF', rows: Row[], ids: Set<string>, defaults?: boolean) => {
      const cards = new Map(rows.map(row => [row.id, row]));
      if (input.opening && kind === 'STAFF') {
        const missing = [...ids].filter(id => !cards.has(id));
        if (missing.length) throw new BadRequestException(`Geçersiz veya başka tenant'a ait personel: ${missing.join(', ')}`);
      }
      for (const id of ids) {
        const card = cards.get(id);
        if (!card) throw new NotFoundException(kind === 'LAWYER' ? 'Avukat bulunamadı' : 'Personel bulunamadı');
        if (!card.isActive) throw new BadRequestException(kind === 'LAWYER'
          ? 'Pasif avukat dosya ekibine eklenemez.' : 'Pasif personel dosya ekibine eklenemez.');
        await assertNotOffboardingInTx(tx, tenantId, kind, id);
      }
      // Açık seçim reddedilebilir. Otomatik eklemede dondurulmuş kart atlanır,
      // fakat sonradan eklenen bir varsayılanı ayırmak için kilitli kümede kalır.
      if (defaults) {
        for (const row of rows) if (row.isDefaultForNewCases && row.isActive) ids.add(row.id);
      }
    };
    await check('LAWYER', lawyers, lawyerIds, input.defaultLawyers);
    await check('STAFF', staff, staffIds, input.defaultStaff);
    return { lawyerIds, staffIds };
  }

  /**
   * K-EK-17: pasif müvekkille dosya açılamaz. Müvekkil satırları `FOR SHARE` okunur: eşzamanlı pasifleştirme ya önce
   * tamamlanır ve görülür ya da dosya açılışını bekler. Alacaklı ve ortak alacaklılar ile tarihsel aktarım aynı kuraldadır.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - CaseService.create() → POST /cases, POST /cases/historical-import (dosya satırı yazılmadan önce, aynı işlemde)
   * </remarks>
   */
  private async assertClientsActiveInTx(tx: Prisma.TransactionClient, tenantId: string, clientIds: string[]): Promise<void> {
    if (clientIds.length === 0) return;
    const rows = await tx.$queryRaw<Array<{ id: string; isActive: boolean }>>`
      SELECT "id", "isActive" FROM "Client"
      WHERE "tenantId" = ${tenantId} AND "id" IN (${Prisma.join([...new Set(clientIds)])})
      ORDER BY "id" FOR SHARE`;
    if (rows.some((row) => row.isActive === false)) {
      throw new ConflictException({
        code: "CASE_CLIENT_INACTIVE",
        message: `Pasif müvekkille dosya açılamaz; önce müvekkili etkinleştirin. ${CLIENT_REACTIVATION_UNAVAILABLE}`,
      });
    }
  }

  private requireClaimItemWriterRouter(): ClaimItemWriterRouterService {
    if (!this.claimItemWriterRouter) {
      throw new ConflictException("ClaimItem writer router kullanıma hazır değil");
    }
    return this.claimItemWriterRouter;
  }

  /**
   * Açılış kalem beyanlarının transaction ÖNCESİ kabulü. Beyan yoksa `null` (açılış bugünkü gibidir).
   * Tarihsel aktarım bu beyanları taşımaz; servis bağlı değilken beyan içeren açılış fail-closed reddedilir.
   *
   * <remarks>
   * Cagrildigi yerler:
   * - CaseService.create() → POST /cases (hiçbir yazmadan önce)
   * </remarks>
   */
  private assertOpeningClaimRequestsAdmissible(dto: CreateCaseDto, historicalImport: boolean): OpeningClaimPlan | null {
    const requests = dto.openingClaimRequests;
    if (!hasOpeningClaimRequests(requests)) return null;
    if (historicalImport) {
      throw new BadRequestException({
        code: "OPENING_CLAIM_REQUESTS_NOT_SUPPORTED",
        message: "Tarihsel aktarımda açılış kalem beyanı gönderilemez.",
      });
    }
    if (!this.openingClaimRequests) {
      throw new ConflictException({
        code: "OPENING_CLAIM_REQUESTS_UNAVAILABLE",
        message: "Açılış kalem beyanları bu ortamda işlenemiyor; dosya oluşturulmadı.",
      });
    }
    return this.openingClaimRequests.assertAdmissible(dto);
  }

  private assertDueCreationAdmission(dues: ReadonlyArray<Pick<DueDto, "type" | "attorneyFeeBasis" | "commissionBasis"> & NafakaPeriodInput>): void {
    assertNafakaPeriods(dues);
    if (dues.some((due) => due.type === DueType.OTHER)) {
      throw new BadRequestException({
        code: "UNSUPPORTED_COMPONENT",
        message: "Due component is not supported for new ClaimItem formation.",
      });
    }
    // Vekâlet ücreti kaynağı yalnız VEKALET_UCRETI Due'sunda (→ ATTORNEY_FEE kalem); yazımdan ÖNCE fail-closed.
    for (const due of dues) {
      const itemType = due.attorneyFeeBasis == null ? null : mapDueTypeToClaimItemType(due.type as DueType);
      assertAttorneyFeeBasisMatchesItemType(itemType, due.attorneyFeeBasis);
      if (due.commissionBasis != null && due.type !== DueType.KOMISYON) {
        throw new BadRequestException({ code: "COMMISSION_BASIS_ITEM_TYPE_MISMATCH", message: "Komisyon dayanağı yalnız komisyon kaleminde yazılabilir." });
      }
    }
  }

  /**
   * Dosya açılışı evrak kabul kapısı (fail-closed) — MANUAL ve OCR kaynakları.
   * Web evrak kaydını dues[]'a koymadan instruments[]'a taşır (manuel çek/senet; çoklu OCR evrakı).
   * Bu yüzden tek bir kaydın ATLANMASI, bedelin ne CaseInstrument ne PRINCIPAL ClaimItem ne Due
   * olarak yazılması (eksik anapara) demektir. Kural: TEK kayıt bile işlenemiyorsa TÜM açılış reddedilir.
   *  1) Kaynak bayrağı kapalı: MANUAL → `MANUAL_CASE_INSTRUMENTS`, OCR / kaynak tanımsız →
   *     `OCR_MULTI_INSTRUMENT`. Kod: MANUAL_CASE_INSTRUMENTS_DISABLED · OCR_CASE_INSTRUMENTS_DISABLED ·
   *     ikisi birden CASE_INSTRUMENT_SOURCES_DISABLED (sayılar: yalnız reddedilen kayıtlar).
   *  2) Kayıt CaseInstrument'a dönüştürülemiyor (FATURA/DIGER veya zorunlu alan eksik) →
   *     CASE_INSTRUMENT_UNPROCESSABLE (kayıt sırası + gerekçe).
   * Kaynak yeniden sınıflandırılmaz, bayrak aşılmaz. Evraksız istek (instruments boş) etkilenmez.
   *
   * @remarks Çağrıldığı yerler:
   * - CaseService.create() → POST /cases (tx ve sorgu ÖNCESİ; dosya/taraf/evrak/kalem/K3 talebi hiç oluşmaz)
   * - CaseService.createInstrumentsAndClaims() → tx içi savunma katmanı (hata tx'i geri alır)
   */
  private assertCaseInstrumentAdmission(
    instruments: ReadonlyArray<CaseInstrumentInputDto>,
    enabled: { ocr: boolean; manual: boolean },
  ): void {
    if (instruments.length === 0) return;
    const sourceOf = (input: CaseInstrumentInputDto): "MANUAL" | "OCR" =>
      input?.source === CaseInstrumentSource.MANUAL ? "MANUAL" : "OCR";

    const manualBlocked = enabled.manual ? 0 : instruments.filter((i) => sourceOf(i) === "MANUAL").length;
    const ocrBlocked = enabled.ocr ? 0 : instruments.filter((i) => sourceOf(i) === "OCR").length;
    if (manualBlocked > 0 || ocrBlocked > 0) {
      const both = manualBlocked > 0 && ocrBlocked > 0;
      const code = both
        ? "CASE_INSTRUMENT_SOURCES_DISABLED"
        : manualBlocked > 0
          ? "MANUAL_CASE_INSTRUMENTS_DISABLED"
          : "OCR_CASE_INSTRUMENTS_DISABLED";
      const detail = both
        ? `Manuel çek/senet ve taranan (OCR) evrak kaydı bu sunucuda kapalı. ${manualBlocked} manuel ve ${ocrBlocked} taranan evrak`
        : manualBlocked > 0
          ? `Manuel çek/senet kaydı bu sunucuda kapalı (MANUAL_CASE_INSTRUMENTS). ${manualBlocked} çek/senet kalemi`
          : `Taranan (OCR) evrak kaydı bu sunucuda kapalı (OCR_MULTI_INSTRUMENT). ${ocrBlocked} taranan evrak`;
      throw new BadRequestException({
        code,
        message: `${detail} dosyaya yazılamayacağı için takip oluşturulmadı.`,
        disabledSources: [...(manualBlocked > 0 ? ["MANUAL"] : []), ...(ocrBlocked > 0 ? ["OCR"] : [])],
        manualInstrumentCount: manualBlocked,
        ocrInstrumentCount: ocrBlocked,
      });
    }

    const unprocessable = instruments.flatMap((input, index) => {
      const reason = caseInstrumentRejectionReason(input);
      return reason === null ? [] : [{ index, source: sourceOf(input), type: input.type, reason }];
    });
    // S41: ibraz günü sorunu evrak eksikliği gibi anlatılmaz; kullanıcı hangi alanı düzelteceğini görür
    const presentmentProblem: Partial<Record<string, string>> = {
      PRESENTMENT_SOURCE_MISSING: "ibraz gününün dayanağı yazılmamış. Dayanağı yazın ya da ibraz gününü boş bırakın",
      PRESENTMENT_DAY_MISSING: "ibraz günü dayanağı yazılmış ama günü boş. İbraz gününü yazın ya da dayanağı silin",
      PRESENTMENT_DAY_INVALID: "ibraz günü geçerli bir gün değil. İbraz gününü düzeltin",
      PRESENTMENT_ONLY_FOR_CHECK: "ibraz günü yazılmış ama evrak çek değil. İbraz gününü silin",
    };
    const presentment = unprocessable.find(({ reason }) => presentmentProblem[reason]);
    if (presentment) {
      throw new BadRequestException({
        code: "CASE_INSTRUMENT_UNPROCESSABLE",
        message: `${instruments[presentment.index].documentNo} numaralı evrakta ${presentmentProblem[presentment.reason]}; takip oluşturulmadı.`,
        items: unprocessable,
      });
    }
    const future = unprocessable.filter(({ reason }) => reason === "PRESENTMENT_DAY_IN_FUTURE");
    if (future.length > 0 && future.length === unprocessable.length) {
      throw new BadRequestException({
        code: "CASE_INSTRUMENT_UNPROCESSABLE",
        message:
          `${future.map(({ index }) => instruments[index].documentNo).join(", ")} numaralı çekin ibraz günü bugünden sonra yazılmış. ` +
          "Faiz ibraz gününden başladığı için takip oluşturulmadı; ibraz gününü düzeltin.",
        items: unprocessable,
      });
    }
    if (unprocessable.length > 0) {
      throw new BadRequestException({
        code: "CASE_INSTRUMENT_UNPROCESSABLE",
        message:
          `${unprocessable.length} evrak kaydı dosyaya işlenemiyor (kambiyo senedi değil veya zorunlu alan eksik); ` +
          `evrak ve anapara kaybolmasın diye takip oluşturulmadı.`,
        items: unprocessable,
      });
    }
  }

  private assertDuePatchAdmission(current: DueType, requested?: DueType): void {
    if (requested === undefined) return;
    if (
      requested === null ||
      (typeof requested === "string" && requested.trim() === "") ||
      !Object.values(DueType).includes(requested as DueType) ||
      requested === DueType.OTHER ||
      current === DueType.OTHER
    ) {
      throw new BadRequestException({
        code: "UNSUPPORTED_COMPONENT",
        message: "Due component is not supported for new ClaimItem formation.",
      });
    }
  }

  /**
   * RFA-016: case.create içindeki inline-yeni taraflar (id YOK) için guard'lı resolve/create.
   * Guard mantığı tek-kaynak kalır (replike edilmez), exact/identity eşleşmesi mevcut kaydı reuse
   * eder → silent duplicate önlenir. dto party'lerin `.id` alanı yerinde set edilir; case tx'indeki
   * döngüler artık yalnız id kullanır (tx.X.create YOK).
   *
   * DAR ATOMİKLİK (owner GO 2026-09-12) — eski adı `resolveInlinePartiesInTx`'ti ve gerçekten
   * transaction ÖNCESİ çağrılıyordu: her servis KENDİ transaction'ını açıp bağımsız commit ediyordu,
   * sonraki adımdaki hata (yetki reddi, borçlu/adres sahiplik reddi, `fileNumber` P2002, FK, domain
   * event, tx timeout) dosyayı geri alırken taraf/ofis/adres/audit satırlarını KALICI bırakıyordu.
   * Artık `txCtx` ile dosya transaction'ının İÇİNDEN çağrılır ve tüm taraf yazmaları aynı
   * transaction'a katılır. `txCtx` VERİLMEDİĞİNDE (doğrudan çağıran testler) davranış eskisi gibidir:
   * her servis kendi transaction'ını açar.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - CaseService.create() → POST /cases (Yeni Takip sihirbazı: inline-yeni müvekkil/avukat/borçlu),
   *   dosya `$transaction`'ının İLK adımı olarak.
   * </remarks>
   */
  private async resolveInlinePartiesInTx(
    tenantId: string,
    dto: CreateCaseDto,
    // OWN-13 I02-R1: POST /cases içinden yapılan inline müvekkil oluşturma bir CLIENT
    // mutasyonudur ve D01 yetkisine tabidir. "Servis-içi çağrı" GÜVENİLİR çağrı DEMEK
    // DEĞİLDİR — bu yol kullanıcı tarafından dolaylı tetiklenir. Actor bağlamı zorunlu.
    clientMutationActor: ClientMutationActorContext,
    txCtx?: PartyWriteTxContext,
    visibleCase?: Prisma.CaseWhereInput,
  ): Promise<void> {
    // R06b S2: adsız alacaklı ilk yazmadan önce reddedilir. Tek kelimelik ad geçerlidir (POST /clients'taki ad ve soyad şartı burada yok).
    if (dto.creditors?.some((creditor) => !creditor.id && !creditor.name?.trim())) throw new BadRequestException("Alacaklının adı zorunludur");

    // 0) AK-1a + AK-2 (owner GO 2026-09-10): avukat tarafının YETKİ reddi İLK kalıcı yazmadan ÖNCE verilir
    //    (fail-fast); önceden müvekkil yazılıp sonraki adımda avukat 403'ü dönebiliyordu.
    //    Transaction refactor'ı DEĞİLDİR: yalnız yetki kararı öne alınır, create kendi kontrollerini yine uygular.
    //    OFFICE yazması yoksa (yalnız mevcut avukat id'si) bu ön kontrol devreye girmez.
    const inlineLawyers = (dto.lawyers ?? []).filter((l) => !l.id && l.name && l.surname);
    if (inlineLawyers.length > 0) {
      assertOfficeWriteRole(clientMutationActor?.role); // AK-1a: VIEWER OFFICE'e yazamaz
      for (const l of inlineLawyers) {
        // AK-2 — ortak transaction'da ön kontrol de AYNI client'tan okur: yetki kararı ile create
        // aynı snapshot üzerinde konuşur (yarış penceresi daralır, ikinci bağlantı istenmez).
        // Yetkili kullanıcıya inceleme yanıtı verilebilir. Ön kontrol hiçbir kartı etkinleştirmez.
        const reviewer = clientMutationActor?.userId
          ? { userId: clientMutationActor.userId, role: clientMutationActor.role }
          : undefined;
        await this.lawyerService.assertCreateAuthorized(tenantId, this.toInlineLawyerCreateData(l), reviewer, txCtx);
      }
    }

    // 1) Avukat: doğrulanmış aktif kayıt bağlanır. İnceleme gerekiyorsa aynı işlem geri alınır.
    if (dto.lawyers?.length) {
      for (const l of dto.lawyers) {
        if (l.id || !l.name || !l.surname) continue;
        // AK-2: yetki aktörü GEÇİLMEZ — yanıt F01 projeksiyonuna girer ve yetkisiz aktörde `id`yi düşürür
        // (inline bağ kopar). Dosyayı açan kullanıcı YALNIZ audit atfı olarak geçer; bu gövdede ayrıcalıklı
        // alan yoktur, H2 tetiklenmez. Gövde, adım 0 ön kontrolüyle AYNI eşlemeden gelir.
        const resolved: any = await this.lawyerService.create(
          tenantId,
          this.toInlineLawyerCreateData(l),
          undefined,
          { userId: clientMutationActor?.userId || undefined },
          txCtx,
        );
        l.id = resolved.id;
      }
    }

    // 2) Müvekkil (creditor) — ClientService.create: identity (tckn/vkn) eşleşmesi → CL-R04 (owner 2026-10-29/30):
    //    aktörün K16 okuma kapsamındaki AKTİF mevcut kayıt bağlanır (maskeli dönüş; yalnız id kullanılır); kapsam DIŞI
    //    (aktif/pasif) ya da kapsam içi PASİF kayıt 409 fırlatır → bu transaction GERİ ALINIR: dava, taraf bağı ve hiçbir iş
    //    kaydı yazılmaz (bağlama = işlem yetkisi ∧ müvekkil kapsamı; dava açarak kapsam GENİŞLETİLEMEZ). Create üzerinden
    //    reaktivasyon YOK. Kimliksizde fuzzy YOK (Müvekkil=TCKN kontratı).
    if (dto.creditors?.length) {
      for (const c of dto.creditors) {
        if (c.id || !c.name) continue;
        const isCompany = c.type === "COMPANY";
        const parts = c.name.trim().split(/\s+/);
        const resolved: any = await this.clientService.create(tenantId, {
          type: c.type,
          name: c.name,
          firstName: !isCompany ? (parts.length > 1 ? parts.slice(0, -1).join(" ") : c.name.trim()) : undefined,
          lastName: !isCompany && parts.length > 1 ? parts[parts.length - 1] : undefined,
          companyName: isCompany ? c.name : undefined,
          tckn: !isCompany ? c.identityNo : undefined,
          vkn: isCompany ? c.identityNo : undefined,
          taxOffice: c.taxOffice,
          phone: c.phone,
          email: c.email,
          address: c.address,
        }, clientMutationActor, txCtx).catch((error: unknown) => {
          // K-EK-17: kapsam içi pasif kayıtla eşleşme — kod aynı kalır, ileti dosyayı açana ne yapacağını söyler.
          const body = error instanceof ConflictException ? error.getResponse() : null;
          if (body && typeof body === "object" && (body as { code?: unknown }).code === "DUPLICATE_IDENTITY_INACTIVE") {
            throw new ConflictException({
              ...body,
              message: `Bu kimlik numarası pasif bir müvekkile ait; dosya açmak için önce müvekkili etkinleştirin. ${CLIENT_REACTIVATION_UNAVAILABLE}`,
            });
          }
          throw error;
        });
        c.id = resolved.id;
      }
    }

    // 3) Legacy borçlu (yalnız caseDebtors yoksa kullanılır; UI=NO ama API kapısı açık → guard'a çevrildi).
    //    DebtorService.create THROW eder: DUPLICATE_IDENTITY → mevcut reuse (client ile tutarlı);
    //    SIMILAR_NAME_REVIEW (kimliksiz isim) → case-create'te interaktif review yok → forceCreate
    //    (iki gerçek aynı-isimli borçlu meşru, IR-0). NOT: legacy `address` (deprecated JSON) artık
    //    taşınmaz; kanonik adres = DebtorAddress (legacy yol UI=NO).
    if (!dto.caseDebtors?.length && dto.debtors?.length) {
      // Aynı kimlikleri ters sırayla taşıyan iki açılış birbirini beklemesin: kimlik kilitleri baştan, sabit sırayla alınır.
      const inlineIdentities = dto.debtors.filter((d) => !d.id && d.name && d.identityNo).map((d) => d.identityNo);
      if (txCtx && inlineIdentities.length) await lockDebtorIdentitiesInTx(txCtx.tx, tenantId, inlineIdentities);
      const resolvedHere = new Set<string>(); // bu istekte çözülen borçlular: ikinci kez çıkan satır yinelemedir, görünmeyen kayıt değil
      for (const d of dto.debtors) {
        if (d.id || !d.name) continue;
        const isCompany = d.type === "COMPANY";
        const parts = d.name.trim().split(/\s+/);
        const mapped: any = {
          type: isCompany ? DebtorType.COMPANY : DebtorType.INDIVIDUAL,
          ...(isCompany
            ? { companyName: d.name, vkn: d.identityNo, taxOffice: d.taxOffice }
            : {
                firstName: parts.length > 1 ? parts.slice(0, -1).join(" ") : d.name.trim(),
                lastName: parts.length > 1 ? parts[parts.length - 1] : "",
                tckn: d.identityNo,
              }),
          phone: d.phone,
          email: d.email,
        };
        try {
          const resolved: any = await this.debtorService.create(tenantId, mapped, undefined, txCtx);
          d.id = resolved.id;
        } catch (e: any) {
          const body = e?.response ?? e;
          if (body?.code === "DUPLICATE_IDENTITY" && body?.existingDebtor?.id) {
            const existingId: string = body.existingDebtor.id;
            if (resolvedHere.has(existingId)) throw new ConflictException("Aynı borçlu listede birden çok kez yer alıyor; dosya açılmadı.");
            const actorUserId = clientMutationActor?.userId || undefined;
            // R06b S25: aktöre görünmeyen kayıt kimlik numarasıyla bağlanmaz; nötr ret, ayrıntı yalnız denetim izinde.
            if ((await debtorIdsOutsideViewScope(txCtx?.tx ?? this.prisma, tenantId, actorUserId, [existingId], visibleCase)).length) {
              await this.auditService.log({
                tenantId, action: DEBTOR_REVIEW_REQUIRED, entityType: "DEBTOR", entityId: existingId, userId: actorUserId, metadata: { operation: "CASE_OPENING" },
              });
              throw debtorReviewRequired();
            }
            d.id = existingId; // kimlik eşleşmesi → mevcut reuse
          } else if (body?.code === "SIMILAR_NAME_REVIEW") {
            const forced: any = await this.debtorService.create(tenantId, { ...mapped, forceCreate: true }, undefined, txCtx);
            d.id = forced.id;
          } else {
            throw e;
          }
        }
        if (d.id) resolvedHere.add(d.id);
      }
    }
  }

  /** Dosya içi yeni avukatın LawyerService gövdesi — create çağrısı ve adım 0 ön kontrolünün ORTAK eşlemesi. */
  private toInlineLawyerCreateData(l: NonNullable<CreateCaseDto["lawyers"]>[number]) {
    return {
      name: l.name, surname: l.surname, tckn: l.tckn, gender: l.gender,
      barNumber: l.barNumber, barCity: l.barCity, tbbNo: l.tbbNo,
      vergiDairesi: l.vergiDairesi, vergiNo: l.vergiNo,
      phone: l.phone, email: l.email, bankName: l.bankName, iban: l.iban,
      isInHouseCounsel: l.isInHouseCounsel, isEmployee: l.isEmployee, canSign: l.canSign,
    };
  }

  /** İstekteki kimlik başvurularını (`kimlik-ref:…`) çözülmüş Debtor.id ile değiştirir; aynı borçlu aynı rolle iki kez çıkarsa 409. */
  private bindIdentityReferences(dto: CreateCaseDto, debtorIdByRef: ReadonlyMap<string, string>): CreateCaseDto {
    const bind = (id: string) => debtorIdByRef.get(id) ?? id;
    const caseDebtors = (dto.caseDebtors ?? []).map((row) => ({
      ...row, debtorId: bind(row.debtorId), ...(row.avalForDebtorId ? { avalForDebtorId: bind(row.avalForDebtorId.trim()) } : {}),
    }));
    if (new Set(caseDebtors.map((row) => `${row.debtorId}|${row.role || "ASIL_BORCLU"}`)).size < caseDebtors.length) {
      throw new ConflictException("Aynı borçlu listede aynı rolle birden çok kez yer alıyor; dosya açılmadı.");
    }
    const penalty = dto.checkPenaltyFormation;
    return {
      ...dto,
      caseDebtors,
      ...(penalty?.pursuedDebtorIds ? { checkPenaltyFormation: { ...penalty, pursuedDebtorIds: penalty.pursuedDebtorIds.map(bind) } } : {}),
    };
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CaseService.create() → POST /cases (transaction öncesi mevcut borçlu/adres ownership guard)
  /// </remarks>
  private async validateDebtorOwnershipBeforeCreate(
    tenantId: string, dto: CreateCaseDto, visibleCase?: Prisma.CaseWhereInput, actorUserId?: string,
  ): Promise<void> {
    const caseDebtorLinks = (dto.caseDebtors || [])
      .filter((caseDebtor) => !!caseDebtor.debtorId)
      .map((caseDebtor) => ({
        debtorId: caseDebtor.debtorId,
        selectedAddressId: caseDebtor.selectedAddressId,
        addressReason: caseDebtor.addressReason,
        addressBasis: caseDebtor.addressBasis,
      }));

    const legacyDebtorLinks = !dto.caseDebtors?.length
      ? (dto.debtors || [])
          .filter((debtor) => !!debtor.id)
          .map((debtor) => ({
            debtorId: debtor.id!,
            selectedAddressId: undefined,
          }))
      : [];

    const debtorLinks = [...caseDebtorLinks, ...legacyDebtorLinks];
    if (debtorLinks.length === 0) return;

    const debtorIds = Array.from(new Set(debtorLinks.map((link) => link.debtorId)));
    const ownedDebtors = await this.prisma.debtor.findMany({
      where: { id: { in: debtorIds }, tenantId },
      select: { id: true },
    });
    const ownedDebtorIds = new Set(ownedDebtors.map((debtor) => debtor.id));
    const missingDebtorId = debtorIds.find((debtorId) => !ownedDebtorIds.has(debtorId));

    if (missingDebtorId) {
      throw new NotFoundException("Borçlu bulunamadı");
    }
    await assertDebtorsInViewScope(this.prisma, tenantId, actorUserId, debtorIds, visibleCase); // R06b S25

    const addressLinks = debtorLinks.filter((link) => !!link.selectedAddressId);
    if (addressLinks.length === 0) return;

    const selectedAddressIds = Array.from(new Set(addressLinks.map((link) => link.selectedAddressId!)));
    const addresses = await this.prisma.debtorAddress.findMany({
      where: { id: { in: selectedAddressIds } },
      select: { id: true, debtorId: true, ...ADDRESS_ORIGIN_SELECT },
    });
    const addressById = new Map(addresses.map((address) => [address.id, address]));

    for (const link of addressLinks) {
      const address = addressById.get(link.selectedAddressId!);
      if (address?.debtorId !== link.debtorId) {
        throw new NotFoundException("Adres bulunamadı veya bu borçluya ait değil");
      }
      justifyForeignAddress(address, link as AddressJustificationInput); // R06b S21 K6: hiçbir kayıt yazılmadan reddedilir; işlemde yeniden denetlenip kayda geçer
    }
  }

  /**
   * Vekalet kontrolü - müvekkil ve avukat arasında geçerli vekalet var mı?
   */
  private async checkPoaValidity(clientId: string, lawyerId: string): Promise<{ valid: boolean; message?: string }> {
    const now = new Date();
    
    const validPoa = await this.prisma.clientPowerOfAttorney.findFirst({
      where: {
        clientId,
        status: "ACTIVE",
        isActive: true,
        lawyers: {
          some: { lawyerId },
        },
        OR: [
          { isLimited: false },
          { isLimited: true, validUntil: { gte: now } },
        ],
      },
      include: {
        client: { select: { displayName: true } },
        lawyers: {
          where: { lawyerId },
          include: { lawyer: { select: { name: true, surname: true } } },
        },
      },
    });

    if (!validPoa) {
      return { valid: false, message: "Geçerli vekalet bulunamadı" };
    }

    // Süresi dolmak üzere mi kontrol et (30 gün)
    if (validPoa.isLimited && validPoa.validUntil) {
      const daysLeft = Math.ceil((validPoa.validUntil.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));
      if (daysLeft <= 30) {
        return { valid: true, message: `Vekalet ${daysLeft} gün içinde sona erecek` };
      }
    }

    return { valid: true };
  }

  /**
   * İlamlı Alt Kategori Validasyonları
   * - Nafaka + Döviz aynı anda seçilemez
   * - Döviz seçildiğinde kur tarihi zorunlu
   * - Nafaka seçildiğinde aylık tutar önerilir
   */
  private validateSubCategoryRules(dto: CreateCaseDto) {
    const { subCategory, currency, nafakaStartDate, monthlyNafakaAmount } = dto;

    // Kural 1: Nafaka + Döviz aynı anda olamaz
    if (subCategory === CaseSubCategory.NAFAKA && currency && currency !== Currency.TRY) {
      throw new BadRequestException(
        "Nafaka alacağı sadece TL cinsinden olabilir. Döviz ve nafaka aynı anda seçilemez."
      );
    }

    // Kural 2: Döviz alacağı seçildiğinde para birimi TRY olamaz
    if (subCategory === CaseSubCategory.DOVIZ && (!currency || currency === Currency.TRY)) {
      throw new BadRequestException(
        "Döviz alacağı seçildiğinde para birimi (USD, EUR, GBP, CHF) belirtilmelidir."
      );
    }

    // Kural 3: döviz talep biçimi ve kur bilgisi kendi içinde tutarlı olmalı; seçilmemişse "belirlenmedi" kalır
    const amounts = [...(dto.dues ?? []).filter((due) => due.type === DueType.PRINCIPAL), ...(dto.instruments ?? [])].map((row) => Number(row.amount));
    assertFxClaimFields({
      ...dto,
      caseDate: dto.startDate ? new Date(dto.startDate) : new Date(),
      principal: amounts.length > 0 ? amounts.reduce((sum, amount) => sum + amount, 0) : dto.principalAmount,
    });

    // Kural 4: Nafaka için başlangıç tarihi ve aylık tutar önerilir
    if (subCategory === CaseSubCategory.NAFAKA) {
      if (!nafakaStartDate) {
        // Uyarı seviyesinde - zorunlu değil
      }
      if (!monthlyNafakaAmount) {
        // Uyarı seviyesinde - zorunlu değil
      }
    }

    // Kural 5: Alt kategori otomatik belirleme (currency'ye göre)
    // Bu frontend'de yapılacak, backend sadece validasyon yapar
  }

  /**
   * Alt kategoriye göre faiz açıklaması otomatik oluştur
   */
  private generateInterestDescription(fields: FxClaimFields): string {
    if (fields.fxClaimForm) return fxClaimSentence(fields);
    switch (fields.subCategory) {
      case CaseSubCategory.NAFAKA:
        return "devam eden aylarla birlikte tahsili talebidir.";
      case CaseSubCategory.DOVIZ:
        return fxClaimSentence(fields);
      case CaseSubCategory.GENEL:
      default:
        return DEFAULT_CASE_INTEREST_DESCRIPTION;
    }
  }

  /**
   * Lookup ID'lerinin doğru tenant'a ait olduğunu kontrol et
   * Güvenlik: Başka tenant'ın lookup değerlerinin kullanılmasını engeller
   *
   * @remarks Çağrıldığı yerler:
   * - CaseService.create() → POST /cases (dosya açılışında sınıflandırma alanları, tx ve tüm yazmalardan ÖNCE)
   * - CaseService.batchUpdate() → POST /cases/batch-update
   */
  private async validateLookupIds(
    tenantId: string,
    lookupIds: {
      takipTuruId?: string | null;
      asamaId?: string | null;
      riskId?: string | null;
      durumEtiketiId?: string | null;
      mahiyetTipiId?: string | null;
    }
  ): Promise<void> {
    const validations: Promise<boolean>[] = [];

    if (lookupIds.takipTuruId) {
      validations.push(
        this.prisma.lookupTakipTuru.findFirst({
          where: { id: lookupIds.takipTuruId, tenantId },
        }).then(r => !!r)
      );
    }

    if (lookupIds.asamaId) {
      validations.push(
        this.prisma.lookupAsama.findFirst({
          where: { id: lookupIds.asamaId, tenantId },
        }).then(r => !!r)
      );
    }

    if (lookupIds.riskId) {
      validations.push(
        this.prisma.lookupRisk.findFirst({
          where: { id: lookupIds.riskId, tenantId },
        }).then(r => !!r)
      );
    }

    if (lookupIds.durumEtiketiId) {
      validations.push(
        this.prisma.lookupDurumEtiketi.findFirst({
          where: { id: lookupIds.durumEtiketiId, tenantId },
        }).then(r => !!r)
      );
    }

    if (lookupIds.mahiyetTipiId) {
      validations.push(
        this.prisma.lookupMahiyetTipi.findFirst({
          where: { id: lookupIds.mahiyetTipiId, tenantId },
        }).then(r => !!r)
      );
    }

    const results = await Promise.all(validations);
    if (results.some(r => r === false)) {
      throw new BadRequestException('Geçersiz lookup ID: Belirtilen değer bu büroya ait değil');
    }
  }

  /**
   * K3-A — istemcinin POST /cases gövdesinde verdiği MEVCUT avukat id'lerinin bu büroya ait olduğunu doğrular (tx öncesi,
   * salt okuma). Başka büroya ait ya da var olmayan id → 400; hiçbir satır yazılmaz. Yeni üyeliğin aktiflik ve
   * ayrılış denetimi kilit altında lockTeamEntriesInTx ile yapılır. Mevcut bağlar taranmaz.
   *
   * @remarks Çağrıldığı yerler:
   * - CaseService.create() → POST /cases (tx öncesi)
   */
  private async assertExistingLawyersInTenant(
    tenantId: string,
    lawyers: CreateCaseDto['lawyers'],
  ): Promise<void> {
    const ids = [...new Set((lawyers ?? []).map((l) => l.id).filter((id): id is string => !!id))];
    if (ids.length === 0) return;
    const found = await this.prisma.lawyer.findMany({ where: { id: { in: ids }, tenantId }, select: { id: true } });
    if (found.length !== ids.length) {
      throw new BadRequestException({
        code: 'CASE_LAWYER_NOT_IN_TENANT',
        message: 'Geçersiz avukat: Belirtilen avukat bu büroya ait değil; takip oluşturulmadı.',
      });
    }
  }

  /**
   * K3-A (owner GO 2026-09-30, seçenek A) — dosya açılışındaki avukat atamalarına, ofis yönetimince AÇIKÇA belirlenmiş
   * `Lawyer.defaultPermissions`'ın ANLIK kopyası (CaseLawyer.casePermissions, permissionSource=DEFAULT) yazılır.
   * Dayanak kuralı ve kopya kuralları: `case-lawyer-default-permissions.ts`. Sonraki varsayılan değişikliği bu dosyayı
   * DEĞİŞTİRMEZ; dosya bazlı değiştirme/geri alma mevcut K2 kapısıyla (PATCH /cases/:id/lawyers/:caseLawyerId) sürer.
   * Tüm kararlar (uygulanan izinler, dayanak denetim kaydı, uygulanmama nedeni) aynı tx'te TEK denetim kaydına yazılır.
   * Kesin tazminat / onay ÜRETMEZ; mali işlem kapıları (ClaimItem yazma kapısı, K3 ikinci avukat onayı) değişmez.
   *
   * @remarks Çağrıldığı yerler:
   * - CaseService.create() → POST /cases (tx içinde, avukat atamalarından sonra)
   */
  private async applyManagementDefaultPermissionsInTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    caseId: string,
    assignments: { caseLawyerId: string; lawyerId: string }[],
    userId: string,
  ): Promise<void> {
    if (assignments.length === 0) return;
    const lawyerIds = [...new Set(assignments.map((a) => a.lawyerId))];
    const lawyers = await tx.lawyer.findMany({
      where: { id: { in: lawyerIds }, tenantId },
      select: { id: true, isActive: true, defaultPermissions: true },
    });
    const lawyerById = new Map(lawyers.map((l) => [l.id, l]));
    // Avukat başına YALNIZ en son yönetim kaydı dayanaktır (daha eski kayıt, sonradan yazılmış değeri onaylamaz).
    // Sorgu, avukat kartındaki durum gösterimiyle ORTAKTIR (KP-9): gösterilen durum ile açılış kararı ayrışamaz.
    const basisByLawyer = await loadDefaultPermissionManagementBasis(tx, tenantId, lawyerIds);

    const decisions = [];
    for (const assignment of assignments) {
      const decision = decideCaseOpenDefaultPermissions({
        lawyer: lawyerById.get(assignment.lawyerId) ?? null,
        managementBasis: basisByLawyer.get(assignment.lawyerId) ?? null,
      });
      if (decision.outcome === 'APPLIED') {
        await tx.caseLawyer.update({
          where: { id: assignment.caseLawyerId },
          data: { casePermissions: decision.permissions, permissionSource: 'DEFAULT' },
        });
      }
      decisions.push({ caseLawyerId: assignment.caseLawyerId, lawyerId: assignment.lawyerId, ...decision });
    }

    await this.auditService.logInTransaction(tx, {
      tenantId,
      action: CASE_OPEN_LAWYER_PERMISSIONS_AUDIT_ACTION,
      entityType: 'CASE',
      entityId: caseId,
      userId,
      actorType: 'USER',
      metadata: { assignments: decisions },
      description: `Dosya açılışında ${decisions.filter((d) => d.outcome === 'APPLIED').length}/${decisions.length} avukat atamasına yönetimce belirlenmiş varsayılan yetki uygulandı`,
    });
  }

  /**
   * Dosya açılışında YALNIZ belgelenmiş olgusal sınıflandırma çelişkisini reddeder (kambiyo alt formu ↔ kambiyo takip türü
   * belge türü). Kural ve bilinçli olarak denetlenmeyen kombinasyonlar: `case-classification-consistency.ts`. Takip türü
   * kodu yalnız alt form kambiyo ise okunur (lookup id'si bu noktada validateLookupIds ile tenant-doğrulanmıştır).
   *
   * @remarks Çağrıldığı yerler:
   * - CaseService.create() → POST /cases (tx öncesi, validateLookupIds'ten sonra)
   */
  private async assertClassificationConsistent(tenantId: string, dto: CreateCaseDto): Promise<void> {
    if (!dto.takipTuruId || !kambiyoDocumentKindOfSubForm(dto.subType)) return;
    const takipTuru = await this.prisma.lookupTakipTuru.findFirst({
      where: { id: dto.takipTuruId, tenantId },
      select: { code: true },
    });
    const conflict = findClassificationDocumentKindConflict({ subType: dto.subType, takipTuruCode: takipTuru?.code });
    if (conflict) throw new BadRequestException(conflict);
  }

  /**
   * CASE-UPDATE-FK-TENANT: Case'e bağlanan tenant-scoped FK'lerin (Client/Court/ExecutionOffice)
   * bu tenant'a ait olduğunu doğrular. `validateLookupIds` yalnız lookup tablolarını kapsar; bu
   * üç FK dışarıda kalıyordu → tekil update()/patchFlags() cross-tenant id'yi guard'sız persist
   * ediyor, sonra `findOne` FK-join'i (client/court/executionOffice: true) başka tenant'ın tam
   * kaydını döndürüyordu (cross-tenant veri sızıntısı). Cross-tenant/geçersiz id → BadRequest.
   * null/undefined → atla (mevcut semantik korunur; "" çağıran tarafça undefined'a çevrilir).
   *
   * @remarks Çağrıldığı yerler:
   * - CaseService.create() → POST /cases (her creditor.id → clientId + courtId + executionOfficeId, tx öncesi)
   * - CaseService.update() → PUT /cases/:id (yalnız courtId; clientId CBND-1 ile generic update'ten
   *   çıkarıldı — bkz. update() içindeki yan-kapı guard'ı, clientId artık burada doğrulanmaz)
   * - CaseService.patchFlags() → PATCH /cases/:id (executionOfficeId)
   */
  private async validateCaseFkOwnership(
    tenantId: string,
    fks: { clientId?: string | null; courtId?: string | null; executionOfficeId?: string | null },
  ): Promise<void> {
    if (fks.clientId) {
      const client = await this.prisma.client.findFirst({
        where: { id: fks.clientId, tenantId },
        select: { id: true },
      });
      if (!client) {
        throw new BadRequestException('Geçersiz müvekkil: Belirtilen müvekkil bu büroya ait değil');
      }
    }
    if (fks.courtId) {
      const court = await this.prisma.court.findFirst({
        where: { id: fks.courtId, tenantId },
        select: { id: true },
      });
      if (!court) {
        throw new BadRequestException('Geçersiz mahkeme: Belirtilen mahkeme bu büroya ait değil');
      }
    }
    if (fks.executionOfficeId) {
      const office = await this.prisma.executionOffice.findFirst({
        where: { id: fks.executionOfficeId, tenantId },
        select: { id: true },
      });
      if (!office) {
        throw new BadRequestException('Geçersiz icra dairesi: Belirtilen icra dairesi bu büroya ait değil');
      }
    }
  }

  async findAll(tenantId: string, params?: { status?: string; expenseRequestStatus?: string; clientId?: string; noOwner?: boolean; legalResponsibleMissing?: boolean; responsibleLawyerId?: string; responsibleStaffId?: string; includeArchived?: boolean; search?: unknown; page?: number; limit?: number }, actorUserId?: string) {
    const { status, expenseRequestStatus, clientId, noOwner, legalResponsibleMissing, responsibleLawyerId, responsibleStaffId, includeArchived, search, page = 1, limit = 20 } = params || {};
    // F02 P3-D1: görünüm kapsamı süzgeçlerden ÖNCE çözülür (bayrak açık + aktör yok → 403; sorgu hiç kurulmaz).
    const viewScope = await this.caseViewScope(tenantId, actorUserId);
    // Y-4: dosyayı görmek masraf taleplerini görmek değildir. Son talep, durum süzgeci ve masraf toplamları masraf listesinin
    // kapsamıyla okunur (bayrak kapalı ya da büro geneli izin → null = süzme yok).
    const expenseScope = await embeddedExpenseScope(this.caseViewScopeService, tenantId, actorUserId);

    const where: any = { tenantId };
    // CS4: "Arşiv dahil" checkbox'ı önceden uçtan uca no-op'tu (FE api.ts hiç göndermiyordu, controller
    // hiç almıyordu, burada hiç filtrelenmiyordu — isArchived=true dosyalar HER ZAMAN listede kalıyordu).
    // Varsayılan davranış: arşivli dosyalar gizlenir; includeArchived=true iken hepsi gösterilir.
    if (!includeArchived) where.isArchived = false;
    if (status) where.status = status;
    // FINAL-R01 B13-a1: müvekkil süzgeci CL-R06 üyelik kuralını okur (Case.clientId YA DA alacaklı rollü CaseClient);
    // yalnız Case.clientId'ye bakmak ortak alacaklının dosyasını listeden düşürüyordu. AND katmanında durur
    // (Prisma NOT yok; boş birincil müvekkilli dosya düşmez). Süzgeç yetki üretmez: görünüm kapsamı aşağıda aynen kesişir.
    if (clientId) where.AND = [clientCaseMembershipWhere(clientId)];
    const searchWhere = caseListSearchWhere(search);
    if (searchWhere) where.AND = [...(where.AND ?? []), searchWhere];
    // M2-G5c: Sahipsiz/noOwner = gerçek-kişi owner YOKLUĞU (responsibleLawyer/Staff İKİSİ de null).
    // Legacy sorumluPersonelId dolu olsa BİLE real-person owner yoksa SAHİPSİZ (eski sorumluPersonelId=null tanımı kaldırıldı).
    if (noOwner) {
      where.responsibleLawyerId = null;
      where.responsibleStaffId = null;
    }
    // G5a: açık person owner filtreleri — her param KENDİ kolonuna (K1 bridge yok → cross-fallback yok).
    if (responsibleLawyerId) where.responsibleLawyerId = responsibleLawyerId;
    if (responsibleStaffId) where.responsibleStaffId = responsibleStaffId;
    // WP-3a: LEGAL_RESPONSIBLE_MISSING filtresi — aktif hukuki dosyada operasyon owner personel ama
    // hukuki sorumlu avukat yok. getStats sayacıyla AYNI koşul. Warn/report; status'u ACTIVE'e sabitler.
    if (legalResponsibleMissing) {
      where.status = "ACTIVE";
      where.responsibleStaffId = { not: null };
      where.lawyers = { none: { isResponsible: true } };
    }
    
    // Masraf talebi durumuna göre filtreleme
    if (expenseRequestStatus) {
      where.expenseRequests = {
        some: {
          status: expenseRequestStatus,
          ...(expenseScope ? { AND: [expenseScope] } : {}),
        },
      };
    }
    // F02 P3-D1: kapsam AND katmanında → bütün süzgeçlerle KESİŞİR; data, total ve sayfalama aynı `where`'i kullanır.
    // (`where.lawyers` gibi süzgeç anahtarları ezilmez.)
    if (viewScope) where.AND = [...(where.AND ?? []), viewScope];

    const [cases, total] = await Promise.all([
      this.prisma.case.findMany({
        where,
        include: {
          client: { select: { id: true, name: true } },
          // FINAL-R01 B13-a1: satırın üyelik bilgisi (yalnız alacaklı rolleri, yalnız kimlik + rol) — web istemci süzgeci
          // sunucu süzgeciyle AYNI kuralı okur ve ortak alacaklı satırını yeniden elemez.
          caseClients: { where: { role: { in: [...CLIENT_CASE_MEMBERSHIP_ROLES] } }, select: { clientId: true, role: true } },
          debtors: {
            orderBy: ADDED_ORDER,
            include: { 
              debtor: { 
                select: { 
                  id: true, 
                  name: true, 
                  identityNo: true,
                  phone: true,
                  email: true,
                  addresses: !limited, // R06b S26: kısıtlı profilde dosya listesi adres taşımaz
                } 
              },
              selectedAddress: {
                select: { id: true, street: !limited, city: !limited }
              }
            },
          },
          lawyers: {
            include: { lawyer: { select: { id: true, name: true, surname: true } } },
          },
          executionOffice: { select: { id: true, name: true, city: true, uyapCode: true } },
          risk: { select: { id: true, name: true, color: true } },
          asama: { select: { id: true, name: true, code: true } },
          takipTuru: { select: { id: true, name: true } },
          sorumluPersonel: { select: { id: true, name: true, surname: true } },
          lifecycleEvents: {
            where: { action: { in: ['ICRA_ISLEMI', 'TEBLIGAT', 'HACIZ', 'TAHSILAT', 'STATUS_CHANGE'] } },
            orderBy: NEWEST_FIRST,
            take: 1,
            select: { createdAt: true, action: true },
          },
          collections: {
            orderBy: [{ date: 'desc' }, { id: 'desc' }],
            take: 1,
            select: { date: true },
          },
          expenseRequests: {
            where: expenseScope ?? undefined,
            orderBy: NEWEST_FIRST,
            take: 1,
            select: { id: true, status: true, totalAmount: true, dueDate: true, sentAt: true },
          },
          _count: { select: { tasks: { where: await this.embeddedTaskWhere(tenantId, actorUserId) } } },
        },
        orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.case.count({ where }),
    ]);

    // Her case için ek bilgileri hesapla
    const now = new Date();
    // FINAL R01 D05-4: vekâlet durumu bütün alacaklı müvekkillerden, liste için tek sorguyla okunur.
    const hasValidPoa = await loadCasePoaCoverage(this.prisma, tenantId, cases, now);
    // Soru 61 (A): tahsil edilen tutar, son tahsilat günü ve tahsilat oranından hesaplanan risk puanı müvekkil mali izni ister.
    const financeVisible = await financeVisibleCaseIds(this.prisma, tenantId, actorUserId, cases.map((c) => c.id));
    // B02-EK-5: masraf ölçüsü müvekkilin dosyalarıyla ortaktır (iptal hariç; tahsil edilen = kayıtlı ödemeler).
    const expenseSummaryOf = await loadCaseExpenseSummaries(this.prisma, tenantId, cases, expenseScope, financeVisible);
    const claimSummaryOf = await loadCaseClaimSummaries(this.prisma, tenantId, cases);
    const casesWithExtras = await Promise.all(
      cases.map(async (c) => {
        const recoveryHidden = !financeVisible.has(c.id);
        // Son işlem tarihi (izinsiz dosyada son işlem tahsilatsa ondan önceki işlem)
        const lastEvent = recoveryHidden && RECOVERY_LIFECYCLE_ACTIONS.includes(c.lifecycleEvents?.[0]?.action)
          ? await this.prisma.caseLifecycle.findFirst({
              where: { caseId: c.id, action: { in: ['ICRA_ISLEMI', 'TEBLIGAT', 'HACIZ', 'STATUS_CHANGE'] } }, orderBy: NEWEST_FIRST, select: { createdAt: true },
            })
          : c.lifecycleEvents?.[0];
        const lastActionDate = lastEvent?.createdAt || null;
        
        // Son tahsilat tarihi
        const lastCollectionDate = c.collections?.[0]?.date || null;
        
        // Kalan gün hesabı (pasifleşmeye)
        let daysUntilPassive: number | null = null;
        if (lastActionDate) {
          const daysSinceLastAction = Math.floor((now.getTime() - new Date(lastActionDate).getTime()) / (1000 * 60 * 60 * 24));
          // F03-D2 (K6-b): yasal süre; büro ayarı (Office.inactivityThresholdDays) bu hesapta TÜKETİLMEZ.
          daysUntilPassive = Math.max(0, IIK78_STATUTORY_INACTIVITY_DAYS - daysSinceLastAction);
        }
        
        // Finansal özet hesapla
        // K3-L: yalnız ONAYLI ve mahsubu bekletilmeyen tahsilat "tahsil edilen" sayılır (iptal/iade/taslak ve
        // mahsubu bekleyen tahsilat toplamı ve tahsilat oranını şişirmez).
        const collectionAgg = await this.prisma.collection.aggregate({
          where: { caseId: c.id, status: "CONFIRMED", currency: c.currency || "TRY", ...EXCLUDE_ALLOCATION_HELD_COLLECTIONS },
          _sum: { amount: true },
        });
        // S7-A: kurla borca sayılan TL tahsilat, alacağın para birimindeki karşılığıyla eklenir
        const convertedAgg = (c.currency || "TRY") === "TRY" ? null : await this.prisma.ledgerEntry.aggregate({
          where: { tenantId, caseId: c.id, entryType: "PAYMENT", status: "CONFIRMED", currency: c.currency, collection: { is: { status: "CONFIRMED", currency: "TRY" } } }, _sum: { amount: true },
        });
        
        const totalCollected = Number(collectionAgg._sum?.amount || 0) + Number(convertedAgg?._sum?.amount || 0);
        
        // Borçu adresleriyle birlikte döndür
        const debtorsWithAddress = c.debtors.map((d: any) => ({
          ...d,
          debtor: {
            ...d.debtor,
            address: d.debtor.addresses?.primary || d.debtor.addresses?.notification || null,
          },
        }));
        
        return {
          ...c,
          debtors: debtorsWithAddress,
          hasValidPoa: hasValidPoa(c),
          lastActionDate: lastActionDate?.toISOString() || null,
          lastCollectionDate: lastCollectionDate?.toISOString() || null,
          daysUntilPassive,
          // Finansal özet
          ...claimSummaryOf(c), // totalClaim, claimTotals
          totalCollected,
          ...(recoveryHidden ? { totalCollected: null, lastCollectionDate: null, riskScore: null, ...RECOVERY_HIDDEN } : {}),
          // totalExpense, expenseCollected, expenseTotals (null → bkz. CaseExpenseSummary)
          ...expenseSummaryOf(c),
          // Masraf talebi durumu (kapsamdaki son talep)
          latestExpenseRequest: c.expenseRequests?.[0] || null,
          expenseRequestStatus: c.expenseRequests?.[0]?.status || null,
          // lifecycleEvents ve collections'ı response'dan çıkar (gereksiz)
          lifecycleEvents: undefined,
          collections: undefined,
          expenseRequests: undefined,
        };
      })
    );

    return {
      data: casesWithExtras,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  /**
   * CANDIDATE-H1 (RATIFIED): case read-model'lerinde avukat IBAN'ını null-preserving maskeler.
   * OFF/OD-18 + OFF-INV-10 maskeli-varsayılan; pii-mask.util REUSE (F1 deseni). null/'' KORUNUR
   * (sentinel yazılmaz); dolu değer maskelenir. Yalnız RESPONSE projeksiyonu — persistence dokunulmaz.
   */
  private maskLawyerIban<T extends { iban: string | null }>(lawyer: T): T {
    const v = lawyer.iban;
    return { ...lawyer, iban: v == null || v === "" ? v : maskIban(v) };
  }

  /**
   * F02 P3-D1 — GET /cases/:id: aktörün görünüm kapsamıyla detay. Kapsam dışı dosya `findOne` ile AYNI 404'ü alır
   * (varlık sızmaz). Bayrak kapalıyken mevcut dosya erişimi korunur; CL-Z05 yalnız adres okuma alanı ekler.
   * F08 K13: müvekkil kimliği ve IBAN bu HTTP yanıtında müvekkil ekranının kuralıyla maskelenir; `findOne` ham kalır.
   *
   * @remarks Çağrıldığı yer: CaseController.findOne → GET /cases/:id.
   */
  async findOneVisible(tenantId: string, id: string, actorUserId?: string) {
    const viewScope = await this.caseViewScope(tenantId, actorUserId);
    const caseItem = await this.findOne(tenantId, id, viewScope, await this.embeddedTaskWhere(tenantId, actorUserId));
    const clientIds = [...new Set([
      ...(caseItem.client ? [caseItem.client.id] : []),
      ...caseItem.caseClients.map(row => row.client.id),
    ])];
    // ClientAddress inherits tenant scope from its parent; archived/history rows stay private.
    const clients = clientIds.length ? await this.prisma.client.findMany({
      where: { tenantId, id: { in: clientIds } },
      select: {
        id: true, address: true, city: true, district: true, region: true, postalCode: true,
        addresses: {
          where: { isCurrent: true },
          orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
          select: { street: true, city: true, district: true, region: true, postalCode: true, isPrimary: true },
        },
      },
    }) : [];
    const addressByClient = new Map(clients.map(client => {
      const { line, source } = resolveClientAddress(client);
      return [client.id, { line, source }] as const;
    }));
    // A stale cross-office relation must not project even the legacy address or client identity.
    const withAddress = <T extends { id: string }>(client: T) => {
      const resolvedAddress = addressByClient.get(client.id);
      return resolvedAddress ? { ...presentInternalClient(client, "CONTACT_DETAIL"), resolvedAddress } : { resolvedAddress: { line: null, source: "none" as const } };
    };
    const recoveryHidden = await caseRecoveryHidden(this.prisma, tenantId, actorUserId, id);
    return {
      ...caseItem,
      ...(recoveryHidden ? hideCaseRecovery(caseItem) : {}),
      // F09 K16: "Müvekkile göster / gizle" düğmesi yalnız bu değer true iken görünür; yazma ucu yetkiyi yeniden denetler.
      canChangeClientVisibility: await canChangeCaseClientVisibility(this.prisma, tenantId, id, actorUserId),
      clientId: caseItem.clientId && addressByClient.has(caseItem.clientId) ? caseItem.clientId : null,
      client: caseItem.client ? withAddress(caseItem.client) : caseItem.client,
      caseClients: caseItem.caseClients.map(row => addressByClient.has(row.client.id)
        ? { ...row, client: withAddress(row.client) } : { client: withAddress(row.client) }),
    };
  }

  /** findOneVisible iki kapsamı ayrı çözer. İç güncelleme ve sayaç çağrıları görev taşımaz. */
  async findOne(tenantId: string, id: string, viewScope: Prisma.CaseWhereInput | null = null, taskWhere?: Prisma.TaskWhereInput) {
    const caseItem = await this.prisma.case.findFirst({
      where: { id, tenantId, ...(viewScope ? { AND: [viewScope] } : {}) },
      include: {
        // Sıra yazılmazsa PostgreSQL satırları her okumada başka sırada verebilir; listeler eklenme sırasıyla gelir.
        client: true,
        court: true,
        formType: { select: { id: true, name: true, code: true } },
        executionOffice: true,
        debtors: { orderBy: ADDED_ORDER, include: { debtor: true } },
        lawyers: {
          orderBy: ADDED_ORDER,
          include: { 
            lawyer: {
              select: {
                id: true,
                name: true,
                surname: true,
                barNumber: true,
                phone: true,
                email: true,
                address: true,
                bankName: true,
                branchName: true,
                iban: true,
                lawyerRank: true,
                defaultPermissions: true,
                // RFA-010: pasif avukat gizlenmez; detayda [Pasif] etiketi için bayrak taşınır.
                isActive: true,
              }
            }
          }
        },
        staff: {
          orderBy: ADDED_ORDER,
          include: {
            staffMember: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                staffType: true,
                phone: true,
                email: true,
                // RFA-010: pasif personel gizlenmez; detayda [Pasif] etiketi için bayrak taşınır.
                isActive: true,
              }
            }
          }
        },
        caseClients: {
          orderBy: ADDED_ORDER,
          include: {
            client: {
              select: {
                id: true,
                name: true,
                displayName: true,
                type: true,
                tckn: true,
                vkn: true,
                taxOffice: true,
                phone: true,
                email: true,
                address: true,
                city: true,
                district: true,
                // RFA-010: pasif müvekkil gizlenmez; detayda [Pasif] etiketi için bayrak taşınır.
                isActive: true,
                bankAccounts: {
                  orderBy: ADDED_ORDER,
                  select: {
                    id: true,
                    bankName: true,
                    branchName: true,
                    iban: true,
                    accountHolder: true,
                    isPrimary: true,
                  }
                },
              }
            } 
          } 
        },
        tasks: taskWhere ? {
          where: taskWhere, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 10,
          select: { id: true, status: true },
        } : false,
        collections: { orderBy: [{ date: "desc" }, { id: "desc" }] },
        dues: { orderBy: [{ sortOrder: "asc" }, ...ADDED_ORDER] },
        claimItems: { orderBy: [{ sortOrder: "asc" }, ...ADDED_ORDER] },
        lifecycleEvents: { orderBy: NEWEST_FIRST, take: 20 },
        statusHistory: { 
          orderBy: NEWEST_FIRST,
          take: 10,
          include: { changedBy: { select: { name: true, surname: true } } }
        },
        riskReports: { orderBy: NEWEST_FIRST, take: 1 },
        // Lookup ilişkileri
        takipTuru: { select: { id: true, code: true, name: true } },
        asama: { select: { id: true, code: true, name: true } },
        risk: { select: { id: true, code: true, name: true, color: true } },
        durumEtiketi: { select: { id: true, code: true, name: true, color: true } },
        mahiyetTipi: { select: { id: true, code: true, name: true, uyapCode: true } },
        sorumluPersonel: { select: { id: true, name: true, surname: true } },
        groups: { orderBy: [{ assignedAt: "asc" }, { id: "asc" }], include: { group: { select: { id: true, name: true, color: true } } } },
      },
    });

    if (!caseItem) {
      throw new NotFoundException("Takip bulunamadı");
    }

    // Çek/Senet bilgilerini ayrı sorgula (CaseInstrument tablosu)
    const instruments = await this.prisma.caseInstrument.findMany({
      where: { caseId: id },
      select: {
        id: true,
        instrumentType: true,
        serialNo: true,
        amount: true,
        issueDate: true,
        maturityDate: true,
        presentmentDate: true,
        presentmentDateSource: true,
        isBounced: true,
        bounceDate: true,
        bankName: true,
        bankBranch: true,
      },
      orderBy: NEWEST_FIRST,
    });

    // Raporlama özeti oluştur
    const reportingSummary = this.buildReportingSummary(caseItem);

    return {
      ...caseItem,
      // CANDIDATE-H1: case-embedded avukat IBAN'ı maskeli döner (null-preserving); persistence dokunulmaz.
      lawyers: caseItem.lawyers.map((l) => ({ ...l, lawyer: this.maskLawyerIban(l.lawyer) })),
      instruments,
      reportingSummary,
    };
  }

  /**
   * Raporlama özeti oluştur
   * Format: "Mahiyet / Takip Türü / Risk: X / Durum: Y"
   */
  private buildReportingSummary(caseItem: any): string {
    const parts: string[] = [];

    // Mahiyet Tipi
    if (caseItem.mahiyetTipi?.name) {
      parts.push(caseItem.mahiyetTipi.name);
    }

    // Takip Türü (kısa)
    if (caseItem.takipTuru?.name) {
      // Kısa versiyon: "İlamsız Genel Haciz" -> "İlamsız"
      const shortName = caseItem.takipTuru.name.split(' ')[0];
      parts.push(shortName);
    }

    // Risk
    if (caseItem.risk?.name) {
      parts.push(`Risk: ${caseItem.risk.name}`);
    }

    // Durum Etiketi
    if (caseItem.durumEtiketi?.name) {
      parts.push(`Durum: ${caseItem.durumEtiketi.name}`);
    }

    // Grup sayısı
    const groupCount = caseItem.groups?.length || 0;
    if (groupCount > 0) {
      parts.push(`${groupCount} grup`);
    }

    return parts.length > 0 ? parts.join(' / ') : 'Sınıflandırılmamış';
  }

  /**
   * G1 KÖPRÜSÜ — dosya açılışındaki dues'tan kanonik ClaimItem üretir.
   *
   * Kanonik alacak modeli = ClaimItem; bakiye/TBK100 motoru yalnız ClaimItem okur.
   * Due satırları korunur (legacy/transition + nafaka taksit takvimi). NAFAKA için
   * ClaimItem üretilmez (mapper null döner). tenantId zorunlu set edilir (multitenant;
   * Due'da tenantId yok, ClaimItem tenant-scoped). Çağıranın transaction'ı kullanılır.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - CaseService.create() → POST /cases (create $transaction içi, dues sonrası)
   * </remarks>
   */
  private async createClaimItemsFromDues(
    tx: Prisma.TransactionClient,
    tenantId: string,
    caseId: string,
    dues: DueForClaimItemSync[],
    initiatedByUserId: string,
  ): Promise<Map<string, string>> {
    // Due kimliği → oluşan alacak kalemi kimliği (açılış kalem beyanlarının commit sonrası talepleri için).
    const claimItemIdByDueId = new Map<string, string>();
    for (const due of dues) {
      const itemType = mapDueTypeToClaimItemType(due.type as DueType);
      if (itemType === null) continue; // NAFAKA → yalnız Due (taksit takvimi)
      const claimItemData = this.buildDueSyncClaimItemData(tenantId, caseId, due);
      if (!claimItemData) continue;

      const created = await this.requireClaimItemWriterRouter().createSystemClaimItem<{ id: string }>(
        {
          route: "DUE_BRIDGE",
          tenantId,
          caseId,
          sourceId: due.id,
          initiatedByUserId,
          data: claimItemData,
          currency: due.currency || "TRY",
        },
        tx,
      );
      claimItemIdByDueId.set(due.id, created.id);
    }
    return claimItemIdByDueId;
  }

  /**
   * PR-ALACAK-1 — post-create Due kayıtlarını marker'lı kanonik ClaimItem'a çevirir.
   * Eski unmarked kayıtlar için eşleştirme tahmini yapılmaz.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - CaseService.createClaimItemsFromDues() → POST /cases (dosya açılışında persisted Due→ClaimItem marker)
   * - CaseService.createDue() → POST /cases/:id/dues (dosya açıldıktan sonra Due→ClaimItem sync)
   * </remarks>
   */
  private buildDueSyncClaimItemData(
    tenantId: string,
    caseId: string,
    due: DueForClaimItemSync,
  ): Prisma.ClaimItemUncheckedCreateInput | null {
    const itemType = mapDueTypeToClaimItemType(due.type as DueType);
    if (itemType === null) return null;

    const dueDto = buildSyncDueDto(due);
    const base = buildClaimItemData(tenantId, caseId, dueDto, itemType);

    return {
      ...base,
      currency: due.currency || "TRY",
      sortOrder: due.sortOrder ?? 0,
      metadata: mergeDueSyncMetadata(base.metadata, due.id),
      ...(due.interestAccrualStatus === InterestAccrualStatus.NO_INTEREST
        ? {
            noInterestConfirmedById: due.noInterestConfirmedById,
            noInterestConfirmedAt: due.noInterestConfirmedAt ?? new Date(),
          }
        : {}),
    };
  }

  /**
   * PR-ALACAK-1 — yalnız marker ile güvenli eşleşen ClaimItem'ı bulur.
   * Birden fazla marker bulunursa sync durdurulur; heuristic yoktur.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - CaseService.findLockedDueSyncClaimItem() → PATCH / DELETE /cases/:id/dues/:dueId (marker'lı bağlı kalem)
   * </remarks>
   */
  private async findDueSyncClaimItem(
    tx: Prisma.TransactionClient,
    tenantId: string,
    caseId: string,
    dueId: string,
  ) {
    const claimItems = await tx.claimItem.findMany({
      where: {
        tenantId,
        caseId,
        metadata: { path: ["dueSync", "sourceDueId"], equals: dueId },
      },
      take: 2,
    });

    if (claimItems.length > 1) {
      throw new ClaimItemSourceIntegrityException(
        "DUE_BRIDGE_MULTIPLE_LIVE_MARKERS",
        "Due source identity is bound to multiple live ClaimItem markers.",
      );
    }

    return claimItems[0] ?? null;
  }

  /**
   * Marker'lı bağlı kalemi SATIR KİLİDİYLE okur: kilit alındıktan sonra satır yeniden okunur, böylece karar (yüksek
   * etkili değişiklik gerekiyor mu / kalem etkin mi) eşzamanlı onay yürütmesinin commit ettiği güncel değerlerden
   * verilir. Kilit sırası: dosya kilidi (çağıranda, `assertDueWriteAuthorityInTx`) → Due satırı → kalem satırı.
   *
   * Kalem satırı `FOR NO KEY UPDATE NOWAIT` ile kilitlenir:
   *  - `NO KEY`: kaleme bağlı satır ekleyen yolların (mahsup kaydı; yabancı anahtar `KEY SHARE`) önünü kesmez — sıradan
   *    bir satır güncellemesiyle aynı kilit gücü;
   *  - `NOWAIT`: satırı önce yazıp dosya kilidini sonra alan yollar (kalem onayı yürütmesi, kalem düşük etkili
   *    düzenlemesi) satırı tutuyorsa BEKLENMEZ. Bu yol dosya kilidini tutarken beklemek karşılıklı kilitlenme olurdu;
   *    istek 409 `DUE_CLAIM_ITEM_BUSY` ile yazımdan önce reddedilir.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - CaseService.updateDue() → PATCH /cases/:id/dues/:dueId
   * - CaseService.deleteDue() → DELETE /cases/:id/dues/:dueId
   * </remarks>
   */
  private async findLockedDueSyncClaimItem(
    tx: Prisma.TransactionClient,
    tenantId: string,
    caseId: string,
    dueId: string,
  ) {
    const found = await this.findDueSyncClaimItem(tx, tenantId, caseId, dueId);
    if (!found) return null;
    try {
      await tx.$queryRaw`SELECT "id" FROM "ClaimItem" WHERE "id" = ${found.id} FOR NO KEY UPDATE NOWAIT`;
    } catch (error) {
      if (isRowLockNotAvailable(error)) throw new DueClaimItemBusyException(found.id);
      throw error;
    }
    // Kilit altında yeniden okuma (aynı marker sorgusu: çoklu marker denetimi de güncel durumda yinelenir).
    return this.findDueSyncClaimItem(tx, tenantId, caseId, dueId);
  }

  /**
   * Due güncellemesinin bağlı (marker'lı) kanonik kaleme yansıması — YALNIZ düşük etkili alanlar (açıklama, sıra).
   *
   * Owner kararı 18.11.2026 (K1 / K2): Due yolu bağlı kalemin tutarını, türünü, para birimini, vadesini, faiz
   * alanlarını ya da durumunu YAZAMAZ; bu değişiklikler yalnız kalem ucundan ve iki kişi onayıyla yapılır.
   * Çağıran (`updateDue`) yüksek etkili değişiklik gerektiren isteği bu yönteme gelmeden ÖNCE reddeder; yazma
   * kapısı da `DUE_BRIDGE` UPDATE yükünde bu iki alan dışındakileri reddeder (`DUE_BRIDGE_UPDATE_FIELDS`).
   * İsteğin taşımadığı ya da değiştirmediği alan kaleme yazılmaz; yama boşsa kaleme hiç dokunulmaz.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - CaseService.updateDue() → PATCH /cases/:id/dues/:dueId (marker'lı ClaimItem düşük etkili sync)
   * </remarks>
   */
  private async syncLowImpactClaimItemFieldsFromDue(
    tx: Prisma.TransactionClient,
    tenantId: string,
    caseId: string,
    dueId: string,
    claimItem: { id: string; currency: string },
    patch: Readonly<{ description?: string | null; sortOrder?: number }>,
    initiatedByUserId: string,
  ): Promise<void> {
    if (Object.keys(patch).length === 0) return;
    await this.requireClaimItemWriterRouter().updateSystemClaimItem(
      {
        route: "DUE_BRIDGE",
        tenantId,
        caseId,
        sourceId: dueId,
        initiatedByUserId,
        claimItemId: claimItem.id,
        currency: claimItem.currency,
        data: { ...patch },
      },
      tx,
    );
  }

  /**
   * Bağlı kalemde bekleyen yüksek etkili onay talebi var mı. Kaleme yapılan her yazım (açıklama dahil) bekleyen
   * talebin durum özetini bayatlatır; Due yolu bekleyen talebi sessizce onaylanamaz bırakamaz.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - CaseService.updateDue() → PATCH /cases/:id/dues/:dueId (kaleme yansıyan değişiklikten önce)
   * </remarks>
   */
  private async hasPendingClaimItemApproval(
    tx: Prisma.TransactionClient,
    tenantId: string,
    claimItemId: string,
  ): Promise<boolean> {
    const pending = await tx.officeApprovalRequest.findFirst({
      where: {
        tenantId,
        actionCode: CLAIM_ITEM_HIGH_IMPACT_ACTION_CODE,
        targetType: CLAIM_ITEM_TARGET_TYPE,
        targetRef: claimItemId,
        status: "PENDING_APPROVAL",
      },
      select: { id: true },
    });
    return pending !== null;
  }

  /**
   * K3-L Faz 2b (owner GO 2026-09-29 §4) — dosya açılışında kullanıcının AÇIK seçimiyle çek tazminatı K3 onay talebi.
   *
   * - Yalnız `dto.checkPenaltyFormation.requested === true` iken; aksi hâlde hiçbir şey yapılmaz (undefined).
   * - MEVCUT onay politikası: CekAutoGenerateFormationService.request → ikinci avukat onayı; kesin kalem yalnız onayla.
   *   K3 bayrakları kapalıysa talep servisi reddeder; red YUTULMAZ, yanıtta REJECTED olarak raporlanır.
   * - Sunucu hesabı: taslak önizleme KALICI kayıtla yeniden hesaplanır. Veri eksikse (karşılıksız işareti/tarihi,
   *   rol, lehine aval, çok çekte keşideci belirsizliği) talep AÇILMAZ — kör "asıl alacak × %10" yok. İstemcinin
   *   GÖSTERDİĞİ önizlemenin hash'i ZORUNLUDUR (yoksa PREVIEW_REQUIRED); sunucununkiyle uyuşmuyorsa (girdi değişmiş)
   *   talep AÇILMAZ (PREVIEW_INPUT_CHANGED).
   * - Açılmayan (atlanan) talep de REDDEDİLEN talep gibi yanıtta VE denetimde raporlanır
   *   (CASE_OPEN_CHECK_PENALTY_FORMATION_SKIPPED); dosya açılışı geri alınmaz.
   * - Tekrar: çek başına idempotencyKey `${key}:${instrumentId}` → aynı istek ikinci talep/kayıt üretmez (REPLAYED).
   * - Onaydan sonra girdi değişirse eski onay kesin kaleme DÖNÜŞMEZ (talep servisi: kaynak sürümü + rol yeniden
   *   doğrulaması; FORMATION_SOURCE_MISMATCH / LIABILITY_ROLE_CHANGED).
   * - İç onay, mahkemeye / UYAP'a dosyalama DEĞİLDİR.
   *
   * <remarks>
   * Cagrildigi yerler:
   * - CaseService.create() → POST /cases (transaction commit edildikten sonra)
   * </remarks>
   */
  private async requestCheckPenaltyFormationAfterCommit(
    tenantId: string,
    userId: string | undefined,
    dto: CreateCaseDto,
    caseId: string,
    cekInstruments: readonly CreatedCekInstrumentRef[],
    debtorIdByRef: ReadonlyMap<string, string> = new Map(),
  ): Promise<CheckPenaltyFormationOutcome | undefined> {
    const req = dto.checkPenaltyFormation;
    if (!req?.requested) return undefined;
    const caseDebtors = dto.caseDebtors ?? [];
    // Aynı kişinin birden çok rolü olabilir → takip listesi TEKRARSIZ (talep servisi tekrarı reddeder)
    const pursued = [...new Set(req.pursuedDebtorIds?.length ? req.pursuedDebtorIds : caseDebtors.map((d) => d.debtorId))];
    // Önizleme özeti, istemcinin gördüğü kişi anahtarlarıyla (kimlik başvurusu dahil) hesaplanmıştır; aynı anahtarlarla yinelenir.
    const refByDebtorId = new Map([...debtorIdByRef].map(([ref, id]) => [id, ref]));
    const shownKey = (id: string) => refByDebtorId.get(id) ?? id;
    let serverPreview: CekFormationPreviewResult | null = null;
    let previewFailure: string | null = null;
    try {
      serverPreview = previewCekFormation({
        instruments: cekInstruments.map((i) => ({ amount: String(i.amount), currency: i.currency, isBounced: i.isBounced, bounceDate: i.bounceDate })),
        debtors: caseDebtors.map((d) => ({
          tempId: shownKey(d.debtorId),
          role: d.role || 'ASIL_BORCLU',
          avalForTempId: d.avalForDebtorId?.trim() ? shownKey(d.avalForDebtorId.trim()) : null,
          pursued: pursued.includes(d.debtorId),
        })),
      });
    } catch (err) {
      previewFailure = (err as Error)?.message ?? String(err);
    }
    const base = {
      requested: true as const,
      taslak: true as const,
      uyari: CEK_FORMATION_PREVIEW_DRAFT_NOTICE,
      serverPreviewHash: serverPreview?.previewHash ?? null,
      clientPreviewHash: req.previewHash ?? null,
      tazminat: serverPreview?.tazminat ?? null,
    };
    const auditOutcome = async (outcome: CheckPenaltyFormationOutcome) => {
      if (!userId) return; // aktör yoksa aktörlü denetim yazılamaz; sonuç yine yanıtta
      await this.auditService
        .log({
          tenantId,
          action: outcome.skippedReason ? 'CASE_OPEN_CHECK_PENALTY_FORMATION_SKIPPED' : 'CASE_OPEN_CHECK_PENALTY_FORMATION_REQUESTED',
          entityType: 'Case',
          entityId: caseId,
          userId,
          description: outcome.skippedReason
            ? 'Dosya açılışında çek tazminatı K3 onay talebi AÇILMADI'
            : 'Dosya açılışında çek tazminatı K3 onay talebi',
          metadata: {
            previewHash: base.serverPreviewHash,
            clientPreviewHash: base.clientPreviewHash,
            pursuedDebtorIds: pursued,
            ...(outcome.skippedReason ? { skippedReason: outcome.skippedReason } : {}),
            results: outcome.results,
          },
        } as any)
        .catch((err: any) => this.logger.warn(`K3 talep denetim kaydı yazılamadı: ${err?.message ?? err}`));
    };
    const skip = async (skippedReason: string, message: string): Promise<CheckPenaltyFormationOutcome> => {
      this.logger.warn(`K3 çek tazminatı talebi açılmadı (case=${caseId}): ${skippedReason}`);
      const outcome: CheckPenaltyFormationOutcome = { ...base, results: [], skippedReason, message };
      await auditOutcome(outcome);
      return outcome;
    };
    if (!userId) return skip('ACTOR_REQUIRED', 'Talep için oturum sahibi kullanıcı gerekir.');
    if (!this.cekFormation) return skip('FORMATION_SERVICE_UNAVAILABLE', 'Çek oluşum talebi servisi bu ortamda bağlı değil.');
    if (!req.idempotencyKey) return skip('FORMATION_IDEMPOTENCY_KEY_REQUIRED', 'Talep için idempotencyKey gerekir.');
    if (cekInstruments.length === 0) return skip('CHECK_RECORD_REQUIRED', 'Bu istekte oluşturulmuş çek kaydı yok.');
    if (!serverPreview) {
      this.logger.error(`K3 taslak önizleme hesaplanamadı (case=${caseId}): ${previewFailure}`);
      return skip('PREVIEW_FAILED', 'Taslak tazminat hesaplanamadı; talep açılmadı.');
    }
    if (serverPreview.durum !== 'HESAPLANDI') {
      return skip(serverPreview.kod ?? 'VERI_EKSIK', serverPreview.aciklama);
    }
    // K6: talep YALNIZ kullanıcıya gösterilen önizlemeyle açılır — hash yoksa gösterilmemiş girdiyle talep açılmaz
    if (!req.previewHash) {
      return skip('PREVIEW_REQUIRED', 'Talep, gösterilen taslak önizlemenin kimliği (previewHash) olmadan açılmaz.');
    }
    if (req.previewHash !== serverPreview.previewHash) {
      return skip('PREVIEW_INPUT_CHANGED', 'Gösterilen taslak önizleme ile kaydedilen girdiler uyuşmuyor; talep açılmadı.');
    }

    const results: CheckPenaltyFormationResult[] = [];
    for (const instrument of cekInstruments) {
      if (!instrument.isBounced || instrument.bounceDate === null) {
        results.push({ instrumentId: instrument.id, status: 'SKIPPED', errorCode: 'CHECK_NOT_DISHONOURED', message: 'Çek karşılıksız işaretli değil.' });
        continue;
      }
      try {
        const formation = await this.cekFormation.request(tenantId, userId, {
          caseId,
          documentId: instrument.id,
          caseInstrumentId: instrument.id,
          documentType: DocumentSourceType.CEK,
          idempotencyKey: `${req.idempotencyKey}:${instrument.id}`,
          liableDebtorIds: pursued,
          totalAmount: instrument.amount,
          currency: instrument.currency,
        } as any);
        results.push({
          instrumentId: instrument.id,
          status: formation.data.replayed ? 'REPLAYED' : 'REQUESTED',
          approvalRequestId: formation.approvalRequestId,
          approvalStatus: formation.data.approvalStatus,
        });
      } catch (error) {
        // Mevcut yetki/onay kapıları ATLANMAZ; ret nedeni kullanıcıya kararlı kod + Türkçe açıklamayla raporlanır
        const { errorCode, message } = describeCheckPenaltyFormationRejection(error);
        this.logger.warn(`K3 çek tazminatı talebi reddedildi (case=${caseId}, instrument=${instrument.id}): ${errorCode}`);
        results.push({ instrumentId: instrument.id, status: 'REJECTED', errorCode, message });
      }
    }
    // Önizleme ↔ talep ↔ onay bağı denetim kaydında (hash + onay talebi kimlikleri)
    const outcome: CheckPenaltyFormationOutcome = { ...base, results };
    await auditOutcome(outcome);
    return outcome;
  }

  /**
   * PR-N3-wire: çoklu-enstrüman pipeline AÇIK mı (env flag; varsayılan KAPALI).
   * ocr.service.isMultiInstrumentEnabled ile AYNI anahtar/semantik (ConfigModule .env'i
   * process.env'e yükler). KAPALIYKEN OCR kaynaklı evrak içeren POST /cases reddedilir
   * (OCR_CASE_INSTRUMENTS_DISABLED); evraksız açılış etkilenmez.
   *
   * @remarks Çağrıldığı yerler:
   * - CaseService.create() → assertCaseInstrumentAdmission (tx öncesi kabul kapısı) + createInstrumentsAndClaims.
   */
  private multiInstrumentEnabled(): boolean {
    return process.env.OCR_MULTI_INSTRUMENT === "true";
  }

  /**
   * PR-2b-1: manuel case instrument girişi AÇIK mı (env flag; varsayılan KAPALI).
   * OCR_MULTI_INSTRUMENT'ten BAĞIMSIZ — manuel kambiyo, OCR pipeline'ı açılmadan geçebilir (O-1).
   * @remarks Çağrıldığı yerler:
   * - CaseService.create() → assertCaseInstrumentAdmission (tx öncesi kabul kapısı) + createInstrumentsAndClaims.
   */
  private manualCaseInstrumentsEnabled(): boolean {
    return process.env.MANUAL_CASE_INSTRUMENTS === "true";
  }

  /**
   * PR-N3-wire: OCR kambiyo enstrümanlarını createCase tx içinde kanonik kayda çevirir —
   * her GEÇERLİ instrument için: CaseInstrument (hukuki evrak) + bağlı PRINCIPAL ClaimItem
   * (parasal yansıma, instrumentId BAĞ). Toplam instrument PRINCIPAL tutarını döndürür
   * (caller principalAmount'a ekler).
   *
   * K1: PRINCIPAL YALNIZ buradan; dues[]'da tekrarlanmaz → çift-sayım yok. instruments boş → 0 döner.
   * SESSİZ ATLAMA YOK: kaynak bayrağı kapalı veya işlenemeyen (FATURA/DIGER, zorunlu alan eksik) TEK
   * kayıt bile varsa kabul kapısı (assertCaseInstrumentAdmission) hiçbir kayıt yazılmadan reddeder.
   *
   * @remarks Çağrıldığı yerler:
   * - CaseService.create() → POST /cases (dues/ClaimItem sonrası 6c adımı; flag-gated AS1).
   */
  private async createInstrumentsAndClaims(
    tx: Prisma.TransactionClient,
    tenantId: string,
    caseId: string,
    instruments: CaseInstrumentInputDto[],
    ocrEnabled: boolean,
    initiatedByUserId: string,
    manualEnabled = false,
    createdCekInstruments?: CreatedCekInstrumentRef[],
  ): Promise<number> {
    if (instruments.length === 0) return 0;
    // Savunma katmanı: create() bu kapıyı tx ÖNCESİ zaten uygular; hiçbir kayıt yazılmadan reddeder.
    // PR-2b-1 per-source gate (source yok → OCR; OCR/MANUAL bayrakları BAĞIMSIZ) artık atlamaz, reddeder.
    this.assertCaseInstrumentAdmission(instruments, { ocr: ocrEnabled, manual: manualEnabled });
    let totalPrincipal = 0;
    for (const input of instruments) {
      const instrumentType = resolveCaseInstrumentType(input);
      if (instrumentType === null) {
        // Kabul kapısından geçen kayıtta imkânsız; olursa tx geri alınır (sessiz atlama YOK).
        throw new Error("INVARIANT: kabul kapısından geçen evrak kaydı CaseInstrument'a dönüştürülemedi");
      }
      const created = await tx.caseInstrument.create({
        data: buildCaseInstrumentData(tenantId, caseId, input, instrumentType),
      });
      if (created.presentmentDate) {
        // Sonradan yazılan ibraz günüyle aynı denetim kaydı (CaseInstrumentService.recordPresentmentDay)
        await tx.auditLog.create({
          data: {
            tenantId, userId: initiatedByUserId, action: "CHECK_PRESENTMENT_DAY_SET", entityType: "CaseInstrument", entityId: created.id,
            description: "Çekin ibraz günü dosya açılışında yazıldı",
            metadata: { caseId, oncekiGun: null, yeniGun: new Date(created.presentmentDate).toISOString().slice(0, 10), dayanak: created.presentmentDateSource },
          },
        });
      }
      if (created.instrumentType === 'CEK') {
        createdCekInstruments?.push({
          id: created.id,
          amount: input.amount,
          currency: String(input.currency),
          isBounced: created.isBounced === true,
          bounceDate: created.bounceDate ? new Date(created.bounceDate).toISOString().slice(0, 10) : null,
        });
      }
      const claimItemData = buildInstrumentPrincipalClaimItemData(
        tenantId,
        caseId,
        created.id,
        input,
      );
      await this.requireClaimItemWriterRouter().createSystemClaimItem(
        {
          route: "CASE_INSTRUMENT_GENERATOR",
          tenantId,
          caseId,
          sourceId: created.id,
          initiatedByUserId,
          data: claimItemData,
          currency: input.currency,
        },
        tx,
      );
      totalPrincipal += input.amount;
    }
    return totalPrincipal;
  }

  /**
   * Dosyaya personel ata — createCase tx step-8 (ASSIGN-2a / PR-ASSIGN-2a).
   * - dtoStaff DİZİ ise (Array.isArray; null/undefined DEĞİL) SEÇİM KANONİK OTORİTEDİR: yalnız bu
   *   liste yazılır; isDefaultForNewCases ile MERGE YOK (kullanıcı default'u çıkardıysa eklenmez).
   *   Boş dizi → hiç personel (deselection'a saygı). staffMemberId dedupe edilir; tenant ownership
   *   doğrulanır (cross-tenant/nonexistent → BadRequestException, hiç create yapılmaz).
   * - dtoStaff DİZİ DEĞİLse (undefined VEYA null) devirde olmayan etkin isDefaultForNewCases
   *   personelleri eklenir. (ASSIGN-2a-FU: `Array.isArray` guard → `staff: null` payload'ı crash
   *   etmez, undefined gibi güvenli default'a düşer; @IsOptional null'a izin verdiği için gerekli.)
   * Saf: yalnız verilen tx üzerinde çalışır → izole test edilebilir (case-create-instruments deseni).
   * @remarks Çağrıldığı yer: CaseService.create() → POST /cases (createCase tx step-8).
   */
  private async assignCaseStaff(
    tx: Prisma.TransactionClient,
    tenantId: string,
    caseId: string,
    dtoStaff: CaseStaffInputDto[] | null | undefined,
    lockedStaffIds: ReadonlySet<string>,
  ): Promise<{ selectionProvided: boolean; assigned: { staffMemberId: string; roleOnCase: string }[] }> {
    const assigned: { staffMemberId: string; roleOnCase: string }[] = [];

    if (Array.isArray(dtoStaff)) {
      // Seçim otoritesi: yalnız gönderilen personel (dedupe).
      const requestedIds = Array.from(new Set(dtoStaff.map((s) => s.staffMemberId).filter(Boolean)));
      if (requestedIds.length > 0) {
        // Tenant ownership: tüm id'ler bu tenant'a ait olmalı.
        const owned = await tx.staffMember.findMany({
          where: { tenantId, id: { in: requestedIds } },
          select: { id: true, staffType: true },
        });
        if (owned.length !== requestedIds.length) {
          const ownedIds = new Set(owned.map((s) => s.id));
          const invalid = requestedIds.filter((id) => !ownedIds.has(id));
          throw new BadRequestException(
            `Geçersiz veya başka tenant'a ait personel: ${invalid.join(', ')}`,
          );
        }
        const roleByDto = new Map(dtoStaff.map((s) => [s.staffMemberId, s.roleOnCase]));
        const typeById = new Map(owned.map((s) => [s.id, s.staffType]));
        for (const id of requestedIds) {
          const roleOnCase = roleByDto.get(id) || typeById.get(id) || 'PERSONEL';
          await tx.caseStaff.create({ data: { caseId, staffMemberId: id, roleOnCase } });
          assigned.push({ staffMemberId: id, roleOnCase });
        }
      }
      return { selectionProvided: true, assigned };
    }

    // Seçim verilmediyse devirde olmayan varsayılan personeli ekle.
    const defaultStaffMembers = await tx.staffMember.findMany({
      where: { tenantId, isDefaultForNewCases: true, isActive: true },
      select: { id: true, staffType: true },
    });
    if (defaultStaffMembers.some(s => !lockedStaffIds.has(s.id))) {
      throw new ConflictException("Varsayılan personel değişti. Listeyi yenileyin.");
    }
    for (const staff of defaultStaffMembers) {
      const last = await lastLifecycleAction(tx, { tenantId, cardType: 'STAFF', cardId: staff.id });
      if (last?.action === 'OFFICE_ACCESS_FROZEN') continue;
      await tx.caseStaff.create({
        data: { caseId, staffMemberId: staff.id, roleOnCase: staff.staffType || 'PERSONEL' },
      });
      assigned.push({ staffMemberId: staff.id, roleOnCase: staff.staffType || 'PERSONEL' });
    }
    return { selectionProvided: false, assigned };
  }

  /**
   * Personel atamasını audit'le (ASSIGN-0: "dosyaya personel ekleme"). Yalnız seçim yoluyla
   * (dtoStaff verildiğinde) ve ≥1 personel atandığında anlamlı; default yol mevcut davranışı
   * AYNEN korur (ek audit üretmez). Tx DIŞINDA (commit sonrası) çağrılmalı.
   * @remarks Çağrıldığı yer: CaseService.create() → POST /cases (tx commit sonrası).
   */
  private async auditStaffAssignment(
    tenantId: string,
    caseId: string,
    assigned: { staffMemberId: string; roleOnCase: string }[],
    userId: string, // WP-1c-1: user-driven create-path → actor zorunlu
  ): Promise<void> {
    if (assigned.length === 0) return;
    await this.auditService.log({
      tenantId,
      action: 'CREATE',
      entityType: 'CASE_STAFF',
      entityId: caseId,
      userId, // WP-1c-1
      newValues: { staff: assigned },
      description: `Dosyaya ${assigned.length} personel atandı`,
    });
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CaseService.create() → POST /cases (müvekkilli dosyada otomatik açılış masraf talebi denenmeden önce)
  /// </remarks>
  /// Otomatik açılış masraf talebi oluşturulamayacaksa (peşin harç matrahı TL değil) sonucu döner; oluşturulabilecekse
  /// undefined. Okuma hatası dosya açılışını ENGELLEMEZ: yazma koruması ExpenseRequestService.createOpeningExpenseSet
  /// içinde aynı kuralla ayrıca uygulanır.
  private async resolveOpeningExpenseNotCreated(
    tenantId: string,
    caseId: string,
    expenseEmailRequested: boolean,
  ): Promise<OpeningExpenseNotCreatedOutcome | undefined> {
    try {
      const target = await loadExpenseTargetStatus(this.prisma, caseId, tenantId);
      if (!target.available || target.selectionRequired) {
        return {
          status: 'NOT_CREATED', reasonCode: target.selectionRequired ? EXPENSE_TARGET_REQUIRED : EXPENSE_TARGET_MISSING,
          message: target.message, requiredInfo: ['Dosyanın Finans bölümünden masraf hedefini seçin.'],
          notCalculableItems: [], caseCurrency: '', basisCurrencies: [], tariffCurrency: 'TRY',
          expenseEmailRequested, expenseEmailSent: false,
        };
      }
      const basis = await this.expenseRequestService.evaluateOpeningExpenseBasisForCase(caseId, tenantId);
      if (basis.calculable) return undefined;
      this.logger.warn(
        `Otomatik açılış masraf talebi oluşturulmadı (case=${caseId}): ${basis.reasonCode} [${basis.basisCurrencies.join(', ')}]`,
      );
      return buildOpeningExpenseNotCreatedOutcome(basis, expenseEmailRequested);
    } catch (error) {
      this.logger.warn(`Açılış masraf talebi hesap durumu okunamadı (case=${caseId}): ${(error as Error)?.message ?? error}`);
      return undefined;
    }
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CaseService.create() → POST /cases (müvekkilli dosya; peşin harç matrahı TL ise)
  /// </remarks>
  /// Otomatik açılış masraf setini oluşturur; kullanıcı istediyse masraf e-postasını dener. ASLA fırlatmaz: masraf ya da
  /// e-posta hatası dosya açılışını bozmaz. E-posta istenmiş ve gönderilememişse sonucu (neden + gereken bilgi) döner;
  /// gönderildiyse ya da istenmediyse undefined. Günlük satırı SONUCA göre yazılır.
  private async runOpeningExpenseAutomation(
    tenantId: string,
    caseId: string,
    fileNumber: string,
    shouldSendEmail: boolean,
    requesterUserId?: string,
  ): Promise<OpeningExpenseNotCreatedOutcome | OpeningExpenseEmailNotSentOutcome | ExpenseSendApprovalOutcome | undefined> {
    let expenseResult: { id?: string } | null | undefined;
    try {
      expenseResult = await this.expenseRequestService.createOpeningExpenseSet(caseId, tenantId, 'system');
    } catch (err: any) {
      this.logger.warn(`Otomatik masraf seti oluşturulamadı: ${err?.message ?? err}`);
      const code = err?.getResponse?.()?.code;
      if (code === EXPENSE_TARGET_REQUIRED || code === EXPENSE_TARGET_MISSING) {
        return {
          status: 'NOT_CREATED', reasonCode: code, message: err.getResponse().message,
          requiredInfo: ['Dosyanın Finans bölümünden masraf hedefini seçin.'],
          notCalculableItems: [], caseCurrency: '', basisCurrencies: [], tariffCurrency: 'TRY',
          expenseEmailRequested: shouldSendEmail, expenseEmailSent: false,
        };
      }
      if (code === INTEREST_RATE_UNAVAILABLE_CODE) {
        return {
          status: 'NOT_CREATED', reasonCode: code, message: err.getResponse().message,
          requiredInfo: ['Takip öncesi dönemin faiz oranı'],
          notCalculableItems: [{ itemCode: 'PESIN_HARC', label: 'Peşin Harç' }], caseCurrency: 'TRY', basisCurrencies: ['TRY'], tariffCurrency: 'TRY',
          expenseEmailRequested: shouldSendEmail, expenseEmailSent: false,
        };
      }
      if (code === TARIFF_ITEM_MISSING) {
        return {
          status: 'NOT_CREATED', reasonCode: code, message: err.getResponse().message,
          requiredInfo: ['Takip gününü kapsayan harç ve masraf tarifesi'],
          notCalculableItems: [], caseCurrency: 'TRY', basisCurrencies: ['TRY'], tariffCurrency: 'TRY',
          expenseEmailRequested: shouldSendEmail, expenseEmailSent: false,
        };
      }
      return shouldSendEmail
        ? buildOpeningExpenseEmailNotSentOutcome(describeOpeningExpenseEmailFailure('OPENING_REQUEST_NOT_CREATED'))
        : undefined;
    }
    this.logger.log(`Otomatik açılış masrafları oluşturuldu: ${fileNumber}`);
    if (!shouldSendEmail) return undefined;
    if (!expenseResult?.id) {
      return buildOpeningExpenseEmailNotSentOutcome(describeOpeningExpenseEmailFailure('OPENING_REQUEST_NOT_CREATED'));
    }

    let fallbackReason: OpeningExpenseEmailReasonCode = 'DELIVERY_NOT_CONFIRMED';
    try {
      const emailResult = await this.expenseRequestService.sendExpenseEmail(tenantId, expenseResult.id, requesterUserId ?? '');
      if (emailResult && 'approvalRequired' in emailResult && emailResult.approvalRequired) return emailResult;
      if (emailResult?.success === true) {
        this.logger.log(`Masraf talebi maili gönderildi: ${fileNumber}`);
        return undefined;
      }
    } catch (emailErr: any) {
      this.logger.warn(`Masraf maili gönderilemedi: ${emailErr?.message ?? emailErr}`);
      fallbackReason = emailErr instanceof NotFoundException && (await this.openerOutsideCaseTeam(tenantId, caseId, requesterUserId)) ? 'SENDER_NOT_ON_CASE_TEAM' : 'SEND_ERROR';
    }

    // Gönderilemedi: neden son e-posta denemesinin denetim kaydından okunur ve takip görevi yazılır. Okuma / görev
    // yazımı başarısız olsa da sonuç (genel nedenle) bildirilir.
    let failure: OpeningExpenseEmailFailure;
    try {
      failure = await this.expenseRequestService.recordOpeningExpenseEmailNotSent(tenantId, expenseResult.id, fallbackReason);
    } catch (recordErr: any) {
      this.logger.warn(`Masraf e-postası sonucu kaydedilemedi (${fileNumber}): ${recordErr?.message ?? recordErr}`);
      failure = describeOpeningExpenseEmailFailure(fallbackReason);
    }
    this.logger.warn(`Masraf talebi maili GÖNDERİLEMEDİ: ${fileNumber} (neden: ${failure.reasonCode})`);
    return buildOpeningExpenseEmailNotSentOutcome(failure);
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - runOpeningExpenseAutomation() → gönderim onayı kapısı "bulunamadı" dediğinde neden adlandırması
  /// </remarks>
  /// Dosyayı açan kişi dosya ekibinin dışında mı? Yalnız okur; okunamazsa neden tahmin edilmez (false). Gönderim kuralını değiştirmez.
  private async openerOutsideCaseTeam(tenantId: string, caseId: string, requesterUserId?: string): Promise<boolean> {
    if (!requesterUserId) return false;
    try {
      return !(await isActorOnCaseTeam(this.prisma, tenantId, requesterUserId, caseId));
    } catch (error) {
      this.logger.warn(`Dosya ekibi okunamadı (case=${caseId}): ${(error as Error)?.message ?? error}`);
      return false;
    }
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CaseService.create() → POST /cases ("Oluştur ve Masraf Maili Gönder" seçildiğinde)
  /// </remarks>
  /// E-posta denemesinin sonucunu yanıtta bildirebilmek için en çok OPENING_EXPENSE_EMAIL_WAIT_MS bekler. Süre dolarsa
  /// "sonuç henüz belli değil" döner; deneme arka planda sürer ve sonucu dosya sayfası + görev üzerinden görünür.
  private async awaitOpeningExpenseEmailOutcome(
    automation: Promise<OpeningExpenseNotCreatedOutcome | OpeningExpenseEmailNotSentOutcome | ExpenseSendApprovalOutcome | undefined>,
  ): Promise<OpeningExpenseNotCreatedOutcome | OpeningExpenseEmailNotSentOutcome | ExpenseSendApprovalOutcome | OpeningExpenseEmailResultPendingOutcome | undefined> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<OpeningExpenseEmailResultPendingOutcome>((resolve) => {
      timer = setTimeout(() => resolve(buildOpeningExpenseEmailResultPendingOutcome()), OPENING_EXPENSE_EMAIL_WAIT_MS);
    });
    try {
      return await Promise.race([automation, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CaseController.historicalImport() → POST /cases/historical-import (bayrak açık + ADMIN; kapılar controller'da)
  /// </remarks>
  /// Tarihsel dosya aktarımı: aynı dosya açılış yolu (tenant / FK / sınıflandırma / taraf / alacak kalemi doğrulamaları
  /// AYNEN), yalnız yeni takibin ilk gün yan etkileri olmadan. Ayrıntı: historical-import/case-historical-import.ts.
  async createHistoricalImport(tenantId: string, dto: HistoricalCaseImportDto, userId?: string, userRole?: string) {
    assertHistoricalImportPayload(dto.case);
    return this.create(tenantId, dto.case, userId, userRole, {
      historicalImport: { sourceSystem: dto.sourceSystem, sourceCaseRef: dto.sourceCaseRef },
    });
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CaseController.create() → POST /cases (Yeni takip oluşturma)
  /// - CaseService.createHistoricalImport() → POST /cases/historical-import (`options.historicalImport` ile)
  /// </remarks>
  async create(tenantId: string, dto: CreateCaseDto, userId?: string, userRole?: string, options: CaseCreateOptions = {}) {
    // Tarihsel aktarım (yalnız createHistoricalImport verir): yeni takibin ilk gün yan etkileri atlanır; undefined → bugünkü
    // yeni takip davranışı AYNEN.
    const historicalImport = options.historicalImport;
    // INTEREST_POLICY_ASSIGNED (HR-26: HUMAN actor zorunlu) için userId şart.
    // "Bu faiz politikasını kim atadı?" sorusunun cevabı olmadan event hukuken zayıf.
    // Fail-fast: tx başlamadan reddet ('unknown' actor kabul edilmez).
    if (!userId) {
      throw new BadRequestException(
        "Case oluşturmak için kullanıcı kimliği (userId) zorunludur (faiz politikası ataması audit'i)."
      );
    }

    // OWN-13 I02-R1: inline-yeni müvekkil oluşturma bir CLIENT mutasyonudur → D01 yetkisi
    // gerekir ve rol auth context'inden gelmelidir. Rol yoksa fail-closed: bilinmeyen rol
    // `client-mutation-policy` tarafından zaten reddedilir, burada sessizce varsayılan
    // ATANMAZ. Bu değer YALNIZ ClientService'e geçer; CASE davranışını değiştirmez.
    const clientMutationActor = buildClientMutationActor({ userId, tenantId, role: userRole });

    // Claim Formation: bütün Due batch'ini herhangi bir query, inline taraf oluşturma veya
    // transaction başlamadan önce doğrula. Legacy DueType.OTHER kayıtlarının read/update/
    // lifecycle yüzeyleri korunur; yalnız yeni formation admission fail-closed'dur.
    this.assertDueCreationAdmission(dto.dues ?? []);
    for (const instrument of dto.instruments ?? []) {
      assertCaseClaimCurrency(dto.currency ?? "TRY", instrument.currency);
    }
    // Evrak kabulü (MANUAL + OCR): kaynağı kapalı ya da işlenemeyen TEK kayıt bile varsa → 400; dosya,
    // taraf, evrak, alacak kalemi ve (commit-sonrası) K3 talebi hiç oluşmaz. Evraksız açılış etkilenmez.
    this.assertCaseInstrumentAdmission(dto.instruments ?? [], {
      ocr: this.multiInstrumentEnabled(),
      manual: this.manualCaseInstrumentsEnabled(),
    });

    // Açılış kalem beyanları ("faiz işler" + borçlu sorumluluğu seçimi): hiçbir yazmadan ÖNCE doğrulanır. Geçersiz
    // beyan, gösterilmemiş / değişmiş girdi ya da kapalı seçim bayrağında istek bütün olarak reddedilir → dosya, taraf
    // ve kalem hiç oluşmaz. Beyanlar kaleme YAZILMAZ; AYNI işlemin sonunda mevcut iki kişi onayına talep olarak açılır.
    let openingClaimPlan = this.assertOpeningClaimRequestsAdmissible(dto, Boolean(historicalImport));

    // B.5: Başlangıç statüsü validasyonu
    if (dto.caseStatus && !isInitialStatus(dto.caseStatus as LegalCaseStatus)) {
      throw new BadRequestException(
        `Geçersiz başlangıç statüsü: ${dto.caseStatus}. Sadece DERDEST, ISLEMDE veya DERKENAR seçilebilir.`
      );
    }

    // İlamlı Alt Kategori Validasyonları
    this.validateSubCategoryRules(dto);

    // PR-1 (F1): operasyonel sorumlu / bildirim hedefi (Case.sorumluPersonelId → User) create'te
    // persist edilir. Frontend zorunlu "Sorumlu" alanını gönderiyor, DTO kabul ediyordu, ama
    // create() data bloğu YAZMIYORDU → wizard'dan açılan her dosyada sessizce null kalıyordu (veri
    // kaybı). Tenant guard: batchUpdate ile AYNI kural — verilen User bu tenant'a ait değilse 400
    // (cross-tenant/geçersiz id sessizce yazılmaz). Boş/undefined → A2: write-site'ta oluşturan
    // kullanıcıya (userId) düşer; tenant kontrolü yalnız dto-provided id için çalışır.
    // tx ÖNCESİ (fail-fast): geçersiz sorumlu personelde hiçbir taraf/dosya yaratılmaz.
    if (dto.sorumluPersonelId) {
      const personel = await this.prisma.user.findFirst({
        where: { id: dto.sorumluPersonelId, tenantId },
        select: { id: true },
      });
      if (!personel) {
        throw new BadRequestException(
          'Geçersiz sorumlu personel: Belirtilen kullanıcı bu büroya ait değil'
        );
      }
    }

    // M2-A3a: Dosya Sorumlusu (gerçek kişi) tx-ÖNCESİ doğrula (fail-fast; allowNone=true=create'te
    // sahipsiz meşru). both → 400; pasif/cross-tenant aday → 400 → geçersizse HİÇ dosya/taraf yaratılmaz
    // (atomik). Sonuç tx.case.create data'sına yazılır = tek-adım atama (ayrı PATCH footgun'u kapanır).
    const resolvedResponsible = await validateResponsibleSelection(
      this.prisma,
      tenantId,
      { responsibleLawyerId: dto.responsibleLawyerId, responsibleStaffId: dto.responsibleStaffId },
      { allowNone: true }
    );

    // Sınıflandırma (takip türü / aşama / risk / durum etiketi / mahiyet): DTO bu alanları kabul ediyor ama
    // create() önceden YAZMIYORDU → sihirbazda seçilen takip türü sessizce kayboluyor, belge üretimi açık seçimi
    // bulamıyordu. Alanlar İSTEĞE BAĞLI kalır (sözleşme değişmez); verilen id batchUpdate ile AYNI tenant kuralıyla
    // doğrulanır. tx ÖNCESİ (fail-fast): geçersiz/başka büroya ait id'de istek bütün olarak 400 → dosya, taraf,
    // evrak, alacak kalemi hiç oluşmaz.
    await this.validateLookupIds(tenantId, {
      takipTuruId: dto.takipTuruId,
      asamaId: dto.asamaId,
      riskId: dto.riskId,
      durumEtiketiId: dto.durumEtiketiId,
      mahiyetTipiId: dto.mahiyetTipiId,
    });
    // Belgelenmiş olgusal çelişki: kambiyo alt formu ile kambiyo takip türünün belge türü (çek ↔ senet) — tx ÖNCESİ 400
    await this.assertClassificationConsistent(tenantId, dto);

    try {
      // B4/D: fileNumber ön-benzersizlik kontrolü — tx-öncesi taraf yaratımından
      // (resolveInlinePartiesInTx) HEMEN ÖNCE. Mükerrer dosya no'da Case tx zaten
      // aşağıdaki P2002 ile patlardı; fakat o ana dek inline-yeni müvekkil/borçlu/avukat
      // KALICI yaratılmış olurdu (orphan yan-etki). Erken 409 → hiç taraf yaratılmaz.
      // where TENANT-SCOPED: @@unique([tenantId, fileNumber]) constraint'i ile birebir.
      // NOT: Bu, atomiklik garantisi DEĞİL; eşzamanlı çift submit (TOCTOU) için aşağıdaki
      // P2002 catch backstop olarak KORUNUR.
      if (dto.fileNumber) {
        const duplicate = await this.prisma.case.findFirst({
          where: { tenantId, fileNumber: dto.fileNumber },
          select: { id: true },
        });
        if (duplicate) {
          throw new ConflictException(
            `Bu dosya numarası (${dto.fileNumber}) zaten kullanılıyor`
          );
        }
      }

      // Tarihsel aktarım: aynı kaynak dosya (kaynak sistem + kaynak dosya kimliği) bu büroya daha önce aktarıldıysa
      // taraf / dosya yazılmadan 409 (dosya no farklı verilse bile). Eşzamanlı çift gönderimde backstop dosya no
      // benzersizliğidir (P2002 → 409).
      if (historicalImport) {
        const alreadyImported = await this.prisma.case.findFirst({
          where: {
            tenantId,
            AND: [
              { metadata: { path: ["historicalImport", "sourceSystem"], equals: historicalImport.sourceSystem } },
              { metadata: { path: ["historicalImport", "sourceCaseRef"], equals: historicalImport.sourceCaseRef } },
            ],
          },
          select: { id: true },
        });
        if (alreadyImported) {
          throw new ConflictException({
            code: HISTORICAL_IMPORT_ALREADY_EXISTS,
            message: `Bu kaynak dosya (${historicalImport.sourceSystem} ${historicalImport.sourceCaseRef}) daha önce aktarıldı`,
          });
        }
      }

      // CASE-CREATE-FK-TENANT: Case'e bağlanacak tenant-scoped FK'ler (Client/Court/ExecutionOffice)
      // bu büroya ait mi? ValidationPipe yalnız SHAPE doğrular; caller'ın doğrudan verdiği MEVCUT id'ler
      // cross-tenant olabilir → guard'sız persist (clientId + caseClient creditorIds + courtId +
      // executionOfficeId) + findOne FK-join'i (client/court/executionOffice: true) başka tenant'ın TAM
      // kaydını döndürür (#246 update path ile AYNI sızıntı vektörü). tx ÖNCESİ (resolveInlinePartiesInTx'ten
      // ÖNCE) fail-fast: cross-tenant/geçersiz id'de hiçbir taraf/dosya yaratılmadan reddedilir.
      // Inline-YENİ müvekkiller (id YOK) burada ATLANIR; resolve içinde tenant-scoped ClientService.create
      // ile yaratıldıklarından zaten bu tenant'a aittir. caseClient TÜM creditor id'lerini persist ettiğinden
      // (ortak alacaklılar dahil, yalnız primary değil) hepsi tek tek doğrulanır.
      for (const creditor of dto.creditors ?? []) {
        if (creditor.id) {
          await this.validateCaseFkOwnership(tenantId, { clientId: creditor.id });
        }
      }
      await this.validateCaseFkOwnership(tenantId, {
        courtId: dto.courtId,
        executionOfficeId: dto.executionOfficeId,
      });
      // K3-A: istemcinin verdiği MEVCUT avukat id'leri bu büroya ait mi? Döngü avukat satırını tenant filtresiz okuyordu
      // → başka büronun avukatı dosyaya atanabiliyordu (ÖNCEDEN VAR). tx ÖNCESİ: reddedilen istekte hiçbir yazma olmaz.
      // Satır içi yeni avukatlar (id YOK) tx içinde tenant-kapsamlı LawyerService ile çözülür → burada atlanır.
      await this.assertExistingLawyersInTenant(tenantId, dto.lawyers);

      // DAR ATOMİKLİK (owner GO 2026-09-12): satır içi taraf yazmaları ARTIK dosya transaction'ının
      // İÇİNDE. Commit-sonrası "best-effort" işler (görev senkronizasyonu) transaction'a TAŞINMAZ;
      // `afterCommit` ile kuyruğa alınıp commit'ten SONRA çalıştırılır.
      // Borçlu/adres SAHİPLİK guard'ı tx ÖNCESİ kalır (fail-fast, salt okuma): girdileri YALNIZ
      // dto'dan gelen MEVCUT id'lerdir. `resolveInlinePartiesInTx` yalnız TENANT-KAPSAMLI dedup
      // (`checkDuplicateInternal` → where:{tenantId,...}) ve tenant-scoped create ile id üretir, yani
      // resolve SONRASI doğrulama yapmanın güvenlik katkısı yoktur. Guard'ı ÖNE almak ayrıca eski
      // sıradaki orphan'ı da kapatır: cross-tenant borçlu 404'ü artık taraf satırları yaratılmadan verilir.
      const visibleCase = await requireCaseViewScope(this.caseViewScopeService)?.caseRowFilter(tenantId, userId);
      // FINAL R04 8-A: kimlik numarasıyla yapılan başvurular burada, aktörün gördüğü borçlunun kimliğine çevrilir. Önizleme özetleri
      // yukarıda, kullanıcıya gösterilen girdiyle (başvurularla) doğrulandı; çek önizlemesi için ters eşleme saklanır.
      const debtorIdByRef = await resolveIdentityReferences(this.prisma, tenantId, userId, dto.caseDebtors ?? [], visibleCase);
      if (debtorIdByRef.size > 0) {
        dto = this.bindIdentityReferences(dto, debtorIdByRef);
        openingClaimPlan = openingClaimPlan && rebindOpeningClaimPlan(openingClaimPlan, debtorIdByRef);
      }
      await this.validateDebtorOwnershipBeforeCreate(tenantId, dto, visibleCase, userId);

      // K3-L Faz 2b: lehine aval bilgisi tutarlılığı — hiçbir yazmadan ÖNCE hızlı red
      assertAvalBeneficiariesConsistent(dto.caseDebtors ?? []);
      // Bu istekte oluşturulan ÇEK kayıtları (commit sonrası K3 talebi için)
      const createdCekInstruments: CreatedCekInstrumentRef[] = [];

      let deferredAfterCommit: Array<() => Promise<void>> = [];

      const result = await this.prisma.$transaction(async (tx) => {
        const { ctx: partyTxCtx, deferred } = createPartyWriteTxContext(tx);
        deferredAfterCommit = deferred; // DİZİ REFERANSI: kuyruğa sonradan eklenenler de görünür

        // RFA-016: inline-yeni taraflar (id YOK) guard'lı servislerle resolve edilir (Tasarım A):
        // guard mantığı replike edilmez, exact/identity eşleşmesi mevcut kaydı reuse eder. Böylece
        // tx içinde duplicate guard bypass'lı tx.client/lawyer/debtor.create kalmaz.
        // ADIM 0 (AK-1a VIEWER + AK-2 ayrıcalık) yetki reddi İLK kalıcı yazmadan ÖNCE verilir ve
        // transaction'ın en başında olduğu için hiçbir satır yazılmaz (403 → boş rollback).
        await this.resolveInlinePartiesInTx(tenantId, dto, clientMutationActor, partyTxCtx, visibleCase);

        // Satır içinde eşleşen avukat da artık kimliğiyle biliniyor. Case yazılmadan önce
        // seçili ve varsayılan adayları birlikte sabitle. Sonradan eklenen varsayılan kilitli değildir.
        const team = await this.lockTeamEntriesInTx(tx, tenantId, userId, {
          opening: true, lawyerIds: (dto.lawyers ?? []).flatMap(l => l.id ? [l.id] : []),
          staffIds: (dto.staff ?? []).map(s => s.staffMemberId).filter(Boolean),
          defaultLawyers: !historicalImport, defaultStaff: !historicalImport && !Array.isArray(dto.staff),
          ...resolvedResponsible,
        });
        // Ön kontrolden sonra pasifleşen veya uygunluğunu kaybeden adayı yazma.
        if (resolvedResponsible.responsibleLawyerId || resolvedResponsible.responsibleStaffId) {
          await lockOperationOwnerInTx(tx, tenantId, userId, {
            responsibleLawyerId: resolvedResponsible.responsibleLawyerId ?? undefined,
            responsibleStaffId: resolvedResponsible.responsibleStaffId ?? undefined,
          });
        } else {
          // Sorumlu seçilmezse de kartları beklerken aktörün hesabı kapanmış olabilir.
          const [actor] = await tx.$queryRaw<{ role: string }[]>`
            SELECT "role" FROM "User"
            WHERE "tenantId" = ${tenantId} AND "id" = ${userId} AND "isActive" FOR SHARE`;
          if (!actor || actor.role === "VIEWER") throw new ForbiddenException("Dosya işlemi için yetkiniz yok.");
        }

        // 1. Alacaklıları (Clients) hazırla - tüm creditors'ları kaydet
        const clientIds: string[] = [];
        let primaryClientId: string | undefined;
        
        if (dto.creditors && dto.creditors.length > 0) {
          for (const creditor of dto.creditors) {
            // RFA-016: inline-yeni müvekkil id'si tx ÖNCESİ guard'lı ClientService.create ile
            // resolve edildi (reuse/reactivate dahil). Burada tx.client.create YOK; yalnız id kullanılır.
            if (!creditor.id) continue; // isimsiz/çözülemeyen → atla
            clientIds.push(creditor.id);
            if (!primaryClientId) primaryClientId = creditor.id;
          }
        }
        await this.assertClientsActiveInTx(tx, tenantId, clientIds);

        // İcra dairesinin UYAP kodunu al (eğer DTO'da yoksa)
        let uyapBirimKodu = dto.uyapBirimKodu;
        if (!uyapBirimKodu && dto.executionOfficeId) {
          const executionOffice = await tx.executionOffice.findUnique({
            where: { id: dto.executionOfficeId },
            select: { uyapCode: true },
          });
          uyapBirimKodu = executionOffice?.uyapCode || undefined;
        }

        // 2. Case oluştur
        const newCase = await tx.case.create({
          data: {
            tenantId,
            fileNumber: dto.fileNumber,
            executionFileNumber: dto.executionFileNumber,
            type: dto.type,
            subType: dto.subType,
            status: dto.status || "ACTIVE",
            // Yeni alanlar
            executionPath: dto.executionPath || "HACIZ",
            caseStatus: dto.caseStatus || "DERDEST",
            caseDate: dto.startDate ? new Date(dto.startDate) : new Date(),
            executionOfficeId: dto.executionOfficeId,
            uyapBirimKodu: uyapBirimKodu,
            hasUyapWarning: !uyapBirimKodu,
            hasArticle4Request: dto.hasArticle4Request || false,
            // Tarihsel aktarım: dosya incelenene kadar otomasyon / UYAP işlemi / müvekkile gösterim KAPALI açılır
            // (kullanıcı mevcut PATCH /cases/:id ile açar). Yeni takip: bugünkü varsayılanlar AYNEN.
            isAutomationEnabled: !historicalImport,
            ...(historicalImport && { allowUyapActions: false, showToClient: false }),
            // Alt Kategori ve Para Birimi (UYAP Uyumlu)
            subCategory: dto.subCategory || "GENEL",
            currency: dto.currency || "TRY",
            // MTS Bilgileri
            isMtsCase: dto.isMtsCase || false,
            mtsReferenceNo: dto.mtsReferenceNo,
            // Faiz Bilgileri
            interestType: dto.interestType || "YASAL",
            // K3-L KP-2: tür istekte açıkça gelmediyse şema varsayılanı (YASAL) KESİN tercih sayılmaz — kaynağı yazılır
            metadata: {
              interestTypeSource: caseInterestTypeSourceForCreate(dto.interestType),
              // Tarihsel aktarım: kaynak sistem + kaynak dosya kimliği + aktarım kaydı (yinelenen aktarım denetimi bunu okur)
              ...(historicalImport && {
                historicalImport: {
                  sourceSystem: historicalImport.sourceSystem,
                  sourceCaseRef: historicalImport.sourceCaseRef,
                  importedAt: new Date().toISOString(),
                  importedById: userId,
                } satisfies HistoricalImportMarker,
              }),
            },
            interestStartDate: dto.interestStartDate ? new Date(dto.interestStartDate) : undefined,
            interestDescription: dto.interestDescription || this.generateInterestDescription(dto),
            // Döviz talebi: yalnız istekte gelen değer yazılır; varsayılan talep biçimi ya da kur günü yoktur (K-20)
            ...(dto.exchangeDate && { exchangeDate: new Date(dto.exchangeDate) }),
            exchangeRateType: dto.fxClaimForm ? legacyRateTypeFor(dto.fxClaimForm) : dto.exchangeRateType,
            fxClaimForm: dto.fxClaimForm,
            fxRateType: dto.fxRateType,
            fxRate: dto.fxRate,
            fxRateSource: dto.fxRateSource?.trim() || undefined,
            fxTlEquivalent: dto.fxTlEquivalent,
            // Nafaka Bilgileri
            ...(dto.nafakaStartDate && { nafakaStartDate: new Date(dto.nafakaStartDate) }),
            ...(dto.monthlyNafakaAmount && { monthlyNafakaAmount: dto.monthlyNafakaAmount }),
            // OCR / Belge Tarama Bilgileri
            ...(dto.preDetectedCaseType && { preDetectedCaseType: dto.preDetectedCaseType }),
            ...(dto.preDetectedSubCategory && { preDetectedSubCategory: dto.preDetectedSubCategory }),
            ...(dto.ocrText && { ocrText: dto.ocrText.substring(0, 2000) }), // İlk 2000 karakter
            ...(dto.isAutoDetected !== undefined && { isAutoDetected: dto.isAutoDetected }),
            ...(dto.confidenceScore !== undefined && { confidenceScore: dto.confidenceScore }),
            ...(dto.sourceDocumentId && { sourceDocumentId: dto.sourceDocumentId }),
            ...(dto.detectionKeywords && { detectionKeywords: dto.detectionKeywords }),
            // Eski alanlar
            clientId: primaryClientId,
            courtId: dto.courtId,
            principalAmount: dto.principalAmount,
            interestRate: dto.interestRate,
            startDate: dto.startDate ? new Date(dto.startDate) : undefined,
            notes: dto.notes,
            // PR-1 (F1): operasyonel sorumlu / bildirim hedefi (User) — tx öncesi tenant-doğrulandı.
            // A2: sorumlu boşsa oluşturan kullanıcıya (userId; yukarıda zorunlu) düşer — yeni dosya
            // sahipsiz kalamaz. Eski null kayıtlar için backfill YOK (ayrı PR).
            sorumluPersonelId: dto.sorumluPersonelId || userId,
            // M2-A3a: gerçek kişi Dosya Sorumlusu — tx içinde kilit altında yeniden doğrulandı.
            // none → ikisi de null (sahipsiz, meşru); DB CHECK both-set'i ayrıca engeller.
            responsibleLawyerId: resolvedResponsible.responsibleLawyerId,
            responsibleStaffId: resolvedResponsible.responsibleStaffId,
            // WP-1b: dosyayı oluşturan kullanıcı (creator attribution). userId yukarıda zorunlu;
            // eski null kayıtlar için backfill YOK (ayrı/yok). Operasyon owner'dan AYRI kavram.
            createdById: userId,
            // Sınıflandırma — tx öncesi validateLookupIds ile tenant-doğrulandı; verilmeyen alan NULL kalır
            // (türetme/varsayılan YOK). mahiyetKodu lookup değildir (UYAP/büro kısa kodu) → olduğu gibi.
            takipTuruId: dto.takipTuruId || undefined,
            asamaId: dto.asamaId || undefined,
            riskId: dto.riskId || undefined,
            durumEtiketiId: dto.durumEtiketiId || undefined,
            mahiyetTipiId: dto.mahiyetTipiId || undefined,
            mahiyetKodu: dto.mahiyetKodu || undefined,
          },
        });

        // 3. CaseClient ilişkilerini oluştur (tüm alacaklılar için)
        // (CodeQL js/loop-bound-injection: yerel dizi üzerinde for…of; sıra ve roller aynı.)
        for (const [index, clientId] of clientIds.entries()) {
          await tx.caseClient.create({
            data: {
              caseId: newCase.id,
              clientId,
              role: index === 0 ? "ALACAKLI" : "ORTAK_ALACAKLI",
            },
          });
        }

        // 4. Avukatları - mevcut veya yeni
        // B5/D: oluşturulan CaseLawyer'ları izle (post-loop "≥1 sorumlu" invariant'ı için).
        const createdCaseLawyers: { id: string; lawyerRank: string | null; isResponsible: boolean }[] = [];
        // K3-A: açılışta oluşan her avukat ataması (varsayılan yetki anlık kopyası için)
        const openingLawyerAssignments: { caseLawyerId: string; lawyerId: string }[] = [];
        if (dto.lawyers && dto.lawyers.length > 0) {
          for (const lawyerDto of dto.lawyers) {
            let lawyerRank: string | null = null;
            
            // RFA-016: inline-yeni avukat id'si tx ÖNCESİ guard'lı LawyerService.create ile resolve
            // edildi (reuse/reactivate dahil). Burada tx.lawyer.create YOK; yalnız id kullanılır.
            if (!lawyerDto.id) continue; // isimsiz/çözülemeyen → atla
            const lawyerId = lawyerDto.id;
            const existingLawyer = await tx.lawyer.findUnique({
              where: { id: lawyerId },
              select: { lawyerRank: true },
            });
            lawyerRank = existingLawyer?.lawyerRank || null;

            // LawyerRank'e göre CaseLawyerRole belirle
            let caseRole: 'RESPONSIBLE' | 'ASSIGNED' | 'ASSISTANT' | 'INTERN' = 'ASSIGNED';
            if (lawyerDto.isResponsible) {
              caseRole = 'RESPONSIBLE';
            } else if (lawyerRank) {
              // Büro ayarlarındaki rank'e göre dosya rolü
              switch (lawyerRank) {
                case 'PARTNER':
                case 'MANAGER':
                  caseRole = 'RESPONSIBLE'; // Ortak/Yönetici → Sorumlu
                  break;
                case 'AUTHORIZED':
                  caseRole = 'ASSIGNED'; // Yetkili → Atanmış
                  break;
                case 'LAWYER':
                  caseRole = 'ASSISTANT'; // Avukat → Yardımcı
                  break;
                case 'INTERN':
                  caseRole = 'INTERN'; // Stajyer → Stajyer
                  break;
                default:
                  caseRole = 'ASSIGNED';
              }
            }

            const createdLawyer = await tx.caseLawyer.create({
              data: {
                caseId: newCase.id,
                lawyerId,
                canSign: lawyerDto.canSign || false,
                // ASSIGN-4b/index-safety: loop HİÇBİR satırı isResponsible=true yazmaz; "tam 1"
                // sorumlu post-loop planResponsible ile promote edilir → tx içinde geçici >1 YOK
                // (PR-C kısmi tekil index ile uyumlu). createdCaseLawyers izi GERÇEK niyeti taşır.
                isResponsible: false,
                hasSignatureAuthority: lawyerDto.hasSignatureAuthority || false,
                role: caseRole,
              },
            });
            createdCaseLawyers.push({ id: createdLawyer.id, lawyerRank, isResponsible: caseRole === 'RESPONSIBLE' });
            openingLawyerAssignments.push({ caseLawyerId: createdLawyer.id, lawyerId });
          }
        }

        // R06b S25: işlem öncesi denetimden sonra görünürlük değişmiş olabilir; bağ yazılmadan ÖNCE yinelenir (bağdan sonra borçlu bu
        // dosya üzerinden görünür olur). Satır içi borçluda aynı denetim resolveInlinePartiesInTx'tedir.
        if (dto.caseDebtors?.length) await assertDebtorsInViewScope(tx, tenantId, userId, dto.caseDebtors.map((d) => d.debtorId), visibleCase);

        // 5. Borçluları - Yeni CaseDebtor formatı (öncelikli)
        if (dto.caseDebtors && dto.caseDebtors.length > 0) {
          for (const caseDebtorDto of dto.caseDebtors) {
            // Adres seçilmediyse sunucu seçer; başkasının ya da elverişsiz adres varsayılan olmaz (ADR-3)
            const addresses = caseDebtorDto.selectedAddressId ? [] : await tx.debtorAddress.findMany({ where: { debtorId: caseDebtorDto.debtorId } });
            const createdCaseDebtor = await tx.caseDebtor.create({
              data: {
                caseId: newCase.id,
                debtorId: caseDebtorDto.debtorId,
                role: (caseDebtorDto.role as any) || "ASIL_BORCLU",
                // K3-L Faz 2b: lehine aval (yalnız AVAL rolünde; tutarlılık tx öncesi doğrulandı)
                avalForDebtorId: caseDebtorDto.avalForDebtorId?.trim() || null,
                liabilityAmount: caseDebtorDto.liabilityAmount,
                liabilityType: caseDebtorDto.liabilityType,
                notificationMode: (caseDebtorDto.notificationMode as any) || "NORMAL",
                ...initialAddressSelection(caseDebtorDto, addresses),
                prepareNotification: caseDebtorDto.prepareNotification ?? true,
                ilanenJustification: caseDebtorDto.ilanenJustification,
                caseNote: caseDebtorDto.caseNote,
              } as any,
            });
            if (caseDebtorDto.selectedAddressId) {
              const address = await tx.debtorAddress.findUnique({ where: { id: caseDebtorDto.selectedAddressId }, select: { id: true, ...ADDRESS_ORIGIN_SELECT } });
              const foreign = justifyForeignAddress(address, caseDebtorDto);
              if (foreign) await this.auditService.logInTransaction(tx, foreignSelectionAudit(tenantId, "CASE_DEBTOR", createdCaseDebtor.id, userId, foreign));
            }
          }
        }
        // Eski format (geriye uyumluluk) - sadece caseDebtors yoksa kullan
        else if (dto.debtors && dto.debtors.length > 0) {
          for (const debtorDto of dto.debtors) {
            // RFA-016: inline-yeni borçlu id'si tx ÖNCESİ guard'lı DebtorService.create ile resolve
            // edildi (kimlik eşleşmesi → reuse). Burada tx.debtor.create YOK; yalnız id kullanılır.
            if (!debtorDto.id) continue; // isimsiz/çözülemeyen → atla
            await tx.caseDebtor.create({
              data: {
                caseId: newCase.id,
                debtorId: debtorDto.id,
                role: "ASIL_BORCLU",
              },
            });
          }
        }

        // 6. Alacak Kalemleri (Dues)
        let duesPrincipal = 0;
        // dues[] sırasıyla hizalı kalem kimlikleri (kalem üretmeyen satırda null) — açılış kalem beyanları için.
        let openingClaimItemIds: Array<string | null> = [];
        if (dto.dues && dto.dues.length > 0) {
          const createdDues: DueForClaimItemSync[] = [];
          const accrualDeclared = new Set(dto.openingClaimRequests?.interestAccruals?.map((accrual) => accrual.dueIndex));
          for (const [dueIndex, rawDue] of dto.dues.entries()) {
            // S24: faiz seçilmemiş masraf / harç / icra vekâlet ücreti büro tercihiyle faizsiz gelir; "faiz işler" beyanı üstündür
            const dueDto = historicalImport || accrualDeclared.has(dueIndex)
              ? rawDue
              : withOfficeNoInterestDefault(rawDue, newCase.proceedingType === "JUDGMENT_ENFORCEMENT");
            const normalizedInterest = this.normalizeDueInterestForWrite(dueDto, userId);
            const due = await tx.due.create({
              data: {
                caseId: newCase.id,
                type: dueDto.type,
                description: dueDto.description,
                amount: dueDto.amount,
                dueDate: new Date(dueDto.dueDate),
                // Kalem para birimi = DOSYA para birimi (DueDto açılışta kalem bazında para birimi taşımaz). Yazılmazsa şema
                // varsayılanı (TRY) devreye girer: dövizli dosyanın kalemi ve ondan türeyen ClaimItem TRY damgalanırdı.
                currency: newCase.currency,
                ...normalizedInterest.persisted,
                interestStartDate: dueDto.interestStartDate ? new Date(dueDto.interestStartDate) : undefined,
                interestEndDate: dueDto.interestEndDate ? new Date(dueDto.interestEndDate) : undefined,
                // FATURA (G2-wire): belge/KDV alanlarını Due'ya yaz (sourceDocumentType+kdvAmount Due alanı DEĞİL)
                sourceDocumentNo: dueDto.sourceDocumentNo,
                hasKdv: dueDto.hasKdv ?? false,
                kdvRate: dueDto.kdvRate,
              },
            });
            createdDues.push({
              id: due.id,
              type: due.type as DueType,
              description: due.description ?? undefined,
              amount: Number(due.amount),
              dueDate: due.dueDate.toISOString(),
              currency: due.currency,
              sortOrder: due.sortOrder,
              interestType: due.interestType === null ? null : due.interestType ? (due.interestType as InterestType) : undefined,
              interestTypeCode: due.interestTypeCode,
              interestRate: normalizeDueInterestRate(due.interestRate),
              ...normalizedInterest.bridge,
              interestStartDate: serializeDueInterestDate(due.interestStartDate),
              interestEndDate: serializeDueInterestDate(due.interestEndDate),
              interestAmount: dueDto.interestAmount,
              // FATURA (G2-wire): Due-alanları due'dan · sourceDocumentType+kdvAmount dueDto'dan (in-memory)
              sourceDocumentNo: due.sourceDocumentNo ?? undefined,
              sourceDocumentType: dueDto.sourceDocumentType,
              hasKdv: due.hasKdv ?? undefined,
              kdvRate: normalizeDueInterestRate(due.kdvRate),
              kdvAmount: dueDto.kdvAmount,
              // PR-2c: İLAM/KİRA belge alanları dueDto'dan (in-memory; Due kolonu değil → round-trip'te kaybolmaz)
              ilamMahkeme: dueDto.ilamMahkeme,
              ilamEsasNo: dueDto.ilamEsasNo,
              ilamKararNo: dueDto.ilamKararNo,
              davaTarihi: dueDto.davaTarihi,
              ilamKesinlesmeTarihi: dueDto.ilamKesinlesmeTarihi,
              issueDate: dueDto.issueDate,
              kiraDonemBaslangic: dueDto.kiraDonemBaslangic,
              kiraDonemBitis: dueDto.kiraDonemBitis,
              // Vekâlet ücreti kaynağı (owner K1): Due kolonu değil → in-memory, yalnız açık girdi.
              attorneyFeeBasis: dueDto.attorneyFeeBasis,
              commissionBasis: dueDto.commissionBasis,
              nafakaPeriodKey: dueDto.nafakaPeriodKey,
            });
          }

          // 6b. G1 KÖPRÜSÜ — kanonik ClaimItem'lar üret (bakiye motoru bunları okur).
          // Due satırları korunur (legacy/transition + nafaka takvimi); NAFAKA için
          // ClaimItem üretilmez. Aynı tx içinde, tenantId zorunlu.
          const claimItemIdByDueId = await this.createClaimItemsFromDues(tx, tenantId, newCase.id, createdDues, userId);
          openingClaimItemIds = createdDues.map((due) => claimItemIdByDueId.get(due.id) ?? null);

          // Ana para (dues PRINCIPAL); case.update aşağıda instrument ile birleştirilir.
          duesPrincipal = dto.dues
            .filter(d => d.type === 'PRINCIPAL')
            .reduce((sum, d) => sum + d.amount, 0);
        }

        // 6c. PR-N3-wire: kambiyo enstrümanları → CaseInstrument + bağlı PRINCIPAL ClaimItem
        // (flag-gated AS1; K1: PRINCIPAL tek kaynak = instrument, dues'da tekrarlanmaz → çift-sayım yok).
        const instrumentPrincipal = await this.createInstrumentsAndClaims(
          tx,
          tenantId,
          newCase.id,
          dto.instruments ?? [],
          this.multiInstrumentEnabled(),
          userId,
          this.manualCaseInstrumentsEnabled(),
          createdCekInstruments,
        );

        // Ana para toplamı = dues PRINCIPAL + instrument PRINCIPAL → case.principalAmount (G5 @deprecated).
        const totalPrincipal = duesPrincipal + instrumentPrincipal;
        if (totalPrincipal > 0) {
          await tx.case.update({
            where: { id: newCase.id },
            data: { principalAmount: totalPrincipal },
          });
        }

        // 7. Varsayılan stajyer avukatları ekle (isDefaultForNewCases = true)
        // Tarihsel aktarım: ATLANIR — yalnız istekte açıkça eşlenen avukatlar bağlanır (varsayılan liste başka sistemde
        // açılmış dosyanın kişisi değildir).
        const existingLawyerIds = dto.lawyers?.map(l => l.id).filter(Boolean) || [];
        const defaultInternLawyers = historicalImport ? [] : await tx.lawyer.findMany({
          where: {
            tenantId,
            isDefaultForNewCases: true,
            isActive: true,
            id: { notIn: existingLawyerIds as string[] }, // Zaten eklenmişleri hariç tut
          },
          select: { id: true, lawyerRank: true },
        });

        if (defaultInternLawyers.some(l => !team.lawyerIds.has(l.id))) {
          throw new ConflictException("Varsayılan avukatlar değişti. Listeyi yenileyin.");
        }
        for (const lawyer of defaultInternLawyers) {
          const last = await lastLifecycleAction(tx, { tenantId, cardType: 'LAWYER', cardId: lawyer.id });
          if (last?.action === 'OFFICE_ACCESS_FROZEN') continue;
          const createdIntern = await tx.caseLawyer.create({
            data: {
              caseId: newCase.id,
              lawyerId: lawyer.id,
              canSign: false,
              isResponsible: false,
              hasSignatureAuthority: false,
              role: lawyer.lawyerRank === 'INTERN' ? 'INTERN' : 'ASSISTANT',
            },
          });
          createdCaseLawyers.push({ id: createdIntern.id, lawyerRank: lawyer.lawyerRank, isResponsible: false });
          openingLawyerAssignments.push({ caseLawyerId: createdIntern.id, lawyerId: lawyer.id });
        }

        // K3-A (owner GO 2026-09-30): yönetimce açıkça belirlenmiş varsayılan yetkilerin ANLIK kopyası + denetim
        // (aynı tx; denetim yazılamazsa dosya da oluşmaz). Kesin tazminat/onay DEĞİL — yalnız dosya yetkisi.
        await this.applyManagementDefaultPermissionsInTx(tx, tenantId, newCase.id, openingLawyerAssignments, userId);

        // B5/D + ASSIGN-4b: "TAM OLARAK 1 sorumlu avukat" invariant'ı. Loop artık HİÇBİR satırı
        // isResponsible=true yazmaz (index-safety) → bu noktada DB'de sorumlu sayısı 0; niyet
        // (explicit isResponsible / PARTNER-MANAGER) createdCaseLawyers izinde taşınır. planResponsible
        // önceliğe göre BİR satır seçer; aşağıda yalnız o promote edilir (0→1, asla geçici >1) →
        // avukatsız dosya hariç tam 1. demote demoteIds'i isResponsible=false + role=ASSIGNED'a çeker
        // (loop'ta role=RESPONSIBLE yazılmış olabilen niyet-satırlarının rol temizliği).
        // (isResponsible ⇔ role===RESPONSIBLE tutarlılığı korunur.)
        const { keepId: responsibleKeptId, demoteIds: responsibleDemotedIds } =
          planResponsible(createdCaseLawyers, null);
        if (responsibleKeptId) {
          await tx.caseLawyer.update({
            where: { id: responsibleKeptId },
            data: { isResponsible: true, role: 'RESPONSIBLE' },
          });
        }
        for (const demoteId of responsibleDemotedIds) {
          await tx.caseLawyer.update({
            where: { id: demoteId },
            data: { isResponsible: false, role: 'ASSIGNED' },
          });
        }

        // 8. Personel ata (ASSIGN-2a). dto.staff verilmişse SEÇİM kanonik otorite (default ile
        //    MERGE YOK); verilmemişse devirde olmayan varsayılanlar eklenir. Detay: assignCaseStaff.
        //    Tarihsel aktarım: `staff` verilmediyse BOŞ seçim sayılır → varsayılan personel eklenmez.
        const staffResult = await this.assignCaseStaff(
          tx,
          tenantId,
          newCase.id,
          historicalImport ? (dto.staff ?? []) : dto.staff,
          team.staffIds,
        );

        // 8.5. CASE_OPENED domain event (HR-39: same-tx append)
        await this.domainEventIngestService.appendInTransaction(tx, {
          header: {
            eventId: randomUUID(),
            aggregateType: 'Case',
            aggregateId: newCase.id,
            eventType: 'CASE_OPENED',
            occurredAt: new Date().toISOString(),
            occurredAtConfidence: 'SYSTEM_VERIFIED',
            actor: { type: 'HUMAN', userId: userId || 'unknown' },
            tenantId,
          },
          payload: {
            fileNumber: newCase.fileNumber,
            type: newCase.type,
            subType: newCase.subType,
            executionPath: newCase.executionPath,
            caseStatus: newCase.caseStatus,
            currency: newCase.currency,
            caseDate: newCase.caseDate?.toISOString(),
          },
        });

        // 8.6. INTEREST_POLICY_ASSIGNED domain event (doc 14, Sprint 2C)
        // Legal computation contract: CASE_OPENED'dan sonra aynı tx'te → aggregateVersion 2 (otomatik).
        // Payload hesap KURALIDIR, sonucu değil (Anayasa D); değer alanları taşımaz.
        await this.domainEventIngestService.appendInTransaction(tx, {
          header: {
            eventId: randomUUID(),
            aggregateType: 'Case',
            aggregateId: newCase.id,
            eventType: 'INTEREST_POLICY_ASSIGNED',
            occurredAt: new Date().toISOString(),
            occurredAtConfidence: 'SYSTEM_VERIFIED',
            actor: { type: 'HUMAN', userId },
            tenantId,
          },
          payload: ((): Record<string, unknown> => {
            // doc 24: dto.CaseType → interest config.CaseType (explicit, exhaustive mapping).
            // resolveInitialPolicy imzası değişmez; audit alanları (sourceCaseType/mappingReasoning)
            // additive olarak payload'a eklenir.
            const policyMapping = mapDtoCaseTypeToInterestCaseType(dto.type);
            return {
              ...resolveInitialPolicy(policyMapping.configType, {
                interestStartDate: dto.interestStartDate,
                startDate: dto.startDate,
              }),
              sourceCaseType: policyMapping.sourceCaseType,
              mappingReasoning: policyMapping.reasoning,
            };
          })(),
        });

        // 9. Tam case'i döndür
        const createdCase = await tx.case.findUnique({
          where: { id: newCase.id },
          include: {
            client: { select: { id: true, name: true } },
            debtors: {
              orderBy: ADDED_ORDER,
              include: { debtor: { select: { id: true, name: true } } },
            },
            lawyers: {
              include: { lawyer: { select: { id: true, name: true, surname: true } } },
            },
            dues: true,
          },
        });

        // Açılış kalem beyanları — AYNI işlemin SON adımı: beyanlar mevcut yüksek etkili kalem değişikliği onayına talep
        // olarak açılır (iki kişi kuralı ve yazma kapıları aynen). Talep açılamazsa hata yükselir ve dosya, taraflar,
        // kalemler dahil HER ŞEY geri alınır: kesinti penceresi ve talebi açılmamış "başarılı" açılış yoktur.
        const openingClaimRequests: OpeningClaimRequestsOutcome | undefined =
          openingClaimPlan && this.openingClaimRequests
            ? await this.openingClaimRequests.requestInTransaction(tx, {
                tenantId,
                userId,
                caseId: newCase.id,
                plan: openingClaimPlan,
                claimItemIdByDueIndex: openingClaimItemIds,
              })
            : undefined;

        // WP-1d-pre: ilk operasyon sorumlusu izi, dosya ile birlikte kalıcılaşır.
        if (resolvedResponsible.responsibleLawyerId || resolvedResponsible.responsibleStaffId) {
          await this.auditService.logInTransaction(tx, {
            tenantId,
            action: 'CREATE',
            entityType: 'CASE',
            entityId: newCase.id,
            userId,
            oldValues: { responsibleLawyerId: null, responsibleStaffId: null },
            newValues: {
              responsibleLawyerId: resolvedResponsible.responsibleLawyerId,
              responsibleStaffId: resolvedResponsible.responsibleStaffId,
            },
            metadata: {
              changeType: 'OPERATION_OWNER_INITIALIZED',
              source: 'CaseService.create',
              createdById: userId,
              temporalOrigin: true,
            },
          });
        }

        return { case: createdCase, clientIds, lawyerIds: dto.lawyers?.map(l => l.id).filter(Boolean) || [], staffResult, responsibleKeptId, responsibleDemotedIds, openingClaimRequests };
      }, CASE_CREATE_TRANSACTION_OPTIONS);

      // DAR ATOMİKLİK: transaction COMMIT EDİLDİ → kuyruğa alınmış commit-sonrası (best-effort)
      // işler şimdi çalışır. Hata dosyayı GERİ ALMAZ (commit oldu) ve kalan işleri durdurmaz.
      await runAfterCommitJobs(deferredAfterCommit, (error) =>
        this.logger.warn(
          `Dosya oluşturma sonrası görev senkronizasyonu başarısız: ${(error as any)?.message ?? error}`,
        ),
      );

      // K3-L Faz 2b: kullanıcının AÇIK seçimiyle çek tazminatı K3 onay talebi — commit SONRASI (talep servisi çek
      // kaydını ve rolleri commit edilmiş veriden okur). Hata dosyayı geri almaz; sonuç yanıtta raporlanır.
      let checkPenaltyFormation: CheckPenaltyFormationOutcome | undefined;
      try {
        checkPenaltyFormation = await this.requestCheckPenaltyFormationAfterCommit(
          tenantId,
          userId,
          dto,
          result.case?.id ?? '',
          createdCekInstruments,
          debtorIdByRef,
        );
      } catch (formationError) {
        // Dosya commit edildi: K3 adımındaki beklenmeyen hata dosya yanıtını BOZMAZ, açıkça raporlanır
        this.logger.error(`K3 çek tazminatı adımı beklenmeyen hata (case=${result.case?.id}): ${(formationError as Error)?.message ?? formationError}`);
        checkPenaltyFormation = dto.checkPenaltyFormation?.requested
          ? {
              requested: true,
              taslak: true,
              uyari: CEK_FORMATION_PREVIEW_DRAFT_NOTICE,
              serverPreviewHash: null,
              clientPreviewHash: dto.checkPenaltyFormation.previewHash ?? null,
              tazminat: null,
              results: [],
              skippedReason: 'FORMATION_REQUEST_FAILED',
              message: 'Çek tazminatı onay talebi beklenmeyen bir hata nedeniyle açılmadı; dosya oluşturuldu.',
            }
          : undefined;
      }

      const openingClaimRequests = result.openingClaimRequests;

      // ASSIGN-2a: seçimle atanan personel için audit (yalnız dto.staff verildiğinde; default
      // yol mevcut davranışı AYNEN korur → ek audit üretmez). Tx commit sonrası.
      if (result.staffResult.selectionProvided) {
        await this.auditStaffAssignment(tenantId, result.case?.id ?? '', result.staffResult.assigned, userId);
      }

      // 7. Vekalet kontrolü (transaction dışında)
      const poaWarnings: string[] = [];
      if (result.clientIds.length > 0 && result.lawyerIds.length > 0) {
        for (const clientId of result.clientIds) {
          for (const lawyerId of result.lawyerIds) {
            const poaCheck = await this.checkPoaValidity(clientId, lawyerId as string);
            if (!poaCheck.valid) {
              // Müvekkil ve avukat isimlerini al
              const client = await this.prisma.client.findUnique({ where: { id: clientId }, select: { displayName: true } });
              const lawyer = await this.prisma.lawyer.findUnique({ where: { id: lawyerId as string }, select: { name: true, surname: true } });
              poaWarnings.push(`${lawyer?.name} ${lawyer?.surname} → ${client?.displayName}: ${poaCheck.message}`);
            } else if (poaCheck.message) {
              // Süresi dolmak üzere uyarısı
              const client = await this.prisma.client.findUnique({ where: { id: clientId }, select: { displayName: true } });
              const lawyer = await this.prisma.lawyer.findUnique({ where: { id: lawyerId as string }, select: { name: true, surname: true } });
              poaWarnings.push(`${lawyer?.name} ${lawyer?.surname} → ${client?.displayName}: ${poaCheck.message}`);
            }
          }
        }
      }

      if (poaWarnings.length > 0) {
        this.logger.warn(`Takip oluşturuldu ancak vekalet uyarıları var: ${poaWarnings.join(', ')}`);
      }

      // Dövizli / karma dosyada otomatik açılış masraf talebi oluşturulmaz; neden yanıtta bildirilir (aşağıda).
      // Talep oluşup istenen masraf e-postası gönderilemediğinde de sonuç aynı alanda bildirilir.
      let openingExpenseRequest:
        | OpeningExpenseNotCreatedOutcome
        | OpeningExpenseEmailNotSentOutcome
        | OpeningExpenseEmailResultPendingOutcome
        | ExpenseSendApprovalOutcome
        | undefined;

      // Audit log
      if (result.case) {
        await this.auditService.log({
          tenantId,
          action: 'CREATE',
          entityType: 'CASE',
          entityId: result.case.id,
          userId, // WP-1c-1: create user-driven → actor zorunlu
          newValues: { fileNumber: result.case.fileNumber, type: result.case.type },
          description: `Yeni takip oluşturuldu: ${result.case.fileNumber}`,
        });

        // ASSIGN-4b: create dedupe fazla sorumlu düşürdüyse CASE_LAWYER UPDATE olarak audit'le
        // (avukat CREATE/DELETE audit'i 4c kapsamında; burada YALNIZ otomatik demote loglanır).
        if (result.responsibleKeptId && result.responsibleDemotedIds.length > 0) {
          await this.auditService.log({
            tenantId,
            action: 'UPDATE',
            entityType: 'CASE_LAWYER',
            entityId: result.responsibleKeptId,
            userId, // WP-1c-1: create içi oto-dedupe yine user-driven create → actor zorunlu
            metadata: { caseId: result.case.id }, // WP-1d-2-pre: legal-responsible temporal için caseId
            newValues: { isResponsible: true, role: 'RESPONSIBLE', demotedCaseLawyerIds: result.responsibleDemotedIds, reason: 'CREATE_DEDUPE' },
            description: `Takip oluşturulurken fazla sorumlu avukat düşürüldü (${result.responsibleDemotedIds.length})`,
          });
        }

        // Tarihsel aktarım kaydı (kaynak sistem + kaynak dosya kimliği + atlanan yan etkiler). Tx commit SONRASI.
        if (historicalImport) {
          await this.auditService.log({
            tenantId,
            action: 'CREATE',
            entityType: 'CASE',
            entityId: result.case.id,
            userId,
            newValues: { fileNumber: result.case.fileNumber },
            metadata: {
              changeType: 'HISTORICAL_IMPORT',
              sourceSystem: historicalImport.sourceSystem,
              sourceCaseRef: historicalImport.sourceCaseRef,
              skippedSideEffects: [...HISTORICAL_IMPORT_SKIPPED_SIDE_EFFECTS],
            },
            description: `Tarihsel dosya aktarıldı: ${historicalImport.sourceSystem} ${historicalImport.sourceCaseRef} → ${result.case.fileNumber}`,
          });
        }

        // Otomatik müvekkil bilgi talebi gönder (arka planda). Tarihsel aktarımda GÖNDERİLMEZ (dış gönderim).
        if (!historicalImport) {
          this.clientInfoRequestService
            .sendAutoRequestOnCaseCreate(tenantId, result.case.id)
            .catch((err) => {
              this.logger.warn(`Otomatik bilgi talebi gönderilemedi: ${err.message}`);
            });
        }

        // Peşin harç matrahı TL olarak hesaplanamıyorsa (dövizli / karma dosya) yanlış ya da eksik tutarlı talep kayda
        // geçmez: otomatik talep DENENMEZ, dosya açılışı engellenmez, neden ve gereken bilgi yanıtta bildirilir.
        // Tarihsel aktarımda açılış masraf talebi hiç DENENMEZ (kaynakta olmayan mali kayıt + muhasebe günlüğü).
        openingExpenseRequest = historicalImport
          ? undefined
          : await this.resolveOpeningExpenseNotCreated(tenantId, result.case.id, dto.sendExpenseEmail === true);

        // Otomatik açılış masraf seti oluştur
        // Case oluşturulduğunda OPENING masrafları otomatik oluşturulur
        if (!openingExpenseRequest && !historicalImport) {
          const shouldSendEmail = dto.sendExpenseEmail === true;
          // E-posta istenmediyse eskisi gibi arka planda çalışır. Beklenmeyen hata dosya açılışını bozmaz.
          const automation = this.runOpeningExpenseAutomation(tenantId, result.case.id, result.case.fileNumber, shouldSendEmail, userId).catch(
            (err: any) => {
              this.logger.warn(`Otomatik açılış masraf akışı tamamlanamadı (${result.case!.fileNumber}): ${err?.message ?? err}`);
              return shouldSendEmail ? buildOpeningExpenseEmailNotSentOutcome(describeOpeningExpenseEmailFailure('SEND_ERROR')) : undefined;
            },
          );
          if (shouldSendEmail) {
            // Kullanıcı masraf e-postası istedi: gönderilemediyse (ya da sonuç süresinde belli olmadıysa) yanıtta bildirilir.
            // Gönderildiyse yanıta alan eklenmez.
            openingExpenseRequest = await this.awaitOpeningExpenseEmailOutcome(automation);
          }
        }
      }

      return {
        ...result.case,
        poaWarnings: poaWarnings.length > 0 ? poaWarnings : undefined,
        ...(checkPenaltyFormation ? { checkPenaltyFormation } : {}),
        ...(openingClaimRequests ? { openingClaimRequests } : {}),
        ...(openingExpenseRequest ? { openingExpenseRequest } : {}),
        ...(historicalImport
          ? { historicalImport: { ...historicalImport, skippedSideEffects: [...HISTORICAL_IMPORT_SKIPPED_SIDE_EFFECTS] } }
          : {}),
      };
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        if (error.code === "P2002") {
          throw new ConflictException(`Bu dosya numarası (${dto.fileNumber}) zaten kullanılıyor`);
        }
      }
      throw error;
    }
  }

  /** Dosyanın kendi para birimindeki kayıtlı asıl alacağı; alacak kalemi yoksa dosyadaki eski tutar. */
  private recordedPrincipalOf(record: Awaited<ReturnType<CaseService["findOne"]>>): number | null {
    const items = record.claimItems.filter(
      (item) => item.itemType === "PRINCIPAL" && item.currency === record.currency && item.status !== "CANCELLED" && item.status !== "WAIVED",
    );
    return items.length > 0
      ? items.reduce((sum, item) => sum + Number(item.demandedAmount ?? item.amount), 0)
      : record.principalAmount == null ? null : Number(record.principalAmount);
  }

  async update(tenantId: string, id: string, dto: UpdateCaseDto, userId: string) {
    const existing = await this.findOne(tenantId, id);

    // Y-67: düzenleme formu (PUT) kayıtlı icra dairesini boş değerle ne sessizce korur ne siler (ödeme talimatı ve UYAP
    // birim kodu ona dayanır). Bilinçli kaldırma yalnız dosya ayrıntısındaki "Seçimi Kaldır"dadır (patchFlags, null).
    // Dairesi baştan boş dosyada boş değer değişiklik değildir; öteki alanlar kaydedilir.
    if ((dto.executionOfficeId === "" || dto.executionOfficeId === null) && existing.executionOfficeId) {
      throw new BadRequestException({
        code: "CASE_EXECUTION_OFFICE_REQUIRED",
        message: "İcra dairesi boş bırakılamaz. İl değiştiyse yeni ile ait icra dairesini seçin.",
      });
    }

    // Boş string'leri undefined'a çevir
    const data: any = { ...dto };
    if (data.startDate === "" || data.startDate === null) {
      data.startDate = undefined;
    } else if (data.startDate) {
      data.startDate = new Date(data.startDate);
    }

    // caseDate için de aynı işlem
    if (data.caseDate === "" || data.caseDate === null) {
      data.caseDate = undefined;
    } else if (data.caseDate) {
      data.caseDate = new Date(data.caseDate);
    }

    // Boş string'leri temizle
    Object.keys(data).forEach((key) => {
      if (data[key] === "") {
        data[key] = undefined;
      }
    });

    // Döviz talebi: sonuç (kayıt + istek) birlikte denetlenir. Sistemin yazdığı talep cümlesi yeni seçime göre yenilenir;
    // elle yazılmış cümleye dokunulmaz.
    // Ekrandaki "Takip Tarihi" startDate'tir; hesap motoru, takip talebi ve UYAP caseDate'i okur. Tarih değiştiyse ikisi birlikte değişir.
    if (data.startDate && !data.caseDate && filingDayOf(data.startDate) !== filingDayOf(existing.startDate)) data.caseDate = data.startDate;
    const next = { ...(existing as any), ...Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined)) };
    if (data.caseDate && filingDayOf(data.caseDate) !== filingDayOf(existing.caseDate)) assertFxRateDayMatchesFiling(next);
    if (FX_CLAIM_KEYS.some((key) => data[key] !== undefined)) {
      assertFxClaimFields({ ...next, principal: this.recordedPrincipalOf(existing) });
      if (data.exchangeDate) data.exchangeDate = new Date(data.exchangeDate);
      if (data.fxClaimForm !== undefined) data.exchangeRateType = legacyRateTypeFor(data.fxClaimForm);
      const written = (existing as any).interestDescription;
      if (written === this.generateInterestDescription(existing as any) || ((existing as any).subCategory === "DOVIZ" && written === legacyFxClaimSentence(existing.currency))) {
        data.interestDescription = this.generateInterestDescription(next);
      }
    }

    // P3-2B-3: STATÜ YAN-KAPISI KAPALI. Statü değişimi YALNIZCA kanonik POST /case-status/:caseId/change'ten
    // yapılır (history/decisionLog/observe orada yazılır). Farklı statü → 400; aynı statü (FE'nin "değişmeyen
    // statü" PUT'u) → no-op (write'tan çıkar, hata yok). Statü generic update ile HİÇBİR ZAMAN yazılmaz.
    const currentStatus = (existing as any)?.caseStatus;
    if (data.caseStatus !== undefined && data.caseStatus !== currentStatus) {
      throw new BadRequestException(
        "Statü değişimi generic güncelleme ile yapılamaz; POST /case-status/:caseId/change kullanın.",
      );
    }
    delete data.caseStatus;

    // CBND-1 (H1): MÜVEKKİL DEĞİŞİMİ YAN-KAPISI KAPALI. Case.clientId finansal otorite değildir —
    // otorite dosyanın CaseClient alacaklı kümesidir (create() sırasında birlikte, tek noktada yazılır;
    // create-sonrası CaseClient için kontrollü bir rebind akışı yoktur). Generic update() clientId'yi
    // CaseClient'a dokunmadan persist ediyordu → iki kayıt sessizce ıraksayabiliyordu (tahsilat/payout/
    // ekstre CaseClient okurken, findAll/hasValidPoa/açılış-masrafı hâlâ bu alanı okuyor). DTO'dan
    // çıkarıldı (forbidNonWhitelisted çoğu isteği reddeder); burada da runtime guard (aynı-tx başka bir
    // yoldan `data.clientId` sızarsa yine yakalanır — caseStatus deseniyle aynı). Farklı değer → 409
    // (kontrollü rebind akışı henüz yok); aynı/eksik → no-op. Asla generic update ile persist edilmez.
    const currentClientId = (existing as any)?.clientId;
    if (data.clientId !== undefined && data.clientId !== currentClientId) {
      throw new ConflictException(
        "Müvekkil değişimi genel güncelleme ile yapılamaz; dosyanın alacaklı kümesi (CaseClient) ayrı, kontrollü bir işlem gerektirir.",
      );
    }
    delete data.clientId;

    // Takip yolu zorunlu kolondur: boş gönderilirse yazılmaz. Değişmeyen icra dairesi de yazılmaz (dosyanın UYAP kodu korunur).
    if (data.executionPath === null) delete data.executionPath;
    // Kartın faiz türü (soru 28-A): değişmeyen değer yazılmaz; değişen değer kullanıcının açık seçimidir (KP-2)
    const cardChanges: Record<string, unknown> = {};
    if (data.interestType === null || data.interestType === existing.interestType) delete data.interestType;
    if (data.interestType !== undefined) {
      cardChanges.interestType = existing.interestType;
      const metadata = (await this.prisma.case.findFirst({ where: { id, tenantId }, select: { metadata: true } }))?.metadata as Record<string, unknown> | null | undefined;
      data.metadata = { ...(metadata ?? {}), interestTypeSource: caseInterestTypeSourceForCreate(data.interestType) };
    }
    if (data.principalAmount !== undefined && Number(data.principalAmount) !== Number(existing.principalAmount ?? 0)) cardChanges.principalAmount = existing.principalAmount;
    if (data.executionOfficeId === (existing as any)?.executionOfficeId) delete data.executionOfficeId;

    // CASE-UPDATE-FK-TENANT: courtId + executionOfficeId tenant ownership guard (cross-tenant/geçersiz → 400;
    // null/undefined → atla — "" yukarıda undefined'a çevrildi). clientId CBND-1 ile yukarıda ele alındı (asla
    // write edilmediği için FK doğrulaması gereksiz).
    await this.validateCaseFkOwnership(tenantId, { courtId: data.courtId, executionOfficeId: data.executionOfficeId });

    // İcra dairesi değiştiyse UYAP birim kodu da yeni daireninkidir; dairenin kodu yoksa eskisi kalmaz, uyarı açılır (create() ile aynı).
    if (data.executionOfficeId) Object.assign(data, await this.executionOfficeUyapFields(tenantId, data.executionOfficeId));

    // K3-L (owner GO 2026-09-30 madde 3): oluşturmadaki belge türü sözleşmesi güncellemede de geçerli. Yalnız alt form
    // bir KAMBİYO formuna DEĞİŞİYORSA sonuç durum denetlenir — takip türü bu uçta gönderilemez, mevcut kayıttan alınır.
    // Alt forma dokunmayan ilgisiz güncellemeler (kayıt önceden çelişkili olsa bile) engellenmez.
    const currentSubType = (existing as any)?.subType ?? null;
    const currentTakipTuruId: string | null = (existing as any)?.takipTuruId ?? null;
    const subTypeChanges = data.subType !== undefined && data.subType !== currentSubType;
    const guardClassification = subTypeChanges && !!currentTakipTuruId && !!kambiyoDocumentKindOfSubForm(data.subType);
    if (guardClassification) {
      const takipTuru = await this.prisma.lookupTakipTuru.findFirst({
        where: { id: currentTakipTuruId!, tenantId },
        select: { code: true },
      });
      const conflict = findClassificationDocumentKindConflict({ subType: data.subType, takipTuruCode: takipTuru?.code });
      if (conflict) throw new BadRequestException(conflict);
    }

    const fxClaimChanges = (['fxClaimForm', 'fxRateType', 'currency'] as const).some((key) => data[key] !== undefined && (data[key] ?? null) !== ((existing as any)[key] ?? null))
      // S52-A: alacak TL'ye çevrildiyse ödemeler o kurla hesaplanan borca sayılmıştır; kur ve kur günü de kilitlenir
      || (convertedDebtOf(existing as any) !== null && (
        (data.fxRate !== undefined && Number(data.fxRate ?? 0) !== Number((existing as any).fxRate ?? 0))
        || (data.exchangeDate !== undefined && (data.exchangeDate ? new Date(data.exchangeDate as any).getTime() : null) !== ((existing as any).exchangeDate?.getTime() ?? null))));
    // Tahsilat kaydıyla aynı dosya kilidi: ödeme kaydedilirken talep biçimi değişmez. Sıra da tahsilatınkidir: mahsup kilidi dosya
    // satırından ÖNCE alınır; ters sırada durum + kur türü değişikliği ile gelen tahsilat birbirini beklerdi (D02-13).
    const lockForFxClaim = async (db: Prisma.TransactionClient) => {
      if (fxClaimChanges) await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${id}, 0))`;
    };
    const write = async (db: Prisma.TransactionClient) => {
      await lockForFxClaim(db);
      await lockCaseOrderForChange(db, [id]);
      if (fxClaimChanges) {
        await assertFxClaimUnlocked(db, { tenantId, caseId: id }, await isClientFinanceHidden(db, tenantId, userId, { cases: { id } }));
      }
      if (!guardClassification) return db.case.update({ where: { id }, data });
      // Denetimden sonra takip türü (eşzamanlı toplu güncelleme) değiştiyse çelişki sızmasın: koşullu yazma
      const written = await db.case.updateMany({
        where: { id, tenantId, takipTuruId: currentTakipTuruId },
        data,
      });
      if (written.count !== 1) {
        throw new ConflictException({
          code: 'CASE_CLASSIFICATION_CHANGED_CONCURRENTLY',
          message: 'Dosyanın takip türü bu sırada değişti; sayfayı yenileyip yeniden deneyin. Güncelleme yapılmadı.',
        });
      }
      return db.case.findFirst({ where: { id, tenantId } });
    };
    // K-EK-04: eski `status` alanı da dosyayı kapatır; değişiyorsa bekleyen mali kapanış onayı dosya kilidi altında denetlenir.
    // Değişmeyen değer yazılmaz: bayat okumayla eşzamanlı bir durum değişikliğini geri almasın.
    const statusChanges = data.status !== undefined && data.status !== (existing as any)?.status;
    if (!statusChanges) delete data.status;
    // Form dosya numarasını her kayıtta gönderir. Tekil alan yazımı satırı görev eklemeyle çakışan düzeyde kilitler; değişmediyse yazılmaz.
    if (data.fileNumber === (existing as any)?.fileNumber) delete data.fileNumber;
    const updated = await (statusChanges
      ? auditPendingFinancialCloseRefusal(this.auditService, { tenantId, caseId: id, actorUserId: userId, refusedStatus: data.status }, () =>
          this.prisma.$transaction(async (tx) => {
            await lockForFxClaim(tx);
            const locked = await lockCaseStatus(tx, tenantId, id);
            await assertNoPendingFinancialClose(tx, tenantId, id);
            // Soru 19-A: işlemiş faizi yazılmamış dosya bu eski alandan onaysız kapatılmaz.
            await assertLegacyCloseAllowed(tx, this.canonicalCaseBalance, { tenantId, caseId: id, actorUserId: userId, status: data.status, currentCaseStatus: locked.caseStatus });
            return write(tx);
          }),
        )
      : this.prisma.$transaction(write)
    ).catch((error) => {
      if (isMissingRow(error)) throw new NotFoundException("Dosya bulunamadı");
      // Bu gövdenin yazabildiği tek tekil alan dosya numarasıdır (büro içinde tekil) → create() ile aynı 409.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw new ConflictException(`Bu dosya numarası (${data.fileNumber}) zaten kullanılıyor`);
      }
      throw error;
    });

    // Audit log
    const changedFx = FX_CLAIM_KEYS.filter((key) => data[key] !== undefined);
    await this.auditService.log({
      tenantId,
      action: 'UPDATE',
      entityType: 'CASE',
      entityId: id,
      userId, // WP-1c-2: user-driven CASE update → actor zorunlu
      // Döviz talebi borcu değiştirir: yeni değerin yanında önceki de yazılır
      ...(changedFx.length > 0 || Object.keys(cardChanges).length > 0 ? { oldValues: { ...Object.fromEntries(changedFx.map((key) => [key, (existing as any)[key] ?? null])), ...cardChanges } } : {}),
      newValues: data,
      description: `Takip güncellendi: ${updated?.fileNumber}`,
    });

    return this.withoutRiskScore(tenantId, userId, updated);
  }

  /** Soru 61 (A): risk puanı tahsilat oranından hesaplanır; dosyayı güncelleyen izinsiz kişiye yanıtta dönmez. */
  private async withoutRiskScore<T extends { id: string } | null>(tenantId: string, actorUserId: string | undefined, row: T): Promise<T> {
    return row && (await caseRecoveryHidden(this.prisma, tenantId, actorUserId, row.id)) ? { ...row, riskScore: null, ...RECOVERY_HIDDEN } : row;
  }

  /**
   * CS2 (CS1 owner-karar 2026-07-03) — CBND-4'ün (H7) FOOTPRINT'e genişletilmiş hali: Case artık
   * kalıcı-kimlik hibrit modelinde (Debtor D1A deseni) — YALNIZ footprint'siz (taslak/yanlışlıkla
   * açılmış) dosya fiziksel silinebilir; hukuki/finansal/operasyonel iz taşıyan dosya SİLİNEMEZ
   * (kapatılır/arşivlenir). Yapısal bağlar (CaseDebtor/CaseClient/CaseLawyer/CaseStaff) footprint
   * SAYILMAZ (her dosyada açılışta var; cascade yalnız bağ satırını siler, kimliği değil).
   * Mevcut 4 finansal sayaç (CBND-4) AYNEN korunur; hata kodu geriye-uyumluluk için değişmedi.
   */
  private async assertNoCaseFootprint(db: Prisma.TransactionClient, tenantId: string, caseId: string, actorUserId: string): Promise<void> {
    // Soru 68 (B): izin HER ŞEYDEN önce; eksikse ret hareketten bağımsız ve aynıdır (kayıt sayılmaz).
    // Masraf görünüm kapsamı (Y-78) da aynı kapıdadır. Dönen `view`, hangi mali kaydın adının ve adedinin yazılabileceğidir.
    const view = await assertPermanentDeleteAllowedFor(db, tenantId, actorUserId, caseId);
    const [
      collectionCount, offsetCount, payoutCount, manualReversalCount,
      ledgerEntryCount, claimItemCount, dueCount, tebligatCount, expenseRequestCount,
      taskCount, decisionLogCount, timelineEntryCount, documentCount, unownedExpenseCount, hasMovement, calculationRecordCount,
    ] = await Promise.all([
      db.collection.count({ where: { tenantId, caseId } }),
      db.clientOffset.count({ where: { tenantId, OR: [{ payableCaseId: caseId }, { expenseCaseId: caseId }] } }),
      db.clientPayout.count({ where: { tenantId, caseId } }),
      db.clientPayoutManualReversal.count({ where: { tenantId, caseId } }),
      // CS2 footprint sayaçları — Case zaten tenant-scoped findOne ile doğrulandı; tenantId alanı
      // OLAN modellerde defense-in-depth için tenantId de eklenir, olmayanlarda yalnız caseId.
      db.ledgerEntry.count({ where: { tenantId, caseId } }),
      db.claimItem.count({ where: { tenantId, caseId } }),
      db.due.count({ where: { caseId } }),
      db.tebligat.count({ where: { tenantId, caseId } }),
      db.expenseRequest.count({ where: { tenantId, caseId } }),
      db.task.count({ where: { tenantId, caseId } }),
      db.decisionLog.count({ where: { caseId } }),
      db.icrabotTimelineEntry.count({ where: { caseId } }),
      db.caseDocument.count({ where: { caseId } }),
      // Sahibi bekleyen gider (soru 14-A). Kısıtlı rol bu tabloyu okuyamaz; orada silmeyi veritabanı bağı durdurur.
      limited ? 0 : db.unownedExpense.count({ where: { tenantId, caseId } }),
      // Yukarıdaki sayaçlarda olmayan hareketler: avans defteri, yevmiye, eşleşmiş banka hareketi, ekstre satırı, haciz masrafı ödemesi.
      caseHasFinancialMovement(db, tenantId, caseId),
      // Hesap kaydı: kısıtlı rol okuyamaz; o rolün hiçbir tabloda silme hakkı da yoktur.
      limited ? 0 : db.interestCalculationRecord.count({ where: { tenantId, caseId } }),
    ]);

    const blockers: string[] = [];
    const add = (visible: boolean, count: number, label: string) => { if (visible && count > 0) blockers.push(`${count} ${label}`); };
    const financeSeen = view !== 'NONE';
    add(financeSeen, collectionCount, 'tahsilat');
    add(financeSeen, offsetCount, 'mahsup');
    add(financeSeen, payoutCount, 'müvekkile ödeme');
    add(financeSeen, manualReversalCount, 'elle yapılmış ters kayıt');
    add(financeSeen, ledgerEntryCount, 'defter kaydı');
    add(true, claimItemCount, 'alacak kalemi');
    add(true, dueCount, 'vade kaydı');
    add(true, tebligatCount, 'tebligat');
    add(financeSeen, expenseRequestCount, 'masraf talebi');
    add(view === 'OFFICE', unownedExpenseCount, 'sahibi bekleyen gider'); // soru 14-A
    add(true, taskCount, 'görev');
    add(true, decisionLogCount, 'karar kaydı');
    add(true, timelineEntryCount, 'olay kaydı');
    add(true, documentCount, 'belge');
    add(true, calculationRecordCount, 'hesap kaydı');
    if (financeSeen && hasMovement && !collectionCount && !offsetCount && !payoutCount && !manualReversalCount && !ledgerEntryCount
      && (view === 'OFFICE' ? !unownedExpenseCount : await caseHasFinancialMovement(db, tenantId, caseId, 'UNOWNED'))) {
      blockers.push('mali hareket (avans, ödeme, yevmiye ya da banka eşleşmesi)');
    }

    if (blockers.length > 0) {
      throw new ConflictException({
        code: 'CASE_DELETE_FINANCIAL_ACTIVITY',
        message: `Dosya silinemez: hukuki ya da mali geçmişi var (${blockers.join(', ')}). İz taşıyan dosyalar kalıcı silinemez; dosyayı kapatın ya da arşivleyin; hatalı mali kaydı geçersiz işaretleyin ya da ters kayıtla düzeltin.`,
      });
    }
    // Tek engel kişinin göremediği mali kayıtsa ret onu söylemez: mali olmayan korumalı bağın yanıtıyla aynıdır.
    if (hasMovement || (!financeSeen && expenseRequestCount > 0)) throw new ConflictException(CASE_DELETE_RESTRICTED_RELATION);
  }

  async delete(tenantId: string, id: string, userId: string) {
    const existing = await this.findOne(tenantId, id);

    // CS2: transaction'dan ÖNCE — footprint (hukuki/finansal/operasyonel iz) varsa silme hiç denenmez.
    await this.assertNoCaseFootprint(this.prisma, tenantId, id, userId);

    // Transaction içinde silme ve audit log (veri bütünlüğü için)
    try {
      await this.prisma.$transaction(async (tx) => {
        const k73Subjects = await lockK73CaseSubjectsInTx(tx, tenantId, id);
        // Satır kilidi dosyaya yeni kayıt bağlanmasını durdurur; ilk denetimden sonra açılan görev silmeyle birlikte kaybolmasın.
        await lockCaseOrderForChange(tx, [id]);
        const locked = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Case" WHERE "tenantId" = ${tenantId} AND "id" = ${id} FOR UPDATE`;
        if (!locked.length) throw new NotFoundException("Dosya bulunamadı");
        await this.assertNoCaseFootprint(tx, tenantId, id, userId);
        await tx.case.delete({
          where: { id },
        });
        for (const subject of k73Subjects) await revokeLostK73ScopesInTx(tx, tenantId, subject, userId, this.auditService);

        // CS2: audit artık GERÇEKTEN aynı transaction'da (logInTransaction; eski log() tx-bağsızdı
        // — audit yazılamazsa silme de rollback olur, audit'siz silme kalmaz).
        await this.auditService.logInTransaction(tx, {
          tenantId,
          action: 'DELETE',
          entityType: 'CASE',
          entityId: id,
          userId, // WP-1c-2: user-driven CASE delete → actor zorunlu
          oldValues: { fileNumber: existing.fileNumber },
          description: `Takip silindi: ${existing.fileNumber}`,
        });
      });
    } catch (error: any) {
      // CS2: footprint sayaçlarında olmayan onDelete:Restrict ilişkiler (ClientStatement,
      // ClientApprovalRequest, intake modelleri vb.) ham Prisma P2003 olarak patlıyordu —
      // kontrollü 409'a çevrilir (davranış yalnız güvenli yönde daralır, silme zaten olmuyordu).
      if (error?.code === 'P2003') {
        throw new ConflictException(CASE_DELETE_RESTRICTED_RELATION);
      }
      throw error;
    }

    return { success: true };
  }

  /**
   * K-EK-09 (FINAL R03): sayaçlar dosya listesiyle (`findAll`) AYNI görünüm kapsamındadır; büro geneli yalnız
   * `office.cases.view_all` ALLOW ile. Bayrak kapalıyken koşul bugünkü hâliyle kalır.
   * Çağıran: CaseController.getStats → GET /cases/stats.
   */
  async getStats(tenantId: string, actorUserId?: string) {
    const caseFilter = await requireCaseViewScope(this.caseViewScopeService)?.caseRowFilter(tenantId, actorUserId);
    const visible: Prisma.CaseWhereInput = caseFilter ? { tenantId, AND: [caseFilter] } : { tenantId };
    const [total, active, closed, thisMonth, ownerless, legalResponsibleMissing] = await Promise.all([
      this.prisma.case.count({ where: visible }),
      this.prisma.case.count({ where: { ...visible, status: "ACTIVE" } }),
      this.prisma.case.count({ where: { ...visible, status: "CLOSED" } }),
      this.prisma.case.count({
        where: {
          ...visible,
          createdAt: {
            gte: turkeyMonthStart(),
          },
        },
      }),
      // M2-G5c: Sahipsiz = gerçek-kişi owner yok (responsibleLawyer/Staff ikisi de null); legacy sorumluPersonelId sayılmaz.
      this.prisma.case.count({ where: { ...visible, responsibleLawyerId: null, responsibleStaffId: null } }),
      // WP-3a: LEGAL_RESPONSIBLE_MISSING — aktif (status=ACTIVE) hukuki dosyada operasyon owner PERSONEL
      // (responsibleStaffId dolu) AMA hukuki sorumlu avukat YOK (CaseLawyer.isResponsible=true hiç yok).
      // Warn/report sinyali (kırmızı bayrak); BLOCK YOK. Legacy sorumluPersonelId bu sayıma girmez.
      this.prisma.case.count({
        where: {
          ...visible,
          status: "ACTIVE",
          responsibleStaffId: { not: null },
          lawyers: { none: { isResponsible: true } },
        },
      }),
    ]);

    return { total, active, closed, thisMonth, ownerless, legalResponsibleMissing };
  }

  // Sıradaki dosya numarasını al
  async getNextFileNumber(tenantId: string): Promise<string> {
    const currentYear = turkeyToday().slice(0, 4); // Türkiye takvimi

    // Bu yıla ait tüm dosya numaralarını bul ve en büyük numarayı hesapla
    const casesThisYear = await this.prisma.case.findMany({
      where: {
        tenantId,
        fileNumber: {
          startsWith: `${currentYear}/`,
        },
      },
      select: { fileNumber: true },
    });

    let maxNumber = 0;
    for (const c of casesThisYear) {
      if (c.fileNumber) {
        const parts = c.fileNumber.split('/');
        if (parts.length === 2) {
          const num = parseInt(parts[1], 10);
          if (!isNaN(num) && num > maxNumber) {
            maxNumber = num;
          }
        }
      }
    }

    return `${currentYear}/${maxNumber + 1}`;
  }

  /** Dosyanın UYAP alanları icra dairesini izler: dairenin kodu; daire ya da kodu yoksa boş kod + uyarı. */
  private async executionOfficeUyapFields(tenantId: string, executionOfficeId: string | null) {
    const office = executionOfficeId
      ? await this.prisma.executionOffice.findFirst({ where: { id: executionOfficeId, tenantId }, select: { uyapCode: true } })
      : null;
    const uyapBirimKodu = office?.uyapCode || null;
    return { uyapBirimKodu, hasUyapWarning: !uyapBirimKodu };
  }

  // Dosya flag'lerini güncelle (K.47-50)
  // CS2: actor + audit eklendi — isArchived dahil flag değişimleri artık İZLİ (önceden ne userId
  // alıyordu ne audit yazıyordu; arşivleme anonim/izsizdi). Semantik DEĞİŞMEDİ (allowedFlags aynı).
  async patchFlags(tenantId: string, id: string, dto: Partial<UpdateCaseDto>, actor?: { userId?: string }) {
    const existing = await this.findOne(tenantId, id);

    // P3-2B-3: caseStatus yan-kapısı KAPALI. Statü değişimi YALNIZCA POST /case-status/:caseId/change'ten
    // (allowedFlags'ten çıkarıldı; gelirse sessizce yutmak yerine açıkça reddedilir).
    if ((dto as any).caseStatus) {
      throw new BadRequestException(
        "Statü değişimi PATCH ile yapılamaz; POST /case-status/:caseId/change kullanın.",
      );
    }

    // Sadece izin verilen flag'leri güncelle
    const allowedFlags = [
      'isArchived',
      'showToClient',
      'allowUyapActions',
      'hasArticle4Request',
      'isAutomationEnabled',
      'automationConfig',
      // Düzenlenebilir alanlar
      'executionFileNumber',
      'executionPath',
      'subCategory',
      'notes',
      'executionOfficeId',
    ];

    const data: any = {};
    for (const key of allowedFlags) {
      if (dto[key as keyof typeof dto] !== undefined) {
        data[key] = dto[key as keyof typeof dto];
      }
    }

    // Y-71: bu gövde doğrulama borusundan geçmez; boş ya da metin olmayan daire veritabanı hatasına (500) düşmesin.
    const officeId = data.executionOfficeId;
    if (officeId !== undefined && officeId !== null && (typeof officeId !== "string" || !officeId.trim())) {
      throw new BadRequestException("İcra dairesi geçersiz. Listeden bir icra dairesi seçin.");
    }
    // Değişmeyen daire yazılmaz (dosyanın UYAP kodu korunur; update() ile aynı).
    if (officeId === (existing as any).executionOfficeId) delete data.executionOfficeId;

    this.logger.log(`patchFlags called with dto: ${JSON.stringify(dto)}, filtered data: ${JSON.stringify(data)}`);

    if (Object.keys(data).length === 0) {
      this.logger.warn(`patchFlags: No allowed fields found in dto`);
      // F08 K13: bu dal da HTTP yanıtıdır; müvekkil kimliği ve IBAN dosya ayrıntısındaki kuralla maskelenir.
      return {
        ...existing,
        ...((await caseRecoveryHidden(this.prisma, tenantId, actor?.userId, id)) ? hideCaseRecovery(existing) : {}),
        client: existing.client ? presentInternalClient(existing.client, "CONTACT_DETAIL") : existing.client,
        caseClients: existing.caseClients?.map((row) => ({ ...row, client: presentInternalClient(row.client, "CONTACT_DETAIL") })),
      };
    }

    // CASE-UPDATE-FK-TENANT: executionOfficeId tenant ownership guard (cross-tenant/geçersiz → 400).
    // patchFlags body'si Partial<UpdateCaseDto> → metatype Object → ValidationPipe ATLAR; dolayısıyla
    // tenant koruması yalnız bu service-level guard'dan gelir (allowedFlags'teki tek tenant-scoped FK).
    await this.validateCaseFkOwnership(tenantId, { executionOfficeId: data.executionOfficeId });

    // Y-71: daire değişince ya da kaldırılınca eski dairenin UYAP kodu dosyada kalmaz (update() ile aynı kural).
    if (data.executionOfficeId !== undefined) {
      Object.assign(data, await this.executionOfficeUyapFields(tenantId, data.executionOfficeId));
    }

    // Soru 19-A: arşive kaldırma da dosyayı kapalı sayar; işlemiş faizi yazılmamış dosya önce onaylı kapanıştan geçer.
    // S49-A: denetim, yazımla aynı işlemde dosya kilidi altındadır; o sırada açılan iptal talebi görülür.
    const archiving = data.isArchived === true && !(existing as any).isArchived;
    const assertArchivable = async (tx: Prisma.TransactionClient) => {
      if (!archiving) return;
      const { caseStatus } = await lockCaseStatus(tx, tenantId, id);
      await assertLegacyCloseAllowed(tx, this.canonicalCaseBalance, { tenantId, caseId: id, actorUserId: actor?.userId, status: "ARCHIVED", currentCaseStatus: caseStatus });
    };

    if (data.showToClient !== undefined) return this.withoutRiskScore(tenantId, actor?.userId, await this.patchClientVisibility(tenantId, id, data, actor?.userId, assertArchivable));

    const updated = archiving
      ? await this.prisma.$transaction(async (tx) => {
          await assertArchivable(tx);
          return tx.case.update({ where: { id }, data });
        })
      : await writeCaseInOrder(this.prisma, [id], this.prisma.case.update({ where: { id }, data }));

    // CS2: flag değişimi audit'i — standalone log() (update() ile aynı desen; tek update, tx yok).
    // oldValues/newValues yalnız gerçekten yazılan alanlar (ham dto değil, filtrelenmiş data).
    const oldValues: Record<string, unknown> = {};
    for (const key of Object.keys(data)) {
      oldValues[key] = (existing as any)[key] ?? null;
    }
    await this.auditService.log({
      tenantId,
      action: 'CASE_FLAGS_UPDATE',
      entityType: 'CASE',
      entityId: id,
      userId: actor?.userId,
      oldValues,
      newValues: data,
    });

    return this.withoutRiskScore(tenantId, actor?.userId, updated);
  }

  /**
   * F09 K16: `showToClient` taşıyan PATCH — yetki, yazma ve denetim TEK işlemdedir. Yetkisiz istekte aynı gövdedeki
   * öteki alanlar da yazılmaz (403); dosya kapsam dışındaysa var olmayan dosyayla aynı 404. Eski değerler dosya kilidi
   * altında okunur; değişmeyen görünürlük ne yazılır ne denetlenir.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - CaseService.patchFlags() → PATCH /cases/:id
   * </remarks>
   */
  private async patchClientVisibility(tenantId: string, id: string, data: Record<string, unknown>, actorUserId: string | undefined, assertArchivable: (tx: Prisma.TransactionClient) => Promise<void>) {
    if (typeof data.showToClient !== "boolean") {
      throw new BadRequestException("Müvekkile gösterim değeri true ya da false olmalıdır.");
    }
    const forbidden = () => new ForbiddenException({
      code: "CASE_CLIENT_VISIBILITY_FORBIDDEN",
      message: "Dosyanın müvekkile gösterimini yalnız dosya ekibindeki avukat ya da büro ortağı / yöneticisi değiştirebilir.",
    });
    if (!actorUserId) throw forbidden();
    return this.prisma.$transaction(async (tx) => {
      await lockCaseClientVisibilityActor(tx, tenantId, id, actorUserId);
      const scope = await this.caseViewScope(tenantId, actorUserId, tx);
      const visible = await tx.case.findFirst({ where: { id, tenantId, ...(scope ? { AND: [scope] } : {}) }, select: { id: true } });
      if (!visible) throw new NotFoundException("Dosya bulunamadı");
      if (!(await canChangeCaseClientVisibility(tx, tenantId, id, actorUserId))) throw forbidden();
      await assertArchivable(tx);

      const current = await tx.case.findUniqueOrThrow({ where: { id } });
      const { showToClient, ...rest } = data;
      const changes = current.showToClient === showToClient ? rest : data;
      if (Object.keys(changes).length === 0) return current;

      const updated = await tx.case.update({ where: { id }, data: changes });
      await this.auditService.logInTransaction(tx, {
        tenantId,
        action: "CASE_FLAGS_UPDATE",
        entityType: "CASE",
        entityId: id,
        userId: actorUserId,
        oldValues: Object.fromEntries(Object.keys(changes).map((key) => [key, (current as Record<string, unknown>)[key] ?? null])),
        newValues: changes,
      });
      return updated;
    });
  }

  /**
   * Toplu dosya güncelleme (Batch Update).
   *
   * ASSIGN-4c: `sorumluPersonelId` (User) tenant'a ait mi doğrulanır (yoksa BadRequest);
   * updateMany sonrası tek özet `CASE` UPDATE audit'i üretilir (dosya-başına audit YOK).
   * K-EK-09: yazma dosya kapsamı ister — bayrak açıkken listede aktörün göremediği (ya da var olmayan) TEK dosya varsa
   * hiçbir dosya güncellenmez (404); büro geneli izin / bayrak kapalı → bugünkü davranış.
   *
   * @remarks Çağrıldığı yerler:
   * - CaseController.batchUpdate() → POST /cases/batch-update
   *   ← apps/web reports/page.tsx (toplu güncelle paneli) · cases/page.tsx#handleBulkAssign (toplu sorumlu personel)
   */
  async batchUpdate(
    tenantId: string,
    caseIds: string[],
    updates: {
      riskId?: string | null;
      durumEtiketiId?: string | null;
      sorumluPersonelId?: string | null;
      takipTuruId?: string | null;
      mahiyetTipiId?: string | null;
    },
    userId: string, // WP-1c-2: user-driven toplu güncelleme → actor zorunlu
  ) {
    // Prisma `in: undefined` süzgecini DÜŞÜRÜR: liste gönderilmezse büronun bütün dosyaları güncellenirdi → ilk okumadan önce ret.
    if (!Array.isArray(caseIds) || caseIds.some((id) => typeof id !== "string" || !id)) {
      throw new BadRequestException("Güncellenecek dosyalar geçerli bir liste olarak gönderilmelidir. Dosyaları yeniden seçip tekrar deneyin.");
    }
    const visible = await requireCaseViewScope(this.caseViewScopeService)?.visibleCaseIds(tenantId, userId, caseIds);
    if (visible && caseIds.some((id) => !visible.has(id))) throw new NotFoundException("Dosya bulunamadı");

    // Lookup ID'lerinin bu tenant'a ait olduğunu kontrol et
    await this.validateLookupIds(tenantId, {
      riskId: updates.riskId,
      durumEtiketiId: updates.durumEtiketiId,
      takipTuruId: updates.takipTuruId,
      mahiyetTipiId: updates.mahiyetTipiId,
    });

    // ASSIGN-4c: sorumluPersonelId (User) bu tenant'a ait mi? (validateLookupIds yalnız lookup
    // tablolarını kapsar.) null=atamayı temizleme → doğrulama gerekmez; dolu id → tenant kontrolü.
    if (updates.sorumluPersonelId) {
      const personel = await this.prisma.user.findFirst({
        where: { id: updates.sorumluPersonelId, tenantId },
      });
      if (!personel) {
        throw new BadRequestException('Geçersiz sorumlu personel: Belirtilen kullanıcı bu büroya ait değil');
      }
    }

    const batchData = {
      ...(updates.riskId !== undefined && { riskId: updates.riskId }),
      ...(updates.durumEtiketiId !== undefined && { durumEtiketiId: updates.durumEtiketiId }),
      ...(updates.sorumluPersonelId !== undefined && { sorumluPersonelId: updates.sorumluPersonelId }),
      ...(updates.takipTuruId !== undefined && { takipTuruId: updates.takipTuruId }),
      ...(updates.mahiyetTipiId !== undefined && { mahiyetTipiId: updates.mahiyetTipiId }),
    };

    // K3-L (owner GO 2026-09-30 madde 3): takip türü KAMBİYO türüne değişiyorsa hedef dosyaların MEVCUT alt formuyla
    // belge türü çelişkisi (oluşturmadaki sözleşme) denetlenir; tek çelişki bile varsa HİÇBİR dosya güncellenmez.
    // Kambiyo dışı takip türü (hukuki tercih) ve takip türüne dokunmayan toplu güncellemeler denetlenmez.
    let conflictingSubForms: string[] = [];
    if (updates.takipTuruId) {
      const takipTuru = await this.prisma.lookupTakipTuru.findFirst({
        where: { id: updates.takipTuruId, tenantId },
        select: { code: true },
      });
      conflictingSubForms = kambiyoSubFormsConflictingWith(takipTuru?.code);
      if (conflictingSubForms.length > 0) {
        const conflicts = await this.prisma.case.findMany({
          where: { id: { in: caseIds }, tenantId, subType: { in: conflictingSubForms } },
          select: { id: true, fileNumber: true, subType: true },
          orderBy: { fileNumber: 'asc' },
        });
        if (conflicts.length > 0) {
          throw new BadRequestException(
            batchClassificationDocumentKindConflict(
              takipTuru!.code,
              conflicts.map((c) => ({ caseId: c.id, fileNumber: c.fileNumber, subType: c.subType })),
            ),
          );
        }
      }
    }

    // Sadece bu tenant'a ait dosyaları güncelle
    const result = conflictingSubForms.length > 0
      // Denetimden sonra bir dosyanın alt formu çelişkili hâle geldiyse (eşzamanlı güncelleme) kısmi yazım olmaz
      ? await this.prisma.$transaction(async (tx) => {
        await lockCaseOrderForChange(tx, caseIds);
        const expected = await tx.case.count({ where: { id: { in: caseIds }, tenantId } });
        const written = await tx.case.updateMany({
          where: {
            id: { in: caseIds },
            tenantId,
            OR: [{ subType: null }, { subType: { notIn: conflictingSubForms } }],
          },
          data: batchData,
        });
        if (written.count !== expected) {
          throw new ConflictException({
            code: 'CASE_CLASSIFICATION_CHANGED_CONCURRENTLY',
            message: 'Seçili dosyalardan birinin formu bu sırada değişti; hiçbir dosya güncellenmedi. Yeniden deneyin.',
          });
        }
        return written;
      })
      : await writeCaseInOrder(this.prisma, caseIds, this.prisma.case.updateMany({
        where: {
          id: { in: caseIds },
          tenantId,
        },
        data: batchData,
      }));

    // ASSIGN-4c: toplu güncellemeyi tek özet CASE UPDATE olarak audit'le (dosya-başına audit YOK).
    await this.auditService.log({
      tenantId,
      action: 'UPDATE',
      entityType: 'CASE',
      entityId: caseIds[0] ?? 'BATCH',
      userId, // WP-1c-2: user-driven toplu güncelleme → actor zorunlu
      newValues: { caseIds, updates, updatedCount: result.count },
      description: 'Toplu dosya güncellemesi',
    });

    return { updatedCount: result.count };
  }

  // Eksik UYAP kodlarını düzelt (K-EK-09: bayrak açıkken yalnız aktörün görebildiği dosyalar)
  async fixMissingUyapCodes(tenantId: string, actorUserId?: string) {
    const caseFilter = await requireCaseViewScope(this.caseViewScopeService)?.caseRowFilter(tenantId, actorUserId);
    // UYAP kodu olmayan ama icra dairesi olan takipleri bul
    const casesWithoutUyap = await this.prisma.case.findMany({
      where: {
        tenantId,
        executionOfficeId: { not: null },
        OR: [
          { uyapBirimKodu: null },
          { uyapBirimKodu: '' },
        ],
        ...(caseFilter ? { AND: [caseFilter] } : {}),
      },
      include: {
        executionOffice: {
          select: { id: true, uyapCode: true, name: true },
        },
      },
    });

    let fixedCount = 0;
    for (const c of casesWithoutUyap) {
      if (c.executionOffice?.uyapCode) {
        await writeCaseInOrder(this.prisma, [c.id], this.prisma.case.update({
          where: { id: c.id },
          data: {
            uyapBirimKodu: c.executionOffice.uyapCode,
            hasUyapWarning: false,
          },
        }));
        fixedCount++;
      }
    }

    return {
      totalChecked: casesWithoutUyap.length,
      fixedCount,
      message: `${fixedCount} takibin UYAP kodu güncellendi`,
    };
  }

  // ==================== DOSYA NOTLARI ====================

  async getNotes(tenantId: string, caseId: string) {
    // Dosyanın bu tenant'a ait olduğunu kontrol et
    const caseExists = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
    });
    if (!caseExists) throw new NotFoundException("Dosya bulunamadı");

    // CaseLifecycle tablosundan notları çek
    const events = await this.prisma.caseLifecycle.findMany({
      where: {
        caseId,
        action: "NOTE_ADDED",
      },
      orderBy: NEWEST_FIRST,
    });

    return events.map((e) => ({
      id: e.id,
      content: e.description || "",
      createdAt: e.createdAt,
      createdBy: null,
      isPrivate: (e.metadata as any)?.isPrivate || false,
    }));
  }

  async addNote(tenantId: string, caseId: string, _userId: string, content: string, isPrivate = false) {
    // Dosyanın bu tenant'a ait olduğunu kontrol et
    const caseExists = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
    });
    if (!caseExists) throw new NotFoundException("Dosya bulunamadı");

    // CaseLifecycle olarak kaydet
    const note = await this.prisma.caseLifecycle.create({
      data: {
        caseId,
        stage: "INITIAL",
        action: "NOTE_ADDED",
        description: content,
        triggeredBy: "MANUAL",
        metadata: { isPrivate },
      },
    });

    return {
      id: note.id,
      content: note.description,
      createdAt: note.createdAt,
      createdBy: null,
      isPrivate,
    };
  }

  async deleteNote(tenantId: string, caseId: string, noteId: string) {
    // Dosyanın bu tenant'a ait olduğunu kontrol et
    const caseExists = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
    });
    if (!caseExists) throw new NotFoundException("Dosya bulunamadı");

    // Notun bu dosyaya ait olduğunu kontrol et (güvenlik düzeltmesi)
    const note = await this.prisma.caseLifecycle.findFirst({
      where: { id: noteId, caseId, action: "NOTE_ADDED" },
    });
    if (!note) throw new NotFoundException("Not bulunamadı");

    await this.prisma.caseLifecycle.delete({
      where: { id: noteId },
    });

    return { success: true };
  }

  // ==================== DOSYA ZAMAN ÇİZELGESİ ====================

  async getTimeline(tenantId: string, caseId: string, actorUserId?: string) {
    // Dosyanın bu tenant'a ait olduğunu kontrol et
    const caseExists = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
    });
    if (!caseExists) throw new NotFoundException("Dosya bulunamadı");

    // Soru 61 (A): tahsilat hareketi izinsiz kişinin zaman çizelgesinde yer almaz.
    const recoveryHidden = await caseRecoveryHidden(this.prisma, tenantId, actorUserId, caseId);
    const events = await this.prisma.caseLifecycle.findMany({
      where: { caseId, ...(recoveryHidden ? { action: { notIn: RECOVERY_LIFECYCLE_ACTIONS } } : {}) },
      orderBy: NEWEST_FIRST,
    });

    return events.map((e) => ({
      id: e.id,
      type: this.mapActionToTimelineType(e.action),
      title: this.getTimelineTitle(e.action),
      description: e.description,
      date: e.createdAt,
      user: undefined,
      metadata: e.metadata,
    }));
  }

  private mapActionToTimelineType(action: string): string {
    const mapping: Record<string, string> = {
      CREATED: "CREATED",
      STATUS_CHANGED: "STATUS_CHANGE",
      TEBLIGAT_SENT: "TEBLIGAT",
      TEBLIGAT_DELIVERED: "TEBLIGAT",
      HACIZ_REQUESTED: "HACIZ",
      HACIZ_COMPLETED: "HACIZ",
      COLLECTION_ADDED: "TAHSILAT",
      NOTE_ADDED: "NOTE",
      DOCUMENT_ADDED: "DOCUMENT",
      HEARING_SCHEDULED: "DURUSMA",
    };
    return mapping[action] || "NOTE";
  }

  private getTimelineTitle(action: string): string {
    const titles: Record<string, string> = {
      CREATED: "Dosya oluşturuldu",
      STATUS_CHANGED: "Durum değiştirildi",
      TEBLIGAT_SENT: "Tebligat gönderildi",
      TEBLIGAT_DELIVERED: "Tebligat teslim edildi",
      HACIZ_REQUESTED: "Haciz talebi yapıldı",
      HACIZ_COMPLETED: "Haciz tamamlandı",
      COLLECTION_ADDED: "Tahsilat kaydedildi",
      NOTE_ADDED: "Not eklendi",
      DOCUMENT_ADDED: "Belge eklendi",
      HEARING_SCHEDULED: "Duruşma planlandı",
    };
    return titles[action] || action;
  }

  // ==================== TEBLİGAT TAKİP ====================

  /**
   * CaseDebtor tebligat bilgilerini güncelle
   */
  async updateCaseDebtorNotification(
    tenantId: string,
    caseId: string,
    caseDebtorId: string,
    data: {
      notificationBarcode?: string;
      notificationSentDate?: string;
      notificationDeliveredDate?: string;
      notificationStatus?: string;
      notificationNote?: string;
    }
  ) {
    // Dosyanın bu tenant'a ait olduğunu kontrol et
    const caseExists = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
    });
    if (!caseExists) throw new NotFoundException("Dosya bulunamadı");

    // CaseDebtor'un bu dosyaya ait olduğunu kontrol et
    const caseDebtor = await this.prisma.caseDebtor.findFirst({
      where: { id: caseDebtorId, caseId },
      include: { debtor: { select: { name: true } } },
    });
    if (!caseDebtor) throw new NotFoundException("Borçlu kaydı bulunamadı");

    // Güncelle
    const updated = await this.prisma.caseDebtor.update({
      where: { id: caseDebtorId },
      data: {
        notificationBarcode: data.notificationBarcode || null,
        notificationSentDate: dayInput(data.notificationSentDate, "Gönderim tarihi") ?? null,
        notificationDeliveredDate: dayInput(data.notificationDeliveredDate, "Tebliğ tarihi") ?? null,
        notificationStatus: data.notificationStatus || null,
        notificationNote: data.notificationNote || null,
      },
      include: {
        debtor: {
          include: { estateHeirs: true },
        },
      },
    });

    // Timeline'a kaydet
    if (data.notificationStatus === "GONDERILDI" && data.notificationSentDate) {
      await this.prisma.caseLifecycle.create({
        data: {
          caseId,
          stage: "INITIAL",
          action: "TEBLIGAT_SENT",
          description: `${caseDebtor.debtor.name} için tebligat gönderildi (Barkod: ${data.notificationBarcode || "-"})`,
          triggeredBy: "MANUAL",
          metadata: { caseDebtorId, barcode: data.notificationBarcode },
        },
      });
    }

    if (data.notificationStatus === "TEBLIG_EDILDI" && data.notificationDeliveredDate) {
      await this.prisma.caseLifecycle.create({
        data: {
          caseId,
          stage: "INITIAL",
          action: "TEBLIGAT_DELIVERED",
          description: `${caseDebtor.debtor.name} için tebligat teslim edildi`,
          triggeredBy: "MANUAL",
          metadata: { caseDebtorId, deliveredDate: data.notificationDeliveredDate },
        },
      });
    }

    return updated;
  }

  /**
   * Dosyadaki tüm borçluların tebligat durumlarını getir
   */
  async getCaseDebtorsWithNotification(tenantId: string, caseId: string) {
    // Dosyanın bu tenant'a ait olduğunu kontrol et
    const caseExists = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
    });
    if (!caseExists) throw new NotFoundException("Dosya bulunamadı");

    const caseDebtors = await this.prisma.caseDebtor.findMany({
      where: { caseId },
      include: {
        debtor: {
          include: {
            estateHeirs: true,
            debtorAddresses: addressRows(true),
          },
        },
        selectedAddress: addressRows(true),
      },
      orderBy: ADDED_ORDER,
    });

    return caseDebtors.map((row) => withCaseDebtorAddressFields(row));
  }

  // ==================== DOSYA AVUKAT YÖNETİMİ ====================

  /**
   * CaseLawyer yazımında Prisma P2002 (unique violation) → anlamlı 4xx'e çevir (maskeleme yok).
   *
   * - PR-C kısmi tekil index "CaseLawyer_one_responsible_per_case" (caseId başına ≤1 sorumlu):
   *   eşzamanlı "sorumlu yap" yarışının kaybedeni → 409 (tekrar dene). Index PR-C'de eklenir;
   *   o gelene dek bu dal DORMANT'tır (üretimde tetiklenmez), ama reorder + index birlikte güvenlidir.
   * - [caseId, lawyerId] tekilliği (aynı avukat iki kez) → 400 "zaten ekli" (ön-kontrolle aynı mesaj;
   *   ön-kontrol ile create arası TOCTOU yarışını kapatır).
   * - Diğer her hata AYNEN yeniden fırlatılır.
   *
   * Saf/yan-etkisiz çevirici: Hata NESNESİ döndürür (atmaz); çağıran `throw`'lar.
   *
   * @remarks Çağrıldığı yerler (WP-1d-5-7/9 sonrası: doğrudan update/create .catch; $transaction YOK):
   * - CaseService.updateCaseLawyer() → PATCH /cases/:id/lawyers/:caseLawyerId (caseLawyer.update .catch)
   * - CaseService.addCaseLawyer() → POST /cases/:id/lawyers (caseLawyer.create .catch)
   */
  private toCaseLawyerConflict(error: unknown): Error {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      const target = String((error.meta as { target?: unknown } | undefined)?.target ?? '');
      // PR-C-FU: sorumlu partial unique index (case_lawyer_one_responsible_per_case). Prisma bu raw
      // (şema-dışı) index için P2002 target'ını KOLON raporlar = "caseId" (index ADI DEĞİL — canlı
      // doğrulamayla saptandı). caseId+lawyerId unique'inde target "caseId,lawyerId" olur. Ayrım:
      // caseId VAR + lawyerId YOK → sorumlu çakışması (409). Ad-substring kontrolü belt-and-suspenders
      // (başka bir Prisma sürümü target'ta index adını raporlarsa).
      const isResponsibleConflict =
        target.includes('one_responsible_per_case') ||
        (target.includes('caseId') && !target.includes('lawyerId'));
      if (isResponsibleConflict) {
        return new ConflictException(
          'Sorumlu avukat aynı anda başka bir işlemce değiştirildi; lütfen sayfayı yenileyip tekrar deneyin.',
        );
      }
      if (target.includes('caseId') || target.includes('lawyerId')) {
        return new BadRequestException('Bu avukat zaten dosyaya ekli');
      }
    }
    return error instanceof Error ? error : new Error(String(error));
  }

  /**
   * Dosyadaki avukatın rol ve yetkilerini güncelle.
   *
   * ASSIGN-4b: "tam 1 sorumlu" invariant'ı — bir avukat RESPONSIBLE yapılırsa diğer tüm
   * sorumlular düşürülür (isResponsible=false + role=ASSIGNED); tek sorumlu başka biri
   * yükseltilmeden düşürülmek istenirse BadRequest. Yazımlar tek $transaction'da atomik.
   *
   * @remarks Çağrıldığı yerler:
   * - CaseController.updateCaseLawyer() → PATCH /cases/:id/lawyers/:caseLawyerId
   *   ← apps/web cases/[id]/page.tsx#handleSaveCasePermissions (lawyer drawer rol/yetki)
   */
  async updateCaseLawyer(
    tenantId: string,
    caseId: string,
    caseLawyerId: string,
    data: {
      role?: 'RESPONSIBLE' | 'ASSIGNED' | 'ASSISTANT' | 'INTERN';
      canSign?: boolean;
      hasSignatureAuthority?: boolean;
      isResponsible?: boolean;
      casePermissions?: {
        canEditCase?: boolean;
        canGenerateDocs?: boolean;
        canSyncUYAP?: boolean;
        canViewFinance?: boolean;
        canEditFinance?: boolean;
        canChangeStatus?: boolean;
        canEditParties?: boolean;
      };
      receiveNotifications?: boolean;
    },
    userId: string,
  ) {
    // K2: yetki alanlarına (casePermissions / imza yetkisi) dokunan istek F01 yönetim kuralı ister — İLK okumadan
    // ve yazmadan ÖNCE. Yalnız rol/bildirim gibi yetki-dışı alanlar mevcut davranışta kalır.
    if (data.casePermissions !== undefined || data.canSign !== undefined || data.hasSignatureAuthority !== undefined) {
      await this.assertCanGrantCasePermissions(tenantId, userId);
    }

    // Dosyanın bu tenant'a ait olduğunu kontrol et
    const caseExists = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
    });
    if (!caseExists) throw new NotFoundException("Dosya bulunamadı");

    // CaseLawyer'ın bu dosyaya ait olduğunu kontrol et
    const caseLawyer = await this.prisma.caseLawyer.findFirst({
      where: { id: caseLawyerId, caseId },
      include: { lawyer: { select: { name: true, surname: true } } },
    });
    if (!caseLawyer) throw new NotFoundException("Avukat kaydı bulunamadı");

    // WP-1d-5-7: Hukuki Sorumlu Avukat (isResponsible / role==='RESPONSIBLE') ekseni YALNIZ kanonik uçtan
    // değiştirilir: PATCH /cases/:id/legal-responsible-lawyer (ADMIN + reason zorunlu + changeType audit).
    // Bu generic uç o ekseni DEĞİŞTİREMEZ: ne promote (RESPONSIBLE/isResponsible yükseltme) ne de mevcut
    // sorumlunun rolünü değiştirme (demote). Yalnız sorumlu-DIŞI rol + yetki/imza/bildirim güncellenir.
    const touchesResponsibleAxis =
      data.isResponsible !== undefined ||
      data.role === "RESPONSIBLE" ||
      (data.role !== undefined && caseLawyer.isResponsible === true);
    if (touchesResponsibleAxis) {
      throw new BadRequestException(
        'Hukuki sorumlu avukat kaydı bu uçtan değiştirilemez; "Hukuki Sorumlu Avukat Kaydını Değiştir" akışını kullanın. [LEGAL_RESPONSIBLE_CHANGE_VIA_CANONICAL_ENDPOINT_ONLY]',
      );
    }

    // Güncelleme verisi hazırla
    const updateData: any = {};
    
    if (data.role !== undefined) {
      // WP-1d-5-7: guard üstte RESPONSIBLE'ı + mevcut sorumlunun rol değişimini eledi → isResponsible bu uçtan DEĞİŞMEZ.
      updateData.role = data.role;
    }
    
    if (data.canSign !== undefined) {
      updateData.canSign = data.canSign;
      updateData.hasSignatureAuthority = data.canSign;
    }
    
    if (data.hasSignatureAuthority !== undefined) {
      updateData.hasSignatureAuthority = data.hasSignatureAuthority;
      updateData.canSign = data.hasSignatureAuthority;
    }
    
    // WP-1d-5-7: isResponsible alanı bu uçtan kabul edilmez (guard üstte reddeder) → eski handler kaldırıldı.

    if (data.casePermissions !== undefined) {
      updateData.casePermissions = data.casePermissions;
      updateData.permissionSource = 'CUSTOM';
    }
    
    if (data.receiveNotifications !== undefined) {
      updateData.receiveNotifications = data.receiveNotifications;
    }

    // WP-1d-5-7: bu uç artık sorumluluk eksenine DOKUNMAZ (guard üstte) → eski ASSIGN-4b tam-1
    // demote/promote mantığı GEREKMEZ. Sorumlu değişikliği yalnız kanonik LegalResponsibleLawyerService'tedir
    // (clear-before-set + changeType audit). Burada tek kayıt güncellemesi; P2002 → 409 defansif korunur.
    // K4-2: yetki alanı varsa yazı kilitli F01 değerlendirmesiyle aynı tx'te.
    const grantsLawyerPermission =
      data.casePermissions !== undefined || data.canSign !== undefined || data.hasSignatureAuthority !== undefined;
    const updated = await this.withCasePermissionGrantAuthority(tenantId, userId, grantsLawyerPermission, (db) =>
      db.caseLawyer
      .update({
        where: { id: caseLawyerId, ...(data.role !== undefined ? { caseId, isResponsible: false } : {}) },
        data: updateData,
        include: {
          lawyer: {
            select: {
              id: true,
              name: true,
              surname: true,
              barNumber: true,
              lawyerRank: true,
            },
          },
        },
      })
      .catch((e) => {
        if (data.role !== undefined && e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2025') {
          throw new ConflictException("Avukatın dosya sorumluluğu değişti. Listeyi yenileyin.");
        }
        throw this.toCaseLawyerConflict(e);
      }),
    );

    // Audit log
    await this.auditService.log({
      tenantId,
      action: 'UPDATE',
      entityType: 'CASE_LAWYER',
      entityId: caseLawyerId,
      userId, // WP-1c-3
      metadata: { caseId }, // WP-1d-2-pre: legal-responsible temporal için caseId
      newValues: updateData,
      description: `Avukat yetkileri güncellendi: ${caseLawyer.lawyer.name} ${caseLawyer.lawyer.surname}`,
    });

    this.logger.log(`CaseLawyer updated: ${caseLawyerId}, role: ${updated.role}, permissions: ${JSON.stringify(updated.casePermissions)}`);

    return updated;
  }

  /**
   * Dosyadaki tüm avukatları getir (detaylı)
   */
  async getCaseLawyers(tenantId: string, caseId: string) {
    // Dosyanın bu tenant'a ait olduğunu kontrol et
    const caseExists = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
    });
    if (!caseExists) throw new NotFoundException("Dosya bulunamadı");

    const caseLawyers = await this.prisma.caseLawyer.findMany({
      where: { caseId },
      include: {
        lawyer: {
          select: {
            id: true,
            name: true,
            surname: true,
            barNumber: true,
            phone: true,
            email: true,
            lawyerRank: true,
            bankName: true,
            branchName: true,
            iban: true,
          },
        },
      },
      orderBy: [
        { isResponsible: 'desc' },
        { createdAt: 'asc' },
      ],
    });

    return caseLawyers.map(cl => ({
      id: cl.id,
      lawyerId: cl.lawyerId,
      role: cl.role,
      canSign: cl.canSign,
      hasSignatureAuthority: cl.hasSignatureAuthority,
      isResponsible: cl.isResponsible,
      casePermissions: cl.casePermissions,
      permissionSource: cl.permissionSource,
      receiveNotifications: cl.receiveNotifications,
      lawyer: this.maskLawyerIban(cl.lawyer), // CANDIDATE-H1: null-preserving IBAN maskeleme
    }));
  }

  /**
   * Dosyaya avukat ekle.
   *
   * WP-1d-5-9 (L2/L3/L4): Hukuki Sorumlu Avukat ekseni lifecycle ekleme yoluyla DEĞİŞTİRİLEMEZ.
   * - Mevcut sorumlu YOKSA: ilk responsible initialization korunur (rank-default/explicit RESPONSIBLE olabilir).
   * - Mevcut sorumlu VARSA: explicit RESPONSIBLE reddedilir (kanonik uç); rank-default RESPONSIBLE ASSIGNED'a indirilir.
   *   Eski sorumlu KORUNUR; ekleme yoluyla demote YOK.
   *
   * @remarks Çağrıldığı yerler:
   * - CaseController.addCaseLawyer() → POST /cases/:id/lawyers
   */
  async addCaseLawyer(tenantId: string, caseId: string, data: {
    lawyerId: string;
    role?: 'RESPONSIBLE' | 'ASSIGNED' | 'ASSISTANT' | 'INTERN';
    canSign?: boolean;
  }, userId: string) {
    // Ekip ÜYELİĞİ (18.11.2026; DV207 G2 personel üyeliğiyle AYNI kural): avukat ataması, yetkisi boş olsa bile dosyayı
    // görünür kılar (F02 P3-D1 görünüm kapsamı: CaseLawyer bağı = "dosya bağı"). Bu yüzden ekleme mevcut F01 yönetim
    // kuralına bağlıdır — istemcinin canSign bildirip bildirmemesinden bağımsız. Kontrol ilk okumadan ÖNCE (varlık sızmaz);
    // yazı ve denetim kaydı kilitli F01 yeniden değerlendirmesiyle aynı işlemde.
    await this.assertCanGrantCasePermissions(tenantId, userId);

    // Dosyanın bu tenant'a ait olduğunu kontrol et
    const caseExists = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
    });
    if (!caseExists) throw new NotFoundException("Dosya bulunamadı");

    // Avukatın bu tenant'a ait olduğunu kontrol et
    const lawyer = await this.prisma.lawyer.findFirst({
      where: { id: data.lawyerId, tenantId },
    });
    if (!lawyer) throw new NotFoundException("Avukat bulunamadı");

    // CANDIDATE-K1 (STF-PRD-BOLA-002 baseline, OFF-INV-04): dosya ekibine yalnız AKTİF bir avukat
    // eklenebilir. Uygunluk ekip üyeliği için tenant + aktiflik ile SINIRLIDIR (canBeResponsible
    // gibi sorumlu-uygunluk bayrağı BURADA aranmaz — o yalnız "Dosya Sorumlusu" alanına özgüdür).
    // Yalnız ileriye-dönük (write-time): mevcut CaseLawyer satırları taranmaz/değiştirilmez.
    if (!lawyer.isActive) {
      throw new BadRequestException("Pasif avukat dosya ekibine eklenemez.");
    }

    // Zaten ekli mi kontrol et
    const existing = await this.prisma.caseLawyer.findFirst({
      where: { caseId, lawyerId: data.lawyerId },
    });
    if (existing) throw new BadRequestException("Bu avukat zaten dosyaya ekli");

    // WP-1d-5-9 (L3/L4): mevcut Hukuki Sorumlu Avukat varsa lifecycle ekleme onu DEĞİŞTİREMEZ.
    // (at-most-one DB partial unique index → mevcut sorumlu sayısı 0 ya da 1.)
    const existingResponsibleCount = await this.prisma.caseLawyer.count({
      where: { caseId, isResponsible: true },
    });
    const hasResponsible = existingResponsibleCount > 0;

    // L3: mevcut sorumlu varken EXPLICIT RESPONSIBLE ekleme → reddet (kanonik uç).
    if (hasResponsible && data.role === 'RESPONSIBLE') {
      throw new BadRequestException(
        'Dosyada zaten hukuki sorumlu avukat var; yeni avukat ekleme yoluyla hukuki sorumlu yapılamaz. "Hukuki Sorumlu Avukat Kaydını Değiştir" akışını kullanın. [LEGAL_RESPONSIBLE_CHANGE_REQUIRES_CANONICAL_ENDPOINT]',
      );
    }

    // LawyerRank'e göre varsayılan rol belirle
    let role = data.role;
    if (!role) {
      switch (lawyer.lawyerRank) {
        case 'PARTNER':
        case 'MANAGER':
          role = 'RESPONSIBLE';
          break;
        case 'AUTHORIZED':
          role = 'ASSIGNED';
          break;
        case 'INTERN':
          role = 'INTERN';
          break;
        default:
          role = 'ASSIGNED';
      }
    }

    // L4: mevcut sorumlu varken rank-default (PARTNER/MANAGER) yeni avukatı SESSİZCE sorumlu yapamaz →
    // ASSIGNED'a indir (örtük replacement engellenir; eski sorumlu KORUNUR).
    if (hasResponsible && role === 'RESPONSIBLE') {
      role = 'ASSIGNED';
    }

    // L2: hiç sorumlu yokken ilk responsible initialization KORUNUR → willBeResponsible yalnız burada true.
    const willBeResponsible = role === 'RESPONSIBLE';

    // Ekle. WP-1d-5-9: lifecycle ekleme artık mevcut sorumluyu DEMOTE ETMEZ (willBeResponsible yalnız
    // hasResponsible=false iken → demote edilecek kimse yok). P2002 → 409 dönüşümü defansif korunur.
    // K4-2 + ekip üyeliği: yazı kilitli F01 değerlendirmesiyle aynı tx'te; ASSIGN-4c CREATE denetimi de aynı tx'te
    // (DV207 G2 deseni: üyelik ile denetim kaydı birlikte commit edilir ya da birlikte geri alınır).
    return this.prisma.$transaction(async db => {
      await this.lockTeamEntriesInTx(db, tenantId, userId, { lawyerIds: [data.lawyerId] });
      await this.assertCasePermissionGrantAuthorityInTx(db, tenantId, userId);
      // Varsayılan rol ve imza ön okumadaki rütbeden türetildi. Kart kilidi beklerken değişmiş olabilir.
      const current = await db.lawyer.findFirst({
        where: { id: data.lawyerId, tenantId }, select: { lawyerRank: true },
      });
      if (!current || current.lawyerRank !== lawyer.lawyerRank) {
        throw new ConflictException("Avukat rütbesi değişti. Listeyi yenileyin.");
      }
      const caseLawyer = await db.caseLawyer
        .create({
          data: {
            caseId,
            lawyerId: data.lawyerId,
            role,
            canSign: data.canSign ?? (lawyer.lawyerRank !== 'INTERN'),
            isResponsible: willBeResponsible,
          },
          include: {
            lawyer: {
              select: {
                id: true,
                name: true,
                surname: true,
                barNumber: true,
                lawyerRank: true,
              },
            },
          },
        })
        .catch((e) => {
          throw this.toCaseLawyerConflict(e);
        });

      // ASSIGN-4c: avukat eklemesi CASE_LAWYER CREATE olarak audit'lenir.
      await this.auditService.logInTransaction(db as Prisma.TransactionClient, {
        tenantId,
        action: 'CREATE',
        entityType: 'CASE_LAWYER',
        entityId: caseLawyer.id,
        userId, // WP-1c-3
        metadata: { caseId }, // WP-1d-2-pre: legal-responsible temporal için caseId
        newValues: { lawyerId: caseLawyer.lawyerId, role: caseLawyer.role, isResponsible: caseLawyer.isResponsible },
        description: `Dosyaya avukat eklendi: ${caseLawyer.lawyer.name} ${caseLawyer.lawyer.surname}`,
      });

      return caseLawyer;
    });
  }

  /**
   * Dosyadan avukat çıkar.
   *
   * WP-1d-5-9 (L5/L6): Mevcut Hukuki Sorumlu Avukat lifecycle silme yoluyla ÇIKARILAMAZ
   * (otomatik promote ile sessiz sorumlu değişimi engellenir) → 400. Önce kanonik uçtan başka avukat
   * hukuki sorumlu yapılmalı (reason+audit), SONRA bu avukat silinebilir. Sorumlu-OLMAYAN avukat silme serbest.
   *
   * @remarks Çağrıldığı yerler:
   * - CaseController.removeCaseLawyer() → DELETE /cases/:id/lawyers/:caseLawyerId
   */
  async removeCaseLawyer(tenantId: string, caseId: string, caseLawyerId: string, userId: string) {
    // Ekip ÜYELİĞİ (18.11.2026; DV207 G2 personel çıkarmayla AYNI kural): başka bir avukatın atamasını kaldırmak onun
    // dosya erişimini kaldırır → mevcut F01 yönetim kuralı. Kontrol ilk okumadan ÖNCE (varlık sızmaz).
    await this.assertCanGrantCasePermissions(tenantId, userId);

    // Dosyanın bu tenant'a ait olduğunu kontrol et
    const caseExists = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
    });
    if (!caseExists) throw new NotFoundException("Dosya bulunamadı");

    // CaseLawyer'ın bu dosyaya ait olduğunu kontrol et
    const caseLawyer = await this.prisma.caseLawyer.findFirst({
      where: { id: caseLawyerId, caseId },
      include: { lawyer: { select: { userId: true } } },
    });
    if (!caseLawyer) throw new NotFoundException("Avukat ataması bulunamadı");

    // WP-1d-5-9 (L5): Mevcut Hukuki Sorumlu Avukat lifecycle silme yoluyla ÇIKARILAMAZ (otomatik
    // promote ile sessiz sorumlu değişimi engellenir). Önce kanonik uçtan başka avukat hukuki sorumlu
    // yapılmalı, SONRA bu avukat silinebilir.
    if (caseLawyer.isResponsible) {
      throw new BadRequestException(
        'Hukuki sorumlu avukat dosyadan çıkarılmadan önce başka bir avukat hukuki sorumlu yapılmalıdır. "Hukuki Sorumlu Avukat Kaydını Değiştir" akışını kullanın. [LEGAL_RESPONSIBLE_REMOVAL_REQUIRES_CANONICAL_REPLACEMENT]',
      );
    }

    // L6: non-responsible removal still never promotes another lawyer.
    // K7.3 adds atomic scoped revocation and audit to the existing removal.
    return this.prisma.$transaction(async tx => {
      // Ekip ÜYELİĞİ: F01 yetkisinin kilitli yeniden değerlendirmesi silmeyle AYNI işlemde (ekleme yoluyla aynı
      // kural). Erken kontrolden sonra geri alınan yetkiyle son bir çıkarma kalıcı olamaz.
      await this.lockMembershipRevocationInTx(tx, tenantId, userId, "LAWYER", caseLawyer.lawyerId, caseLawyer.lawyer.userId);
      const removed = await tx.caseLawyer.deleteMany({
        where: { id: caseLawyerId, caseId, isResponsible: false, case: { tenantId } },
      });
      if (removed.count !== 1) throw new ConflictException("Avukatın dosya sorumluluğu değişti. Listeyi yenileyin.");
      await revokeLostK73ScopesInTx(tx, tenantId, caseLawyer.lawyer.userId, userId, this.auditService);

      // Relation removal, K7.3 revocation and audit commit together.
      await this.auditService.logInTransaction(tx, {
        tenantId,
        action: 'DELETE',
        entityType: 'CASE_LAWYER',
        entityId: caseLawyerId,
        userId, // WP-1c-3
        metadata: { caseId }, // WP-1d-2-pre: legal-responsible temporal için caseId
        oldValues: { lawyerId: caseLawyer.lawyerId, role: caseLawyer.role, isResponsible: caseLawyer.isResponsible },
        description: 'Dosyadan avukat çıkarıldı',
      });

      return { success: true };
    });
  }

  /**
   * Dosyadaki personelleri getir
   */
  async getCaseStaff(tenantId: string, caseId: string) {
    // Dosyanın bu tenant'a ait olduğunu kontrol et
    const caseExists = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
    });
    if (!caseExists) throw new NotFoundException("Dosya bulunamadı");

    const caseStaff = await this.prisma.caseStaff.findMany({
      where: { caseId },
      include: {
        staffMember: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            staffType: true,
            phone: true,
            email: true,
          },
        },
      },
      orderBy: ADDED_ORDER,
    });

    return caseStaff;
  }

  /**
   * Dosyaya personel ekle
   */
  /// <remarks>Called by CaseController.addCaseStaff → POST /cases/:id/staff.</remarks>
  async addCaseStaff(tenantId: string, caseId: string, data: {
    staffMemberId: string;
    roleOnCase?: string;
  }, userId: string) {
    await this.assertCanGrantCasePermissions(tenantId, userId);
    return this.prisma.$transaction(async db => {
      await this.lockTeamEntriesInTx(db, tenantId, userId, { staffIds: [data.staffMemberId] });
      await this.assertCasePermissionGrantAuthorityInTx(db, tenantId, userId);
      const caseExists = await db.case.findFirst({ where: { id: caseId, tenantId } });
      if (!caseExists) throw new NotFoundException("Dosya bulunamadı");
      const staffMember = await db.staffMember.findFirst({ where: { id: data.staffMemberId, tenantId } });
      if (!staffMember) throw new NotFoundException("Personel bulunamadı");
      if (!staffMember.isActive) throw new BadRequestException("Pasif personel dosya ekibine eklenemez.");
      const existing = await db.caseStaff.findFirst({ where: { caseId, staffMemberId: data.staffMemberId } });
      if (existing) throw new BadRequestException("Bu personel zaten dosyaya ekli");
      const caseStaff = await db.caseStaff.create({
        data: { caseId, staffMemberId: data.staffMemberId, roleOnCase: data.roleOnCase || staffMember.staffType },
        include: { staffMember: { select: { id: true, firstName: true, lastName: true, staffType: true } } },
      });
      await this.auditService.logInTransaction(db as Prisma.TransactionClient, {
        tenantId, action: "CREATE", entityType: "CASE_STAFF", entityId: caseStaff.id, userId,
        newValues: { caseId, staffMemberId: caseStaff.staffMemberId, roleOnCase: caseStaff.roleOnCase },
        description: "Dosya personeli eklendi",
      });
      return caseStaff;
    });
  }

  /// <remarks>Called by CaseController.removeCaseStaff → DELETE /cases/:id/staff/:caseStaffId.</remarks>
  async removeCaseStaff(tenantId: string, caseId: string, caseStaffId: string, userId: string) {
    await this.assertCanGrantCasePermissions(tenantId, userId);
    return this.prisma.$transaction(async db => {
      const caseExists = await db.case.findFirst({ where: { id: caseId, tenantId } });
      if (!caseExists) throw new NotFoundException("Dosya bulunamadı");
      const caseStaff = await db.caseStaff.findFirst({ where: { id: caseStaffId, caseId }, include: { staffMember: { select: { userId: true } } } });
      if (!caseStaff) throw new NotFoundException("Personel ataması bulunamadı");
      await this.lockMembershipRevocationInTx(db, tenantId, userId, "STAFF", caseStaff.staffMemberId, caseStaff.staffMember.userId);
      const removed = await db.caseStaff.delete({ where: { id: caseStaffId } });
      await revokeLostK73ScopesInTx(db, tenantId, caseStaff.staffMember.userId, userId, this.auditService);
      await this.auditService.logInTransaction(db, {
        tenantId, action: "DELETE", entityType: "CASE_STAFF", entityId: caseStaffId, userId,
        oldValues: { caseId, staffMemberId: removed.staffMemberId, roleOnCase: removed.roleOnCase },
        description: "Dosya personeli çıkarıldı",
      });
      return { success: true };
    });
  }

  /// <remarks>Called by CaseController.updateCaseStaff → PATCH /cases/:id/staff/:caseStaffId.</remarks>
  async updateCaseStaff(
    tenantId: string,
    caseId: string,
    caseStaffId: string,
    data: {
      roleOnCase?: string;
      canEdit?: boolean;
      canApprove?: boolean;
      canView?: boolean;
      receiveNotifications?: boolean;
      notes?: string;
    },
    userId: string,
  ) {
    // DV207 G2: role membership can open history access, just like permission flags.
    const grantsStaffPermission = data.roleOnCase !== undefined || data.canEdit !== undefined ||
      data.canApprove !== undefined || data.canView !== undefined;
    if (grantsStaffPermission) await this.assertCanGrantCasePermissions(tenantId, userId);
    const updateData: Prisma.CaseStaffUpdateInput = {};
    if (data.roleOnCase !== undefined) updateData.roleOnCase = data.roleOnCase;
    if (data.canEdit !== undefined) updateData.canEdit = data.canEdit;
    if (data.canApprove !== undefined) updateData.canApprove = data.canApprove;
    if (data.canView !== undefined) updateData.canView = data.canView;
    if (data.receiveNotifications !== undefined) updateData.receiveNotifications = data.receiveNotifications;
    if (data.notes !== undefined) updateData.notes = data.notes;

    return this.prisma.$transaction(async db => {
      const caseExists = await db.case.findFirst({ where: { id: caseId, tenantId } });
      if (!caseExists) throw new NotFoundException("Dosya bulunamadı");
      const caseStaff = await db.caseStaff.findFirst({ where: { id: caseStaffId, caseId }, include: { staffMember: { select: { userId: true } } } });
      if (!caseStaff) throw new NotFoundException("Personel ataması bulunamadı");
      if (data.canView === false) {
        await this.lockMembershipRevocationInTx(db, tenantId, userId, "STAFF", caseStaff.staffMemberId, caseStaff.staffMember.userId);
      } else if (grantsStaffPermission) {
        await this.assertCasePermissionGrantAuthorityInTx(db, tenantId, userId);
      }
      const updated = await db.caseStaff.update({
        where: { id: caseStaffId }, data: updateData,
        include: { staffMember: { select: { id: true, firstName: true, lastName: true, staffType: true } } },
      });
      if (data.canView === false) await revokeLostK73ScopesInTx(db, tenantId, caseStaff.staffMember.userId, userId, this.auditService);
      await this.auditService.logInTransaction(db, {
        tenantId, action: "UPDATE", entityType: "CASE_STAFF", entityId: caseStaffId, userId,
        newValues: updateData,
        description: `Dosya personeli güncellendi: ${updated.staffMember.firstName} ${updated.staffMember.lastName}`,
      });
      return updated;
    });
  }

  // ==================== ALACAK KALEMLERİ (DUES) ====================

  /**
   * Dosyanın alacak kalemlerini getir
   */
  async getCaseDues(tenantId: string, caseId: string) {
    const caseExists = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
    });
    if (!caseExists) throw new NotFoundException("Dosya bulunamadı");

    return this.prisma.due.findMany({
      where: { caseId },
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
    });
  }

  /**
   * Alacak kalemi EKLEME TALEBİ — owner kararı 19.11.2026: Due üzerinden yeni alacak oluşturma da iki kişi onayına
   * tabidir. Bu yöntem Due satırı da kanonik kalem de OLUŞTURMAZ; mevcut "yüksek etkili kalem değişikliği" onayına
   * (aynı işlem kodu, aynı iki kişi kuralı; hedef dosya) talep açar. Onaylanmamış alacak etkin borca, tahsilat
   * dağıtımına ve dışa aktarıma giremez — ortada okunacak satır yoktur. Kalem onay yürütmesinde oluşur
   * (`applyApprovedDueCreateInTx`).
   *
   *  - Kabul kuralları (tür, vekâlet ücreti kaynağı, faiz girişi, dosya para birimi) talepten ÖNCE çalışır: geçersiz
   *    istek onay kutusuna hiç düşmez.
   *  - Yetki: dosya kapsamı + mali yazma yetkisi, talep kaydıyla AYNI transaction'da ve kilit altında (K3).
   *  - Aynı içerikli bekleyen talep ikinci kez açılmaz (mevcut talep döner).
   *  - Dosya açılışı (POST /cases) bu yoldan GEÇMEZ; açılıştaki kalemler bugünkü gibi dosyayla birlikte oluşur.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - CaseController.createDue() → POST /cases/:id/dues (dosya açıldıktan sonra alacak kalemi ekleme talebi)
   * </remarks>
   */
  async createDue(
    tenantId: string,
    caseId: string,
    data: CreateDueDto,
    actorUserId: string,
  ): Promise<CaseDueCreateRequestResult> {
    // Kabul ve faiz girişi doğrulaması transaction dahil bütün yan etkilerden önce fail-closed çalışır.
    this.assertDueCreationAdmission([data]);
    this.normalizeDueInterestForWrite(data, actorUserId);
    const officeApproval = this.officeApproval;
    if (!officeApproval) {
      throw new ConflictException({
        code: "DUE_CREATE_APPROVAL_UNAVAILABLE",
        message: "Kalem ekleme onayı bu ortamda işlenemiyor; talep açılmadı ve hiçbir kayıt oluşturulmadı.",
      });
    }
    return this.prisma.$transaction(async (tx) => {
      // K3: dosya kapsamı + mali yazma yetkisi, kilit altında ve talep kaydından önce (yalnız aynı büro yetmez).
      const caseRow = await this.assertDueWriteAuthorityInTx(tx, tenantId, caseId, actorUserId);
      // Eksik değer DOSYA para birimini alır; açık değer FR-7 A denetiminden geçer. Çevirme yapılmaz.
      const currency = data.currency === undefined ? caseRow.currency : data.currency;
      assertCaseClaimCurrency(caseRow.currency, currency);
      await this.assertSingleMinimumRecoveryInTx(tx, tenantId, caseId, data.sourceDocumentNo, true);
      await this.assertMinimumRecoveryCurrentInTx(tx, tenantId, caseId, data);
      await assertNafakaMonthFree(tx, tenantId, caseId, data.nafakaPeriodKey);

      // S24: büro tercihi talebe yazılır; onaylayan gerekçeyi görür
      const due = withOfficeNoInterestDefault(data, caseRow.proceedingType === "JUDGMENT_ENFORCEMENT");
      const intent = buildCaseDueCreateIntent(caseId, due, String(currency));
      const idempotencyKey = caseDueCreateIdempotencyKey(intent);
      const earlier = await tx.officeApprovalRequest.findUnique({ where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } }, select: { id: true } });
      const request = await officeApproval.createPendingRequestInTransaction(
        {
          tenantId,
          actionCode: CLAIM_ITEM_HIGH_IMPACT_ACTION_CODE,
          targetType: CLAIM_ITEM_CASE_TARGET_TYPE,
          targetRef: caseId,
          requesterUserId: actorUserId,
          savedIntent: intent,
          idempotencyKey,
          reason: intent.reason,
        },
        tx,
      );
      // Aynı içerikli bekleyen talep varsa yenisi açılmaz; yanıt bunu söyler
      const alreadyPending = earlier?.id === request.id;
      return {
        applied: false as const,
        approvalRequired: true as const,
        approvalRequestId: request.id,
        status: request.status,
        ...(alreadyPending ? { alreadyPending } : {}),
        message: alreadyPending ? CASE_DUE_CREATE_ALREADY_PENDING_MESSAGE : CASE_DUE_CREATE_REQUESTED_MESSAGE,
      };
    });
  }

  /**
   * TTK m.1530/7 asgari giderim tutarını, büronun onayladığı ilandan okuyup kalem ekleme onayına gönderir (S26).
   *
   * <remarks>Çağrıldığı yerler: CaseController.requestMinimumRecovery() → POST /cases/:id/dues/minimum-recovery</remarks>
   */
  async requestMinimumRecovery(tenantId: string, caseId: string, input: { claimItemId: string; year: number }, actorUserId: string): Promise<CaseDueCreateRequestResult> {
    // Yetkisiz hesap, alacağın durumunu ret iletisinden öğrenmesin
    await this.prisma.$transaction((tx) => this.assertDueWriteAuthorityInTx(tx, tenantId, caseId, actorUserId));
    return this.createDue(tenantId, caseId, await this.currentMinimumRecoveryDue(this.prisma, tenantId, caseId, input), actorUserId);
  }

  /**
   * Asgari giderim kalemini alacağın ve onaylı ilanın o andaki kaydından kurar; koşul sağlanmıyorsa reddeder.
   *
   * <remarks>Çağrıldığı yerler: CaseService.requestMinimumRecovery(), CaseService.assertMinimumRecoveryCurrentInTx()</remarks>
   */
  private async currentMinimumRecoveryDue(db: Prisma.TransactionClient, tenantId: string, caseId: string, input: { claimItemId: string; year: number }): Promise<CreateDueDto> {
    const claim = await db.claimItem.findFirst({
      where: { id: input.claimItemId, caseId, tenantId },
      select: { id: true, status: true, itemType: true, currency: true, interestTypeCode: true, interestStartDate: true, ttk1530Terms: true },
    });
    if (!claim) throw new NotFoundException("Alacak kalemi bulunamadı");
    const office = await db.office.findUnique({ where: { tenantId }, select: { id: true } });
    const approved = office && await db.rateProposal.findFirst({
      where: { tenantId: office.id, kind: MINIMUM_RECOVERY_KIND, status: PROPOSAL_STATUS.APPROVED, validFrom: new Date(Date.UTC(input.year, 0, 1)) },
      orderBy: { decidedAt: "desc" },
      select: { amount: true, sourceRef: true },
    });
    return buildMinimumRecoveryDue(claim, input.year, approved, turkeyToday());
  }

  /**
   * Giderim kalemi yalnız alacağın ve ilanın bugünkü kaydıyla aynıysa istenir ve uygulanır: talepten sonra alacağın türü,
   * koşulu, durumu ya da yılın tutarı değiştiyse onay borca kalem eklemez. Yürütmede dosya kilidi alınmış olmalıdır.
   *
   * <remarks>Çağrıldığı yerler: CaseService.createDue(), CaseService.applyApprovedDueCreateInTx()</remarks>
   */
  private async assertMinimumRecoveryCurrentInTx(tx: Prisma.TransactionClient, tenantId: string, caseId: string, due: CreateDueDto): Promise<void> {
    const request = minimumRecoveryRequestOf(due);
    if (request) assertMinimumRecoveryUnchanged(due, await this.currentMinimumRecoveryDue(tx, tenantId, caseId, request));
  }

  /** Aynı alacak için ikinci asgari giderim istenmez; talepte bekleyen onaya da bakılır. */
  private async assertSingleMinimumRecoveryInTx(tx: Prisma.TransactionClient, tenantId: string, caseId: string, reference: unknown, checkPending: boolean): Promise<void> {
    if (!isMinimumRecoveryReference(reference)) return;
    const existing = await tx.claimItem.count({ where: { tenantId, caseId, referenceNo: reference, status: { not: "CANCELLED" } } });
    const pending = checkPending ? await tx.officeApprovalRequest.count({
      where: {
        tenantId, targetType: CLAIM_ITEM_CASE_TARGET_TYPE, targetRef: caseId, status: "PENDING_APPROVAL",
        savedIntent: { path: ["due", "sourceDocumentNo"], equals: reference },
      },
    }) : 0;
    if (existing + pending > 0) {
      throw new ConflictException({
        code: "MINIMUM_RECOVERY_ALREADY_REQUESTED",
        message: existing > 0 ? "Bu alacak için asgari giderim tutarı zaten yazılmış." : "Bu alacağın asgari giderim talebi zaten onay bekliyor.",
      });
    }
  }

  /**
   * ONAY YÜRÜTMESİ — onaylanan kalem ekleme talebini karar transaction'ı İÇİNDE uygular: Due satırı + (tür eşleniyorsa)
   * kanonik kalem, dosya açılışıyla AYNI köprüden (`DUE_BRIDGE`) oluşur. Fırlatırsa karar dahil hiçbir yazma kalmaz
   * (talep onay bekler durumda kalır).
   *
   *  - Dosya kilidi (COL-LOCK-001) satırlardan ÖNCE alınır (tahsilat / mahsup ile aynı kanonik sıra).
   *  - Kabul kuralları güncel durumla YENİDEN çalışır: talepten sonra dosya para birimi değiştiyse ya da kabul kuralı
   *    artık sağlanmıyorsa yürütme reddedilir.
   *  - Kaleme köprünün başlatanı olarak TALEP EDEN yazılır; onaylayan ve talep kimliği ayrı denetim kaydındadır.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - CaseDueApprovalHandlerService → OfficeApprovalDomainSyncService (CLAIM_ITEM_HIGH_IMPACT_CHANGE, niyet
   *   CASE_DUE_CHANGE_V1) → POST /office-approvals/:id/approve
   * </remarks>
   */
  async applyApprovedDueCreateInTx(
    tx: Prisma.TransactionClient,
    req: ApprovedDueChangeRequest,
  ): Promise<{ dueId: string; claimItemId: string | null }> {
    const intent = readCaseDueCreateIntent(req);
    const caseRow = await tx.case.findFirst({ where: { id: intent.caseId, tenantId: req.tenantId } });
    if (!caseRow) {
      throw new ConflictException({ code: "DUE_CREATE_CASE_NOT_FOUND", message: "Kalem ekleme talebinin dosyası bulunamadı; uygulanmadı." });
    }
    await tx.$executeRaw`
      /* COL-LOCK-001: canonical allocation lock */
      SELECT pg_advisory_xact_lock(hashtextextended(${intent.caseId}, 0))
    `;

    const data = caseDueCreateDtoFromIntent(intent);
    this.assertDueCreationAdmission([data]);
    const normalizedInterest = this.normalizeDueInterestForWrite(data, req.requesterUserId);
    assertCaseClaimCurrency(caseRow.currency, intent.due.currency);
    await this.assertSingleMinimumRecoveryInTx(tx, req.tenantId, intent.caseId, data.sourceDocumentNo, false);
    await this.assertMinimumRecoveryCurrentInTx(tx, req.tenantId, intent.caseId, data);
    await assertNafakaMonthFree(tx, req.tenantId, intent.caseId, data.nafakaPeriodKey);

    const created = await this.writeDueWithBridgeInTx(tx, req.tenantId, intent.caseId, data, intent.due.currency, normalizedInterest, req.requesterUserId);
    await this.auditService.logInTransaction(tx, {
      tenantId: req.tenantId,
      action: "CASE_DUE_CREATE_APPROVED_APPLIED",
      entityType: "CASE",
      entityId: intent.caseId,
      userId: req.approverUserId ?? undefined,
      actorType: "USER",
      metadata: {
        approvalRequestId: req.id,
        requesterUserId: req.requesterUserId,
        dueId: created.due.id,
        claimItemId: created.claimItemId,
      },
      description: "Onaylanan kalem ekleme talebi uygulandı: dosya kalemi ve bağlı alacak kalemi oluşturuldu",
    });
    return { dueId: created.due.id, claimItemId: created.claimItemId };
  }

  /**
   * Due satırını ve — tür eşleniyorsa — marker'lı kanonik kalemi (köprü rotası `DUE_BRIDGE`) oluşturur. Çağıran kabul
   * kurallarını, para birimi denetimini ve dosya kilidini ÖNCEDEN sağlamış olmalıdır.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - CaseService.applyApprovedDueCreateInTx() → onaylanan kalem ekleme talebinin yürütmesi
   * </remarks>
   */
  private async writeDueWithBridgeInTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    caseId: string,
    data: CreateDueDto,
    currency: string,
    normalizedInterest: ReturnType<CaseService["normalizeDueInterestForWrite"]>,
    initiatedByUserId: string,
  ): Promise<{ due: Awaited<ReturnType<Prisma.TransactionClient["due"]["create"]>>; claimItemId: string | null }> {
    const maxSort = await tx.due.aggregate({
      where: { caseId },
      _max: { sortOrder: true },
    });

    const due = await tx.due.create({
      data: {
        caseId,
        type: data.type as any,
        description: data.description,
        amount: data.amount,
        dueDate: new Date(data.dueDate),
        // Talep anında çözülen para birimi; yürütmede dosya para birimiyle yeniden karşılaştırılmıştır. Çevirme yapılmaz.
        currency,
        ...normalizedInterest.persisted,
        interestStartDate: data.interestStartDate ? new Date(data.interestStartDate) : undefined,
        interestEndDate: data.interestEndDate ? new Date(data.interestEndDate) : undefined,
        sourceDocumentNo: data.sourceDocumentNo,
        hasKdv: data.hasKdv || false,
        kdvRate: data.kdvRate,
        isPrimary: data.isPrimary || false,
        sortOrder: (maxSort._max.sortOrder || 0) + 1,
      },
    });

    const claimItemData = this.buildDueSyncClaimItemData(tenantId, caseId, {
      ...due,
      ...normalizedInterest.bridge,
      attorneyFeeBasis: data.attorneyFeeBasis ?? null,
      commissionBasis: data.commissionBasis ?? null,
      nafakaPeriodKey: data.nafakaPeriodKey ?? null,
    });
    if (!claimItemData) return { due, claimItemId: null };

    const claimItem = await this.requireClaimItemWriterRouter().createSystemClaimItem<{ id: string }>(
      {
        route: "DUE_BRIDGE",
        tenantId,
        caseId,
        sourceId: due.id,
        initiatedByUserId,
        data: claimItemData,
        currency: due.currency || "TRY",
      },
      tx,
    );
    return { due, claimItemId: claimItem.id };
  }

  /**
   * Alacak kalemi güncelle.
   *
   * Owner kararı 18.11.2026 (K1 / K2 / K3):
   *  - Yetki: dosya kapsamı + mali yazma yetkisi, yazma transaction'ında kilit altında (`assertDueWriteAuthorityInTx`).
   *  - Bağlı kanonik kalemde yüksek etkili değişiklik (tutar, tür, para birimi, vade, faiz alanları) gerektiren istek
   *    hiçbir yazımdan ÖNCE 409 ile reddedilir; kullanıcı kalem ucuna (iki kişi onayı) yönlendirilir.
   *  - Bağlı kalem kapalıysa (iptal / feragat / tahsil) kaleme ulaşacak her değişiklik 409 `DUE_BOUND_CLAIM_ITEM_CLOSED`
   *    ile reddedilir; kapalı kalem kalem ucundan da değiştirilemediği için "onaya gönder" yönlendirmesi verilmez.
   *  - Gönderilmeyen alan değişmez; Due'daki değeri yineleyen alan değişiklik sayılmaz; kaleme yalnız düşük etkili
   *    alanlar (açıklama, sıra) yansır. Karar kuralı: `planDueCanonicalUpdate` (saf).
   *  - Dosya kilidi → Due satırı → bağlı kalem satırı sırasıyla kilitlenir: aynı dosyadaki Due istekleri sıraya girer,
   *    karar güncel satırlardan verilir; kalem satırı başka işlemce yazılıyorsa beklenmez (409 `DUE_CLAIM_ITEM_BUSY`).
   *    Ret hâlinde Due, kalem, onay ve denetim kayıtları değişmez (tek transaction).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - CaseController.updateDue() → PATCH /cases/:id/dues/:dueId (dosya açıldıktan sonra alacak kalemi güncelleme)
   * </remarks>
   */
  async updateDue(
    tenantId: string,
    caseId: string,
    dueId: string,
    data: UpdateDueDto,
    actorUserId: string,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const caseExists = await this.assertDueWriteAuthorityInTx(tx, tenantId, caseId, actorUserId);
      return this.updateDueCoreInTx(tx, tenantId, caseExists, dueId, data, actorUserId, null);
    });
  }

  /**
   * ONAY YÜRÜTMESİ — onaylanan Due güncelleme talebini karar transaction'ı İÇİNDE uygular (owner kararı 19.11.2026).
   * Dosya kilidi → Due satırı kilidi → durum özeti yeniden hesaplanır (talepten sonra Due değiştiyse / silindiyse RED)
   * → `updateDue` ile AYNI çekirdek yeniden çalışır: kabul kuralları, bağlı kalem planı (kaleme ulaşan yüksek etkili
   * değişiklik burada da reddedilir), kapalı kalem ve bekleyen kalem talebi denetimleri. Fırlatırsa karar dahil hiçbir
   * yazma kalmaz (talep onay bekler durumda kalır).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - CaseService.applyApprovedDueChangeInTx() → onay yürütme işleyicisi (niyet işlemi DUE_UPDATE)
   * </remarks>
   */
  private async applyApprovedDueUpdateInTx(
    tx: Prisma.TransactionClient,
    req: ApprovedDueChangeRequest,
  ): Promise<void> {
    const intent = readCaseDueUpdateIntent(req);
    const caseRow = await this.lockApprovedDueChangeCaseInTx(tx, req.tenantId, intent.caseId);
    const updated = await this.updateDueCoreInTx(
      tx,
      req.tenantId,
      caseRow,
      intent.dueId,
      intent.patch as unknown as UpdateDueDto,
      req.requesterUserId,
      { stateDigest: intent.stateDigest },
    );
    await this.auditService.logInTransaction(tx, {
      tenantId: req.tenantId,
      action: "CASE_DUE_UPDATE_APPROVED_APPLIED",
      entityType: "CASE",
      entityId: intent.caseId,
      userId: req.approverUserId ?? undefined,
      actorType: "USER",
      metadata: {
        approvalRequestId: req.id,
        requesterUserId: req.requesterUserId,
        dueId: intent.dueId,
        fields: intent.effectiveFields,
        before: intent.before,
        after: caseDueEffectiveSnapshot(updated as Parameters<typeof caseDueEffectiveSnapshot>[0]),
      },
      description: "Onaylanan dosya kalemi değişikliği talebi uygulandı",
    });
  }

  /**
   * Onay yürütmesinin ortak başlangıcı: dosya (kiracı içinde) bulunur ve dosya kilidi (COL-LOCK-001) satırlardan ÖNCE
   * alınır.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - CaseService.applyApprovedDueUpdateInTx() / applyApprovedDueDeleteInTx() → onaylanan Due güncelleme / silme
   * </remarks>
   */
  private async lockApprovedDueChangeCaseInTx(tx: Prisma.TransactionClient, tenantId: string, caseId: string) {
    const caseRow = await tx.case.findFirst({ where: { id: caseId, tenantId } });
    if (!caseRow) {
      throw new ConflictException({ code: "DUE_CHANGE_CASE_NOT_FOUND", message: "Dosya kalemi talebinin dosyası bulunamadı; uygulanmadı." });
    }
    await tx.$executeRaw`
      /* COL-LOCK-001: canonical allocation lock */
      SELECT pg_advisory_xact_lock(hashtextextended(${caseId}, 0))
    `;
    return caseRow;
  }

  /**
   * Due güncellemesinin ortak çekirdeği. Çağıran dosya kilidini ÖNCEDEN almış olmalıdır (doğrudan istekte
   * `assertDueWriteAuthorityInTx`, onay yürütmesinde `lockApprovedDueChangeCaseInTx`).
   *
   * `approved === null` → kullanıcının doğrudan isteği: kaleme ulaşmayan ama Due'dan okuyan çıktıyı değiştiren alan
   * (alt tür; kalemsiz Due'da tutar / para birimi / vade / faiz) varsa HİÇBİR ŞEY yazılmaz, mevcut onaya talep açılır.
   * `approved` dolu → onay yürütmesi: talep anındaki durum özeti doğrulanır ve değişiklik uygulanır.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - CaseService.updateDue() → PATCH /cases/:id/dues/:dueId
   * - CaseService.applyApprovedDueUpdateInTx() → onaylanan Due güncelleme talebinin yürütmesi
   * </remarks>
   */
  private async updateDueCoreInTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    caseExists: { id: string; currency: unknown },
    dueId: string,
    data: UpdateDueDto,
    actorUserId: string,
    approved: { stateDigest: string } | null,
  ) {
    {
      const caseId = caseExists.id;
      await tx.$queryRaw`SELECT "id" FROM "Due" WHERE "id" = ${dueId} AND "caseId" = ${caseId} FOR UPDATE`;
      const due = await tx.due.findFirst({
        where: { id: dueId, caseId },
      });
      if (!due) {
        if (approved) throw new DueChangeStaleException(dueId);
        throw new NotFoundException("Alacak kalemi bulunamadı");
      }
      if (approved && caseDueStateDigest(due) !== approved.stateDigest) throw new DueChangeStaleException(dueId);

      this.assertDuePatchAdmission(due.type as DueType, data.type);
      assertGenericDueTypeTransition(due.type as DueType, data.type);
      assertCaseClaimCurrency(caseExists.currency, data.currency === undefined ? due.currency : data.currency);
      const normalizedInterest = this.normalizeDueInterestForWrite(data, actorUserId, due);

      const claimItem = await this.findLockedDueSyncClaimItem(tx, tenantId, caseId, dueId);
      if (!claimItem && mapDueTypeToClaimItemType(due.type as DueType) !== null) {
        throw new ClaimItemSourceIntegrityException(
          "DUE_BRIDGE_MARKER_MISSING",
          "Mapped Due has no live ClaimItem source marker; lifecycle sync is fail-closed.",
        );
      }

      // Bütün retler ilk yazımdan ÖNCE verilir.
      assertNafakaMonthUnchanged(claimItem?.nafakaPeriodKey, data.nafakaPeriodKey);
      const plan = planDueCanonicalUpdate({
        due,
        claimItem,
        request: data,
        normalizedInterest: normalizedInterest.persisted,
      });
      const claimItemTouched = claimItem !== null && Object.keys(plan.claimItemPatch).length > 0;
      // Soru 61 (A): kaleme ulaşan değişiklik "tahsil edildi" kalemde reddedilir; ret farkı tahsilatı ele vermesin diye izin önce aranır.
      if (!approved && claimItem && isDemandedClaim(claimItem.status) && (plan.highImpactFields.length > 0 || claimItemTouched)) {
        await assertClientFinanceVisible(tx, tenantId, actorUserId, { cases: { id: caseId } });
      }
      if (claimItem && claimItem.status !== "ACTIVE" && (plan.highImpactFields.length > 0 || claimItemTouched)) {
        // Kapalı (iptal / feragat / tahsil) kalem kalem ucundan da değiştirilemez: "onaya gönder" yönlendirmesi
        // yanıltıcı olurdu. Kaleme ulaşacak her Due değişikliği (yüksek ya da düşük etkili) yazımdan önce reddedilir.
        throw new DueBoundClaimItemClosedException(claimItem.id, claimItem.status);
      }
      if (claimItem && plan.highImpactFields.length > 0) {
        throw new DueChangeRequiresClaimItemApprovalException(claimItem.id, plan.highImpactFields);
      }
      if (claimItem && claimItemTouched) {
        // İkinci kat: kalem yaşam döngüsü sözleşmesi (kapalı kalem yukarıda zaten reddedildi).
        assertClaimItemLifecycleMutation(claimItem.status, plan.claimItemPatch);
        if (await this.hasPendingClaimItemApproval(tx, tenantId, claimItem.id)) {
          throw new DueEditBlockedByPendingClaimItemApprovalException(claimItem.id);
        }
      }

      // Kaleme ULAŞMAYAN ama Due satırından okuyan mali / hukuki çıktıyı değiştiren alanlar (owner kararı 19.11.2026):
      // doğrudan istekte hiçbir şey yazılmaz, değişikliğin tamamı mevcut onaya talep olur.
      const effectiveFields = planDueOnlyEffectiveChange({
        due,
        claimItem,
        request: data,
        normalizedInterest: normalizedInterest.persisted,
      });
      if (effectiveFields.length > 0 && !approved) {
        return this.requestDueUpdateApprovalInTx(tx, tenantId, caseId, due, data, effectiveFields, actorUserId);
      }

      const updatedDue = await tx.due.update({
        where: { id: dueId },
        data: {
          type: data.type as any,
          description: data.description,
          amount: data.amount,
          dueDate: data.dueDate ? new Date(data.dueDate) : undefined,
          currency: data.currency,
          ...normalizedInterest.persisted,
          interestStartDate: normalizedInterest.clearsInterestDates ? null : data.interestStartDate ? new Date(data.interestStartDate) : undefined,
          interestEndDate: normalizedInterest.clearsInterestDates ? null : data.interestEndDate ? new Date(data.interestEndDate) : undefined,
          sourceDocumentNo: data.sourceDocumentNo,
          hasKdv: data.hasKdv,
          kdvRate: data.kdvRate,
          isFinalized: data.isFinalized,
          finalizationDate: data.finalizationDate ? new Date(data.finalizationDate) : undefined,
          finalizationNote: data.finalizationNote,
          sortOrder: data.sortOrder,
          isPrimary: data.isPrimary,
        },
      });

      if (claimItem && claimItemTouched) {
        await this.syncLowImpactClaimItemFieldsFromDue(
          tx,
          tenantId,
          caseId,
          dueId,
          claimItem,
          plan.claimItemPatch,
          actorUserId,
        );
      }

      return updatedDue;
    }
  }

  /**
   * Due güncelleme TALEBİ: mevcut "yüksek etkili kalem değişikliği" onayına (aynı işlem kodu, hedef dosya) kayıt açar;
   * Due satırı DEĞİŞMEZ. Bir Due için aynı anda tek bekleyen güncelleme talebi olabilir: aynı içerik mevcut talebi
   * döner, farklı içerik reddedilir.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - CaseService.updateDueCoreInTx() → PATCH /cases/:id/dues/:dueId (kaleme ulaşmayan etkili alan değişikliği)
   * </remarks>
   */
  private async requestDueUpdateApprovalInTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    caseId: string,
    due: Parameters<typeof caseDueStateDigest>[0] & { id: string },
    data: UpdateDueDto,
    effectiveFields: readonly string[],
    actorUserId: string,
  ): Promise<CaseDueChangeRequestResult> {
    const officeApproval = this.requireDueChangeApproval();
    const intent = buildCaseDueUpdateIntent({ caseId, dueId: due.id, request: data, effectiveFields, due });
    const idempotencyKey = caseDueUpdateIdempotencyKey(due.id);
    const existing = await tx.officeApprovalRequest.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
    if (
      existing?.status === "PENDING_APPROVAL" &&
      caseDueUpdateComparable(existing.savedIntent as unknown as CaseDueUpdateSavedIntent) !== caseDueUpdateComparable(intent)
    ) {
      throw new DueChangePendingConflictException(due.id);
    }
    const request = await officeApproval.createPendingRequestInTransaction(
      {
        tenantId,
        actionCode: CLAIM_ITEM_HIGH_IMPACT_ACTION_CODE,
        targetType: CLAIM_ITEM_CASE_TARGET_TYPE,
        targetRef: caseId,
        requesterUserId: actorUserId,
        savedIntent: intent,
        idempotencyKey,
        reason: intent.reason,
      },
      tx,
    );
    return {
      applied: false as const,
      approvalRequired: true as const,
      approvalRequestId: request.id,
      status: request.status,
      fields: [...effectiveFields],
      message: CASE_DUE_UPDATE_REQUESTED_MESSAGE,
    };
  }

  /**
   * Due değişikliği onayı için onay altyapısı; yoksa kapalı-hata (talep açılmaz, hiçbir kayıt değişmez).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - CaseService.requestDueUpdateApprovalInTx() / deleteDue() → Due güncelleme / silme talebi
   * </remarks>
   */
  private requireDueChangeApproval(): OfficeApprovalService {
    if (!this.officeApproval) {
      throw new ConflictException({
        code: "DUE_CHANGE_APPROVAL_UNAVAILABLE",
        message: "Dosya kalemi onayı bu ortamda işlenemiyor; talep açılmadı ve hiçbir kayıt değiştirilmedi.",
      });
    }
    return this.officeApproval;
  }

  /**
   * ONAY YÜRÜTMESİ — kayıtlı niyetin işlemine göre onaylanan Due talebini uygular (ekleme / güncelleme / silme).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - CaseDueApprovalHandlerService → OfficeApprovalDomainSyncService (CLAIM_ITEM_HIGH_IMPACT_CHANGE, niyet
   *   CASE_DUE_CHANGE_V1) → POST /office-approvals/:id/approve
   * </remarks>
   */
  async applyApprovedDueChangeInTx(tx: Prisma.TransactionClient, req: ApprovedDueChangeRequest): Promise<void> {
    switch (caseDueChangeOperation(req.savedIntent)) {
      case CASE_DUE_UPDATE_OPERATION:
        return this.applyApprovedDueUpdateInTx(tx, req);
      case CASE_DUE_DELETE_OPERATION:
        return this.applyApprovedDueDeleteInTx(tx, req);
      default:
        await this.applyApprovedDueCreateInTx(tx, req);
    }
  }

  /**
   * ONAY YÜRÜTMESİ — onaylanan Due silme talebi (bağlı kalemi olmayan Due). Dosya kilidi → Due satırı kilidi → durum
   * özeti doğrulaması → hâlâ bağlı kalemsizse silinir. Talepten sonra Due değiştiyse / silindiyse ya da artık bağlı
   * kalemi varsa uygulanmaz.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - CaseService.applyApprovedDueChangeInTx() → onay yürütme işleyicisi (niyet işlemi DUE_DELETE)
   * </remarks>
   */
  private async applyApprovedDueDeleteInTx(tx: Prisma.TransactionClient, req: ApprovedDueChangeRequest): Promise<void> {
    const intent = readCaseDueDeleteIntent(req);
    await this.lockApprovedDueChangeCaseInTx(tx, req.tenantId, intent.caseId);
    await assertCaseRecordRemovable(tx, { tenantId: req.tenantId, actorUserId: req.approverUserId, caseId: intent.caseId, instead: DUE_DELETE_INSTEAD });
    await tx.$queryRaw`SELECT "id" FROM "Due" WHERE "id" = ${intent.dueId} AND "caseId" = ${intent.caseId} FOR UPDATE`;
    const due = await tx.due.findFirst({ where: { id: intent.dueId, caseId: intent.caseId } });
    if (!due || caseDueStateDigest(due) !== intent.stateDigest) throw new DueChangeStaleException(intent.dueId);
    const claimItem = await this.findLockedDueSyncClaimItem(tx, req.tenantId, intent.caseId, intent.dueId);
    if (claimItem || mapDueTypeToClaimItemType(due.type as DueType) !== null) throw new DueChangeStaleException(intent.dueId);

    await tx.due.delete({ where: { id: intent.dueId } });
    await this.auditService.logInTransaction(tx, {
      tenantId: req.tenantId,
      action: "CASE_DUE_DELETE_APPROVED_APPLIED",
      entityType: "CASE",
      entityId: intent.caseId,
      userId: req.approverUserId ?? undefined,
      actorType: "USER",
      metadata: { approvalRequestId: req.id, requesterUserId: req.requesterUserId, dueId: intent.dueId, before: intent.before },
      description: "Onaylanan dosya kalemi silme talebi uygulandı",
    });
  }

  private normalizeDueInterestForWrite(
    input: Record<string, any>,
    actorUserId?: string,
    current?: DueForClaimItemSync,
  ): {
    persisted: {
      interestTypeCode?: InterestTypeCode | null;
      interestType?: PrismaInterestType | null;
      interestRate?: number | null;
      accruesInterest?: boolean;
    };
    /** Nafaka satırı faizsiz kaydedilirken satırdaki faiz günleri de kalkar. */
    clearsInterestDates?: boolean;
    bridge: Partial<DueForClaimItemSync>;
  } {
    const hasInterestWrite = [
      'interestTypeCode',
      'interestType',
      'interestRate',
      'interestAccrualStatus',
      'noInterestReason',
    ].some((key) => Object.prototype.hasOwnProperty.call(input, key));
    if (!hasInterestWrite) return { persisted: {}, bridge: {} };

    if (
      input.interestAccrualStatus !== undefined &&
      input.interestAccrualStatus !== InterestAccrualStatus.UNKNOWN &&
      input.interestAccrualStatus !== InterestAccrualStatus.NO_INTEREST
    ) {
      throw new BadRequestException('Due write boundary ACCRUES veya başlangıç provenance uyduramaz.');
    }

    const richExplicit = Object.prototype.hasOwnProperty.call(input, 'interestTypeCode');
    const legacyExplicit = Object.prototype.hasOwnProperty.call(input, 'interestType');
    const normalized = normalizeInterestWriteIntent({
      interestTypeCode: richExplicit ? input.interestTypeCode : current?.interestTypeCode,
      legacyInterestType: legacyExplicit
        ? input.interestType
        : richExplicit
          ? undefined
          : current?.interestType,
      interestRate: input.interestAccrualStatus === InterestAccrualStatus.NO_INTEREST && !Object.prototype.hasOwnProperty.call(input, 'interestRate')
        ? null
        : Object.prototype.hasOwnProperty.call(input, 'interestRate')
          ? input.interestRate
        : current?.interestRate == null
          ? current?.interestRate
          : Number(current.interestRate),
      explicitNoInterest: input.interestAccrualStatus === InterestAccrualStatus.NO_INTEREST,
      noInterestReason: input.noInterestReason,
    });

    // Nafaka satırının alacak kalemi yoktur: "faiz işlemez" beyanı satırın kendisinde tutulur (faiz istenip istenmediği düşmesin)
    const ownsInterestStatus = (input.type ?? current?.type) === DueType.NAFAKA;
    if (normalized.mode === 'OMITTED') {
      return { persisted: ownsInterestStatus && input.interestAccrualStatus === InterestAccrualStatus.UNKNOWN ? { accruesInterest: true } : {}, bridge: {} };
    }
    const declined = normalized.mode === 'NO_INTEREST';
    if (ownsInterestStatus && declined && (input.interestStartDate || input.interestEndDate)) {
      throw new BadRequestException('Faiz istenmeyen nafaka satırına faiz tarihi yazılamaz.');
    }

    if (normalized.mode === 'NO_INTEREST' && !actorUserId) {
      throw new BadRequestException('NO_INTEREST aktörü authenticated server context üzerinden zorunludur.');
    }

    const normalizedData = interestWriteData(normalized);
    const now = new Date();
    const bridge: Partial<DueForClaimItemSync> = {
      interestTypeCode: normalizedData.interestTypeCode,
      interestType: normalizedData.interestType,
      interestRate: normalizedData.interestRate,
      interestAccrualStatus:
        normalized.mode === 'NO_INTEREST'
          ? InterestAccrualStatus.NO_INTEREST
          : InterestAccrualStatus.UNKNOWN,
      noInterestReason: normalized.mode === 'NO_INTEREST' ? normalized.noInterestReason : null,
      noInterestConfirmedById: normalized.mode === 'NO_INTEREST' ? actorUserId : null,
      noInterestConfirmedAt: normalized.mode === 'NO_INTEREST' ? now : null,
    };
    return {
      persisted: {
        interestTypeCode: normalizedData.interestTypeCode,
        interestType: normalizedData.interestType as PrismaInterestType | null,
        interestRate: normalizedData.interestRate,
        ...(ownsInterestStatus ? { accruesInterest: !declined } : {}),
      },
      clearsInterestDates: ownsInterestStatus && declined,
      bridge,
    };
  }

  /**
   * Alacak kalemi sil.
   *
   * Owner kararı 18.11.2026 (K1 / K2 / K3): yetki `assertDueWriteAuthorityInTx` ile kilit altında; bağlı ETKİN
   * kanonik kalemin iptalini gerektiren silme isteği yazımdan önce 409 ile reddedilir (iptal kalem ucunda, iki kişi
   * onayıyla yapılır). Due yolu kalemi iptal ETMEZ.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - CaseController.deleteDue() → DELETE /cases/:id/dues/:dueId (dosya açıldıktan sonra alacak kalemi silme)
   * </remarks>
   */
  async deleteDue(tenantId: string, caseId: string, dueId: string, actorUserId: string) {
    return this.prisma.$transaction(async (tx) => {
      // K3: dosya kapsamı + mali yazma yetkisi, kilit altında ve ilk yazımdan önce.
      await this.assertDueWriteAuthorityInTx(tx, tenantId, caseId, actorUserId);

      await tx.$queryRaw`SELECT "id" FROM "Due" WHERE "id" = ${dueId} AND "caseId" = ${caseId} FOR UPDATE`;
      const due = await tx.due.findFirst({
        where: { id: dueId, caseId },
      });
      if (!due) throw new NotFoundException("Alacak kalemi bulunamadı");
      await assertCaseRecordRemovable(tx, { tenantId, actorUserId, caseId, instead: DUE_DELETE_INSTEAD });

      const claimItem = await this.findLockedDueSyncClaimItem(tx, tenantId, caseId, dueId);
      if (!claimItem && mapDueTypeToClaimItemType(due.type as DueType) !== null) {
        throw new ClaimItemSourceIntegrityException(
          "DUE_BRIDGE_MARKER_MISSING",
          "Mapped Due has no live ClaimItem source marker; lifecycle sync is fail-closed.",
        );
      }
      if (claimItem) {
        // K1 / K2: ETKİN kanonik kalemin iptali yüksek etkilidir → yalnız kalem ucu + iki kişi onayı; Due silme
        // isteği yazımdan önce reddedilir. Kalem zaten iptal edilmişse kaleme dokunulmadan yalnız Due silinir;
        // feragat / tahsil durumundaki kalemde mevcut yaşam döngüsü reddi (409) aynen korunur.
        if (claimItem.status === "ACTIVE") {
          throw new DueDeleteRequiresClaimItemCancelException(claimItem.id);
        }
        assertClaimItemLifecycleMutation(claimItem.status, { status: "CANCELLED" });
      } else {
        // Bağlı kalemi OLMAYAN Due (kanonik kalem üretmeyen tür): satır Due'dan okuyan çıktılarda (UYAP XML, hesap)
        // tek başına yer alır; silinmesi mevcut onaya talep olur (owner kararı 19.11.2026). Due satırı yerinde kalır.
        const intent = buildCaseDueDeleteIntent({ caseId, dueId, due });
        const request = await this.requireDueChangeApproval().createPendingRequestInTransaction(
          {
            tenantId,
            actionCode: CLAIM_ITEM_HIGH_IMPACT_ACTION_CODE,
            targetType: CLAIM_ITEM_CASE_TARGET_TYPE,
            targetRef: caseId,
            requesterUserId: actorUserId,
            savedIntent: intent,
            idempotencyKey: caseDueDeleteIdempotencyKey(dueId),
            reason: intent.reason,
          },
          tx,
        );
        return {
          applied: false as const,
          approvalRequired: true as const,
          approvalRequestId: request.id,
          status: request.status,
          message: CASE_DUE_DELETE_REQUESTED_MESSAGE,
        };
      }

      await tx.due.delete({ where: { id: dueId } });
      return { success: true };
    });
  }

  // ==================== TAHSİLATLAR (COLLECTIONS) ====================

  /**
   * Dosyanın tahsilatlarını getir.
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CaseController.getCaseCollections() → GET /cases/:id/collections (dosya detayından tahsilat listesi ve muhasebe/disposition görünürlüğü)
  /// </remarks>
  async getCaseCollections(tenantId: string, caseId: string, actorUserId?: string) {
    const caseExists = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
    });
    if (!caseExists) throw new NotFoundException("Dosya bulunamadı");

    const withRates = await readsPaymentRates(this.prisma, ["collectionId", "debtAmount", "debtCurrency", "allocatedAmount", "remainderAmount", "rateType", "rate", "rateDate", "rateSource", "rateBasis", "noRateOnPaymentDay", "reversedAt"]);
    const collections = await this.prisma.collection.findMany({
      where: { caseId, tenantId },
      orderBy: [{ date: "desc" }, { id: "desc" }],
      include: {
        case: { select: { id: true, fileNumber: true } },
        // K3-L: mahsup durumu — liste "mahsubu bekliyor" işaretini buradan gösterir (toplama girmez)
        allocationHold: { select: { status: true, holdReason: true, metadata: true } },
        // S7-A: döviz alacağına sayılan TL tahsilatın kuru
        // Kur kaydını okuyamayan rolde ödeme satırı yine döner
        ...(!withRates ? {} : { fxConversion: {
          select: {
            debtAmount: true, debtCurrency: true, allocatedAmount: true, remainderAmount: true, rateType: true, rate: true, rateDate: true, rateSource: true, rateBasis: true,
            noRateOnPaymentDay: true, reversedAt: true,
          },
        } }),
        // S32-A: iptal edilmiş tahsilat bir kez yeniden kaydedilir; ekran düğmeyi buna göre gösterir
        replacedBy: { select: { id: true } },
      },
    });

    if (collections.length === 0) return collections;
    // Soru 17 (B): tahsilatın kendisi borçlunun ödemesidir; müvekkile dağıtım durumu ise müvekkil mali verisidir.
    const financeHidden = await isClientFinanceHidden(this.prisma, tenantId, actorUserId, { cases: { id: caseId } });

    const caseDebtorIds = Array.from(
      new Set(collections.map((collection) => collection.caseDebtorId).filter(Boolean) as string[]),
    );
    const caseDebtors = caseDebtorIds.length === 0
      ? []
      : await this.prisma.caseDebtor.findMany({
          where: {
            id: { in: caseDebtorIds },
            caseId,
            case: { tenantId },
          },
          select: {
            id: true,
            lifecycleStatus: true,
            role: true,
            debtor: {
              select: {
                id: true,
                name: true,
                identityNo: true,
                type: true,
              },
            },
          },
        });
    const caseDebtorById = new Map(caseDebtors.map((caseDebtor) => [caseDebtor.id, caseDebtor]));

    const dispositions = financeHidden ? [] : await this.prisma.collectionDisposition.findMany({
      where: {
        tenantId,
        caseId,
        collectionId: { in: collections.map((collection) => collection.id) },
      },
      select: {
        collectionId: true,
        status: true,
        postedAt: true,
        manualReversalRequiredAt: true,
        manualReversalReason: true,
      },
    });

    const dispositionByCollectionId = new Map(
      dispositions.map((disposition) => [disposition.collectionId, disposition]),
    );

    return collections.map((collection) => {
      const disposition = dispositionByCollectionId.get(collection.id);
      const caseDebtor = collection.caseDebtorId
        ? caseDebtorById.get(collection.caseDebtorId)
        : undefined;
      const debtorFinancialBinding = caseDebtor
        ? {
            caseDebtorId: caseDebtor.id,
            lifecycleStatus: caseDebtor.lifecycleStatus,
            role: caseDebtor.role,
            debtor: {
              id: caseDebtor.debtor.id,
              displayName: caseDebtor.debtor.name,
              identityNo: caseDebtor.debtor.identityNo,
              type: caseDebtor.debtor.type,
            },
          }
        : undefined;
      const hold = collection.allocationHold;
      const base = {
        ...collection,
        ...(hold ? { allocationHold: { status: hold.status, holdReason: hold.holdReason, ...(hold.status === "HELD" && (isPaymentRatePending(hold) || (convertedDebtOf(caseExists) !== null && collection.currency === caseExists.currency)) ? { ratePending: true } : {}) } } : {}),
        ...(debtorFinancialBinding ? { debtorFinancialBinding } : {}),
        // Dağıtılmamış gibi görünmesin: dosyanın her tahsilatında aynı yazılır, dağıtımın varlığını söylemez.
        ...(financeHidden ? { accountingDispositionHidden: true } : {}),
      };

      if (!disposition) return base;

      return {
        ...base,
        accountingDispositionStatus: disposition.status,
        accountingPostedAt: disposition.postedAt,
        manualReversalRequiredAt: disposition.manualReversalRequiredAt,
        manualReversalReason: disposition.manualReversalReason,
      };
    });
  }

  /**
   * Tahsilat ekle
   */
  async createCollection(
    tenantId: string,
    caseId: string,
    data: {
      // P0-1: idempotencyKey zorunlu — client (FE) form/işlem başına stabil key üretir.
      idempotencyKey: string;
      caseDebtorId?: string;
      amount: number;
      currency?: string;
      type: string;
      channel: string;
      date: string;
      valueDate?: string;
      description?: string;
      receiptNo?: string;
      bankName?: string;
      accountNo?: string;
      notes?: string;
      payerName?: string;
      forwardingOfficeName?: string;
      confirmedNotSecurityDeposit?: boolean; // soru 25-A
      debtDesignation?: DebtDesignation; // S22-A (TBK 101)
    },
    userId?: string,
    correlationId?: string,
  ) {
    // K3-L Faz 1e: bu uç class-validator'dan geçmez (satır içi gövde tipi) → kaynak kimliği metinleri elle doğrulanır;
    // boşsa anahtar YAZILMAZ (parmak izi koşullu anahtar kuralı).
    const payerName = normalizeSourceIdentityText(data.payerName, 'payerName');
    const forwardingOfficeName = normalizeSourceIdentityText(data.forwardingOfficeName, 'forwardingOfficeName');
    // G3d: kanonik yola delege — closed/duplicate guard + PAYMENT_RECEIVED event +
    // G3a ledger + CollectionAllocation tek otoritede (collection.service.create).
    const args = [
      tenantId,
      {
        caseId,
        idempotencyKey: data.idempotencyKey,
        caseDebtorId: data.caseDebtorId,
        amount: data.amount,
        currency: data.currency,
        type: data.type as any,
        channel: data.channel as any,
        date: data.date,
        valueDate: data.valueDate,
        description: data.description,
        receiptNo: data.receiptNo,
        bankName: data.bankName,
        accountNo: data.accountNo,
        notes: data.notes,
        ...(payerName ? { payerName } : {}),
        ...(forwardingOfficeName ? { forwardingOfficeName } : {}),
        ...(data.confirmedNotSecurityDeposit === true ? { confirmedNotSecurityDeposit: true } : {}),
        ...(data.debtDesignation ? { debtDesignation: data.debtDesignation } : {}),
      } as any,
      userId,
    ] as const;
    return this.collectionService.create(...args, {
      correlationId,
      producer: 'CASE_COLLECTION_COMPATIBILITY_API',
      actor: { type: 'HUMAN', userId },
    });
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CaseController.updateCollection() → PATCH /cases/:id/collections/:collectionId (dosya detayından tahsilat metadata güncelleme)
  /// </remarks>
  async updateCollection(
    tenantId: string,
    caseId: string,
    collectionId: string,
    { confirmedNotSecurityDeposit, ...data }: {
      amount?: number;
      type?: string;
      channel?: string;
      date?: string;
      valueDate?: string;
      description?: string;
      receiptNo?: string;
      bankName?: string;
      notes?: string;
      status?: string;
      currency?: string;
      paymentDate?: string;
      collectionDate?: string;
      confirmedNotSecurityDeposit?: boolean; // soru 25-A
    },
    actorUserId?: string,
    correlationId?: string,
  ) {
    const trace = createCollectionMutationTrace(correlationId);
    return this.prisma.$transaction(async (tx) => {
      await assertClientFinanceVisibleInTx(tx, tenantId, actorUserId, { cases: { id: caseId } }); // Soru 17 (B): kapıdan sonra geri alınan izin burada görülür
      const collection = await tx.collection.findFirst({
        where: { id: collectionId, caseId, tenantId },
      });
      if (!collection) throw new NotFoundException("Tahsilat bulunamadı");

      assertCollectionPublicUpdateAllowed(String(collection.status), data as Record<string, unknown>);
      const updateData = pickDefinedCollectionUpdateData(
        data as Record<string, unknown>,
        collection.status === COLLECTION_STATUS_PENDING
          ? ["amount", "type", "channel", "date", "valueDate", "description", "receiptNo", "bankName", "notes"]
          : COLLECTION_METADATA_UPDATE_FIELDS,
        ["date", "valueDate"],
      );
      assertReceiptOfDesignationKept(collection, updateData);
      const changedFields = changedCollectionFields(collection as unknown as Record<string, unknown>, updateData);
      if (changedFields.length === 0) return collection;
      assertUpdateNotSecurityDeposit(changedFields, updateData, confirmedNotSecurityDeposit);

      const updated = await tx.collection.update({
        where: { id: collectionId },
        data: Object.fromEntries(changedFields.map((field) => [field, updateData[field]])),
      });
      await logCollectionMutationInTransaction(this.auditService, tx, {
        tenantId,
        collectionId,
        action: COLLECTION_AUDIT_ACTION.UPDATE,
        trace,
        evidence: {
          caseId,
          status: String(updated.status),
          actor: { type: 'HUMAN', ...(actorUserId ? { userId: actorUserId } : {}) },
          changedFields,
        },
      });
      return updated;
    });
  }

  /**
   * S32-A: iptal edilmiş tahsilatın yeniden kaydı.
   *
   * <remarks>Çağrıldığı yerler: CaseController.reenterCollection() → POST /cases/:id/collections/:collectionId/reentry.</remarks>
   */
  async reenterCollection(tenantId: string, input: Parameters<CollectionService['reenterCancelled']>[1], actorUserId: string, correlationId?: string) {
    return this.collectionService.reenterCancelled(tenantId, input, actorUserId, correlationId);
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CaseController.cancelCollection() → POST /cases/:id/collections/:collectionId/cancel (dosya detayından tahsilat iptali; route caseId + tenant guard)
  /// </remarks>
  async cancelCollection(
    tenantId: string,
    caseId: string,
    collectionId: string,
    actorUserId: string,
    reason?: string,
    correlationId?: string,
  ) {
    const collection = await this.prisma.collection.findFirst({
      where: { id: collectionId, caseId, tenantId },
      select: { id: true },
    });
    if (!collection) throw new NotFoundException("Tahsilat bulunamadı");

    // OWN-29-B: confirmed/posted tahsilat iptali doğrudan mutasyon değil, K4 onay talebidir.
    const cancelDto = {
      cancelReason: reason || "",
    };
    return correlationId
      ? this.collectionService.requestCancel(tenantId, collectionId, cancelDto, actorUserId, caseId, { correlationId })
      : this.collectionService.requestCancel(tenantId, collectionId, cancelDto, actorUserId, caseId);
  }

  /**
   * K3-L (owner GO 2026-09-29) — bekletilen mahsubun tamamlanması: hesabına ödeme yapılan borçlu girilir; mahsup ve
   * bekletme durumu tek transaction'da (CollectionService.completeHeldAllocation). Yetki ön kararı controller'da
   * (RECORD_COLLECTION L2 kapısı), yetkili karar transaction içinde yeniden verilir.
   *
   * <remarks>
   * Cagrildigi yerler:
   * - CaseController.completeCollectionAllocation() → POST /cases/:id/collections/:collectionId/allocation/complete
   * </remarks>
   */
  async completeCollectionAllocation(
    tenantId: string,
    caseId: string,
    collectionId: string,
    input: { caseDebtorId?: string | null; paymentRate?: unknown; authorizationBasis: ReceiptAuthorizationBasis },
    actorUserId: string,
    correlationId?: string,
  ) {
    const collection = await this.prisma.collection.findFirst({
      where: { id: collectionId, caseId, tenantId },
      select: { id: true },
    });
    if (!collection) throw new NotFoundException("Tahsilat bulunamadı");
    return this.collectionService.completeHeldAllocation(
      tenantId,
      { caseId, collectionId, caseDebtorId: input.caseDebtorId, paymentRate: input.paymentRate, authorizationBasis: input.authorizationBasis },
      actorUserId,
      correlationId ? { correlationId } : {},
    );
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CaseController.deleteCollection() → DELETE /cases/:id/collections/:collectionId (dosya detayından fiziksel tahsilat silme isteği; TM3-S1 hard-delete kapalı)
  /// </remarks>
  async deleteCollection(tenantId: string, caseId: string, collectionId: string) {
    const collection = await this.prisma.collection.findFirst({
      where: { id: collectionId, caseId, tenantId },
    });
    if (!collection) throw new NotFoundException("Tahsilat bulunamadı");

    if (collection.status !== COLLECTION_STATUS_PENDING) {
      throw collectionRequiresReversal(COLLECTION_REQUIRES_REVERSAL_DELETE_MESSAGE);
    }

    throw collectionDeleteDisabled();
  }

  /**
   * Dosya finans özeti. `balance` bugünkü kalan borçtur ve borç raporuyla aynı hesaptan okunur; kayıtlı borçlar eksi tahsilat
   * DEĞİLDİR. Hesap durduysa ya da tahsilat ayrımı doğrulanamıyorsa (soru 19-A) null, nedeni `unavailableReason`dur.
   *
   * <remarks>Çağrıldığı yerler: CaseController.getCaseFinanceSummary() → GET /cases/:id/finance-summary</remarks>
   */
  async getCaseFinanceSummary(tenantId: string, caseId: string) {
    const caseExists = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
      select: { id: true, currency: true },
    });
    if (!caseExists) throw new NotFoundException("Dosya bulunamadı");

    const [rawDues, dueOverlayItems, confirmedCollections, allocationHold] = await Promise.all([
      this.prisma.due.findMany({ where: { caseId } }),
      this.prisma.claimItem.findMany({ where: { caseId, tenantId }, select: DUE_OVERLAY_CLAIM_ITEM_SELECT }),
      this.prisma.collection.findMany({ where: { caseId, tenantId, status: "CONFIRMED" }, include: { ledgerEntries: DEBT_SIDE_LEDGER } }),
      readActiveAllocationHoldSummary(this.prisma, tenantId, caseId),
    ]);
    // Onaylı değer bağlı kanonik kalemden okunur (owner 19.11.2026); iptal / feragat edilmiş kalemin Due'su toplanmaz.
    const dues = overlayDuesWithCanonicalItems(rawDues, dueOverlayItems, { caseId }).dues;
    // K3-L: mahsubu bekletilen tahsilat bakiyeden DÜŞÜLMEZ; ayrı gösterilir.
    // Toplamlar yalnız dosyanın para birimindedir; öteki para birimleri ayrı satırda durur, birbirine eklenmez.
    const currency = caseExists.currency || "TRY";
    const collections = confirmedCollections.filter((c) => !allocationHold.collectionIds.has(c.id)).map((c) => ({ ...c, ...debtSideAmount(c, currency) }));
    const inCurrency = <T extends { currency: string | null }>(rows: T[], code: string) => rows.filter((row) => (row.currency || currency) === code);
    const sum = (rows: Array<{ amount: unknown }>) => rows.reduce((total, row) => total + Number(row.amount), 0);
    const otherCurrencyTotals = [...new Set([...dues, ...collections].map((row) => row.currency || currency))]
      .filter((code) => code !== currency)
      .sort()
      .map((code) => ({ currency: code, totalDues: sum(inCurrency(dues, code)), totalCollections: sum(inCurrency(collections, code)) }));
    const caseDues = inCurrency(dues, currency);
    const caseCollections = inCurrency(collections, currency);
    const totalDues = sum(caseDues);
    const totalCollections = sum(caseCollections);

    // Group dues by type
    const duesByType = caseDues.reduce((acc, d) => {
      const existing = acc.find((x) => x.type === d.type);
      if (existing) {
        existing.amount += Number(d.amount);
        existing.count += 1;
      } else {
        acc.push({ type: d.type, amount: Number(d.amount), count: 1 });
      }
      return acc;
    }, [] as Array<{ type: string; amount: number; count: number }>);

    // Group collections by channel
    const collectionsByChannel = caseCollections.reduce((acc, c) => {
      const existing = acc.find((x) => x.channel === c.channel);
      if (existing) {
        existing.amount += Number(c.amount);
        existing.count += 1;
      } else {
        acc.push({ channel: c.channel, amount: Number(c.amount), count: 1 });
      }
      return acc;
    }, [] as Array<{ channel: string; amount: number; count: number }>);

    const { interest, others } = await readCaseDebt(this.canonicalCaseBalance, tenantId, caseId, currency, turkeyToday());
    const verified = await this.collectionService.allocationVerified(tenantId, caseId);
    const unavailableReason = debtUnavailableReason(interest) ?? (verified ? undefined : UNVERIFIED_SPLIT_REASON);

    return {
      caseId,
      currency,
      totalDues,
      totalCollections,
      mahsubuBekleyenTahsilat: allocationHold.amount,
      ...(allocationHold.count > 0 ? { mahsubuBekleyenTutarlar: heldTotalsByCurrency(allocationHold.holds) } : {}),
      balance: verified && interest.available ? interest.totals?.remainingDebt ?? null : null,
      ...(unavailableReason ? { unavailableReason } : {}),
      otherCurrencies: verified ? others : others.map((row) => ({ ...row, remainingDebt: null, reason: row.reason ?? UNVERIFIED_SPLIT_REASON })),
      otherCurrencyTotals,
      duesByType,
      collectionsByChannel,
    };
  }

  /**
   * Hesap özeti - TEK KAYNAK PRENSİBİ
   * 
   * Tüm hesaplamalar backend engine'lerden gelir:
   * - Faiz: interest-engine
   * - Masraf/harç: fee-engine
   * - Vekalet ücreti: fee-engine/attorney-fee
   * 
   * UI'da hesaplama YAPILMAZ. Faiz, toplam ve kalan borç alanları motor hesabından (`motorHesabi`) yazılır; motor
   * durduysa tutar null, nedeni `hesaplanamamaNedeni`dir.
   * 
   * <remarks>
   * Çağrıldığı yerler:
   * - CaseController.getCalculationSummary() → GET /cases/:id/calculation-summary (case detay hesap özeti)
   * </remarks>
   *
   * @see ARCHITECTURE.md - Source of Truth Matrix
   */
  async getCalculationSummary(tenantId: string, caseId: string, calculationDate: string) {
    const { tarifeGirdisi, ...stored } = await this.getLegacyCalculationSummary(tenantId, caseId, calculationDate);
    const engine = engineFieldsOf(stored, stored.motorHesabi);
    // Orana bağlı harç ve vekâlet ücretinin matrahı motorun takip tutarıdır (işlemiş faiz dahil, takipten sonraki faiz hariç)
    // Alacak TL değilse TL tarifesinin oranı uygulanmaz: o satırlar null kalır.
    const takipMiktari = stored.paraBirimiDurumu.alanlar.pesinHarc.durum === 'GECERLI' ? engine.takipTutari : null;
    const { tahsilHarci: _tahsilHarci, ...costs } = this.enforcementCostFields(tarifeGirdisi, takipMiktari, engine.asilAlacak);
    return { ...stored, ...engine, ...costs };
  }

  /**
   * Hesap özetinin tarife satırları. Hesaplanamayan satır null'dır; nedeni `tarifeDurumu.nedenler`dedir.
   *
   * <remarks>Çağrıldığı yerler: getCalculationSummary(), getLegacyCalculationSummary()</remarks>
   */
  private enforcementCostFields(input: EnforcementCostInput, takipMiktari: number | null, asilAlacak: number) {
    const costs: EnforcementCosts = this.feeEngine?.enforcementCosts({ ...input, takipMiktari, asilAlacak }) ?? {
      basvurmaHarci: null, vekaletHarci: null, pesinHarc: null, dosyaGideri: null, tebligatGideri: null, vekaletPulu: null,
      icraMasraflari: null, vekaletUcreti: null, attorneyFee: null, tahsilHarci: null,
      nedenler: ['Tarife okunamadı; harç, masraf ve vekâlet ücreti hesaplanamadı.'],
    };
    const { attorneyFee, nedenler, tahsilHarci, ...lines } = costs;
    return {
      ...lines,
      pesinHarcDahilTahsilHarci: tahsilHarci?.tutar ?? null,
      pesinHarcHaricTahsilHarci: tahsilHarci?.pesinHarcDusulmus ?? null,
      tahsilHarci,
      tarifeDurumu: {
        nedenler,
        vekaletUcreti: attorneyFee?.hesaplandi
          ? { aciklama: attorneyFee.aciklama, kaynak: attorneyFee.tarife.kaynak, odemeSuresindeTutar: attorneyFee.odemeSuresindeTutar }
          : null,
      },
    };
  }

  /**
   * Hesap özetinin motora bağlanmadan önceki tutarları (faizsiz, tarife tahminleri toplama dahil). Yalnız eski hesabı
   * motorla karşılaştıran tanı araçları okur; kullanıcıya gösterilmez.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - CaseService.getCalculationSummary() → motora bağlanmadan önceki girdi
   * - BalanceDisplayShadowDiffService.compare() → gölge karşılaştırma raporunun legacy tarafı
   * - scripts/adr014-rep-02-local-execution.ts (observeCase) → yerel ADR-014 kanıt betiği
   * </remarks>
   */
  async getLegacyCalculationSummary(tenantId: string, caseId: string, calculationDate: string) {
    // 1. Case verilerini al
    const caseData = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
      include: {
        dues: true,
        collections: { where: { status: { not: 'CANCELLED' } }, include: { ledgerEntries: DEBT_SIDE_LEDGER } },
        debtors: { include: { debtor: true } },
        formType: true,
        // K3-L: kesin çek tazminatı YALNIZ kalem kaydından; tahmin yalnız doğrulanmış çek kaydından.
        // K3-L KP-3 / TK-7: talep edilmiş işlemiş faiz kalemleri aynı okumayla gelir (aşağıda türe göre ayrılır).
        claimItems: {
          where: { itemType: { in: ['CHECK_PENALTY', 'EXPENSE', ...INTEREST_CLAIM_ITEM_TYPES] }, status: { not: 'CANCELLED' } },
        },
        caseInstruments: {
          where: { instrumentType: 'CEK' },
          select: { amount: true, currency: true, isBounced: true, bounceDate: true },
        },
      },
    });

    if (!caseData) {
      throw new NotFoundException('Dosya bulunamadı');
    }

    // K3-L KP-11: dosyada takip tarihi yoksa gösterim yedeği Türkiye takvimine göre bugün (UTC günü değil)
    const takipTarihi = filingDayOf(caseData.caseDate) || turkeyToday();
    const hesapTarihi = calculationDate;

    // 2. Asıl alacak ve kalem türü belirleme
    // Onaylı değer bağlı kanonik kalemden okunur (owner 19.11.2026): kalem ekranından onaylanan tutar / para birimi
    // Due satırına geri yazılmaz; Due'daki eski değer yerine kalemin değeri kullanılır. Bağlı kalemi onayla iptal /
    // feragat edilmiş Due hesaba girmez. Sınıflandırma (hangi Due "asıl alacak") DEĞİŞMEDİ.
    const isPrincipalDue = (d: any) => ['PRINCIPAL', 'ASIL_ALACAK', 'CEK', 'SENET', 'CHECK', 'BOND'].includes(d.type);
    const dueOverlayItems = await this.prisma.claimItem.findMany({
      where: { caseId, tenantId },
      select: DUE_OVERLAY_CLAIM_ITEM_SELECT,
    });
    const canonicalDues = overlayDuesWithCanonicalItems(caseData.dues, dueOverlayItems, { caseId }).dues;
    const principalDues = canonicalDues.filter(isPrincipalDue);
    // Dosyada hiç asıl alacak Due'su yoksa eski yedek (dosya asıl alacak tutarı) geçerlidir; Due'ları VAR ama hepsinin
    // kalemi iptal / feragat edilmişse yedek KULLANILMAZ (asıl alacak 0'dır).
    const hasPrincipalDueRows = caseData.dues.some(isPrincipalDue);

    const asilAlacak = hasPrincipalDueRows
      ? principalDues.reduce((sum: number, d: any) => sum + Number(d.amount), 0)
      : Number(caseData.principalAmount || 0);

    const firstDue = principalDues[0] as any;
    const kalemTuru = firstDue?.type || 
      (caseData.type === 'CHECK' ? 'CEK' : caseData.type === 'BOND' ? 'SENET' : 'ASIL_ALACAK');

    // 3. Faiz burada hesaplanmaz: null "hesaplanmadı"dır, 0 değildir; aşağıdaki toplamlar faizsizdir. Ekranın okuduğu faizi
    // getCalculationSummary() motor hesabından yazar.
    const takipOncesiFaiz: number | null = null;
    const takipSonrasiFaiz: number | null = null;
    const faizSegmentleri = { takipOncesi: [] as any[], takipSonrasi: [] as any[] };

    // 4. Çek tazminatı ve komisyon
    const isCek = kalemTuru === 'CEK' || kalemTuru === 'CHECK';
    // K3-L (owner kararı 2026-09-28): KESİN tazminat YALNIZ kesin CHECK_PENALTY kalemlerinden (tutar, kalan, kalem
    // bazlı sorumlular kayıttan). Kalem yoksa "asıl alacak × %10" kesin borca EKLENMEZ; durum + ayrı bilgi tahmini.
    const penaltyItems = (((caseData as any).claimItems ?? []) as Array<CheckPenaltyItemRow & { itemType?: string }>)
      .filter((item) => item.itemType === 'CHECK_PENALTY') as CheckPenaltyItemRow[];
    const checkInstruments = ((caseData as any).caseInstruments ?? []) as CheckInstrumentRow[];
    const isCheckCase = isCek || caseData.type === 'CHECK' || checkInstruments.length > 0;
    const tazminatDurumu = buildCheckPenaltySummary({
      isCheckCase,
      penaltyItems,
      checkInstruments,
      debtorNames: new Map(
        (caseData.debtors ?? []).map((cd: any) => [cd.debtorId, String(cd.debtor?.name ?? cd.debtorId)] as [string, string]),
      ),
      pendingApproval:
        isCheckCase && penaltyItems.length === 0
          ? await hasPendingCheckPenaltyFormation(this.prisma, tenantId, caseId)
          : false,
    });
    const tazminat = tazminatDurumu.tutar;
    // S25: komisyon yalnız kayıtlı kambiyo komisyonu kaleminden okunur; bedelin binde üçü üst sınırdır, kendiliğinden eklenmez.
    const komisyon = recordedCommission((caseData as any).claimItems ?? [], caseData.currency);

    // 5. Takip tutarı
    const takipTutari = asilAlacak + tazminat + komisyon;

    // 6–8. Harç, masraf, tahsil harcı ve vekâlet ücreti: tarifeden (S42); tarife yoksa null
    const tarifeGirdisi: EnforcementCostInput = {
      caseType: feeCaseTypeOfCase(caseData),
      debtorCount: caseData.debtors?.length || 1,
      takipTarihi,
      hesapTarihi,
    };
    const { tahsilHarci, tarifeDurumu, ...tarifeSatirlari } = this.enforcementCostFields(tarifeGirdisi, takipTutari, asilAlacak);
    const { icraMasraflari, vekaletUcreti, pesinHarcHaricTahsilHarci } = tarifeSatirlari;

    // 9. Tahsilatlar — K3-L: mahsubu bekletilen (borçlusu belirsiz) tahsilat borçtan DÜŞÜLMEZ, ayrı gösterilir.
    const heldAllocations = await findActiveCollectionAllocationHolds(this.prisma, tenantId, caseId);
    const heldCollectionIds = new Set(heldAllocations.map((hold) => hold.collectionId));
    const aktiveTahsilatlar = caseData.collections
      .filter((c: any) => c.status !== 'CANCELLED' && !heldCollectionIds.has(c.id))
      .map((c: any) => ({
        tarih: c.date?.toISOString().split('T')[0] || hesapTarihi,
        ...debtSideAmount(c, String(caseData.currency || "TRY")),
      }))
      // S52-A: TL'ye çevrilmiş alacakta TL karşılık dosyanın döviz toplamına eklenmez; borç motorun TRY satırındadır
      .filter((c: any) => !convertedDebtOf(caseData) || c.currency !== "TRY")
      .map(({ tarih, amount }: any) => ({ tarih, tutar: amount as number }));
    const toplamTahsilat = aktiveTahsilatlar.reduce((sum: number, c: any) => sum + c.tutar, 0);
    const mahsubuBekleyenTahsilat = heldAllocations.reduce((sum, hold) => sum + Number(hold.amount), 0);
    // K3-L KP-7: tarih kapsamı açık — `toplamTahsilat` (dolayısıyla kalanBorc) tarih süzgeçsizdir; hesap tarihinden SONRA
    // tarihli kayıtlı tahsilat ayrı bilgi olarak yazılır. Değerler DEĞİŞMEDİ; farklı tarih kapsamı mutabık gösterilmez.
    const sonrakiTahsilatlar = aktiveTahsilatlar.filter((c: any) => c.tarih > hesapTarihi);
    const hesapTarihindenSonrakiTahsilat =
      Math.round(sonrakiTahsilatlar.reduce((sum: number, c: any) => sum + c.tutar, 0) * 100) / 100;

    // K3-L KP-3 / TK-7: talep edilmiş işlemiş faiz — varlığı, tutarı ve hesaba DAHİL EDİLMEDİĞİ açıkça yazılır. Legacy
    // faiz satırları bu tutarı içermez ve hiçbir toplama eklenmez (aynı faiz iki kez sayılmaz). Kural kanonik bakiye ile
    // ortak: claimedInterestAmount (ADR-014 I-10).
    const talepEdilenFaizKalemleri = (((caseData as any).claimItems ?? []) as any[])
      .map((item) => ({
        claimItemId: String(item.id),
        kalemTuru: String(item.itemType),
        paraBirimi: String(item.currency || caseData.currency || "TRY"),
        tutar: claimedInterestAmount({
          itemType: String(item.itemType),
          status: String(item.status),
          amount: Number(item.amount ?? 0),
          demandedAmount: item.demandedAmount == null ? null : Number(item.demandedAmount),
        }),
      }))
      .filter((item): item is { claimItemId: string; kalemTuru: string; paraBirimi: string; tutar: number } => item.tutar != null)
      .sort((a, b) => a.paraBirimi.localeCompare(b.paraBirimi) || a.claimItemId.localeCompare(b.claimItemId));
    const talepEdilenIslemisFaiz = talepEdilenFaizKalemleri.length === 0
      ? null
      : {
        hesabaDahil: false as const,
        gerekce: 'TALEP_EDILEN_ISLEMIS_FAIZ_HESAPLAMAYA_DAHIL_DEGIL' as const,
        toplamParaBirimiBazinda: talepEdilenFaizKalemleri.reduce<Record<string, number>>((acc, item) => {
          acc[item.paraBirimi] = Math.round(((acc[item.paraBirimi] ?? 0) + item.tutar) * 100) / 100;
          return acc;
        }, {}),
        kalemler: talepEdilenFaizKalemleri,
      };

    // 10. Toplamlar
    const toplamBorc = icraMasraflari === null || vekaletUcreti === null ? null : takipTutari + icraMasraflari + vekaletUcreti;
    const sonBorc = toplamBorc === null || pesinHarcHaricTahsilHarci === null ? null : toplamBorc + pesinHarcHaricTahsilHarci;
    const kalanBorc = sonBorc === null ? null : sonBorc - toplamTahsilat;
    const legacyCurrency = String(caseData.currency || "TRY");

    // Para birimi bağlamı (eklemeli): yukarıdaki tutarlar kalemin para birimine bakılmadan toplanır, harç / masraf /
    // vekalet ücreti ise TL tarifesindendir. Dövizli ya da karma dosyada oranlı kalemler ve tek toplam geçerli değildir;
    // bu blok hangi alanın hangi para biriminde ve geçerli olduğunu bildirir. Değerler DEĞİŞMEDİ, tutar ÇEVRİLMEDİ;
    // dövizli alacakta harç / vekalet ücreti kuralı (tutar ve kur) owner kararıdır.
    const paraBirimiDurumu = buildCalculationSummaryCurrencyStatus({
      caseCurrency: legacyCurrency,
      principalAmounts: hasPrincipalDueRows
        ? principalDues.map((d: any) => ({ amount: Number(d.amount), currency: d.currency }))
        : [{ amount: Number(caseData.principalAmount || 0), currency: legacyCurrency }],
      penaltyAmounts: tazminatDurumu.kalemler.map((kalem) => ({ amount: kalem.tutar, currency: kalem.paraBirimi })),
      collectionAmounts: caseData.collections
        .filter((c: any) => c.status !== 'CANCELLED' && !heldCollectionIds.has(c.id))
        .map((c: any) => (c.ledgerEntries?.length ? debtSideAmount(c, legacyCurrency) : { amount: Number(c.amount), currency: c.currency })),
      heldAmounts: heldAllocations.map((hold) => ({ amount: Number(hold.amount), currency: hold.currency })),
    });

    // 11. Tahsil oranları
    // Harcın matrahı takip tutarıdır; takipten sonra işleyen faiz, masraf ve vekâlet ücreti girmez (492 s. Kanun m.20)
    const tahsilOranlari = COLLECTION_FEE_RATES.map((t) => ({
      ...t,
      tutar: toplamBorc === null ? null : Math.round((toplamBorc + takipTutari * t.oran) * 100) / 100,
    }));

    const legacySummary = {
      caseId,
      hesapTarihi,
      takipTarihi,
      kalemTuru,
      // K3-L KP-2: dosya faiz türü ve kaynağı; kaynağı doğrulanamayan eski YASAL varsayılanı uyarıyla gösterilir (geçersiz
      // sayılmaz, değiştirilmez)
      dosyaFaizTuru: buildDosyaFaizTuru(caseData.interestType, (caseData as any).metadata),
      // Tutarların para birimi ve geçerliliği (eklemeli; aşağıdaki alanların değeri değişmedi)
      paraBirimiDurumu,
      
      asilAlacak,
      tazminat,
      tazminatDurumu,
      komisyon,
      takipOncesiFaiz,
      takipTutari,
      
      // Harç, masraf, tahsil harcı ve takip vekâlet ücreti (tarifeden; null: hesaplanamadı)
      ...tarifeSatirlari,
      tarifeDurumu,
      takipSonrasiFaiz,
      
      toplamBorc,
      sonBorc,
      toplamTahsilat,
      // K3-L KP-7: toplamTahsilat içindeki hesap tarihinden SONRA tarihli kısım (bilgi; borç hesabı değişmedi)
      hesapTarihindenSonrakiTahsilat,
      hesapTarihindenSonrakiTahsilatAdedi: sonrakiTahsilatlar.length,
      // K3-L: kaydedilmiş, mahsubu bekletilen tahsilat toplamı (kalanBorc'tan DÜŞÜLMEMİŞTİR; ayrı bilgi alanı)
      mahsubuBekleyenTahsilat,
      // K3-L KP-3 / TK-7: talep edilmiş işlemiş faiz (hesaba DAHİL DEĞİL; kayıt yoksa null)
      talepEdilenIslemisFaiz,
      kalanBorc,
      kalanAnapara: asilAlacak, // TBK m.100 sonrası hesaplanacak
      
      mahsupDetaylari: [], // TODO: TBK m.100 mahsup detayları
      faizSegmentleri,
      tahsilOranlari,
    };

    // Soru 19-A: tahsilatın anapara / faiz ayrımı doğrulanamıyorsa kalan borç rakamı verilmez; teşhis blokları da rakam taşımaz.
    const tahsilatAyrimiDogrulandi = await this.collectionService.allocationVerified(tenantId, caseId).catch(() => false);

    const legacyShadowInput = {
      legacyToplamBorc: toplamBorc,
      legacySonBorc: sonBorc,
      legacyToplamTahsilat: toplamTahsilat,
      legacyKalanBorc: tahsilatAyrimiDogrulandi ? kalanBorc : null,
      legacyTahsilHarci: pesinHarcHaricTahsilHarci,
      legacyIcraMasraflari: icraMasraflari,
      legacyVekaletUcreti: vekaletUcreti,
      legacyCurrency,
    };
    const canonicalResolution = await this.resolveCalculationSummaryCanonicalBalance(
      tenantId,
      caseId,
      calculationDate,
    );
    const canonicalShadow = await this.buildCalculationSummaryCanonicalShadow(
      tenantId,
      caseId,
      calculationDate,
      legacyShadowInput,
      tahsilatAyrimiDogrulandi ? canonicalResolution : { status: "UNAVAILABLE", errorCode: "COLLECTION_SPLIT_UNVERIFIED" },
    );
    const canonicalDisplay = canonicalResolution.status === "OK"
      ? toCaseBalanceDisplay({
        tenantId,
        caseId,
        balance: canonicalResolution.balance,
      })
      : null;
    const canonicalCompatibility = !tahsilatAyrimiDogrulandi
      ? buildUnavailableCaseCalculationSummaryCompatibilityAdapter({ reason: "COLLECTION_SPLIT_UNVERIFIED" })
      : canonicalDisplay
      ? buildCaseCalculationSummaryCompatibilityAdapter({
        legacy: legacySummary,
        display: canonicalDisplay,
      })
      : buildUnavailableCaseCalculationSummaryCompatibilityAdapter({
        reason: canonicalResolution.status === "UNAVAILABLE"
          ? "CASE_BALANCE_SERVICE_UNAVAILABLE"
          : "CANONICAL_COMPUTE_FAILED",
      });
    // Anaparasız dosya: kayıtlı kalem tutarları açıklayıcı döküm olarak eklenir; eski alanlar DEĞİŞMEZ. Ekran, bu alan
    // varken eski toplamları nihai borç gibi göstermez (nihai toplam hesaplanamadı). Yalnız doluyken yazılır.
    const anaparasizKalemDokumu = buildAnaparasizKalemDokumu(canonicalDisplay);
    // F02 kabul K-1 (owner 22.11.2026, seçenek A): anaparalı dosyada eski yol faizi hesaplamaz ve asıl alacak dışındaki
    // kalemleri toplamaya almaz → onaylı kalemlerin açıklayıcı dökümü EKLENİR (yalnız eski toplam güvenilir değilken).
    // Eski alanlar ve kanonik gölge DEĞİŞMEZ; ekran bu alan varken faizi ve bağlı nihai toplamları "hesaplanamadı" yazar.
    const anaparaliKalemDokumu = anaparasizKalemDokumu
      ? undefined
      : buildAnaparaliKalemDokumu({
          items: await this.prisma.claimItem.findMany({
            where: { caseId, tenantId },
            select: ANAPARALI_DOKUM_KALEM_SELECT,
            orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
          }),
          caseCurrency: legacyCurrency,
        });

    // K-07: ekranın okuduğu faiz, tahsilat ve borç toplamı faiz motorundan gelir; motor durursa tutar yerine neden yazılır.
    // Soru 19-A: tahsilat ayrımı doğrulanamıyorsa kalan borç motorun dökümünde de verilmez.
    // Soru 50-A: motor kendi nedeniyle durduysa (mahsup kaydı olmayan eski tahsilat) genel ayrım cümlesi yerine o neden yazılır
    const motorDurdu = canonicalResolution.status === "OK"
      && canonicalResolution.balance.diagnostics.perCurrency.some((row) => row.code === "COLLECTION_ALLOCATION_MISSING" || row.code === "COLLECTION_RATE_PENDING");
    const motorHesabi = !tahsilatAyrimiDogrulandi && !motorDurdu
      ? unavailableEngineAccount(hesapTarihi, { kod: "PAYMENT_SPLIT_UNVERIFIED", metin: "Tahsilatın anapara / faiz ayrımı doğrulanamadı; kalan borç gösterilmiyor. Tahsilatın mahsup kaydı avukat incelemesi ister." })
      : canonicalResolution.status === "OK"
      ? await loadEngineAccount(this.prisma, { tenantId, caseId, balance: canonicalResolution.balance })
      : unavailableEngineAccount(hesapTarihi);
    // Ekran uyarısı: motorun kullandığı bütün oran satırları doğrulanmış mı (belge kapısı soru 56-A'dan bağımsız)
    const faizOranlariDogrulandi = tahsilatAyrimiDogrulandi && canonicalResolution.status === "OK"
      && await interestRatesVerified(this.prisma, tenantId, canonicalResolution.balance.currencyResults.flatMap((row) => row.result?.segments ?? []));

    // Borçlu kartıyla aynı kural; kayıt okunamıyorsa da kalan doğrulanmamıştır
    const tazminatKalaniBelirsiz = legacySummary.tazminatDurumu.kalemler.length > 0
      && (!tahsilatAyrimiDogrulandi || await hasUnallocatedPayment(this.prisma, { tenantId, caseId }).catch(() => true));

    return {
      ...legacySummary,
      tarifeGirdisi,
      tahsilatAyrimiDogrulandi,
      ...(tahsilatAyrimiDogrulandi ? {} : { kalanBorc: null, kalanAnapara: null }),
      ...(tazminatKalaniBelirsiz ? { tazminatDurumu: withholdPenaltyRemainder(legacySummary.tazminatDurumu) } : {}),
      motorHesabi,
      faizOranlariDogrulandi,
      canonicalShadow,
      canonicalCompatibility,
      ...(anaparasizKalemDokumu ? { anaparasizKalemDokumu } : {}),
      ...(anaparaliKalemDokumu ? { anaparaliKalemDokumu } : {}),
    };
  }

  /**
   * K3-L Faz 1c (owner kararı 2026-09-29 "önce defterden, faiz ayrı") — borçlu bazlı bakiye, kalıcı defterden.
   * Her etkin dosya borçlusu için yalnız sorumlu olduğu kalemler; işleyen faiz HARİÇ. Salt okuma.
   *
   * <remarks>
   * Cagrildigi yerler:
   * - CaseController.getDebtorLedgerBalances() → GET /cases/:id/debtor-balances
   * </remarks>
   */
  async getDebtorLedgerBalances(tenantId: string, caseId: string) {
    const caseData = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
      include: {
        // Kararlı sıra: borçlu satırları her okumada dosyaya eklenme sırasıyla gelir (veritabanının satır sırasına bağlı değil).
        debtors: { include: { debtor: { select: { name: true } } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
        claimItems: { where: { status: { in: [...DEBTOR_LEDGER_BALANCE_ITEM_STATUSES] } }, orderBy: { sortOrder: "asc" } },
      },
    });
    if (!caseData) throw new NotFoundException("Dosya bulunamadı");
    // K3-L: kaydedilmiş ama otomatik mahsubu bekletilen tahsilatlar (defter kaydı YOK; CollectionAllocationHold HELD)
    // ayrıca gösterilir — fazla ödeme DEĞİLDİR.
    const heldCollections = (await findActiveCollectionAllocationHolds(this.prisma, tenantId, caseId)).map((hold) => ({
      collectionId: hold.collectionId,
      amount: hold.amount,
      currency: hold.currency,
      // Seçimlik sorumluluk: sorumluluğu aşan, ayrılamayan ödeme bekletmesi kendi ayrıntı koduyla gösterilir.
      holdReason: effectiveAllocationHoldReason(hold),
    }));
    // S52-A: alacak TL'ye çevrildiyse borçlunun kalanı da TL'dir. Paylı / tutarla sınırlı seçimin sınırı kalemin dövizinde olduğu için o
    // dosyada (ödeme de alınmaz) kalemler kendi para biriminde kalır.
    const convertedDebt = convertedDebtOf(caseData);
    const inDebtCurrency = convertedDebt !== null && isViewable(convertedDebt, caseData.claimItems) && !(await sharedLiabilityRefusal(this.prisma, { tenantId, caseId }));
    const balanceItems = inDebtCurrency ? await viewItemsInDebt(this.prisma, { tenantId, caseId }, convertedDebt, caseData.claimItems) : caseData.claimItems;
    // Seçimlik sorumluluk (karar günlüğü 2026-11-15): kalem başına tür, pay / tavan, borçlu hesabına sayılan mahsup ve
    // kalan sorumluluk — her okumada kalem sayacı + defterden türetilir (saklanmaz). Mevcut alanlar aynı değerlerle kalır.
    const liability = await loadCaseLiabilityContext(this.prisma, {
      tenantId,
      caseId,
      items: balanceItems as unknown as DebtorLedgerItemRow[],
      always: true,
      inDebtCurrency,
    });
    // Borçlu ADINA emanette tutulan fazla ödemeler (sorumluluğu aşan, mahsup edilemeyen tutar). Yalnız gösterim:
    // kalan / toplam hesabına girmez. Borçlu atfı olmayan (dosya düzeyi) fazla ödeme bu görünümün kapsamı değildir.
    const debtorOverpayments = (
      await this.prisma.collectionOverpayment.findMany({
        where: { tenantId, caseId, status: "HELD", caseDebtorId: { not: null } },
        select: { caseDebtorId: true, remainingAmount: true, currency: true },
      })
    ).map((row) => ({
      caseDebtorId: String(row.caseDebtorId),
      remainingAmount: row.remainingAmount,
      currency: String(row.currency || "TRY"),
    }));
    const balances = buildDebtorLedgerBalances({
      heldCollections,
      debtorOverpayments,
      caseDebtors: caseData.debtors.map((cd: any) => ({
        id: cd.id,
        debtorId: cd.debtorId,
        role: String(cd.role),
        lifecycleStatus: String(cd.lifecycleStatus),
        name: String(cd.debtor?.name ?? cd.debtorId),
      })),
      items: balanceItems as unknown as DebtorLedgerItemRow[],
      liability: { evaluations: liability.evaluations },
    });
    // YR-4: tahsilatların anapara / faiz ayrımı doğrulanamıyorsa bu ayrımdan türeyen kalan ve fazla ödeme tutarı kesin gösterilmez.
    return (await this.debtorSplitVerified(tenantId, caseId)) ? balances : withholdUnverifiedAllocation(balances);
  }

  /**
   * Seçimlik sorumluluk — dosyanın KALEM başına sorumluluk durumu (salt okuma). Tür, etkin seçim sürümü, taraflar,
   * ortak kalan, borçlu hesabına sayılan mahsup ve uzlaşma durumu. Seçim kaydı olmayan kalem "BELİRLENMEDİ" görünür.
   */
  async getClaimLiabilityState(tenantId: string, caseId: string) {
    const caseData = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
      include: {
        // Kararlı sıra: borçlu satırları her okumada dosyaya eklenme sırasıyla gelir (veritabanının satır sırasına bağlı değil).
        debtors: { include: { debtor: { select: { name: true } } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
        claimItems: { where: { status: { in: [...DEBTOR_LEDGER_BALANCE_ITEM_STATUSES] } }, orderBy: { sortOrder: "asc" } },
      },
    });
    if (!caseData) throw new NotFoundException("Dosya bulunamadı");
    const liability = await loadCaseLiabilityContext(this.prisma, {
      tenantId,
      caseId,
      items: caseData.claimItems as unknown as DebtorLedgerItemRow[],
      always: true,
    });
    const state = buildClaimLiabilityState({
      items: caseData.claimItems.map((item: any) => ({
        id: item.id,
        itemType: String(item.itemType),
        description: item.description ?? null,
        currency: String(item.currency || "TRY"),
        status: String(item.status),
      })),
      caseDebtors: caseData.debtors.map((cd: any) => ({
        caseDebtorId: cd.id,
        debtorId: cd.debtorId,
        name: String(cd.debtor?.name ?? cd.debtorId),
        role: String(cd.role),
        active: String(cd.lifecycleStatus) === "ACTIVE",
      })),
      evaluations: liability.evaluations,
      // Bayrak yalnız YENİ seçim oluşturmayı açar; bu okuma ve mevcut seçimler bayraktan bağımsızdır.
      selectionWriteEnabled: isClaimLiabilitySelectionEnabled(),
    });
    // Soru 19-A: borçlu bakiyesiyle aynı denetim; ayrım doğrulanamıyorsa tahsil edilen ve kalan gösterilmez.
    return (await this.debtorSplitVerified(tenantId, caseId)) ? state : withholdUnverifiedClaimLiability(state);
  }

  /**
   * Kalem kalanlarından türeyen borçlu tutarları kesin mi? Kaleme yazılmamış eski ödeme varsa dosya toplamından az görünmez, fazla görünür.
   * Callers: getDebtorLedgerBalances(), getClaimLiabilityState().
   */
  private async debtorSplitVerified(tenantId: string, caseId: string): Promise<boolean> {
    return !(await hasUnallocatedPayment(this.prisma, { tenantId, caseId })) && this.collectionService.allocationVerified(tenantId, caseId);
  }

  /**
   * Canonical balance'i calculation-summary istegi basina bir kez cozer. Shadow ve
   * compatibility adapter ayni immutable sonucu kullanir; cift okuma/drift uretilmez.
   *
   * <remarks>
   * Cagrildigi yerler:
   * - CaseService.getCalculationSummary() → legacy shadow + additive compatibility adapter
   * - CaseService.buildCalculationSummaryCanonicalShadow() → direct diagnostic test/helper yolu
   * </remarks>
   */
  private async resolveCalculationSummaryCanonicalBalance(
    tenantId: string,
    caseId: string,
    calculationDate: string,
  ): Promise<CalculationSummaryCanonicalBalanceResolution> {
    if (!this.canonicalCaseBalance) {
      return { status: "UNAVAILABLE", errorCode: "CASE_BALANCE_SERVICE_UNAVAILABLE" };
    }
    try {
      return {
        status: "OK",
        balance: await this.canonicalCaseBalance.computeCaseBalance(tenantId, caseId, calculationDate),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Canonical balance shadow failed for case ${caseId}: ${message}`);
      return { status: "ERROR", errorCode: "CANONICAL_SHADOW_COMPUTE_FAILED" };
    }
  }

  /**
   * Legacy hesap ozeti sonucuna, davranis degistirmeyen canonical computeBalance tanisi ekler.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - CaseService.getCalculationSummary() → GET /cases/:id/calculation-summary (canonicalShadow diagnostic)
   * </remarks>
   */
  private async buildCalculationSummaryCanonicalShadow(
    tenantId: string,
    caseId: string,
    calculationDate: string,
    legacy: {
      legacyToplamBorc: number | null;
      legacySonBorc: number | null;
      legacyToplamTahsilat: number;
      legacyKalanBorc: number | null;
      legacyTahsilHarci: number | null;
      legacyIcraMasraflari: number | null;
      legacyVekaletUcreti: number | null;
      legacyCurrency: string;
    },
    resolved?: CalculationSummaryCanonicalBalanceResolution,
  ): Promise<CalculationSummaryCanonicalShadow> {
    const canonicalResolution = resolved ?? await this.resolveCalculationSummaryCanonicalBalance(
      tenantId,
      caseId,
      calculationDate,
    );
    if (canonicalResolution.status === "UNAVAILABLE") {
      const scopeComparisonMatrix = buildCanonicalShadowScopeComparisonMatrix(legacy, {
        canonicalClaimOnlyTotal: null,
        canonicalProjectedWithCosts: null,
        canonicalProjectedWithCostsAndAncillaries: null,
      });

      return {
        status: "UNAVAILABLE",
        source: "computeCaseBalance",
        asOfDate: calculationDate,
        alignmentStatus: "SCOPE_MISMATCH",
        comparisonScope: CANONICAL_SHADOW_COMPARISON_SCOPE,
        canonicalProjectionCurrencyScope: CANONICAL_SHADOW_PROJECTION_CURRENCY_SCOPE,
        canonicalProjectionCurrency: legacy.legacyCurrency,
        matchStatusInterpretation: CANONICAL_SHADOW_MATCH_STATUS_INTERPRETATION,
        canonicalTotalDuePaymentScope: CANONICAL_TOTAL_DUE_PAYMENT_SCOPE,
        canonicalInterestPaymentScope: CANONICAL_INTEREST_PAYMENT_SCOPE,
        legacyToplamBorcPaymentScope: LEGACY_TOPLAM_BORC_PAYMENT_SCOPE,
        legacySonBorcPaymentScope: LEGACY_SON_BORC_PAYMENT_SCOPE,
        legacyKalanBorcPaymentScope: LEGACY_KALAN_BORC_PAYMENT_SCOPE,
        legacyPaymentSource: LEGACY_PAYMENT_SOURCE,
        canonicalPaymentSource: CANONICAL_PAYMENT_SOURCE,
        paymentSourceParity: PAYMENT_SOURCE_PARITY,
        paymentSourceParityReason: PAYMENT_SOURCE_PARITY_REASON,
        legacyToplamBorc: legacy.legacyToplamBorc,
        legacySonBorc: legacy.legacySonBorc,
        legacyToplamTahsilat: legacy.legacyToplamTahsilat,
        legacyKalanBorc: legacy.legacyKalanBorc,
        legacyTahsilHarci: legacy.legacyTahsilHarci,
        legacyIcraMasraflari: legacy.legacyIcraMasraflari,
        legacyVekaletUcreti: legacy.legacyVekaletUcreti,
        legacyCurrency: legacy.legacyCurrency,
        canonicalTotalDue: null,
        canonicalProjectionCostsTotal: null,
        canonicalProjectionAncillariesTotal: null,
        canonicalProjectedTotalDue: null,
        canonicalClaimOnlyTotal: null,
        canonicalProjectedWithCosts: null,
        canonicalProjectedWithCostsAndAncillaries: null,
        scopeComparisonMatrix,
        rawDelta: null,
        matchStatus: "UNAVAILABLE",
        errorCode: canonicalResolution.errorCode,
      };
    }

    if (canonicalResolution.status === "OK") {
      const balance = canonicalResolution.balance;
      const canonicalProjectionCostsTotal = sumCanonicalProjectionTotal(balance.projections.costs);
      const canonicalProjectionAncillariesTotal = sumCanonicalProjectionTotal(balance.projections.ancillaries);
      const legacyCurrencyResult = balance.currencyResults.find((entry) => entry.currency === legacy.legacyCurrency);
      // Masraf ve fer'i aşağıda projeksiyondan ayrıca eklenir; motor toplamından düşülür (iki kez sayılmaz)
      const canonicalTotalDue = legacyCurrencyResult?.result ? claimRemainingOf(legacyCurrencyResult.result) : null;
      const rawDelta = canonicalTotalDue != null && legacy.legacySonBorc != null ? round2(canonicalTotalDue - legacy.legacySonBorc) : null;
      const canonicalClaimOnlyTotal = canonicalTotalDue;
      const canonicalProjectedWithCosts =
        canonicalTotalDue != null ? round2(canonicalTotalDue + canonicalProjectionCostsTotal) : null;
      const canonicalProjectedWithCostsAndAncillaries =
        canonicalTotalDue != null
          ? round2(canonicalTotalDue + canonicalProjectionCostsTotal + canonicalProjectionAncillariesTotal)
          : null;
      const canonicalProjectedTotalDue = canonicalProjectedWithCostsAndAncillaries;
      const scopeComparisonMatrix = buildCanonicalShadowScopeComparisonMatrix(legacy, {
        canonicalClaimOnlyTotal,
        canonicalProjectedWithCosts,
        canonicalProjectedWithCostsAndAncillaries,
      });

      return {
        status: "OK",
        source: "computeCaseBalance",
        asOfDate: balance.asOfDate,
        alignmentStatus: "SCOPE_MISMATCH",
        comparisonScope: CANONICAL_SHADOW_COMPARISON_SCOPE,
        canonicalProjectionCurrencyScope: CANONICAL_SHADOW_PROJECTION_CURRENCY_SCOPE,
        canonicalProjectionCurrency: legacy.legacyCurrency,
        matchStatusInterpretation: CANONICAL_SHADOW_MATCH_STATUS_INTERPRETATION,
        canonicalTotalDuePaymentScope: CANONICAL_TOTAL_DUE_PAYMENT_SCOPE,
        canonicalInterestPaymentScope: CANONICAL_INTEREST_PAYMENT_SCOPE,
        legacyToplamBorcPaymentScope: LEGACY_TOPLAM_BORC_PAYMENT_SCOPE,
        legacySonBorcPaymentScope: LEGACY_SON_BORC_PAYMENT_SCOPE,
        legacyKalanBorcPaymentScope: LEGACY_KALAN_BORC_PAYMENT_SCOPE,
        legacyPaymentSource: LEGACY_PAYMENT_SOURCE,
        canonicalPaymentSource: CANONICAL_PAYMENT_SOURCE,
        paymentSourceParity: PAYMENT_SOURCE_PARITY,
        paymentSourceParityReason: PAYMENT_SOURCE_PARITY_REASON,
        legacyToplamBorc: legacy.legacyToplamBorc,
        legacySonBorc: legacy.legacySonBorc,
        legacyToplamTahsilat: legacy.legacyToplamTahsilat,
        legacyKalanBorc: legacy.legacyKalanBorc,
        legacyTahsilHarci: legacy.legacyTahsilHarci,
        legacyIcraMasraflari: legacy.legacyIcraMasraflari,
        legacyVekaletUcreti: legacy.legacyVekaletUcreti,
        legacyCurrency: legacy.legacyCurrency,
        canonicalTotalDue,
        canonicalProjectionCostsTotal,
        canonicalProjectionAncillariesTotal,
        canonicalProjectedTotalDue,
        canonicalClaimOnlyTotal,
        canonicalProjectedWithCosts,
        canonicalProjectedWithCostsAndAncillaries,
        scopeComparisonMatrix,
        rawDelta,
        engineSource: balance.source,
        currencyResults: balance.currencyResults.map((entry) => {
          const totalDue = entry.result ? claimRemainingOf(entry.result) : null;
          const canCompareCurrency = entry.currency === legacy.legacyCurrency;
          const delta = canCompareCurrency && totalDue != null && legacy.legacySonBorc != null ? round2(totalDue - legacy.legacySonBorc) : null;
          const deltaPercent =
            delta != null && legacy.legacySonBorc
              ? round2((delta / legacy.legacySonBorc) * 100)
              : null;

          return {
            currency: entry.currency,
            totalDue,
            canonicalTotalDue: totalDue,
            totalInterest: entry.result?.totalInterest ?? null,
            preEnforcementInterest: entry.result?.preEnforcementInterest ?? null,
            postEnforcementInterest: entry.result?.postEnforcementInterest ?? null,
            skippedReason: entry.skippedReason ?? null,
            delta,
            deltaPercent,
            rawDelta: delta,
            alignmentStatus: "SCOPE_MISMATCH",
            comparisonScope: CANONICAL_SHADOW_COMPARISON_SCOPE,
            canonicalProjectionCurrencyScope: CANONICAL_SHADOW_PROJECTION_CURRENCY_SCOPE,
            canonicalProjectionCurrency: legacy.legacyCurrency,
            matchStatusInterpretation: CANONICAL_SHADOW_MATCH_STATUS_INTERPRETATION,
            matchStatus: classifyCanonicalShadowDelta(
              legacy.legacyCurrency,
              entry.currency,
              legacy.legacySonBorc,
              totalDue,
              delta,
              deltaPercent,
            ),
          };
        }),
        diagnostics: balance.diagnostics,
      };
    } else {
      const scopeComparisonMatrix = buildCanonicalShadowScopeComparisonMatrix(legacy, {
        canonicalClaimOnlyTotal: null,
        canonicalProjectedWithCosts: null,
        canonicalProjectedWithCostsAndAncillaries: null,
      });

      return {
        status: "ERROR",
        source: "computeCaseBalance",
        asOfDate: calculationDate,
        alignmentStatus: "SCOPE_MISMATCH",
        comparisonScope: CANONICAL_SHADOW_COMPARISON_SCOPE,
        canonicalProjectionCurrencyScope: CANONICAL_SHADOW_PROJECTION_CURRENCY_SCOPE,
        canonicalProjectionCurrency: legacy.legacyCurrency,
        matchStatusInterpretation: CANONICAL_SHADOW_MATCH_STATUS_INTERPRETATION,
        canonicalTotalDuePaymentScope: CANONICAL_TOTAL_DUE_PAYMENT_SCOPE,
        canonicalInterestPaymentScope: CANONICAL_INTEREST_PAYMENT_SCOPE,
        legacyToplamBorcPaymentScope: LEGACY_TOPLAM_BORC_PAYMENT_SCOPE,
        legacySonBorcPaymentScope: LEGACY_SON_BORC_PAYMENT_SCOPE,
        legacyKalanBorcPaymentScope: LEGACY_KALAN_BORC_PAYMENT_SCOPE,
        legacyPaymentSource: LEGACY_PAYMENT_SOURCE,
        canonicalPaymentSource: CANONICAL_PAYMENT_SOURCE,
        paymentSourceParity: PAYMENT_SOURCE_PARITY,
        paymentSourceParityReason: PAYMENT_SOURCE_PARITY_REASON,
        legacyToplamBorc: legacy.legacyToplamBorc,
        legacySonBorc: legacy.legacySonBorc,
        legacyToplamTahsilat: legacy.legacyToplamTahsilat,
        legacyKalanBorc: legacy.legacyKalanBorc,
        legacyTahsilHarci: legacy.legacyTahsilHarci,
        legacyIcraMasraflari: legacy.legacyIcraMasraflari,
        legacyVekaletUcreti: legacy.legacyVekaletUcreti,
        legacyCurrency: legacy.legacyCurrency,
        canonicalTotalDue: null,
        canonicalProjectionCostsTotal: null,
        canonicalProjectionAncillariesTotal: null,
        canonicalProjectedTotalDue: null,
        canonicalClaimOnlyTotal: null,
        canonicalProjectedWithCosts: null,
        canonicalProjectedWithCostsAndAncillaries: null,
        scopeComparisonMatrix,
        rawDelta: null,
        matchStatus: "ERROR",
        errorCode: "CANONICAL_SHADOW_COMPUTE_FAILED",
      };
    }
  }
}
