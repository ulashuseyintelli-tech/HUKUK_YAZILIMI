import { BadRequestException, Inject, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { Prisma, type ExpenseRequestStatus } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import * as f03 from '@/common/f03-read-fields';
import { ClientSettlementReadService } from '@/modules/client-settlement/client-settlement-read.service';
import { sumOpenReimbursementReservations } from '@/modules/client-settlement/reimbursement-reservation';
import { hasRecordedExpenseSend } from './expense-send-evidence';
import { completedExpensePaymentReversalWhere } from './expense-payment-reversal-completed';
import { EXPENSE_EMAIL_ATTEMPT_ACTIONS } from './opening-expense-email-outcome';
import {
  expenseCancelPaymentBlock,
  EXPENSE_PAST_DUE_MARK_STATUSES,
  expenseCurrencyCode,
  expensePastDueMark,
  expenseReservationView,
  formatExpenseAmountText,
  isExpenseClosedByOffsetOrReimbursement,
  lastEmailAttemptView,
  paymentKeyDigest,
  type ExpenseLastEmailAttemptView,
} from './expense-status-view';

// ==================== VIEW INTERFACES ====================

export interface ExpenseTaskView {
  id: string;
  title: string;
  description: string;
  status: 'BEKLIYOR' | 'YAPILDI' | 'IPTAL';
  priority: 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT';
  dueDate?: string;
  category: string;
  taskType: 'EXPENSE_REQUEST';
  metadata: {
    expenseRequestId: string;
    stageCode?: string;
    totalAmount: number;
    paidAmount: number;
    remainingAmount: number;
    status: string;
    gateType: string;
  };
}

export interface ExpenseFinanceView {
  id: string;
  type: 'MASRAF_TALEP';
  date: string;
  description: string;
  status: string;
  totalAmount: number;
  paidAmount: number;
  /** UI eligibility hint only; cancellation rechecks real history under the parent lock. */
  hasPaymentHistory?: boolean;
  /** Karar 19: ödeme geçmişinden doğan iptal engeli (iptal komutunun ret kodu ve metni); engel yoksa `null`. Kural: `expenseCancelPaymentBlock`. */
  cancelBlock?: { code: string; message: string } | null;
  /**
   * Kalan. Okuma uçlarında (üç görünüm, finans kalemleri) ORTAK kalan hesabıdır (`computeExpenseRemaining`: toplam − ödenen −
   * net mahsup − net iade), sıfırın altı 0'a kırpılır; `remaining` ile aynı değerdir (F07 R03 PR-5).
   */
  remainingAmount: number;
  items: Array<{ code: string; label: string; suggestedAmount: number; finalAmount: number; wasOverridden: boolean }>;
  payments: Array<{
    id: string; amount: number; date: string; method: string; reference?: string;
    /** Ödemenin tamamlanmış ters kaydının anı (ISO 8601); ters çevrilmemişse `null`. */
    reversedAt?: string | null;
    /** Ödeme işlem anahtarının SHA-256 özeti; ham anahtar DÖNMEZ. Günlük kaydı olmayan eski ödemede `null`. */
    idempotencyKeyDigest?: string | null;
  }>;
  // ---- F07 R03 PR-5: dosya ekranı alanları (yalnız okuma uçlarında; hepsi eklemeli) ----
  /** Talebin KENDİ para birimi (ISO). */
  currency?: string;
  /** Ortak kalan, iki ondalıklı metin; sıfırın altı "0.00". */
  remaining?: string;
  /** Ham ortak kalan negatif (fazla uygulama): kayıt incelenmelidir. */
  remainingNeedsReview?: boolean;
  /** Kesinleşmemiş dağıtımlara ayrılan tutar (iki ondalıklı metin); `remaining` içinden DÜŞÜLMEZ (B02-EK-1). */
  reservedForDistribution?: string;
  /** Ayrılan tutar kalanı aşıyor ya da talep iptal: bekleyen dağıtım bu hâliyle kesinleştirilemez. */
  distributionBlocked?: boolean;
  dueDate?: string | null;
  /** Okuma anındaki vade göstergesi (kayıtlı durumdan ayrı; vadesiz talepte her zaman false). */
  pastDue?: boolean;
  /** Kalıcı gönderim kanıtı (aynı büronun SENT bildirim satırı) var mı. Durum alanı tek başına kanıt değildir. */
  hasSendEvidence?: boolean;
  /** Talebin son e-posta denemesi (EMAIL_SENT / EMAIL_FAILED); deneme yoksa `null`. Ödeme durumundan AYRI bilgidir. */
  lastEmailAttempt?: ExpenseLastEmailAttemptView | null;
  reminderCount?: number;
  lastReminderAt?: string | null;
  /**
   * FINAL R03 Y-38 — yalnız kısıtlı kurulumda `true`: gönderim denemesi ve ödeme geri alma bilgisi bu kurulumda okunamıyor. O zaman
   * `lastEmailAttempt`, ödeme satırındaki `reversedAt` ve `idempotencyKeyDigest` alanları HİÇ bulunmaz ("yok" anlamına gelen `null` yazılmaz).
   */
  auditInfoUnavailable?: true;
}

/** Okuma anında toplanan ek bilgiler (bkz. ExpenseViewService.loadStatusExtras). Verilmezse dönüştürücüler eski çıktıyı üretir. */
export interface ExpenseViewExtras {
  /** Ortak kalan (ham; negatif olabilir). */
  remaining: Prisma.Decimal;
  /** Kesinleşmemiş dağıtımlara ayrılan tutar (`sumOpenReimbursementReservations`). */
  reserved: Prisma.Decimal;
  pastDue: boolean;
  hasSendEvidence: boolean;
  /** Masraf denetim kaydından ve ödeme ters kaydından okunan bilgiler; `null`: bu kurulumda okunamıyor (kısıtlı profil, Y-38). */
  audit: {
    lastEmailAttempt: ExpenseLastEmailAttemptView | null;
    reversedAtByPaymentId: ReadonlyMap<string, string>;
    keyDigestByPaymentId: ReadonlyMap<string, string>;
  } | null;
}

/**
 * Görev ve müvekkil talebi dönüştürücülerinin okuduğu tek ek bilgi: ortak kalan. Durum ayrıntısı taşımayan listeler
 * (görev kuyruğu, müvekkil talepleri) yalnız bunu yükler (bkz. ExpenseViewService.loadRemainingOnly).
 */
export type ExpenseRemainingExtras = Pick<ExpenseViewExtras, 'remaining'>;

/** GET /expense-requests/case-buckets yanıt satırı: dosyanın (aktörün kapsamındaki) BÜTÜN taleplerinin tekil durum kümesi. */
export interface ExpenseCaseBucketRow {
  caseId: string;
  /** Kayıtlı durumlar (vade işareti bu kümeyi değiştirmez). */
  statuses: string[];
  /**
   * F07 EK-2 (owner kararı: c) — "Masraf Süresi Geçti": kayıtlı `OVERDUE` ya da okuma anında vadesi geçmiş açık talep var.
   * Vade işareti dosya ekranı satırındaki `pastDue` ile AYNI hesaptır; istemci vade hesaplamaz.
   */
  overdue: boolean;
}

/** Dosya kovaları okumasında tek istekte kabul edilen en çok dosya kimliği. */
export const EXPENSE_CASE_BUCKETS_MAX_CASE_IDS = 100;

const ZERO = new Prisma.Decimal(0);
const isoOrNull = (value: unknown): string | null =>
  value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : typeof value === 'string' && value ? value : null;

export interface ExpenseClientRequestView {
  id: string;
  type: 'MASRAF_TALEBI';
  title: string;
  content: string;
  amount: number;
  status: 'BEKLIYOR' | 'KISMI' | 'TAMAMLANDI' | 'IPTAL';
  createdAt: string;
  dueDate?: string;
  completedAt?: string;
  items: Array<{ label: string; amount: number }>;
  /**
   * Yalnız ödeme açıklaması (dosya numarası + " - Masraf"). Büronun banka hesabı (IBAN) bu okuma
   * yanıtlarında BULUNMAZ: üç uç kiracıdaki her role açık ve hiçbir tüketici alanı okumuyordu.
   * Müvekkile giden masraf e-postası IBAN'ı kendi yolundan (ExpenseNotificationService) alır; değişmedi.
   */
  paymentInfo: { description: string };
}

export interface ExpenseThreeViewData {
  task: ExpenseTaskView;
  finance: ExpenseFinanceView;
  clientRequest: ExpenseClientRequestView;
}

// ==================== SERVICE ====================

@Injectable()
export class ExpenseViewService {
  constructor(
    private prisma: PrismaService,
    @Optional() @Inject(ClientSettlementReadService) private readonly settlementRead?: ClientSettlementReadService,
  ) {}

  /** Kırpılmış ortak kalan (sayı); ek bilgi verilmediyse eski `toplam − ödenen`. */
  private shownRemaining(totalAmount: number, paidAmount: number, extras?: ExpenseRemainingExtras): number {
    if (!extras) return totalAmount - paidAmount;
    return Prisma.Decimal.max(extras.remaining, ZERO).toDecimalPlaces(2).toNumber();
  }

  /** Kalanı mahsup / iade ile bitmiş açık talep (B02-EK-3 / K-EK-05); ortak kalan bilinmiyorsa (ek bilgi yok) söylenmez. */
  private closedByOffsetOrReimbursement(expense: any, extras?: ExpenseRemainingExtras): boolean {
    return !!extras && isExpenseClosedByOffsetOrReimbursement({
      status: expense.status, totalAmount: new Prisma.Decimal(expense.totalAmount), paidTotal: new Prisma.Decimal(expense.paidTotal || 0), remaining: extras.remaining,
    });
  }

  expenseToTask(expense: any, extras?: ExpenseRemainingExtras): ExpenseTaskView {
    const totalAmount = Number(expense.totalAmount);
    const paidAmount = Number(expense.paidTotal || 0);
    const remainingAmount = this.shownRemaining(totalAmount, paidAmount, extras);
    const money = (amount: number) => formatExpenseAmountText(amount, expense.currency);

    let status: ExpenseTaskView['status'] = 'BEKLIYOR';
    if (expense.status === 'PAID' || this.closedByOffsetOrReimbursement(expense, extras)) status = 'YAPILDI';
    else if (expense.status === 'CANCELLED') status = 'IPTAL';

    let priority: ExpenseTaskView['priority'] = 'MEDIUM';
    if (expense.gateType === 'BLOCKING' && status === 'BEKLIYOR') priority = 'HIGH';
    if (expense.status === 'OVERDUE' && status === 'BEKLIYOR') priority = 'URGENT';

    const stageLabels: Record<string, string> = {
      OPENING: 'Takip açılış masrafları',
      RE_NOTIFICATION: 'Yeniden tebligat masrafları',
      SEIZURE: 'Haciz masrafları',
      SALE: 'Satış masrafları',
    };
    const stageLabel = expense.stageCode ? stageLabels[expense.stageCode] || expense.stageCode : 'Masraf talebi';

    return {
      id: expense.id,
      title: `Müvekkilden ${stageLabel} talep edildi`,
      description: `Toplam: ${money(totalAmount)} - Kalan: ${money(remainingAmount)}`,
      status,
      priority,
      dueDate: expense.dueDate?.toISOString?.() || expense.dueDate,
      category: 'MASRAF',
      taskType: 'EXPENSE_REQUEST',
      metadata: {
        expenseRequestId: expense.id,
        stageCode: expense.stageCode || undefined,
        totalAmount,
        paidAmount,
        remainingAmount,
        status: expense.status,
        gateType: expense.gateType || 'BLOCKING',
      },
    };
  }

  expenseToFinanceItem(expense: any, extras?: ExpenseViewExtras): ExpenseFinanceView {
    const totalAmount = Number(expense.totalAmount);
    const paidAmount = Number(expense.paidTotal || 0);
    const stageLabels: Record<string, string> = {
      OPENING: 'Takip Açılış Masrafları',
      RE_NOTIFICATION: 'Yeniden Tebligat Masrafları',
      SEIZURE: 'Haciz Masrafları',
      SALE: 'Satış Masrafları',
    };

    return {
      id: expense.id,
      type: 'MASRAF_TALEP',
      date: expense.createdAt?.toISOString?.() || expense.createdAt,
      description: expense.stageCode ? stageLabels[expense.stageCode] || expense.stageCode : 'Manuel Masraf Talebi',
      status: expense.status,
      totalAmount,
      paidAmount,
      hasPaymentHistory: Array.isArray(expense.payments) ? expense.payments.length > 0 : undefined,
      cancelBlock: Array.isArray(expense.payments)
        ? expenseCancelPaymentBlock({ status: expense.status, paidTotal: new Prisma.Decimal(expense.paidTotal || 0), hasPayment: expense.payments.length > 0 })
        : undefined,
      remainingAmount: this.shownRemaining(totalAmount, paidAmount, extras),
      items: (expense.requestItems || []).map((item: any) => ({
        code: item.itemCode,
        label: item.label,
        suggestedAmount: Number(item.suggestedAmount),
        finalAmount: Number(item.finalAmount),
        wasOverridden: item.wasOverridden || false,
      })),
      payments: (expense.payments || []).map((p: any) => ({
        id: p.id,
        amount: Number(p.amount),
        date: p.paymentDate?.toISOString?.() || p.paymentDate,
        method: p.method,
        reference: p.reference || undefined,
        ...(extras?.audit ? {
          reversedAt: extras.audit.reversedAtByPaymentId.get(p.id) ?? null,
          idempotencyKeyDigest: extras.audit.keyDigestByPaymentId.get(p.id) ?? null,
        } : {}),
      })),
      ...(extras ? {
        currency: expenseCurrencyCode(expense.currency),
        remaining: Prisma.Decimal.max(extras.remaining, ZERO).toFixed(2),
        remainingNeedsReview: extras.remaining.lt(0),
        ...expenseReservationView({ status: expense.status, remaining: extras.remaining, reserved: extras.reserved }),
        dueDate: isoOrNull(expense.dueDate),
        pastDue: extras.pastDue,
        hasSendEvidence: extras.hasSendEvidence,
        ...(extras.audit ? { lastEmailAttempt: extras.audit.lastEmailAttempt } : { auditInfoUnavailable: true as const }),
        reminderCount: Number(expense.reminderCount ?? 0),
        lastReminderAt: isoOrNull(expense.lastReminderAt),
      } : {}),
    };
  }

  /**
   * Cagrildigi yerler:
   * - ExpenseViewService.getThreeViewData() -> GET /expense-requests/:id/three-view (clientRequest)
   * - ExpenseViewService.getThreeViewDataForCase() -> GET /expense-requests/case/:caseId/three-view (clientRequest)
   * - ExpenseViewService.getExpenseClientRequests() -> GET /expense-requests/client/:clientId/requests
   */
  expenseToClientRequest(expense: any, extras?: ExpenseRemainingExtras): ExpenseClientRequestView {
    const totalAmount = Number(expense.totalAmount);
    const paidAmount = Number(expense.paidTotal || 0);
    const money = (amount: number) => formatExpenseAmountText(amount, expense.currency);

    // Kalanı mahsup / iade ile biten talep müvekkil için de tamamlanmıştır; "ödendi" denmez, metin nasıl kapandığını yazar.
    const closedWithoutPayment = this.closedByOffsetOrReimbursement(expense, extras);
    let status: ExpenseClientRequestView['status'] = 'BEKLIYOR';
    if (expense.status === 'PAID' || closedWithoutPayment) status = 'TAMAMLANDI';
    else if (expense.status === 'PARTIAL') status = 'KISMI';
    else if (expense.status === 'CANCELLED') status = 'IPTAL';

    const stageLabels: Record<string, string> = {
      OPENING: 'Takip Açılış Masrafları',
      RE_NOTIFICATION: 'Yeniden Tebligat Masrafları',
      SEIZURE: 'Haciz Masrafları',
      SALE: 'Satış Masrafları',
    };
    const title = expense.stageCode ? stageLabels[expense.stageCode] || expense.stageCode : 'Masraf Talebi';
    let content = `${title} - ${money(totalAmount)}`;
    const remainingAmount = this.shownRemaining(totalAmount, paidAmount, extras);
    // Ek bilgi yokken eski kural (kısmi ödeme); ortak kalan biliniyorsa mahsup / iade ile azalmış kalan da yazılır.
    // Kalan 0 iken de yazılır (inceleme F-2): mahsup / iade ile kapanmış talep, hiç ödenmemiş taleple aynı metni vermez.
    // Tamamı nakit ödenmiş talebin metni değişmez.
    const showKnownRemaining = remainingAmount < totalAmount && (remainingAmount > 0 || expense.status !== 'PAID');
    if (extras ? showKnownRemaining : paidAmount > 0 && paidAmount < totalAmount) {
      content += ` (Kalan: ${money(remainingAmount)}${closedWithoutPayment ? '; mahsup / iade ile kapandı' : ''})`;
    }

    return {
      id: expense.id,
      type: 'MASRAF_TALEBI',
      title,
      content,
      amount: totalAmount,
      status,
      createdAt: expense.createdAt?.toISOString?.() || expense.createdAt,
      dueDate: expense.dueDate?.toISOString?.() || expense.dueDate,
      completedAt: expense.paidAt?.toISOString?.() || expense.paidAt,
      items: (expense.requestItems || []).map((item: any) => ({ label: item.label, amount: Number(item.finalAmount) })),
      paymentInfo: { description: `${expense.case?.fileNumber || 'N/A'} - Masraf` },
    };
  }

  async getThreeViewData(tenantId: string, requestId: string): Promise<ExpenseThreeViewData> {
    const expense = await this.prisma.expenseRequest.findFirst({
      where: { id: requestId, tenantId },
      include: {
        requestItems: { orderBy: { sortOrder: 'asc' } },
        case: { select: { fileNumber: true, executionFileNumber: true } },
        client: { select: { displayName: true, name: true } },
      },
    });
    // Başka büronun ya da var olmayan talebin kimliği: genel hata (500) değil, kapsam dışı taleple AYNI 404.
    if (!expense) throw new NotFoundException('Masraf talebi bulunamadı');

    const payments = await (this.prisma as any).expensePayment.findMany({
      where: { expenseRequestId: requestId },
      orderBy: { paymentDate: 'desc' },
    });

    const expenseData = { ...expense, payments };
    const extras = await this.loadStatusExtras(tenantId, expense, new Date());

    return {
      task: this.expenseToTask(expenseData, extras),
      finance: this.expenseToFinanceItem(expenseData, extras),
      clientRequest: this.expenseToClientRequest(expenseData, extras),
    };
  }

  /**
   * F07 R03 PR-5 — dosya ekranı satırının okuma anında toplanan bilgileri. SALT OKUMA; durum alanı yazılmaz.
   * Büro sınırı: `tenantId` taşıyan modellerde (mahsup, iade uygulaması, bildirim, ters kayıt) doğrudan; taşımayanlarda
   * (ödeme, masraf denetim kaydı) çağıranın büroya göre doğruladığı talep kimliğiyle.
   * Kısıtlı profilin rolü `ExpenseAuditLog` ve `ExpensePaymentReversal` okuyamaz (FINAL R03 Y-38): o profilde iki tablo sorulmaz.
   *
   * Çağrıldığı yerler: getThreeViewData(), getThreeViewDataForCase(), getExpenseFinanceItems().
   */
  private async loadStatusExtras(
    tenantId: string,
    expense: { id: string; status: string; totalAmount: Prisma.Decimal; paidTotal: Prisma.Decimal | null; dueDate: Date | null },
    now: Date,
  ): Promise<ExpenseViewExtras> {
    const db = this.prisma;
    const settlement = this.settlementRead ?? new ClientSettlementReadService(db);
    const remaining = await settlement.computeExpenseRemaining(
      db, tenantId, expense.id, new Prisma.Decimal(expense.totalAmount), new Prisma.Decimal(expense.paidTotal ?? 0),
    );
    const [reserved, hasSendEvidence, audit] = await Promise.all([
      sumOpenReimbursementReservations(db, tenantId, [expense.id]),
      hasRecordedExpenseSend(db, tenantId, expense),
      f03.limited ? null : this.loadAuditInfo(tenantId, expense.id),
    ]);
    return {
      remaining,
      reserved: reserved.get(expense.id) ?? ZERO,
      pastDue: expensePastDueMark({ status: expense.status, dueDate: expense.dueDate, now, remaining }),
      hasSendEvidence,
      audit,
    };
  }

  /** Son e-posta denemesi, tamamlanmış ödeme ters kayıtları ve ödeme anahtar özetleri. Çağıran: loadStatusExtras(). */
  private async loadAuditInfo(tenantId: string, expenseRequestId: string): Promise<NonNullable<ExpenseViewExtras['audit']>> {
    const db = this.prisma;
    const [lastAttempt, reversals, paymentAudits] = await Promise.all([
      db.expenseAuditLog.findFirst({
        where: { expenseRequestId, action: { in: [...EXPENSE_EMAIL_ATTEMPT_ACTIONS] } },
        orderBy: { createdAt: 'desc' },
        select: { action: true, details: true, createdAt: true },
      }),
      db.expensePaymentReversal.findMany({
        where: { ...completedExpensePaymentReversalWhere(tenantId), expenseRequestId },
        select: { expensePaymentId: true, completedAt: true },
      }),
      db.expenseAuditLog.findMany({
        where: { expenseRequestId, action: 'PAYMENT_RECORDED' },
        select: { details: true },
      }),
    ]);
    const reversedAtByPaymentId = new Map<string, string>();
    for (const row of reversals) {
      if (row.completedAt) reversedAtByPaymentId.set(row.expensePaymentId, row.completedAt.toISOString());
    }
    const keyDigestByPaymentId = new Map<string, string>();
    for (const row of paymentAudits) {
      const details = row.details && typeof row.details === 'object' && !Array.isArray(row.details) ? (row.details as Record<string, unknown>) : null;
      const digest = paymentKeyDigest(details?.idempotencyKey);
      if (digest && typeof details?.paymentId === 'string') keyDigestByPaymentId.set(details.paymentId, digest);
    }
    return { lastEmailAttempt: lastEmailAttemptView(lastAttempt), reversedAtByPaymentId, keyDigestByPaymentId };
  }

  /**
   * Nihai kapanış B02 — görev kuyruğu ve müvekkil talepleri listesinin kalanı: üç görünüm ve finans kalemleriyle AYNI ortak
   * hesap (`computeExpenseRemaining`: toplam − ödenen − net mahsup − net iade). Önceden bu iki liste `toplam − ödenen`
   * yazıyor, mahsup ya da iadeyle azalmış / kapanmış talebi tam borçlu gösteriyordu. Bu listeler durum ayrıntısı (vade
   * işareti, gönderim kanıtı, ödeme izi) taşımadığı için `loadStatusExtras`'ın diğer okumaları YAPILMAZ. SALT OKUMA; büro
   * sınırı `tenantId` ile.
   *
   * Çağrıldığı yerler: getPendingExpenseTasks(), getExpenseClientRequests(), pastDueCaseIds().
   */
  private async loadRemainingOnly(
    tenantId: string,
    expense: { id: string; totalAmount: Prisma.Decimal; paidTotal: Prisma.Decimal | null },
  ): Promise<ExpenseRemainingExtras> {
    const db = this.prisma;
    const settlement = this.settlementRead ?? new ClientSettlementReadService(db);
    const remaining = await settlement.computeExpenseRemaining(
      db, tenantId, expense.id, new Prisma.Decimal(expense.totalAmount), new Prisma.Decimal(expense.paidTotal ?? 0),
    );
    return { remaining };
  }

  async getThreeViewDataForCase(tenantId: string, caseId: string): Promise<ExpenseThreeViewData[]> {
    // F07 R03 PR-5: iptal edilmiş talep de döner (dosya ekranında "İptal" rozeti sayfa yenilendikten sonra da görünür).
    // İptal satırı görev görünümünde IPTAL, müvekkil talebi görünümünde IPTAL durumuyla gelir; tüketen ekran bunları
    // bekleyen iş / bekleyen talep saymaz ve kart toplamına katmaz.
    const expenses = await this.prisma.expenseRequest.findMany({
      where: { tenantId, caseId },
      include: {
        requestItems: { orderBy: { sortOrder: 'asc' } },
        case: { select: { fileNumber: true, executionFileNumber: true } },
        client: { select: { displayName: true, name: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    const now = new Date();
    const results: ExpenseThreeViewData[] = [];
    for (const expense of expenses) {
      const payments = await (this.prisma as any).expensePayment.findMany({
        where: { expenseRequestId: expense.id },
        orderBy: { paymentDate: 'desc' },
      });
      const expenseData = { ...expense, payments };
      const extras = await this.loadStatusExtras(tenantId, expense, now);
      results.push({
        task: this.expenseToTask(expenseData, extras),
        finance: this.expenseToFinanceItem(expenseData, extras),
        clientRequest: this.expenseToClientRequest(expenseData, extras),
      });
    }
    return results;
  }

  /**
   * F07 R03 PR-5 — dosya listesinin masraf kovaları için dosya başına durum kümesi (SALT OKUMA).
   * Dosyanın yalnız en son talebi değil BÜTÜN talepleri hesaba girer (son kayıt önceki gecikmeyi gizlemez); bir dosya bir
   * durumu en çok bir kez taşır (çift sayım yok). Büro sınırı `tenantId` ile, aktör kapsamı `scope` ile uygulanır; başka
   * büronun, kapsam dışı ya da var olmayan dosyanın kimliği yanıtta HİÇ yer almaz. Gecikme işareti (`overdue`, F07 EK-2) de
   * yalnız kapsamdaki taleplerden doğar.
   *
   * Çağrıldığı yerler: ExpenseRequestController.getCaseBuckets() → GET /expense-requests/case-buckets
   */
  async getCaseExpenseBuckets(tenantId: string, caseIds: readonly string[], scope?: Prisma.ExpenseRequestWhereInput | null): Promise<ExpenseCaseBucketRow[]> {
    const ids = [...new Set(caseIds.filter((id) => typeof id === 'string' && id.length > 0))];
    if (ids.length === 0) throw new BadRequestException('caseIds zorunludur');
    if (ids.length > EXPENSE_CASE_BUCKETS_MAX_CASE_IDS) {
      throw new BadRequestException(`caseIds en çok ${EXPENSE_CASE_BUCKETS_MAX_CASE_IDS} dosya kimliği taşıyabilir`);
    }
    const groups = await this.prisma.expenseRequest.groupBy({
      by: ['caseId', 'status'],
      where: { tenantId, caseId: { in: ids }, ...(scope ? { AND: [scope] } : {}) },
    });
    const byCase = new Map<string, string[]>();
    for (const group of groups) {
      const statuses = byCase.get(group.caseId) ?? [];
      statuses.push(String(group.status));
      byCase.set(group.caseId, statuses);
    }
    const recordedOverdue = (caseId: string) => byCase.get(caseId)!.includes('OVERDUE');
    const pastDue = await this.pastDueCaseIds(tenantId, [...byCase.keys()].filter((caseId) => !recordedOverdue(caseId)), scope);
    return ids.filter((id) => byCase.has(id)).map((caseId) => ({
      caseId, statuses: byCase.get(caseId)!.sort(), overdue: recordedOverdue(caseId) || pastDue.has(caseId),
    }));
  }

  /**
   * F07 EK-2 — verilen dosyalardan, kapsamdaki en az bir açık talebinin vadesi okuma anında geçmiş olanlar. Kararı dosya ekranı
   * satırının kullandığı `expensePastDueMark` + ortak kalan verir; sorgudaki durum / vade süzgeci yalnız ADAY daraltır (vade
   * günü adaydır ama gecikmiş sayılmaz). İşaretlenen dosyanın kalan adaylarına bakılmaz. SALT OKUMA.
   *
   * Çağrıldığı yerler: getCaseExpenseBuckets().
   */
  private async pastDueCaseIds(tenantId: string, caseIds: string[], scope?: Prisma.ExpenseRequestWhereInput | null): Promise<Set<string>> {
    const now = new Date();
    const candidates = await this.prisma.expenseRequest.findMany({
      where: {
        tenantId,
        caseId: { in: caseIds },
        status: { in: [...EXPENSE_PAST_DUE_MARK_STATUSES] as ExpenseRequestStatus[] },
        dueDate: { lt: now },
        ...(scope ? { AND: [scope] } : {}),
      },
      select: { id: true, caseId: true, status: true, dueDate: true, totalAmount: true, paidTotal: true },
    });
    const marks = await Promise.all([...new Set(candidates.map((request) => request.caseId))].map(async (caseId) => {
      for (const request of candidates) {
        if (request.caseId !== caseId) continue;
        const { remaining } = await this.loadRemainingOnly(tenantId, request);
        if (expensePastDueMark({ status: request.status, dueDate: request.dueDate, now, remaining })) return [caseId];
      }
      return [];
    }));
    return new Set(marks.flat());
  }

  async getPendingExpenseTasks(tenantId: string, scope?: Prisma.ExpenseRequestWhereInput | null): Promise<ExpenseTaskView[]> {
    // scope (F02 P3 tarama S2): verilirse kuyruk yalnız aktörün masraf kapsamındaki talepleri taşır.
    // Kalanı mahsup / iade ile bitmiş talep açık durumda kalsa da bekleyen iş değildir; kuyruğa girmez (K-EK-05).
    const expenses = await this.prisma.expenseRequest.findMany({
      where: { tenantId, status: { in: ['PENDING', 'SENT', 'REMINDED', 'PARTIAL', 'OVERDUE'] as any }, ...(scope ? { AND: [scope] } : {}) },
      include: {
        requestItems: { orderBy: { sortOrder: 'asc' } },
        case: { select: { fileNumber: true, executionFileNumber: true } },
        client: { select: { displayName: true, name: true } },
      },
      orderBy: [{ dueDate: 'asc' }],
    });

    const results: ExpenseTaskView[] = [];
    for (const expense of expenses) {
      const extras = await this.loadRemainingOnly(tenantId, expense);
      if (this.closedByOffsetOrReimbursement(expense, extras)) continue;
      const payments = await (this.prisma as any).expensePayment.findMany({
        where: { expenseRequestId: expense.id },
        orderBy: { paymentDate: 'desc' },
      });
      results.push(this.expenseToTask({ ...expense, payments }, extras));
    }
    return results.sort((a, b) => {
      if (a.metadata.gateType === 'BLOCKING' && b.metadata.gateType !== 'BLOCKING') return -1;
      if (a.metadata.gateType !== 'BLOCKING' && b.metadata.gateType === 'BLOCKING') return 1;
      return 0;
    });
  }

  async getExpenseFinanceItems(tenantId: string, caseId: string): Promise<ExpenseFinanceView[]> {
    const expenses = await this.prisma.expenseRequest.findMany({
      where: { tenantId, caseId },
      include: {
        requestItems: { orderBy: { sortOrder: 'asc' } },
        case: { select: { fileNumber: true, executionFileNumber: true } },
        client: { select: { displayName: true, name: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    const now = new Date();
    const results: ExpenseFinanceView[] = [];
    for (const expense of expenses) {
      const payments = await (this.prisma as any).expensePayment.findMany({
        where: { expenseRequestId: expense.id },
        orderBy: { paymentDate: 'desc' },
      });
      results.push(this.expenseToFinanceItem({ ...expense, payments }, await this.loadStatusExtras(tenantId, expense, now)));
    }
    return results;
  }

  async getExpenseClientRequests(tenantId: string, clientId: string, scope?: Prisma.ExpenseRequestWhereInput | null): Promise<ExpenseClientRequestView[]> {
    // scope (F02 P3 tarama S2): verilirse liste yalnız aktörün masraf kapsamındaki talepleri taşır.
    const expenses = await this.prisma.expenseRequest.findMany({
      where: { tenantId, clientId, status: { not: 'CANCELLED' }, ...(scope ? { AND: [scope] } : {}) },
      include: {
        requestItems: { orderBy: { sortOrder: 'asc' } },
        case: { select: { fileNumber: true, executionFileNumber: true } },
        client: { select: { displayName: true, name: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    const results: ExpenseClientRequestView[] = [];
    for (const expense of expenses) {
      const payments = await (this.prisma as any).expensePayment.findMany({
        where: { expenseRequestId: expense.id },
        orderBy: { paymentDate: 'desc' },
      });
      results.push(this.expenseToClientRequest({ ...expense, payments }, await this.loadRemainingOnly(tenantId, expense)));
    }
    return results;
  }
}
