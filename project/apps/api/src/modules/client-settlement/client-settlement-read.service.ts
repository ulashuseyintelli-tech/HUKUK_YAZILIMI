import * as f03 from '../../common/f03-read-fields';
import { Injectable, BadRequestException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { completedExpensePaymentReversalWhere } from '../expense-request/expense-payment-reversal-completed';
import { listPayoutRefunds, sumPayoutRefunds } from '../accounting-journal/client-payout-refund-lines';
import { readActiveAllocationHoldSummary } from '../collection/collection-allocation-hold';
import {
  buildClientAccountingCurrencyScope,
  type ClientAccountingCaseCurrencyScopeInfo,
  type ClientAccountingCurrencyObservation,
  type ClientAccountingCurrencySource,
  type ClientAccountingCurrencyStatus,
} from './client-accounting-currency-scope';

import { ADVANCE_OWNER_UNREADABLE_NOTICE, readSharedCaseAdvance, type SharedCaseAdvance } from './shared-case-advance';
import { assertNativeSummaryMoney, nativeSummaryCurrency, nativeSummaryUnavailable, type ClientAccountingNativeGroup, type ClientAccountingNativeSummary } from './client-accounting-native-summary';

const ZERO = new Prisma.Decimal(0);
export const ELIGIBLE_ROLES = ['ALACAKLI', 'ORTAK_ALACAKLI'];

export interface ClientAccountingCaseItem {
  caseId: string;
  caseClientId: string;
  role: string;
  caseNumber: string;
  executionFileNumber: string | null;
  /** Dosyanın kayıtlı para birimi (Case.currency). Tahsilat ve dağıtım dosya para birimini taşır (RCV-COL-CURRENCY-BOUNDARY-01). */
  currency: string;
  /** Takip başlangıç tarihi (case.caseDate) ISO — Faz7-E ekstre default period fallback'i için. */
  caseOpenedAt: string | null;
}

export interface ClientPayoutListItem {
  id: string;
  caseId: string;
  caseClientId: string;
  amount: string;
  currency: string;
  status: string;
  paidAt: Date;
  paidById: string;
  note: string | null;
}

/** Faz A — Genel Cari dosya kırılımı. A=müvekkile özgü, B=dosya geneli (Decimal string). */
export interface ClientCaseBreakdownItem {
  caseId: string;
  caseNumber: string;
  executionFileNumber: string | null;
  role: string;
  // A — müvekkile özgü (caseClientId / clientId scope)
  payableNet: string;
  paidToClient: string;
  expenseRequested: string;
  expensePaid: string;
  /** CL-R12: same per-request remaining projection as the client total; additive read field. */
  expenseUnpaid?: string;
  /** TM3 Faz C C-1 — net ClientOffset (APPLY−REVERSAL) payable bacağı (payableCaseId). payableNet'e ZATEN yansıdı (bilgi). */
  offsetPayableApplied: string;
  /** TM3 Faz C C-1 — net ClientOffset (APPLY−REVERSAL) masraf bacağı (expenseCaseId). expense unpaid'i düşürür. */
  offsetExpenseApplied: string;
  // B — dosya geneli / paylaşılan bağlam (caseId scope — müvekkile atfedilmez)
  debtorCollection: string;
  pendingDistribution: string;
  /** K3-L — mahsubu BEKLETİLEN tahsilat: dağıtıma KAPALI (pendingDistribution içinde, ayrı gösterilir). */
  allocationHeld: string;
  /** K3-L — pendingDistribution − allocationHeld: mahsubu tamamlanmış, dağıtım bekleyen tutar. */
  pendingDistributionExcludingHeld: string;
  /** Hesap yoksa '0' kalır (geriye uyumluluk); bu değer yalnız `advanceAccountExists` true iken bir bakiyedir. */
  advanceBalance: string;
  /** B02-EK-4 — dosyanın bu para biriminde avans hesabı (CaseBalance) var mı. false → "hesap yok"; bakiye sıfır DEĞİL. */
  advanceAccountExists: boolean;
  /**
   * S41 — yalnız ortak dosyada: müvekkilin kayıtlı ve kullanılabilir avansı. O dosyada `advanceBalance` dosya toplamı DEĞİL kayıtlı
   * avanstır; `registered` null ise '0' kalır ve bir bakiye değildir.
   */
  advanceShared?: SharedCaseAdvance;
  /** pendingDistribution < 0 → veri tutarsızlığı (sessiz sıfırlama YOK; kontrol gerekli). */
  needsReview: boolean;
  /**
   * G1 — bu dosyanın istenen para birimi görünümündeki kapsamı (sunucu beyanı; ekran hesaplamaz). Kapsam DISI ise dosya
   * para birimine bağlı değerler bu görünümde yoktur ve sıfır diye gösterilmemelidir. Mevcut alanlar DEĞİŞMEZ.
   */
  paraBirimiKapsami: ClientAccountingCaseCurrencyScopeInfo;
}

/**
 * Faz A — Müvekkil Genel Cari (client-level read-only projection). YENİ defter/entity YOK;
 * mevcut computeOutstanding/ClientPayout/Collection/CollectionDisposition/CaseBalance/ExpenseRequest
 * kaynaklarından client-level toplama. A grubu (müvekkile özgü) caseClientId/clientId scope;
 * B grubu (dosya geneli) DISTINCT caseId scope (çift sayma yok). Mahsup YOK (netPosition bilgi-amaçlı).
 */
export interface ClientAccountingSummary {
  clientId: string;
  currency: string;
  /** A grubu — müvekkile ÖZGÜ (temiz toplanır). */
  clientScoped: {
    payableNet: string; // Σ outstanding (caseClientId)
    paidToClient: string; // Σ ClientPayout RECORDED (caseClientId)
    expenseRequested: string; // Σ ExpenseRequest.totalAmount (clientId)
    expensePaid: string; // Σ ExpenseRequest.paidTotal (clientId)
    expenseUnpaid: string; // requested − paid − net ClientOffset (masraf bacağı)
    /** TM3 Faz C C-1 — Σ net ClientOffset (APPLY−REVERSAL). Payable+expense bacaklarını AYNI tutarda düşürür → netPosition DEĞİŞMEZ. */
    offsetApplied: string;
    offsettableNetPosition: string; // payableNet − expenseUnpaid — BİLGİ; defter kaydı DEĞİL (offset'ten BAĞIMSIZ invariant)
  };
  /** B grubu — DOSYA GENELİ / paylaşılan bağlam (müvekkile atfedilmez), distinct caseId toplamı. */
  caseScopedContext: {
    debtorCollection: string; // Σ CONFIRMED Collection (distinct caseId)
    pendingDistribution: string; // Σ (CONFIRMED Collection − POSTED disposition; manuel geri alma işaretli dağıtım HARİÇ)
    allocationHeld: string; // Σ mahsubu BEKLETİLEN tahsilat (dağıtıma kapalı; pendingDistribution içinde)
    pendingDistributionExcludingHeld: string; // pendingDistribution − allocationHeld
    advanceBalance: string; // Σ CaseBalance.balance; ortak dosyada müvekkilin kayıtlı avansı (S41)
    advanceNote?: string; // S41 — toplamda ortak dosya varsa ne toplandığı
    advanceAccountExists: boolean; // B02-EK-4 — en az bir dosyada bu para biriminde avans hesabı var mı
  };
  /** Herhangi bir dosyada pendingDistribution negatif → kontrol gerekli. */
  needsReview: boolean;
  caseBreakdown: ClientCaseBreakdownItem[];
  /**
   * G1 — bu özetin yalnız istenen para biriminin kayıtlarını kapsadığının ve müvekkilin başka para biriminde kaydı olup
   * olmadığının sunucu beyanı (doğru büro + müvekkil kapsamından). Toplamlar çevrilmez, başka para birimiyle birleştirilmez.
   */
  paraBirimiDurumu: ClientAccountingCurrencyStatus;
}

/** TM3 Faz A-MOV — birleşik hareket projection kaynak tipleri. */
export type MovementSourceType =
  | 'COLLECTION'
  | 'COLLECTION_DISPOSITION'
  | 'CLIENT_PAYOUT'
  | 'CLIENT_OFFSET'
  | 'EXPENSE_REQUEST'
  | 'EXPENSE_PAYMENT'
  | 'EXPENSE_PAYMENT_REVERSAL' // Y-55: kesinleşmiş ödeme ters kaydı (veritabanı enum'u değil, yalnız okuma sözleşmesi)
  | 'CASE_BALANCE';

/** A grubu (müvekkile özgü) vs B grubu (dosya geneli / paylaşılan bağlam). */
export type MovementScopeGroup = 'CLIENT_SPECIFIC' | 'CASE_CONTEXT';

/**
 * Hareketin müvekkilin carisine yönü — yalnız ETİKET/BİLGİ. Defter kaydı veya mahsup DEĞİL.
 * CASE_CONTEXT hareketleri her zaman NO_DIRECT_CLIENT_EFFECT (dosya geneli, müvekkile atfedilmez).
 */
export type MovementClientEffect =
  | 'INCREASE_CLIENT_PAYABLE'
  | 'DECREASE_CLIENT_PAYABLE'
  | 'INCREASE_CLIENT_EXPENSE_DEBT'
  | 'DECREASE_CLIENT_EXPENSE_DEBT'
  | 'NO_DIRECT_CLIENT_EFFECT';

/**
 * Tek bir birleşik hareket satırı (read-only projection). Hiçbir kayıt yaratmaz/değiştirmez.
 * `amount` her zaman pozitif tutar string'i; yön `clientEffect` ile taşınır (running balance YOK — v1).
 */
export interface ClientAccountingMovement {
  id: string; // projection-stable: `${prefix}:${sourceId}`
  sourceType: MovementSourceType;
  sourceId: string;
  scopeGroup: MovementScopeGroup;
  occurredAt: string; // ISO
  caseId: string;
  caseNo: string;
  caseClientId: string | null;
  label: string;
  description: string | null;
  amount: string; // Decimal string (pozitif)
  currency: string;
  clientEffect: MovementClientEffect;
  status: string;
  needsReview?: boolean;
}

export interface ClientMovementsResult {
  items: ClientAccountingMovement[];
  page: number;
  pageSize: number;
  total: number;
  /** Y-55: bu kurulumun veritabanı hakkı ters kaydı okumuyor; listede ödeme geri alma satırı OLMAYABİLİR (yok anlamına gelmez). */
  expensePaymentReversalsUnavailable?: true;
}

export interface ClientMovementsOptions {
  scope?: 'client' | 'case';
  caseId?: string;
  group?: MovementScopeGroup;
  currency?: string;
  page?: number;
  pageSize?: number;
  from?: string; // ISO/parse-edilebilir tarih (alt sınır, dahil)
  to?: string; // ISO/parse-edilebilir tarih (üst sınır, dahil)
}

/**
 * TM3 Faz 7 read addendum — müvekkil muhasebesi READ contract'ı (mutation YOK).
 *
 * Outstanding hesabı TEK kaynak: hem POST /client-payouts (ClientPayoutService) hem
 * GET outstanding bu `computeOutstanding`'i kullanır → frontend/backend drift yok.
 * Scope her zaman tenant+case+caseClientId(+currency). clientId disposition scope DEĞİL;
 * finansal bağ caseClientId. UI bu hesabı kalıcı yapmaz (otorite backend).
 */
@Injectable()
export class ClientSettlementReadService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * caseClientId BU case'in eligible alacaklısı (ALACAKLI/ORTAK_ALACAKLI) + aynı tenant mı?
   * Değilse BadRequestException (foreign/wrong-role/tenant mismatch). clientId ile authz YOK.
   *
   * Çağrıldığı yerler:
   *  - ClientPayoutService.create()
   *  - ClientSettlementReadService.getOutstanding() / listPayouts()
   */
  async assertEligibleCaseClient(tenantId: string, caseId: string, caseClientId: string): Promise<void> {
    const cc = await this.prisma.caseClient.findFirst({
      where: { id: caseClientId, caseId, role: { in: ELIGIBLE_ROLES }, client: { tenantId } },
      select: { id: true },
    });
    if (!cc) {
      throw new BadRequestException('caseClientId geçersiz/yabancı veya uygun rolde değil (ALACAKLI/ORTAK_ALACAKLI)');
    }
  }

  /**
   * Outstanding payable (TEK KAYNAK, drift yok): Σ POSTED CLIENT_PAYABLE (underlying Collection
   * CONFIRMED) − Σ RECORDED ClientPayout + Σ müvekkilin iadesi (yevmiye) − Σ APPLY ClientOffset(payable leg) + Σ REVERSAL ClientOffset.
   * Scope tenant+case+caseClientId+currency. manualReversalRequiredAt dolu POSTED disposition dahil değil.
   * HELD/CONTRACTUAL_FEE/FIRM_REIMB/CollectionDispositionLine-tipi-OFFSET/OTHER ve BalanceLedger DAHİL DEĞİL.
   * (ClientOffset ≠ CollectionDispositionLine.type 'OFFSET'; ClientOffset Faz C C-1 read-time uygulanır, MUTATE etmez.)
   *
   * @param db PrismaService (read) veya tx (ClientPayoutService transaction içi).
   * Çağrıldığı yerler:
   *  - ClientPayoutService.create() (db=tx, advisory-lock altında)
   *  - ClientSettlementReadService.getOutstanding() (db=this.prisma)
   *  - ClientSettlementReadService.getClientAccountingSummary() (payableNet hesaplamasi)
   */
  async computeOutstanding(
    db: Prisma.TransactionClient,
    tenantId: string,
    caseId: string,
    caseClientId: string,
    currency: string,
  ): Promise<Prisma.Decimal> {
    const payableLines = await db.collectionDispositionLine.findMany({
      where: {
        type: 'CLIENT_PAYABLE',
        caseClientId,
        disposition: { tenantId, caseId, currency, status: 'POSTED', manualReversalRequiredAt: null },
      },
      select: { amount: true, disposition: { select: { collectionId: true } } },
    });

    const collectionIds = [...new Set(payableLines.map((l) => l.disposition.collectionId))];
    let confirmed = new Set<string>();
    if (collectionIds.length > 0) {
      const rows = await db.collection.findMany({
        where: { id: { in: collectionIds }, tenantId, caseId, status: 'CONFIRMED' },
        select: { id: true },
      });
      confirmed = new Set(rows.map((r) => r.id));
    }
    let payable = ZERO;
    for (const l of payableLines) {
      if (confirmed.has(l.disposition.collectionId)) payable = payable.plus(l.amount);
    }

    const paidAgg = await db.clientPayout.aggregate({
      _sum: { amount: true },
      where: { tenantId, caseId, caseClientId, currency, status: 'RECORDED' },
    });

    // TM3 Faz C C-1 — ClientOffset (payable leg) read-time subtraction. Kayıt MUTATE edilmez; APPLY uygulanan
    // mahsubu düşer, REVERSAL geri ekler (net etki = aktif APPLY − reverse). Offset yokken sonuç birebir aynı.
    const offApply = await db.clientOffset.aggregate({
      _sum: { amount: true },
      where: { tenantId, currency, kind: 'APPLY', payableCaseId: caseId, payableCaseClientId: caseClientId },
    });
    const offReversal = await db.clientOffset.aggregate({
      _sum: { amount: true },
      where: { tenantId, currency, kind: 'REVERSAL', payableCaseId: caseId, payableCaseClientId: caseClientId },
    });

    return payable
      .minus(paidAgg._sum.amount ?? ZERO)
      .plus(await sumPayoutRefunds(db, { tenantId, caseId, caseClientId, currency }))
      .minus(offApply._sum.amount ?? ZERO)
      .plus(offReversal._sum.amount ?? ZERO);
  }

  /**
   * S8-B FAZ-1b — ExpenseRequest kalan ödenmemiş (TEK KAYNAK · drift yok). ClientOffsetService'teki private
   * computeExpenseRequestUnpaid'i REPLACE eder + reimbursement application terimlerini ekler. Tüketiciler:
   * offset eligibility/availability, dağıtım öneri motoru, UYAP gate, summary, expense detail, distribution preview;
   * ExpenseRequestService.getExpenseSummaryForCase (yalnız açık remainingCurrency okuması).
   *
   * remaining = totalAmount − paidTotal
   *   − Σ ClientOffset(APPLY) + Σ ClientOffset(REVERSAL)
   *   − Σ ExpenseApplication(APPLY) + Σ ExpenseApplication(REVERSAL)
   *
   * RAW döner (clamp YOK); negatif = over-application sinyali (caller display'de clamp eder, summary needsReview gibi).
   * ⚠️ paidTotal ASLA mutate edilmez (projection-first); reimbursement kapanışı yalnız application satırlarından türer.
   *
   * @param db PrismaService (read) veya tx (post() advisory-lock altında re-validate).
   */
  async computeExpenseRemaining(
    db: Prisma.TransactionClient,
    tenantId: string,
    expenseRequestId: string,
    totalAmount: Prisma.Decimal,
    paidTotal: Prisma.Decimal,
  ): Promise<Prisma.Decimal> {
    const offApply = await db.clientOffset.aggregate({ _sum: { amount: true }, where: { tenantId, expenseRequestId, kind: 'APPLY' } });
    const offReversal = await db.clientOffset.aggregate({ _sum: { amount: true }, where: { tenantId, expenseRequestId, kind: 'REVERSAL' } });
    const reimbApply = await db.collectionDispositionExpenseApplication.aggregate({ _sum: { amount: true }, where: { tenantId, expenseRequestId, kind: 'APPLY' } });
    const reimbReversal = await db.collectionDispositionExpenseApplication.aggregate({ _sum: { amount: true }, where: { tenantId, expenseRequestId, kind: 'REVERSAL' } });
    return totalAmount
      .minus(paidTotal)
      .minus(offApply._sum.amount ?? ZERO)
      .plus(offReversal._sum.amount ?? ZERO)
      .minus(reimbApply._sum.amount ?? ZERO)
      .plus(reimbReversal._sum.amount ?? ZERO);
  }

  /**
   * GET outstanding — caseClientId doğrula + hesapla (read).
   * Çağrıldığı yerler:
   *  - DispositionController.outstanding() → GET /collection-dispositions/case/:caseId/outstanding
   */
  async getOutstanding(
    tenantId: string,
    caseId: string,
    caseClientId: string,
    currency: string,
  ): Promise<{ caseId: string; caseClientId: string; currency: string; outstanding: string }> {
    if (!caseClientId) throw new BadRequestException('caseClientId zorunlu');
    await this.assertEligibleCaseClient(tenantId, caseId, caseClientId);
    const outstanding = await this.computeOutstanding(this.prisma, tenantId, caseId, caseClientId, currency || 'TRY');
    return { caseId, caseClientId, currency: currency || 'TRY', outstanding: outstanding.toString() };
  }

  /**
   * Müvekkilin (clientId) dosyaları + caseClientId resolve. clientId yalnız giriş bağlamı;
   * finansal scope için caseClientId döner. Yalnız tenant içi + ALACAKLI/ORTAK_ALACAKLI.
   * `currency` dosyanın kayıtlı para birimidir: çağıran outstanding / payout okumalarını bu para birimiyle ister.
   * Sabit 'TRY' dövizli dosyada ödenecek tutarı 0 gösteriyordu; burada çevirme / toplama YOK (REC-FX-001/002).
   * Çağrıldığı yerler:
   *  - ClientAccountingController.cases() → GET /clients/:clientId/accounting/cases
   */
  async listClientCases(tenantId: string, clientId: string, caseFilter?: Prisma.CaseWhereInput): Promise<{ items: ClientAccountingCaseItem[] }> {
    // caseFilter (F02 P3 tarama S3): verilirse liste yalnız bu dosya süzgecine uyan dosyaları taşır.
    const rows = await this.prisma.caseClient.findMany({
      where: { clientId, role: { in: ELIGIBLE_ROLES }, client: { tenantId }, ...(caseFilter ? { case: caseFilter } : {}) },
      select: {
        id: true,
        caseId: true,
        role: true,
        case: { select: { fileNumber: true, executionFileNumber: true, caseDate: true, currency: true } },
      },
      orderBy: { assignedAt: 'desc' },
    });
    return {
      items: rows.map((r) => ({
        caseId: r.caseId,
        caseClientId: r.id,
        role: r.role,
        caseNumber: r.case?.fileNumber ?? '',
        executionFileNumber: r.case?.executionFileNumber ?? null,
        currency: r.case?.currency ?? 'TRY',
        caseOpenedAt: r.case?.caseDate ? r.case.caseDate.toISOString() : null,
      })),
    };
  }

  /**
   * ClientPayout listesi (paginated). Cross-tenant/caseClient sızıntısı yok (where her zaman tenantId).
   * Çağrıldığı yerler:
   *  - ClientPayoutController.list() → GET /client-payouts
   */
  async listPayouts(
    tenantId: string,
    filters: { caseId?: string; caseClientId?: string; currency?: string; from?: string; to?: string; page?: number; limit?: number },
    /** F02 P3 tarama S3: dosya süzgeçsiz listede aktörün görebildiği dosyaları çözer (`null` → süzme yok). ClientPayout'ta dosya ilişkisi yok. */
    visibleCaseIds?: (caseIds: string[]) => Promise<Set<string> | null>,
  ): Promise<{ items: ClientPayoutListItem[]; page: number; limit: number; total: number }> {
    if (filters.caseId && filters.caseClientId) {
      await this.assertEligibleCaseClient(tenantId, filters.caseId, filters.caseClientId);
    }
    const where: Prisma.ClientPayoutWhereInput = { tenantId, status: 'RECORDED' };
    if (filters.caseId) where.caseId = filters.caseId;
    if (filters.caseClientId) where.caseClientId = filters.caseClientId;
    if (filters.currency) where.currency = filters.currency;
    if (filters.from || filters.to) {
      where.paidAt = {
        ...(filters.from ? { gte: new Date(filters.from) } : {}),
        ...(filters.to ? { lte: new Date(filters.to) } : {}),
      };
    }
    if (!filters.caseId && visibleCaseIds) {
      const candidates = await this.prisma.clientPayout.findMany({ where, distinct: ['caseId'], select: { caseId: true } });
      const visible = await visibleCaseIds(candidates.map((row) => row.caseId));
      if (visible) where.caseId = { in: [...visible] }; // sayı ve sayfalama aynı süzgeçle
    }
    const take = Math.min(Math.max(Number(filters.limit) || 50, 1), 200);
    const page = Math.max(Number(filters.page) || 1, 1);
    const [rows, total] = await Promise.all([
      this.prisma.clientPayout.findMany({
        where,
        orderBy: { paidAt: 'desc' },
        skip: (page - 1) * take,
        take,
        select: { id: true, caseId: true, caseClientId: true, amount: true, currency: true, status: true, paidAt: true, paidById: true, note: !f03.limited },
      }),
      this.prisma.clientPayout.count({ where }),
    ]);
    return {
      items: rows.map((r) => ({ ...r, note: f03.limited ? null : r.note, amount: r.amount.toString() })),
      page,
      limit: take,
      total,
    };
  }

  /**
   * Faz A — Müvekkil Genel Cari (client-level read-only projection). Yeni defter YOK.
   * A grubu (müvekkile özgü): her CaseClient için computeOutstanding + ClientPayout; ExpenseRequest clientId.
   * B grubu (dosya geneli): DISTINCT caseId için Σ CONFIRMED Collection − Σ POSTED disposition (iptal işaretlisi hariç) + CaseBalance.
   * Çağrıldığı yerler:
   *  - ClientAccountingController.summary() → GET /clients/:clientId/accounting/summary
   */
  async getClientAccountingSummary(
    tenantId: string,
    clientId: string,
    currency = 'TRY',
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<ClientAccountingSummary> {
    const ccRows = await db.caseClient.findMany({
      where: { clientId, role: { in: ELIGIBLE_ROLES }, client: { tenantId } },
      select: {
        id: true,
        caseId: true,
        role: true,
        case: { select: { fileNumber: true, executionFileNumber: true, currency: true } },
      },
      orderBy: { assignedAt: 'desc' },
    });

    // DISTINCT caseId → B grubu çift sayma yok (aynı dosyada birden çok CaseClient bağı olabilir).
    const distinctCaseIds = [...new Set(ccRows.map((r) => r.caseId))];

    // A grubu — caseClientId scope (her CaseClient için)
    const aByCase = new Map<string, { payableNet: Prisma.Decimal; paid: Prisma.Decimal }>();
    let totalPayableNet = ZERO;
    let totalPaid = ZERO;
    for (const cc of ccRows) {
      const payableNet = await this.computeOutstanding(db, tenantId, cc.caseId, cc.id, currency);
      const paidAgg = await db.clientPayout.aggregate({
        _sum: { amount: true },
        where: { tenantId, caseId: cc.caseId, caseClientId: cc.id, currency, status: 'RECORDED' },
      });
      const refunds = await sumPayoutRefunds(db, { tenantId, caseId: cc.caseId, caseClientId: cc.id, currency });
      const paid = (paidAgg._sum.amount ?? ZERO).minus(refunds);
      totalPayableNet = totalPayableNet.plus(payableNet);
      totalPaid = totalPaid.plus(paid);
      const prev = aByCase.get(cc.caseId) ?? { payableNet: ZERO, paid: ZERO };
      aByCase.set(cc.caseId, { payableNet: prev.payableNet.plus(payableNet), paid: prev.paid.plus(paid) });
    }

    // B grubu — DISTINCT caseId scope (dosya geneli; müvekkile atfedilmez)
    const bByCase = new Map<string, { debtorCollection: Prisma.Decimal; pendingDist: Prisma.Decimal; allocationHeld: Prisma.Decimal; advance: Prisma.Decimal; advanceShared?: SharedCaseAdvance; advanceAccountExists: boolean; needsReview: boolean }>();
    let totalDebtorCollection = ZERO;
    let totalPendingDist = ZERO;
    let totalAllocationHeld = ZERO;
    let totalAdvance = ZERO;
    let anyAdvanceAccount = false;
    let anyNeedsReview = false;
    for (const caseId of distinctCaseIds) {
      const collAgg = await db.collection.aggregate({
        _sum: { amount: true },
        where: { tenantId, caseId, currency, status: 'CONFIRMED' },
      });
      const debtorCollection = collAgg._sum.amount ?? ZERO;
      // Tahsilatı iptal edilmiş (manuel geri alma işaretli) kesinleşmiş dağıtım hesaptan ÇIKAR: aynı iptal işareti
      // (`manualReversalRequiredAt`) computeOutstanding, hareket listesi, ekstre ve ödeme planında da esas alınır (VER-03).
      // Aksi halde iptal edilen tahsilat toplamdan düşerken dağıtımı düşmeye devam eder → negatif "dağıtım bekleyen" +
      // kalıcı "kontrol gerekli" ve aynı dosyadaki GERÇEK bekleyen tutar sessizce eksik görünürdü. Negatif değer
      // KIRPILMAZ: işaretsiz gerçek tutarsızlık (dağıtım > onaylı tahsilat) hâlâ negatif + needsReview üretir.
      const dispAgg = await db.collectionDisposition.aggregate({
        _sum: { totalAmount: true },
        where: { tenantId, caseId, currency, status: 'POSTED', manualReversalRequiredAt: null },
      });
      const postedDisp = dispAgg._sum.totalAmount ?? ZERO;
      // K3-L: mahsubu bekletilen tahsilat dağıtıma kapalıdır → AYRI alan; "dağıtılabilir bekleyen" = pendingDist − allocationHeld.
      // Gölge rapor (client-accounting-summary-shadow-report) kendi formül kopyasını taşır; bu değişiklik ona dokunmaz.
      const heldSummary = await readActiveAllocationHoldSummary(db, tenantId, caseId, currency);
      const allocationHeld = new Prisma.Decimal(heldSummary.amount);
      const pendingDist = debtorCollection.minus(postedDisp);
      const needsReview = pendingDist.lt(ZERO); // negatif → tutarsızlık; sessiz sıfırlama YOK
      if (needsReview) anyNeedsReview = true;
      // G1: avans bakiyesi yalnız istenen para biriminin bakiyesidir (başka para birimi bu toplama eklenmez; kapsam dışı olarak bildirilir).
      const bal = await db.caseBalance.findFirst({ where: { tenantId, caseId, currency }, select: { id: true, balance: true } });
      // B02-EK-4: hesap yokluğu sıfır bakiye değildir; toplama katkısı yoktur ve ayrı alanda bildirilir.
      const advanceAccountExists = bal != null;
      if (advanceAccountExists) anyAdvanceAccount = true;
      // S41: ortak dosyada dosya toplamı öteki müvekkilin avansını ele verirdi; müvekkilin kendi kayıtlı avansı yazılır.
      const advanceShared = bal
        ? (await readSharedCaseAdvance(db, { tenantId, caseId, clientId }))?.advance
        : undefined;
      const advance = advanceShared ? new Prisma.Decimal(advanceShared.registered ?? 0) : bal?.balance ?? ZERO;
      bByCase.set(caseId, { debtorCollection, pendingDist, allocationHeld, advance, advanceShared, advanceAccountExists, needsReview });
      totalDebtorCollection = totalDebtorCollection.plus(debtorCollection);
      totalPendingDist = totalPendingDist.plus(pendingDist);
      totalAllocationHeld = totalAllocationHeld.plus(allocationHeld);
      totalAdvance = totalAdvance.plus(advance);
    }

    // Masraf — clientId scope (ExpenseRequest hem clientId hem caseId taşır → breakdown gerçek caseId).
    // G1: masraf talepleri yalnız istenen para biriminde toplanır (başka para birimi bu toplama eklenmez; kapsam dışı olarak bildirilir).
    const expRows = await db.expenseRequest.findMany({
      where: { tenantId, clientId, status: { not: 'CANCELLED' }, currency },
      select: { id: true, caseId: true, totalAmount: true, paidTotal: true },
    });
    let expRequested = ZERO;
    let expPaid = ZERO;
    const expByCase = new Map<string, { requested: Prisma.Decimal; paid: Prisma.Decimal; unpaid: Prisma.Decimal }>();
    for (const e of expRows) {
      expRequested = expRequested.plus(e.totalAmount);
      expPaid = expPaid.plus(e.paidTotal);
      const prev = expByCase.get(e.caseId) ?? { requested: ZERO, paid: ZERO, unpaid: ZERO };
      expByCase.set(e.caseId, { requested: prev.requested.plus(e.totalAmount), paid: prev.paid.plus(e.paidTotal), unpaid: prev.unpaid });
    }

    // TM3 Faz C C-1 — net ClientOffset (APPLY−REVERSAL). Payable bacağı ZATEN computeOutstanding üzerinden
    // payableNet'e yansıdı; burada (a) masraf unpaid'i düş (b) breakdown için iki bacağı caseId bazında ayır.
    // offsetNet payable+expense'i AYNI tutarda düşürdüğü için offsettableNetPosition DEĞİŞMEZ (locked invariant).
    const offRows = await db.clientOffset.findMany({
      where: { tenantId, clientId, currency },
      select: { amount: true, kind: true, payableCaseId: true, expenseCaseId: true },
    });
    let offsetNet = ZERO; // Σ APPLY − Σ REVERSAL
    const offPayableByCase = new Map<string, Prisma.Decimal>();
    const offExpenseByCase = new Map<string, Prisma.Decimal>();
    for (const o of offRows) {
      const signed = o.kind === 'APPLY' ? o.amount : o.amount.negated();
      offsetNet = offsetNet.plus(signed);
      offPayableByCase.set(o.payableCaseId, (offPayableByCase.get(o.payableCaseId) ?? ZERO).plus(signed));
      offExpenseByCase.set(o.expenseCaseId, (offExpenseByCase.get(o.expenseCaseId) ?? ZERO).plus(signed));
    }
    // S8-B FAZ-1b — expenseUnpaid TEK KAYNAK = Σ per-request computeExpenseRemaining (offset + reimbursement
    // application terimleri dahil). offsetNet/byCase YALNIZ offsetApplied breakdown display için korunur (client-level toplam DEĞİL).
    let expUnpaid = ZERO;
    for (const e of expRows) {
      const remaining = await this.computeExpenseRemaining(db, tenantId, e.id, e.totalAmount, e.paidTotal);
      expUnpaid = expUnpaid.plus(remaining);
      const bucket = expByCase.get(e.caseId)!;
      bucket.unpaid = bucket.unpaid.plus(remaining);
    }

    // G1 — para birimi kapsamı: istenen para biriminin DIŞINDAKİ kayıtlar / dosyalar (sunucu, tenant + müvekkil kapsamından).
    const currencyScope = buildClientAccountingCurrencyScope({
      requestedCurrency: currency,
      cases: ccRows.map((cc) => ({ caseId: cc.caseId, caseCurrency: cc.case?.currency })),
      observations: await this.readOutOfScopeCurrencyObservations(
        tenantId,
        clientId,
        currency,
        distinctCaseIds,
        ccRows.map((cc) => cc.id),
        db,
      ),
    });

    // caseBreakdown — distinct caseId (ccRows sırası korunur)
    const caseMeta = new Map<string, { caseNumber: string; executionFileNumber: string | null; role: string }>();
    for (const cc of ccRows) {
      if (!caseMeta.has(cc.caseId)) {
        caseMeta.set(cc.caseId, {
          caseNumber: cc.case?.fileNumber ?? '',
          executionFileNumber: cc.case?.executionFileNumber ?? null,
          role: cc.role,
        });
      }
    }
    const caseBreakdown: ClientCaseBreakdownItem[] = distinctCaseIds.map((caseId) => {
      const a = aByCase.get(caseId) ?? { payableNet: ZERO, paid: ZERO };
      const b = bByCase.get(caseId) ?? { debtorCollection: ZERO, pendingDist: ZERO, allocationHeld: ZERO, advance: ZERO, advanceAccountExists: false, needsReview: false };
      const e = expByCase.get(caseId) ?? { requested: ZERO, paid: ZERO, unpaid: ZERO };
      const m = caseMeta.get(caseId) ?? { caseNumber: '', executionFileNumber: null, role: '' };
      return {
        caseId,
        caseNumber: m.caseNumber,
        executionFileNumber: m.executionFileNumber,
        role: m.role,
        payableNet: a.payableNet.toString(),
        paidToClient: a.paid.toString(),
        expenseRequested: e.requested.toString(),
        expensePaid: e.paid.toString(),
        expenseUnpaid: e.unpaid.toString(),
        offsetPayableApplied: (offPayableByCase.get(caseId) ?? ZERO).toString(),
        offsetExpenseApplied: (offExpenseByCase.get(caseId) ?? ZERO).toString(),
        debtorCollection: b.debtorCollection.toString(),
        pendingDistribution: b.pendingDist.toString(),
        allocationHeld: b.allocationHeld.toString(),
        pendingDistributionExcludingHeld: b.pendingDist.minus(b.allocationHeld).toString(),
        advanceBalance: b.advance.toString(),
        advanceAccountExists: b.advanceAccountExists,
        ...(b.advanceShared ? { advanceShared: b.advanceShared } : {}),
        needsReview: b.needsReview,
        paraBirimiKapsami: currencyScope.dosyalar.get(caseId) as ClientAccountingCaseCurrencyScopeInfo,
      };
    });

    const reasonedAdvances = [...bByCase.values()].flatMap((b) => b.advanceShared ?? []);
    const sharedAdvances = reasonedAdvances.filter((advance) => advance.reason !== ADVANCE_OWNER_UNREADABLE_NOTICE);
    const advanceNote = [
      ...(sharedAdvances.length ? ['Ortak dosyalarda yalnız bu müvekkilin kayıtlı avansı toplanır; öteki müvekkillerin avansı yazılmaz.'] : []),
      ...(sharedAdvances.some((advance) => advance.registered === null) ? ['Avansı hesaplanamayan ortak dosya toplama girmedi.'] : []),
      ...(sharedAdvances.length < reasonedAdvances.length ? ['Avansının sahibi bu kurulumda okunamayan dosya toplama girmedi.'] : []),
    ].join(' ');

    return {
      clientId,
      currency,
      clientScoped: {
        payableNet: totalPayableNet.toString(),
        paidToClient: totalPaid.toString(),
        expenseRequested: expRequested.toString(),
        expensePaid: expPaid.toString(),
        expenseUnpaid: expUnpaid.toString(),
        offsetApplied: offsetNet.toString(),
        offsettableNetPosition: totalPayableNet.minus(expUnpaid).toString(),
      },
      caseScopedContext: {
        debtorCollection: totalDebtorCollection.toString(),
        pendingDistribution: totalPendingDist.toString(),
        allocationHeld: totalAllocationHeld.toString(),
        pendingDistributionExcludingHeld: totalPendingDist.minus(totalAllocationHeld).toString(),
        advanceBalance: totalAdvance.toString(),
        advanceAccountExists: anyAdvanceAccount,
        ...(advanceNote ? { advanceNote } : {}),
      },
      needsReview: anyNeedsReview,
      caseBreakdown,
      paraBirimiDurumu: currencyScope.durum,
    };
  }

  /**
   * Current monetary projection, one snapshot, without journal/E2 authority promotion.
   * Called by ClientAccountingSummaryReadService.getClientAccountingNativeSummary().
   */
  async getClientAccountingNativeSummary(tenantId: string, clientId: string): Promise<ClientAccountingNativeSummary> {
    return this.prisma.$transaction(async (db) => {
      const asOf = new Date().toISOString();
      const client = await db.client.findFirst({ where: { id: clientId, tenantId }, select: { id: true } });
      if (!client) throw new NotFoundException('Müvekkil bulunamadı');
      const sources = await this.readNativeSummarySources(db, tenantId, clientId);
      const groups: ClientAccountingNativeGroup[] = [];
      for (const currency of [...sources.currencies].sort()) {
        const legacy = await this.getClientAccountingSummary(tenantId, clientId, currency, db);
        const { paraBirimiDurumu: _legacyScope, caseBreakdown, ...amounts } = legacy;
        const group: ClientAccountingNativeGroup = { ...amounts, caseBreakdown: caseBreakdown
          .filter(row => sources.byCase.get(row.caseId)?.has(currency))
          .map(({ paraBirimiKapsami: _legacyCaseScope, ...row }) => ({ ...row, currency })) };
        assertNativeSummaryMoney(group);
        groups.push(group);
      }
      return { clientId, asOf, source: 'LEGACY_PROJECTION', primarySwitchUnchanged: true, groups };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, maxWait: 5000, timeout: 20000 });
  }

  /**
   * Validate existing formula inputs without repairing or re-attributing them.
   * Called only by getClientAccountingNativeSummary(), inside its read transaction.
   */
  private async readNativeSummarySources(db: Prisma.TransactionClient, tenantId: string, clientId: string) {
    const cc = await db.caseClient.findMany({
      where: { clientId, client: { tenantId }, role: { in: ELIGIBLE_ROLES } },
      select: { id: true, caseId: true, case: { select: { tenantId: true } } },
    });
    const cases = new Set(cc.map(row => row.caseId));
    const caseByCc = new Map(cc.map(row => [row.id, row.caseId]));
    if (cc.some(row => row.case.tenantId !== tenantId)) nativeSummaryUnavailable();
    const inCases = { in: [...cases] }, currencies = new Set<string>(), byCase = new Map<string, Set<string>>();
    const add = (caseId: string, value: unknown) => {
      if (!cases.has(caseId)) nativeSummaryUnavailable();
      const code = nativeSummaryCurrency(value);
      currencies.add(code);
      const values = byCase.get(caseId) ?? new Set<string>(); values.add(code); byCase.set(caseId, values);
      return code;
    };
    const collections = await db.collection.findMany({ where: { tenantId, caseId: inCases, status: 'CONFIRMED' }, select: { caseId: true, currency: true } });
    for (const row of collections) add(row.caseId, row.currency);
    const dispositions = await db.collectionDisposition.findMany({
      where: { tenantId, caseId: inCases, status: 'POSTED', manualReversalRequiredAt: null },
      select: { caseId: true, currency: true, collectionId: true },
    });
    const parents = await db.collection.findMany({ where: { tenantId, id: { in: [...new Set(dispositions.map(row => row.collectionId))] } }, select: { id: true, caseId: true, currency: true } });
    const collectionById = new Map(parents.map(row => [row.id, row]));
    for (const row of dispositions) {
      const code = add(row.caseId, row.currency);
      const parent = collectionById.get(row.collectionId);
      if (!parent || parent.caseId !== row.caseId || parent.currency !== code) nativeSummaryUnavailable();
    }
    const payableLines = await db.collectionDispositionLine.findMany({
      where: { type: 'CLIENT_PAYABLE', caseClientId: { in: [...caseByCc.keys()] }, disposition: { tenantId, status: 'POSTED', manualReversalRequiredAt: null } },
      select: { caseClientId: true, disposition: { select: { caseId: true } } },
    });
    if (payableLines.some(row => !row.caseClientId || caseByCc.get(row.caseClientId) !== row.disposition.caseId)) nativeSummaryUnavailable();
    const payouts = await db.clientPayout.findMany({
      where: { tenantId, caseClientId: { in: [...caseByCc.keys()] }, status: 'RECORDED' },
      select: { caseId: true, caseClientId: true, currency: true },
    });
    for (const row of payouts) {
      if (caseByCc.get(row.caseClientId) !== row.caseId) nativeSummaryUnavailable();
      add(row.caseId, row.currency);
    }
    const expenses = await db.expenseRequest.findMany({
      where: { tenantId, clientId, status: { not: 'CANCELLED' } }, select: { id: true, caseId: true, currency: true },
    });
    const expenseById = new Map(expenses.map(row => [row.id, row]));
    for (const row of expenses) add(row.caseId, row.currency);
    const accounts = await db.caseBalance.findMany({ where: { tenantId, caseId: inCases }, select: { id: true, caseId: true, currency: true } });
    const accountById = new Map(accounts.map(row => [row.id, row]));
    for (const row of accounts) add(row.caseId, row.currency);
    const ledger = await db.balanceLedger.findMany({ where: { tenantId, caseBalanceId: { in: [...accountById.keys()] } }, select: { caseBalanceId: true, currency: true } });
    for (const row of ledger) {
      const account = accountById.get(row.caseBalanceId);
      if (!account || nativeSummaryCurrency(row.currency) !== account.currency) nativeSummaryUnavailable();
    }
    const offsets = await db.clientOffset.findMany({
      where: { tenantId, OR: [{ clientId }, { payableCaseClientId: { in: [...caseByCc.keys()] } }, { expenseRequestId: { in: [...expenseById.keys()] } }] },
      select: { clientId: true, currency: true, payableCaseId: true, payableCaseClientId: true, expenseCaseId: true, expenseRequestId: true },
    });
    for (const row of offsets) {
      const expense = expenseById.get(row.expenseRequestId);
      // A cancelled expense is not in the remaining projection. Its historical offset still affects payable.
      const target = expense ?? await db.expenseRequest.findFirst({ where: { id: row.expenseRequestId, tenantId, clientId }, select: { id: true, caseId: true, currency: true } });
      if (row.clientId !== clientId || caseByCc.get(row.payableCaseClientId) !== row.payableCaseId || !target ||
        target.caseId !== row.expenseCaseId || target.currency !== row.currency) nativeSummaryUnavailable();
      add(row.payableCaseId, row.currency); add(row.expenseCaseId, row.currency);
    }
    const applications = await db.collectionDispositionExpenseApplication.findMany({
      where: { tenantId, expenseRequestId: { in: [...expenseById.keys()] } },
      select: { caseId: true, expenseRequestId: true, currency: true, collectionDispositionId: true,
        collectionDisposition: { select: { tenantId: true, caseId: true, currency: true } },
        collectionDispositionLine: { select: { dispositionId: true, expenseRequestId: true } } },
    });
    for (const row of applications) {
      const target = expenseById.get(row.expenseRequestId);
      if (!target || row.caseId !== target.caseId || row.collectionDisposition.tenantId !== tenantId ||
        row.collectionDisposition.caseId !== row.caseId || row.collectionDisposition.currency !== row.currency ||
        row.collectionDispositionLine.dispositionId !== row.collectionDispositionId ||
        row.collectionDispositionLine.expenseRequestId !== row.expenseRequestId || target.currency !== row.currency) nativeSummaryUnavailable();
      add(row.caseId, row.currency);
    }
    return { currencies, byCase };
  }

  /**
   * G1 — özetin istenen para biriminin DIŞINDA kalan kayıt gözlemleri. Yalnız okur; tutar toplamaz, çevirmez.
   * Her sorgu `getClientAccountingSummary()`nin toplamlarda okuduğu kümeyi (durum süzgeci, tenant + müvekkil kapsamı) para birimi
   * "istenenden farklı" olacak biçimde gruplar. Boş / belirlenemeyen para birimi de "farklı" sayılır.
   * TEK FARK: `CollectionDisposition` sorgusu iptal işaretini (`manualReversalRequiredAt`) UYGULAMAZ — tahsilatı iptal edilmiş
   * dağıtım da "başka para biriminde kayıt var" bildirimine girer (toplamlar onu dışlar). Bu bilinçli bırakıldı / hizalanması ayrı
   * karar (ekstredeki eş sorgular işareti uygular); bu satırdaki davranış bu PR'da DEĞİŞMEDİ.
   *
   * Çağrıldığı yerler:
   * - ClientSettlementReadService.getClientAccountingSummary() → `paraBirimiDurumu` / `paraBirimiKapsami`
   */

  private async readOutOfScopeCurrencyObservations(
    tenantId: string,
    clientId: string,
    currency: string,
    caseIds: readonly string[],
    caseClientIds: readonly string[],
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<ClientAccountingCurrencyObservation[]> {
    if (caseIds.length === 0) return [];
    const observations: ClientAccountingCurrencyObservation[] = [];
    const notRequested = { not: currency };
    const inCases = { in: [...caseIds] };
    type Group = { caseId: string; currency: string | null; _count: { _all: number } };
    const addGroups = (source: ClientAccountingCurrencySource, groups: unknown) => {
      for (const g of groups as Group[]) {
        observations.push({ caseId: g.caseId, source, currency: g.currency, count: g._count._all });
      }
    };

    addGroups(
      'Collection',
      await db.collection.groupBy({
        by: ['caseId', 'currency'],
        where: { tenantId, caseId: inCases, status: 'CONFIRMED', currency: notRequested },
        _count: { _all: true },
      }),
    );
    addGroups(
      'CollectionDisposition',
      await db.collectionDisposition.groupBy({
        by: ['caseId', 'currency'],
        where: { tenantId, caseId: inCases, status: 'POSTED', currency: notRequested },
        _count: { _all: true },
      }),
    );
    addGroups(
      'ClientPayout',
      await db.clientPayout.groupBy({
        by: ['caseId', 'currency'],
        where: {
          tenantId,
          caseId: inCases,
          caseClientId: { in: [...caseClientIds] },
          status: 'RECORDED',
          currency: notRequested,
        },
        _count: { _all: true },
      }),
    );
    addGroups(
      'ExpenseRequest',
      await db.expenseRequest.groupBy({
        by: ['caseId', 'currency'],
        where: { tenantId, clientId, caseId: inCases, status: { not: 'CANCELLED' }, currency: notRequested },
        _count: { _all: true },
      }),
    );

    // Masraf/avans: bakiye satırı yalnız sıfır olmayan bakiyesi varsa kayıt sayılır; defter satırları para birimine göre gruplanır.
    const balances = await db.caseBalance.findMany({
      where: { tenantId, caseId: inCases },
      select: { id: true, caseId: true, currency: true, balance: true },
    });
    const caseByBalanceId = new Map<string, string>();
    for (const balance of balances) {
      caseByBalanceId.set(balance.id, balance.caseId);
      if (balance.currency !== currency && !balance.balance.isZero()) {
        observations.push({ caseId: balance.caseId, source: 'CaseBalance', currency: balance.currency, count: 1 });
      }
    }
    if (caseByBalanceId.size > 0) {
      const ledgerGroups = (await db.balanceLedger.groupBy({
        by: ['caseBalanceId', 'currency'],
        where: { tenantId, caseBalanceId: { in: [...caseByBalanceId.keys()] }, currency: notRequested },
        _count: { _all: true },
      })) as unknown as { caseBalanceId: string; currency: string | null; _count: { _all: number } }[];
      for (const g of ledgerGroups) {
        const caseId = caseByBalanceId.get(g.caseBalanceId);
        if (caseId) observations.push({ caseId, source: 'BalanceLedger', currency: g.currency, count: g._count._all });
      }
    }

    // Mahsup: iki bacağı da (alacak ve masraf dosyası) ilgili dosyaya yazılır.
    const offsets = await db.clientOffset.findMany({
      where: { tenantId, clientId, currency: notRequested },
      select: { payableCaseId: true, expenseCaseId: true, currency: true },
    });
    const known = new Set(caseIds);
    for (const offset of offsets) {
      for (const caseId of new Set([offset.payableCaseId, offset.expenseCaseId])) {
        if (known.has(caseId)) observations.push({ caseId, source: 'ClientOffset', currency: offset.currency, count: 1 });
      }
    }

    return observations;
  }

  /**
   * Faz A-MOV — Müvekkil Genel Cari için BİRLEŞİK HAREKET projection (read-only). YENİ defter/
   * entity/migration/mutation YOK; mevcut kayıtlardan event listesi türetir. Running balance YOK (v1).
   *
   * Summary'deki A/B ayrımı AYNEN korunur:
   *  - A grubu (CLIENT_SPECIFIC, müvekkile özgü): POSTED CLIENT_PAYABLE disposition satırları (caseClientId,
   *    computeOutstanding ile birebir scope) · RECORDED ClientPayout · ExpenseRequest (clientId+gerçek caseId) ·
   *    ExpensePayment (expenseRequest.clientId). clientEffect borç yönünü ETİKETLER (defter/mahsup DEĞİL).
   *  - B grubu (CASE_CONTEXT, dosya geneli — müvekkile ATFEDİLMEZ): Collection (CONFIRMED/CANCELLED/REFUNDED) ·
   *    BalanceLedger (caseBalance.caseId DISTINCT). Hepsi NO_DIRECT_CLIENT_EFFECT.
   *
   * Sıralama deterministik: occurredAt desc, eşitlikte sourceType → sourceId (stabil sayfalama).
   * scope=case yalnız tek dosyaya daraltır (client'ın eligible dosyası değilse doğal olarak boş).
   * Çağrıldığı yer: ClientAccountingController.movements() → GET /clients/:clientId/accounting/movements
   */
  async getClientAccountingMovements(
    tenantId: string,
    clientId: string,
    opts: ClientMovementsOptions = {},
  ): Promise<ClientMovementsResult> {
    const currency = opts.currency || 'TRY';
    const page = Math.max(Number(opts.page) || 1, 1);
    const pageSize = Math.min(Math.max(Number(opts.pageSize) || 50, 1), 200);
    const scope: 'client' | 'case' = opts.scope === 'case' && opts.caseId ? 'case' : 'client';
    const from = opts.from ? new Date(opts.from) : null;
    const to = opts.to ? new Date(opts.to) : null;
    const inDate = (d: Date | null | undefined): boolean =>
      !!d && (!from || d.getTime() >= from.getTime()) && (!to || d.getTime() <= to.getTime());

    // Müvekkilin eligible CaseClient bağları (A grubu scope) + DISTINCT caseId (B grubu, çift sayma yok).
    const ccRows = await this.prisma.caseClient.findMany({
      where: { clientId, role: { in: ELIGIBLE_ROLES }, client: { tenantId } },
      select: { id: true, caseId: true, case: { select: { fileNumber: true } } },
    });
    let clientCaseClientIds = ccRows.map((r) => r.id);
    let distinctCaseIds = [...new Set(ccRows.map((r) => r.caseId))];
    if (scope === 'case') {
      clientCaseClientIds = ccRows.filter((r) => r.caseId === opts.caseId).map((r) => r.id);
      distinctCaseIds = distinctCaseIds.filter((c) => c === opts.caseId);
    }
    const caseNo = new Map<string, string>();
    for (const r of ccRows) if (!caseNo.has(r.caseId)) caseNo.set(r.caseId, r.case?.fileNumber ?? '');

    const movements: ClientAccountingMovement[] = [];

    // ---- A grubu: CLIENT_SPECIFIC ----
    if (clientCaseClientIds.length > 0) {
      // 1) POSTED CLIENT_PAYABLE disposition satırları — borç DOĞDU. caseClientId line-level
      //    (computeOutstanding ile birebir scope). disposition POSTED + tenant + currency + manual reversal marker yok.
      const lines = await this.prisma.collectionDispositionLine.findMany({
        where: {
          type: 'CLIENT_PAYABLE',
          caseClientId: { in: clientCaseClientIds },
          disposition: { tenantId, currency, status: 'POSTED', manualReversalRequiredAt: null },
        },
        select: {
          id: true,
          amount: true,
          caseClientId: true,
          note: true,
          disposition: { select: { caseId: true, postedAt: true } },
        },
      });
      for (const l of lines) {
        const occ = l.disposition.postedAt;
        if (!inDate(occ)) continue;
        movements.push({
          id: `disp-line:${l.id}`,
          sourceType: 'COLLECTION_DISPOSITION',
          sourceId: l.id,
          scopeGroup: 'CLIENT_SPECIFIC',
          occurredAt: occ!.toISOString(),
          caseId: l.disposition.caseId,
          caseNo: caseNo.get(l.disposition.caseId) ?? '',
          caseClientId: l.caseClientId ?? null,
          label: 'Müvekkile borç doğdu (dağıtım)',
          description: l.note ?? null,
          amount: l.amount.toString(),
          currency,
          clientEffect: 'INCREASE_CLIENT_PAYABLE',
          status: 'POSTED',
        });
      }

      // 2) RECORDED ClientPayout — müvekkile ödeme yapıldı (borç azalır).
      const payouts = await this.prisma.clientPayout.findMany({
        where: { tenantId, caseClientId: { in: clientCaseClientIds }, currency, status: 'RECORDED' },
        select: { id: true, amount: true, paidAt: true, caseId: true, caseClientId: true, note: !f03.limited },
      });
      for (const p of payouts) {
        if (!inDate(p.paidAt)) continue;
        movements.push({
          id: `payout:${p.id}`,
          sourceType: 'CLIENT_PAYOUT',
          sourceId: p.id,
          scopeGroup: 'CLIENT_SPECIFIC',
          occurredAt: p.paidAt.toISOString(),
          caseId: p.caseId,
          caseNo: caseNo.get(p.caseId) ?? '',
          caseClientId: p.caseClientId,
          label: 'Müvekkile ödeme yapıldı',
          description: f03.limited ? null : p.note ?? null,
          amount: p.amount.toString(),
          currency,
          clientEffect: 'DECREASE_CLIENT_PAYABLE',
          status: 'RECORDED',
        });
      }
      for (const refund of await listPayoutRefunds(this.prisma, { tenantId, caseClientId: { in: clientCaseClientIds }, currency })) {
        const at = refund.journalEntry.postedAt;
        if (!inDate(at) || !refund.caseId) continue;
        movements.push({
          id: `payout-refund:${refund.id}`,
          sourceType: 'CLIENT_PAYOUT',
          sourceId: refund.id,
          scopeGroup: 'CLIENT_SPECIFIC',
          occurredAt: at.toISOString(),
          caseId: refund.caseId,
          caseNo: caseNo.get(refund.caseId) ?? '',
          caseClientId: refund.caseClientId,
          label: 'Müvekkil ödemeyi iade etti',
          description: null,
          amount: refund.amount.toString(),
          currency,
          clientEffect: 'INCREASE_CLIENT_PAYABLE',
          status: 'REFUNDED',
        });
      }
    }

    // 3) ExpenseRequest — clientId scope (gerçek caseId). currency summary ile parite için filtrelenmez.
    const erWhere: Prisma.ExpenseRequestWhereInput = { tenantId, clientId, status: { not: 'CANCELLED' } };
    if (scope === 'case') erWhere.caseId = opts.caseId;
    const ers = await this.prisma.expenseRequest.findMany({
      where: erWhere,
      select: { id: true, caseId: true, totalAmount: true, currency: true, status: true, createdAt: true, case: { select: { fileNumber: true } } },
    });
    for (const e of ers) {
      if (!inDate(e.createdAt)) continue;
      movements.push({
        id: `er:${e.id}`,
        sourceType: 'EXPENSE_REQUEST',
        sourceId: e.id,
        scopeGroup: 'CLIENT_SPECIFIC',
        occurredAt: e.createdAt.toISOString(),
        caseId: e.caseId,
        caseNo: e.case?.fileNumber ?? caseNo.get(e.caseId) ?? '',
        caseClientId: null,
        label: 'Müvekkilden masraf talep edildi',
        description: null,
        amount: e.totalAmount.toString(),
        currency: e.currency ?? currency,
        clientEffect: 'INCREASE_CLIENT_EXPENSE_DEBT',
        status: e.status,
      });
    }

    // 4) ExpensePayment — expenseRequest.clientId üstünden (masraf tahsil edildi → borç azalır).
    const epWhere: Prisma.ExpensePaymentWhereInput = { expenseRequest: { tenantId, clientId } };
    if (scope === 'case') epWhere.expenseRequest = { tenantId, clientId, caseId: opts.caseId };
    const eps = await this.prisma.expensePayment.findMany({
      where: epWhere,
      select: {
        id: true,
        amount: true,
        paymentDate: true,
        reference: true,
        expenseRequest: { select: { caseId: true, currency: true, case: { select: { fileNumber: true } } } },
      },
    });
    for (const p of eps) {
      if (!inDate(p.paymentDate)) continue;
      const cid = p.expenseRequest.caseId;
      movements.push({
        id: `ep:${p.id}`,
        sourceType: 'EXPENSE_PAYMENT',
        sourceId: p.id,
        scopeGroup: 'CLIENT_SPECIFIC',
        occurredAt: p.paymentDate.toISOString(),
        caseId: cid,
        caseNo: p.expenseRequest.case?.fileNumber ?? caseNo.get(cid) ?? '',
        caseClientId: null,
        label: 'Müvekkilden masraf tahsil edildi',
        description: p.reference ?? null,
        amount: p.amount.toString(),
        currency: p.expenseRequest.currency ?? currency,
        clientEffect: 'DECREASE_CLIENT_EXPENSE_DEBT',
        status: 'PAID',
      });
    }

    // 4b) Y-55: kesinleşmiş ödeme ters kaydı KENDİ tarihinde ayrı satırdır; 4'teki ödeme satırı silinmez ve değişmez.
    // Kısıtlı profilde tablo okunamaz: satır yerine açık bilgi döner.
    const reversals = f03.limited ? [] : await this.prisma.expensePaymentReversal.findMany({
      where: { ...completedExpensePaymentReversalWhere(tenantId), expensePayment: epWhere },
      select: {
        id: true,
        amount: true,
        completedAt: true,
        expensePayment: { select: { reference: true, expenseRequest: { select: { caseId: true, currency: true, case: { select: { fileNumber: true } } } } } },
      },
    });
    for (const r of reversals) {
      if (!r.completedAt || !inDate(r.completedAt)) continue;
      const parent = r.expensePayment.expenseRequest;
      movements.push({
        id: `ep-rev:${r.id}`,
        sourceType: 'EXPENSE_PAYMENT_REVERSAL',
        sourceId: r.id,
        scopeGroup: 'CLIENT_SPECIFIC',
        occurredAt: r.completedAt.toISOString(),
        caseId: parent.caseId,
        caseNo: parent.case?.fileNumber ?? caseNo.get(parent.caseId) ?? '',
        caseClientId: null,
        label: 'Masraf tahsilatı geri alındı',
        description: r.expensePayment.reference ?? null,
        amount: r.amount.toString(),
        currency: parent.currency ?? currency,
        clientEffect: 'INCREASE_CLIENT_EXPENSE_DEBT',
        status: 'REVERSED',
      });
    }

    // ---- B grubu: CASE_CONTEXT (dosya geneli — müvekkile atfedilmez; DISTINCT caseId, çift sayma yok) ----
    if (distinctCaseIds.length > 0) {
      // 5) Collection — borçludan tahsilat (CONFIRMED) + iptal/iade. Müvekkil carisine DOĞRUDAN etki yok.
      const colls = await this.prisma.collection.findMany({
        where: { tenantId, caseId: { in: distinctCaseIds }, currency, status: { in: ['CONFIRMED', 'CANCELLED', 'REFUNDED'] } },
        select: { id: true, amount: true, date: true, caseId: true, status: true, description: true },
      });
      for (const c of colls) {
        if (!inDate(c.date)) continue;
        const label =
          c.status === 'CONFIRMED' ? 'Borçlu tahsilatı (dosya geneli)' : c.status === 'REFUNDED' ? 'Tahsilat iadesi (dosya geneli)' : 'Tahsilat iptali (dosya geneli)';
        movements.push({
          id: `coll:${c.id}`,
          sourceType: 'COLLECTION',
          sourceId: c.id,
          scopeGroup: 'CASE_CONTEXT',
          occurredAt: c.date.toISOString(),
          caseId: c.caseId,
          caseNo: caseNo.get(c.caseId) ?? '',
          caseClientId: null,
          label,
          description: c.description ?? null,
          amount: c.amount.toString(),
          currency,
          clientEffect: 'NO_DIRECT_CLIENT_EFFECT',
          status: c.status,
        });
      }

      // 6) BalanceLedger — dosya masraf/avans hareketi (CaseBalance.caseId üstünden). Müvekkile atfedilmez.
      // S41: ortak dosyada yalnız müvekkilin kendi satırları; ötekilerin ve sahibi belirsiz olanların satırı listelenmez.
      const accounts = await this.prisma.caseBalance.findMany({ where: { tenantId, caseId: { in: distinctCaseIds } }, select: { id: true, caseId: true } });
      const ownRows = new Map<string, ReadonlySet<string>>();
      for (const account of accounts) {
        const shared = await readSharedCaseAdvance(this.prisma, { tenantId, caseId: account.caseId, clientId });
        if (shared) ownRows.set(account.caseId, new Set(shared.ledgerIds));
      }
      const ledger = await this.prisma.balanceLedger.findMany({
        where: { tenantId, currency, caseBalance: { caseId: { in: distinctCaseIds } } },
        select: { id: true, amount: true, type: true, createdAt: true, description: !f03.limited, caseBalance: { select: { caseId: true } } },
      });
      for (const g of ledger) {
        if (!inDate(g.createdAt)) continue;
        const cid = g.caseBalance.caseId;
        const own = ownRows.get(cid);
        if (own && !own.has(g.id)) continue;
        movements.push({
          id: `bl:${g.id}`,
          sourceType: 'CASE_BALANCE',
          sourceId: g.id,
          scopeGroup: 'CASE_CONTEXT',
          occurredAt: g.createdAt.toISOString(),
          caseId: cid,
          caseNo: caseNo.get(cid) ?? '',
          caseClientId: null,
          label: own ? 'Masraf/avans hareketi (müvekkilin)' : 'Masraf/avans hareketi (dosya geneli)',
          description: f03.limited ? null : g.description ?? null,
          amount: g.amount.toString(),
          currency,
          clientEffect: 'NO_DIRECT_CLIENT_EFFECT',
          status: g.type,
        });
      }
    }

    // group filtresi (opsiyonel) — A veya B'yi izole et.
    let filtered = movements;
    if (opts.group === 'CLIENT_SPECIFIC' || opts.group === 'CASE_CONTEXT') {
      filtered = movements.filter((m) => m.scopeGroup === opts.group);
    }

    // Deterministik sıralama: occurredAt desc, eşitlikte sourceType → sourceId.
    filtered.sort(
      (a, b) =>
        b.occurredAt.localeCompare(a.occurredAt) ||
        a.sourceType.localeCompare(b.sourceType) ||
        a.sourceId.localeCompare(b.sourceId),
    );

    const total = filtered.length;
    const start = (page - 1) * pageSize;
    return { items: filtered.slice(start, start + pageSize), page, pageSize, total, ...(f03.limited ? { expensePaymentReversalsUnavailable: true as const } : {}) };
  }
}
