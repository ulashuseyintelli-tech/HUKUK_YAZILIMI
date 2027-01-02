import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { ClientPayoutManualReversalClosureMethod, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AccountingJournalWriterService, buildAccountingJournal, validateJournalDraft, type ValidatedJournalEntryDraft } from '../accounting-journal';
import { AuditService } from '../audit/audit.service';
import { requireAdvanceEvidence } from '../case-balance/advance-evidence';
import { lockExecutionActorRows } from '../office-approval/office-approval-execution-authority';
import { isOfficeAdminCapacity, capacityFromUser } from '../policy-engine/effective-permission-mapping';
import { assertClientFinanceOfRecordInTx } from '../work-scope-permission/client-finance-scope.guard';
import { payoutLockKey } from './payout-lock';
import { CloseClientPayoutManualReversalDto } from './dto/close-client-payout-manual-reversal.dto';

const REVERSAL_SELECT = {
  id: true,
  tenantId: true,
  caseId: true,
  caseClientId: true,
  amount: true,
  currency: true,
  status: true,
  closureMethod: true,
  confidence: true,
  collectionId: true,
  collectionDispositionId: true,
  collectionDispositionLineId: true,
  clientPayoutId: true,
  clientPayoutAllocationId: true,
  openedAt: true,
  closedAt: true,
  closedById: true,
  closureNote: true,
  evidenceRef: true,
} as const;

type ClientPayoutManualReversalView = Prisma.ClientPayoutManualReversalGetPayload<{
  select: typeof REVERSAL_SELECT;
}>;

interface NormalizedClosureInput {
  closureMethod: ClientPayoutManualReversalClosureMethod;
  closureNote: string | null;
  evidenceRef: string | null;
}

/**
 * TM47D-4 — ClientPayoutManualReversal closure service.
 *
 * Takibi kapatır ve denetim kaydını yazar; ödeme, pay, tahsilat, dağıtım işareti ve mahsup satırlarını değiştirmez. Yalnız REFUND
 * (müvekkil parayı iade etti) para hareketidir: dayanak evrakıyla ve AYNI işlemde yevmiyeye girer; bakiye, özet ve ekstre iadeyi o
 * fişten okur. OFFSET (sonraki ödemeden düşülecek) borcu açık bırakır, fiş yazmaz.
 */
