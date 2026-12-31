import * as f03 from '../../common/f03-read-fields';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { maskIban } from '../../common/pii-mask.util';
import { CollectionService } from '../collection/collection.service';
import {
  CollectionIdempotencyConflictError,
  digestCollectionActorAuthority,
  digestIdempotencyKey,
} from '../collection/collection-semantic-command';
import { AuditService } from '../audit/audit.service';
import { clientAccountFilter } from './bank-account-scope';
import { assertClientFinanceVisibleInTx } from '../work-scope-permission/second-finance-approver';
import {
  CollectionChannel,
  CollectionSource,
  CollectionType,
} from '../collection/dto/collection.dto';

/**
 * Banka Entegrasyon Servisi
 * 
 * Yapilandirma provider adlari (gercek banka adapterleri henuz uygulanmadi):
 * - Garanti BBVA
 * - Akbank
 * - İş Bankası
 * - Yapı Kredi
 * - Ziraat Bankası
 * - Mock (test)
 * 
 * Provider adinin bulunmasi gercek baglanti/teslim kaniti degildir.
 * Mock bakiye/hareket/transfer uretimi urun yolunda kapali yonle reddedilir.
 * Mevcut kanitli banka hareketinin kanonik tahsilat eslestirmesi ayridir.
 */

export type BankProvider = 'garanti' | 'akbank' | 'isbank' | 'yapikredi' | 'ziraat' | 'mock';

export interface BankBalance {
  iban: string;
  balance: number;
  availableBalance: number;
  currency: string;
  lastUpdated: Date;
}

export interface BankTransactionData {
  transactionDate: Date;
  valueDate?: Date;
  amount: number;
  currency: string;
  transactionType: 'INCOMING' | 'OUTGOING';
  counterpartyName?: string;
  counterpartyIban?: string;
  counterpartyBank?: string;
  description?: string;
  referenceNo?: string;
  bankReferenceId?: string;
}

export interface TransferRequest {
  fromIban: string;
  toIban: string;
  amount: number;
  currency: string;
  description?: string;
  referenceNo?: string;
}

export interface TransferResult {
  success: boolean;
  transactionId?: string;
  referenceNo?: string;
  errorCode?: string;
  errorMessage?: string;
}

export interface SyncResult {
  success: boolean;
  transactionCount: number;
  newTransactions: number;
  matchedTransactions: number;
  errorCode?: string;
  errorMessage?: string;
}

export const BANK_REFERENCE_ALREADY_EXISTS = 'BANK_REFERENCE_ALREADY_EXISTS';
export const BANK_INTEGRATION_UNAVAILABLE = 'BANK_INTEGRATION_UNAVAILABLE';
const BANK_INTEGRATION_UNAVAILABLE_MESSAGE = 'Gerçek banka entegrasyonu henüz kullanılamıyor; işlem gerçekleştirilmedi.';

const BANK_CANDIDATE_PENDING = 'PENDING' as const;
const BANK_CANDIDATE_SETTLED = 'SETTLED' as const;
const BANK_SETTLEMENT_EVIDENCE_SOURCE = 'SETTLEMENT_VERIFIER' as const;
const BANK_SETTLEMENT_EVIDENCE_OUTCOME = 'SETTLED' as const;
export const BANK_COLLECTION_ADMISSION_AUDIT_ACTION = 'BANK_COLLECTION_ADMITTED';

type NormalizedBankTransactionData = Omit<BankTransactionData, 'bankReferenceId'> & {
  bankReferenceId: string | null;
};

@Injectable()
export class BankService {
  private readonly logger = new Logger(BankService.name);

  // Prisma client'a any olarak erişim (generate sonrası düzelecek)
  private get db(): any {
    return this.prisma;
  }

  constructor(
    private configService: ConfigService,
    private prisma: PrismaService,
    // G3d: banka eşleşmesi tahsilatı kanonik yoldan üretir.
    private collectionService: CollectionService,
    @Optional() private auditService: AuditService = new AuditService(prisma),
  ) {}

  // ==================== HESAP YÖNETİMİ ====================

  /**
   * Banka hesabı ekle
   * Consumers: BankController.addAccount; bank-mock-containment.spec.ts.
   * Client profile accounts are written only by ClientBankAccountService (H-13/A).
   */
  async addBankAccount(tenantId: string, data: {
    bankCode: string;
    bankName: string;
    branchCode?: string;
    branchName?: string;
    accountNo?: string;
    iban: string;
    currency?: string;
    accountType?: string;
    ownerType: 'TENANT' | 'CLIENT';
    ownerId?: string;
    ownerName: string;
    integrationProvider?: string;
    isPrimary?: boolean;
    notes?: string;
  }) {
    if (data.ownerType === 'CLIENT') {
      throw new BadRequestException({ code: 'CLIENT_BANK_PROFILE_ROUTE_REQUIRED', message: 'Müvekkil banka hesabını müvekkil profilinden kaydedin.' });
    }
    // IBAN formatını doğrula
    const cleanIban = data.iban.replace(/\s/g, '').toUpperCase();
    if (!this.isValidIban(cleanIban)) {
      throw new Error('Geçersiz IBAN formatı');
    }

    return this.db.bankAccount.create({
      data: {
        tenantId,
        bankCode: data.bankCode,
        bankName: data.bankName,
        branchCode: data.branchCode,
        branchName: data.branchName,
        accountNo: data.accountNo,
        iban: cleanIban,
        currency: data.currency || 'TRY',
        accountType: data.accountType || 'VADESIZ',
        ownerType: data.ownerType,
        ownerId: data.ownerId,
        ownerName: data.ownerName,
        integrationProvider: data.integrationProvider,
        isIntegrated: false, // A provider name is configuration, never proof of a working adapter.
        isPrimary: data.isPrimary || false,
        notes: data.notes,
      },
    });
  }

