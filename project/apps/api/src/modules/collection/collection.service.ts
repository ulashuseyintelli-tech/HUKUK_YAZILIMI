import { CLOSING_CASE_STATUSES } from "../policy-engine/fact-store";
import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Logger,
  Optional,
} from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.service";
import { resolveCollectionReportScope } from './collection-report-currency';
import { collectionCurrencyRefusal, debtCurrencyOf, isLiraPaymentOnFxCase } from './collection-currency-refusal';
import { convertedDebtOf, debtShareOf } from '../interest-engine/orchestration/converted-debt';
import {
  convertedDebtAmount, PAYMENT_RATE_SHARED_LIABILITY, paymentCurrencyRemainder, readPaymentRate, convertedDebtRefusal, samePaymentRate, sharedLiabilityRefusal,
} from './payment-rate';
import { allocationHoldReason } from "../claim-item/payer-liability-scope";
import { assertClientFinanceOfRecordInTx } from "../work-scope-permission/client-finance-scope.guard";
import { assertClientFinanceVisibleInTx } from "../work-scope-permission/second-finance-approver";
import { toKurus as toLiabilityKurus } from "../claim-liability/claim-liability.domain";
import {
  resolveCaseLiabilityAllocationScope,
  type CaseLiabilityAllocationScope,
} from "../claim-liability/claim-liability.reader";
import {
  ACCRUED_INTEREST_NOT_COVERED_HOLD_CODE,
  ACCRUED_INTEREST_NOT_COVERED_HOLD_REASON,
  LIABILITY_LIMIT_EXCEEDED_HOLD_CODE,
  LIABILITY_LIMIT_EXCEEDED_HOLD_REASON,
  PAYMENT_ALLOCATION_COMPLETED_EVENT,
  PAYMENT_EXCEEDS_ALLOCATABLE_HOLD_CODE,
  PAYMENT_EXCEEDS_ALLOCATABLE_HOLD_REASON,
  createCollectionAllocationHoldInTx,
  paymentAllocationCompletedEventId,
  readActiveAllocationHoldSummary,
  heldTotalsByCurrency,
  isPaymentRatePending,
  PAYMENT_RATE_PENDING_HOLD_CODE,
  PAYMENT_RATE_PENDING_HOLD_REASON,
} from "./collection-allocation-hold";
import { lockExecutionActorRows } from "../office-approval/office-approval-execution-authority";
import {
  ReceiptObjectScopeAuthorizationService,
  type ReceiptAuthorizationBasis,
} from "./receipt-object-scope-authorization.service";
import { Prisma, type AllocationHoldReason } from "@prisma/client";
import { randomUUID } from "crypto";
import {
  CreateCollectionDto,
  UpdateCollectionDto,
  CancelCollectionDto,
  CollectionStatus,
  CollectionSource,
  CollectionChannel,
  AllocationType,
  CoverCalculation,
  CollectionSummary,
} from "./dto/collection.dto";
import {
  assertCollectionConfirmedAtInvariant,
  assertCollectionPublicUpdateAllowed,
  COLLECTION_METADATA_UPDATE_FIELDS,
  COLLECTION_STATUS_PENDING,
  pickDefinedCollectionUpdateData,
  resolveCollectionConfirmedAt,
} from "./collection-safety.helper";
import { DomainEventIngestService } from "../icrabot/domain-event-ingest";
import { OccurredAtConfidence } from "../icrabot/domain-event-ingest/domain-event-ingest.types";
import { SummaryEngineService } from "../summary-engine/summary-engine.service";
import { caseAllocationVerified } from '../interest-engine/orchestration/collection-split-check';
import { assertNotSecurityDeposit, assertUpdateNotSecurityDeposit } from '../case-security-deposit/security-deposit-text';
import { debtSideAmount, DEBT_SIDE_LEDGER } from '../../common/collection-confirmed.util';
import { closeFinanceBlock } from '../case-status/case-close-finance-block';
import { collectionCancelCaseClosed, isCaseClosedUnderLock, isClosedForCancel, isClosedForCollection, readCaseClosureUnderLock } from './collection-case-status';
import { hasUnledgeredCollection, UNLEDGERED_COLLECTION_REASON } from '../interest-engine/orchestration/unledgered-collections';
import { turkeyCalendarDate, turkeyTodayAsUtcMidnight } from "../../common/turkey-calendar";
import { CaseBalanceService } from "../interest-engine/orchestration/case-balance.service";
import { debtUnavailableReason, interestPeriods, readCaseDebt, UNVERIFIED_SPLIT_REASON } from "../report/report-interest";
import {
  AllocationBreakdown,
  emptyBreakdown,
  mapClaimItemTypeToAllocationType,
} from "./allocation-read.helper";
import { CaseDebtorLifecycleGuardService } from "../case-debtor-lifecycle-guard/case-debtor-lifecycle-guard.service";
import {
  AccountingJournalWriterService,
  buildAccountingJournal,
  createCanonicalSourceHash,
  type CollectionJournalSource,
  type ValidatedJournalEntryDraft,
  validateJournalDraft,
} from "../accounting-journal";
import { OfficeApprovalService } from "../office-approval/office-approval.service";
import { AuditService } from "../audit/audit.service";
import {
  COLLECTION_AUDIT_ACTION,
  changedCollectionFields,
  createCollectionMutationTrace,
  logCollectionMutationInTransaction,
  type CollectionMutationTrace,
  type CollectionRequestContext,
} from "./collection-audit";
import {
  buildCollectionVoidIntent,
  COLLECTION_VOID_ACTION_CODE,
  COLLECTION_VOID_TARGET_TYPE,
  executeCollectionCancelInTransaction,
} from "./collection-cancel-executor";
import { hasPendingCollectionVoid, PENDING_VOID_REASON } from "./collection-pending-void";
import { resolveCanonicalCollectionReceiptCommand } from "./collection-receipt-command";
import { holdExternalCaseForReceiptInTx, reprojectExternalCaseAfterReentryInTx } from "../debtor/external-case-receipts";
import { assertDesignatedDebt, assertReceiptOfDesignationKept, readDebtDesignation } from './debt-designation';
import { readReenterableCollectionInTx, readReentryReason, reentryCommandOf, COLLECTION_REENTRY_CODE } from './collection-reentry';
import {
  assertCollectionSemanticReplay,
  buildCollectionSemanticCommandEvidence,
  CollectionIdempotencyConflictError,
  digestCollectionActorAuthority,
  digestIdempotencyKey,
} from "./collection-semantic-command";
import {
  buildAllocationComparisonContext,
  diagnoseCollectionAllocationProjection,
  type AllocationComparisonResult,
} from "../summary-engine/allocation-drift-baseline";

// ─── Source → Header Mapping ─────────────────────────────────────────────────

const EXTERNAL_SIGNED_SOURCES = new Set<string>([
  CollectionSource.BANK_SEIZURE,
  CollectionSource.SALARY_SEIZURE,
  CollectionSource.AUCTION,
  CollectionSource.EXTERNAL_CASE,
]);

/** YR-4: ayrım doğrulanamadığında öteki para birimlerinin kalan borcu da verilmez (borç raporuyla aynı ileti). */
const roundCents = (amount: number): number => Math.round(amount * 100) / 100;

const EXTERNAL_SOURCES = new Set<string>([
  ...EXTERNAL_SIGNED_SOURCES,
  CollectionSource.THIRD_PARTY,
  CollectionSource.BANK_INTEGRATION,
]);

// RCV-COL-IDEM-01: replay authority yalnız persisted full semantic evidence'dır.
const IDEMPOTENCY_PAYLOAD_SELECT = {
  id: true,
  commandFingerprintVersion: true,
  commandFingerprint: true,
  commandCanonicalPayload: true,
} as const;

function coerceDate(value: unknown, fallback: unknown): Date {
  const candidate = value instanceof Date ? value : value ? new Date(String(value)) : null;
  if (candidate && !Number.isNaN(candidate.getTime())) return candidate;
  const fallbackDate = fallback instanceof Date ? fallback : fallback ? new Date(String(fallback)) : null;
  if (fallbackDate && !Number.isNaN(fallbackDate.getTime())) return fallbackDate;
  return new Date();
}

function toFiniteAmount(value: unknown): number {
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : 0;
}

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function sumAmounts(rows: Array<{ amount: unknown }>): number {
  return roundMoney(rows.reduce((sum, row) => sum + toFiniteAmount(row.amount), 0));
}

type OverpaymentBlockReason =
  | 'EXCLUDED_OUTSTANDING'
  | 'CURRENCY_MISMATCH'
  | 'RESTRICTED_PAYMENT_UNSUPPORTED'
  | 'LEDGER_CONTEXT_MISMATCH';

interface OverpaymentBlock {
  reason: OverpaymentBlockReason;
  message: string;
  details?: Record<string, unknown>;
}

const RESTRICTED_OVERPAYMENT_SOURCES = new Set<string>([
  CollectionSource.BANK_SEIZURE,
  CollectionSource.SALARY_SEIZURE,
  CollectionSource.AUCTION,
]);

const RESTRICTED_OVERPAYMENT_CHANNELS = new Set<string>([
  CollectionChannel.HACIZ,
  CollectionChannel.ICRA_DAIRESI,
]);

function hasUnsupportedRestrictedPaymentSignal(dto: CreateCollectionDto): boolean {
  return Boolean(dto.caseDebtorId || hasRestrictedSourceOrChannel(dto));
}

/**
 * Haciz / icra dairesi kaynaklı ödeme mi (kaynak ya da kanal). Bu kaynakların fazla ödeme kuralları DEĞİŞMEZ: seçimlik
 * sorumluluğun dar fazla ödeme istisnası bu kaynaklara UYGULANMAZ.
 */
function hasRestrictedSourceOrChannel(input: { sourceType?: string | null; channel?: string | null }): boolean {
  return Boolean(
    (input.sourceType && RESTRICTED_OVERPAYMENT_SOURCES.has(input.sourceType)) ||
    (input.channel && RESTRICTED_OVERPAYMENT_CHANNELS.has(input.channel)),
  );
}

/**
 * Haricî kaynaklı (banka entegrasyonu, üçüncü kişi, alacak haczi, haciz / maaş haczi, ihale) ya da haciz / icra dairesi
 * kanallı GERÇEKLEŞMİŞ tahsilat mı? Para zaten gelmiştir ve girişi düzeltecek bir kullanıcı yoktur: kayıt REDDEDİLMEZ,
 * yok sayılmaz; mahsup edilemeyen durumda tamamı mevcut bekletme mekanizmasıyla tutulur. Elle girilen (MANUAL /
 * SETTLEMENT / kaynaksız) ve haciz - icra dairesi kanalı OLMAYAN ödeme düzeltilebilir: işlem anında reddedilir.
 */
export function isExternalRealizedReceipt(input: { sourceType?: string | null; channel?: string | null }): boolean {
  return Boolean((input.sourceType && EXTERNAL_SOURCES.has(input.sourceType)) || hasRestrictedSourceOrChannel(input));
}

function formatTl(value: number, currency = 'TRY'): string {
  return `${roundMoney(value).toFixed(2)} ${currency === 'TRY' ? 'TL' : currency}`;
}

type AllocationScopeItem = { isAllDebtorsLiable: boolean; liableDebtorIds: string[] };

function mapSourceToConfidence(sourceType: CollectionSource | undefined): OccurredAtConfidence {
  if (sourceType && EXTERNAL_SIGNED_SOURCES.has(sourceType)) {
    return 'EXTERNAL_SIGNED';
  }
  return 'USER_DECLARED';
}

/** S22-A: borçların sırası kurulamadığı için bekletilen mahsubun nedeni (completeHeldAllocation). */
const DEBT_ORDER_HOLD_MESSAGES: Record<string, string | undefined> = {
  SECURITY_ORDER_UNKNOWN:
    'Ödemenin vadesi gelmiş alacaklardan artan kısmı vadesi gelmemiş birden çok alacağa kalıyor; kanuna göre bunlardan önce güvencesi en az olan alacak ödenir (TBK 102) ve alacakların güvencesi kayıtlı değil. Mahsup yapılmadı, tahsilat kaydı ve bekletme korunur. Borçlu ödeme gününde hangi alacağı ödediğini bildirdiyse ya da makbuz bunu gösteriyorsa tahsilat iptal edilip bu bilgiyle yeniden girilmelidir.',
  DEBT_DUE_DATE_UNKNOWN:
    'Açık alacaklardan birinin vadesi yazılı değil, bir başkasının vadesi henüz gelmemiş. Vadesi kararlaştırılmamış borç hemen istenebilir (TBK 90) ve önce ödenir (TBK 102); hangisinin önce geldiği vade yazılmadan bilinemez. Mahsup yapılmadı, tahsilat kaydı ve bekletme korunur. Alacak kalemine vadesini yazıp mahsubu yeniden tamamlayın.',
  DEBT_ORDER_NOT_COMPUTABLE:
    'Alacakların ödeme sırası kurulamadı: hesap motoru alacaklardan birini hesaba katmıyor ya da işleyen faiz bu borçlunun faiz kalemlerine sığmıyor. Mahsup yapılmadı, tahsilat kaydı ve bekletme korunur. Alacak kalemlerini kontrol edin.',
  EARLIER_PAYMENT_RATE_PENDING:
    'Dosyada daha önceki tarihli bir ödemenin kuru yazılmamış; ödemeler tarih sırasıyla borca sayılır. Mahsup yapılmadı, tahsilat kaydı ve bekletme korunur. Önce o ödemenin ödeme günü kurunu yazın.',
  DESIGNATED_DEBT_NOT_LIABLE:
    'Ödemenin sayılacağı seçilen alacaktan bu borçlu sorumlu değil. Mahsup yapılmadı, tahsilat kaydı ve bekletme korunur.',
};

@Injectable()
export class CollectionService {
  private readonly logger = new Logger(CollectionService.name);

  constructor(
    private prisma: PrismaService,
    private domainEventIngestService: DomainEventIngestService,
    private caseDebtorLifecycleGuard: CaseDebtorLifecycleGuardService,
    // G3a: kanonik ledger forward write. @Optional → enjekte edilmezse ledger
    // atlanır + diagnostic (akış kırılmaz; test/araç bağlamları için).
    @Optional() private readonly summaryEngine?: SummaryEngineService,
    @Optional() private readonly journalWriter: AccountingJournalWriterService = new AccountingJournalWriterService(prisma),
    @Optional() private readonly officeApproval?: OfficeApprovalService,
    @Optional() private readonly auditService: AuditService = new AuditService(prisma),
    // K3-L: bekletilen mahsup tamamlamada yetkinin İŞLEM ANINDA (tx içi) yeniden doğrulanması.
    @Optional() private readonly receiptAuthorization?: ReceiptObjectScopeAuthorizationService,
    // Kapak hesabı ve kapanış kontrolü: borcun tek hesap kaynağı. Yoksa tutar yazılmaz, dosya kapatılabilir denmez.
    @Optional() private readonly caseBalance?: CaseBalanceService,
  ) {}

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CollectionService.create() → POST /collections (overpayment guard diagnostic event)
  /// </remarks>
  private async appendOverpaymentBlockedDiagnosticInTx(
    tx: any,
    input: {
      tenantId: string;
      caseId: string;
      collectionId: string;
      paymentEventId: string;
      sourceLedgerEntryId?: string;
      collectionAmount: number;
      allocatedAmount: number;
      attemptedOverpaymentAmount: number;
      currency: string;
      blocks: OverpaymentBlock[];
      trace: CollectionMutationTrace;
    },
  ): Promise<void> {
    const eventId = randomUUID();
    await this.domainEventIngestService.appendInTransaction(tx, {
      header: {
        eventId,
        aggregateType: 'Case',
        aggregateId: input.caseId,
        eventType: 'OVERPAYMENT_BLOCKED',
        occurredAt: new Date().toISOString(),
        occurredAtConfidence: 'SYSTEM_VERIFIED',
        actor: {
          type: 'SYSTEM',
          reason: 'COLLECTION_OVERPAYMENT_GUARD',
        },
        causedBy: input.paymentEventId,
        correlationId: input.trace.correlationId,
        commandId: input.trace.commandId,
        tenantId: input.tenantId,
      },
      payload: {
        collectionId: input.collectionId,
        sourceLedgerEntryId: input.sourceLedgerEntryId,
        collectionAmount: input.collectionAmount,
        allocatedAmount: input.allocatedAmount,
        attemptedOverpaymentAmount: input.attemptedOverpaymentAmount,
        currency: input.currency,
        unsafeForOverpayment: true,
        blockedReasons: input.blocks,
      },
    });
  }