@Injectable()
export class ClientPayoutManualReversalService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly journalWriter: AccountingJournalWriterService = new AccountingJournalWriterService(prisma),
  ) {}

  /// <remarks>
  /// Cagrildigi yerler:
  /// - ClientPayoutManualReversalController.close() -> POST /client-payout-manual-reversals/:id/close (manuel reversal workflow kapatma)
  /// </remarks>
  async close(
    tenantId: string,
    actorUserId: string,
    manualReversalId: string,
    dto: CloseClientPayoutManualReversalDto,
  ): Promise<ClientPayoutManualReversalView> {
    if (!tenantId) throw new BadRequestException('tenantId yok');
    if (!actorUserId) throw new BadRequestException('actor user id yok');
    if (!manualReversalId) throw new BadRequestException('manual reversal id yok');

    await this.assertOfficeAdmin(actorUserId);
    const input = this.normalizeClosureInput(dto);
    const closedAt = new Date();

    return this.prisma.$transaction(async (tx) => {
      await assertClientFinanceOfRecordInTx(tx, tenantId, actorUserId, 'clientPayoutManualReversal', manualReversalId); // Soru 17 (B): kapıdan sonra geri alınan izin burada görülür
      await lockExecutionActorRows(tx, actorUserId);
      await this.assertOfficeAdmin(actorUserId, tx); // rütbe, kapıdan sonra düşürüldüyse burada görülür
      const existing = await tx.clientPayoutManualReversal.findFirst({
        where: { id: manualReversalId, tenantId },
        select: REVERSAL_SELECT,
      });

      if (!existing) {
        throw new NotFoundException('Manual reversal workflow bulunamadi');
      }
      if (existing.status !== 'OPEN') {
        throw new ConflictException({
          code: 'CLIENT_PAYOUT_MANUAL_REVERSAL_NOT_CLOSABLE',
          message: 'Yalniz OPEN manual reversal workflow kapatilabilir',
          status: existing.status,
        });
      }

      if (input.closureMethod === 'REFUND') {
        // Ödenebilir tutarı değiştirir: müvekkile ödeme ve mahsupla aynı kilit
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${payoutLockKey(tenantId, existing.caseId, existing.caseClientId, existing.currency)}))`;
        const link = await tx.caseClient.findFirst({ where: { id: existing.caseClientId, caseId: existing.caseId }, select: { clientId: true } });
        await requireAdvanceEvidence(tx, { tenantId, caseId: existing.caseId, userId: actorUserId, ...(link ? { clientIds: [link.clientId] } : {}) }, input.evidenceRef);
      }

      const updated = await tx.clientPayoutManualReversal.updateMany({
        where: { id: manualReversalId, tenantId, status: 'OPEN' },
        data: {
          status: 'CLOSED',
          closureMethod: input.closureMethod,
          closedAt,
          closedById: actorUserId,
          closureNote: input.closureNote,
          evidenceRef: input.evidenceRef,
        },
      });

      if (updated.count !== 1) {
        throw new ConflictException({
          code: 'CLIENT_PAYOUT_MANUAL_REVERSAL_NOT_CLOSABLE',
          message: 'Manual reversal workflow artik kapatilabilir durumda degil',
        });
      }

      const closed = await tx.clientPayoutManualReversal.findFirstOrThrow({
        where: { id: manualReversalId, tenantId },
        select: REVERSAL_SELECT,
      });

      if (input.closureMethod === 'REFUND') await this.writeRefundJournal(tx, existing, actorUserId, closedAt);

      await this.audit.logInTransaction(tx, {
        tenantId,
        action: 'CLIENT_PAYOUT_MANUAL_REVERSAL_CLOSED',
        entityType: 'ClientPayoutManualReversal',
        entityId: manualReversalId,
        userId: actorUserId,
        description: `Client payout manual reversal closed with ${input.closureMethod}`,
        oldValues: {
          status: existing.status,
          closureMethod: existing.closureMethod,
          closedAt: existing.closedAt,
          closedById: existing.closedById,
          evidenceRef: existing.evidenceRef,
        },
        newValues: {
          status: 'CLOSED',
          closureMethod: input.closureMethod,
          closedAt: closedAt.toISOString(),
          closedById: actorUserId,
          evidenceRef: input.evidenceRef,
          closureNotePresent: Boolean(input.closureNote),
          closureNoteLength: input.closureNote?.length ?? 0,
        },
        metadata: {
          manualReversalId,
          tenantId,
          caseId: existing.caseId,
          caseClientId: existing.caseClientId,
          clientPayoutId: existing.clientPayoutId,
          clientPayoutAllocationId: existing.clientPayoutAllocationId,
          collectionId: existing.collectionId,
          collectionDispositionId: existing.collectionDispositionId,
          collectionDispositionLineId: existing.collectionDispositionLineId,
          closureMethod: input.closureMethod,
          closedById: actorUserId,
          evidenceRef: input.evidenceRef,
          amount: existing.amount.toString(),
          currency: existing.currency,
          closureNotePresent: Boolean(input.closureNote),
          authorizationMode: 'DIRECT_OFFICE_ADMIN_CAPABILITY',
        },
      });

      return closed;
    });
  }

  /**
   * İadenin fişi: kasa borçlanır, müvekkile borç alacaklanır (ödeme fişinin tersi yönde, yalnız geri gelen pay kadar).
   *
   * <remarks>Çağrıldığı yerler: ClientPayoutManualReversalService.close() → REFUND kapanışı.</remarks>
   */
  private async writeRefundJournal(tx: Prisma.TransactionClient, row: ClientPayoutManualReversalView, actorUserId: string, closedAt: Date): Promise<void> {
    if (!row.clientPayoutId) {
      throw new ConflictException({ code: 'CLIENT_PAYOUT_REFUND_SOURCE_MISSING', message: 'İade kaydedilmedi: hangi ödemenin iade edildiği kayıtlı değil.' });
    }
    const at = closedAt.toISOString();
    const built = buildAccountingJournal({
      tenantId: row.tenantId, sourceType: 'CLIENT_PAYOUT', sourceId: row.id, sourceVersion: `${at}:${row.id}`, sourceAction: 'refunded', occurredAt: at, effectiveDate: at.slice(0, 10),
      actorId: actorUserId, currency: row.currency, sourceHash: null, metadata: { status: 'REFUNDED' },
      payload: { amount: row.amount.toString(), caseId: row.caseId, caseClientId: row.caseClientId, clientId: null, payoutId: row.clientPayoutId },
    });
    const validated = built.ok ? validateJournalDraft(built.draft) : built;
    const result = validated.ok ? await this.journalWriter.write({ draft: validated.draft as ValidatedJournalEntryDraft }, tx) : validated;
    if (!result.ok) throw new ConflictException(`İade kaydedilmedi: yevmiye fişi yazılamadı (${result.errors.map((error) => error.code).join(', ')}).`);
  }

  private async assertOfficeAdmin(actorUserId: string, db: Prisma.TransactionClient = this.prisma): Promise<void> {
    const user = await db.user.findUnique({
      where: { id: actorUserId },
      include: { lawyer: { select: { lawyerRank: true } }, staffMember: { select: { staffType: true } } },
    });
    const capacity = capacityFromUser(user);
    if (!isOfficeAdminCapacity(capacity)) {
      throw new ForbiddenException({
        code: 'CLIENT_PAYOUT_MANUAL_REVERSAL_FORBIDDEN',
        message: 'Manual reversal kapatma islemi icin PARTNER/MANAGER (office-admin) yetkisi gerekir',
        requiredCapability: 'OFFICE_ADMIN_FINANCE',
      });
    }
  }

  private normalizeClosureInput(dto: CloseClientPayoutManualReversalDto): NormalizedClosureInput {
    const closureMethod = dto?.closureMethod;
    if (!Object.values(ClientPayoutManualReversalClosureMethod).includes(closureMethod)) {
      throw new BadRequestException('closureMethod gecersiz');
    }

    const closureNote = this.cleanOptionalText(dto.closureNote);
    const evidenceRef = this.cleanOptionalText(dto.evidenceRef);

    if (closureMethod === 'REFUND' && !evidenceRef) {
      throw new BadRequestException('Müvekkilin iadesi için dosyada kayıtlı dayanak evrak seçilmelidir. Kayıt yapılmadı.');
    }
    if (closureMethod === 'OFFSET' && !closureNote) {
      throw new BadRequestException('OFFSET kapanisi icin closureNote gerekir');
    }
    if (closureMethod === 'WAIVER' && (!closureNote || closureNote.length < 20)) {
      throw new BadRequestException('WAIVER kapanisi icin en az 20 karakterlik guclu closureNote gerekir');
    }

    return { closureMethod, closureNote, evidenceRef };
  }

  private cleanOptionalText(value?: string): string | null {
    const cleaned = typeof value === 'string' ? value.trim() : '';
    return cleaned.length > 0 ? cleaned : null;
  }
}