  /**
   * Banka hesaplarını listele
   */
  async getBankAccounts(tenantId: string, filters?: {
    ownerType?: string;
    ownerId?: string;
    isActive?: boolean;
    isIntegrated?: boolean;
  }, accountFilter?: Prisma.BankAccountWhereInput) {
    return this.db.bankAccount.findMany({
      ...(f03.limited ? { select: f03.bankAccount } : {}),
      where: {
        tenantId,
        ownerType: filters?.ownerType,
        ownerId: filters?.ownerId,
        isActive: filters?.isActive,
        isIntegrated: filters?.isIntegrated,
        ...(accountFilter ? { AND: [accountFilter] } : {}),
      },
      orderBy: [{ isPrimary: 'desc' }, { bankName: 'asc' }],
    });
  }

  /** K-EK-09: görünmeyen müvekkilin eski hesabını dışarıda bırakan süzgeç. Çağıran: BankController.accountScope(). */
  clientAccountFilter(tenantId: string, caseScope: Prisma.CaseWhereInput): Promise<Prisma.BankAccountWhereInput> {
    return clientAccountFilter(this.prisma, tenantId, caseScope);
  }

  /**
   * Hesap bakiyesi sorgula
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - BankController.getBalance() → GET /bank/accounts/:id/balance (hesap bakiyesi sorgular)
   * </remarks>
   */
  async getBalance(accountId: string, tenantId: string, accountFilter?: Prisma.BankAccountWhereInput): Promise<BankBalance> {
    if (f03.limited) {
      throw new ForbiddenException({ code: 'F03_READ_ONLY', message: 'Bu profilde banka bağlantısı kapalı.' });
    }
    const account = await this.db.bankAccount.findFirst({
      where: { id: accountId, tenantId, ...accountFilter },
    });

    if (!account) {
      throw new NotFoundException('Hesap bulunamadı');
    }

    if (!account.isIntegrated || !account.integrationProvider) {
      throw new ServiceUnavailableException({ code: BANK_INTEGRATION_UNAVAILABLE, message: BANK_INTEGRATION_UNAVAILABLE_MESSAGE });
    }

    const provider = account.integrationProvider as BankProvider;
    return this.queryBalance(provider, account.iban);
  }

  // ==================== HESAP HAREKETLERİ ====================

  /**
   * Hesap hareketlerini senkronize et
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - BankController.syncTransactions() → POST /bank/accounts/:id/sync (hesap hareketlerini senkronize eder)
   * </remarks>
   */
  async syncTransactions(accountId: string, tenantId: string, startDate?: Date, endDate?: Date, accountFilter?: Prisma.BankAccountWhereInput): Promise<SyncResult> {
    const account = await this.db.bankAccount.findFirst({
      where: { id: accountId, tenantId, ...accountFilter },
    });

    if (!account) {
      throw new NotFoundException('Hesap bulunamadı');
    }

    const provider = (account.integrationProvider || 'mock') as BankProvider;
    const start = startDate || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000); // Son 30 gün
    const end = endDate || new Date();

    // Log başlat
    const log = await this.db.bankIntegrationLog.create({
      data: {
        tenantId: account.tenantId,
        bankAccountId: accountId,
        action: 'SYNC',
        provider,
        status: 'PENDING',
      },
    });