  /**
   * Otomatik mahsup - Yasal sıraya göre (transaction-aware)
   * Sıra: 1) Masraf, 2) Faiz, 3) Ana Para
   *
   * CRITICAL RULE (13-payment-received-migration.md §5):
   * - May update projection/allocation tables within same tx
   * - May NOT mutate PAYMENT_RECEIVED event payload
   * - May NOT emit PAYMENT_ALLOCATED event (Anayasa C+D)
   */
  private async autoAllocateInTx(tx: any, tenantId: string, collectionId: string, amount: number) {
    const collection = await tx.collection.findFirst({
      where: { id: collectionId, tenantId },
      include: { case: true },
    });

    if (!collection) return;

    // Mevcut kapak hesabını al (tx içinde)
    const cover = await this.calculateCoverInTx(tx, tenantId, collection.caseId);
    
    let remaining = amount;
    const allocations: { type: AllocationType; amount: number }[] = [];

    // 1. Önce masraflar
    if (remaining > 0 && cover.collectionDetails.expense < cover.expenseAmount) {
      const expenseRemaining = cover.expenseAmount - cover.collectionDetails.expense;
      const expenseAlloc = Math.min(remaining, expenseRemaining);
      if (expenseAlloc > 0) {
        allocations.push({ type: AllocationType.EXPENSE, amount: expenseAlloc });
        remaining -= expenseAlloc;
      }
    }

    // 2. Harçlar
    if (remaining > 0 && cover.collectionDetails.fee < cover.feeAmount) {
      const feeRemaining = cover.feeAmount - cover.collectionDetails.fee;
      const feeAlloc = Math.min(remaining, feeRemaining);
      if (feeAlloc > 0) {
        allocations.push({ type: AllocationType.FEE, amount: feeAlloc });
        remaining -= feeAlloc;
      }
    }

    // 3. Vekalet ücreti
    if (remaining > 0 && cover.collectionDetails.attorneyFee < cover.attorneyFeeAmount) {
      const attRemaining = cover.attorneyFeeAmount - cover.collectionDetails.attorneyFee;
      const attAlloc = Math.min(remaining, attRemaining);
      if (attAlloc > 0) {
        allocations.push({ type: AllocationType.ATTORNEY_FEE, amount: attAlloc });
        remaining -= attAlloc;
      }
    }

    // 4. Faiz
    if (remaining > 0 && cover.collectionDetails.interest < cover.interestAmount) {
      const intRemaining = cover.interestAmount - cover.collectionDetails.interest;
      const intAlloc = Math.min(remaining, intRemaining);
      if (intAlloc > 0) {
        allocations.push({ type: AllocationType.INTEREST, amount: intAlloc });
        remaining -= intAlloc;
      }
    }

    // 5. Ana para
    if (remaining > 0 && cover.collectionDetails.principal < cover.principalAmount) {
      const prinRemaining = cover.principalAmount - cover.collectionDetails.principal;
      const prinAlloc = Math.min(remaining, prinRemaining);
      if (prinAlloc > 0) {
        allocations.push({ type: AllocationType.PRINCIPAL, amount: prinAlloc });
        remaining -= prinAlloc;
      }
    }

    // 6. Kalan varsa "diğer"e
    if (remaining > 0) {
      allocations.push({ type: AllocationType.OTHER, amount: remaining });
    }

    // Mahsupları kaydet (projection data, not legal fact)
    for (const alloc of allocations) {
      await tx.collectionAllocation.create({
        data: {
          collectionId,
          allocationType: alloc.type,
          amount: alloc.amount,
        },
      });
    }

    return allocations;
  }

  private async diagnoseCollectionAllocationProjectionInTx(
    tx: any,
    input: {
      tenantId: string;
      caseId: string;
      collectionId: string;
      currency: string;
      heldOverpaymentAmount: number;
    },
  ): Promise<AllocationComparisonResult> {
    const [ledgerAllocations, collectionAllocations] = await Promise.all([
      tx.ledgerAllocation.findMany({
        where: {
          ledgerEntry: {
            tenantId: input.tenantId,
            caseId: input.caseId,
            collectionId: input.collectionId,
            status: "CONFIRMED",
          },
        },
        select: {
          amount: true,
          claimItem: {
            select: {
              itemType: true,
              metadata: true,
            },
          },
        },
      }),
      tx.collectionAllocation.findMany({
        where: { collectionId: input.collectionId },
        select: { allocationType: true, amount: true },
      }),
    ]);
    const context = buildAllocationComparisonContext({
      tenantId: input.tenantId,
      caseId: input.caseId,
      currency: input.currency,
      frozenInputId: input.collectionId,
    });
    const diagnostic = diagnoseCollectionAllocationProjection({
      ledgerAllocation: ledgerAllocations.map((allocation: any) => ({
        key: mapClaimItemTypeToAllocationType(
          allocation.claimItem.itemType,
          allocation.claimItem.metadata,
        ),
        amount: allocation.amount,
      })),
      collectionAllocation: collectionAllocations.map((allocation: any) => ({
        key: allocation.allocationType,
        amount: allocation.amount,
      })),
      heldOverpayment: input.heldOverpaymentAmount > 0
        ? [{ key: AllocationType.OTHER, amount: input.heldOverpaymentAmount }]
        : undefined,
      context,
      comparisonContextComplete:
        ledgerAllocations.length > 0 && collectionAllocations.length > 0,
    });

    const diagnosticMessage = JSON.stringify({
      code: "COLLECTION_ALLOCATION_PROJECTION_DIAGNOSTIC",
      collectionId: input.collectionId,
      classification: diagnostic.classification,
      reason: diagnostic.reason,
      canonicalTotal: diagnostic.canonicalTotal,
      projectionTotal: diagnostic.candidateTotal,
      allowedDivergenceTotal: diagnostic.allowedDivergenceTotal,
    });
    if (
      diagnostic.classification === "FAIL_CLOSED_DRIFT" ||
      diagnostic.classification === "NOT_COMPARABLE"
    ) {
      this.logger.warn(diagnosticMessage);
    } else {
      this.logger.debug(diagnosticMessage);
    }
    return diagnostic;
  }

  /**
   * Cover calculation within transaction (for autoAllocateInTx)
   */
  private async calculateCoverInTx(tx: any, tenantId: string, caseId: string) {
    const caseData = await tx.case.findFirst({
      where: { id: caseId, tenantId },
    });

    const principalAmount = Number(caseData?.principalAmount) || 0;
    // G5: calculatedInterest DB alanı YOK; faiz computeBalance/ledger entegrasyonu bekler (şu an 0).
    const interestAmount = 0;
    const expenseAmount = 0;
    const feeAmount = 0;
    const attorneyFeeAmount = 0;

    const collections = await tx.collection.findMany({
      where: { tenantId, caseId, status: CollectionStatus.CONFIRMED },
      include: { allocations: true },
    });

    const collectionDetails = { principal: 0, interest: 0, expense: 0, fee: 0, attorneyFee: 0, other: 0 };

    for (const col of collections) {
      for (const alloc of (col as any).allocations || []) {
        const allocAmount = Number(alloc.amount);
        switch (alloc.allocationType) {
          case AllocationType.PRINCIPAL: collectionDetails.principal += allocAmount; break;
          case AllocationType.INTEREST: collectionDetails.interest += allocAmount; break;
          case AllocationType.EXPENSE: collectionDetails.expense += allocAmount; break;
          case AllocationType.FEE: collectionDetails.fee += allocAmount; break;
          case AllocationType.ATTORNEY_FEE: collectionDetails.attorneyFee += allocAmount; break;
          default: collectionDetails.other += allocAmount;
        }
      }
    }

    return { principalAmount, interestAmount, expenseAmount, feeAmount, attorneyFeeAmount, collectionDetails };
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CollectionService.create() → POST /collections ve tahsilat delegasyonları için CaseDebtor integrity guard
  /// </remarks>
  /**
   * K3-L — mahsup kapsamı: HESABINA ödeme yapılan borçlunun (Collection.caseDebtorId → Debtor.id) çözümü ve bekletme
   * kararı. Kısıtlı kalem yoksa bekletme YOK (davranış aynı). Gönderen kişi ve icra dairesi bu kimliğe DÖNÜŞTÜRÜLMEZ.
   *
   * Seçimlik sorumluluk (karar günlüğü 2026-11-15): dosyada etkin sorumluluk seçimi varsa karar seçim kaydından
   * verilir (paylı / tutarla sınırlı kalem ya da listesi herkesi kapsamayan müteselsil kalem → borçlu zorunlu).
   * Etkin seçim YOKSA aşağıdaki mevcut kural AYNEN çalışır; tek ek maliyet bir seçim sorgusudur.
   *
   * <remarks>
   * Cagrildigi yerler:
   * - CollectionService.create() → ledger dağıtımından ÖNCE
   * - CollectionService.completeHeldAllocation() → bekletilen mahsup tamamlanırken
   * </remarks>
   */
  private async resolveAllocationScopeInTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    caseId: string,
    caseDebtorId: string | null | undefined,
    activeItems: ReadonlyArray<AllocationScopeItem>,
  ): Promise<{
    onBehalfDebtorId: string | null;
    holdReason: AllocationHoldReason | null;
    liability: CaseLiabilityAllocationScope | null;
  }> {
    // Etkin seçim varsa etkin kalemleri (tutar ve tek tahsilat sayacıyla) sorumluluk okuyucusu kendisi okur.
    const liability = await resolveCaseLiabilityAllocationScope(tx, {
      tenantId,
      caseId,
      onBehalfCaseDebtorId: caseDebtorId ?? null,
    });
    if (liability) {
      return { onBehalfDebtorId: liability.onBehalfDebtorId, holdReason: liability.scope.holdReason, liability };
    }
    if (allocationHoldReason(activeItems, null) === null) return { onBehalfDebtorId: null, holdReason: null, liability: null };
    const onBehalf = caseDebtorId
      ? await tx.caseDebtor.findFirst({ where: { id: caseDebtorId, caseId }, select: { debtorId: true } })
      : null;
    const onBehalfDebtorId = onBehalf?.debtorId ?? null;
    return { onBehalfDebtorId, holdReason: allocationHoldReason(activeItems, onBehalfDebtorId), liability: null };
  }

  /**
   * K3-L — mahsubu bekletilen tahsilat: ayrı `CollectionAllocationHold` kaydı (fazla ödeme DEĞİL). Tutar = tahsilatın
   * tamamı, defter kaydı YOK. Tamamlama `completeHeldAllocation`, iptal yürütücüsü REVERSED yapar.
   *
   * <remarks>
   * Cagrildigi yerler:
   * - CollectionService.create() → mahsup bekletme
   * </remarks>
   */
  private async holdCollectionAllocationInTx(
    tx: Prisma.TransactionClient,
    input: {
      tenantId: string;
      caseId: string;
      collectionId: string;
      amount: number;
      currency: string;
      userId?: string;
      holdReason: AllocationHoldReason;
      /** Bekletme nedeninin ayrıntısı (yalnız tanı; tutar alanlarını değiştirmez). */
      details?: Record<string, unknown>;
    },
  ): Promise<string> {
    return createCollectionAllocationHoldInTx(tx, {
      tenantId: input.tenantId,
      caseId: input.caseId,
      collectionId: input.collectionId,
      amount: input.amount,
      currency: input.currency,
      holdReason: input.holdReason,
      createdById: input.userId,
      ...(input.details ? { details: input.details } : {}),
    });
  }

