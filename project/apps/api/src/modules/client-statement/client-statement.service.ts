import { requireCalendarDay } from '../../common/calendar-day-input';
import * as f03 from '../../common/f03-read-fields';
import { HELD_DELIVERY, HELD_DELIVERY_REASONS } from './client-statement-delivery-ledger.contract';
import { Injectable, NotFoundException, BadRequestException, ConflictException, Logger, Optional } from '@nestjs/common';
import { IntegrationErrorReporter } from '@/modules/error-log/integration-error-reporter';
import { reportCronJobFailure } from '../../common/cron-failure-reporting';
import { resolveMonthlyStatementSkipTasks, type MonthlyStatementSkipResolution } from './client-statement-monthly-skip-trace';
import { identifyMonthlyStatementPeriod } from './client-statement-monthly-period';
import { PrismaService } from '@/prisma/prisma.service';
import {
  Prisma,
  BalanceLedgerType,
  ClientStatementStatus,
  ClientStatementLineType,
  CollectionDispositionLineType,
  ClaimItemType,
} from '@prisma/client';
import { AuditService } from '@/modules/audit/audit.service';
import {
  CreateClientStatementDto,
  CreateClientLevelStatementDto,
  SupersedeClientStatementDto,
} from './dto/client-statement.dto';
import { CaseBalanceService, type CaseBalanceResult } from '../interest-engine/orchestration/case-balance.service';
import { findExpenseCatalogEntry } from '../expense-request/expense-item-catalog';
import { listPayoutRefunds, sumPayoutRefunds } from '../accounting-journal/client-payout-refund-lines';
import { completedExpensePaymentReversalWhere } from '../expense-request/expense-payment-reversal-completed';
import { EMPTY_PERIOD_REFUSAL } from './client-statement-native.contract';
import { COLLECTION_SPLIT_CREATE_REFUSAL, statementSplitVerified, UNLEDGERED_COLLECTION_CREATE_REFUSAL, type StatementSplitScope } from './client-statement-collection-split';
import { hasUnledgeredCollection } from '../interest-engine/orchestration/unledgered-collections';
import { caseAllocationVerified, countedCollections, type CollectionSplit } from '../interest-engine/orchestration/collection-split-check';
import { classifyClaimItemType } from '../interest-engine/classification/claim-item-classifier';
import { isConvertedToTry } from '../interest-engine/orchestration/fx-claim-conversion';
import { lockCaseOwnership, resolveCaseStatementLedgerIds, soleClientCaseIds } from './client-statement-case-ownership';
import { formatDateTrIstanbul } from './client-statement-pdf.document';
import {
  projectAccruedInterest,
  projectCollectedInterestShares,
  type CollectedInterestShare,
} from './client-statement-interest-projection';
import {
  CLIENT_STATEMENT_SUPPORTED_CURRENCY,
  assertClientStatementCurrencySupported,
  assessClientStatementCurrencies,
  type ClientStatementCurrencyObservation,
  type ClientStatementCurrencySource,
} from './client-statement-currency-guard';

const ZERO = new Prisma.Decimal(0);
const STATEMENT_CURRENCY = CLIENT_STATEMENT_SUPPORTED_CURRENCY;
/** Üretim kuralı: 2 = hareketler sahibine göre (18-A, K2-A) + ortak dosyada toplam faiz yok (K1-B). Boş = daha eski kural (K3-A listesi). */
export const CLIENT_STATEMENT_RULE_VERSION = 2;
const INTEREST_CLAIM_ITEM_TYPES = [
  ClaimItemType.INTEREST,
  ClaimItemType.PRE_INTEREST,
  ClaimItemType.POST_INTEREST,
] as const;
/** Müvekkilin iade ettiği ödemenin satırı; adı kaynağından yazılır (yeni satır türü eklenmez). */
const PAYOUT_REFUND_LINE = { lineType: ClientStatementLineType.ADJUST, refType: 'ClientPayoutRefund', note: 'Müvekkil ödemeyi iade etti' } as const;
/** Faz B: client-level ekstre kapsamı (müvekkilin alacaklı olduğu dosyalar). */
const ELIGIBLE_ROLES = ['ALACAKLI', 'ORTAK_ALACAKLI'];

/** Hesaplanmış tek satır (DB'ye yazılmadan önce). */
export interface LineDraft {
  lineDate: Date;
  lineType: ClientStatementLineType;
  refType: string;
  refId: string;
  // Faz B-0: satırın geldiği dosya. case-level ekstrede null (parent caseId verir); client-level
  // ekstrede ZORUNLU doldurulur (parent caseId=null → satır hangi dosyadan geldiğini taşımalı).
  caseId: string | null;
  caseClientId: string | null; // M2: proceeds satırının alacaklı atfı (BalanceLedger/ExpenseRequest'te null)
  debit: Prisma.Decimal;
  credit: Prisma.Decimal;
  runningBalance: Prisma.Decimal;
  interestAmount?: Prisma.Decimal | null;
  sourceLedgerAllocationId?: string | null;
  sourceDispositionLineId?: string | null;
  note: string | null;
}

interface StatementSnapshot {
  opening: Prisma.Decimal;
  closing: Prisma.Decimal;
  lines: LineDraft[];
  /** Dosya ekstresi: toplamanın dayandığı avans satırları (`resolveCaseStatementLedgerIds`; null = hepsi). Genel ekstrede yoktur. */
  ownedLedgerIds?: string[] | null;
}

/**
 * Müvekkil Ekstresi servisi (PR-3).
 *
 * Ekstre = IMMUTABLE finansal belge snapshot'ı. Üretildiği anki durumu DONDURUR;
 * eski ekstre ASLA değişmez. Düzeltme = yeni statement + supersededById.
 *
 * İLKELER:
 * - Case-level sunum mevcut kaynak etkilerini toplar; yeni bakiye/SoT otoritesi üretmez. Yalnız belgenin müvekkiline
 *   bağlanabilen hareketler girer; sahibi belirlenemeyen hareket bakiyeyi etkiliyorsa üretim 409 ile durur (Y-77, karar 18-A).
 *   Devir aynı parasal kaynakları ve işaretleri taşır; ExpenseRequest BİLGİ(0) kalır.
 *   Avans offseti BalanceLedger'da olduğundan ikinci kez sayılmaz.
 * - Collection/TBK100 DAHİL DEĞİL. Tutar Decimal(15,2) (finans hattıyla aynı).
 * - Satır/başlık içeriği update edilmez; servis update/delete + PATCH/PUT/DELETE route SUNMAZ.
 * - Multitenant: tüm okuma/yazma tenantId ile filtrelenir; kaynaklar yalnız aynı tenant+case.
 */