    try {
      // Banka API'sinden hareketleri çek
      const transactions = await this.fetchTransactions(provider, account.iban, start, end);

      let newCount = 0;
      let matchedCount = 0;

      for (const providerTransaction of transactions) {
        const tx = this.normalizeBankTransaction(providerTransaction);
        const persisted = await this.persistOrReplayBankTransaction(
          account.tenantId,
          accountId,
          tx,
        );

        if (!persisted.created) {
          continue;
        }

        newCount++;

        // Otomatik eşleştirme yalnız gerçekten yeni kayıtta denenir.
        if (tx.transactionType === 'INCOMING') {
          const matched = await this.tryAutoMatch(
            persisted.transaction.id,
            account.tenantId,
          );
          if (matched) matchedCount++;
        }
      }

      // Hesabı güncelle
      await this.db.bankAccount.update({
        where: { id: accountId },
        data: { lastSyncAt: new Date() },
      });

      // Log güncelle
      await this.db.bankIntegrationLog.update({
        where: { id: log.id },
        data: {
          status: 'SUCCESS',
          transactionCount: transactions.length,
          completedAt: new Date(),
        },
      });

      return {
        success: true,
        transactionCount: transactions.length,
        newTransactions: newCount,
        matchedTransactions: matchedCount,
      };
    } catch (error: any) {
      const unavailable = error instanceof ServiceUnavailableException;
      const errorCode = unavailable ? BANK_INTEGRATION_UNAVAILABLE : this.readDomainErrorCode(error);
      const errorMessage = unavailable ? BANK_INTEGRATION_UNAVAILABLE_MESSAGE : errorCode
        ? 'Aynı banka referansı farklı işlem semantiğiyle zaten mevcut'
        : error.message;

      // Log güncelle
      await this.db.bankIntegrationLog.update({
        where: { id: log.id },
        data: {
          status: 'FAILED',
          errorMessage,
          completedAt: new Date(),
        },
      });

      return {
        success: false,
        transactionCount: 0,
        newTransactions: 0,
        matchedTransactions: 0,
        errorCode,
        errorMessage,
      };
    }
  }

  /**
   * BankController.syncTransactions() içindeki provider hareketini normalize eder.
   * Referans için yalnız semantik-korumalı trim ve empty-to-null uygulanır.
   */
  private normalizeBankTransaction(
    transaction: BankTransactionData,
  ): NormalizedBankTransactionData {
    const bankReferenceId = transaction.bankReferenceId?.trim() || null;
    return { ...transaction, bankReferenceId };
  }

  /**
   * BankService.syncTransactions() tarafından çağrılır. DB unique constraint son
   * authority'dir; pre-check yalnız hızlı replay/conflict ayrımı sağlar.
   */
  private async persistOrReplayBankTransaction(
    tenantId: string,
    bankAccountId: string,
    transaction: NormalizedBankTransactionData,
  ): Promise<{ transaction: any; created: boolean }> {
    const existing = await this.findByBankReference(
      tenantId,
      bankAccountId,
      transaction.bankReferenceId,
    );
    if (existing) {
      return this.resolveBankReferenceReplay(existing, transaction);
    }

    try {
      const created = await this.db.bankTransaction.create({
        data: {
          tenantId,
          bankAccountId,
          transactionDate: transaction.transactionDate,
          valueDate: transaction.valueDate,
          amount: transaction.amount,
          currency: transaction.currency,
          transactionType: transaction.transactionType,
          counterpartyName: transaction.counterpartyName,
          counterpartyIban: transaction.counterpartyIban,
          counterpartyBank: transaction.counterpartyBank,
          description: transaction.description,
          referenceNo: transaction.referenceNo,
          bankReferenceId: transaction.bankReferenceId,
          ...(transaction.transactionType === 'INCOMING'
            ? { candidateStatus: BANK_CANDIDATE_PENDING }
            : {}),
        },
      });
      return { transaction: created, created: true };
    } catch (error: any) {
      if (error?.code !== 'P2002' || transaction.bankReferenceId === null) {
        throw error;
      }

      const concurrent = await this.findByBankReference(
        tenantId,
        bankAccountId,
        transaction.bankReferenceId,
      );
      if (!concurrent) {
        throw error;
      }
      return this.resolveBankReferenceReplay(concurrent, transaction);
    }
  }

  private async findByBankReference(
    tenantId: string,
    bankAccountId: string,
    bankReferenceId: string | null,
  ): Promise<any | null> {
    if (bankReferenceId === null) {
      return null;
    }
    return this.db.bankTransaction.findFirst({
      where: { tenantId, bankAccountId, bankReferenceId },
    });
  }

  private resolveBankReferenceReplay(
    existing: any,
    incoming: NormalizedBankTransactionData,
  ): { transaction: any; created: false } {
    if (!this.hasSameBankTransactionSemantics(existing, incoming)) {
      throw new ConflictException({
        code: BANK_REFERENCE_ALREADY_EXISTS,
        message: 'Aynı banka referansı farklı işlem semantiğiyle zaten mevcut',
      });
    }
    return { transaction: existing, created: false };
  }

  private hasSameBankTransactionSemantics(
    existing: any,
    incoming: NormalizedBankTransactionData,
  ): boolean {
    let sameAmount = false;
    try {
      sameAmount = new Prisma.Decimal(existing.amount).equals(
        new Prisma.Decimal(incoming.amount),
      );
    } catch {
      return false;
    }

    return (
      sameAmount &&
      existing.currency === incoming.currency &&
      existing.transactionType === incoming.transactionType &&
      this.sameInstant(existing.transactionDate, incoming.transactionDate) &&
      this.sameInstant(existing.valueDate, incoming.valueDate)
    );
  }

  private sameInstant(left: Date | string | null | undefined, right: Date | null | undefined): boolean {
    if (left == null || right == null) {
      return left == null && right == null;
    }
    return new Date(left).getTime() === new Date(right).getTime();
  }

  private readDomainErrorCode(error: unknown): string | undefined {
    if (!(error instanceof ConflictException)) {
      return undefined;
    }
    const response = error.getResponse();
    if (typeof response !== 'object' || response === null || !('code' in response)) {
      return undefined;
    }
    return String((response as { code: unknown }).code);
  }

  /**
   * Hesap hareketlerini listele
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - BankController.getTransactions() → GET /bank/accounts/:id/transactions (hesap hareketlerini listeler)
   * </remarks>
   */
  async getTransactions(accountId: string, tenantId: string, filters?: {
    startDate?: Date;
    endDate?: Date;
    transactionType?: string;
    isMatched?: boolean;
    limit?: number;
  }, accountFilter?: Prisma.BankAccountWhereInput) {
    const account = await this.db.bankAccount.findFirst({
      ...(f03.limited ? { select: { id: true } } : {}),
      where: { id: accountId, tenantId, ...accountFilter },
    });

    if (!account) {
      throw new NotFoundException('Hesap bulunamadı');
    }

    return this.db.bankTransaction.findMany({
      ...(f03.limited ? { select: f03.bankTransaction } : {}),
      where: {
        tenantId,
        bankAccountId: accountId,
        transactionDate: {
          gte: filters?.startDate,
          lte: filters?.endDate,
        },
        transactionType: filters?.transactionType,
        isMatched: filters?.isMatched,
      },
      orderBy: { transactionDate: 'desc' },
      take: filters?.limit || 100,
    });
  }

  /**
   * K-EK-09: hareketin eşleştiği dosya; hareket yoksa ya da hesabı aktöre görünmüyorsa null. Yazma ucu, gizli hareketi var
   * olmayan gibi yanıtlar. Çağrıldığı yer: BankController.matchTransaction() (yalnız dosya görünüm kapsamı açıkken).
   */
  async findMovementCase(transactionId: string, tenantId: string, accountFilter?: Prisma.BankAccountWhereInput): Promise<{ matchedCaseId: string | null } | null> {
    return this.prisma.bankTransaction.findFirst({
      where: { id: transactionId, tenantId, ...(accountFilter ? { bankAccount: accountFilter } : {}) },
      select: { matchedCaseId: true },
    });
  }

  /**
   * İşlemi dosyayla eşleştir
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - BankController.matchTransaction() → POST /bank/transactions/:id/match (banka hareketini dosyayla eşleştirir)
   * </remarks>
   */
  async matchTransaction(
    transactionId: string,
    caseId: string,
    userId: string,
    tenantId: string,
    correlationId?: string,
    options?: { caseDebtorId?: string; confirmedNotSecurityDeposit?: boolean },
  ) {
    if (!caseId?.trim()) {
      throw new BadRequestException({ code: 'BANK_RECEIPT_CASE_REQUIRED' });
    }
    if (!userId?.trim()) {
      throw new BadRequestException({ code: 'BANK_RECEIPT_ACTOR_REQUIRED' });
    }

    try {
      return await this.prisma.$transaction(async (tx) => {
        await assertClientFinanceVisibleInTx(tx, tenantId, userId, { cases: { id: caseId } }); // Soru 17 (B): kapıdan sonra geri alınan izin burada görülür (kabul kilidinden önce)
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${
          `bank:collection-admission:${tenantId}:${transactionId}`
        }))`;

        const transaction = await tx.bankTransaction.findFirst({
          where: { id: transactionId, tenantId },
        });

        if (!transaction) {
          throw new NotFoundException('İşlem bulunamadı');
        }

        if (transaction.transactionType !== 'INCOMING') {
          throw new BadRequestException({
            code: 'BANK_RECEIPT_INCOMING_REQUIRED',
            message: 'Yalnız gelen banka hareketi tahsilat adayı olabilir.',
          });
        }

        const amount = Number(transaction.amount);
        if (!Number.isFinite(amount) || amount <= 0 || !String(transaction.currency || '').trim()) {
          throw new BadRequestException({
            code: 'BANK_RECEIPT_CANDIDATE_INVALID',
            message: 'Banka tahsilat adayı pozitif tutar ve para birimi taşımalıdır.',
          });
        }

        // K3-L kaynak kimlikleri: gönderen = BankTransaction.counterpartyName (payerName; borçlu kimliğine
        // DÖNÜŞTÜRÜLMEZ), hesabına ödeme yapılan borçlu = isteğe bağlı istek alanı (caseDebtorId). Kimlik alanları
        // yalnız DOLUYKEN payload'a girer (parmak izi; alan taşımayan eski eşleşmelerin replay'i bozulmaz).
        const requestedCaseDebtorId = options?.caseDebtorId?.trim() || undefined;
        const buildCollectionArgs = (identity: { caseDebtorId?: string | null; payerName?: string | null }) => [
          tenantId,
          {
            caseId,
            idempotencyKey: `bank-transaction:${transaction.id}`,
            amount,
            currency: String(transaction.currency).trim().toUpperCase(),
            type: CollectionType.BANK_TRANSFER,
            channel: CollectionChannel.BANKA,
            date: new Date(transaction.transactionDate).toISOString(),
            valueDate: transaction.valueDate ? new Date(transaction.valueDate).toISOString() : undefined,
            sourceType: CollectionSource.BANK_INTEGRATION,
            sourceId: transaction.id,
            description: `Banka hareketi: ${transaction.description || transaction.referenceNo || ''}`,
            receiptNo: transaction.referenceNo || undefined,
            ...(identity.caseDebtorId ? { caseDebtorId: identity.caseDebtorId } : {}),
            ...(identity.payerName ? { payerName: identity.payerName } : {}),
            ...(options?.confirmedNotSecurityDeposit ? { confirmedNotSecurityDeposit: true } : {}), // soru 25-A
          } as any,
          userId,
        ] as const;
        const collectionRequestContext = {
          correlationId,
          causationId: `bank-transaction:${transaction.id}`,
          producer: 'BANK_TRANSACTION_MATCH' as const,
          actor: { type: 'HUMAN' as const, userId },
        };

        if (transaction.isMatched) {
          if (transaction.matchedCaseId === caseId && transaction.matchedCollectionId) {
            // Replay-before-settlement-guard davranışı korunur; ancak Task 09 ile
            // replay artık key-only/pointer-only değildir. Canonical command evidence
            // aynı transaction client üzerinden doğrulanır ve hiçbir yeni write üretmez.
            // K3-L: tekrar isteğinde kimlik alanları KALICI Collection'dan türetilir (eski kayıt alan taşımaz →
            // parmak izi aynı kalır). Tekrar isteğiyle borçlu DEĞİŞTİRİLEMEZ; bekletilen mahsup tamamlama ucu kullanılır.
            const persisted = await tx.collection.findFirst({
              where: { id: transaction.matchedCollectionId, tenantId },
              select: { caseDebtorId: true, payerName: true, replacesCollectionId: true, status: true },
            });
            if (persisted?.status === 'CANCELLED') {
              throw new ConflictException({
                code: 'BANK_TRANSACTION_COLLECTION_CANCELLED',
                message: 'Bu banka hareketinin tahsilatı iptal edilmiş; yeniden eşleştirme yeni tahsilat oluşturmaz. Dosyanın Ödemeler bölümünde iptal edilen tahsilatta "Yeniden kaydet" düğmesini kullanın; hareket yeni kayda bağlanır.',
              });
            }
            if (requestedCaseDebtorId && persisted && persisted.caseDebtorId !== requestedCaseDebtorId) {
              throw new ConflictException({
                code: 'BANK_TRANSACTION_MATCH_DEBTOR_CONFLICT',
                message: 'Banka hareketi zaten eşleşmiş; hesabına ödeme yapılan borçlu tekrar isteğinde değiştirilemez.',
              });
            }
            // S32-A: eşleşme, iptalden sonra yeniden kaydedilen tahsilata taşındıysa ilk isteğin anahtarı eski kaydı gösterir; yeni kayıt döner
            if (persisted?.replacesCollectionId) {
              const reentered = await tx.collection.findFirst({
                where: { id: transaction.matchedCollectionId, tenantId, caseId, sourceType: CollectionSource.BANK_INTEGRATION, sourceId: transaction.id },
              });
              if (reentered) return { transaction, collection: reentered };
            }
            const collection = await this.collectionService.create(
              ...buildCollectionArgs({ caseDebtorId: persisted?.caseDebtorId, payerName: persisted?.payerName }),
              collectionRequestContext,
              tx,
            );
            if (
              collection.id !== transaction.matchedCollectionId
              ||
              collection.caseId !== caseId
              || collection.sourceType !== CollectionSource.BANK_INTEGRATION
              || collection.sourceId !== transaction.id
            ) {
              throw new ConflictException({
                code: 'BANK_TRANSACTION_MATCH_INCOMPLETE',
                message: 'Banka hareketinin mevcut eşleşmesi canonical Collection ile uzlaştırılamadı.',
              });
            }
            return { transaction, collection };
          }
          throw new ConflictException({
            code: transaction.matchedCollectionId
              ? 'BANK_TRANSACTION_ALREADY_MATCHED'
              : 'BANK_TRANSACTION_MATCH_INCOMPLETE',
            message: 'Banka hareketinin mevcut eşleşmesi canonical Collection ile uzlaştırılamadı.',
          });
        }

        if (transaction.candidateStatus !== BANK_CANDIDATE_SETTLED) {
          const code = transaction.candidateStatus === BANK_CANDIDATE_PENDING
            ? 'BANK_RECEIPT_SETTLEMENT_REQUIRED'
            : transaction.candidateStatus === 'REJECTED'
              ? 'BANK_RECEIPT_CANDIDATE_REJECTED'
              : 'BANK_RECEIPT_CANDIDATE_STATUS_UNKNOWN';
          throw new ConflictException({
            code,
            message: 'Banka tahsilat adayı doğrulanmış settlement olmadan canonical Collection oluşturamaz.',
          });
        }

        if (!transaction.settlementEvidenceId) {
          throw new ConflictException({
            code: 'BANK_RECEIPT_SETTLEMENT_EVIDENCE_REQUIRED',
            message: 'Canonical Collection admission için settlement evidence zorunludur.',
          });
        }

        const settlementEvidence = await tx.bankSettlementEvidence.findUnique({
          where: {
            tenantId_id: {
              tenantId,
              id: transaction.settlementEvidenceId,
            },
          },
        });

        if (
          !settlementEvidence
          || settlementEvidence.id !== transaction.settlementEvidenceId
          || settlementEvidence.tenantId !== tenantId
        ) {
          throw new ConflictException({
            code: 'BANK_RECEIPT_SETTLEMENT_EVIDENCE_INVALID',
            message: 'Settlement evidence banka adayıyla aynı tenant içinde doğrulanamadı.',
          });
        }

        if (settlementEvidence.source !== BANK_SETTLEMENT_EVIDENCE_SOURCE) {
          throw new ConflictException({
            code: 'BANK_RECEIPT_SETTLEMENT_EVIDENCE_SOURCE_UNSUPPORTED',
            message: 'Yalnız yetkili settlement verifier evidence kaydı Collection admission sağlayabilir.',
          });
        }

        if (settlementEvidence.outcome !== BANK_SETTLEMENT_EVIDENCE_OUTCOME) {
          throw new ConflictException({
            code: 'BANK_RECEIPT_SETTLEMENT_EVIDENCE_OUTCOME_INVALID',
            message: 'Settlement sonucu SETTLED olmayan evidence Collection admission sağlayamaz.',
          });
        }

        if (!transaction.externalSettledAt) {
          throw new ConflictException({
            code: 'BANK_RECEIPT_EXTERNAL_SETTLED_AT_REQUIRED',
            message: 'Canonical settlement zamanı olmadan Collection admission yapılamaz.',
          });
        }

        const externalSettledAt = new Date(transaction.externalSettledAt).getTime();
        const evidenceObservedAt = new Date(settlementEvidence.observedAt).getTime();
        if (
          !Number.isFinite(externalSettledAt)
          || !Number.isFinite(evidenceObservedAt)
          || externalSettledAt !== evidenceObservedAt
        ) {
          throw new ConflictException({
            code: 'BANK_RECEIPT_SETTLEMENT_TIME_MISMATCH',
            message: 'Banka adayı settlement zamanı canonical evidence zamanı ile eşleşmelidir.',
          });
        }

        // Bank match projection ve canonical Collection finansal zinciri ayni DB
        // transaction'inda commit/rollback olur. Nested transaction acilmaz.
        const collection = await this.collectionService.create(
          ...buildCollectionArgs({ caseDebtorId: requestedCaseDebtorId, payerName: transaction.counterpartyName }),
          collectionRequestContext,
          tx,
        );

        const matchedAt = new Date();
        const projection = await tx.bankTransaction.updateMany({
          where: {
            id: transactionId,
            tenantId,
            bankAccountId: transaction.bankAccountId,
            transactionType: 'INCOMING',
            candidateStatus: BANK_CANDIDATE_SETTLED,
            settlementEvidenceId: transaction.settlementEvidenceId,
            externalSettledAt: transaction.externalSettledAt,
            isMatched: false,
            matchedCaseId: null,
            matchedCollectionId: null,
          },
          data: {
            isMatched: true,
            matchedCaseId: caseId,
            matchedCollectionId: collection.id,
            matchedAt,
            matchedById: userId,
          },
        });
        if (projection.count !== 1) {
          throw new ConflictException({
            code: 'BANK_TRANSACTION_MATCH_CONCURRENT_CONFLICT',
            message: 'Banka hareketi eşleştirme durumu eşzamanlı olarak değişti.',
          });
        }

        await this.auditService.logInTransaction(tx, {
          tenantId,
          action: BANK_COLLECTION_ADMISSION_AUDIT_ACTION,
          entityType: 'BANK_TRANSACTION',
          entityId: transaction.id,
          userId,
          correlationId,
          reasonCode: 'SETTLED_CANDIDATE_ADMITTED',
          description: 'Settled bank candidate admitted to canonical Collection.',
          metadata: {
            bankTransactionId: transaction.id,
            bankAccountId: transaction.bankAccountId,
            settlementEvidenceId: transaction.settlementEvidenceId,
            collectionId: collection.id,
            caseId,
            fromBankStatus: transaction.candidateStatus,
            toBankStatus: transaction.candidateStatus,
            fromMatchState: 'UNMATCHED',
            toMatchState: 'MATCHED',
            amount: transaction.amount.toString(),
            currency: String(transaction.currency).trim().toUpperCase(),
            operationId: correlationId,
            matchedAt: matchedAt.toISOString(),
          },
        });

        return {
          transaction: {
            ...transaction,
            isMatched: true,
            matchedCaseId: caseId,
            matchedCollectionId: collection.id,
            matchedAt,
            matchedById: userId,
          },
          collection,
        };
      });
    } catch (err: any) {
      if (err instanceof CollectionIdempotencyConflictError) {
        await this.auditService.log({
          tenantId,
          action: 'COLLECTION_IDEMPOTENCY_SEMANTIC_CONFLICT',
          entityType: 'BANK_TRANSACTION',
          entityId: transactionId,
          userId,
          actorType: 'USER',
          correlationId,
          reasonCode: err.reason,
          description: 'Bank Collection admission semantic idempotency conflict rejected.',
          metadata: {
            idempotencyKeyDigest: digestIdempotencyKey(
              `bank-transaction:${transactionId}`,
            ),
            existingFingerprint: err.existingFingerprint,
            incomingFingerprint: err.incomingFingerprint,
            fingerprintVersion: err.fingerprintVersion,
            actorAuthorityDigest: digestCollectionActorAuthority({
              type: 'HUMAN',
              userId,
            }),
            operation: 'BANK_COLLECTION_ADMISSION',
            caseId,
          },
        });
      }
      this.logger.warn(
        `Bank match rejected (tx=${transactionId}, case=${caseId}): ${err?.message ?? err}`,
      );
      throw err;
    }
  }

  // ==================== OTOMATİK EŞLEŞTİRME ====================

  /**
   * Otomatik eşleştirme dene
   */
  private async tryAutoMatch(transactionId: string, tenantId: string): Promise<boolean> {
    const transaction = await this.db.bankTransaction.findFirst({
      where: {
        id: transactionId,
        tenantId,
        candidateStatus: BANK_CANDIDATE_PENDING,
      },
    });

    if (!transaction || transaction.transactionType !== 'INCOMING') {
      return false;
    }

    // Açıklamadan dosya numarası çıkarmaya çalış
    const fileNumberMatch = transaction.description?.match(/(\d{4}\/\d+)/);
    if (fileNumberMatch) {
      const fileNumber = fileNumberMatch[1];
      
      const caseData = await this.db.case.findFirst({
        where: {
          tenantId,
          OR: [
            { fileNumber },
            { executionFileNumber: fileNumber },
          ],
        },
      });

      if (caseData) {
        // Bank adapter yalnız aday üretir. İnsan onayı + canonical Collection create
        // olmadan isMatched/matchedCaseId/matchedAt receipt fact'i gibi persist edilmez.
        this.logger.log(`Banka eşleştirme adayı: ${transaction.referenceNo} -> ${fileNumber}`);
        return false;
      }
    }

    return false;
  }

  // ==================== TRANSFER ====================

  /**
   * EFT/Havale gönder
   */
  async sendTransfer(tenantId: string, request: TransferRequest, accountFilter?: Prisma.BankAccountWhereInput): Promise<TransferResult> {
    // Gönderen hesabı bul
    const fromAccount = await this.db.bankAccount.findFirst({
      where: {
        tenantId,
        iban: request.fromIban.replace(/\s/g, '').toUpperCase(),
        isActive: true,
        ...accountFilter,
      },
    });

    if (!fromAccount) {
      return {
        success: false,
        errorCode: 'ACCOUNT_NOT_FOUND',
        errorMessage: 'Gönderen hesap bulunamadı',
      };
    }

    if (!fromAccount.isIntegrated || !fromAccount.integrationProvider) {
      return {
        success: false,
        errorCode: 'NOT_INTEGRATED',
        errorMessage: 'Bu hesap için banka entegrasyonu aktif değil',
      };
    }

    const provider = fromAccount.integrationProvider as BankProvider;

    // Log başlat
    const log = await this.db.bankIntegrationLog.create({
      data: {
        tenantId,
        bankAccountId: fromAccount.id,
        action: 'TRANSFER',
        provider,
        status: 'PENDING',
        requestData: request as any,
      },
    });

    try {
      const result = await this.executeTransfer(provider, request);

      // Log güncelle
      await this.db.bankIntegrationLog.update({
        where: { id: log.id },
        data: {
          status: result.success ? 'SUCCESS' : 'FAILED',
          errorCode: result.errorCode,
          errorMessage: result.errorMessage,
          responseData: result as any,
          completedAt: new Date(),
        },
      });

      return result;
    } catch (error: any) {
      await this.db.bankIntegrationLog.update({
        where: { id: log.id },
        data: {
          status: 'FAILED',
          errorMessage: error.message,
          completedAt: new Date(),
        },
      });

      return {
        success: false,
        errorCode: 'TRANSFER_ERROR',
        errorMessage: error.message,
      };
    }
  }

  // ==================== BANKA API'LERİ ====================

  private async queryBalance(provider: BankProvider, iban: string): Promise<BankBalance> {
    switch (provider) {
      case 'garanti':
        return this.queryBalanceGaranti(iban);
      case 'akbank':
        return this.queryBalanceAkbank(iban);
      case 'isbank':
        return this.queryBalanceIsbank(iban);
      default:
        return this.queryBalanceMock(iban);
    }
  }

  private async fetchTransactions(
    provider: BankProvider,
    iban: string,
    startDate: Date,
    endDate: Date,
  ): Promise<BankTransactionData[]> {
    switch (provider) {
      case 'garanti':
        return this.fetchTransactionsGaranti(iban, startDate, endDate);
      case 'akbank':
        return this.fetchTransactionsAkbank(iban, startDate, endDate);
      case 'isbank':
        return this.fetchTransactionsIsbank(iban, startDate, endDate);
      default:
        return this.fetchTransactionsMock(iban, startDate, endDate);
    }
  }

  private async executeTransfer(provider: BankProvider, request: TransferRequest): Promise<TransferResult> {
    switch (provider) {
      case 'garanti':
        return this.transferGaranti(request);
      case 'akbank':
        return this.transferAkbank(request);
      case 'isbank':
        return this.transferIsbank(request);
      default:
        return this.transferMock(request);
    }
  }

  // ==================== GARANTİ BBVA ====================

  private async queryBalanceGaranti(iban: string): Promise<BankBalance> {
    // Garanti API entegrasyonu
    // Gerçek implementasyonda Garanti API'si çağrılacak
    this.logger.log(`[GARANTI] Bakiye sorgusu: ${maskIban(iban)}`);
    return this.queryBalanceMock(iban);
  }

  private async fetchTransactionsGaranti(iban: string, startDate: Date, endDate: Date): Promise<BankTransactionData[]> {
    this.logger.log(`[GARANTI] Hareket sorgusu: ${maskIban(iban)}`);
    return this.fetchTransactionsMock(iban, startDate, endDate);
  }

  private async transferGaranti(request: TransferRequest): Promise<TransferResult> {
    this.logger.log(`[GARANTI] Transfer: ${request.amount} ${request.currency}`);
    return this.transferMock(request);
  }

  // ==================== AKBANK ====================

  private async queryBalanceAkbank(iban: string): Promise<BankBalance> {
    this.logger.log(`[AKBANK] Bakiye sorgusu: ${maskIban(iban)}`);
    return this.queryBalanceMock(iban);
  }

  private async fetchTransactionsAkbank(iban: string, startDate: Date, endDate: Date): Promise<BankTransactionData[]> {
    this.logger.log(`[AKBANK] Hareket sorgusu: ${maskIban(iban)}`);
    return this.fetchTransactionsMock(iban, startDate, endDate);
  }

  private async transferAkbank(request: TransferRequest): Promise<TransferResult> {
    this.logger.log(`[AKBANK] Transfer: ${request.amount} ${request.currency}`);
    return this.transferMock(request);
  }

  // ==================== İŞ BANKASI ====================

  private async queryBalanceIsbank(iban: string): Promise<BankBalance> {
    this.logger.log(`[ISBANK] Bakiye sorgusu: ${maskIban(iban)}`);
    return this.queryBalanceMock(iban);
  }

  private async fetchTransactionsIsbank(iban: string, startDate: Date, endDate: Date): Promise<BankTransactionData[]> {
    this.logger.log(`[ISBANK] Hareket sorgusu: ${maskIban(iban)}`);
    return this.fetchTransactionsMock(iban, startDate, endDate);
  }

  private async transferIsbank(request: TransferRequest): Promise<TransferResult> {
    this.logger.log(`[ISBANK] Transfer: ${request.amount} ${request.currency}`);
    return this.transferMock(request);
  }

  // ==================== MOCK ====================

  private async queryBalanceMock(iban: string): Promise<BankBalance> {
    throw new ServiceUnavailableException({ code: BANK_INTEGRATION_UNAVAILABLE, message: BANK_INTEGRATION_UNAVAILABLE_MESSAGE });
  }

  private async fetchTransactionsMock(iban: string, startDate: Date, endDate: Date): Promise<BankTransactionData[]> {
    throw new ServiceUnavailableException({ code: BANK_INTEGRATION_UNAVAILABLE, message: BANK_INTEGRATION_UNAVAILABLE_MESSAGE });
  }

  private async transferMock(request: TransferRequest): Promise<TransferResult> {
    return {
      success: false,
      errorCode: BANK_INTEGRATION_UNAVAILABLE,
      errorMessage: BANK_INTEGRATION_UNAVAILABLE_MESSAGE,
    };
  }

  // ==================== HELPERS ====================

  private isValidIban(iban: string): boolean {
    // Basit IBAN doğrulama
    const ibanRegex = /^TR\d{24}$/;
    return ibanRegex.test(iban);
  }

  /**
   * Eşleşmemiş işlemleri getir
   */
  async getUnmatchedTransactions(tenantId: string, limit = 50, accountFilter?: Prisma.BankAccountWhereInput) {
    return this.db.bankTransaction.findMany({
      where: {
        tenantId,
        isMatched: false,
        transactionType: 'INCOMING',
        ...(accountFilter ? { bankAccount: accountFilter } : {}),
      },
      ...(f03.limited ? { select: f03.unmatched } : { include: {
        bankAccount: {
          select: { bankName: true, iban: true },
        },
      } }),
      orderBy: { transactionDate: 'desc' },
      take: limit,
    });
  }

  /**
   * İstatistikleri getir
   */
  async getStats(tenantId: string) {
    const [
      totalAccounts,
      integratedAccounts,
      totalTransactions,
      unmatchedTransactions,
      totalIncoming,
      totalOutgoing,
    ] = await Promise.all([
      this.db.bankAccount.count({ where: { tenantId, isActive: true } }),
      this.db.bankAccount.count({ where: { tenantId, isActive: true, isIntegrated: true } }),
      this.db.bankTransaction.count({ where: { tenantId } }),
      this.db.bankTransaction.count({ where: { tenantId, isMatched: false, transactionType: 'INCOMING' } }),
      this.db.bankTransaction.aggregate({
        where: { tenantId, transactionType: 'INCOMING' },
        _sum: { amount: true },
      }),
      this.db.bankTransaction.aggregate({
        where: { tenantId, transactionType: 'OUTGOING' },
        _sum: { amount: true },
      }),
    ]);

    return {
      totalAccounts,
      integratedAccounts,
      totalTransactions,
      unmatchedTransactions,
      totalIncoming: Number(totalIncoming._sum.amount || 0),
      totalOutgoing: Number(totalOutgoing._sum.amount || 0),
    };
  }
}
