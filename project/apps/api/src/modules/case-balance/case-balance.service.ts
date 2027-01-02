import { Injectable, NotFoundException, BadRequestException, ConflictException, ForbiddenException, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { limited } from '../../common/f03-boundary';
import { assertClientFinanceVisibleInTx } from '../work-scope-permission/second-finance-approver';
import { PrismaService } from '@/prisma/prisma.service';
import { clientEmailRecipient } from '../client-notification/client-email-recipient';
import { ClientNotificationService } from '@/modules/client-notification/client-notification.service';
import { NotificationDispatcherService } from '@/modules/client-notification/notification-dispatcher.service';
import { assertAdvanceCovers, lockCaseAdvance } from './advance-sufficiency';
import { assertAdvanceActor, clientSelectionRequired, recordWriteOwner, replayOwnerMatches, resolveWriteOwner, spendOwnerFrom } from './balance-ledger-owner';
import { readCaseAdvance } from './case-advance-reader';
import { claimsUnverifiedRecord, isSystemRecordSource, loadCaseOwnership } from '@/modules/client-statement/client-statement-case-ownership';
import {
  AccountingJournalWriterService,
  buildAccountingJournal,
  createCanonicalSourceHash,
  validateJournalDraft,
  type BalanceLedgerJournalSource,
  type BalanceLedgerRecordedType,
  type ValidatedJournalEntryDraft,
} from '../accounting-journal';

export { InsufficientAdvanceException } from './advance-sufficiency';

/**
 * Case Balance Service (Masraf Avansı Ledger)
 * 
 * Bu servis dosya bazlı masraf avansı takibi yapar:
 * - credit(): Müvekkilden avans alındı
 * - debit(): Masraf harcandı
 * - adjust(): Manuel düzeltme
 * 
 * NOT: Bu "alacak bakiyesi" DEĞİL, "masraf avansı bakiyesi"dir.
 * Alacak hesaplaması için interest-engine kullanın.
 * 
 * @alias AdvanceLedgerService (gelecekte rename edilecek)
 * @see ARCHITECTURE.md - Source of Truth Matrix
 */

// Migration sonrası @prisma/client'tan import edilecek
// import { BalanceLedgerType } from '@prisma/client';
const BalanceLedgerType = {
  CREDIT: 'CREDIT',
  DEBIT: 'DEBIT',
  ADJUST: 'ADJUST',
  REFUND: 'REFUND',
} as const;

export interface CreditBalanceDto {
  amount: number;
  currency: string;
  source: string;        // "expense_request:xxx", "manual"
  sourceId?: string;
  description?: string;
  clientId?: string;     // hareketin müvekkili; birden çok müvekkilli dosyada zorunlu (K2-A). Kaynaklı (context) yazımda okunmaz.
}

/** Server-only context. HTTP credit callers cannot supply a transaction or posting identity. */
export interface ExpensePaymentCreditContext {
  tx: Prisma.TransactionClient;
  currency: string;
  postingKey: string;
}

/** Server-only: paidByLawyer creation shares its request transaction and source currency. */
export interface ExpenseRequestCreditContext {
  tx: Prisma.TransactionClient;
  currency: string;
  kind: 'EXPENSE_REQUEST';
}

export interface DebitBalanceDto {
  amount: number;
  currency: string;
  source: string;        // "operation:haciz", "operation:tebligat"
  sourceId?: string;
  description?: string;
  clientId?: string;     // K2-A: birden çok müvekkilli dosyada zorunlu
}

/**
 * C1-B05-B — TYPED gerçekleşen-masraf posting komutu girdisi (owner kararı).
 * postingKey: çağıran sağlar, STABLE (timestamp yok); aynı (tenant, postingKey) EN FAZLA 1 kez POST edilir.
 */
export interface PostExpenseActualDto {
  amount: number;
  currency: string;
  postingKey: string;
  description?: string;
  /** K2-A: masrafın müvekkili; birden çok müvekkilli dosyada zorunlu. */
  clientId?: string;
}

export interface PostExpenseActualResult {
  success: true;
  alreadyPosted: boolean;
  ledgerId: string;
  newBalance: number;
  notification:
    | { outcome: 'QUEUED_AND_DISPATCHED'; notificationId: string; dispatchStatus: string }
    | { outcome: 'QUEUED'; notificationId: string }
    /** Ortak dosya: seçilen müvekkile hazırlandı, kendiliğinden gönderilmedi (S12). */
    | { outcome: 'PREPARED_NOT_SENT'; notificationId: string }
    /** Masraf yazıldı; masrafın müvekkili pasif ya da e-posta adresi yok (S12). */
    | { outcome: 'NOT_PREPARED'; reason: 'CLIENT_INACTIVE' | 'RECIPIENT_MISSING' }
    | { outcome: 'ALREADY_POSTED_NO_NEW_INTENT' };
}

export interface ReverseExpensePaymentBalanceLedgerInput {
  expensePaymentId: string;
  originalBalanceLedgerId: string;
  caseBalanceId: string;
  amount: Prisma.Decimal | Prisma.Decimal.Value;
  currency?: string | null;
  description?: string;
}

export interface ReverseExpensePaymentBalanceLedgerResult {
  ledgerId: string;
  newBalance: number;
}
type JournalableBalanceLedgerRow = {
  id: string;
  tenantId: string;
  type: BalanceLedgerRecordedType;
  amount: Prisma.Decimal | number | string;
  currency: string;
  source: string;
  sourceId: string | null;
  createdById: string | null;
  createdAt: Date | string;
};
/**
 * @alias AdvanceLedgerService
 */
@Injectable()
export class CaseBalanceService {
  private readonly logger = new Logger(CaseBalanceService.name);

  constructor(
    private prisma: PrismaService,
    private readonly journalWriter: AccountingJournalWriterService = new AccountingJournalWriterService(prisma),
    // C1-B05-B: typed EXPENSE_ACTUAL posting için delivery-intent bağımlılıkları.
    // @Optional: mevcut unit testler `new CaseBalanceService(prisma)` ile kurulabilir kalır;
    // postExpenseActual bu bağımlılıklar olmadan çağrılırsa açıkça reddeder (fail-closed).
    @Optional() private readonly clientNotification?: ClientNotificationService,
    @Optional() private readonly notificationDispatcher?: NotificationDispatcherService,
  ) {}

  /**
   * Dosya bakiyesini getir veya oluştur (YALNIZ YAZMA yolları için).
   */
  /// <remarks>
  /// Güvenlik sözleşmesi (CLIENT-P0-T04-C1 — tenant fail-closed containment):
  /// - `tenantId` yalnız authenticated principal'dan gelir; body/query/path üzerinden tenant otoritesi kabul edilmez.
  /// - `caseId`'nin authenticated tenant'a ait olduğu, herhangi bir bakiye/ledger/journal yan etkisinden ÖNCE burada doğrulanır.
  /// - Yazma yolları sahipliği findExistingBalance üzerinden doğrular; ödeme tx kredisi yalnız MEVCUT satırı kullanır.
  /// - Cross-tenant veya bilinmeyen dava aynı tenant-scoped NotFound yanıtını alır (existence oracle yok).
  /// - Mevcut CaseBalance satırı authenticated tenant ile eşleşmezse fail-closed; historical mismatch auto-repair EDİLMEZ.
  /// - OKUMA yolları (getBalance/getLedger) bu işlevi KULLANMAZ: okuma isteği bakiye satırı oluşturmaz (owner GO 2026-10-05, karar 5).
  ///
  /// Çağrıldığı yerler:
  /// - CaseBalanceService.credit() / debit() / postExpenseActual() / adjust() / setLowThreshold() → yazma yolu, satır yoksa oluşturur
  /// </remarks>
  async getOrCreateBalance(tenantId: string, caseId: string) {
    const existing = await this.findExistingBalance(tenantId, caseId);
    if (existing) return existing;

    // Sahiplik doğrulandı → yeni bakiye oluştur. Concurrent create global `caseId @unique` fence'ine
    // düşerse yeniden okuyup tenant doğrula; idempotency/unique davranışı korunur.
    try {
      return await this.prisma.caseBalance.create({
        data: {
          tenantId,
          caseId,
          balance: 0,
          lowThreshold: 500, // Varsayılan düşük bakiye eşiği
        },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const raced = await this.prisma.caseBalance.findUnique({ where: { caseId } });
        if (raced && raced.tenantId === tenantId) {
          return raced;
        }
        throw new ForbiddenException('CaseBalance tenant uyuşmazlığı');
      }
      throw error;
    }
  }

  /**
   * SALT OKUNUR bakiye çözümü: sahiplik ve tenant doğrulaması getOrCreateBalance ile AYNI; satır yoksa OLUŞTURMAZ, `null` döner.
   * `null` = "bu dosya için avans kaydı yok" — sıfır bakiye ya da varsayılan para birimi anlamına GELMEZ.
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CaseBalanceService.getOrCreateBalance() → mevcut satır araması (sahiplik + tenant kapısı tek yerde)
  /// - CaseBalanceService.getBalance() / getLedger() → GET /cases/:caseId/balance[/ledger] (satır oluşturmadan okuma)
  /// - CaseBalanceService.credit(context) → ExpenseRequest ödeme tx'i, aynı tx ile mevcut avansı doğrular
  /// </remarks>
  private async findExistingBalance(
    tenantId: string,
    caseId: string,
    db: Pick<Prisma.TransactionClient, 'case' | 'caseBalance'> = this.prisma,
    summaryOnly = false,
  ) {
    // 1) Dava sahipliği: caseId authenticated tenant'a ait mi? Değilse tenant-scoped NotFound (existence oracle yok).
    const ownedCase = await db.case.findFirst({
      where: { id: caseId, tenantId },
      select: { id: true },
    });
    if (!ownedCase) {
      throw new NotFoundException('Dava bulunamadı');
    }

    // 2) Mevcut bakiye satırı varsa tenant eşleşmeli; eşleşmiyorsa fail-closed (mutasyon yok, auto-repair yok).
    const existing = summaryOnly
      ? await db.caseBalance.findUnique({
          where: { caseId },
          select: { id: true, tenantId: true, caseId: true, balance: true, currency: true, lowThreshold: true },
        })
      : await db.caseBalance.findUnique({ where: { caseId } });
    if (existing && existing.tenantId !== tenantId) {
      throw new ForbiddenException('CaseBalance tenant uyuşmazlığı');
    }
    return existing;
  }

  private requireAdvanceCurrency(value: unknown): string {
    if (typeof value !== 'string' || !/^[A-Z]{3}$/.test(value)) {
      throw new BadRequestException({ code: 'ADVANCE_CURRENCY_REQUIRED', message: 'Kaynak para birimi açık üç harfli kod olmalıdır' });
    }
    return value;
  }

  private async resolveCurrencyBalance(
    tx: Prisma.TransactionClient,
    tenantId: string,
    caseId: string,
    currency: string,
    allowCreate: boolean,
    payment = false,
  ) {
    // Aynı dosyadaki ilk kredi/harcama yarışı da aynı transaction içinde serileşir.
    // Ödeme komutu hesabı zaten satır kilidiyle tutar; ters kilit sırası kurulmaz.
    if (!payment) await lockCaseAdvance(tx, tenantId, caseId);
    const existing = await this.findExistingBalance(tenantId, caseId, tx);
    if (existing) {
      if (!existing.currency || existing.currency !== currency) {
        throw new ConflictException({
          code: payment ? 'EXPENSE_PAYMENT_CURRENCY_MISMATCH' : 'ADVANCE_CURRENCY_MISMATCH',
          message: 'Kaynak ve mevcut masraf avansı para birimi aynı olmalıdır',
        });
      }
      return existing;
    }
    if (!allowCreate) {
      throw new ConflictException({ code: payment ? 'EXPENSE_PAYMENT_ADVANCE_MISSING' : 'ADVANCE_MISSING', message: 'Mevcut masraf avansı kaydı gereklidir' });
    }
    return tx.caseBalance.create({ data: { tenantId, caseId, currency, balance: 0, lowThreshold: 500 } });
  }

  /**
   * Harcamanın müvekkili ve yeterlilik denetimi (karar 20 ve soru 11-B; K2-A, A4). Ortak dosyada bakiye ile hareketler hesap satırı
   * kilitliyken YENİDEN okunur: masraf ödemesi avans kilidini değil yalnız bu satırı tutar, yarım görülen ödeme sahibi belirsiz açık
   * sayılırdı. Kilit kipi ödeme geri almanınkiyle aynıdır. `floor`: koşullu düşümün alt sınırı.
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CaseBalanceService.debit(), postExpenseActual()
  /// </remarks>
  private async assertSpendable(
    tx: Prisma.TransactionClient, tenantId: string, caseId: string, balance: { id: string; balance: Prisma.Decimal; currency: string }, dto: { amount: number; clientId?: string },
  ) {
    let account: { balance: Prisma.Decimal; currency: string } = balance;
    let ownership = await loadCaseOwnership(tx, { tenantId, caseId, caseBalanceId: balance.id });
    let owner = spendOwnerFrom(ownership, dto.clientId);
    if (owner.clientId && ownership?.hasOtherClient(owner.clientId)) {
      const current = await readCaseAdvance(tx, { tenantId, caseId, lock: true });
      account = current.account ?? balance;
      ownership = current.ownership;
      owner = spendOwnerFrom(ownership, dto.clientId);
    }
    return { ownership, owner, floor: assertAdvanceCovers(ownership, owner.clientId, account, dto.amount) };
  }

  /**
   * Dosya bakiyesini getir (SALT OKUNUR — satır oluşturmaz).
   *
   * Satır VARSA yanıt eskisi gibidir (+ `exists: true`). Satır YOKSA `exists: false` ve değer alanları `null`'dır:
   * yokluk sahte sıfır bakiye ya da varsayılan / dosya para birimi olarak üretilmez (owner GO 2026-10-05, karar 5).
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CaseBalanceController.getBalance() → GET /cases/:caseId/balance (web: Müvekkil Muhasebesi avans kartı, BalanceWidget)
  /// </remarks>
  async getBalance(tenantId: string, caseId: string) {
    const balance = await this.findExistingBalance(tenantId, caseId, this.prisma, limited);
    if (!balance) {
      return {
        exists: false as const,
        caseId,
        balance: null,
        currency: null,
        lowThreshold: null,
        isLow: null,
        recentLedger: [] as never[],
      };
    }

    // Son hareketleri de getir
    const recentLedger = await this.prisma.balanceLedger.findMany({
      where: { tenantId, caseBalanceId: balance.id },
      ...(limited ? {
        select: { id: true, type: true, amount: true, currency: true, createdAt: true },
      } : {}),
      orderBy: { createdAt: 'desc' },
      take: 5,
    });

    return {
      exists: true as const,
      ...balance,
      isLow: Number(balance.balance) < Number(balance.lowThreshold || 500),
      recentLedger,
    };
  }

  /**
   * Bakiye hareketlerini listele
   */
  /** Y3 read projection only: the controller/case Finance card consumes typed records, not a new balance SoT. */
  async getActualExpenseSummary(tenantId: string, caseId: string) {
    const balance = await this.findExistingBalance(tenantId, caseId);
    const basis = 'TYPED_EXPENSE_ACTUAL' as const;
    if (!balance) return { caseId, basis, scope: 'CASE' as const, exists: false, totals: [] };
    const rows = await this.prisma.balanceLedger.findMany({
      where: { tenantId, caseBalanceId: balance.id, entryKind: 'EXPENSE_ACTUAL' },
      select: { type: true, amount: true, currency: true, source: true, sourceId: true, postingKey: true },
    });
    const totals = new Map<string, { amount: Prisma.Decimal; count: number }>();
    for (const row of rows) {
      const amount = new Prisma.Decimal(row.amount);
      if (row.type !== 'DEBIT' || !amount.isFinite() || !amount.isNegative()
        || !/^[A-Z]{3}$/.test(row.currency) || !row.postingKey
        || row.source !== `expense_actual:${row.postingKey}` || row.sourceId !== row.postingKey) {
        throw new ConflictException({ code: 'EXPENSE_ACTUAL_SOURCE_INCONSISTENT', message: 'Gerçekleşen masraf kaynağı doğrulanamadı' });
      }
      const previous = totals.get(row.currency) ?? { amount: new Prisma.Decimal(0), count: 0 };
      totals.set(row.currency, { amount: previous.amount.minus(amount), count: previous.count + 1 });
    }
    if (!rows.length) {
      if (!/^[A-Z]{3}$/.test(balance.currency)) throw new ConflictException('Masraf hesabının para birimi doğrulanamadı');
      totals.set(balance.currency, { amount: new Prisma.Decimal(0), count: 0 });
    }
    return { caseId, basis, scope: 'CASE' as const, exists: true,
      totals: [...totals].sort(([a], [b]) => a.localeCompare(b))
        .map(([currency, row]) => ({ currency, amount: row.amount.toFixed(2), count: row.count })) };
  }

  async getLedger(tenantId: string, caseId: string) {
    // Okuma satır oluşturmaz: avans kaydı yoksa hareket de yoktur (var olan satırın boş listesiyle aynı yanıt).
    const balance = await this.findExistingBalance(tenantId, caseId);
    if (!balance) return [];

    return this.prisma.balanceLedger.findMany({
      where: { caseBalanceId: balance.id },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Bakiyeye kredi ekle (ödeme geldi)
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CaseBalanceController.credit() → POST /cases/:caseId/balance/credit (manuel/direct avans kredi)
  /// - ExpenseRequestService.create() → paidByLawyer expense_request kredi yolu
  /// - ExpenseRequestService.createFromPackage() → paidByLawyer package expense_request kredi yolu
  /// - ExpenseRequestService.recordPayment() → expense_payment kredi yolu (receive aynı komuta delege eder)
  /// </remarks>
  async credit(tenantId: string, caseId: string, dto: CreditBalanceDto, userId: string, context?: ExpensePaymentCreditContext | ExpenseRequestCreditContext, directIdempotencyKey?: string) {
    let directPostingKey: string | undefined;
    if (!context) {
      this.validateDirectInput('CREDIT', dto);
      if (typeof directIdempotencyKey !== 'string' || !/^[A-Za-z0-9._:-]{1,96}$/.test(directIdempotencyKey)) {
        throw new BadRequestException({ code: 'ADVANCE_CREDIT_KEY_REQUIRED', message: 'Geçerli Idempotency-Key zorunludur.' });
      }
      directPostingKey = `advance-credit|${directIdempotencyKey}`;
    }
    const currency = this.requireAdvanceCurrency(context?.currency ?? dto.currency);
    if (context && dto.currency !== currency) {
      throw new ConflictException({ code: 'EXPENSE_PAYMENT_CURRENCY_MISMATCH', message: 'Kaynak para birimleri aynı olmalıdır' });
    }
    const writeCredit = async (tx: Prisma.TransactionClient) => {
      if (!context) {
        await assertClientFinanceVisibleInTx(tx, tenantId, userId, { cases: { id: caseId } }); // soru 17 (B): kilit altında yeniden okunur
        await assertAdvanceActor(tx, tenantId, userId);
        const keyLock = `advance-credit-key|${tenantId}|${directPostingKey}`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${keyLock}, 0))`;
      }
      const payment = context && !('kind' in context);
      const balance = await this.resolveCurrencyBalance(tx, tenantId, caseId, currency, !payment, !!payment);
      if (directPostingKey) {
        const existing = await tx.balanceLedger.findUnique({ where: { tenantId_postingKey: { tenantId, postingKey: directPostingKey } } });
        if (existing) {
          if (existing.caseBalanceId !== balance.id || existing.type !== 'CREDIT' || existing.currency !== currency
            || !new Prisma.Decimal(existing.amount).eq(dto.amount) || existing.source !== dto.source
            || existing.sourceId !== (dto.sourceId ?? null) || existing.description !== (dto.description || 'Masraf avansı alındı')
            || existing.createdById !== userId || !(await replayOwnerMatches(tx, existing.id, dto.clientId))) {
            throw new ConflictException({ code: 'ADVANCE_CREDIT_KEY_CONFLICT', message: 'Aynı kredi anahtarı farklı içerikle kullanılamaz.' });
          }
          return { balance, ledger: existing };
        }
      }
      // K2-A: kaynaklı (ödeme / talep) kredinin müvekkili kaydından türer; doğrudan kredide yazımla birlikte kaydedilir.
      const owner = context ? null : await resolveWriteOwner(tx, { tenantId, caseId, caseBalanceId: balance.id }, dto.clientId);
      // Ledger kaydı oluştur
      const ledger = await tx.balanceLedger.create({
        data: {
          tenantId,
          caseBalanceId: balance.id,
          type: BalanceLedgerType.CREDIT,
          amount: dto.amount,
          currency,
          ...(context && 'postingKey' in context ? { postingKey: context.postingKey } : directPostingKey ? { postingKey: directPostingKey } : {}),
          source: dto.source,
          sourceId: dto.sourceId,
          description: dto.description || 'Masraf avansı alındı',
          createdById: userId,
        },
      });
      await recordWriteOwner(tx, { tenantId, balanceLedgerId: ledger.id, userId, owner });

      // Bakiyeyi güncelle
      const updatedBalance = await tx.caseBalance.update({
        where: { id: balance.id },
        data: {
          balance: { increment: dto.amount },
        },
      });
      const journalDraft = this.buildBalanceLedgerJournalDraft(tenantId, caseId, ledger as JournalableBalanceLedgerRow);
      if (journalDraft) {
        await this.writeBalanceLedgerJournal(tx, journalDraft);
      }
      return { balance: updatedBalance, ledger };
    };
    const result = context ? await writeCredit(context.tx) : await this.prisma.$transaction(writeCredit);

    return {
      success: true,
      newBalance: Number(result.balance.balance),
      ledgerId: result.ledger.id,
    };
  }

  /**
   * Bakiyeden düş (masraf yapıldı)
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CaseBalanceController.debit() → POST /cases/:caseId/balance/debit (direct masraf/avans debit;
  ///   isteğe bağlı Idempotency-Key başlığı beşinci parametre olarak gelir)
  /// </remarks>
  async debit(tenantId: string, caseId: string, dto: DebitBalanceDto, userId: string, directIdempotencyKey?: string) {
    this.validateDirectInput('DEBIT', dto);
    // Anahtar İSTEĞE BAĞLIDIR: verilmezse (undefined) eski anahtarsız düşüm aynen sürer. Verilirse doğrudan
    // kredi anahtarıyla aynı sözleşme uygulanır (biçim, büro kapsamı, içerik karşılaştırması).
    let directPostingKey: string | undefined;
    if (directIdempotencyKey !== undefined) {
      if (typeof directIdempotencyKey !== 'string' || !/^[A-Za-z0-9._:-]{1,96}$/.test(directIdempotencyKey)) {
        throw new BadRequestException({ code: 'ADVANCE_DEBIT_KEY_INVALID', message: 'Idempotency-Key biçimi geçersiz.' });
      }
      directPostingKey = `advance-debit|${directIdempotencyKey}`;
    }
    const currency = this.requireAdvanceCurrency(dto.currency);
    // Transaction ile güncelle
    const result = await this.prisma.$transaction(async (tx) => {
      await assertClientFinanceVisibleInTx(tx, tenantId, userId, { cases: { id: caseId } }); // soru 17 (B): kilit altında yeniden okunur
      await assertAdvanceActor(tx, tenantId, userId);
      if (directPostingKey) {
        // Kilit sırası kredi ile aynı: önce anahtar kilidi, sonra dosya para birimi kilidi.
        const keyLock = `advance-debit-key|${tenantId}|${directPostingKey}`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${keyLock}, 0))`;
      }
      const balance = await this.resolveCurrencyBalance(tx, tenantId, caseId, currency, false);
      if (directPostingKey) {
        // Yetersiz bakiye denetiminden ÖNCE: işlenmiş düşümün tekrarı, bakiye azaldığı için reddedilmemelidir.
        const existing = await tx.balanceLedger.findUnique({ where: { tenantId_postingKey: { tenantId, postingKey: directPostingKey } } });
        if (existing) {
          // Düşüm satırı eksi işaretli saklanır; karşılaştırma kesin ondalık aritmetikle yapılır.
          if (existing.caseBalanceId !== balance.id || existing.type !== 'DEBIT' || existing.currency !== currency
            || existing.entryKind != null
            || !new Prisma.Decimal(existing.amount).eq(new Prisma.Decimal(dto.amount).neg()) || existing.source !== dto.source
            || existing.sourceId !== (dto.sourceId ?? null) || existing.description !== (dto.description || 'Masraf harcandı')
            || existing.createdById !== userId || !(await replayOwnerMatches(tx, existing.id, dto.clientId))) {
            throw new ConflictException({ code: 'ADVANCE_DEBIT_KEY_CONFLICT', message: 'Aynı düşüm anahtarı farklı içerikle kullanılamaz.' });
          }
          // Tekrar: yeni defter satırı, bakiye düşümü ve yevmiye YOK; önceki kayıt güncel bakiyeyle döner.
          return { balance, ledger: existing, lowThreshold: balance.lowThreshold };
        }
      }
      const { owner, floor } = await this.assertSpendable(tx, tenantId, caseId, balance, dto);
      // Ledger kaydı oluştur (negatif tutar)
      const ledger = await tx.balanceLedger.create({
        data: {
          tenantId,
          caseBalanceId: balance.id,
          type: BalanceLedgerType.DEBIT,
          amount: -dto.amount, // Negatif
          currency,
          ...(directPostingKey ? { postingKey: directPostingKey } : {}),
          source: dto.source,
          sourceId: dto.sourceId,
          description: dto.description || 'Masraf harcandı',
          createdById: userId,
        },
      });
      await recordWriteOwner(tx, { tenantId, balanceLedgerId: ledger.id, userId, owner });

      // Bakiyeyi güncelle
      // The H07 advisory lock is preserved; the conditional write is the last defence against a writer
      // that does not take it (an older build, a direct row change).
      const changed = await tx.caseBalance.updateMany({
        where: { id: balance.id, tenantId, currency, balance: { gte: floor } },
        data: {
          balance: { decrement: dto.amount },
        },
      });
      if (changed.count !== 1) throw new BadRequestException('Yetersiz bakiye veya işlem sırasında bakiye değişti.');
      const updatedBalance = await tx.caseBalance.findUniqueOrThrow({ where: { id: balance.id } });
      const journalDraft = this.buildBalanceLedgerJournalDraft(tenantId, caseId, ledger as JournalableBalanceLedgerRow);
      if (journalDraft) {
        await this.writeBalanceLedgerJournal(tx, journalDraft);
      }
      return { balance: updatedBalance, ledger, lowThreshold: balance.lowThreshold };
    });

    return {
      success: true,
      newBalance: Number(result.balance.balance),
      ledgerId: result.ledger.id,
      isLow: Number(result.balance.balance) < Number(result.lowThreshold || 500),
    };
  }

  private validateDirectInput(type: 'CREDIT' | 'DEBIT', dto: CreditBalanceDto | DebitBalanceDto): void {
    if (!Number.isFinite(dto?.amount) || dto.amount <= 0 || new Prisma.Decimal(dto.amount).decimalPlaces() > 2
      || new Prisma.Decimal(dto.amount).gt('9999999999999.99') || typeof dto.source !== 'string' || !dto.source.trim()
      || (dto.sourceId !== undefined && typeof dto.sourceId !== 'string')
      || (dto.description !== undefined && typeof dto.description !== 'string')) {
      throw new BadRequestException({ code: 'ADVANCE_INVALID_COMMAND', message: 'Geçerli pozitif tutar ve işlem kaynağı zorunludur.' });
    }
    // K7: sistemin ürettiği kaynak elle beyan edilemez; aksi halde var olmayan bir kayda işaret eden defter satırı doğar.
    // Baştaki boşluk ve harf büyüklüğü ayrımı değiştirmez.
    const claimed = [dto.source, dto.sourceId].map((value) => (value ?? '').trim().toLowerCase());
    if (claimed.some((value) => isSystemRecordSource(value) || /^expense_actual(:|$)/.test(value))) {
      throw new BadRequestException({
        code: 'ADVANCE_DIRECT_SOURCE_FORBIDDEN',
        message: 'Sistemin ürettiği ödeme, masraf talebi, dağıtım ya da gerçekleşen masraf kaynağı doğrudan kullanılamaz.',
      });
    }
    // S10: ekstre dolu kayıt numarasını doğrulanması gereken bir iddia sayar; doğrulayamayacağı satır burada yazılmaz, yoksa ekstre durur.
    if (claimsUnverifiedRecord(type, dto.source, dto.sourceId)) {
      throw new BadRequestException({
        code: 'ADVANCE_SOURCE_ID_UNSUPPORTED',
        message: 'Elle yazılan avans hareketi kayıt numarası ya da sistem kaydı adı taşıyamaz. Dekont ya da belge numarasını açıklama alanına yazın. Kayıt yapılmadı.',
      });
    }
  }

  /**
   * C1-B05-B — YETKİLİ TYPED GERÇEKLEŞEN-MASRAF POSTING KOMUTU (owner kararı).
   *
   * Generic debit()'ten farkları:
   * - Ledger satırı yazım anında DURABLE + TYPED sınıflandırılır (entryKind=EXPENSE_ACTUAL);
   *   haciz/operasyon/manuel/reversal DEBIT'leri bu değeri ASLA almaz.
   * - Posting idempotency: (tenantId, postingKey) advisory lock + DB unique → EN FAZLA 1 ledger satırı.
   * - Finansal kayıt + QUEUED notification delivery-intent AYNI transaction'da kalıcılaşır (outcome-4);
   *   provider çağrısı COMMIT SONRASI yapılır (outcome-5); mail başarısızlığı POSTED kaydı
   *   rollback ETMEZ (outcome-6) — dispatch best-effort'tur ve asla throw ile yayılmaz.
   * - Alıcı: dosyanın KESİN TEK creditor müvekkili (CaseClient ∪ Case.clientId aday kümesi tam 1
   *   farklı müvekkile inerse); belirsizse GÖNDERİM YOK (broadcast yasak) — posting yine POSTED olur.
   *   Çok müvekkilli dosyada masrafın seçilen müvekkiline (K2-A) bildirim gönderilmesi ayrı karardır; burada başlatılmaz.
   * - ExpenseRequest RECEIVED/PAID bu komuta DÖNÜŞTÜRÜLMEZ (onlar müvekkil ödemesi = CREDIT).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - CaseBalanceController.postExpenseActual() → POST /cases/:caseId/balance/expense-actual (ADMIN)
   * </remarks>
   */
  async postExpenseActual(
    tenantId: string,
    caseId: string,
    dto: PostExpenseActualDto,
    userId: string,
  ): Promise<PostExpenseActualResult> {
    if (!this.clientNotification || !this.notificationDispatcher) {
      throw new ConflictException('postExpenseActual: notification bağımlılıkları yapılandırılmamış');
    }
    if (!Number.isFinite(dto.amount) || dto.amount <= 0) {
      throw new BadRequestException('Geçersiz tutar: pozitif sayı olmalı');
    }
    // Elle borçla aynı: kuruşun altı deftere yuvarlanarak yazılır, bakiye ve yeterlilik ayrışırdı.
    if (new Prisma.Decimal(dto.amount).decimalPlaces() > 2) {
      throw new BadRequestException('Geçersiz tutar: en çok iki ondalık basamak olmalı');
    }
    if (typeof dto.postingKey !== 'string' || !/^[A-Za-z0-9._:-]{1,120}$/.test(dto.postingKey)) {
      throw new BadRequestException('Geçersiz postingKey: 1-120 karakter, [A-Za-z0-9._:-]');
    }

    const currency = this.requireAdvanceCurrency(dto.currency);

    const caseRow = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
      select: {
        id: true,
        fileNumber: true,
        executionFileNumber: true,
      },
    });
    if (!caseRow) {
      throw new NotFoundException('Dava bulunamadı');
    }
    const office = await this.prisma.office.findFirst({ where: { tenantId }, select: { name: true, phone: true } });

    const lockKeyText = `expense-actual-post|${tenantId}|${dto.postingKey}`;
    const txResult = await this.prisma.$transaction(async (tx) => {
      await assertClientFinanceVisibleInTx(tx, tenantId, userId, { cases: { id: caseId } }); // soru 17 (B): kilit altında yeniden okunur
      const balance = await this.resolveCurrencyBalance(tx, tenantId, caseId, currency, false);
      // Aynı (tenant, postingKey) posting'leri serileştir; DB unique constraint son savunma hattıdır.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKeyText}, 0))`;

      const existing = await tx.balanceLedger.findFirst({
        where: { tenantId, postingKey: dto.postingKey },
        select: { id: true, caseBalanceId: true, type: true, currency: true, entryKind: true, amount: true, description: true },
      });
      if (existing) {
        // Avans ve elle borçla aynı karşılaştırma: içeriği farklı istek "zaten işlendi" sayılsaydı yeni masraf sessizce yazılmazdı.
        if (existing.caseBalanceId !== balance.id || existing.type !== 'DEBIT' || existing.currency !== currency
          || existing.entryKind !== 'EXPENSE_ACTUAL' || !new Prisma.Decimal(existing.amount).eq(new Prisma.Decimal(dto.amount).neg())
          || existing.description !== (dto.description || 'Gerçekleşen masraf') || !(await replayOwnerMatches(tx, existing.id, dto.clientId))) {
          throw new ConflictException({ code: 'EXPENSE_ACTUAL_KEY_CONFLICT', message: 'Aynı masraf anahtarı farklı içerikle kullanılamaz. Kayıt yapılmadı.' });
        }
        // İdempotent replay: ikinci ledger/intent/mail YOK (outcome: en fazla 1). Mevcut intent'e
        // DOKUNULMAZ (QUEUED ise drain işler; PENDING/SENT/FAILED durumları korunur).
        return { alreadyPosted: true as const, ledgerId: existing.id, intentId: null, newBalance: Number(balance.balance) };
      }
      const { ownership, owner, floor } = await this.assertSpendable(tx, tenantId, caseId, balance, dto);

      const ledger = await tx.balanceLedger.create({
        data: {
          tenantId,
          caseBalanceId: balance.id,
          type: BalanceLedgerType.DEBIT,
          amount: -dto.amount, // Negatif (debit ile aynı işaret sözleşmesi)
          currency,
          entryKind: 'EXPENSE_ACTUAL',
          postingKey: dto.postingKey,
          source: `expense_actual:${dto.postingKey}`,
          sourceId: dto.postingKey,
          description: dto.description || 'Gerçekleşen masraf',
          createdById: userId,
        },
      });
      await recordWriteOwner(tx, { tenantId, balanceLedgerId: ledger.id, userId, owner });

      // Koşullu düşüm (debit() ile birebir): dosyanın avans kilidini almayan bir yazar (eski derleme, doğrudan
      // satır değişikliği) okuma ile yazım arasında bakiyeyi düşürdüyse koşul güncel satırda tutmaz; işlem tamamen
      // geri alınır (defter satırı, yevmiye, gönderim niyeti yazılmaz).
      const changed = await tx.caseBalance.updateMany({
        where: { id: balance.id, tenantId, currency, balance: { gte: floor } },
        data: { balance: { decrement: dto.amount } },
      });
      if (changed.count !== 1) throw new BadRequestException('Yetersiz bakiye veya işlem sırasında bakiye değişti.');
      const updatedBalance = await tx.caseBalance.findUniqueOrThrow({ where: { id: balance.id } });

      // Journal: mevcut BalanceLedger DEBIT yolu birebir (suppress prefix'lerine düşmez).
      const journalDraft = this.buildBalanceLedgerJournalDraft(tenantId, caseId, ledger as JournalableBalanceLedgerRow);
      if (journalDraft) {
        await this.writeBalanceLedgerJournal(tx, journalDraft);
      }

      // QUEUED delivery-intent AYNI TX'te (outcome-4). Render YOK; provider YOK.
      // Alıcı ayrıca aranmaz: masrafın deftere yazılan sahibidir (S12, talimat tercihi 26.12.2026).
      const client = await tx.client.findFirstOrThrow({
        where: { id: owner.clientId, tenantId },
        select: { displayName: true, name: true, email: true, isActive: true, contacts: { select: { type: true, isPrimary: true, value: true } } },
      });
      const notPrepared = client.isActive === false ? ('CLIENT_INACTIVE' as const) : clientEmailRecipient(client) ? null : ('RECIPIENT_MISSING' as const);
      const shared = !ownership || clientSelectionRequired(ownership);
      let intentId: string | null = null;
      if (!notPrepared) {
        // Bildirim token'ları (POL-4: yalnız insan-okur alanlar; raw iç ID YOK; tr-TR biçim).
        const tokens = {
          clientName: client.displayName || client.name || 'Müvekkil',
          caseFileNumber: caseRow.fileNumber ?? '',
          executionFileNumber: caseRow.executionFileNumber ?? '',
          expenseDate: new Date().toLocaleDateString('tr-TR', { day: '2-digit', month: '2-digit', year: 'numeric' }),
          description: dto.description || 'Gerçekleşen masraf',
          amount: dto.amount.toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
          currency: currency === 'TRY' ? 'TL' : currency,
          officeName: office?.name ?? '',
          officePhone: office?.phone ?? '',
        };
        const intent = await this.clientNotification!.enqueueEmailIntentInTransaction(tx, tenantId, userId, {
          clientId: owner.clientId,
          caseId,
          type: 'MASRAF_GERCEKLESEN',
          dedupeKey: `EXPENSE_ACTUAL_POSTED:BalanceLedger:${ledger.id}:1`,
          templateCode: 'EXPENSE_ACTUAL_POSTED',
          tokens,
          ...(shared ? { manualSendOnly: true } : {}),
        });
        intentId = intent.notificationId;
      }

      return { alreadyPosted: false as const, ledgerId: ledger.id, intentId, notPrepared, shared, newBalance: Number(updatedBalance.balance) };
    });

    // COMMIT SONRASI best-effort teslim (outcome-5/6): başarısızlık POSTED kaydı ETKİLEMEZ.
    if (txResult.alreadyPosted) {
      return {
        success: true,
        alreadyPosted: true,
        ledgerId: txResult.ledgerId,
        newBalance: txResult.newBalance,
        notification: { outcome: 'ALREADY_POSTED_NO_NEW_INTENT' },
      };
    }
    if (!txResult.intentId) {
      this.logger.warn(`postExpenseActual: bildirim üretilmedi (${txResult.notPrepared}, caseId=${caseId})`);
      return {
        success: true,
        alreadyPosted: false,
        ledgerId: txResult.ledgerId,
        newBalance: txResult.newBalance,
        notification: { outcome: 'NOT_PREPARED', reason: txResult.notPrepared ?? 'RECIPIENT_MISSING' },
      };
    }
    if (txResult.shared) {
      return {
        success: true,
        alreadyPosted: false,
        ledgerId: txResult.ledgerId,
        newBalance: txResult.newBalance,
        notification: { outcome: 'PREPARED_NOT_SENT', notificationId: txResult.intentId },
      };
    }
    try {
      const dispatch = await this.notificationDispatcher!.dispatchQueuedIntent(tenantId, userId, txResult.intentId);
      return {
        success: true,
        alreadyPosted: false,
        ledgerId: txResult.ledgerId,
        newBalance: txResult.newBalance,
        notification: { outcome: 'QUEUED_AND_DISPATCHED', notificationId: txResult.intentId, dispatchStatus: dispatch.status },
      };
    } catch {
      // dispatchQueuedIntent zaten throw etmez; bu guard salt savunmadır. Intent QUEUED/PENDING kalır.
      return {
        success: true,
        alreadyPosted: false,
        ledgerId: txResult.ledgerId,
        newBalance: txResult.newBalance,
        notification: { outcome: 'QUEUED', notificationId: txResult.intentId },
      };
    }
  }

  /// <remarks>
  /// Cagrildigi yerler:
  /// - ExpenseRequestService.reversePaymentInTransaction() (onaylanan duzeltme) -> tx-ici expense_payment reversal debit; journal suppress korunur.
  /// </remarks>
  async reverseExpensePaymentCreditInTransaction(
    tx: Prisma.TransactionClient,
    tenantId: string,
    caseId: string,
    input: ReverseExpensePaymentBalanceLedgerInput,
    userId: string,
  ): Promise<ReverseExpensePaymentBalanceLedgerResult> {
    const amount = new Prisma.Decimal(input.amount as Prisma.Decimal.Value);
    if (amount.lte(0)) {
      throw new BadRequestException('ExpensePayment reversal ledger amount must be positive.');
    }

    const ledger = await tx.balanceLedger.create({
      data: {
        tenantId,
        caseBalanceId: input.caseBalanceId,
        type: BalanceLedgerType.DEBIT,
        amount: amount.mul(-1),
        currency: input.currency ?? 'TRY',
        source: `expense_payment:${input.expensePaymentId}:reversal`,
        sourceId: input.expensePaymentId,
        description: input.description ?? 'Masraf odeme reversal',
        createdById: userId,
      },
    });

    const updatedBalance = await tx.caseBalance.update({
      where: { id: input.caseBalanceId },
      data: {
        balance: { decrement: amount },
      },
    });

    const journalDraft = this.buildBalanceLedgerJournalDraft(tenantId, caseId, ledger as JournalableBalanceLedgerRow);
    if (journalDraft) {
      await this.writeBalanceLedgerJournal(tx, journalDraft);
    }

    return { ledgerId: ledger.id, newBalance: Number(updatedBalance.balance) };
  }
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CaseBalanceService.credit() → CREDIT BalanceLedger journal draft üretimi
  /// - CaseBalanceService.debit() → DEBIT BalanceLedger journal draft üretimi
  /// </remarks>
  private buildBalanceLedgerJournalDraft(
    tenantId: string,
    caseId: string,
    ledger: JournalableBalanceLedgerRow,
  ): ValidatedJournalEntryDraft | null {
    if (ledger.type !== BalanceLedgerType.CREDIT && ledger.type !== BalanceLedgerType.DEBIT) {
      return null;
    }

    if (this.isSuppressedBalanceLedgerJournalSource(ledger.source, ledger.sourceId)) {
      return null;
    }

    const createdAt = ledger.createdAt instanceof Date ? ledger.createdAt : new Date(ledger.createdAt);
    const createdAtIso = createdAt.toISOString();
    const payload = {
      amount: this.positiveJournalAmount(ledger.amount),
      caseId,
      balanceLedgerId: ledger.id,
      ledgerType: ledger.type,
      source: ledger.source,
      sourceId: ledger.sourceId,
      isIncrease: ledger.type === BalanceLedgerType.CREDIT,
    } satisfies BalanceLedgerJournalSource['payload'];

    const sourceVersion = `${createdAtIso}:${ledger.id}`;
    const source: BalanceLedgerJournalSource = {
      tenantId,
      sourceType: 'BALANCE_LEDGER',
      sourceId: ledger.id,
      sourceVersion,
      sourceAction: 'posted',
      occurredAt: createdAtIso,
      effectiveDate: createdAtIso.slice(0, 10),
      actorId: ledger.createdById,
      currency: ledger.currency,
      sourceHash: createCanonicalSourceHash({
        tenantId,
        sourceType: 'BALANCE_LEDGER',
        sourceId: ledger.id,
        sourceAction: 'posted',
        sourceVersion,
        occurredAt: createdAtIso,
        effectiveDate: createdAtIso.slice(0, 10),
        actorId: ledger.createdById,
        currency: ledger.currency,
        payload,
      }),
      metadata: {
        sourceName: 'balance-ledger',
      },
      payload,
    };

    const built = buildAccountingJournal(source);
    if (!built.ok) {
      throw new ConflictException(`BalanceLedger journal mapping failed: ${built.errors.map((error) => error.code).join(', ')}`);
    }

    const validated = validateJournalDraft(built.draft);
    if (!validated.ok) {
      throw new ConflictException(`BalanceLedger journal validation failed: ${validated.errors.map((error) => error.code).join(', ')}`);
    }

    return validated.draft;
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CaseBalanceService.credit() → tx-içi direct CREDIT BalanceLedger journal write
  /// - CaseBalanceService.debit() → tx-içi direct DEBIT BalanceLedger journal write
  /// </remarks>
  private async writeBalanceLedgerJournal(tx: Prisma.TransactionClient, draft: ValidatedJournalEntryDraft): Promise<void> {
    const journalWrite = await this.journalWriter.write({ draft }, tx);
    if (!journalWrite.ok) {
      throw new ConflictException(`BalanceLedger journal write failed: ${journalWrite.errors.map((error) => error.code).join(', ')}`);
    }
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CaseBalanceService.buildBalanceLedgerJournalDraft() → canonical live source kaynaklı BalanceLedger journal suppress kontrolü
  /// </remarks>
  private isSuppressedBalanceLedgerJournalSource(source: string | null | undefined, sourceId: string | null | undefined): boolean {
    return (
      this.isDispositionLineBalanceLedgerSource(source, sourceId) ||
      this.isExpensePaymentBalanceLedgerSource(source, sourceId)
    );
  }

  private isDispositionLineBalanceLedgerSource(source: string | null | undefined, sourceId: string | null | undefined): boolean {
    return this.parseDispositionLineSource(source) !== null || this.parseDispositionLineSource(sourceId) !== null || source === 'disposition_line';
  }

  private isExpensePaymentBalanceLedgerSource(source: string | null | undefined, sourceId: string | null | undefined): boolean {
    return this.parseExpensePaymentSource(source) !== null || this.parseExpensePaymentSource(sourceId) !== null || source === 'expense_payment';
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CaseBalanceService.isDispositionLineBalanceLedgerSource() → disposition_line source format parse
  /// </remarks>
  private parseDispositionLineSource(value: string | null | undefined): string | null {
    if (!value) return null;
    const prefix = 'disposition_line:';
    return value.startsWith(prefix) ? value.slice(prefix.length) : null;
  }

  private parseExpensePaymentSource(value: string | null | undefined): string | null {
    if (!value) return null;
    const prefix = 'expense_payment:';
    return value.startsWith(prefix) ? value.slice(prefix.length) : null;
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CaseBalanceService.buildBalanceLedgerJournalDraft() → journal amount normalize
  /// </remarks>
  private positiveJournalAmount(amount: Prisma.Decimal | number | string): string {
    const decimal = new Prisma.Decimal(amount as Prisma.Decimal.Value);
    return decimal.lt(0) ? decimal.mul(-1).toString() : decimal.toString();
  }

  /**
   * Manuel düzeltme (üretimde çağıranı yok). K2-A: elle yazımla aynı müvekkil kuralı.
   */
  async adjust(tenantId: string, caseId: string, amount: number, reason: string, userId: string, clientId?: string) {
    const balance = await this.getOrCreateBalance(tenantId, caseId);

    const result = await this.prisma.$transaction(async (tx) => {
      const owner = await resolveWriteOwner(tx, { tenantId, caseId, caseBalanceId: balance.id }, clientId);
      const ledger = await tx.balanceLedger.create({
        data: {
          tenantId,
          caseBalanceId: balance.id,
          type: BalanceLedgerType.ADJUST,
          amount,
          source: 'manual_adjust',
          description: reason,
          createdById: userId,
        },
      });
      await recordWriteOwner(tx, { tenantId, balanceLedgerId: ledger.id, userId, owner });

      const updatedBalance = await tx.caseBalance.update({
        where: { id: balance.id },
        data: {
          balance: { increment: amount },
        },
      });

      return { balance: updatedBalance, ledger };
    });

    return {
      success: true,
      newBalance: Number(result.balance.balance),
      ledgerId: result.ledger.id,
    };
  }

  /**
   * Düşük bakiye eşiğini güncelle
   */
  async setLowThreshold(tenantId: string, caseId: string, threshold: number) {
    const balance = await this.getOrCreateBalance(tenantId, caseId);

    return this.prisma.caseBalance.update({
      where: { id: balance.id },
      data: { lowThreshold: threshold },
    });
  }
}
