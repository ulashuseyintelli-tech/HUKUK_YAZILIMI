import { BadRequestException, Injectable, NotFoundException, Optional } from "@nestjs/common";
import { CaseDebtorLifecycleStatus, ClaimItemStatus, Prisma } from "@prisma/client";
import { hasRestrictedLiability, isItemLiableForDebtor } from "../claim-item/payer-liability-scope";
import { fromKurus, toKurus } from "../claim-liability/claim-liability.domain";
import { resolveCaseLiabilityAllocationScope } from "../claim-liability/claim-liability.reader";
import { PrismaService } from "../../prisma/prisma.service";
import { CaseBalanceService } from "../interest-engine/orchestration/case-balance.service";
import { SummaryEngineService } from "../summary-engine/summary-engine.service";
import { assertDesignatedDebt } from "../collection/debt-designation";
import { isExternalRealizedReceipt } from "../collection/collection.service";
import { collectionCurrencyRefusal, debtCurrencyOf, isLiraPaymentOnFxCase } from "../collection/collection-currency-refusal";
import { convertedDebtRefusal, PAYMENT_RATE_SHARED_LIABILITY, sharedLiabilityRefusal } from "../collection/payment-rate";
import { debtUnavailableReason, readCaseDebt, UNVERIFIED_SPLIT_REASON } from "../report/report-interest";
import { latestAllocatedPaymentDay } from "../interest-engine/orchestration/accrued-interest-coverage";
import { caseAllocationVerified, hasUnallocatedPayment } from "../interest-engine/orchestration/collection-split-check";
import { convertedDebtOf, isViewable, viewItemsInDebt, type ConvertedDebt } from "../interest-engine/orchestration/converted-debt";
import { readsLedgerShares } from "../../common/f03-read-fields";
import { toTurkeyCalendarDay, turkeyToday } from "../../common/turkey-calendar";
import {
  PaymentPreviewLiabilityDto,
  PaymentPreviewRemainderDto,
  PaymentPreviewRequestDto,
  PaymentPreviewResponseDto,
} from "./dto/payment-preview.dto";

const CLOSED_FOR_COLLECTION = new Set(["HITAM", "INFAZ"]);
// Haciz / icra dairesi kaynaklı ödeme (CollectionService ile aynı küme): dar fazla ödeme istisnası uygulanmaz.
const RESTRICTED_PREVIEW_SOURCES = new Set(["BANK_SEIZURE", "SALARY_SEIZURE", "AUCTION"]);
const RESTRICTED_PREVIEW_CHANNELS = new Set(["HACIZ", "ICRA_DAIRESI"]);
const ELIGIBLE_CLIENT_ROLES = ["ALACAKLI", "ORTAK_ALACAKLI"];
const DEFAULT_CURRENCY = "TRY";
const ZERO = new Prisma.Decimal(0);
const HELD_INTEREST = "ALLOCATION_HELD_ACCRUED_INTEREST_NOT_COVERED";

type PreviewArgs = {
  tenantId: string;
  caseId: string;
  input: PaymentPreviewRequestDto;
};

type PayerScope =
  | { status: "UNRESTRICTED" }
  | { status: "PAYER_REQUIRED" }
  | { status: "PAYER_NOT_LIABLE" }
  | { status: "SCOPED"; outstanding: Prisma.Decimal; liability?: { capacityKurus: bigint; shareOrCapBound: boolean } };

const UNALLOCATED_PAYMENT = "Dosyada alacak kalemlerine dağıtılmamış eski bir ödeme var; yeni ödemenin ne kadarının borca sayılacağı önceden gösterilemiyor.";
const DEBT_SERVICE_FAILED = "Kalan borç hesaplanamadı: hesap servisi yanıt vermedi. Yeniden deneyin; sürerse sistem yöneticinize başvurun.";

function toDecimal(value: unknown): Prisma.Decimal {
  if (value == null) return new Prisma.Decimal(0);
  if (typeof value === "object" && "toString" in value) {
    return new Prisma.Decimal((value as { toString(): string }).toString());
  }
  return new Prisma.Decimal(String(value));
}

function roundMoney(value: Prisma.Decimal): Prisma.Decimal {
  return value.toDecimalPlaces(2);
}

function moneyToNumber(value: Prisma.Decimal): number {
  return roundMoney(value).toNumber();
}

function minMoney(left: Prisma.Decimal, right: Prisma.Decimal): Prisma.Decimal {
  return left.lessThanOrEqualTo(right) ? left : right;
}