  /**
   * Defter mahsubu sonrası para birimi kontrolü ve fazla ödeme kararı — tahsilat KAYDI ile bekletilen mahsubun
   * TAMAMLANMASI aynı kuralı paylaşır (create() ile birebir): fazla tutar engel yoksa CollectionOverpayment HELD +
   * OVERPAYMENT_RECORDED; engel varsa (kısıtlı kaynak/kanal/borçlu, dışlanan borç, bağlam) yalnız OVERPAYMENT_BLOCKED
   * tanı olayı. Kalan tutar hiçbir durumda sessizce kaybolmaz.
   *
   * <remarks>
   * Cagrildigi yerler:
   * - CollectionService.create() → ledger yazıldıktan sonra
   * - CollectionService.completeHeldAllocation() → bekletilen mahsup tamamlanınca
   * </remarks>
   */
  private async settleLedgerAllocationInTx(
    tx: Prisma.TransactionClient,
    input: {
      tenantId: string;
      caseId: string;
      collectionId: string;
      collectionAmount: number;
      currency: string;
      /** Borcun para birimi: dosyanınki ya da alacak çevrildiyse TRY (S52-A). */
      debtCurrency: string;
      restrictedPaymentSignal: boolean;
      restrictedDetails: Record<string, unknown>;
      /**
       * Seçimlik sorumluluk — dar istisna (owner 2026-11-15): dosyada etkin paylı / tutarla sınırlı seçim var ve ödeme
       * bu borçlu hesabına yapıldı. Aşan tutar bu borçluya atfedilen fazla ödeme olarak AYRILIR (yalnız tanı olayı
       * yeterli değildir); başka borçluya aktarılmaz. null → mevcut kural aynen.
       */
      liabilityAttribution?: { caseDebtorId: string; restrictedSourceOrChannel: boolean } | null;
      paymentEventId: string;
      userId?: string;
      trace: CollectionMutationTrace;
      ledger: Awaited<ReturnType<SummaryEngineService['allocatePaymentToLedgerInTx']>>;
      /** S7-A, S52-A: ödeme kurla borcun para birimine çevrildi. Mahsup borcun, artan tutar ödemenin para birimindedir. */
      conversion?: { debtAmount: number; rate: number };
    },
  ): Promise<{ ledgerAllocationCount: number; overpaymentId?: string; heldOverpaymentAmount: number; allocatedAmount: number }> {
    const { ledger } = input;
    if (!ledger.allocated || !ledger.ledgerEntry) {
      return { ledgerAllocationCount: 0, heldOverpaymentAmount: 0, allocatedAmount: 0 };
    }
    const ledgerCurrency = String(ledger.ledgerEntry.currency || input.debtCurrency);
    if (ledgerCurrency !== input.debtCurrency || (!input.conversion && ledgerCurrency !== input.currency)) {
      throw new BadRequestException({
        code: 'COLLECTION_CURRENCY_MISMATCH',
        message: 'Defter kaydının para birimi ödeme ve borcunkiyle aynı çıkmadı; ödeme kaydedilmedi.',
        collectionCurrency: input.currency,
        debtCurrency: input.debtCurrency,
        ledgerCurrency,
      });
    }
    const ledgerAllocationCount = ledger.allocations?.length ?? 0;
    const allocatedAmount = sumAmounts((ledger.allocations || []).map((row) => ({ amount: debtShareOf(row) })));
    const overpaymentAmount = input.conversion
      ? paymentCurrencyRemainder(input.collectionAmount, input.conversion.debtAmount, allocatedAmount, input.conversion.rate, input.currency)
      : roundMoney(input.collectionAmount - allocatedAmount);
    const allocatedIn = input.conversion ? { allocatedCurrency: input.debtCurrency } : {};
    if (overpaymentAmount <= 0) {
      return { ledgerAllocationCount, heldOverpaymentAmount: 0, allocatedAmount };
    }

    const blocks: OverpaymentBlock[] = [];
    const excludedOutstanding = toFiniteAmount((ledger as any).excludedOutstanding);
    if ((ledger as any).unsafeForOverpayment || excludedOutstanding > 0) {
      blocks.push({
        reason: 'EXCLUDED_OUTSTANDING',
        message: 'Allocator excluded legitimate outstanding debt; overpayment cannot be trusted.',
        details: { excludedOutstanding, diagnostics: (ledger as any).diagnostics || [] },
      });
    }
    if (
      (ledger.ledgerEntry.tenantId && ledger.ledgerEntry.tenantId !== input.tenantId) ||
      (ledger.ledgerEntry.caseId && ledger.ledgerEntry.caseId !== input.caseId)
    ) {
      blocks.push({
        reason: 'LEDGER_CONTEXT_MISMATCH',
        message: 'Ledger entry tenant/case context does not match the collection.',
        details: {
          collectionTenantId: input.tenantId,
          collectionCaseId: input.caseId,
          ledgerTenantId: ledger.ledgerEntry.tenantId,
          ledgerCaseId: ledger.ledgerEntry.caseId,
        },
      });
    }
    const liabilityAttribution = input.liabilityAttribution ?? null;
    if (liabilityAttribution) {
      // Dar istisna: borçlu belirtilmiş olması tek başına engel DEĞİLDİR. Haciz / icra dairesi kaynağı ya da güvenilmeyen
      // dağıtım buraya ulaşmamalıdır (mahsup motoru yazımdan önce durur, tahsilat tamamen bekletilir). Ulaşırsa eski
      // yola (yalnız tanı olayı) DÜŞÜLMEZ: işlem geri alınır.
      if (liabilityAttribution.restrictedSourceOrChannel || blocks.length > 0) {
        throw new ConflictException({
          code: 'COLLECTION_RECONCILIATION_FAILED',
          message:
            'Tahsilat tutarı mahsup edilen ve fazla ödeme olarak ayrılan tutarlarla uzlaştırılamadı; işlem geri alındı.',
          collectionAmount: input.collectionAmount,
          allocatedAmount,
          unreconciledAmount: overpaymentAmount,
          reasons: [
            ...(liabilityAttribution.restrictedSourceOrChannel ? ['RESTRICTED_SOURCE_OR_CHANNEL'] : []),
            ...blocks.map((block) => block.reason),
          ],
        });
      }
    } else if (input.restrictedPaymentSignal) {
      // Savunma katmanı (işlem anı yeniden denetimi): mahsup motoru bu durumda defteri HİÇ yazmadan durur
      // (`refuseUnreconcilableRemainder`). Buraya ulaşılırsa kalan tutar kalıcı bir fazla ödeme / bekletme kaydına
      // alınamaz (PaymentDesignation, COL/OD-19 açık). Eski yola (PAYMENT + kısmi mahsup + yalnız tanı olayı) DÜŞÜLMEZ:
      // işlem geri alınır; kısmi PAYMENT / mahsup / başka mali kayıt kalmaz.
      throw new ConflictException({
        code: 'COLLECTION_RECONCILIATION_FAILED',
        message:
          'Tahsilat tutarı mahsup edilen tutarla uzlaştırılamadı ve kalan tutar kalıcı fazla ödeme / bekletme kaydına alınamıyor; işlem geri alındı.',
        collectionAmount: input.collectionAmount,
        allocatedAmount,
        unreconciledAmount: overpaymentAmount,
        reasons: ['RESTRICTED_PAYMENT_UNSUPPORTED', ...blocks.map((block) => block.reason)],
        details: input.restrictedDetails,
      });
    }

    if (blocks.length > 0) {
      this.logger.warn(
        `overpayment blocked; allocation unsafe ` +
          `(case=${input.caseId}, collection=${input.collectionId}, reasons=${blocks.map((b) => b.reason).join(',')})`,
      );
      await this.appendOverpaymentBlockedDiagnosticInTx(tx, {
        tenantId: input.tenantId,
        caseId: input.caseId,
        collectionId: input.collectionId,
        paymentEventId: input.paymentEventId,
        sourceLedgerEntryId: ledger.ledgerEntry.id,
        collectionAmount: input.collectionAmount,
        allocatedAmount,
        attemptedOverpaymentAmount: overpaymentAmount,
        currency: input.currency,
        blocks,
        trace: input.trace,
      });
      return { ledgerAllocationCount, heldOverpaymentAmount: 0, allocatedAmount };
    }

    const overpayment = await tx.collectionOverpayment.create({
      data: {
        tenantId: input.tenantId,
        caseId: input.caseId,
        collectionId: input.collectionId,
        sourceLedgerEntryId: ledger.ledgerEntry.id,
        amount: overpaymentAmount,
        remainingAmount: overpaymentAmount,
        currency: input.currency,
        status: 'HELD',
        createdById: input.userId,
        ...(liabilityAttribution ? { caseDebtorId: liabilityAttribution.caseDebtorId } : {}),
        metadata: {
          collectionAmount: input.collectionAmount,
          allocatedAmount,
          ...allocatedIn,
          ...(liabilityAttribution ? { liabilityAttributed: true } : {}),
        },
      },
    });
    if (liabilityAttribution) {
      // Yazım anı uzlaştırması (owner güvenlik düzeltmesi 1): tahsilat = mahsup edilen + fazla ödeme olarak ayrılan.
      // Bu dalda bekletilen tutar yoktur. Kuruşu kuruşuna tutmazsa işlem geri alınır.
      const reconciled =
        toLiabilityKurus(input.collectionAmount) === toLiabilityKurus(allocatedAmount) + toLiabilityKurus(overpayment.amount);
      if (!reconciled) {
        throw new ConflictException({
          code: 'COLLECTION_RECONCILIATION_FAILED',
          message: 'Tahsilat tutarı mahsup edilen ve fazla ödeme olarak ayrılan tutarlarla uzlaşmıyor; işlem geri alındı.',
          collectionAmount: input.collectionAmount,
          allocatedAmount,
          overpaymentAmount: String(overpayment.amount),
        });
      }
    }
    await this.domainEventIngestService.appendInTransaction(tx, {
      header: {
        eventId: randomUUID(),
        aggregateType: 'Case',
        aggregateId: input.caseId,
        eventType: 'OVERPAYMENT_RECORDED',
        occurredAt: new Date().toISOString(),
        occurredAtConfidence: 'SYSTEM_VERIFIED',
        actor: { type: 'SYSTEM', reason: 'COLLECTION_OVERPAYMENT_PROJECTION' },
        causedBy: input.paymentEventId,
        correlationId: input.trace.correlationId,
        commandId: input.trace.commandId,
        tenantId: input.tenantId,
      },
      payload: {
        collectionId: input.collectionId,
        sourceLedgerEntryId: ledger.ledgerEntry.id,
        amount: overpaymentAmount,
        remainingAmount: overpaymentAmount,
        currency: input.currency,
        collectionAmount: input.collectionAmount,
        allocatedAmount,
        ...allocatedIn,
        ...(liabilityAttribution ? { onBehalfCaseDebtorId: liabilityAttribution.caseDebtorId } : {}),
      },
    });
    return { ledgerAllocationCount, overpaymentId: overpayment.id, heldOverpaymentAmount: overpaymentAmount, allocatedAmount };
  }