@Injectable()
export class ClientStatementService {
  private readonly logger = new Logger(ClientStatementService.name);

  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
    private caseBalance: CaseBalanceService,
    @Optional() private readonly errorReporter?: IntegrationErrorReporter,
  ) {}

  /**
   * Yeni ekstre üret (ACTIVE snapshot).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientStatementController.create() → POST /client-statements/case/:caseId
   * </remarks>
   */
  async create(tenantId: string, caseId: string, userId: string, dto: CreateClientStatementDto) {
    const { periodStart, periodEnd } = this.parsePeriod(dto.periodStart, dto.periodEnd);
    await this.assertCaseAndClient(tenantId, caseId, dto.clientId);

    const caseClientId = await this.resolveCaseClientId(tenantId, caseId, dto.clientId);
    const collect = () => this.collect(tenantId, caseId, dto.clientId, periodStart, periodEnd, dto.includeRequests ?? true, caseClientId);

    const created = await this.writeStatement({ tenantId, caseId, clientId: dto.clientId, periodEnd }, collect, async (tx, snap, createdAt) => {
      // Q7: PERIOD-scoped tek-ACTIVE guard (tenant+case+client+periodStart+periodEnd). Global tek-ACTIVE
      // DEĞİL → farklı dönemler aynı anda ACTIVE olabilir. @@unique YOK (migration istenmedi); bu yüzden
      // CONCURRENCY için advisory xact lock (ClientPayout deseni): count+create aynı tx'te SERIALIZE olur →
      // iki eşzamanlı istek ikisi de count=0 görüp çift ACTIVE üretemez. Aynı dönem ACTIVE varsa → supersede.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${this.activeLockKey(tenantId, caseId, dto.clientId, periodStart, periodEnd)}))`;

      const activeCount = await tx.clientStatement.count({
        where: {
          tenantId,
          caseId,
          clientId: dto.clientId,
          periodStart,
          periodEnd,
          status: ClientStatementStatus.ACTIVE,
        },
      });
      if (activeCount > 0) {
        throw new ConflictException('Bu dönem için aktif ekstre zaten var. Yenilemek için Supersede kullanın.');
      }

      const fresh = await this.persist(tx, {
        tenantId,
        caseId,
        clientId: dto.clientId,
        periodStart,
        periodEnd,
        opening: snap.opening,
        closing: snap.closing,
        note: dto.note ?? null,
        userId,
        createdAt,
      }, snap.lines);

      // Q5: mutation audit (aynı tx; logInTransaction hata yutmaz → audit yazılamazsa create rollback).
      await this.audit.logInTransaction(tx, {
        tenantId,
        action: 'CLIENT_STATEMENT_GENERATED',
        entityType: 'ClientStatement',
        entityId: fresh.id,
        userId,
        description: `Müvekkil ekstresi oluşturuldu (${periodStart.toISOString().slice(0, 10)} – ${periodEnd.toISOString().slice(0, 10)})`,
        metadata: {
          caseId,
          clientId: dto.clientId,
          periodStart: periodStart.toISOString(),
          periodEnd: periodEnd.toISOString(),
          closingBalance: snap.closing.toString(),
          lineCount: snap.lines.length,
        },
      });

      return fresh;
    });

    const result = await this.findOne(tenantId, created.id);
    return result;
  }

  /**
   * Faz B — CLIENT-LEVEL (genel) ekstre üret (caseId=null). Müvekkilin TÜM eligible dosyalarındaki
   * YALNIZ CLIENT_SPECIFIC hareketlerinden snapshot. CASE_CONTEXT (borçlu tahsilatı/dosya-avans) GİRMEZ
   * (dosya geneli, müvekkile atfedilmez). runningBalance = "Ekstre Net Bakiyesi" (müvekkile özgü net).
   *
   * Mail YOK (caseId=null → case-bazlı "ekstre hazır" tetiklenmez). case-level create() AYNEN korunur.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientStatementController.createClientLevel() → POST /client-statements/client/:clientId
   * </remarks>
   */
  async createClientLevel(tenantId: string, clientId: string, userId: string, dto: CreateClientLevelStatementDto) {
    const { periodStart, periodEnd } = this.parsePeriod(dto.periodStart, dto.periodEnd);
    await this.assertClient(tenantId, clientId);
    const snap = await this.collectClientLevel(tenantId, clientId, periodStart, periodEnd);

    const created = await this.prisma.$transaction(async (tx) => {
      // Period-scoped tek-ACTIVE guard — CLIENT-LEVEL scope (caseId=null). Advisory lock AYRI namespace
      // (activeLockKey null→'__CLIENT__') → case-level kilitle çakışmaz. count where caseId:null → Prisma IS NULL.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${this.activeLockKey(tenantId, null, clientId, periodStart, periodEnd)}))`;

      const activeCount = await tx.clientStatement.count({
        where: {
          tenantId,
          clientId,
          caseId: null,
          periodStart,
          periodEnd,
          status: ClientStatementStatus.ACTIVE,
        },
      });
      if (activeCount > 0) {
        throw new ConflictException('Bu dönem için aktif genel (client-level) ekstre zaten var. Yenilemek için Supersede kullanın.');
      }

      const fresh = await this.persist(tx, {
        tenantId,
        caseId: null,
        clientId,
        periodStart,
        periodEnd,
        opening: snap.opening,
        closing: snap.closing,
        note: dto.note ?? null,
        userId,
      }, snap.lines);

      await this.audit.logInTransaction(tx, {
        tenantId,
        action: 'CLIENT_STATEMENT_GENERATED',
        entityType: 'ClientStatement',
        entityId: fresh.id,
        userId,
        description: `Müvekkil GENEL ekstresi oluşturuldu (client-level; ${periodStart.toISOString().slice(0, 10)} – ${periodEnd.toISOString().slice(0, 10)})`,
        metadata: {
          scope: 'CLIENT_LEVEL',
          currencySkipResolutionEligible: true,
          clientId,
          caseId: null,
          periodStart: periodStart.toISOString(),
          periodEnd: periodEnd.toISOString(),
          closingBalance: snap.closing.toString(),
          lineCount: snap.lines.length,
        },
      });

      return fresh;
    });

    if (identifyMonthlyStatementPeriod(periodStart, periodEnd)) await this.resolveCurrencySkipTasks(tenantId, created.id);
    return this.findOne(tenantId, created.id);
  }

  /**
   * Eskisini SUPERSEDED yap, aynı case+client için yeni ACTIVE ekstre üret (tek transaction).
   * Eski ekstrenin içeriği DEĞİŞMEZ — yalnız status/supersededById/supersededAt damgalanır.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientStatementController.supersede() → POST /client-statements/:id/supersede
   * - ClientStatementMonthlyDeliveryService.renewBeforeFirstDelivery() → aylık koşu (`beforeWrite`: dönem teslimi başlamamış olmalı)
   * </remarks>
   */
  async supersede(tenantId: string, id: string, userId: string, dto: SupersedeClientStatementDto, beforeWrite?: (tx: Prisma.TransactionClient) => Promise<void>) {
    const old = await this.findOwned(tenantId, id);
    if (old.status !== ClientStatementStatus.ACTIVE) {
      throw new BadRequestException(`Yalnız ACTIVE ekstre supersede edilebilir (durum: ${old.status})`);
    }
    const { periodStart, periodEnd } = this.parsePeriod(dto.periodStart, dto.periodEnd);
    // Faz B: old.caseId=null → client-level yenileme (collectClientLevel); aksi halde case-level (mevcut).
    const collect = async () =>
      old.caseId === null
        ? this.collectClientLevel(tenantId, old.clientId, periodStart, periodEnd)
        : this.collect(
            tenantId,
            old.caseId,
            old.clientId,
            periodStart,
            periodEnd,
            dto.includeRequests ?? true,
            await this.resolveCaseClientId(tenantId, old.caseId, old.clientId),
          );

    const created = await this.writeStatement({ tenantId, caseId: old.caseId, clientId: old.clientId, periodEnd }, collect, async (tx, snap, createdAt) => {
      await beforeWrite?.(tx);
      // Q7: yeni dönem, supersede edilen DIŞINDA bir ACTIVE ile çakışmamalı (period-scoped tek-ACTIVE).
      // Concurrency: create() ile AYNI advisory lock anahtarı (tenant+case+client+period) → eşzamanlı
      // create/supersede serialize olur (count+yazma aynı tx). Dönem korunuyorsa tek ACTIVE = old →
      // id:{not:old.id} ile elenir, çakışma yok.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${this.activeLockKey(tenantId, old.caseId, old.clientId, periodStart, periodEnd)}))`;

      const activeCount = await tx.clientStatement.count({
        where: {
          tenantId,
          caseId: old.caseId,
          clientId: old.clientId,
          periodStart,
          periodEnd,
          status: ClientStatementStatus.ACTIVE,
          id: { not: old.id },
        },
      });
      if (activeCount > 0) {
        throw new ConflictException('Bu dönem için başka bir aktif ekstre var; önce onu yenileyin/void edin.');
      }

      const fresh = await this.persist(tx, {
        tenantId,
        caseId: old.caseId,
        clientId: old.clientId,
        periodStart,
        periodEnd,
        opening: snap.opening,
        closing: snap.closing,
        note: dto.note ?? null,
        userId,
        createdAt,
      }, snap.lines);

      await tx.clientStatement.update({
        where: { id: old.id, tenantId, status: ClientStatementStatus.ACTIVE },
        data: {
          status: ClientStatementStatus.SUPERSEDED,
          supersededById: fresh.id,
          supersededAt: new Date(),
        },
      }).catch((error: unknown) => {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
          throw new ConflictException('Ekstre başka bir işlem tarafından değiştirildi. Kaydı yenileyin.');
        }
        throw error;
      });

      // Q5: supersede audit (aynı tx). Yalnız verilen old.id SUPERSEDED olur; entityId=old.id.
      await this.audit.logInTransaction(tx, {
        tenantId,
        action: 'CLIENT_STATEMENT_SUPERSEDED',
        entityType: 'ClientStatement',
        entityId: old.id,
        userId,
        description: `Müvekkil ekstresi yenilendi (eski: ${old.id} → yeni: ${fresh.id})`,
        metadata: {
          oldStatementId: old.id,
          newStatementId: fresh.id,
          currencySkipResolutionEligible: old.caseId === null,
          supersededById: fresh.id, // geriye-uyum (eski alan adı)
          periodStart: periodStart.toISOString(),
          periodEnd: periodEnd.toISOString(),
        },
      });

      return fresh;
    });

    if (old.caseId === null && identifyMonthlyStatementPeriod(periodStart, periodEnd)) await this.resolveCurrencySkipTasks(tenantId, created.id);
    return this.findOne(tenantId, created.id);
  }

  /**
   * Toplama ile yazım arasında kesinleşen sahip ataması / düzeltmesi bayat ekstre bırakmaz (K3-A). Dosya ekstresinde yazım işlemi
   * önce dosyanın sahiplik kilidini alır, sahipliği yeniden okur; toplananla aynı değilse hiçbir şey yazmadan yeniden toplar.
   * Kilitten sonra gelen atama ekstreden sonraki tarihi taşır ve ekstre etkilenen listesinde görünür. Genel ekstre avans defteri
   * okumaz, kilit almaz. Toplama işlemin dışında kalır (uzun faiz hesabı kilit ve bağlantı tutmaz).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientStatementService.create() / supersede()
   * </remarks>
   */
  private async writeStatement<T>(
    scope: { tenantId: string; caseId: string | null; clientId: string; periodEnd: Date },
    collect: () => Promise<StatementSnapshot>,
    write: (tx: Prisma.TransactionClient, snap: StatementSnapshot, createdAt?: Date) => Promise<T>,
  ): Promise<T> {
    const { caseId, ...rest } = scope;
    const key = (ids: string[] | null | undefined) => (ids ? [...ids].sort().join('|') : null);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const snap = await collect();
      if (!caseId) return this.prisma.$transaction((tx) => write(tx, snap));
      const done = await this.prisma.$transaction(async (tx) => {
        const createdAt = await lockCaseOwnership(tx, scope.tenantId, caseId);
        const balance = await tx.caseBalance.findFirst({ where: { caseId, tenantId: scope.tenantId }, select: { id: true } });
        const current = await resolveCaseStatementLedgerIds(tx, { ...rest, caseId, caseBalanceId: balance?.id ?? null });
        return key(current) === key(snap.ownedLedgerIds) ? { value: await write(tx, snap, createdAt) } : null;
      });
      if (done) return done.value;
    }
    throw new ConflictException({
      code: 'CLIENT_STATEMENT_SOURCE_CHANGED',
      message: 'Ekstre hazırlanırken dosyadaki avans hareketlerinin müvekkil kaydı değişti; ekstre oluşturulmadı. Lütfen yeniden deneyin.',
    });
  }

  /** Post-commit repair is separately visible and never regenerates/resends a committed statement. */
  async resolveCurrencySkipTasks(tenantId: string, statementId: string): Promise<MonthlyStatementSkipResolution> {
    try {
      return await resolveMonthlyStatementSkipTasks(this.prisma, tenantId, statementId);
    } catch {
      this.logger.error('STATEMENT_SKIP_RESOLUTION_FAILED: statement preserved; task resolution requires retry');
      if (this.errorReporter) reportCronJobFailure(this.errorReporter, 'client-statement.monthlyDelivery', new Error('STATEMENT_SKIP_RESOLUTION_FAILED'), {
        tenantId, reasonCode: 'STATEMENT_SKIP_RESOLUTION_FAILED', metadata: { statementId },
      });
      return { outcome: 'FAILED', completed: 0 };
    }
  }

  /**
   * Geçersiz işaretle (ACTIVE → VOID). İçerik değişmez; yalnız lifecycle damgası.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientStatementController.void() → POST /client-statements/:id/void
   * </remarks>
   */
  async void(tenantId: string, id: string, userId: string, note?: string) {
    const existing = await this.findOwned(tenantId, id);
    if (existing.status !== ClientStatementStatus.ACTIVE) {
      throw new BadRequestException(`Yalnız ACTIVE ekstre void edilebilir (durum: ${existing.status})`);
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.clientStatement.update({
        where: { id, tenantId, status: ClientStatementStatus.ACTIVE },
        data: {
          status: ClientStatementStatus.VOID,
          voidedAt: new Date(),
          voidedById: userId,
          voidNote: note ?? null,
        },
      }).catch((error: unknown) => {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
          throw new ConflictException('Ekstre başka bir işlem tarafından değiştirildi. Kaydı yenileyin.');
        }
        throw error;
      });
      // Q5: void audit (aynı tx; hata yutmaz).
      await this.audit.logInTransaction(tx, {
        tenantId,
        action: 'CLIENT_STATEMENT_VOIDED',
        entityType: 'ClientStatement',
        entityId: id,
        userId,
        description: 'Müvekkil ekstresi geçersiz kılındı (VOID)',
        metadata: { note: note ?? null },
      });
    });
    return this.findOne(tenantId, id);
  }

  /**
   * Dosya bazlı liste (default: ACTIVE).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientStatementController.listByCase() → GET /client-statements/case/:caseId?status=
   * </remarks>
   */
  async listByCase(tenantId: string, caseId: string, status?: ClientStatementStatus) {
    return this.prisma.clientStatement.findMany({
      ...(f03.limited ? { select: f03.clientStatement } : {}),
      where: { tenantId, caseId, status: status ?? ClientStatementStatus.ACTIVE },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Faz B — CLIENT-LEVEL (genel) ekstre listesi (caseId=null; default ACTIVE). case-level ekstreleri
   * DÖNDÜRMEZ (caseId:null filtresi). listByCase ile karşılıklı dışlayıcı.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientStatementController.listByClient() → GET /client-statements/client/:clientId?status=
   * </remarks>
   */
  async listByClient(tenantId: string, clientId: string, status?: ClientStatementStatus) {
    const statements = await this.prisma.clientStatement.findMany({
      ...(f03.limited ? { select: f03.clientStatement } : {}),
      where: { tenantId, clientId, caseId: null, status: status ?? ClientStatementStatus.ACTIVE },
      orderBy: { createdAt: 'desc' },
    });
    // F03 kısıtlı profilin teslim defterinde okuma hakkı yok; liste eskisi gibi açılır, onay işareti yazılmaz
    if (f03.limited) return statements;
    // S34 (A): hiç gönderilmemiş, avukat onayı bekleyen aylık ekstre listede işaretlenir; yönetici olmayan yetkili avukat da buradan onaylar.
    const held = await this.prisma.clientStatementDeliveryLedger?.findMany({
      where: { tenantId, clientId, ...HELD_DELIVERY, lastError: { in: HELD_DELIVERY_REASONS }, statementId: { in: statements.map(({ id }) => id) } }, select: { statementId: true },
    });
    const awaiting = new Set(held?.map(({ statementId }) => statementId));
    return statements.map((statement) => (awaiting.has(statement.id) ? { ...statement, awaitingApproval: true } : statement));
  }

  /**
   * Tek ekstre + satırlar.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientStatementController.findOne() → GET /client-statements/:id
   * - ClientStatementService.create/supersede/void() → üretim sonrası dönüş
   * </remarks>
   */
  async findOne(tenantId: string, id: string) {
    const args = {
      where: { id, tenantId },
    } satisfies import('@prisma/client').Prisma.ClientStatementFindFirstArgs;
    const record = await (f03.limited
      ? this.prisma.clientStatement.findFirst({ ...args, select: f03.statementDetail })
      : this.prisma.clientStatement.findFirst({ ...args, include: { lines: { orderBy: f03.statementLineOrder } } }));
    if (!record) throw new NotFoundException('Ekstre bulunamadı');
    return record;
  }

  // ==================== iç yardımcılar ====================

  private parsePeriod(startStr: string, endStr: string) {
    requireCalendarDay(startStr);
    requireCalendarDay(endStr);
    const periodStart = new Date(startStr);
    const periodEnd = new Date(endStr);
    if (periodStart.getTime() > periodEnd.getTime()) {
      throw new BadRequestException('periodStart, periodEnd’ten sonra olamaz');
    }
    return { periodStart, periodEnd };
  }

  /**
   * Period-scoped tek-ACTIVE advisory-lock anahtarı. create() ve supersede() AYNI anahtarı kullanır →
   * aynı tenant+case+client+dönem için eşzamanlı istekler tx süresince serialize olur (çift ACTIVE engellenir).
   */
  private activeLockKey(tenantId: string, caseId: string | null, clientId: string, periodStart: Date, periodEnd: Date): string {
    // Faz B: client-level (caseId=null) için AYRI namespace ('__CLIENT__') → case-level kilitle çakışmaz,
    // ama aynı client+dönem için eşzamanlı client-level istekler YİNE serialize olur. Sentinel cuid ile çakışmaz.
    return `client-statement:${tenantId}:${caseId ?? '__CLIENT__'}:${clientId}:${periodStart.toISOString()}:${periodEnd.toISOString()}`;
  }

  private async assertCaseAndClient(tenantId: string, caseId: string, clientId: string) {
    const caseItem = await this.prisma.case.findFirst({ where: { id: caseId, tenantId }, select: { id: true } });
    if (!caseItem) throw new NotFoundException('Takip bulunamadı');
    const client = await this.prisma.client.findFirst({ where: { id: clientId, tenantId }, select: { id: true } });
    if (!client) throw new NotFoundException('Müvekkil bulunamadı');
  }

  /**
   * YR-4b: dönemde müvekkile pay ayrılmış bir tahsilatın anapara / faiz ayrımı doğrulanamıyorsa ekstre üretilmez (hiçbir kayıt yazılmaz).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - collect(), collectClientLevel(), collectNativeClientLevel() → üretim ve yenileme
   * </remarks>
   */
  private async assertCollectionSplit(reader: Prisma.TransactionClient, scope: StatementSplitScope): Promise<void> {
    if (!(await statementSplitVerified(reader, this.caseBalance, scope))) throw new ConflictException(COLLECTION_SPLIT_CREATE_REFUSAL);
  }

  /**
   * Soru 50-A: ekstrenin dosyalarından birinde dönem sonuna kadar mahsup kaydı olmayan eski tahsilat varsa ekstre üretilmez (kayıt yazılmaz).
   *
   * <remarks>Çağrıldığı yerler: collect(), collectClientLevel(), collectNativeClientLevel() → üretim ve yenileme</remarks>
   */
  private async assertNoUnledgeredCollection(reader: Prisma.TransactionClient, tenantId: string, caseIds: readonly string[], periodEnd: Date): Promise<void> {
    if (await hasUnledgeredCollection(reader, { tenantId, caseIds }, periodEnd.toISOString().slice(0, 10))) throw new ConflictException(UNLEDGERED_COLLECTION_CREATE_REFUSAL);
  }

  /**
   * YR-4b: üretilmiş belge dışa aktarılmadan / gönderilmeden önce aynı ölçüm. Yalnız okur; belge ve teslim kaydı değişmez.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientStatementNativeService.download(), ClientStatementNativeMonthlyService.deliver() → para birimi başına belge
   * - ClientStatementMonthlyDeliveryService.deliverStatement() → genel ekstre
   * - ClientStatementReviewService.list() → yenilenmesi gerekebilecek ekstreler
   * </remarks>
   */
  collectionSplitVerified(scope: StatementSplitScope, reader: Prisma.TransactionClient = this.prisma, measured?: Map<string, CollectionSplit>): Promise<boolean> {
    return statementSplitVerified(reader, this.caseBalance, scope, measured);
  }

  /** Faz B — client-level ekstre: yalnız müvekkil var mı (tenant içi). caseId yok. */
  private async assertClient(tenantId: string, clientId: string) {
    const client = await this.prisma.client.findFirst({ where: { id: clientId, tenantId }, select: { id: true } });
    if (!client) throw new NotFoundException('Müvekkil bulunamadı');
  }

  /** Called only by ClientStatementNativeService inside its repeatable-read generation transaction.
   * Source queries/signs and canonical interest projections are shared with E1; currencies are never added together. */
  async collectNativeClientLevel(reader: Prisma.TransactionClient, tenantId: string, clientId: string, periodStart: Date, periodEnd: Date) {
    const links = await reader.caseClient.findMany({ where: { clientId, role: { in: ELIGIBLE_ROLES }, client: { tenantId }, case: { tenantId } }, select: { id: true, caseId: true } });
    const allLinks = await reader.caseClient.findMany({ where: { clientId, client: { tenantId }, case: { tenantId } }, select: { id: true, caseId: true } });
    if (await reader.caseClient.count({ where: { clientId, client: { tenantId } } }) !== allLinks.length) throw new ConflictException('E2_SOURCE_PARENT_NOT_PROVEN');
    const parents = new Map(allLinks.map(l => [l.id, l.caseId]));
    const sourceCaseIds = [...new Set(allLinks.map(l => l.caseId))].sort();
    const relevantRequests = await reader.expenseRequest.findMany({ where: { tenantId, clientId, OR: [
      { status: { not: 'CANCELLED' }, createdAt: { gte: periodStart, lte: periodEnd } },
      { payments: { some: this.paymentOrReversalUntil(tenantId, periodEnd) } },
    ] }, select: { caseId: true } });
    const payouts = await reader.clientPayout.findMany({ where: { tenantId, caseClientId: { in: links.map(l => l.id) }, status: 'RECORDED', paidAt: { lte: periodEnd } }, select: { caseId: true, caseClientId: true } });
    const dispositions = await reader.collectionDisposition.findMany({ where: { tenantId, status: 'POSTED', manualReversalRequiredAt: null, postedAt: { lte: periodEnd },
      lines: { some: { type: 'CLIENT_PAYABLE', caseClientId: { in: links.map(l => l.id) } } } }, select: { caseId: true, lines: { where: { type: 'CLIENT_PAYABLE', caseClientId: { in: links.map(l => l.id) } }, select: { caseClientId: true } } } });
    const offsets = await reader.clientOffset.findMany({ where: { tenantId, clientId, createdAt: { gte: periodStart, lte: periodEnd } }, select: { payableCaseId: true, expenseCaseId: true, payableCaseClientId: true } });
    if (relevantRequests.some(r => !r.caseId || !sourceCaseIds.includes(r.caseId)) ||
      payouts.some(p => parents.get(p.caseClientId) !== p.caseId) || dispositions.some(d => d.lines.some(l => !l.caseClientId || parents.get(l.caseClientId) !== d.caseId)) ||
      offsets.some(o => parents.get(o.payableCaseClientId) !== o.payableCaseId || !sourceCaseIds.includes(o.expenseCaseId))) {
      throw new ConflictException('E2_SOURCE_PARENT_NOT_PROVEN');
    }
    const observations = await this.readClientLevelSourceCurrencies(tenantId, clientId, links.map(x => x.id), periodStart, periodEnd, reader);
    const currencies = new Set<string>();
    const add = (currency: unknown) => {
      if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) throw new BadRequestException({ code: 'E2_CURRENCY_UNDETERMINED' });
      currencies.add(currency);
    };
    for (const row of observations) if (row.count > 0) add(row.currency);
    await this.assertNoUnledgeredCollection(reader, tenantId, links.map((link) => link.caseId), periodEnd);
    const balances = new Map<string, CaseBalanceResult>();
    // K1-B: ortak dosyanın faizi bu müvekkilin belgesine girmez → hesaplanmaz, para birimi belgesi de açmaz.
    for (const caseId of [...await soleClientCaseIds(reader, tenantId, clientId, links.map(x => x.caseId))].sort()) {
      const balance = await this.caseBalance.computeCaseBalance(tenantId, caseId, periodEnd.toISOString().slice(0, 10), reader);
      balances.set(caseId, balance);
      for (const result of balance.currencyResults) {
        add(result.currency);
        if (!result.result && result.skippedReason !== 'NO_BUCKETS') throw new ConflictException({ code: 'E2_INTEREST_NOT_PROVEN', reason: result.skippedReason });
      }
    }
    if (!currencies.size) throw new BadRequestException(EMPTY_PERIOD_REFUSAL);
    await this.assertCollectionSplit(reader, { tenantId, clientId, caseId: null, periodStart, periodEnd });
    const documents = [];
    for (const currency of [...currencies].sort()) {
      documents.push({ currency, ...await this.collectClientLevel(tenantId, clientId, periodStart, periodEnd, { reader, currency, balances }) });
    }
    return { documents, sourceCaseIds };
  }

  /**
   * Faz B — CLIENT-LEVEL snapshot: müvekkilin TÜM eligible (ALACAKLI/ORTAK_ALACAKLI) dosyalarındaki
   * YALNIZ CLIENT_SPECIFIC hareketleri. CASE_CONTEXT (Collection/BalanceLedger/dosya-geneli) DAHİL DEĞİL.
   * Her satır caseId ZORUNLU (parent.caseId=null). runningBalance = müvekkile özgü NET pozisyon
   * (= Faz A offsettableNetPosition'ın immutable hali). Sign: müvekkile-borç + ; masraf-borcu − .
   *
   * Kaynak/etki (KİLİTLİ — Ulaş):
   *   CLIENT_PAYABLE disposition (POSTED, manualReversalRequiredAt null) → credit + (CASE_COLLECTION_PAYABLE)
   *   ClientPayout (RECORDED)                                            → debit −  (CLIENT_PAYOUT_SENT)
   *   Müvekkilin iade ettiği ödeme (yevmiye; kendi tarihinde)            → credit + (ADJUST*)
   *   ExpenseRequest (≠CANCELLED)                                        → debit −  (EXPENSE_REQUESTED*)
   *   ExpensePayment                                                     → credit + (CLIENT_PAYMENT*)
   *   ExpensePaymentReversal (kesinleşmiş; kendi tarihinde)              → debit −  (ADJUST*)
   *   (*) lineType kategorisi mevcut enum'dan; client-level'da debit/credit ile bakiyeyi OYNATIR
   *       (case-level "0-etki" notu yalnız case-level içindir — yeni enum/migration EKLENMEDİ).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientStatementService.createClientLevel() / supersede() (old.caseId=null dalı)
   * </remarks>
   */
  private async collectClientLevel(
    tenantId: string,
    clientId: string,
    periodStart: Date,
    periodEnd: Date,
    native?: { reader: Prisma.TransactionClient; currency: string; balances: ReadonlyMap<string, CaseBalanceResult> },
  ): Promise<{ opening: Prisma.Decimal; closing: Prisma.Decimal; lines: LineDraft[] }> {
    const db = native?.reader ?? this.prisma;
    const currency = native?.currency;
    // Müvekkilin eligible CaseClient bağları (proceeds/payout scope) + caseId map.
    const ccRows = await db.caseClient.findMany({
      where: { clientId, role: { in: ELIGIBLE_ROLES }, client: { tenantId } },
      select: { id: true, caseId: true },
    });
    const ccIds = ccRows.map((r) => r.id);

    // E1: ekstreye girecek kaynaklar (devir dahil) yalnız TL ise üretim sürer; aksi halde HİÇBİR kayıt yazılmadan reddedilir.
    if (!native) await this.assertClientLevelSourceCurrency(tenantId, clientId, ccIds, periodStart, periodEnd);
    if (!native) await this.assertNoUnledgeredCollection(db, tenantId, ccRows.map((row) => row.caseId), periodEnd);
    if (!native) await this.assertCollectionSplit(db, { tenantId, clientId, caseId: null, periodStart, periodEnd });

    // ── opening = dönem ÖNCESİ net CLIENT_SPECIFIC pozisyon (devir) ──
    let opening = ZERO;
    if (ccIds.length) {
      const payableBefore = await db.collectionDispositionLine.aggregate({
        _sum: { amount: true },
        where: {
          type: CollectionDispositionLineType.CLIENT_PAYABLE,
          caseClientId: { in: ccIds },
          disposition: { tenantId, ...(currency ? { currency } : {}), status: 'POSTED', manualReversalRequiredAt: null, postedAt: { lt: periodStart } },
        },
      });
      opening = opening.plus(payableBefore._sum.amount ?? ZERO);
      const payoutBefore = await db.clientPayout.aggregate({
        _sum: { amount: true },
        where: { tenantId, ...(currency ? { currency } : {}), caseClientId: { in: ccIds }, status: 'RECORDED', paidAt: { lt: periodStart } },
      });
      opening = opening.minus(payoutBefore._sum.amount ?? ZERO)
        .plus(await sumPayoutRefunds(db, { tenantId, ...(currency ? { currency } : {}), caseClientId: { in: ccIds }, postedAt: { lt: periodStart } }));
    }
    // W4 MODEL-1 RATIFIED (owner D2): PENDING ExpenseRequest bilgi/ödeme TALEBİDİR — açılış
    // bakiyesine KATILMAZ (önceki erBefore düşümü kaldırıldı). Bakiye etkisi yalnız POSTED
    // gerçekleşen masraf (EXPENSE_ACTUAL ledger) hareketinden gelir.
    const epBefore = await db.expensePayment.aggregate({
      _sum: { amount: true },
      where: { expenseRequest: { tenantId, clientId, ...(currency ? { currency } : {}) }, paymentDate: { lt: periodStart } },
    });
    opening = opening.plus(epBefore._sum.amount ?? ZERO);
    // Y-55: dönem ÖNCESİNDE kesinleşmiş ödeme ters kaydı devri düşürür (ödeme satırı kalır; ters kayıt kendi dönemine yazılır).
    const reversalScope = { ...completedExpensePaymentReversalWhere(tenantId), expensePayment: { expenseRequest: { tenantId, clientId, ...(currency ? { currency } : {}) } } };
    const reversedBefore = await db.expensePaymentReversal.aggregate({ _sum: { amount: true }, where: { ...reversalScope, completedAt: { lt: periodStart } } });
    opening = opening.minus(reversedBefore._sum.amount ?? ZERO);

    // ── dönem-içi hareketler (yön = effect: net pozisyona katkı) ──
    const items: { date: Date; effect: Prisma.Decimal; draft: Omit<LineDraft, 'runningBalance'> }[] = [];

    if (ccIds.length) {
      const postedDispositions = await db.collectionDisposition.findMany({
        where: {
          tenantId,
          status: 'POSTED',
          ...(currency ? { currency } : {}),
          manualReversalRequiredAt: null,
          postedAt: { gte: periodStart, lte: periodEnd },
          lines: {
            some: {
              type: CollectionDispositionLineType.CLIENT_PAYABLE,
              caseClientId: { in: ccIds },
            },
          },
        },
        select: {
          collectionId: true,
          totalAmount: true,
          currency: true,
          caseId: true,
          postedAt: true,
          lines: { select: { id: true, type: true, amount: true, caseClientId: true }, orderBy: { id: 'asc' } },
        },
        orderBy: { id: 'asc' },
      });
      const interestShares = await this.loadCollectedInterestShares(tenantId, postedDispositions, native?.reader, currency);
      for (const disposition of postedDispositions) {
        if (!disposition.postedAt) continue;
        for (const line of disposition.lines) {
          if (line.type !== CollectionDispositionLineType.CLIENT_PAYABLE || !line.caseClientId || !ccIds.includes(line.caseClientId)) {
            continue;
          }
          const shares = interestShares.get(line.id) ?? [];
          const collectedInterest = shares.reduce((sum, share) => sum.plus(share.amount), ZERO);
          const residualPayable = line.amount.minus(collectedInterest);
          if (residualPayable.gt(0)) {
            items.push({
              date: disposition.postedAt,
              effect: residualPayable,
              draft: {
                lineDate: disposition.postedAt,
                lineType: ClientStatementLineType.CASE_COLLECTION_PAYABLE,
                refType: 'CollectionDispositionLine',
                refId: line.id,
                caseId: disposition.caseId,
                caseClientId: line.caseClientId,
                debit: ZERO,
                credit: residualPayable,
                note: 'Tahsilattan müvekkile ayrılan (faiz dışı pay)',
              },
            });
          }
          for (const share of shares) {
            items.push({
              date: disposition.postedAt,
              effect: share.amount,
              draft: {
                lineDate: disposition.postedAt,
                lineType: ClientStatementLineType.COLLECTED_CLIENT_INTEREST,
                refType: 'CollectionDispositionLine',
                refId: line.id,
                caseId: disposition.caseId,
                caseClientId: line.caseClientId,
                debit: ZERO,
                credit: share.amount,
                interestAmount: share.amount,
                sourceLedgerAllocationId: share.sourceLedgerAllocationId,
                sourceDispositionLineId: share.sourceDispositionLineId,
                note: 'Tahsil edilmiş faiz — gerçek POSTED allocation oranı',
              },
            });
          }
        }
      }

      const payouts = await db.clientPayout.findMany({
        where: { tenantId, ...(currency ? { currency } : {}), caseClientId: { in: ccIds }, status: 'RECORDED', paidAt: { gte: periodStart, lte: periodEnd } },
        select: { id: true, amount: true, paidAt: true, caseId: true, caseClientId: true },
        orderBy: { id: 'asc' },
      });
      for (const p of payouts) {
        items.push({
          date: p.paidAt,
          effect: p.amount.negated(), // müvekkile ödeme → borç azalır −
          draft: {
            lineDate: p.paidAt,
            lineType: ClientStatementLineType.CLIENT_PAYOUT_SENT,
            refType: 'ClientPayout',
            refId: p.id,
            caseId: p.caseId,
            caseClientId: p.caseClientId,
            debit: p.amount,
            credit: ZERO,
            note: 'Müvekkile ödeme',
          },
        });
      }
      const refunds = await listPayoutRefunds(db, { tenantId, ...(currency ? { currency } : {}), caseClientId: { in: ccIds }, postedAt: { gte: periodStart, lte: periodEnd } });
      for (const refund of refunds) {
        items.push({
          date: refund.journalEntry.postedAt,
          effect: refund.amount, // iade edilen ödeme müvekkilin borcunu kapatır +
          draft: { ...PAYOUT_REFUND_LINE, lineDate: refund.journalEntry.postedAt, refId: refund.id, caseId: refund.caseId, caseClientId: refund.caseClientId, debit: ZERO, credit: refund.amount },
        });
      }
    }

    // ExpenseRequest — müvekkilin masraf borcu artar → net pozisyon DÜŞER (debit −).
    const ers = await db.expenseRequest.findMany({
      where: { tenantId, clientId, ...(currency ? { currency } : {}), status: { not: 'CANCELLED' }, createdAt: { gte: periodStart, lte: periodEnd } },
      select: {
        id: true, caseId: true, totalAmount: true, currency: true, status: true, createdAt: true,
        requestItems: { select: { label: true, itemCode: true }, orderBy: { sortOrder: 'asc' } },
      },
      orderBy: { id: 'asc' },
    });
    for (const e of ers) {
      // W4 MODEL-1 (owner D2): talep satırı BİLGİ satırıdır — debit=0/credit=0/effect=0;
      // tutar Borç sütunundan kalktığı için client-safe NOTE içinde tr-TR biçimiyle gösterilir.
      items.push({
        date: e.createdAt,
        effect: ZERO,
        draft: {
          lineDate: e.createdAt,
          lineType: ClientStatementLineType.EXPENSE_REQUESTED,
          refType: 'ExpenseRequest',
          refId: e.id,
          caseId: e.caseId,
          caseClientId: null,
          debit: ZERO,
          credit: ZERO,
          note: this.expenseRequestNote(e.status, e.totalAmount, e.requestItems, currency),
        },
      });
    }

    // ExpensePayment — müvekkilin masraf borcu azalır → net pozisyon ARTAR (credit +).
    const eps = await db.expensePayment.findMany({
      where: { expenseRequest: { tenantId, clientId, ...(currency ? { currency } : {}) }, paymentDate: { gte: periodStart, lte: periodEnd } },
      select: { id: true, amount: true, paymentDate: true, expenseRequest: { select: { caseId: true } } },
      orderBy: { id: 'asc' },
    });
    for (const p of eps) {
      items.push({
        date: p.paymentDate,
        effect: p.amount,
        draft: {
          lineDate: p.paymentDate,
          lineType: ClientStatementLineType.CLIENT_PAYMENT,
          refType: 'ExpensePayment',
          refId: p.id,
          caseId: p.expenseRequest.caseId,
          caseClientId: null,
          debit: ZERO,
          credit: p.amount,
          note: 'Müvekkilden masraf tahsilatı',
        },
      });
    }

    // Y-55: kesinleşmiş ödeme ters kaydı KENDİ tarihinde ayrı borç satırıdır (debit −). Yeni satır türü eklenmez: "Düzeltme kaydı".
    const reversals = await db.expensePaymentReversal.findMany({
      where: { ...reversalScope, completedAt: { gte: periodStart, lte: periodEnd } },
      select: { id: true, amount: true, completedAt: true, expensePayment: { select: { paymentDate: true, expenseRequest: { select: { caseId: true } } } } },
      orderBy: { id: 'asc' },
    });
    for (const r of reversals) {
      if (!r.completedAt) continue;
      items.push({
        date: r.completedAt,
        effect: r.amount.negated(),
        draft: {
          lineDate: r.completedAt,
          lineType: ClientStatementLineType.ADJUST,
          refType: 'ExpensePaymentReversal',
          refId: r.id,
          caseId: r.expensePayment.expenseRequest.caseId,
          caseClientId: null,
          debit: r.amount,
          credit: ZERO,
          note: `Masraf tahsilatı geri alındı (tahsilat tarihi ${formatDateTrIstanbul(r.expensePayment.paymentDate)})`,
        },
      });
    }

    // TM3 Faz C C-1 — ClientOffset (Müvekkil Mahsubu). Her offset İKİ satır (payable + expense bacağı):
    //   APPLY  → payable bacağı debit (net −X) + expense bacağı credit (net +X)  → net delta 0
    //   REVERSAL→ payable bacağı credit (net +X) + expense bacağı debit (net −X)  → net delta 0
    // opening/closing offset'e DUYARSIZ (iki bacak sıfırlanır; dönem öncesi offset de net 0 → opening doğru).
    // Satırlar yalnız GÖRÜNÜRLÜK. Period dahil = ClientOffset.createdAt. Mevcut statement MUTATE EDİLMEZ (yeni snapshot).
    // Bütün kaynaklar kimlik sırasıyla okunur: aynı andaki kayıtlar yeniden üretilen belgede de aynı sırada gelir.
    const offsets = await db.clientOffset.findMany({
      where: { tenantId, clientId, ...(currency ? { currency } : {}), createdAt: { gte: periodStart, lte: periodEnd } },
      select: { id: true, amount: true, kind: true, payableCaseId: true, payableCaseClientId: true, expenseCaseId: true, createdAt: true },
      orderBy: { id: 'asc' },
    });
    for (const o of offsets) {
      const isApply = o.kind === 'APPLY';
      // payable bacağı
      items.push({
        date: o.createdAt,
        effect: isApply ? o.amount.negated() : o.amount,
        draft: {
          lineDate: o.createdAt,
          lineType: isApply ? ClientStatementLineType.CLIENT_OFFSET_PAYABLE_APPLIED : ClientStatementLineType.CLIENT_OFFSET_PAYABLE_REVERSED,
          refType: 'ClientOffset',
          refId: o.id,
          caseId: o.payableCaseId,
          caseClientId: o.payableCaseClientId,
          debit: isApply ? o.amount : ZERO,
          credit: isApply ? ZERO : o.amount,
          note: isApply ? 'Mahsup — alacak bacağı' : 'Mahsup iptali — alacak bacağı',
        },
      });
      // expense bacağı
      items.push({
        date: o.createdAt,
        effect: isApply ? o.amount : o.amount.negated(),
        draft: {
          lineDate: o.createdAt,
          lineType: isApply ? ClientStatementLineType.CLIENT_OFFSET_EXPENSE_APPLIED : ClientStatementLineType.CLIENT_OFFSET_EXPENSE_REVERSED,
          refType: 'ClientOffset',
          refId: o.id,
          caseId: o.expenseCaseId,
          caseClientId: null,
          debit: isApply ? ZERO : o.amount,
          credit: isApply ? o.amount : ZERO,
          note: isApply ? 'Mahsup — masraf bacağı' : 'Mahsup iptali — masraf bacağı',
        },
      });
    }

    items.sort((a, b) => a.date.getTime() - b.date.getTime());
    let running = opening;
    const lines: LineDraft[] = [];
    for (const it of items) {
      running = running.plus(it.effect);
      lines.push({ ...it.draft, runningBalance: running });
    }
    const accruedInterest = await this.loadAccruedInterest(
      tenantId,
      // K1-B: yalnız müvekkilin tek müvekkili olduğu dosyalar (para birimi başına belgede çağıran aynı kümeyi hesaplamıştır).
      native ? [...native.balances.keys()] : [...await soleClientCaseIds(db, tenantId, clientId, ccRows.map((row) => row.caseId))],
      periodEnd,
      native?.reader, currency, native?.balances,
    );
    for (const accrued of accruedInterest) {
      lines.push({
        lineDate: periodEnd,
        lineType: ClientStatementLineType.INFORMATIONAL_ACCRUED_INTEREST,
        refType: 'InterestEngineCaseBalance',
        refId: accrued.caseId,
        caseId: accrued.caseId,
        caseClientId: null,
        debit: ZERO,
        credit: ZERO,
        runningBalance: running,
        interestAmount: accrued.amount,
        sourceLedgerAllocationId: null,
        sourceDispositionLineId: null,
        note: 'Dosya toplamı tahakkuk etmiş ancak tahsil edilmemiş faiz; bilgi amaçlıdır ve müvekkil bakiyesine dahil değildir.',
      });
    }
    return { opening, closing: running, lines };
  }

  /**
   * Snapshot verisini topla: opening (dönem öncesi BalanceLedger toplamı),
   * dönem-içi para hareketleri (BalanceLedger) + bilgi satırları (ExpenseRequest),
   * tarihe göre sıralı runningBalance. Para hareketi işaretli amount ile yürür;
   * bilgi satırı bakiyeyi oynatmaz.
   *
   * Y-77 / 18-A: masraf talebi, avans defteri ve mahsubun masraf bacağı da belgenin müvekkiline süzülür (dağıtım payı ve müvekkile
   * ödeme zaten alacaklıya göre okunuyordu). Para birimi denetimi aynı kümeye bakar. Tahakkuk etmiş faiz satırı dosya toplamı
   * bilgisidir, bakiyeye girmez ve yalnız müvekkil dosyanın tek müvekkiliyse yazılır (K1-B).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientStatementService.create() → Yeni ACTIVE statement snapshot üretimi
   * - ClientStatementService.supersede() → Eski ACTIVE statement yerine yeni snapshot üretimi
   * </remarks>
   */
  private async collect(
    tenantId: string,
    caseId: string,
    clientId: string,
    periodStart: Date,
    periodEnd: Date,
    includeRequests: boolean,
    statementCaseClientId: string | null,
  ): Promise<StatementSnapshot> {
    let opening = ZERO;
    let ledgerRows: { id: string; amount: Prisma.Decimal; type: BalanceLedgerType; description: string | null; source: string | null; createdAt: Date }[] = [];

    const balance = await this.prisma.caseBalance.findFirst({
      where: { caseId, tenantId },
      select: { id: true },
    });
    // Aidiyet ÖNCE: para birimi reddi öteki müvekkilin kaydından doğmamalıdır.
    const ownedLedgerIds = await resolveCaseStatementLedgerIds(this.prisma, { tenantId, caseId, clientId, caseBalanceId: balance?.id ?? null, periodEnd });
    const ledgerOwner: Prisma.BalanceLedgerWhereInput = ownedLedgerIds ? { id: { in: ownedLedgerIds } } : {};
    // E1: ekstreye girecek kaynaklar (devir dahil) yalnız TL ise üretim sürer; aksi halde HİÇBİR kayıt yazılmadan reddedilir.
    await this.assertCaseLevelSourceCurrency(
      tenantId,
      caseId,
      clientId,
      periodStart,
      periodEnd,
      includeRequests,
      statementCaseClientId,
      balance?.id ?? null,
      ledgerOwner,
    );
    await this.assertNoUnledgeredCollection(this.prisma, tenantId, [caseId], periodEnd);
    if (statementCaseClientId) await this.assertCollectionSplit(this.prisma, { tenantId, clientId, caseId, periodStart, periodEnd });

    if (balance) {
      const agg = await this.prisma.balanceLedger.aggregate({
        _sum: { amount: true },
        where: { tenantId, caseBalanceId: balance.id, createdAt: { lt: periodStart }, ...ledgerOwner },
      });
      opening = agg._sum.amount ?? ZERO;
      ledgerRows = await this.prisma.balanceLedger.findMany({
        where: { tenantId, caseBalanceId: balance.id, createdAt: { gte: periodStart, lte: periodEnd }, ...ledgerOwner },
        select: { id: true, amount: true, type: true, description: true, source: true, createdAt: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
    }

    // H-07: devir, dönem içindeki AYNI parasal etkileri taşır. Bilgi satırları ve
    // OFFSET_CLIENT_ADVANCE burada eklenmez (avans zaten BalanceLedger içindedir).
    if (statementCaseClientId) {
      const [proceeds, payouts, refunds, offsets] = await Promise.all([
        this.prisma.collectionDispositionLine.aggregate({
          where: {
            caseClientId: statementCaseClientId,
            type: { in: ['CLIENT_PAYABLE', 'CLIENT_EXPENSE_REIMBURSEMENT'] },
            disposition: { tenantId, caseId, status: 'POSTED', manualReversalRequiredAt: null, postedAt: { lt: periodStart } },
          },
          _sum: { amount: true },
        }),
        this.prisma.clientPayout.aggregate({
          where: { tenantId, caseId, caseClientId: statementCaseClientId, status: 'RECORDED', paidAt: { lt: periodStart } },
          _sum: { amount: true },
        }),
        sumPayoutRefunds(this.prisma, { tenantId, caseId, caseClientId: statementCaseClientId, postedAt: { lt: periodStart } }),
        this.prisma.clientOffset.groupBy({
          by: ['kind'],
          where: { tenantId, payableCaseId: caseId, payableCaseClientId: statementCaseClientId, createdAt: { lt: periodStart } },
          _sum: { amount: true },
        }),
      ]);
      opening = opening.plus(proceeds._sum.amount ?? ZERO).minus(payouts._sum.amount ?? ZERO).plus(refunds);
      for (const offset of offsets) {
        const amount = offset._sum.amount ?? ZERO;
        opening = offset.kind === 'APPLY' ? opening.minus(amount) : opening.plus(amount);
      }
    }

    let requestRows: { id: string; totalAmount: Prisma.Decimal; currency: string; status: string; createdAt: Date }[] = [];
    if (includeRequests) {
      requestRows = await this.prisma.expenseRequest.findMany({
        // İptal edilmiş talep dosya ekstresine girmez (müvekkil düzeyi okumalarla aynı süzgeç). `status` zorunlu enum
        // olduğundan `not` süzgecinde boş (NULL) satır düşmesi söz konusu değildir.
        where: { tenantId, caseId, clientId, status: { not: 'CANCELLED' }, createdAt: { gte: periodStart, lte: periodEnd } },
        select: {
          id: true, totalAmount: true, currency: true, status: true, createdAt: true,
          requestItems: { select: { label: true, itemCode: true }, orderBy: { sortOrder: 'asc' } },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
    }

    // M2 (model A): POSTED CollectionDisposition proceeds satırları — YALNIZ bu ekstrenin
    // alacaklısına (caseClientId) ait satırlar. Office-share (fee/firm) BİLGİ(0);
    // OFFSET_CLIENT_ADVANCE BİLGİ(0) → bakiye etkisi korelasyonlu BalanceLedger'dan (çift-sayım yok).
    const dispositionRows: {
      id: string;
      type: CollectionDispositionLineType;
      amount: Prisma.Decimal;
      caseClientId: string | null;
      postedAt: Date;
      interestShares: CollectedInterestShare[];
    }[] = [];
    if (statementCaseClientId) {
      const posted = await this.prisma.collectionDisposition.findMany({
        where: { tenantId, caseId, status: 'POSTED', manualReversalRequiredAt: null, postedAt: { gte: periodStart, lte: periodEnd } },
        select: {
          collectionId: true,
          totalAmount: true,
          currency: true,
          caseId: true,
          postedAt: true,
          lines: { select: { id: true, type: true, amount: true, caseClientId: true }, orderBy: { id: 'asc' } },
        },
        orderBy: { id: 'asc' },
      });
      const interestShares = await this.loadCollectedInterestShares(tenantId, posted);
      for (const d of posted) {
        if (!d.postedAt) continue;
        for (const ln of d.lines) {
          if (ln.caseClientId === statementCaseClientId) {
            dispositionRows.push({
              id: ln.id,
              type: ln.type,
              amount: ln.amount,
              caseClientId: ln.caseClientId,
              postedAt: d.postedAt,
              interestShares: interestShares.get(ln.id) ?? [],
            });
          }
        }
      }
    }

    // M3: müvekkile ödemeler (ClientPayout RECORDED) — CLIENT_PAYOUT_SENT (debit −). YALNIZ bu alacaklı.
    let payoutRows: { id: string; amount: Prisma.Decimal; paidAt: Date }[] = [];
    if (statementCaseClientId) {
      const payouts = await this.prisma.clientPayout.findMany({
        where: { tenantId, caseId, caseClientId: statementCaseClientId, status: 'RECORDED', paidAt: { gte: periodStart, lte: periodEnd } },
        select: { id: true, amount: true, paidAt: true },
        orderBy: { id: 'asc' },
      });
      payoutRows = payouts.map((p) => ({ id: p.id, amount: p.amount, paidAt: p.paidAt }));
    }
    const refundRows = statementCaseClientId
      ? await listPayoutRefunds(this.prisma, { tenantId, caseId, caseClientId: statementCaseClientId, postedAt: { gte: periodStart, lte: periodEnd } })
      : [];

    // TM3 Faz C C-1 — ClientOffset bacakları (yalnız bu dosyaya ait). payable bacağı (payableCaseId==caseId &&
    // payableCaseClientId==statementCaseClientId) proceeds gibi case-level bakiyeyi OYNATIR; expense bacağı
    // (expenseCaseId==caseId) case-level'da BİLGİ(0) — EXPENSE_REQUESTED ile aynı (masraf case-level bakiyeye girmez).
    const offsetRows = await this.prisma.clientOffset.findMany({
      where: {
        tenantId,
        createdAt: { gte: periodStart, lte: periodEnd },
        OR: [
          ...(statementCaseClientId ? [{ payableCaseId: caseId, payableCaseClientId: statementCaseClientId }] : []),
          { expenseCaseId: caseId, clientId },
        ],
      },
      select: { id: true, amount: true, kind: true, payableCaseId: true, payableCaseClientId: true, expenseCaseId: true, createdAt: true },
      orderBy: { id: 'asc' },
    });
    const offsetPayableItems = offsetRows
      .filter((o) => !!statementCaseClientId && o.payableCaseId === caseId && o.payableCaseClientId === statementCaseClientId)
      .map((o) => ({ kind: 'offsetPayable' as const, date: o.createdAt, o }));
    const offsetExpenseItems = offsetRows
      .filter((o) => o.expenseCaseId === caseId)
      .map((o) => ({ kind: 'offsetExpense' as const, date: o.createdAt, o }));

    const items = [
      ...ledgerRows.map((l) => ({ kind: 'money' as const, date: l.createdAt, l })),
      ...requestRows.map((r) => ({ kind: 'info' as const, date: r.createdAt, r })),
      ...dispositionRows.map((d) => ({ kind: 'proceeds' as const, date: d.postedAt, d })),
      ...payoutRows.map((p) => ({ kind: 'payout' as const, date: p.paidAt, p })),
      ...refundRows.map((refund) => ({ kind: 'payoutRefund' as const, date: refund.journalEntry.postedAt, refund })),
      ...offsetPayableItems,
      ...offsetExpenseItems,
    ].sort((a, b) => a.date.getTime() - b.date.getTime());

    let running = opening;
    const lines: LineDraft[] = [];
    for (const it of items) {
      if (it.kind === 'money') {
        const amt = it.l.amount; // işaretli
        // Y-55: ödeme ters kaydının defter satırı "gerçekleşen masraf" değildir; tutar ve bakiye etkisi değişmez, adı doğru yazılır.
        const paymentReversal = /^expense_payment:.+:reversal$/.test(it.l.source ?? '');
        running = running.plus(amt);
        lines.push({
          lineDate: it.l.createdAt,
          lineType: paymentReversal ? ClientStatementLineType.ADJUST : this.mapLedgerType(it.l.type),
          refType: 'BalanceLedger',
          refId: it.l.id,
          caseId: null, // case-level ekstre satırı (parent.caseId dosyayı verir)
          caseClientId: null, // BalanceLedger case-level (avans defteri)
          debit: amt.lt(ZERO) ? amt.abs() : ZERO,
          credit: amt.gt(ZERO) ? amt : ZERO,
          runningBalance: running,
          note: paymentReversal ? 'Masraf tahsilatı geri alındı' : it.l.description ?? null,
        });
      } else if (it.kind === 'info') {
        lines.push({
          lineDate: it.r.createdAt,
          lineType: ClientStatementLineType.EXPENSE_REQUESTED,
          refType: 'ExpenseRequest',
          refId: it.r.id,
          caseId: null, // case-level ekstre satırı
          caseClientId: null,
          debit: ZERO,
          credit: ZERO,
          runningBalance: running, // BİLGİ satırı — bakiyeyi oynatmaz
          note: this.expenseRequestNote(it.r.status, it.r.totalAmount, (it.r as any).requestItems),
        });
      } else if (it.kind === 'proceeds') {
        if (it.d.type === CollectionDispositionLineType.CLIENT_PAYABLE) {
          const collectedInterest = it.d.interestShares.reduce((sum, share) => sum.plus(share.amount), ZERO);
          const residualPayable = it.d.amount.minus(collectedInterest);
          if (residualPayable.gt(0)) {
            running = running.plus(residualPayable);
            lines.push({
              lineDate: it.d.postedAt,
              lineType: ClientStatementLineType.CASE_COLLECTION_PAYABLE,
              refType: 'CollectionDispositionLine',
              refId: it.d.id,
              caseId: null,
              caseClientId: it.d.caseClientId,
              debit: ZERO,
              credit: residualPayable,
              runningBalance: running,
              note: 'Tahsilattan müvekkile ayrılan (faiz dışı pay)',
            });
          }
          for (const share of it.d.interestShares) {
            running = running.plus(share.amount);
            lines.push({
              lineDate: it.d.postedAt,
              lineType: ClientStatementLineType.COLLECTED_CLIENT_INTEREST,
              refType: 'CollectionDispositionLine',
              refId: it.d.id,
              caseId: null,
              caseClientId: it.d.caseClientId,
              debit: ZERO,
              credit: share.amount,
              runningBalance: running,
              interestAmount: share.amount,
              sourceLedgerAllocationId: share.sourceLedgerAllocationId,
              sourceDispositionLineId: share.sourceDispositionLineId,
              note: 'Tahsil edilmiş faiz — gerçek POSTED allocation oranı',
            });
          }
          continue;
        }
        // Diğer POSTED CollectionDispositionLine tipleri mevcut işaret sözleşmesini korur.
        const m = this.mapDispositionLine(it.d.type, it.d.amount);
        running = running.plus(m.credit); // payable/clientReimb → +amount; ofis-payı/OFFSET → 0
        lines.push({
          lineDate: it.d.postedAt,
          lineType: m.lineType,
          refType: 'CollectionDispositionLine',
          refId: it.d.id,
          caseId: null, // case-level ekstre satırı
          caseClientId: it.d.caseClientId,
          debit: ZERO,
          credit: m.credit,
          runningBalance: running,
          note: m.note,
        });
      } else if (it.kind === 'payout') {
        // M3 payout — ClientPayout RECORDED → CLIENT_PAYOUT_SENT (debit −). BalanceLedger DEĞİL (D1).
        running = running.minus(it.p.amount);
        lines.push({
          lineDate: it.p.paidAt,
          lineType: ClientStatementLineType.CLIENT_PAYOUT_SENT,
          refType: 'ClientPayout',
          refId: it.p.id,
          caseId: null, // case-level ekstre satırı
          caseClientId: statementCaseClientId,
          debit: it.p.amount,
          credit: ZERO,
          runningBalance: running,
          note: 'Müvekkile ödeme',
        });
      } else if (it.kind === 'payoutRefund') {
        running = running.plus(it.refund.amount);
        lines.push({
          ...PAYOUT_REFUND_LINE,
          lineDate: it.date,
          refId: it.refund.id,
          caseId: null, // case-level ekstre satırı
          caseClientId: statementCaseClientId,
          debit: ZERO,
          credit: it.refund.amount,
          runningBalance: running,
        });
      } else if (it.kind === 'offsetPayable') {
        // Mahsup payable bacağı — proceeds payable azalır. APPLY → debit (running −X); REVERSAL → credit (running +X).
        const isApply = it.o.kind === 'APPLY';
        running = isApply ? running.minus(it.o.amount) : running.plus(it.o.amount);
        lines.push({
          lineDate: it.o.createdAt,
          lineType: isApply
            ? ClientStatementLineType.CLIENT_OFFSET_PAYABLE_APPLIED
            : ClientStatementLineType.CLIENT_OFFSET_PAYABLE_REVERSED,
          refType: 'ClientOffset',
          refId: it.o.id,
          caseId: null, // case-level ekstre satırı
          caseClientId: it.o.payableCaseClientId,
          debit: isApply ? it.o.amount : ZERO,
          credit: isApply ? ZERO : it.o.amount,
          runningBalance: running,
          note: isApply ? 'Mahsup — alacak bacağı (proceeds azaltıldı)' : 'Mahsup iptali — alacak bacağı',
        });
      } else {
        // Mahsup masraf bacağı (offsetExpense) — case-level masraf bakiyeye girmez → BİLGİ(0), EXPENSE_REQUESTED gibi.
        const isApply = it.o.kind === 'APPLY';
        lines.push({
          lineDate: it.o.createdAt,
          lineType: isApply
            ? ClientStatementLineType.CLIENT_OFFSET_EXPENSE_APPLIED
            : ClientStatementLineType.CLIENT_OFFSET_EXPENSE_REVERSED,
          refType: 'ClientOffset',
          refId: it.o.id,
          caseId: null,
          caseClientId: null,
          debit: ZERO,
          credit: ZERO,
          runningBalance: running, // BİLGİ satırı — bakiyeyi oynatmaz (masraf case-level'da info)
          note: isApply ? 'Mahsup — masraf bacağı (bilgi)' : 'Mahsup iptali — masraf bacağı (bilgi)',
        });
      }
    }

    const accruedInterest = await this.loadAccruedInterest(tenantId, [...await soleClientCaseIds(this.prisma, tenantId, clientId, [caseId])], periodEnd);
    if (accruedInterest[0]) {
      lines.push({
        lineDate: periodEnd,
        lineType: ClientStatementLineType.INFORMATIONAL_ACCRUED_INTEREST,
        refType: 'InterestEngineCaseBalance',
        refId: caseId,
        caseId: null,
        caseClientId: null,
        debit: ZERO,
        credit: ZERO,
        runningBalance: running,
        interestAmount: accruedInterest[0].amount,
        sourceLedgerAllocationId: null,
        sourceDispositionLineId: null,
        note: 'Dosya toplamı tahakkuk etmiş ancak tahsil edilmemiş faiz; bilgi amaçlıdır ve müvekkil bakiyesine dahil değildir.',
      });
    }

    return { opening, closing: running, lines, ownedLedgerIds };
  }

  /**
   * POSTED entitlement ile canonical confirmed faiz allocation zincirinin kesişimi.
   * CollectionAllocation compatibility tablosu bilinçli olarak okunmaz.
   */
  private async loadCollectedInterestShares(
    tenantId: string,
    dispositions: readonly {
      collectionId: string;
      totalAmount: Prisma.Decimal;
      currency: string;
      caseId: string;
      lines: readonly {
        id: string;
        type: CollectionDispositionLineType;
        amount: Prisma.Decimal;
        caseClientId: string | null;
      }[];
    }[],
    reader: Prisma.TransactionClient | PrismaService = this.prisma,
    currency: string = STATEMENT_CURRENCY,
  ): Promise<Map<string, CollectedInterestShare[]>> {
    const eligibleDispositions = dispositions.filter((disposition) => disposition.currency === currency);
    const collectionIds = [...new Set(eligibleDispositions.map((disposition) => disposition.collectionId))];
    if (collectionIds.length === 0) return new Map();

    const allocations = await reader.ledgerAllocation.findMany({
      where: {
        ledgerEntry: {
          tenantId,
          collectionId: { in: collectionIds },
          entryType: 'PAYMENT',
          status: 'CONFIRMED',
          // S7-A, S52-A: kurla borca sayılan ödemenin defteri borcun para birimindedir; müvekkile ödenen ise tahsilatın para birimidir
          OR: [{ currency }, { currency: { not: 'TRY' }, collection: { is: { currency: 'TRY' } } }, ...(currency === 'TRY' ? [] : [{ currency: 'TRY', collection: { is: { currency } } }])],
        },
        claimItem: { tenantId, itemType: { in: [...INTEREST_CLAIM_ITEM_TYPES] } },
      },
      select: {
        id: true,
        amount: true,
        debtAmount: true,
        ledgerEntry: { select: { id: true, collectionId: true, caseId: true, currency: true } },
        claimItem: { select: { caseId: true, tenantId: true, currency: true, itemType: true } },
      },
      orderBy: { id: 'asc' },
    });

    // Kur kaydı yalnız çevrilmiş ödeme varsa okunur: kısıtlı rol bu tabloyu okuyamaz, öteki ekstreler etkilenmez
    const convertedEntryIds = [...new Set(allocations.filter(({ ledgerEntry }) => ledgerEntry.currency !== currency).map(({ ledgerEntry }) => ledgerEntry.id))];
    const conversions = new Map((convertedEntryIds.length === 0 ? [] : await reader.collectionFxConversion.findMany({
      where: { tenantId, ledgerEntryId: { in: convertedEntryIds }, paymentCurrency: currency, reversedAt: null }, select: { ledgerEntryId: true, paymentAmount: true, rate: true },
    })).map((row) => [row.ledgerEntryId, row]));
    // Kuruş yuvarlaması ödemenin tutarını aşmaz: bir ödemenin payları birlikte sınırlanır
    const left = new Map([...conversions].map(([id, row]) => [id, row.paymentAmount]));
    const paidInterest = ({ amount, debtAmount, ledgerEntry: { id } }: (typeof allocations)[number]): Prisma.Decimal => {
      const conversion = conversions.get(id);
      if (!conversion) return debtAmount ?? amount;
      const share = Prisma.Decimal.min((debtAmount ? debtAmount.div(conversion.rate) : amount.times(conversion.rate)).toDecimalPlaces(2), left.get(id)!);
      left.set(id, left.get(id)!.minus(share));
      return share;
    };
    const result = new Map<string, CollectedInterestShare[]>();
    for (const disposition of eligibleDispositions) {
      const exactAllocations = allocations
        .filter((allocation) =>
          allocation.ledgerEntry.collectionId === disposition.collectionId
          && allocation.ledgerEntry.caseId === disposition.caseId
          && (allocation.ledgerEntry.currency === disposition.currency || conversions.has(allocation.ledgerEntry.id))
          && allocation.claimItem.tenantId === tenantId
          && allocation.claimItem.caseId === disposition.caseId
          && (allocation.claimItem.currency === allocation.ledgerEntry.currency || Boolean(allocation.debtAmount)),
        )
        .map((allocation) => ({ id: allocation.id, amount: paidInterest(allocation) }));
      const shares = projectCollectedInterestShares({
        dispositionTotal: disposition.totalAmount,
        allocations: exactAllocations,
        payableLines: disposition.lines
          .filter((line) => line.type === CollectionDispositionLineType.CLIENT_PAYABLE)
          .map((line) => ({ id: line.id, amount: line.amount })),
      });
      for (const share of shares) {
        const current = result.get(share.sourceDispositionLineId) ?? [];
        current.push(share);
        result.set(share.sourceDispositionLineId, current);
      }
    }
    return result;
  }

  /**
   * Verilen para birimindeki borca, `until` gününe kadar sayılabilecek onaylı ödeme var mı? Aynı para biriminden ödeme ile dosyada kendi
   * para biriminden asıl alacağı bulunmayan ödeme sayılır; kendi asıl alacağı duran ödeme bu borcu etkilemez. Türk Lirasına çevrilen alacak,
   * dövizle gelen ödemenin kendi alacağı değildir.
   *
   * <remarks>Çağrıldığı yerler: loadAccruedInterest().</remarks>
   */
  private async hasPaymentTowards(db: Prisma.TransactionClient, scope: { tenantId: string; caseId: string }, currency: string, until: string): Promise<boolean> {
    const payments = await countedCollections(db, scope, until);
    if (payments.length === 0) return false;
    if (payments.some((row) => !row.currency || row.currency === currency)) return true;
    const form = (await db.case.findFirst({ where: { id: scope.caseId, tenantId: scope.tenantId }, select: { fxClaimForm: true } }))?.fxClaimForm;
    const claims = (await db.claimItem.findMany({ where: { ...scope, status: { notIn: ['CANCELLED', 'WAIVED'] } }, select: { currency: true, itemType: true } }))
      .filter((item) => classifyClaimItemType(item.itemType).category === 'PRINCIPAL' && !isConvertedToTry(form, item.currency));
    return payments.some((row) => !claims.some((item) => item.currency === row.currency));
  }

  /** CLIENT hesaplamaz; RECEIVABLE CaseBalanceService sonucundaki outstanding faizi projekte eder. Bu para birimindeki borcu etkileyen ödemenin ayrımı doğrulanamıyorsa satır çıkmaz. */
  private async loadAccruedInterest(
    tenantId: string,
    caseIds: readonly string[],
    periodEnd: Date,
    reader?: Prisma.TransactionClient,
    currency: string = STATEMENT_CURRENCY,
    balances?: ReadonlyMap<string, CaseBalanceResult>,
  ): Promise<{ caseId: string; amount: Prisma.Decimal }[]> {
    const asOfDate = periodEnd.toISOString().slice(0, 10);
    const result: { caseId: string; amount: Prisma.Decimal }[] = [];
    for (const caseId of [...new Set(caseIds)].sort()) {
      const balance = balances?.get(caseId) ?? (reader
        ? await this.caseBalance.computeCaseBalance(tenantId, caseId, asOfDate, reader)
        : await this.caseBalance.computeCaseBalance(tenantId, caseId, asOfDate));
      const amount = projectAccruedInterest(balance, currency);
      if (!amount) continue;
      const db = reader ?? this.prisma;
      const scope = { tenantId, caseId };
      if (!(await this.hasPaymentTowards(db, scope, currency, asOfDate)) || (await caseAllocationVerified(db, this.caseBalance, scope, asOfDate))) result.push({ caseId, amount });
      else this.logger.warn(`Ekstreye ödenmemiş faiz yazılmadı: tahsilat ayrımı doğrulanamadı (dosya ${caseId})`);
    }
    return result;
  }

  /**
   * W4-ACT02A içerik düzeltmesi (owner GO): masraf-talebi satır notu CLIENT-SAFE üretilir.
   * Ham currency ("TRY") ve ham enum status ("PENDING" vb.) müvekkil yüzeyine ÇIKMAZ; tutar
   * açıklamada TEKRAR yazılmaz (Borç/Alacak sütununda tr-TR biçimiyle zaten gösterilir).
   * Client-level ve case-level satırlar AYNI merkezi etiketi tüketir (ikinci mapping YOK).
   */
  private expenseRequestNote(
    status: string,
    totalAmount?: Prisma.Decimal,
    requestItems?: ReadonlyArray<{ label: string; itemCode?: string }>,
    currency: string = STATEMENT_CURRENCY,
  ): string {
    // W4 MODEL-1 (owner D2): tutar Borç sütunundan kalktı → NOTE içinde tr-TR biçimiyle gösterilir.
    // Tek kalemli taleplerde kategori/purpose özeti başa gelir. R02: müvekkil yüzeyinde
    // SENTENCE-CASE müvekkil etiketi (katalog clientLabel; katalog dışıysa kayıtlı label).
    const single = requestItems && requestItems.length === 1 ? requestItems[0] : null;
    const singleLabel = single
      ? (findExpenseCatalogEntry(single.itemCode ?? '')?.clientLabel ?? single.label)
      : null;
    const purpose = singleLabel ? `${singleLabel} talebi` : 'Masraf talebi';
    const label = this.expenseRequestStatusLabel(status);
    if (totalAmount === undefined) return `${purpose} (${label})`;
    const amountTr = Number(totalAmount).toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return `${purpose}: ${amountTr} ${currency === 'TRY' ? 'TL' : currency} (${label})`;
  }

  /** ExpenseRequestStatus → client-safe Türkçe etiket. Bilinmeyen değerde raw enum SIZDIRILMAZ. */
  private expenseRequestStatusLabel(status: string): string {
    switch (status) {
      case 'PENDING':
        return 'onay bekliyor';
      case 'SENT':
        return 'gönderildi';
      case 'REMINDED':
        return 'hatırlatıldı';
      case 'PARTIAL':
        return 'kısmi ödendi';
      case 'RECEIVED':
        return 'ödeme alındı';
      case 'PAID':
        return 'ödendi';
      case 'LAWYER_PAID':
        return 'büro tarafından karşılandı';
      case 'OVERDUE':
        return 'vadesi geçti';
      default:
        return 'işlemde';
    }
  }

  private mapLedgerType(t: BalanceLedgerType): ClientStatementLineType {
    switch (t) {
      case BalanceLedgerType.CREDIT:
        return ClientStatementLineType.ADVANCE_CREDIT;
      case BalanceLedgerType.DEBIT:
        return ClientStatementLineType.EXPENSE_ACTUAL;
      case BalanceLedgerType.REFUND:
        return ClientStatementLineType.REFUND;
      case BalanceLedgerType.ADJUST:
      default:
        return ClientStatementLineType.ADJUST;
    }
  }

  /**
   * M2 proceeds satırı → ClientStatementLineType + bakiye etkisi (credit). Sign convention (KİLİTLİ):
   * CLIENT_PAYABLE/CLIENT_EXPENSE_REIMBURSEMENT → credit + (müvekkil lehine);
   * CONTRACTUAL_FEE_WITHHELD/FIRM_EXPENSE_REIMBURSEMENT/OTHER → BİLGİ (0, ofis payı/diğer);
   * OFFSET_CLIENT_ADVANCE → BİLGİ (0): bakiye etkisi YALNIZ korelasyonlu BalanceLedger'dan (çift-sayım yok).
   */
  private mapDispositionLine(
    t: CollectionDispositionLineType,
    amount: Prisma.Decimal,
  ): { lineType: ClientStatementLineType; credit: Prisma.Decimal; note: string | null } {
    switch (t) {
      case CollectionDispositionLineType.CLIENT_PAYABLE:
        return { lineType: ClientStatementLineType.CASE_COLLECTION_PAYABLE, credit: amount, note: 'Tahsilattan müvekkile ayrılan' };
      case CollectionDispositionLineType.CLIENT_EXPENSE_REIMBURSEMENT:
        return { lineType: ClientStatementLineType.CLIENT_EXPENSE_REIMBURSEMENT, credit: amount, note: 'Müvekkile masraf iadesi' };
      case CollectionDispositionLineType.CONTRACTUAL_FEE_WITHHELD:
        return { lineType: ClientStatementLineType.CONTRACTUAL_FEE_WITHHELD, credit: ZERO, note: 'Avukatlık/ücret kesintisi (ofis payı)' };
      case CollectionDispositionLineType.FIRM_EXPENSE_REIMBURSEMENT:
        return { lineType: ClientStatementLineType.FIRM_EXPENSE_REIMBURSEMENT, credit: ZERO, note: 'Ofis masraf iadesi' };
      case CollectionDispositionLineType.OFFSET_CLIENT_ADVANCE:
        return { lineType: ClientStatementLineType.COLLECTION_OFFSET_ADVANCE, credit: ZERO, note: 'Avans mahsubu (bakiye avans defterinden)' };
      case CollectionDispositionLineType.OTHER:
      default:
        return { lineType: ClientStatementLineType.ADJUST, credit: ZERO, note: 'Tahsilat dağıtımı (diğer)' };
    }
  }

  /** Statement'ın alacaklısı (CaseClient.id) — proceeds filtre + atıf için (yoksa null = aggregate/yok). */
  private async resolveCaseClientId(tenantId: string, caseId: string, clientId: string): Promise<string | null> {
    const cc = await this.prisma.caseClient.findFirst({
      where: { caseId, clientId, client: { tenantId } },
      select: { id: true },
    });
    return cc?.id ?? null;
  }

  private async persist(
    tx: Prisma.TransactionClient,
    header: {
      tenantId: string;
      caseId: string | null; // Faz B: client-level ekstrede null
      clientId: string;
      periodStart: Date;
      periodEnd: Date;
      opening: Prisma.Decimal;
      closing: Prisma.Decimal;
      note: string | null;
      userId: string;
      createdAt?: Date; // dosya ekstresi: sahiplik kilidi altındaki veritabanı saati
    },
    lines: LineDraft[],
  ) {
    const statement = await tx.clientStatement.create({
      data: {
        tenantId: header.tenantId,
        caseId: header.caseId,
        clientId: header.clientId,
        periodStart: header.periodStart,
        periodEnd: header.periodEnd,
        openingBalance: header.opening,
        closingBalance: header.closing,
        // E1: yalnız TL kaynaktan üretilebildiği için başlık para birimi açıkça TL (şema varsayılanına bırakılmaz).
        currency: STATEMENT_CURRENCY,
        status: ClientStatementStatus.ACTIVE,
        note: header.note,
        generatedById: header.userId,
        ruleVersion: CLIENT_STATEMENT_RULE_VERSION,
        ...(header.createdAt ? { createdAt: header.createdAt } : {}),
      },
    });

    if (lines.length) {
      await tx.clientStatementLine.createMany({
        data: lines.map((line) => ({
          statementId: statement.id,
          ...line,
          interestAmount: line.interestAmount ?? null,
          sourceLedgerAllocationId: line.sourceLedgerAllocationId ?? null,
          sourceDispositionLineId: line.sourceDispositionLineId ?? null,
        })),
      });
    }

    return statement;
  }

  // ==================== E1: kaynak para birimi sınırı ====================

  /**
   * E1 — DOSYA ekstresi: ekstreye girecek her kaynağın (devir dahil) para birimini sunucuda denetler. Case.currency'ye ya da
   * istemciye bakmaz; her sorgu `collect()`in okuduğu kümenin AYNISINI para birimine göre gruplar. Yalnız okur.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientStatementService.collect() → create() / supersede() (dosya dalı) üretim öncesi
   * </remarks>
   */
  private async assertCaseLevelSourceCurrency(
    tenantId: string,
    caseId: string,
    clientId: string,
    periodStart: Date,
    periodEnd: Date,
    includeRequests: boolean,
    statementCaseClientId: string | null,
    caseBalanceId: string | null,
    ledgerOwner: Prisma.BalanceLedgerWhereInput,
  ): Promise<void> {
    const inPeriod = { gte: periodStart, lte: periodEnd };
    const observations: ClientStatementCurrencyObservation[] = [];
    const add = (source: ClientStatementCurrencySource, groups: unknown) => {
      const rows = groups as { currency: string | null; _count: { _all: number } }[];
      for (const row of rows) observations.push({ source, currency: row.currency, count: row._count._all });
    };

    if (caseBalanceId) {
      // opening (dönem öncesi toplam) + dönem içi satırlar = periodEnd'e kadar tüm defter satırları
      add(
        'BalanceLedger',
        await this.prisma.balanceLedger.groupBy({
          by: ['currency'],
          where: { tenantId, caseBalanceId, createdAt: { lte: periodEnd }, ...ledgerOwner },
          _count: { _all: true },
        }),
      );
    }
    if (includeRequests) {
      add(
        'ExpenseRequest',
        await this.prisma.expenseRequest.groupBy({
          by: ['currency'],
          // Ekstreye girmeyen (iptal edilmiş) talep para birimi denetimine de girmez; `collect()` okumasıyla aynı süzgeç.
          where: { tenantId, caseId, clientId, status: { not: 'CANCELLED' }, createdAt: inPeriod },
          _count: { _all: true },
        }),
      );
    }
    if (statementCaseClientId) {
      add(
        'CollectionDisposition',
        await this.prisma.collectionDisposition.groupBy({
          by: ['currency'],
          where: {
            tenantId,
            caseId,
            status: 'POSTED',
            manualReversalRequiredAt: null,
            OR: [
              { postedAt: inPeriod, lines: { some: { caseClientId: statementCaseClientId } } },
              { postedAt: { lt: periodStart }, lines: { some: { caseClientId: statementCaseClientId, type: { in: ['CLIENT_PAYABLE', 'CLIENT_EXPENSE_REIMBURSEMENT'] } } } },
            ],
          },
          _count: { _all: true },
        }),
      );
      add(
        'ClientPayout',
        await this.prisma.clientPayout.groupBy({
          by: ['currency'],
          where: { tenantId, caseId, caseClientId: statementCaseClientId, status: 'RECORDED', paidAt: { lte: periodEnd } },
          _count: { _all: true },
        }),
      );
    }
    add(
      'ClientOffset',
      await this.prisma.clientOffset.groupBy({
        by: ['currency'],
        where: {
          tenantId,
          OR: [
            ...(statementCaseClientId ? [{ payableCaseId: caseId, payableCaseClientId: statementCaseClientId, createdAt: { lte: periodEnd } }] : []),
            { expenseCaseId: caseId, clientId, createdAt: inPeriod },
          ],
        },
        _count: { _all: true },
      }),
    );

    assertClientStatementCurrencySupported(assessClientStatementCurrencies(observations));
  }

  /**
   * E1 — GENEL (client-level) ekstre: `collectClientLevel()`in okuduğu kümenin (devir dahil) para birimini sunucuda denetler.
   * Yalnız okur.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientStatementService.collectClientLevel() → createClientLevel() / supersede() (genel dal) üretim öncesi
   * </remarks>
   */
  private async assertClientLevelSourceCurrency(tenantId: string, clientId: string, ccIds: readonly string[], periodStart: Date, periodEnd: Date): Promise<void> {
    assertClientStatementCurrencySupported(assessClientStatementCurrencies(
      await this.readClientLevelSourceCurrencies(tenantId, clientId, ccIds, periodStart, periodEnd),
    ));
  }

  private async readClientLevelSourceCurrencies(
    tenantId: string,
    clientId: string,
    ccIds: readonly string[],
    periodStart: Date,
    periodEnd: Date,
    reader: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<ClientStatementCurrencyObservation[]> {
    const inPeriod = { gte: periodStart, lte: periodEnd };
    const observations: ClientStatementCurrencyObservation[] = [];
    const add = (source: ClientStatementCurrencySource, groups: unknown) => {
      const rows = groups as { currency: string | null; _count: { _all: number } }[];
      for (const row of rows) observations.push({ source, currency: row.currency, count: row._count._all });
    };

    if (ccIds.length) {
      // devir (dönem öncesi) + dönem içi = periodEnd'e kadar
      add(
        'CollectionDisposition',
        await reader.collectionDisposition.groupBy({
          by: ['currency'],
          where: {
            tenantId,
            status: 'POSTED',
            manualReversalRequiredAt: null,
            postedAt: { lte: periodEnd },
            lines: { some: { type: CollectionDispositionLineType.CLIENT_PAYABLE, caseClientId: { in: [...ccIds] } } },
          },
          _count: { _all: true },
        }),
      );
      add(
        'ClientPayout',
        await reader.clientPayout.groupBy({
          by: ['currency'],
          where: { tenantId, caseClientId: { in: [...ccIds] }, status: 'RECORDED', paidAt: { lte: periodEnd } },
          _count: { _all: true },
        }),
      );
    }
    add(
      'ExpenseRequest',
      await reader.expenseRequest.groupBy({
        by: ['currency'],
        where: { tenantId, clientId, status: { not: 'CANCELLED' }, createdAt: inPeriod },
        _count: { _all: true },
      }),
    );
    // masraf tahsilatının para birimi bağlı olduğu talebin para birimidir (devir + dönem içi)
    add(
      'ExpensePayment',
      await reader.expenseRequest.groupBy({
        by: ['currency'],
        where: { tenantId, clientId, payments: { some: this.paymentOrReversalUntil(tenantId, periodEnd) } },
        _count: { _all: true },
      }),
    );
    add(
      'ClientOffset',
      await reader.clientOffset.groupBy({
        by: ['currency'],
        where: { tenantId, clientId, createdAt: inPeriod },
        _count: { _all: true },
      }),
    );

    return observations;
  }

  /** Dönem sonuna kadar ekstreye giren masraf tahsilatı: tahsilatın kendisi ya da (Y-55) kesinleşmiş ters kaydı. */
  private paymentOrReversalUntil(tenantId: string, periodEnd: Date): Prisma.ExpensePaymentWhereInput {
    return { OR: [
      { paymentDate: { lte: periodEnd } },
      { reversals: { some: { ...completedExpensePaymentReversalWhere(tenantId), completedAt: { lte: periodEnd } } } },
    ] };
  }

  private async findOwned(tenantId: string, id: string) {
    const record = await this.prisma.clientStatement.findFirst({
      where: { id, tenantId },
      select: { id: true, status: true, caseId: true, clientId: true },
    });
    if (!record) throw new NotFoundException('Ekstre bulunamadı');
    return record;
  }
}