function maxMoney(left: Prisma.Decimal, right: Prisma.Decimal): Prisma.Decimal {
  return left.greaterThanOrEqualTo(right) ? left : right;
}

function normalizeCurrency(value: string | undefined, fallback: string | null | undefined): string {
  const currency = (value || fallback || DEFAULT_CURRENCY).trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new BadRequestException("Odeme onizleme para birimi gecersiz");
  }
  return currency;
}

/**
 * K3-L KP-11: ödeme tarihi güne indirgenir. Takvim günü (YYYY-MM-DD) olduğu gibi; saatli girdi ANIN Türkiye takvimindeki
 * günü (önceden UTC günü: `…T01:30:00+03:00` bir önceki güne kayıyordu).
 */
function normalizeDate(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const day = toTurkeyCalendarDay(value);
  if (day == null) {
    throw new BadRequestException("Odeme onizleme tarihi gecersiz");
  }
  return day;
}

function clientDisplayName(client: {
  displayName?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  companyName?: string | null;
}): string | undefined {
  const personName = [client.firstName, client.lastName].filter(Boolean).join(" ").trim();
  return client.displayName || client.companyName || personName || undefined;
}

@Injectable()
export class CasePaymentPreviewService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly caseBalanceService?: CaseBalanceService,
    // Kayıt yolundaki dağıtım planı (salt okuma); yoksa önizleme kalan tutar engeli üretmez.
    @Optional() private readonly summaryEngine?: SummaryEngineService,
  ) {}

  /// <remarks>
  /// Cagrildigi yerler:
  /// - CasePaymentPreviewController.previewPayment() -> POST /cases/:caseId/payment-preview (non-persistent odeme onizleme)
  /// </remarks>
  async preview({ tenantId, caseId, input }: PreviewArgs): Promise<PaymentPreviewResponseDto> {
    let amount: Prisma.Decimal;
    try {
      amount = toDecimal(input.amount);
    } catch {
      throw new BadRequestException("Odeme onizleme tutari pozitif olmali");
    }
    if (!amount.isFinite() || amount.lessThanOrEqualTo(0)) {
      throw new BadRequestException("Odeme onizleme tutari pozitif olmali");
    }

    const paymentDate = normalizeDate(input.paymentDate);
    // K3-L KP-11: ödeme tarihi yoksa hesap tarihi Türkiye takvimine göre bugün; kullanılan tarih yanıtta açıkça döner
    const asOfDate = paymentDate || turkeyToday();

    const caseRow = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
      select: { id: true, currency: true, caseStatus: true, fxClaimForm: true, fxRate: true, exchangeDate: true },
    });
    if (!caseRow) throw new NotFoundException("Dosya bulunamadi");

    const currency = normalizeCurrency(input.currency, caseRow.currency);
    await this.assertCaseDebtorScope(tenantId, caseId, input.caseDebtorId);
    if (input.designatedClaimItemId) await assertDesignatedDebt(this.prisma, { tenantId, caseId }, { claimItemId: input.designatedClaimItemId });

    const warnings: string[] = [];
    const blockingReasons: string[] = [];
    if (CLOSED_FOR_COLLECTION.has(String(caseRow.caseStatus || "").toUpperCase())) {
      blockingReasons.push("CASE_CLOSED_FOR_COLLECTION");
    }
    // Kayıt yolunun reddi (aynı işlev, aynı metin). Kaydedilmeyen ödeme borcu değiştirmez ve dağıtılmış gibi gösterilmez.
    const activeItems = await this.prisma.claimItem.findMany({
      where: { tenantId, caseId, status: ClaimItemStatus.ACTIVE },
      select: { currency: true },
    });
    const writtenCurrency = input.currency?.trim().toUpperCase();
    // S7-A: fiilî ödeme kuruyla istenen döviz alacağına TL ödeme kaydedilir, kuru yazılana kadar borca sayılmaz
    // S52-A: alacak TL'ye çevrildiyse döviz ödeme kurunu bekler, TL ödeme doğrudan TL borçtan düşer
    const convertedDebt = convertedDebtOf(caseRow);
    const debtCurrency = debtCurrencyOf({ caseCurrency: caseRow.currency, fxClaimForm: caseRow.fxClaimForm });
    const awaitsRate = isLiraPaymentOnFxCase({ collectionCurrency: writtenCurrency, caseCurrency: caseRow.currency, fxClaimForm: caseRow.fxClaimForm })
      || (convertedDebt !== null && writtenCurrency === caseRow.currency);
    const debtRefusal = writtenCurrency === debtCurrency ? convertedDebtRefusal(convertedDebt, asOfDate) : null;
    const sharedLiability = awaitsRate || convertedDebt ? await sharedLiabilityRefusal(this.prisma, { tenantId, caseId }) : null;
    const refusal = collectionCurrencyRefusal({
      collectionCurrency: writtenCurrency,
      caseCurrency: caseRow.currency,
      itemCurrencies: activeItems.map((item) => item.currency),
      fxClaimForm: caseRow.fxClaimForm,
    }) ?? (sharedLiability ? { code: PAYMENT_RATE_SHARED_LIABILITY, message: sharedLiability, collectionCurrency: currency, caseCurrency: String(caseRow.currency) } : null)
      ?? (debtRefusal ? { ...debtRefusal, message: debtRefusal.message.replace(/ödeme borca sayılmadı/i, (text) => `${text[0]}deme kaydedilmedi`), collectionCurrency: currency, caseCurrency: String(caseRow.currency) } : null);
    if (refusal || awaitsRate) {
      if (!refusal) warnings.push("ALLOCATION_HELD_PAYMENT_RATE_PENDING", "DISTRIBUTION_DEFERRED_UNTIL_ALLOCATION_COMPLETED");
      const paymentAmount = moneyToNumber(amount);
      // Kalan borç yalnız ödeme dosyanın para birimindeyse gösterilir; başka para birimindeki tutarla karşılaştırılmaz.
      const outstanding = refusal && refusal.collectionCurrency === refusal.caseCurrency
        ? await this.readCurrentOutstanding(tenantId, caseId, currency, asOfDate, warnings, true)
        : { amount: null, reason: refusal ? "Ödeme borcun para biriminde olmadığı için kalan borçla karşılaştırılmadı." : "Ödeme günü kuru yazılana kadar ödemenin borçtan ne kadar düşeceği hesaplanmaz." };
      const remaining = outstanding.amount && moneyToNumber(outstanding.amount);
      return {
        nonPersistent: true,
        caseId,
        asOfDate,
        asOfDateSource: paymentDate ? "PAYMENT_DATE" : "TURKEY_TODAY_DEFAULT",
        input: {
          amount: paymentAmount,
          ...(paymentDate ? { paymentDate } : {}),
          currency: refusal?.collectionCurrency ?? currency,
          ...(input.paymentMethod ? { paymentMethod: input.paymentMethod } : {}),
          caseDebtorId: input.caseDebtorId || null,
        },
        acceptance: {
          wouldAccept: !refusal && blockingReasons.length === 0,
          blockingReasons: [...blockingReasons, ...(refusal ? [refusal.code] : [])],
          ...(refusal ? { blockingDetails: [{ code: refusal.code, message: refusal.message }] } : {}),
          warnings,
        },
        balanceImpact: {
          currentOutstandingAmount: remaining,
          paymentAmount,
          appliedAmount: 0,
          overpaymentAmount: 0,
          projectedOutstandingAmount: remaining,
          ...(outstanding.reason ? { unavailableReason: outstanding.reason } : {}),
        },
        distributionPreview: { source: "UNKNOWN", status: "BLOCKED", totalAmount: paymentAmount, requiresClientSelection: false, lines: [] },
      };
    }

    // K3-L (owner kararı 2026-09-28): yalnız bazı borçlulara bağlı kalem varsa ödeyen borçlu zorunlu; kalan borç
    // yalnız o borçlunun sorumlu olduğu kalemlerden (faiz hariç — borçlu bazlı kanonik bakiye ayrı iş).
    const payerScope = await this.resolvePayerScope(tenantId, caseId, currency, input.caseDebtorId, convertedDebt);
    // YR-4: kayıt yolu önce işlemiş faizi sorar; karşılanmıyorsa kalan tutar reddine sıra gelmez, tahsilatın tamamı bekletilir.
    const planHold = payerScope.status === "PAYER_REQUIRED" || payerScope.status === "PAYER_NOT_LIABLE" ? null
      : await this.allocationHoldOf(tenantId, caseId, asOfDate, amount, input, warnings);
    const interestHeld = planHold !== null;
    if (planHold) warnings.push(planHold);
    // Seçimlik sorumluluk: borçlunun kapasitesini aşan tutar kayıttan ÖNCE gösterilir. Haciz / icra dairesi kaynağında
    // aşan ödeme mahsup edilmez → açıklayıcı ENGEL (yine de gelen tahsilat kaydedilir ve tamamı bekletilir).
    const restrictedSource =
      RESTRICTED_PREVIEW_SOURCES.has(String(input.sourceType || "").toUpperCase()) ||
      RESTRICTED_PREVIEW_CHANNELS.has(String(input.channel || "").toUpperCase());
    let liability: PaymentPreviewLiabilityDto | undefined;
    if (payerScope.status === "SCOPED" && payerScope.liability) {
      const excessKurus = toKurus(amount.toDecimalPlaces(2)) - payerScope.liability.capacityKurus;
      const exceeds = !interestHeld && payerScope.liability.shareOrCapBound && excessKurus > 0n;
      liability = {
        shareOrCapBound: payerScope.liability.shareOrCapBound,
        debtorCapacityAmount: fromKurus(payerScope.liability.capacityKurus),
        excessAmount: fromKurus(excessKurus > 0n ? excessKurus : 0n),
        excessHandling: !exceeds ? null : restrictedSource ? "ALLOCATION_HELD_LIMIT_EXCEEDED" : "DEBTOR_OVERPAYMENT_HELD",
        refundCommandsAvailable: false,
      };
      if (exceeds && restrictedSource) blockingReasons.push("LIABILITY_LIMIT_EXCEEDED_RESTRICTED_SOURCE");
      if (exceeds && !restrictedSource) warnings.push("LIABILITY_EXCESS_HELD_AS_DEBTOR_OVERPAYMENT");
    }
    // K3-L (owner kararı 2026-09-29): tahsilat reddedilmez; hesabına ödeme yapılan borçlu belirsizse / sorumlu kalemi
    // yoksa kayıt yapılır ve mahsup BEKLETİLİR → önizlemede uyarı, uygulanan tutar 0.
    if (payerScope.status === "PAYER_REQUIRED") warnings.push("ALLOCATION_HELD_ON_BEHALF_DEBTOR_REQUIRED");
    if (payerScope.status === "PAYER_NOT_LIABLE") warnings.push("ALLOCATION_HELD_ON_BEHALF_DEBTOR_NOT_LIABLE");
    if (payerScope.status === "SCOPED") warnings.push("PAYER_SCOPED_OUTSTANDING_EXCLUDES_INTEREST");

    // Seçim bağı (paylı / tutarla sınırlı) OLMAYAN dosyada borçlu belirtilmiş ya da haciz / icra dairesi kaynaklı ödeme:
    // mevcut kurallarla tamamen mahsup edilemiyorsa aşan tutar kalıcı bir fazla ödeme / bekletme kaydına alınamaz
    // (PaymentDesignation, COL/OD-19 açık). Elle girilen ödeme KAYITTAN ÖNCE açıklayıcı engelle gösterilir; haricî kaynaklı
    // gerçekleşmiş tahsilat reddedilmez, tamamı bekletilir. Hesap, kayıt yolundaki dağıtım planıyla AYNIDIR; yine de karar
    // sunucuda kayıt anında dosya kilidi altında yeniden verilir.
    let remainder = interestHeld ? undefined : await this.resolveUnreconcilableRemainder({
      tenantId,
      caseId,
      payerScope,
      asOfDate,
      amount,
      input,
      restrictedSource,
      warnings,
    });
    if (remainder?.handling === "REJECTED") blockingReasons.push("DEBTOR_PAYMENT_EXCEEDS_ALLOCATABLE_NO_SELECTION");
    if (remainder?.handling === "ALLOCATION_HELD") warnings.push("ALLOCATION_HELD_PAYMENT_EXCEEDS_ALLOCATABLE");

    const allocationHeld =
      payerScope.status === "PAYER_REQUIRED" ||
      payerScope.status === "PAYER_NOT_LIABLE" ||
      interestHeld ||
      liability?.excessHandling === "ALLOCATION_HELD_LIMIT_EXCEEDED" ||
      remainder?.handling === "ALLOCATION_HELD";

    // Kayıt kalemlerin kalanına göre dağıtır, dosya borcu ise kaleme yazılmamış eski ödemeyi de düşer: iki tutar ayrı çıkabilir
    const balanceFromItems = payerScope.status === "SCOPED" || !allocationHeld;
    const unallocatedPayment = (balanceFromItems || remainder !== undefined) && (await readsLedgerShares(this.prisma)) && (await hasUnallocatedPayment(this.prisma, { tenantId, caseId }));
    // Borçlunun kalanı kalem kayıtlarından gelir: dosyanın mahsubu doğrulanamıyorsa o da gösterilmez (borçlu kartıyla aynı kural)
    const withheld = unallocatedPayment && balanceFromItems ? UNALLOCATED_PAYMENT
      : payerScope.status === "SCOPED" && !(await this.splitVerified(tenantId, caseId)) ? UNVERIFIED_SPLIT_REASON : null;
    if (withheld) warnings.push("CURRENT_BALANCE_UNAVAILABLE");
    // Kayıt kararı (`handling`) kalır, ona dayanak gösterilen tutar yazılmaz
    if (withheld && liability) liability = { ...liability, debtorCapacityAmount: null, excessAmount: null };
    const { amount: currentOutstandingAmount, reason: unavailableReason } =
      withheld ? { amount: null, reason: withheld }
        : payerScope.status === "SCOPED"
        ? { amount: payerScope.outstanding, reason: undefined }
        : await this.readCurrentOutstanding(tenantId, caseId, currency, asOfDate, warnings, allocationHeld);
    // Dosyanın kalanı gösterilse bile mahsup tutarı kalem kayıtlarından gelir: eski ödeme onlara yazılmamışsa ya da ayrım doğrulanamıyorsa boş kalır.
    // Kalanı yalnız asıl alacağı olmadığı için hesaplanmayan dosyada tutar doğrudur ve kalır.
    if (remainder && (unallocatedPayment || withheld || (currentOutstandingAmount === null && !(await this.splitVerified(tenantId, caseId))))) {
      remainder = { ...remainder, allocatableAmount: null, excessAmount: null };
    }

    // Kalan borç hesaplanamadıysa ona bağlı tutarlar da boştur; sıfır ya da eksik bir borç yazılmaz.
    const paymentAmount = roundMoney(amount);
    const known = currentOutstandingAmount;
    const appliedAmount = allocationHeld ? ZERO : known && roundMoney(minMoney(paymentAmount, known));
    const overpaymentAmount = allocationHeld ? ZERO : known && roundMoney(maxMoney(ZERO, paymentAmount.minus(known)));
    const projectedOutstandingAmount = allocationHeld ? known : known && roundMoney(maxMoney(ZERO, known.minus(paymentAmount)));
    if (overpaymentAmount?.greaterThan(0)) {
      warnings.push("PAYMENT_EXCEEDS_CURRENT_OUTSTANDING");
    }

    const baseDistributionPreview = await this.buildDistributionPreview(
      caseId,
      paymentAmount,
    );
    // K3-L: mahsup bekletilecekse dağıtım önizlemesi ÜRETİLMEZ — para henüz hiçbir borçlu hesabına düşmedi;
    // müvekkile dağıtılabilir tutar mahsup tamamlanınca belli olur.
    const distributionPreview: PaymentPreviewResponseDto["distributionPreview"] = allocationHeld
      ? {
          source: baseDistributionPreview.source,
          status: "BLOCKED",
          totalAmount: baseDistributionPreview.totalAmount,
          requiresClientSelection: false,
          lines: [],
        }
      : baseDistributionPreview;
    if (allocationHeld) warnings.push("DISTRIBUTION_DEFERRED_UNTIL_ALLOCATION_COMPLETED");
    if (distributionPreview.status === "MANUAL_REQUIRED") {
      warnings.push("NO_ELIGIBLE_CASE_CLIENT_FOR_DISTRIBUTION");
    }
    if (distributionPreview.requiresClientSelection) {
      warnings.push("CLIENT_SELECTION_REQUIRED_FOR_DISTRIBUTION");
    }

    return {
      nonPersistent: true,
      caseId,
      asOfDate,
      asOfDateSource: paymentDate ? "PAYMENT_DATE" : "TURKEY_TODAY_DEFAULT",
      input: {
        amount: moneyToNumber(paymentAmount),
        ...(paymentDate ? { paymentDate } : {}),
        currency,
        ...(input.paymentMethod ? { paymentMethod: input.paymentMethod } : {}),
        caseDebtorId: input.caseDebtorId || null,
      },
      acceptance: {
        wouldAccept: blockingReasons.length === 0,
        blockingReasons,
        warnings,
      },
      balanceImpact: {
        currentOutstandingAmount: known && moneyToNumber(known),
        paymentAmount: moneyToNumber(paymentAmount),
        appliedAmount: appliedAmount && moneyToNumber(appliedAmount),
        overpaymentAmount: overpaymentAmount && moneyToNumber(overpaymentAmount),
        projectedOutstandingAmount: projectedOutstandingAmount && moneyToNumber(projectedOutstandingAmount),
        ...(unavailableReason ? { unavailableReason } : {}),
      },
      distributionPreview,
      ...(liability ? { liability } : {}),
      ...(remainder ? { remainder } : {}),
    };
  }

  /** Mahsup bekletilecekse uyarı kodu; yoksa null. Caller: preview(). Ölçüm yapılamazsa önizleme sonuç uydurmaz, uyarır; kayıt anında sunucu yeniden denetler. */
  private async allocationHoldOf(
    tenantId: string, caseId: string, day: string, amount: Prisma.Decimal, input: PaymentPreviewRequestDto, warnings: string[],
  ): Promise<string | null> {
    if (!this.summaryEngine) return null;
    try {
      const coverage = await this.summaryEngine.assessAccruedInterestCoverage(this.prisma, tenantId, caseId, new Date(`${day}T00:00:00.000Z`));
      if (!coverage.covered) return coverage.reason === "EARLIER_PAYMENT_RATE_PENDING" ? "ALLOCATION_HELD_EARLIER_PAYMENT_RATE_PENDING" : HELD_INTEREST;
      const hold = await this.summaryEngine.paymentPlanHold(this.prisma, tenantId, caseId, moneyToNumber(amount), await this.planOptions(caseId, input, day));
      return hold === null ? null : hold === "REVERSAL_ALLOCATION_MISSING" ? HELD_INTEREST : `ALLOCATION_HELD_${hold}`;
    } catch {
      warnings.push("ALLOCATION_PLAN_UNAVAILABLE");
      return null;
    }
  }

  /** Dağıtım planının seçenekleri: ödeyen borçlu, ödeme günü ve seçilen alacak. Callers: allocationHoldOf(), resolveUnreconcilableRemainder(). */
  private async planOptions(caseId: string, { caseDebtorId, designatedClaimItemId }: PaymentPreviewRequestDto, day: string) {
    const payer = caseDebtorId ? await this.prisma.caseDebtor.findFirst({ where: { id: caseDebtorId, caseId }, select: { debtorId: true } }) : null;
    return {
      onBehalfDebtorId: payer?.debtorId ?? null, onBehalfCaseDebtorId: caseDebtorId ?? null,
      entryDate: new Date(`${day}T00:00:00.000Z`), designatedClaimItemId: designatedClaimItemId ?? null,
    };
  }

  /**
   * Seçimsiz (ya da paylı / tutarla sınırlı bağı olmayan) dosyada kalıcı kayda alınamayan kalan tutar. Kayıt yolundaki
   * `refuseUnreconcilableRemainder` koşuluyla aynı: ödeme borçlu belirtilmiş ya da haciz / icra dairesi kaynaklı. Plan
   * `SummaryEngineService.planPaymentAllocation` ile (kayıt yolunun kullandığı dağıtım planı) hesaplanır; plan kurulamazsa
   * önizleme engel UYDURMAZ (uyarı verir) — işlem anı denetimi yine uygulanır.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - CasePaymentPreviewService.preview() → kabul kararı ve uyarılar
   * </remarks>
   */
  private async resolveUnreconcilableRemainder(args: {
    tenantId: string;
    caseId: string;
    payerScope: PayerScope;
    asOfDate: string;
    amount: Prisma.Decimal;
    input: PaymentPreviewRequestDto;
    restrictedSource: boolean;
    warnings: string[];
  }): Promise<PaymentPreviewRemainderDto | undefined> {
    const { tenantId, caseId, payerScope, amount, input, restrictedSource, warnings } = args;
    const signal = Boolean(input.caseDebtorId) || restrictedSource;
    if (!signal) return undefined;
    // Bekletme nedenleri (borçlu belirsiz / sorumlu kalem yok) kendi uyarısını taşır; paylı / tutarla sınırlı bağ kendi
    // dar istisna yolundadır (`liability`).
    if (payerScope.status === "PAYER_REQUIRED" || payerScope.status === "PAYER_NOT_LIABLE") return undefined;
    if (payerScope.status === "SCOPED" && payerScope.liability?.shareOrCapBound) return undefined;
    if (!this.summaryEngine) return undefined;
    try {
      const plan = await this.summaryEngine.planPaymentAllocation(
        this.prisma, tenantId, caseId, moneyToNumber(amount), await this.planOptions(caseId, input, args.asOfDate),
      );
      if (!plan.ledgerAllocationEnabled || !plan.hasClaimItems || plan.selectionBound || plan.excessAmount <= 0) return undefined;
      return {
        allocatableAmount: plan.plannedAllocatedAmount,
        excessAmount: plan.excessAmount,
        handling: isExternalRealizedReceipt({ sourceType: input.sourceType?.toUpperCase(), channel: input.channel?.toUpperCase() })
          ? "ALLOCATION_HELD"
          : "REJECTED",
      };
    } catch {
      warnings.push("ALLOCATION_PLAN_UNAVAILABLE");
      return undefined;
    }
  }

  /**
   * K3-L — önizlemede ödeyen borçlu kapsamı. Kısıtlı kalem yoksa bugünkü davranış (UNRESTRICTED).
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * ///  - CasePaymentPreviewService.preview() → kalan borç ve kabul kararı
   * /// </remarks>
   */
  private async resolvePayerScope(
    tenantId: string,
    caseId: string,
    currency: string,
    caseDebtorId?: string,
    convertedDebt: ConvertedDebt | null = null,
  ): Promise<PayerScope> {
    const stored = await this.prisma.claimItem.findMany({
      where: { tenantId, caseId, ...(convertedDebt ? {} : { currency }), status: ClaimItemStatus.ACTIVE },
      select: { id: true, currency: true, amount: true, demandedAmount: true, collectedAmount: true, isAllDebtorsLiable: true, liableDebtorIds: true },
    });
    const inDebtCurrency = convertedDebt !== null && isViewable(convertedDebt, stored);
    const items = inDebtCurrency ? await viewItemsInDebt(this.prisma, { tenantId, caseId }, convertedDebt, stored) : stored;
    // Seçimlik sorumluluk: etkin seçim varsa kapsam ve kapasite seçim kaydından (tahsilat yoluyla AYNI okuyucu).
    const liabilityScope = await resolveCaseLiabilityAllocationScope(this.prisma, {
      tenantId,
      caseId,
      activeItems: items,
      onBehalfCaseDebtorId: caseDebtorId ?? null,
      inDebtCurrency,
    });
    if (liabilityScope) {
      if (liabilityScope.scope.holdReason === "ON_BEHALF_DEBTOR_REQUIRED") return { status: "PAYER_REQUIRED" };
      if (liabilityScope.scope.holdReason === "ON_BEHALF_DEBTOR_NOT_LIABLE") return { status: "PAYER_NOT_LIABLE" };
      // Borçlu gerekmiyorsa (bütün kalemler herkese açık) mevcut dosya düzeyi kalan hesabı aynen kullanılır.
      if (!liabilityScope.onBehalfDebtorId) return { status: "UNRESTRICTED" };
      return {
        status: "SCOPED",
        outstanding: new Prisma.Decimal(liabilityScope.scope.totalCapacityKurus.toString()).div(100),
        liability: {
          capacityKurus: liabilityScope.scope.totalCapacityKurus,
          shareOrCapBound: liabilityScope.scope.shareOrCapBound,
        },
      };
    }
    if (!hasRestrictedLiability(items)) return { status: "UNRESTRICTED" };
    const payer = caseDebtorId
      ? await this.prisma.caseDebtor.findFirst({ where: { id: caseDebtorId, caseId }, select: { debtorId: true } })
      : null;
    if (!payer) return { status: "PAYER_REQUIRED" };
    const scoped = items.filter((item) => isItemLiableForDebtor(item, payer.debtorId));
    if (scoped.length === 0) return { status: "PAYER_NOT_LIABLE" };
    const outstanding = scoped.reduce((sum, item) => {
      const demanded = item.demandedAmount == null ? toDecimal(item.amount) : toDecimal(item.demandedAmount);
      return sum.plus(maxMoney(ZERO, demanded.minus(toDecimal(item.collectedAmount))));
    }, new Prisma.Decimal(0));
    return { status: "SCOPED", outstanding: roundMoney(outstanding) };
  }

  /** Dosyanın mahsubu doğrulanıyor mu? Denetim yapılamadıysa doğrulanmamıştır. Caller: preview(). */
  private async splitVerified(tenantId: string, caseId: string): Promise<boolean> {
    try {
      return await caseAllocationVerified(this.prisma, this.caseBalanceService, { tenantId, caseId });
    } catch {
      return false;
    }
  }

  private async assertCaseDebtorScope(
    tenantId: string,
    caseId: string,
    caseDebtorId?: string,
  ): Promise<void> {
    if (caseDebtorId === undefined || caseDebtorId === null) return;
    if (caseDebtorId.trim() === "") {
      throw new BadRequestException("Odeme onizleme borclu baglantisi gecersiz");
    }

    const caseDebtor = await this.prisma.caseDebtor.findFirst({
      where: {
        id: caseDebtorId,
        caseId,
        lifecycleStatus: CaseDebtorLifecycleStatus.ACTIVE,
        case: { tenantId },
      },
      select: { id: true },
    });
    if (!caseDebtor) {
      throw new BadRequestException("Odeme onizleme borclu baglantisi gecersiz");
    }
  }

  /**
   * Dosyanın kalan borcu: borç raporu ve kapak hesabıyla aynı okuma. Hesap durduysa tutar yoktur, nedeni vardır; asıl
   * alacak eksi tahsilat yerine konmaz. Daha geç tarihli bir ödeme zaten sayılmışsa borç o güne göre okunur: kayıt da o ödemeden
   * kalanı kapatır (kaleme yazılmamış eski ödeme varken buraya gelinmez; faiz işleyen dosyada böyle bir ödeme zaten bekletilir).
   *
   * <remarks>Çağrıldığı yerler: CasePaymentPreviewService.preview()</remarks>
   */
  private async readCurrentOutstanding(
    tenantId: string,
    caseId: string,
    currency: string,
    asOfDate: string,
    warnings: string[],
    allocationHeld: boolean,
  ): Promise<{ amount: Prisma.Decimal | null; reason?: string }> {
    try {
      const latest = allocationHeld ? null : await latestAllocatedPaymentDay(this.prisma, { tenantId, caseId });
      const day = latest !== null && latest > asOfDate ? latest : asOfDate;
      const { interest, others } = await readCaseDebt(this.caseBalanceService, tenantId, caseId, currency, day);
      const remaining = interest.available ? interest.totals?.remainingDebt ?? null : null;
      if (remaining !== null) {
        // YR-4 (soru 19-A): ayrımı doğrulanamayan mahsuptan kalan borç kesin değer olarak dönmez (borç raporu ve kapakla aynı)
        if (await caseAllocationVerified(this.prisma, this.caseBalanceService, { tenantId, caseId })) {
          return { amount: roundMoney(maxMoney(ZERO, toDecimal(remaining))) };
        }
        warnings.push("CURRENT_BALANCE_UNAVAILABLE");
        return { amount: null, reason: UNVERIFIED_SPLIT_REASON };
      }
      // Başka para birimindeki borç bu para biriminin borcu sayılmaz
      if (others.some((row) => row.remainingDebt !== null)) warnings.push("CURRENT_BALANCE_CURRENCY_NOT_COMPUTED");
      warnings.push(this.caseBalanceService ? "CURRENT_BALANCE_UNAVAILABLE" : "CURRENT_BALANCE_SERVICE_UNAVAILABLE");
      return { amount: null, reason: debtUnavailableReason(interest) ?? DEBT_SERVICE_FAILED };
    } catch {
      warnings.push("CURRENT_BALANCE_UNAVAILABLE");
      return { amount: null, reason: DEBT_SERVICE_FAILED };
    }
  }

  private async buildDistributionPreview(
    caseId: string,
    amount: Prisma.Decimal,
  ): Promise<PaymentPreviewResponseDto["distributionPreview"]> {
    const creditors = await this.prisma.caseClient.findMany({
      where: {
        caseId,
        role: { in: ELIGIBLE_CLIENT_ROLES },
      },
      select: {
        id: true,
        role: true,
        client: {
          select: {
            displayName: true,
            firstName: true,
            lastName: true,
            companyName: true,
          },
        },
      },
      orderBy: [{ assignedAt: "asc" }, { id: "asc" }],
    });

    if (creditors.length === 0) {
      return {
        source: "UNKNOWN",
        status: "MANUAL_REQUIRED",
        totalAmount: moneyToNumber(amount),
        requiresClientSelection: false,
        lines: [],
      };
    }

    if (creditors.length > 1) {
      return {
        source: "CASE_CREDITOR_CLUSTER",
        status: "HELD_PENDING_DISTRIBUTION",
        totalAmount: moneyToNumber(amount),
        requiresClientSelection: true,
        lines: [],
      };
    }

    const creditor = creditors[0];
    return {
      source: "SINGLE_CASE_CLIENT",
      status: "HELD_PENDING_DISTRIBUTION",
      totalAmount: moneyToNumber(amount),
      requiresClientSelection: false,
      lines: [
        {
          type: "CLIENT_PAYABLE",
          amount: moneyToNumber(amount),
          caseClientId: creditor.id,
          ...(clientDisplayName(creditor.client) ? { clientName: clientDisplayName(creditor.client) } : {}),
        },
      ],
    };
  }
}