  /**
   * K3-L (owner GO 2026-09-29) — BEKLETİLEN MAHSUBUN TAMAMLANMASI: hesabına ödeme yapılan borçlu girilince aynı
   * transaction'da defter mahsubu (TBK100, borçlunun sorumlu olduğu kalemler) ve bekletme kaydı HELD → RELEASED.
   *
   * Tekrar üretilmeyenler: Collection satırı, nakit girişi yevmiyesi, PAYMENT_RECEIVED olayı, müvekkil dağıtım taslağı,
   * COLLECTION_CREATE denetimi (hepsi kayda bağlı). Tek kez üretilenler: LedgerEntry/LedgerAllocation (+kalem tahsil
   * tutarı mutabakatı), fazla ödeme kararı (create ile aynı kural), PAYMENT_ALLOCATION_COMPLETED olayı (deterministik id),
   * COLLECTION_ALLOCATION_COMPLETED denetimi.
   *
   * Yarış/tekrar koruması: aktör satır kilidi + yetkinin tx içi yeniden doğrulanması → COL-LOCK-001 → Collection FOR
   * UPDATE (CONFIRMED şart) → bekletme FOR UPDATE (HELD şart; RELEASED + aynı borçlu = tekrar yanıtı, farklı borçlu =
   * 409) → mevcut CONFIRMED PAYMENT defteri yoksa devam → koşullu updateMany (count=1) → DB'de
   * LedgerEntry_collection_payment_key ve outbox evt:<deterministik id> tekillikleri son savunma hattı.
   * `Collection.caseDebtorId` DEĞİŞTİRİLMEZ (yevmiye kaynak hash'i kayıt anındaki değere bağlı); borçlu bekletme
   * kaydında, defter metadata'sında ve denetimde tutulur.
   *
   * S7-A: ödeme günü kuru bekleyen TL ödeme aynı yoldan `paymentRate` ile tamamlanır. Ödeme alacağın para birimine çevrilir, defter o
   * tutarla yazılır, kur kaydı (`CollectionFxConversion`) aynı işlemde oluşur. Borçlu ancak alacak kalemleri gerektiriyorsa zorunludur.
   *
   * <remarks>
   * Cagrildigi yerler:
   * - CaseService.completeCollectionAllocation() → POST /cases/:id/collections/:collectionId/allocation/complete
   * </remarks>
   */
  async completeHeldAllocation(
    tenantId: string,
    input: { caseId: string; collectionId: string; caseDebtorId?: string | null; paymentRate?: unknown; authorizationBasis: ReceiptAuthorizationBasis },
    actorUserId: string,
    requestContext: CollectionRequestContext = {},
  ) {
    if (!actorUserId) throw new ForbiddenException({ code: 'RECEIPT_AUTHORIZATION_IDENTITY_REQUIRED' });
    const paymentRate = readPaymentRate(input.paymentRate);
    if (!paymentRate && !input.caseDebtorId?.trim()) {
      throw new BadRequestException({ code: 'ON_BEHALF_DEBTOR_REQUIRED', message: 'Hesabına ödeme yapılan borçlu zorunludur.' });
    }
    if (!this.summaryEngine) {
      throw new ConflictException({ code: 'LEDGER_ALLOCATION_UNAVAILABLE', message: 'Mahsup motoru bu ortamda bağlı değil.' });
    }
    const trace = createCollectionMutationTrace(
      requestContext.correlationId,
      requestContext.causationId,
      requestContext.producer ?? 'COLLECTION_ALLOCATION_COMPLETION',
    );

    return this.prisma.$transaction(async (tx) => {
      // 1) Yetki İŞLEM ANINDA: aktör satırları kilitli, profil + (üyelik dayanağında) dosya üyeliği yeniden okunur.
      if (!this.receiptAuthorization) {
        throw new ConflictException({ code: 'RECEIPT_AUTHORIZATION_BOUNDARY_UNAVAILABLE' });
      }
      await assertClientFinanceVisibleInTx(tx, tenantId, actorUserId, { cases: { id: input.caseId } }); // Soru 17 (B): kapıdan sonra geri alınan izin burada görülür (hesap satırlarından önce)
      await lockExecutionActorRows(tx, actorUserId);
      await this.receiptAuthorization.assertStillAuthorizedInTx(tx, {
        tenantId,
        actorUserId,
        caseId: input.caseId,
        basis: input.authorizationBasis,
      });

      // 2) Dosya (tenant kapsamlı, kapalı değil) → COL-LOCK-001 → tahsilat satırı FOR UPDATE
      const caseData = await tx.case.findFirst({
        where: { id: input.caseId, tenantId },
        select: { id: true, caseStatus: true, currency: true, fxClaimForm: true, fxRateType: true, fxRate: true, exchangeDate: true },
      });
      if (!caseData) throw new NotFoundException("Dosya bulunamadı");
      const closedRefusal = () => new BadRequestException("Kapalı dosyada mahsup tamamlanamaz. Önce dosyayı yeniden açın (CASE_REOPENED).");
      if (isClosedForCollection(caseData.caseStatus)) throw closedRefusal();
      await tx.$executeRaw`
        /* COL-LOCK-001: canonical allocation lock */
        SELECT pg_advisory_xact_lock(hashtextextended(${input.caseId}, 0))
      `;
      if (await isCaseClosedUnderLock(tx, tenantId, input.caseId)) throw closedRefusal();
      const lockedCollection = await tx.$queryRaw<{ id: string; status: string; amount: string; currency: string; date: Date; description: string | null; receiptNo: string | null; sourceType: string | null; channel: string | null; caseDebtorId: string | null; designatedClaimItemId: string | null }[]>`
        SELECT "designatedClaimItemId", "id", "status", "amount"::text AS "amount", "currency", "date", "description", "receiptNo", "sourceType"::text AS "sourceType", "channel"::text AS "channel", "caseDebtorId"
        FROM "Collection" WHERE "id" = ${input.collectionId} AND "tenantId" = ${tenantId} AND "caseId" = ${input.caseId} FOR UPDATE`;
      const collection = lockedCollection[0];
      if (!collection) throw new NotFoundException("Tahsilat bulunamadı");
      if (collection.status !== CollectionStatus.CONFIRMED) {
        throw new ConflictException({ code: 'COLLECTION_NOT_CONFIRMED', message: 'Yalnız onaylı (iptal edilmemiş) tahsilatın mahsubu tamamlanabilir.' });
      }

      // 3) Bekletme kaydı FOR UPDATE — tekrar / çakışma ayrımı
      const caseDebtorId = input.caseDebtorId?.trim() || (paymentRate ? collection.caseDebtorId : null);
      const holdRows = await tx.$queryRaw<{ id: string; status: string; amount: string; currency: string; metadata: unknown; holdReason: string; releasedOnBehalfCaseDebtorId: string | null; releasedLedgerEntryId: string | null }[]>`
        SELECT "id", "status"::text AS "status", "amount"::text AS "amount", "currency", "metadata", "holdReason"::text AS "holdReason", "releasedOnBehalfCaseDebtorId", "releasedLedgerEntryId"
        FROM "CollectionAllocationHold" WHERE "collectionId" = ${input.collectionId} AND "tenantId" = ${tenantId} FOR UPDATE`;
      const hold = holdRows[0];
      if (!hold) {
        throw new ConflictException({ code: 'ALLOCATION_HOLD_NOT_FOUND', message: 'Bu tahsilat için bekletilen mahsup yok.' });
      }
      if (hold.status === 'RELEASED') {
        const conversion = paymentRate ? await tx.collectionFxConversion.findUnique({ where: { collectionId: input.collectionId } }) : null;
        const sameRate = !paymentRate || (conversion !== null && samePaymentRate(conversion, paymentRate));
        if (sameRate && hold.releasedOnBehalfCaseDebtorId === caseDebtorId) {
          return this.completionReplayResult(tx, tenantId, input.collectionId, hold.id);
        }
        if (paymentRate) {
          throw new ConflictException({
            code: 'ALLOCATION_HOLD_ALREADY_RELEASED',
            message: 'Bu ödeme zaten borca sayıldı; kuru ve borçlusu değiştirilemez. Kur yanlışsa tahsilatı iptal edip yeniden kaydedin.',
          });
        }
        throw new ConflictException({ code: 'ALLOCATION_HOLD_ALREADY_RELEASED', message: 'Bekletilen mahsup başka bir borçlu için zaten tamamlandı.' });
      }
      if (hold.status !== 'HELD') {
        throw new ConflictException({ code: 'ALLOCATION_HOLD_NOT_ACTIVE', message: 'Bekletme kaydı etkin değil (iptal edilmiş).' });
      }
      const existingLedger = await tx.ledgerEntry.findFirst({
        where: { tenantId, caseId: input.caseId, collectionId: input.collectionId, entryType: 'PAYMENT', status: 'CONFIRMED' },
        select: { id: true },
      });
      if (existingLedger) {
        throw new ConflictException({ code: 'LEDGER_PAYMENT_ALREADY_EXISTS', message: 'Bu tahsilat için defter mahsubu zaten var.' });
      }

      // 4) Para birimi ve kalem kapsamı (create() ile aynı kurallar)
      const currency = String(collection.currency || 'TRY');
      const caseCurrency = String(caseData.currency || 'TRY');
      const convertedDebt = convertedDebtOf(caseData);
      const debtCurrency = debtCurrencyOf({ caseCurrency, fxClaimForm: caseData.fxClaimForm });
      // S52-A: alacak TL'ye çevrildiyse bekleyen döviz ödeme, neden beklerse beklesin, ancak kuruyla borca sayılır
      const ratePending = isPaymentRatePending(hold) || (convertedDebt !== null && currency === caseCurrency);
      if (ratePending && !paymentRate) {
        throw new BadRequestException({
          code: 'PAYMENT_RATE_REQUIRED',
          message: convertedDebt
            ? 'Bu döviz ödemesi Türk Lirasına çevrilmiş borca sayılacak; önce ödeme günü kurunu, kaynağını ve dayanağını yazın.'
            : 'Bu Türk Lirası ödeme döviz alacağına sayılacak; önce ödeme günü kurunu ve kaynağını yazın.',
        });
      }
      if (!ratePending && paymentRate) {
        throw new BadRequestException({ code: 'PAYMENT_RATE_NOT_EXPECTED', message: 'Bu ödeme kur beklemiyor; kur yazılmadı ve hiçbir kayıt değişmedi.' });
      }
      const convertible = ratePending && (convertedDebt
        ? currency === caseCurrency
        : isLiraPaymentOnFxCase({ collectionCurrency: currency, caseCurrency, fxClaimForm: caseData.fxClaimForm }));
      if ((currency !== debtCurrency && !convertible) || String(hold.currency || 'TRY') !== currency) {
        throw new BadRequestException({ code: 'COLLECTION_CURRENCY_MISMATCH', message: 'Bekletilen ödeme borca sayılamaz: ödemenin para birimi borcunkiyle aynı değil. Hiçbir kayıt değişmedi.' });
      }
      const activeAllocationItems = await tx.claimItem.findMany({
        where: { tenantId, caseId: input.caseId, status: 'ACTIVE' },
        select: { currency: true, isAllDebtorsLiable: true, liableDebtorIds: true },
      });
      if (activeAllocationItems.some((item) => ![caseCurrency, debtCurrency].includes(String(item.currency || 'TRY')))) {
        throw new BadRequestException({ code: 'COLLECTION_CURRENCY_MISMATCH', message: 'Bekletilen ödeme borca sayılamaz: etkin alacak kalemlerinden bazıları dosyadan farklı para biriminde. Hiçbir kayıt değişmedi.' });
      }
      const sharedLiability = convertible || convertedDebt ? await sharedLiabilityRefusal(tx, { tenantId, caseId: input.caseId }) : null;
      if (sharedLiability) throw new ConflictException({ code: PAYMENT_RATE_SHARED_LIABILITY, message: sharedLiability.replace('ödeme kaydedilmedi', 'kur yazılmadı') });
      const day = turkeyCalendarDate(coerceDate(collection.date, new Date()));
      const debtRefusal = convertedDebtRefusal(convertedDebt, day);
      if (debtRefusal) throw new ConflictException(debtRefusal);
      await this.validateCaseDebtorForCollectionInTx(tx, tenantId, input.caseId, caseDebtorId);
      const scope = await this.resolveAllocationScopeInTx(tx, tenantId, input.caseId, caseDebtorId, activeAllocationItems);
      if (activeAllocationItems.length === 0 || scope.holdReason) {
        // Bilgi hâlâ yetersiz → bekletme AYNEN korunur, hiçbir yazma yok.
        throw new ConflictException({
          code: scope.holdReason ?? 'NO_ACTIVE_CLAIM_ITEMS',
          message: scope.holdReason === 'ON_BEHALF_DEBTOR_REQUIRED'
            ? 'Alacak kalemlerinden bazıları yalnız belli borçlulara ait; ödemenin hangi borçlu hesabına yapıldığını seçin. Bekletme korunur.'
            : 'Mahsup hâlâ tamamlanamıyor; bekletme korunur.',
        });
      }

      // 5) Orijinal PAYMENT_RECEIVED olayı (causedBy) — tamamlama olayı ona bağlanır, yeniden yayınlanmaz.
      const originalPaymentEvent = await tx.icrabotTimelineEntry.findFirst({
        where: { tenantId, caseId: input.caseId, type: 'PAYMENT_RECEIVED', body: { path: ['payload', 'collectionId'], equals: input.collectionId } },
        orderBy: { createdAt: 'asc' },
        select: { body: true },
      });
      const originalBody = (originalPaymentEvent?.body ?? null) as { header?: { eventId?: string }; eventId?: string } | null;
      const paymentEventId = String(originalBody?.header?.eventId ?? originalBody?.eventId ?? '');
      if (!paymentEventId) {
        throw new ConflictException({ code: 'PAYMENT_RECEIVED_EVENT_NOT_FOUND', message: 'Tahsilatın ödeme olayı bulunamadı.' });
      }

      // 6) Defter mahsubu — bekletilen tutarın tamamı, orijinal tahsilat tarihiyle
      const holdAmount = toFiniteAmount(hold.amount);
      const completionRestrictedSource = hasRestrictedSourceOrChannel({ sourceType: collection.sourceType, channel: collection.channel });
      const conversion = paymentRate && convertible
        ? {
            debtAmount: convertedDebtAmount(
              { id: input.collectionId, amount: holdAmount, currency, day }, { currency: debtCurrency, caseRateType: caseData.fxRateType, converted: convertedDebt !== null }, paymentRate,
            ),
            rate: paymentRate.rate,
          }
        : undefined;
      // create() ile aynı sinyal: hesabına ödeme yapılan borçlu belli ya da haciz / icra dairesi kaynağı
      const restrictedPaymentSignal = hasUnsupportedRestrictedPaymentSignal({
        caseDebtorId: caseDebtorId ?? undefined,
        sourceType: (collection.sourceType as CollectionSource | null) ?? undefined,
        channel: (collection.channel as CollectionChannel | null) ?? undefined,
      } as CreateCollectionDto);
      const ledger = await this.summaryEngine!.allocatePaymentToLedgerInTx(tx, tenantId, input.caseId, conversion?.debtAmount ?? holdAmount, {
        entryDate: coerceDate(collection.date, new Date()),
        description: collection.description ?? undefined,
        referenceNo: collection.receiptNo ?? undefined,
        sourceType: (collection.sourceType as CollectionSource | null) ?? undefined,
        collectionId: input.collectionId,
        correlationId: trace.correlationId,
        commandId: trace.commandId,
        causationId: trace.causationId,
        producer: 'COLLECTION_ALLOCATION_COMPLETION',
        onBehalfDebtorId: scope.onBehalfDebtorId,
        onBehalfCaseDebtorId: caseDebtorId,
        designatedClaimItemId: collection.designatedClaimItemId,
        // Dar istisna haciz / icra dairesi kaynağına uygulanmaz: aşan ödeme mahsup edilmez, bekletme korunur.
        liabilityExcessAllowed: !completionRestrictedSource,
        // Hesabına ödeme yapılan borçlu belli (kısıtlı ödeme sinyali): kalan tutar kalıcı kayda alınamıyorsa defter yazılmaz,
        // bekletme AYNEN korunur (tamamlama create() ile aynı kuralı işlem anında yeniden denetler).
        refuseUnreconcilableRemainder: conversion ? restrictedPaymentSignal : true,
      });
      if (!ledger.allocated || !ledger.ledgerEntry) {
        throw new ConflictException({
          code: ledger.reason ?? 'LEDGER_ALLOCATION_FAILED',
          message:
            ledger.reason === 'LIABILITY_LIMIT_EXCEEDED'
              ? 'Ödeme, seçilen borçlunun sorumluluğunu aşıyor ve bu kaynakta aşan tutar fazla ödeme olarak ayrılamıyor; bekletme korunur.'
              : ledger.reason === 'ACCRUED_INTEREST_NOT_COVERED'
                ? ledger.accruedInterest?.reason === 'LATER_PAYMENT_ALLOCATED'
                  ? 'Dosyada daha sonraki tarihli bir ödeme mahsup edilmiş; bu ödeme onun faiz ve anapara ayrımını değiştirir. Mahsup yapılmadı, tahsilat kaydı ve bekletme korunur. Önce sonraki tarihli tahsilat iptal edilmeli, ardından ödemeler tarih sırasıyla mahsup edilmelidir.'
                  : ledger.accruedInterest?.reason === 'REVERSAL_ALLOCATION_MISSING'
                  ? 'Dosyada geri alınmış eski bir ödemenin hangi alacak kalemlerinden geri alındığı kayıtlı değil; kalemlerin kalan tutarı doğrulanamıyor. Mahsup yapılmadı, tahsilat kaydı ve bekletme korunur. Önce bu eski ters kayıt düzeltilmelidir.'
                  : ledger.accruedInterest?.reason && DEBT_ORDER_HOLD_MESSAGES[ledger.accruedInterest.reason]
                  ? DEBT_ORDER_HOLD_MESSAGES[ledger.accruedInterest.reason]
                  : 'Ödeme gününe kadar işleyen faizin alacak kalemlerinde karşılandığı doğrulanamadı; mahsup yapılmadı, tahsilat kaydı ve bekletme korunur. Takipten sonra işleyen faiz için dosyaya "Takip Sonrası Faiz" kalemi eklenmelidir.'
              : ledger.reason === 'UNRECONCILED_REMAINDER'
                ? `Ödeme, seçilen borçlu için mevcut kurallarla mahsup edilebilen tutarı (${formatTl(ledger.unreconciled?.plannedAllocatedAmount ?? 0, debtCurrency)}) ` +
                  `${formatTl(ledger.unreconciled?.excessAmount ?? 0, debtCurrency)} aşıyor ve aşan tutar kalıcı fazla ödeme / bekletme kaydına alınamıyor; ` +
                  `hiçbir kayıt yazılmadı, bekletme korunur.`
                : 'Defter mahsubu yapılamadı; bekletme korunur.',
          ...(ledger.liability ? { liability: ledger.liability } : {}),
          ...(ledger.unreconciled ? { unreconciled: ledger.unreconciled } : {}),
        });
      }
      await tx.ledgerEntry.update({
        where: { id: ledger.ledgerEntry.id },
        data: { metadata: { ...((ledger.ledgerEntry.metadata as Record<string, unknown> | null) ?? {}), allocationHoldId: hold.id, onBehalfCaseDebtorId: caseDebtorId } },
      });
      const settled = await this.settleLedgerAllocationInTx(tx, {
        tenantId,
        caseId: input.caseId,
        collectionId: input.collectionId,
        collectionAmount: holdAmount,
        currency,
        debtCurrency,
        restrictedPaymentSignal,
        restrictedDetails: { caseDebtorId, sourceType: collection.sourceType, channel: collection.channel },
        liabilityAttribution: ledger.liability?.shareOrCapBound && caseDebtorId
          ? { caseDebtorId, restrictedSourceOrChannel: completionRestrictedSource }
          : null,
        paymentEventId,
        userId: actorUserId,
        trace,
        ledger,
        conversion,
      });
      if (paymentRate && conversion) {
        await tx.collectionFxConversion.create({
          data: {
            tenantId,
            caseId: input.caseId,
            collectionId: input.collectionId,
            ledgerEntryId: ledger.ledgerEntry.id,
            paymentDate: new Date(`${day}T00:00:00.000Z`),
            paymentAmount: holdAmount,
            paymentCurrency: currency,
            debtCurrency,
            debtAmount: conversion.debtAmount,
            rateType: paymentRate.rateType,
            rate: paymentRate.rate,
            rateDate: new Date(`${paymentRate.rateDate}T00:00:00.000Z`),
            rateSource: paymentRate.source,
            ...(paymentRate.basis ? { rateBasis: paymentRate.basis } : {}),
            noRateOnPaymentDay: paymentRate.noRateOnPaymentDay,
            allocatedAmount: settled.allocatedAmount,
            remainderAmount: paymentCurrencyRemainder(holdAmount, conversion.debtAmount, settled.allocatedAmount, conversion.rate, currency),
            createdById: actorUserId,
          },
        });
      }
      const allocatedCurrency = conversion ? { allocatedCurrency: debtCurrency } : {};
      const paymentRateEvidence = paymentRate && conversion ? {
        paymentRate: {
          rate: paymentRate.rate, rateDate: paymentRate.rateDate, rateType: paymentRate.rateType, noRateOnPaymentDay: paymentRate.noRateOnPaymentDay,
          debtAmount: conversion.debtAmount, debtCurrency,
          ...(paymentRate.basis ? { basis: paymentRate.basis } : {}),
        },
      } : {};

      // 7) Bekletme HELD → RELEASED (koşullu; count=1 değilse yarış)
      const releasedAt = new Date();
      const released = await tx.collectionAllocationHold.updateMany({
        where: { id: hold.id, tenantId, status: 'HELD' },
        data: {
          status: 'RELEASED',
          releasedLedgerEntryId: ledger.ledgerEntry.id,
          releasedOnBehalfCaseDebtorId: caseDebtorId,
          releasedAt,
          releasedById: actorUserId,
          metadata: {
            // Borçlusuz tamamlanabilen tek bekletme budur; neden kayıtta kalır (veritabanı kuralı da buna bakar)
            ...(ratePending ? { details: { reasonCode: PAYMENT_RATE_PENDING_HOLD_CODE, debtCurrency } } : {}),
            collectionAmount: holdAmount,
            allocatedAmount: settled.allocatedAmount,
            ...allocatedCurrency,
            overpaymentId: settled.overpaymentId ?? null,
            heldOverpaymentAmount: settled.heldOverpaymentAmount,
            commandId: trace.commandId,
            correlationId: trace.correlationId,
          },
        },
      });
      if (released.count !== 1) {
        throw new ConflictException({ code: 'ALLOCATION_HOLD_RACE', message: 'Bekletme eşzamanlı değişti; tamamlama uygulanmadı.' });
      }

      // 8) Olay (deterministik id → ikinci yayın outbox tekilliğine takılır) + denetim
      const completedEventId = paymentAllocationCompletedEventId(tenantId, input.collectionId);
      await this.domainEventIngestService.appendInTransaction(tx, {
        header: {
          eventId: completedEventId,
          aggregateType: 'Case',
          aggregateId: input.caseId,
          eventType: PAYMENT_ALLOCATION_COMPLETED_EVENT,
          occurredAt: releasedAt.toISOString(),
          occurredAtConfidence: 'SYSTEM_VERIFIED',
          actor: { type: 'HUMAN', userId: actorUserId },
          causedBy: paymentEventId,
          correlationId: trace.correlationId,
          commandId: trace.commandId,
          ...(trace.causationId ? { causationId: trace.causationId } : {}),
          tenantId,
        },
        payload: {
          tenantId,
          caseId: input.caseId,
          collectionId: input.collectionId,
          allocationHoldId: hold.id,
          onBehalfCaseDebtorId: caseDebtorId,
          ledgerEntryId: ledger.ledgerEntry.id,
          allocatedAmount: settled.allocatedAmount,
          ...allocatedCurrency,
          ...paymentRateEvidence,
          heldOverpaymentAmount: settled.heldOverpaymentAmount,
          currency,
          completedAt: releasedAt.toISOString(),
        },
      });
      await logCollectionMutationInTransaction(this.auditService, tx, {
        tenantId,
        collectionId: input.collectionId,
        action: COLLECTION_AUDIT_ACTION.ALLOCATION_COMPLETED,
        trace,
        evidence: {
          caseId: input.caseId,
          status: collection.status,
          actor: { type: 'HUMAN', userId: actorUserId },
          amount: String(holdAmount),
          currency,
          occurredAt: releasedAt.toISOString(),
          ledgerEntryIds: [ledger.ledgerEntry.id],
          ledgerAllocationCount: settled.ledgerAllocationCount,
          eventId: completedEventId,
          outboxIdempotencyKey: `evt:${completedEventId}`,
          overpaymentId: settled.overpaymentId,
          allocationHoldId: hold.id,
          onBehalfCaseDebtorId: caseDebtorId ?? undefined,
          ...paymentRateEvidence,
        },
      });

      return {
        collectionId: input.collectionId,
        allocationHoldId: hold.id,
        status: 'RELEASED' as const,
        replayed: false,
        onBehalfCaseDebtorId: caseDebtorId,
        ledgerEntryId: ledger.ledgerEntry.id,
        allocatedAmount: settled.allocatedAmount,
        ...allocatedCurrency,
        heldOverpaymentAmount: settled.heldOverpaymentAmount,
        ledgerAllocationCount: settled.ledgerAllocationCount,
      };
    });
  }

  private async completionReplayResult(tx: Prisma.TransactionClient, tenantId: string, collectionId: string, holdId: string) {
    const hold = await tx.collectionAllocationHold.findFirstOrThrow({ where: { id: holdId, tenantId } });
    const allocationCount = hold.releasedLedgerEntryId
      ? await tx.ledgerAllocation.count({ where: { ledgerEntryId: hold.releasedLedgerEntryId } })
      : 0;
    const meta = (hold.metadata as Record<string, unknown> | null) ?? {};
    return {
      collectionId,
      allocationHoldId: hold.id,
      status: 'RELEASED' as const,
      replayed: true,
      onBehalfCaseDebtorId: hold.releasedOnBehalfCaseDebtorId,
      ledgerEntryId: hold.releasedLedgerEntryId,
      allocatedAmount: toFiniteAmount(meta.allocatedAmount),
      ...(meta.allocatedCurrency ? { allocatedCurrency: String(meta.allocatedCurrency) } : {}),
      heldOverpaymentAmount: toFiniteAmount(meta.heldOverpaymentAmount),
      ledgerAllocationCount: allocationCount,
    };
  }

  private async validateCaseDebtorForCollectionInTx(
    tx: any,
    tenantId: string,
    caseId: string,
    caseDebtorId?: string | null,
  ) {
    if (caseDebtorId === undefined || caseDebtorId === null) return;

    if (caseDebtorId.trim() === "") {
      throw new BadRequestException("Tahsilat borçlu bağlantısı geçersiz");
    }

    try {
      await this.caseDebtorLifecycleGuard.assertActiveByCaseDebtorId(
        tenantId,
        caseDebtorId,
        {
          expectedCaseId: caseId,
          prisma: tx,
        }
      );
    } catch (error) {
      if (error instanceof NotFoundException) {
        throw new BadRequestException("Tahsilat borçlu bağlantısı geçersiz");
      }
      throw error;
    }
  }

  // ==================== CRUD İŞLEMLERİ (eski, tx-dışı) ====================

  /**
   * Yeni tahsilat oluştur
   *
   * Sprint 2B: Transaction-wrapped + PAYMENT_RECEIVED event append
   * HR-39: Same-tx (collection + event + outbox)
   * HR-44: Outbox same-tx
   * HR-45: Rollback guarantee
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CollectionController.create() → POST /collections (doğrudan tahsilat oluşturma)
  /// - CaseService.createCollection() → POST /cases/:id/collections (dosya detayından tahsilat ekleme)
  /// - BankService.matchTransaction() → POST /bank/transactions/:id/match (banka hareketinden tahsilat oluşturma)
  /// - ThirdPartyService.addExternalCaseCollection() → POST /external-cases/:id/collection (alacak haczi tahsilatını ana dosyaya yansıtma)
  /// </remarks>
  async create(
    tenantId: string,
    dto: CreateCollectionDto,
    userId?: string,
    requestContext: CollectionRequestContext = {},
    transactionClient?: Prisma.TransactionClient,
    /** S32-A: yalnız reenterCancelled() verir; istek gövdesinden gelmez. */
    reentry?: { replacesCollectionId: string; reentryReason: string },
  ) {
    const traceSeed = createCollectionMutationTrace(
      requestContext.correlationId,
      requestContext.causationId,
      requestContext.producer,
    );
    const command = resolveCanonicalCollectionReceiptCommand({
      tenantId,
      dto,
      userId,
      requestContext,
      trace: traceSeed,
    });
    const trace = command.trace;
    const currencyWritten = Boolean(dto.currency); // komut yazılmayan para birimini TRY yapar; döviz dosyasında açıkça yazılmalıdır
    tenantId = command.tenantId;
    // S22-A: geçersiz borç seçimi yok sayılmaz, hiçbir kayıt oluşmadan durur
    const designation = readDebtDesignation(command.dto.debtDesignation, command.dto);
    dto = { ...command.dto, debtDesignation: designation };
    const actor = command.actor;
    const semanticEvidence = buildCollectionSemanticCommandEvidence({
      tenantId,
      dto,
      actor,
      producer: command.producer,
      requestContext,
    });

    // Late-entry warning (audit flag, no reject)
    const daysDiff = Math.floor(
      (Date.now() - new Date(dto.date).getTime()) / (1000 * 60 * 60 * 24)
    );
    if (daysDiff > 30) {
      this.logger.warn(
        `Late payment entry: ${daysDiff} days old (case=${dto.caseId}, source=${dto.sourceType || 'MANUAL'})`
      );
    }

    // ── P0-1 (S9): idempotencyKey zorunlu — eksik/boş key ile tahsilat kaydedilemez ──
    if (!dto.idempotencyKey) {
      throw new BadRequestException(
        "idempotencyKey zorunlu — tahsilat kaydı için gerekli",
      );
    }

    // ── P0-1: idempotent fast-path (tx öncesi hızlı yol) ────────────────────
    //  Aynı (tenant, idempotencyKey) → aynı full semantic command ise mevcut tahsilat
    //  döner; farklı komut IDEMPOTENCY_SEMANTIC_CONFLICT ile fail-closed kalır.
    const preExisting = transactionClient
      ? await this.findByIdempotencyKeyTx(transactionClient, tenantId, dto.idempotencyKey)
      : await this.findByIdempotencyKey(tenantId, dto.idempotencyKey);
    if (preExisting) {
      try {
        assertCollectionSemanticReplay(preExisting, semanticEvidence);
      } catch (error) {
        if (
          !transactionClient &&
          error instanceof CollectionIdempotencyConflictError
        ) {
          await this.auditCollectionIdempotencyConflict({
            tenantId,
            idempotencyKey: dto.idempotencyKey,
            collectionId: preExisting.id,
            actor,
            error,
          });
        }
        throw error;
      }
      return this.findById(tenantId, preExisting.id, transactionClient);
    }

    try {
      const createInTransaction = async (tx: Prisma.TransactionClient) => {
      // Soru 17 (B) / 61 (A): insanın yazdığı tahsilatta izin ilk kilittir; sistem üreticisinin mali izni yoktur, aranmaz.
      if (actor.type === 'HUMAN') await assertClientFinanceVisibleInTx(tx, tenantId, actor.userId, { cases: { id: dto.caseId } });
      // ── P0-1: advisory xact lock (tenant+key) → aynı-key eşzamanlı create'ler ──
      //  SERIALIZE olur; farklı-key (meşru ikinci ödeme) contend ETMEZ. Lock altında
      //  re-check + payload-conflict guard: race'te ikinci istek P2002 yerine replay döner.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${
        `collection:idem:${tenantId}:${dto.idempotencyKey}`
      }))`;
      const lockedDup = await this.findByIdempotencyKeyTx(tx, tenantId, dto.idempotencyKey);
      if (lockedDup) {
        assertCollectionSemanticReplay(lockedDup, semanticEvidence);
        return lockedDup;
      }

      // ── 1. Case status check (closed-case reject) ───────────────────────
      const caseData = await tx.case.findFirst({
        where: { id: dto.caseId, tenantId },
        select: { id: true, caseStatus: true, currency: true, fxClaimForm: true },
      });

      if (!caseData) {
        throw new NotFoundException("Dosya bulunamadı");
      }

      const closedRefusal = () => new BadRequestException(
        "Kapalı dosyaya tahsilat eklenemez. Önce dosyayı yeniden açın (CASE_REOPENED)."
      );
      if (isClosedForCollection(caseData.caseStatus)) throw closedRefusal();

      assertNotSecurityDeposit(dto); // soru 25-A: teminat kendiliğinden ödeme sayılmaz

      // ── RCV-COL-CURRENCY-BOUNDARY-01: ilk finansal write öncesi fail-closed ──
      // Ratifiye bir FX/conversion contract'ı yokken Collection, Case ve allocation
      // girdileri tek currency taşır. Omitted Collection currency mevcut backward-
      // compatible TRY semantiğini korur; non-TRY Case için explicit eşleşme gerekir.
      const currency = String(dto.currency || 'TRY');
      const caseCurrency = String(caseData.currency || 'TRY');
      const writtenCurrency = currencyWritten ? currency : undefined;
      const currencyRefusal = collectionCurrencyRefusal({ collectionCurrency: writtenCurrency, caseCurrency, fxClaimForm: caseData.fxClaimForm });
      if (currencyRefusal) throw new BadRequestException(currencyRefusal);

      // ── COL-LOCK-001: canonical allocation concurrency authority ─────────
      // Tenant-scoped Case doğrulamasından sonra, ilk allocation-sensitive ClaimItem
      // okumasından önce aynı case'i serialize et. Lock transaction commit/rollback'una
      // kadar tutulur; hata fail-closed olarak bütün Collection transaction'ını geri alır.
      await tx.$executeRaw`
        /* COL-LOCK-001: canonical allocation lock */
        SELECT pg_advisory_xact_lock(hashtextextended(${dto.caseId}, 0))
      `;
      if (await isCaseClosedUnderLock(tx, tenantId, dto.caseId)) throw closedRefusal();
      if (dto.sourceType === CollectionSource.EXTERNAL_CASE) await holdExternalCaseForReceiptInTx(tx, tenantId, dto.caseId, String(dto.sourceId));
      if (designation) await assertDesignatedDebt(tx, { tenantId, caseId: dto.caseId }, designation);

      const activeAllocationItems = await tx.claimItem.findMany({
        where: { tenantId, caseId: dto.caseId, status: 'ACTIVE' },
        select: { currency: true, isAllDebtorsLiable: true, liableDebtorIds: true },
      });
      // Talep biçimi kilitten önce okundu; bu arada değişmiş olabilir
      const claim = caseCurrency === 'TRY' ? null : await tx.case.findFirst({ where: { id: dto.caseId, tenantId }, select: { currency: true, fxClaimForm: true, fxRate: true, exchangeDate: true } });
      const fxClaimForm = claim?.fxClaimForm;
      const itemCurrencyRefusal = collectionCurrencyRefusal({
        collectionCurrency: writtenCurrency, caseCurrency, fxClaimForm, itemCurrencies: activeAllocationItems.map((claimItem) => claimItem.currency),
      });
      if (itemCurrencyRefusal) throw new BadRequestException(itemCurrencyRefusal);
      // S7-A: döviz alacağına TL ödeme, S52-A: TL'ye çevrilmiş alacağa döviz ödeme; kuru yazılana kadar hiçbir borca sayılmaz
      const debtCurrency = debtCurrencyOf({ caseCurrency, fxClaimForm });
      const awaitsPaymentRate = currency !== debtCurrency;
      const convertedDebt = convertedDebtOf(claim);
      const debtRefusal = awaitsPaymentRate ? null : convertedDebtRefusal(convertedDebt, turkeyCalendarDate(new Date(dto.date)));
      if (debtRefusal) throw new BadRequestException({ ...debtRefusal, message: debtRefusal.message.replace('ödeme borca sayılmadı', 'ödeme kaydedilmedi').replace('Ödeme borca sayılmadı', 'Ödeme kaydedilmedi') });
      const sharedLiability = awaitsPaymentRate || convertedDebt ? await sharedLiabilityRefusal(tx, { tenantId, caseId: dto.caseId }) : null;
      if (sharedLiability) throw new BadRequestException({ code: PAYMENT_RATE_SHARED_LIABILITY, message: sharedLiability });

      // ── 2. Duplicate pre-check (external source) ────────────────────────
      await this.validateCaseDebtorForCollectionInTx(tx, tenantId, dto.caseId, dto.caseDebtorId);
      // K3-L (owner kararı 2026-09-29): gerçekleşmiş tahsilat REDDEDİLMEZ. Hesabına ödeme yapılan borçlu (Debtor.id)
      // belirsizse veya sorumlu olduğu kalem yoksa tahsilat kaydedilir, otomatik mahsup BEKLETİLİR.
      const allocationScope = await this.resolveAllocationScopeInTx(
        tx,
        tenantId,
        dto.caseId,
        dto.caseDebtorId,
        activeAllocationItems,
      );
      const onBehalfDebtorId = allocationScope.onBehalfDebtorId;
      // Seçimli dosyada mahsup motoru da bekletme kararı verebilir (sorumluluk sınırını aşan, ayrılamayan ödeme).
      let allocationHold: AllocationHoldReason | null = awaitsPaymentRate ? PAYMENT_RATE_PENDING_HOLD_REASON : allocationScope.holdReason;
      const restrictedSourceOrChannel = hasRestrictedSourceOrChannel(dto);

      if (dto.sourceType && EXTERNAL_SOURCES.has(dto.sourceType) && dto.sourceId) {
        const existing = await (tx as any).collection.findFirst({
          where: {
            caseId: dto.caseId,
            sourceType: dto.sourceType,
            sourceId: dto.sourceId,
            status: { not: CollectionStatus.CANCELLED },
          },
        });
        if (existing) {
          throw new ConflictException(
            'Aynı kaynaktan gelen bu ödeme dosyada zaten kayıtlı; ikinci kez kaydedilmedi.'
          );
        }
      }

      // ── 3. Collection row create ────────────────────────────────────────
      const confirmedAt = resolveCollectionConfirmedAt({
        currentConfirmedAt: null,
        nextStatus: CollectionStatus.CONFIRMED,
        serverNow: new Date(),
      });
      const collection = await (tx as any).collection.create({
        data: {
          tenantId,
          caseId: dto.caseId,
          caseDebtorId: dto.caseDebtorId,
          amount: dto.amount,
          currency,
          type: dto.type,
          channel: dto.channel || "BANKA",
          date: new Date(dto.date),
          valueDate: dto.valueDate ? new Date(dto.valueDate) : undefined,
          sourceType: dto.sourceType,
          sourceId: dto.sourceId,
          description: dto.description,
          receiptNo: dto.receiptNo,
          bankName: dto.bankName,
          accountNo: dto.accountNo,
          notes: dto.notes,
          // K3-L kaynak kimlikleri (gönderen / ileten) — borçlu kimliğinden ayrı
          payerName: dto.payerName,
          forwardingOfficeName: dto.forwardingOfficeName,
          ...(designation ? {
            designatedClaimItemId: designation.claimItemId,
            designationBasis: designation.basis,
            designationNoticeDate: designation.noticeDate ? new Date(`${designation.noticeDate}T00:00:00.000Z`) : null,
          } : {}),
          ...(reentry ?? {}),
          status: CollectionStatus.CONFIRMED,
          confirmedAt,
          idempotencyKey: dto.idempotencyKey,
          commandFingerprintVersion: semanticEvidence.fingerprintVersion,
          commandFingerprint: semanticEvidence.commandFingerprint,
          commandCanonicalPayload: semanticEvidence.commandCanonicalPayload,
          createdById: userId,
        },
      });
      const persistedConfirmedAt = assertCollectionConfirmedAtInvariant(
        String(collection.status),
        collection.confirmedAt,
      );
      if (!persistedConfirmedAt || !confirmedAt || persistedConfirmedAt.getTime() !== confirmedAt.getTime()) {
        throw new Error("COLLECTION_CONFIRMED_AT_PERSISTENCE_MISMATCH");
      }

      const recordedJournalEntryId = await this.writeCollectionRecordedJournal(
        tx,
        tenantId,
        userId,
        collection,
        trace,
      );

      // ── 4. PAYMENT_RECEIVED event append (HR-39: same-tx) ───────────────
      const confidence = mapSourceToConfidence(dto.sourceType as CollectionSource);
      const paymentEventId = randomUUID();

      await this.domainEventIngestService.appendInTransaction(tx, {
        header: {
          eventId: paymentEventId,
          aggregateType: 'Case',
          aggregateId: dto.caseId,
          eventType: 'PAYMENT_RECEIVED',
          occurredAt: new Date(dto.date).toISOString(),
          occurredAtConfidence: confidence,
          occurredAtEvidence: confidence === 'EXTERNAL_SIGNED' ? (dto.sourceId || undefined) : undefined,
          actor,
          correlationId: trace.correlationId,
          commandId: trace.commandId,
          causationId: trace.causationId,
          tenantId,
        },
        payload: {
          amount: dto.amount,
          currency,
          paymentDate: new Date(dto.date).toISOString(),
          channel: dto.channel || 'BANKA',
          sourceType: dto.sourceType || 'MANUAL',
          sourceId: dto.sourceId,
          sourceIdentity: command.sourceIdentity,
          producer: command.producer,
          forDebtorId: dto.caseDebtorId,
          description: dto.description,
          bankName: dto.bankName,
          receiptNo: dto.receiptNo,
          // K3-L: gönderen ve ileten icra dairesi (forDebtorId = hesabına ödeme yapılan borçlu; ayrı kimlikler)
          payerName: dto.payerName,
          forwardingOfficeName: dto.forwardingOfficeName,
          collectionId: collection.id,
        },
      });

      const ledgerEntryIds: string[] = [];
      let overpaymentId: string | undefined;
      let allocationHoldId: string | undefined;
      let heldOverpaymentAmount = 0;
      let ledgerAllocationCount = 0;

      // ── 5. G3a: KANONİK ledger forward write (LedgerAllocation = legal SoT) ──
      // Aynı tx; case'te ACTIVE ClaimItem varsa LedgerEntry+LedgerAllocation üretilir
      // (P-0 allocator tek otorite; sıra düzeltmesi PR-AO). Kalem yoksa S5(i): ledger
      // yazılmaz, intake+event KORUNUR, diagnostic loglanır.
      if (allocationHold) {
        // K3-L: mahsup BEKLETİLİR — defter yazılmaz; bekletme kaydı (fazla ödeme DEĞİL) tutarı, kaynağı ve sebebi korur.
        allocationHoldId = await this.holdCollectionAllocationInTx(tx, {
          tenantId,
          caseId: dto.caseId,
          collectionId: collection.id,
          amount: dto.amount,
          currency,
          userId,
          holdReason: allocationHold,
          ...(awaitsPaymentRate ? { details: { reasonCode: PAYMENT_RATE_PENDING_HOLD_CODE, debtCurrency } } : {}),
        });
        this.logger.warn(
          `collection allocation held (case=${dto.caseId}, collection=${collection.id}, reason=${allocationHold})`,
        );
      } else if (this.summaryEngine) {
        const ledger = await this.summaryEngine.allocatePaymentToLedgerInTx(
          tx,
          tenantId,
          dto.caseId,
          dto.amount,
          {
            entryDate: new Date(dto.date),
            description: dto.description,
            referenceNo: dto.receiptNo,
            sourceType: dto.sourceType,
            collectionId: collection.id,
            correlationId: trace.correlationId,
            commandId: trace.commandId,
            causationId: trace.causationId,
            producer: command.producer,
            onBehalfDebtorId,
            onBehalfCaseDebtorId: dto.caseDebtorId ?? null,
            designatedClaimItemId: designation?.claimItemId ?? null,
            // Dar fazla ödeme istisnası haciz / icra dairesi kaynağına UYGULANMAZ (mevcut kuralları değişmez).
            liabilityExcessAllowed: !restrictedSourceOrChannel,
            // Kalan tutar kalıcı bir fazla ödeme / bekletme kaydına alınamıyorsa (borçlu belirtilmiş ya da haciz - icra
            // dairesi; PaymentDesignation COL/OD-19 açık) defter YAZILMADAN dur: kısmi PAYMENT / mahsup bırakılmaz.
            refuseUnreconcilableRemainder: hasUnsupportedRestrictedPaymentSignal(dto),
          },
        );
        if (!ledger.allocated && ledger.reason === 'ACCRUED_INTEREST_NOT_COVERED') {
          // YR-4: işlemiş faiz kalemlerde karşılanmıyor ya da hesaplanamıyor → tahsilat kaydı korunur, TAMAMI bekletilir.
          // `allocationHold` dolu olduğundan aşağıdaki gölge ve elle dağıtım da yazılmaz.
          allocationHold = ACCRUED_INTEREST_NOT_COVERED_HOLD_REASON;
          allocationHoldId = await this.holdCollectionAllocationInTx(tx, {
            tenantId,
            caseId: dto.caseId,
            collectionId: collection.id,
            amount: dto.amount,
            currency,
            userId,
            holdReason: allocationHold,
            details: {
              reasonCode: ACCRUED_INTEREST_NOT_COVERED_HOLD_CODE,
              basis: ledger.accruedInterest?.reason ?? null,
              asOfDate: ledger.accruedInterest?.asOfDate ?? null,
              accruedInterest: ledger.accruedInterest?.accruedInterest ?? null,
              claimedInterest: ledger.accruedInterest?.claimedInterest ?? null,
              onBehalfCaseDebtorId: dto.caseDebtorId ?? null,
            },
          });
          this.logger.warn(
            `collection allocation held (case=${dto.caseId}, collection=${collection.id}, reason=${ACCRUED_INTEREST_NOT_COVERED_HOLD_CODE}, ` +
              `basis=${ledger.accruedInterest?.reason ?? 'UNKNOWN'})`,
          );
        }
        if (!ledger.allocated && ledger.reason === 'UNRECONCILED_REMAINDER') {
          const allocatable = ledger.unreconciled?.plannedAllocatedAmount ?? 0;
          const excess = ledger.unreconciled?.excessAmount ?? 0;
          if (!isExternalRealizedReceipt(dto)) {
            // Elle girilen, borçlu belirtilmiş ödeme: işlem kesinleşmeden REDDEDİLİR. Collection, yevmiye, ödeme olayı ve
            // idempotency kaydı aynı işlemde yazıldığı için hiçbiri kalmaz (hata işlemi geri alır).
            throw new ConflictException({
              code: 'COLLECTION_DEBTOR_PAYMENT_EXCEEDS_ALLOCATABLE',
              message:
                `Borçlu hesabına belirtilmiş ödeme (${formatTl(toFiniteAmount(dto.amount))}), alacak kalemlerinde mevcut kurallarla ` +
                `mahsup edilebilen tutarı (${formatTl(allocatable)}) ${formatTl(excess)} aşıyor. Bu kalemlerde paylı / tutarla sınırlı ` +
                `sorumluluk seçimi bulunmadığı için aşan tutar borçlu adına fazla ödeme olarak ayrılamaz; ödeme KAYDEDİLMEDİ ve hiçbir ` +
                `mali kayıt oluşmadı. Ödeme tutarını mahsup edilebilir tutara indirin, ödemeyi borçlu belirtmeden (dosya düzeyi) ` +
                `kaydedin ya da önce ilgili kalemlerde borçlu sorumluluğunu seçin.`,
              collectionAmount: toFiniteAmount(dto.amount),
              allocatableAmount: allocatable,
              excessAmount: excess,
              currency,
              onBehalfCaseDebtorId: dto.caseDebtorId ?? null,
              reasons: ['NO_SHARE_OR_CAP_SELECTION', 'REMAINDER_NOT_PERSISTABLE'],
            });
          }
          // Haricî kaynaklı GERÇEKLEŞMİŞ tahsilat yok sayılmaz ve silinmez: kaydedilir, TAMAMI mevcut bekletme
          // mekanizmasıyla tutulur; hiçbir kaleme düşülmez, tutar kaybolmaz (defter yazımı yok).
          allocationHold = PAYMENT_EXCEEDS_ALLOCATABLE_HOLD_REASON;
          allocationHoldId = await this.holdCollectionAllocationInTx(tx, {
            tenantId,
            caseId: dto.caseId,
            collectionId: collection.id,
            amount: dto.amount,
            currency,
            userId,
            holdReason: allocationHold,
            details: {
              reasonCode: PAYMENT_EXCEEDS_ALLOCATABLE_HOLD_CODE,
              basis: 'NO_SHARE_OR_CAP_SELECTION',
              onBehalfCaseDebtorId: dto.caseDebtorId ?? null,
              allocatableAmount: allocatable,
              excessAmount: excess,
              restrictedSourceOrChannel,
              sourceType: dto.sourceType ?? null,
              channel: dto.channel ?? null,
              excludedOutstanding: ledger.excludedOutstanding,
            },
          });
          this.logger.warn(
            `collection allocation held (case=${dto.caseId}, collection=${collection.id}, reason=${PAYMENT_EXCEEDS_ALLOCATABLE_HOLD_CODE})`,
          );
        }
        if (!ledger.allocated && ledger.reason === 'LIABILITY_LIMIT_EXCEEDED') {
          // Seçimlik sorumluluk (owner güvenlik düzeltmesi 1): ödeme borçlunun sorumluluğunu aşıyor ve aşan tutar fazla
          // ödeme olarak AYRILAMIYOR (haciz / icra dairesi kaynağı ya da güvenilmeyen dağıtım). Eski yola düşülmez:
          // gerçekleşmiş tahsilat kaydedilir, TAMAMI mahsup bekletmeye alınır; hiçbir kaleme düşülmez, tutar kaybolmaz.
          // Kayıtlı neden eski sürümün okuyabildiği değerdir; ayrıntı kodu metadata'dadır (geri dönüş güvenliği).
          allocationHold = LIABILITY_LIMIT_EXCEEDED_HOLD_REASON;
          allocationHoldId = await this.holdCollectionAllocationInTx(tx, {
            tenantId,
            caseId: dto.caseId,
            collectionId: collection.id,
            amount: dto.amount,
            currency,
            userId,
            holdReason: allocationHold,
            details: {
              reasonCode: LIABILITY_LIMIT_EXCEEDED_HOLD_CODE,
              onBehalfCaseDebtorId: dto.caseDebtorId ?? null,
              debtorCapacityAmount: ledger.liability?.plannedAllocatedAmount ?? null,
              excessAmount: ledger.liability?.excessAmount ?? null,
              restrictedSourceOrChannel,
              excludedOutstanding: ledger.excludedOutstanding,
            },
          });
          this.logger.warn(
            `collection allocation held (case=${dto.caseId}, collection=${collection.id}, reason=${LIABILITY_LIMIT_EXCEEDED_HOLD_CODE})`,
          );
        }
        if (ledger.allocated && ledger.ledgerEntry) {
          const settled = await this.settleLedgerAllocationInTx(tx, {
            tenantId,
            caseId: dto.caseId,
            collectionId: collection.id,
            collectionAmount: toFiniteAmount(dto.amount),
            currency,
            debtCurrency,
            restrictedPaymentSignal: hasUnsupportedRestrictedPaymentSignal(dto),
            restrictedDetails: { caseDebtorId: dto.caseDebtorId, sourceType: dto.sourceType, channel: dto.channel },
            liabilityAttribution:
              ledger.liability?.shareOrCapBound && dto.caseDebtorId
                ? { caseDebtorId: dto.caseDebtorId, restrictedSourceOrChannel }
                : null,
            paymentEventId,
            userId,
            trace,
            ledger,
          });
          ledgerEntryIds.push(ledger.ledgerEntry.id);
          ledgerAllocationCount = settled.ledgerAllocationCount;
          if (settled.overpaymentId) overpaymentId = settled.overpaymentId;
          heldOverpaymentAmount = settled.heldOverpaymentAmount;
        }
        if (!ledger.allocated && !allocationHold) {
          this.logger.warn(
            `case has no claimItems; payment not ledger-allocated ` +
              `(case=${dto.caseId}, collection=${collection.id}, reason=${ledger.reason})`,
          );
        }
      } else {
        this.logger.warn(
          `SummaryEngine not injected; payment not ledger-allocated ` +
            `(case=${dto.caseId}, collection=${collection.id})`,
        );
      }

      // ── 6. Auto-allocate (CollectionAllocation = geçici compat/gölge, S2) ───
      //  ⚠ Çift-sayım YASAK: bu projeksiyon legal SoT DEĞİL; okuma yüzeyleri
      //  G3b'de ledger'a taşınacak. Şimdilik geriye-uyum için korunuyor.
      // K3-L: mahsup bekletilen tahsilatta gölge projeksiyon da YAZILMAZ (mahsup yapılmış gibi görünmesin).
      if (dto.autoAllocate !== false && !allocationHold) {
        await this.autoAllocateInTx(tx, tenantId, collection.id, dto.amount);
      }

      // ── 7. Manual allocations (CollectionAllocation compat, S2) ─────────
      if (!allocationHold && dto.allocations && dto.allocations.length > 0) {
        for (const alloc of dto.allocations) {
          await (tx as any).collectionAllocation.create({
            data: {
              collectionId: collection.id,
              allocationType: alloc.allocationType,
              amount: alloc.amount,
              description: alloc.description,
            },
          });
        }
      }

      if (
        ledgerAllocationCount > 0 &&
        (dto.autoAllocate !== false || (dto.allocations?.length ?? 0) > 0)
      ) {
        await this.diagnoseCollectionAllocationProjectionInTx(tx, {
          tenantId,
          caseId: dto.caseId,
          collectionId: collection.id,
          currency,
          heldOverpaymentAmount,
        });
      }

      await logCollectionMutationInTransaction(this.auditService, tx, {
        tenantId,
        collectionId: collection.id,
        action: COLLECTION_AUDIT_ACTION.CREATE,
        trace,
        evidence: {
          caseId: collection.caseId,
          status: collection.status,
          actor,
          amount: collection.amount?.toString?.() ?? String(collection.amount),
          currency,
          occurredAt: coerceDate(collection.createdAt, collection.date).toISOString(),
          confirmedAt: persistedConfirmedAt.toISOString(),
          journalEntryIds: [recordedJournalEntryId],
          ledgerEntryIds,
          ledgerAllocationCount,
          eventId: paymentEventId,
          outboxIdempotencyKey: `evt:${paymentEventId}`,
          overpaymentId,
          allocationHoldId,
          designatedClaimItemId: designation?.claimItemId,
          designationBasis: designation?.basis,
          replacesCollectionId: reentry?.replacesCollectionId,
        },
      });

      return collection;
      };
      const result = transactionClient
        ? await createInTransaction(transactionClient)
        : await this.prisma.$transaction(createInTransaction);
      return this.findById(tenantId, result.id, transactionClient);
    } catch (e: unknown) {
      // Harici transaction sahibi rollback/retry authority'sidir. Failed interactive
      // transaction client ile tx-disina kacarak replay aramasi yapilmaz.
      if (transactionClient) throw e;

      if (e instanceof CollectionIdempotencyConflictError) {
        const row = await this.findByIdempotencyKey(
          tenantId,
          dto.idempotencyKey,
        );
        await this.auditCollectionIdempotencyConflict({
          tenantId,
          idempotencyKey: dto.idempotencyKey,
          collectionId: row?.id,
          actor,
          error: e,
        });
        throw e;
      }

      // ── P0-1: idempotencyKey race → P2002 → idempotent replay ──────────────
      //  Lock'a rağmen kalan yarış (veya external dedup index) P2002 üretirse:
      //  key ile mevcut satır bulunursa replay; yoksa external dup → conflict.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
        const row = await this.findByIdempotencyKey(tenantId, dto.idempotencyKey);
        if (row) {
          try {
            assertCollectionSemanticReplay(row, semanticEvidence);
          } catch (error) {
            if (error instanceof CollectionIdempotencyConflictError) {
              await this.auditCollectionIdempotencyConflict({
                tenantId,
                idempotencyKey: dto.idempotencyKey,
                collectionId: row.id,
                actor,
                error,
              });
            }
            throw error;
          }
          return this.findById(tenantId, row.id);
        }
        // meta.target ile ayrıştır: yalnız external-dedup index'i (source_dedupe)
        // DUPLICATE_EXTERNAL_PAYMENT'a çevrilir; ilgisiz P2002 aynen fırlatılır
        // (yanlış etiketleme yok — truthful-audit ilkesi).
        const target = String((e.meta as { target?: unknown } | undefined)?.target ?? "");
        if (target.includes("source_dedupe") || target.includes("sourceId")) {
          throw new ConflictException({
            code: "DUPLICATE_EXTERNAL_PAYMENT",
            message:
              "Aynı dış-kaynak tahsilatı (sourceType/sourceId) bu dosyada zaten kayıtlı",
          });
        }
      }
      throw e;
    }
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CollectionService.create() → idempotent fast-path (tx öncesi) + P2002 replay
  /// </remarks>
  private async findByIdempotencyKey(tenantId: string, idempotencyKey: string) {
    return (this.prisma.collection as any).findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
      select: IDEMPOTENCY_PAYLOAD_SELECT,
    });
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CollectionService.create() → advisory-lock altında race re-check
  /// </remarks>
  private async findByIdempotencyKeyTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    idempotencyKey: string,
  ) {
    return (tx as any).collection.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
      select: IDEMPOTENCY_PAYLOAD_SELECT,
    });
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CollectionService.create() → standalone replay/conflict yolları
  /// </remarks>
  private async auditCollectionIdempotencyConflict(input: {
    tenantId: string;
    idempotencyKey: string;
    collectionId?: string;
    actor: ReturnType<typeof resolveCanonicalCollectionReceiptCommand>['actor'];
    error: CollectionIdempotencyConflictError;
  }): Promise<void> {
    await this.auditService.log({
      tenantId: input.tenantId,
      action: 'COLLECTION_IDEMPOTENCY_SEMANTIC_CONFLICT',
      entityType: 'COLLECTION',
      entityId: input.collectionId,
      userId:
        input.actor.type === 'HUMAN' ? input.actor.userId : undefined,
      actorType:
        input.actor.type === 'HUMAN' ? 'USER' : input.actor.type,
      reasonCode: input.error.reason,
      description: 'Collection semantic idempotency conflict rejected.',
      metadata: {
        idempotencyKeyDigest: digestIdempotencyKey(input.idempotencyKey),
        existingFingerprint: input.error.existingFingerprint,
        incomingFingerprint: input.error.incomingFingerprint,
        fingerprintVersion: input.error.fingerprintVersion,
        actorAuthorityDigest: digestCollectionActorAuthority(input.actor),
        operation: 'CREATE_COLLECTION_RECEIPT',
      },
    });
  }

  /**
   * Tahsilat getir
   */
  async findById(
    tenantId: string,
    id: string,
    transactionClient?: Prisma.TransactionClient,
  ) {
    const client = transactionClient ?? this.prisma;
    const collection = await (client.collection as any).findFirst({
      where: { id, tenantId },
      include: {
        case: {
          select: { id: true, fileNumber: true, executionFileNumber: true },
        },
        allocations: true,
      },
    });

    if (!collection) {
      throw new NotFoundException("Tahsilat bulunamadı");
    }

    return collection;
  }

  /**
   * Dosya için tahsilatları getir
   */
  async findByCaseId(tenantId: string, caseId: string) {
    return (this.prisma.collection as any).findMany({
      where: { tenantId, caseId, status: { not: CollectionStatus.CANCELLED } },
      include: {
        allocations: true,
      },
      orderBy: [{ date: "desc" }, { id: "desc" }],
    });
  }

  /**
   * S32-A: iptal edilmiş tahsilatı (haricî dosya makbuzu ve banka hareketi dahil) aynı bilgilerle, gerekçeyle ve bir kez yeniden
   * kaydeder. Yeni kayıt iptal edilene bağlıdır; mahsup, yevmiye, ödeme olayı ve denetim izi olağan kayıt yolundan (create) yazılır.
   *
   * <remarks>Çağrıldığı yerler: CaseController.reenterCollection() → POST /cases/:id/collections/:collectionId/reentry.</remarks>
   */
  async reenterCancelled(
    tenantId: string,
    input: { caseId: string; collectionId: string; reason: unknown; confirmedNotSecurityDeposit?: boolean },
    actorUserId: string,
    correlationId?: string,
  ) {
    const reason = readReentryReason(input.reason);
    try {
      const created = await this.prisma.$transaction(async (tx) => {
        await assertClientFinanceVisibleInTx(tx, tenantId, actorUserId, { cases: { id: input.caseId } });
        await tx.$executeRaw`
          /* COL-LOCK-001: canonical allocation lock */
          SELECT pg_advisory_xact_lock(hashtextextended(${input.caseId}, 0))
        `;
        const cancelled = await readReenterableCollectionInTx(tx, { tenantId, caseId: input.caseId, collectionId: input.collectionId });
        const payer = cancelled.caseDebtorId ? await tx.caseDebtor.findFirst({ where: { id: cancelled.caseDebtorId }, select: { lifecycleStatus: true } }) : null;
        const collection = await this.create(
          tenantId,
          reentryCommandOf(cancelled, { reason, confirmedNotSecurityDeposit: input.confirmedNotSecurityDeposit, payerIsPassive: payer?.lifecycleStatus === 'PASSIVE' }),
          actorUserId,
          { correlationId, causationId: `collection-reentry:${cancelled.id}`, producer: 'COLLECTION_REENTRY', actor: { type: 'HUMAN', userId: actorUserId } },
          tx,
          { replacesCollectionId: cancelled.id, reentryReason: reason },
        );
        if (cancelled.sourceType === CollectionSource.EXTERNAL_CASE && cancelled.sourceId) {
          await reprojectExternalCaseAfterReentryInTx(tx, this.auditService, {
            tenantId, caseId: input.caseId, collectionId: collection.id, sourceId: cancelled.sourceId, amount: Number(cancelled.amount), actorUserId,
          });
        }
        if (cancelled.sourceType === CollectionSource.BANK_INTEGRATION) {
          const moved = await tx.bankTransaction.updateMany({
            where: { tenantId, id: cancelled.sourceId ?? '', isMatched: true, matchedCaseId: input.caseId, matchedCollectionId: cancelled.id },
            data: { matchedCollectionId: collection.id, matchedAt: new Date(), matchedById: actorUserId },
          });
          if (moved.count !== 1) {
            throw new ConflictException({ code: 'BANK_TRANSACTION_MATCH_INCOMPLETE', message: 'Tahsilat yeniden kaydedilmedi: banka hareketi artık bu tahsilatla eşleşmiyor.' });
          }
        }
        // Teminat, ödemesi olan tahsilatla kapandıysa bağ da yeni kayda geçer; iptal edilmiş kayda bağlı kalmaz
        await tx.caseSecurityDeposit.updateMany({ where: { tenantId, caseId: input.caseId, collectionId: cancelled.id }, data: { collectionId: collection.id } });
        return collection;
      });
      return this.findById(tenantId, created.id);
    } catch (error) {
      // Eşzamanlı ikinci istek kilidi beklerken ilki tamamlandıysa tekil dizin son savunmadır
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException({ code: COLLECTION_REENTRY_CODE.ALREADY_REENTERED, message: 'Tahsilat yeniden kaydedilmedi: aynı makbuz zaten kayıtlı.' });
      }
      throw error;
    }
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CollectionController.update() → PUT /collections/:id (doğrudan tahsilat metadata güncelleme)
  /// </remarks>
  async update(
    tenantId: string,
    id: string,
    { confirmedNotSecurityDeposit, ...dto }: UpdateCollectionDto,
    actorUserId?: string,
    options: CollectionRequestContext & { expectedCaseId?: string } = {},
  ) {
    const trace = createCollectionMutationTrace(options.correlationId);
    return this.prisma.$transaction(async (tx) => {
      await assertClientFinanceOfRecordInTx(tx, tenantId, actorUserId, 'collection', id); // Soru 17 (B): kapıdan sonra geri alınan izin burada görülür
      const collection = await (tx.collection as any).findFirst({
        where: { id, tenantId, ...(options.expectedCaseId ? { caseId: options.expectedCaseId } : {}) },
        include: {
          case: { select: { id: true, fileNumber: true, executionFileNumber: true } },
          allocations: true,
        },
      });
      if (!collection) {
        throw new NotFoundException("Tahsilat bulunamadı");
      }

      assertCollectionPublicUpdateAllowed(String(collection.status), dto as Record<string, unknown>);

      const updateData = pickDefinedCollectionUpdateData(
        dto as Record<string, unknown>,
        collection.status === COLLECTION_STATUS_PENDING
          ? ["amount", "date", ...COLLECTION_METADATA_UPDATE_FIELDS]
          : COLLECTION_METADATA_UPDATE_FIELDS,
        ["date"],
      );
      assertReceiptOfDesignationKept(collection, updateData);
      const changedFields = changedCollectionFields(collection, updateData);

      if (changedFields.length === 0) {
        return collection;
      }
      assertUpdateNotSecurityDeposit(changedFields, updateData, confirmedNotSecurityDeposit);

      const updated = await (tx.collection as any).update({
        where: { id },
        data: Object.fromEntries(changedFields.map((field) => [field, updateData[field]])),
        include: { allocations: true },
      });
      await logCollectionMutationInTransaction(this.auditService, tx, {
        tenantId,
        collectionId: id,
        action: COLLECTION_AUDIT_ACTION.UPDATE,
        trace,
        evidence: {
          caseId: collection.caseId,
          status: updated.status,
          actor: { type: 'HUMAN', ...(actorUserId ? { userId: actorUserId } : {}) },
          changedFields,
        },
      });
      return updated;
    });
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CollectionController.cancel() → POST /collections/:id/cancel (tahsilat iptal onay talebi)
  /// - CaseService.cancelCollection() → POST /cases/:id/collections/:collectionId/cancel (dosya detayından tahsilat iptal onay talebi; caseId boundary guard)
  /// </remarks>
  async requestCancel(
    tenantId: string,
    id: string,
    dto: CancelCollectionDto,
    actorUserId: string,
    expectedCaseId?: string,
    requestContext: CollectionRequestContext = {},
  ) {
    if (!this.officeApproval) {
      throw new ConflictException('OfficeApproval service is required for collection void requests.');
    }
    const cancelReason = (dto.cancelReason ?? '').trim();
    if (!cancelReason) {
      throw new BadRequestException('Tahsilat iptal gerekçesi zorunludur');
    }
    const officeApproval = this.officeApproval;
    const approval = await this.prisma.$transaction(async (tx) => {
      await assertClientFinanceOfRecordInTx(tx, tenantId, actorUserId, 'collection', id); // Soru 17 (B): kapıdan sonra geri alınan izin burada görülür
      // Aynı tahsilatın eşzamanlı iptal talepleri sıralanır: ikincisi bekleyen talebi bulur (işlem içinde tekillik ihlali kurtarılamaz).
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`collection-void-request:${tenantId}:${id}`}, 0))`;
      const collection = await (tx.collection as any).findFirst({
        where: { id, tenantId, ...(expectedCaseId ? { caseId: expectedCaseId } : {}) },
        select: { id: true, caseId: true, status: true },
      });
      if (!collection) {
        throw new NotFoundException("Tahsilat bulunamadı");
      }
      if (collection.status === CollectionStatus.CANCELLED) {
        throw new BadRequestException("Tahsilat zaten iptal edilmiş");
      }
      if (collection.status !== CollectionStatus.CONFIRMED) {
        throw new BadRequestException("Tahsilat iptal onayı yalnız confirmed/posted tahsilatlar için kullanılabilir");
      }
      // S49-A: dosyayı kapatan işlem bekleyen iptali dosya satırının kilidinde arar. Durum aynı kilitte okunur; biri ötekinin sonucunu görür.
      const file = await readCaseClosureUnderLock(tx, tenantId, collection.caseId);
      if (isClosedForCancel(file)) throw new ConflictException(collectionCancelCaseClosed(file));
      return officeApproval.createPendingRequestInTransaction({
        tenantId,
        actionCode: COLLECTION_VOID_ACTION_CODE,
        targetType: COLLECTION_VOID_TARGET_TYPE,
        targetRef: id,
        requesterUserId: actorUserId,
        savedIntent: buildCollectionVoidIntent({
          caseId: collection.caseId,
          collectionId: id,
          cancelReason,
          correlationId: createCollectionMutationTrace(requestContext.correlationId).correlationId,
        }),
        reason: "Confirmed/posted tahsilat iptali K4 four-eyes onayı gerektirir.",
        idempotencyKey: `collection-void:${id}`,
      }, tx);
    });
    return {
      requested: true,
      approvalRequestId: approval.id,
      status: approval.status,
      collectionId: id,
    };
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - OfficeApprovalDomainSyncService.syncAfterDecision() → COLLECTION_VOID APPROVED sonrası finansal reversal finalize
  /// - Mevcut iç testler/legacy internal callers → onay sonrası aynı reversal semantiğini doğrular
  /// </remarks>
  async cancel(
    tenantId: string,
    id: string,
    dto: CancelCollectionDto,
    actorUserId: string,
    expectedCaseId?: string,
    requestContext: CollectionRequestContext = {},
  ) {
    const trace = createCollectionMutationTrace(requestContext.correlationId);
    try {
      return await this.prisma.$transaction(async (tx) => {
        return executeCollectionCancelInTransaction(tx, {
          domainEventIngestService: this.domainEventIngestService,
          journalWriter: this.journalWriter,
          auditService: this.auditService,
        }, {
          tenantId,
          id,
          dto,
          actorUserId,
          expectedCaseId,
          trace,
        });
      });
    } catch (error: any) {
      if (error?.code === 'P2002') {
        const collection = await this.findById(tenantId, id);
        if (collection.status === CollectionStatus.CANCELLED) {
          throw new BadRequestException("Tahsilat zaten iptal edilmiş");
        }
      }
      throw error;
    }
  }

  private async writeCollectionRecordedJournal(
    tx: any,
    tenantId: string,
    actorUserId: string | undefined,
    collection: any,
    trace: CollectionMutationTrace,
  ): Promise<string> {
    const draft = this.buildCollectionCashJournalDraft({
      tenantId,
      actorUserId,
      collection,
      kind: 'RECORDED',
      sourceAction: 'recorded',
      sourceVersionSuffix: 'RECORDED',
      originalRecordedSourceVersion: null,
      trace,
    });
    const write = await this.journalWriter.write({ draft }, tx);
    if (!write.ok) {
      throw new ConflictException('Collection recorded journal write failed: ' + write.errors.map((error) => error.code).join(', '));
    }
    return write.output.journalEntryId;
  }

  private buildCollectionCashJournalDraft(params: {
    tenantId: string;
    actorUserId: string | undefined;
    collection: any;
    kind: 'RECORDED' | 'CANCEL';
    sourceAction: 'recorded' | 'cancel';
    sourceVersionSuffix: 'RECORDED' | 'CANCEL';
    originalRecordedSourceVersion: string | null;
    trace?: CollectionMutationTrace;
  }): ValidatedJournalEntryDraft {
    const { tenantId, actorUserId, collection, kind, sourceAction, sourceVersionSuffix, originalRecordedSourceVersion, trace } = params;
    const occurredAt = kind === 'RECORDED'
      ? coerceDate(collection.date, collection.createdAt)
      : coerceDate(collection.cancelledAt, collection.updatedAt);
    const sourceVersionDate = kind === 'RECORDED'
      ? coerceDate(collection.createdAt, occurredAt)
      : coerceDate(collection.cancelledAt, occurredAt);
    const occurredAtIso = occurredAt.toISOString();
    const sourceVersion = `${sourceVersionDate.toISOString()}:${collection.id}:${sourceVersionSuffix}`;
    const effectiveDate = coerceDate(kind === 'RECORDED' ? (collection.valueDate ?? collection.date) : (collection.cancelledAt ?? occurredAt), occurredAt)
      .toISOString()
      .slice(0, 10);
    const amount = collection.amount?.toString?.() ?? String(collection.amount);
    const currency = collection.currency || 'TRY';
    const payload: CollectionJournalSource['payload'] = {
      kind,
      amount,
      caseId: collection.caseId,
      collectionId: collection.id,
      collectionStatus: kind === 'RECORDED' ? 'CONFIRMED' : 'CANCELLED',
      debtorId: collection.caseDebtorId ?? null,
      originalRecordedSourceVersion,
    };
    const source: CollectionJournalSource = {
      tenantId,
      sourceType: 'COLLECTION',
      sourceId: collection.id,
      sourceVersion,
      sourceAction,
      occurredAt: occurredAtIso,
      effectiveDate,
      actorId: actorUserId ?? null,
      currency,
      sourceHash: createCanonicalSourceHash({
        tenantId,
        sourceType: 'COLLECTION',
        sourceId: collection.id,
        sourceAction,
        sourceVersion,
        occurredAt: occurredAtIso,
        effectiveDate,
        actorId: actorUserId ?? null,
        currency,
        payload,
      }),
      metadata: {
        sourceName: 'collection',
        status: kind,
        ...(trace ? { correlationId: trace.correlationId, commandId: trace.commandId } : {}),
        ...(trace?.causationId ? { causationId: trace.causationId } : {}),
        ...(trace?.producer ? { producer: trace.producer } : {}),
      },
      payload,
    };

    const built = buildAccountingJournal(source);
    if (!built.ok) {
      throw new ConflictException(`Collection journal mapping failed: ${built.errors.map((error) => error.code).join(', ')}`);
    }

    const validated = validateJournalDraft(built.draft);
    if (!validated.ok) {
      throw new ConflictException(`Collection journal validation failed: ${validated.errors.map((error) => error.code).join(', ')}`);
    }

    return validated.draft;
  }

  // ==================== OTOMATİK MAHSUP ====================

  /**
   * Otomatik mahsup - Yasal sıraya göre
   * Sıra: 1) Masraf, 2) Faiz, 3) Ana Para
   */
  async autoAllocate(tenantId: string, collectionId: string, amount: number) {
    const collection = await this.prisma.collection.findFirst({
      where: { id: collectionId, tenantId },
      include: { case: true },
    });

    if (!collection) return;

    // YR-4: doğrulanamayan ayrımın üzerine yeni ayrım yazılmaz
    if (!(await this.allocationVerified(tenantId, collection.caseId))) return;

    // Kayıtlı mahsup sırası: canlı yolla (autoAllocateInTx) aynı girdi
    const cover = await this.calculateCoverInTx(this.prisma, tenantId, collection.caseId);
    let remaining = amount;
    const allocations: { type: AllocationType; amount: number }[] = [];

    // 1. Önce masraflar
    if (remaining > 0 && cover.collectionDetails.expense < cover.expenseAmount) {
      const expenseRemaining = cover.expenseAmount - cover.collectionDetails.expense;
      const expenseAlloc = Math.min(remaining, expenseRemaining);
      if (expenseAlloc > 0) {
        allocations.push({ type: AllocationType.EXPENSE, amount: expenseAlloc });
        remaining -= expenseAlloc;
      }
    }

    // 2. Harçlar
    if (remaining > 0 && cover.collectionDetails.fee < cover.feeAmount) {
      const feeRemaining = cover.feeAmount - cover.collectionDetails.fee;
      const feeAlloc = Math.min(remaining, feeRemaining);
      if (feeAlloc > 0) {
        allocations.push({ type: AllocationType.FEE, amount: feeAlloc });
        remaining -= feeAlloc;
      }
    }

    // 3. Vekalet ücreti
    if (remaining > 0 && cover.collectionDetails.attorneyFee < cover.attorneyFeeAmount) {
      const attRemaining = cover.attorneyFeeAmount - cover.collectionDetails.attorneyFee;
      const attAlloc = Math.min(remaining, attRemaining);
      if (attAlloc > 0) {
        allocations.push({ type: AllocationType.ATTORNEY_FEE, amount: attAlloc });
        remaining -= attAlloc;
      }
    }

    // 4. Faiz
    if (remaining > 0 && cover.collectionDetails.interest < cover.interestAmount) {
      const intRemaining = cover.interestAmount - cover.collectionDetails.interest;
      const intAlloc = Math.min(remaining, intRemaining);
      if (intAlloc > 0) {
        allocations.push({ type: AllocationType.INTEREST, amount: intAlloc });
        remaining -= intAlloc;
      }
    }

    // 5. Ana para
    if (remaining > 0 && cover.collectionDetails.principal < cover.principalAmount) {
      const prinRemaining = cover.principalAmount - cover.collectionDetails.principal;
      const prinAlloc = Math.min(remaining, prinRemaining);
      if (prinAlloc > 0) {
        allocations.push({ type: AllocationType.PRINCIPAL, amount: prinAlloc });
        remaining -= prinAlloc;
      }
    }

    // 6. Kalan varsa "diğer"e
    if (remaining > 0) {
      allocations.push({ type: AllocationType.OTHER, amount: remaining });
    }

    // Mahsupları kaydet
    for (const alloc of allocations) {
      await (this.prisma as any).collectionAllocation.create({
        data: {
          collectionId,
          allocationType: alloc.type,
          amount: alloc.amount,
        },
      });
    }

    return allocations;
  }

  // ==================== KAPAK HESABI ====================

  /**
   * Kapak hesabı (dosya borç özeti) hesapla
   * 
   * ⚠️ HESAP YASAĞI: Bu metod faiz hesabı YAPMAZ
   * G5: calculatedInterest DB alanı YOK; faiz computeBalance/ledger entegrasyonu bekler (şu an 0).
   * 
   * @see ARCHITECTURE.md - Source of Truth Matrix
   * @see interest-engine/interest-engine.service.ts
   */
  /**
   * G3b — Tahsilat mahsup KIRILIMINI kanonik kaynaktan üretir (PER-CASE TEK KAYNAK).
   *
   * Çift-sayım GUARD'ı tek nokta: case'te EN AZ BİR (CONFIRMED) LedgerAllocation
   * varsa YALNIZ ledger okunur (LedgerAllocation = legal SoT); yoksa CollectionAllocation
   * fallback (compat). İkisi ASLA birlikte toplanmaz.
   *
   * NOT (mixed-case): ledgerli case'te dönen kırılım ledger alt-kümesidir; ledger'sız
   * eski collection'lar dahil DEĞİLDİR. Çift-sayımı önler; tam tarihsel hizalama G3c.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - CollectionService.calculateCover() → GET /collections/cover/:caseId (cover.collectionDetails)
   * - ReportService.getCaseDebtReport() → GET /reports/... (allocatedByType)
   * </remarks>
   */
  async getCollectedBreakdown(tenantId: string, caseId: string): Promise<AllocationBreakdown> {
    const breakdown = emptyBreakdown();

    // 1. Ledger var mı? (kanonik kaynak)
    const ledgerAllocs = await (this.prisma as any).ledgerAllocation.findMany({
      where: { ledgerEntry: { tenantId, caseId, status: "CONFIRMED" } },
      // D (vergi): TAX_* kovası metadata.taxParentCategory'den çözülür → metadata seç.
      select: { amount: true, debtAmount: true, claimItem: { select: { itemType: true, metadata: true } } },
    });

    if (ledgerAllocs.length > 0) {
      // LEDGER-ONLY (CollectionAllocation'a BAKILMAZ → çift-sayım imkânsız)
      for (const la of ledgerAllocs) {
        const at = mapClaimItemTypeToAllocationType(la.claimItem.itemType, la.claimItem.metadata);
        // S52-A: çevrilmiş alacakta kırılım TL borçtandır
        breakdown[at] = roundMoney(breakdown[at] + debtShareOf(la));
      }
      return breakdown;
    }

    // 2. FALLBACK: CollectionAllocation (compat; case'te ledger yok)
    const collections = await (this.prisma.collection as any).findMany({
      where: { tenantId, caseId, status: CollectionStatus.CONFIRMED },
      include: { allocations: true },
    });
    for (const col of collections) {
      for (const alloc of (col as any).allocations || []) {
        const at = alloc.allocationType as AllocationType;
        const key = breakdown[at] !== undefined ? at : AllocationType.OTHER;
        breakdown[key] += Number(alloc.amount);
      }
    }
    return breakdown;
  }

  /**
   * YR-4: dosyada kayıtlı mahsubun anapara / faiz ayrımı doğrulanıyor mu? Doğrulanmıyorsa bu ayrımdan türeyen tutarlar kesin
   * gösterilmez. Faiz motoru bağlı değilse mahsup edilmiş tahsilatı olan dosya doğrulanmamış sayılır. Yalnız okur.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - calculateCover() → GET /collections/cover/:caseId ve kapanış denetimi
   * - ReportService.getCaseDebtReport() → GET /reports/case-debt/:caseId
   * - CaseService.getDebtorLedgerBalances() → GET /cases/:id/debtor-balances
   * </remarks>
   */
  allocationVerified(tenantId: string, caseId: string): Promise<boolean> {
    return this.summaryEngine
      ? this.summaryEngine.caseAllocationVerified(tenantId, caseId)
      : caseAllocationVerified(this.prisma, undefined, { tenantId, caseId });
  }

  async calculateCover(
    tenantId: string,
    caseId: string,
    calculationDate?: Date
  ): Promise<CoverCalculation> {
    const calcDate = calculationDate || turkeyTodayAsUtcMidnight();
    const asOfDate = calcDate.toISOString().slice(0, 10);

    const caseData = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
    });

    if (!caseData) {
      throw new NotFoundException("Dosya bulunamadı");
    }

    const principalCurrency = caseData.currency || "TRY";
    const debtCurrency = debtCurrencyOf({ caseCurrency: principalCurrency, fxClaimForm: caseData.fxClaimForm });

    // Tahsilatları al (totalCollected için; kırılım getCollectedBreakdown'dan gelir)
    const collections = await (this.prisma.collection as any).findMany({
      where: {
        tenantId,
        caseId,
        status: CollectionStatus.CONFIRMED,
      },
      select: { id: true, amount: true, currency: true, date: true, ledgerEntries: DEBT_SIDE_LEDGER },
    });
    // K3-L: mahsubu bekletilen tahsilat borçtan DÜŞÜLMEZ; kapak hesabında ayrı gösterilir.
    const allocationHold = await readActiveAllocationHoldSummary(this.prisma, tenantId, caseId);
    // Borç raporuyla aynı kural: hesap gününden sonraki ve başka para birimindeki tahsilat bu toplama girmez
    const totalCollected = roundCents(
      collections
        .filter(
          (c: any) =>
            !allocationHold.collectionIds.has(c.id) &&
            !(c.date && new Date(c.date).toISOString().slice(0, 10) > asOfDate),
        )
        .map((c: any) => debtSideAmount(c, principalCurrency))
        .filter((c: any) => c.currency === principalCurrency)
        .reduce((sum: number, c: any) => sum + c.amount, 0),
    );

    // YR-4: ayrımı doğrulanamayan mahsuptan kırılım ve kalan borç kesin değer olarak dönmez.
    const allocationVerified = await this.allocationVerified(tenantId, caseId);
    // Faiz, masraf, yan alacak ve kalan borç hesap motorundan, borç raporunun okuduğu yerden okunur; burada ayrı hesap yok
    const { interest, others } = await readCaseDebt(this.caseBalance, tenantId, caseId, principalCurrency, asOfDate);
    const totals = interest.available ? interest.totals : undefined;
    const interestStart = interest.available
      ? interestPeriods(interest.segments, "0000-01-01", asOfDate).map((period) => period.startDate).sort()[0]
      : undefined;

    const unavailableReason = debtUnavailableReason(interest);
    // YR-4: hesabın kendi nedeni yoksa kalanı saklayan ayrım denetimi neden olarak yazılır
    const reason = unavailableReason ?? (allocationVerified ? undefined : UNVERIFIED_SPLIT_REASON);

    // G3b: mahsup kırılımı kanonik kaynaktan (ledger-varsa-ledger / yoksa-CollectionAllocation).
    const bd = await this.getCollectedBreakdown(tenantId, caseId);
    const collectionDetails = !allocationVerified ? null : {
      principal: bd[AllocationType.PRINCIPAL],
      interest: bd[AllocationType.INTEREST],
      expense: bd[AllocationType.EXPENSE],
      fee: bd[AllocationType.FEE],
      attorneyFee: bd[AllocationType.ATTORNEY_FEE],
      // cover 6-alan şeması: PENALTY kovası "other"a katlanır (mevcut default davranışı).
      other: bd[AllocationType.OTHER] + bd[AllocationType.PENALTY],
    };

    return {
      principalAmount: totals?.principal ?? (Number(caseData.principalAmount) || 0),
      principalCurrency,
      interestAmount: interest.available ? roundCents(interest.total) : null,
      interestStartDate: interestStart ? new Date(interestStart).toISOString() : undefined,
      interestEndDate: calcDate.toISOString(),
      interestType: (interest.available && interest.interestType) || undefined,
      expenseAmount: totals?.claimed.expense ?? null,
      feeAmount: totals?.claimed.fee ?? null,
      attorneyFeeAmount: totals?.claimed.attorneyFee ?? null,
      otherAmount: totals?.claimed.other ?? null,
      totalClaim: totals?.totalClaim ?? null,
      totalCollected,
      allocationHeldAmount: allocationHold.amount,
      allocationHeldCount: allocationHold.count,
      ...(allocationHold.count > 0 ? { allocationHeldByCurrency: heldTotalsByCurrency(allocationHold.holds) } : {}),
      allocationVerified,
      collectionDetails,
      ...(debtCurrency !== principalCurrency ? { collectionDetailsCurrency: debtCurrency } : {}),
      ...(!interest.available && interest.convertedToTry ? { debtConvertedToTry: true as const } : {}),
      // YR-4: ayrımı doğrulanamayan mahsuptan kalan borç kesin değer olarak dönmez (borç raporuyla aynı)
      remainingDebt: allocationVerified ? (totals?.remainingDebt ?? null) : null,
      ...(reason ? { unavailableReason: reason } : {}),
      otherCurrencies: allocationVerified ? others : others.map((row) => ({ ...row, remainingDebt: null, reason: row.reason ?? UNVERIFIED_SPLIT_REASON })),
      calculationDate: calcDate.toISOString(),
    };
  }

  // ==================== İSTATİSTİKLER ====================

  /**
   * Tahsilat özeti getir
   * Çağrıldığı yer: CollectionController.getSummary() → GET /collections/summary.
   * Para birimi seçilmemiş karışık kümede miktar toplamı üretilmez.
   */
  async getSummary(tenantId: string, caseId?: string, currency?: string, caseFilter?: Prisma.CaseWhereInput): Promise<CollectionSummary> {
    // caseFilter (F02 P3 tarama S1): verilirse toplamlar yalnız bu dosya süzgecine uyan dosyaların tahsilatlarından oluşur.
    const scope = await resolveCollectionReportScope(
      this.prisma,
      { tenantId, ...(caseId ? { caseId } : {}), ...(caseFilter ? { case: caseFilter } : {}) },
      currency,
    );
    const where = scope.where;

    // Toplam tahsilat
    const confirmed = await this.prisma.collection.aggregate({
      where: { ...where, status: CollectionStatus.CONFIRMED },
      _sum: { amount: true },
      _count: true,
    });

    const pending = await this.prisma.collection.aggregate({
      where: { ...where, status: CollectionStatus.PENDING },
      _sum: { amount: true },
    });

    const cancelled = await this.prisma.collection.aggregate({
      where: { ...where, status: CollectionStatus.CANCELLED },
      _sum: { amount: true },
    });

    // Son tahsilat
    const lastCollection = await this.prisma.collection.findFirst({
      where: { ...where, status: CollectionStatus.CONFIRMED },
      orderBy: { date: "desc" },
      select: { date: true },
    });

    // Kanala göre dağılım
    const byChannel = await (this.prisma.collection as any).groupBy({
      by: ["channel"],
      where: { ...where, status: CollectionStatus.CONFIRMED },
      _sum: { amount: true },
    });

    // Kaynağa göre dağılım
    const bySource = await (this.prisma.collection as any).groupBy({
      by: ["sourceType"],
      where: { ...where, status: CollectionStatus.CONFIRMED },
      _sum: { amount: true },
    });

    return {
      currency: scope.currency,
      totalCollected: Number(confirmed._sum.amount) || 0,
      totalPending: Number(pending._sum.amount) || 0,
      totalCancelled: Number(cancelled._sum.amount) || 0,
      collectionCount: confirmed._count || 0,
      lastCollectionDate: lastCollection?.date?.toISOString(),
      byChannel: byChannel.reduce((acc: Record<string, number>, item: any) => {
        acc[item.channel || "DIGER"] = Number(item._sum?.amount) || 0;
        return acc;
      }, {} as Record<string, number>),
      bySource: bySource.reduce((acc: Record<string, number>, item: any) => {
        acc[item.sourceType || "MANUAL"] = Number(item._sum?.amount) || 0;
        return acc;
      }, {} as Record<string, number>),
    };
  }

  /**
   * Dosya kapanış kontrolü: kalan borç hesap motorundan okunur. Bilinmeyen kalan, başka para birimindeki borç, mahsubu
   * bekleyen ya da iptali onay bekleyen tahsilat varken "kapatılabilir" denmez.
   */
  async checkCaseCompletion(tenantId: string, caseId: string): Promise<{
    canClose: boolean;
    /** null: hesaplanamadı ya da kayıtlı mahsup doğrulanamadı (YR-4); neden `message`da. */
    remainingDebt: number | null;
    message: string;
    /** K3-L: mahsubu bekleyen tahsilat (varsa) — kapanış önerisi verilmez */
    allocationHeldAmount?: number;
  }> {
    const cover = await this.calculateCover(tenantId, caseId);
    // S52-A: alacağın tamamı TL'ye çevrildiyse kalan borç TRY satırındadır
    const converted = cover.debtConvertedToTry ? cover.otherCurrencies.find((row) => row.currency === 'TRY') : undefined;
    const remainingDebt = converted ? converted.remainingDebt : cover.remainingDebt;
    const debtCurrency = converted ? 'TRY' : cover.principalCurrency;
    const owed = (amount: number | null, currency: string): string => (amount === null ? `hesaplanamadı (${currency})` : `${amount.toLocaleString("tr-TR")} ${currency}`);
    const remainingText = `Kalan borç: ${owed(remainingDebt, debtCurrency)}`;

    // YR-4: ayrımı doğrulanamayan mahsuba dayanarak kapanış önerilmez.
    if (!cover.allocationVerified) {
      return {
        canClose: false,
        remainingDebt: null,
        ...(cover.allocationHeldCount > 0 ? { allocationHeldAmount: cover.allocationHeldAmount } : {}),
        // Soru 50-A: mahsup kaydı hiç yoksa neden ayrım değil, eksik kayıttır
        message: (await hasUnledgeredCollection(this.prisma, { tenantId, caseIds: [caseId] }))
          ? `Kalan borç hesaplanamadı, dosya kapatılamaz. ${UNLEDGERED_COLLECTION_REASON}`
          : "Tahsilatların anapara ve faiz ayrımı doğrulanamadı; kalan borç gösterilemiyor ve kapanış önerilmiyor. Dosyanın faiz bilgilerini ve tahsilatların mahsubunu kontrol edin.",
      };
    }

    // K3-L: mahsubu bekleyen tahsilat varken "kapatılabilir" denmez — para henüz hiçbir borçlu hesabına düşmedi.
    if (cover.allocationHeldCount > 0) {
      return {
        canClose: false,
        remainingDebt,
        allocationHeldAmount: cover.allocationHeldAmount,
        message:
          `Mahsubu bekleyen tahsilat var (${(cover.allocationHeldByCurrency ?? []).map((row) => `${row.amount.toLocaleString("tr-TR")} ${row.currency}`).join(' + ')}) — ` +
          `borçtan düşülmedi. ${remainingText}`,
      };
    }

    if (remainingDebt === null) {
      return { canClose: false, remainingDebt, message: `Kalan borç hesaplanamadı, dosya kapatılamaz. ${(converted ? converted.reason : cover.unavailableReason) ?? ""}`.trim() };
    }

    const open = cover.otherCurrencies.filter((row) => row !== converted && row.remainingDebt !== 0);
    if (remainingDebt <= 0 && open.length === 0) {
      if (await hasPendingCollectionVoid(this.prisma, tenantId, caseId)) return { canClose: false, remainingDebt, message: PENDING_VOID_REASON };
      // Soru 49-A: kapatma ucunun reddedeceği dosyaya "kapatılabilir" denmez
      const blocked = await closeFinanceBlock(this.prisma, this.caseBalance, { tenantId, caseId });
      if (blocked) return { canClose: false, remainingDebt, message: blocked };
      const row = await this.prisma.case.findFirst({ where: { id: caseId, tenantId }, select: { caseStatus: true } });
      if (row && CLOSING_CASE_STATUSES.includes(row.caseStatus)) return { canClose: false, remainingDebt, message: "Dosya zaten kapalı." };
      return {
        canClose: true,
        remainingDebt,
        message: "Dosya borcu tamamen tahsil edilmiştir. Dosya kapatılabilir.",
      };
    }

    return {
      canClose: false,
      remainingDebt,
      message: [remainingText, ...open.map((row) => owed(row.remainingDebt, row.currency))].join("; "),
    };
  }
}
