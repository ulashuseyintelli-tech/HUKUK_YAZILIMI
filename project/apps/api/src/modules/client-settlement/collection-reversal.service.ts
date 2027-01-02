import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AccountingJournalWriterService } from '../accounting-journal';
import type { ActionHandlerContext } from '../icrabot/v28-engine/action-handler.service';
import { COLLECTION_CANCELLED_DISPOSITION_REASON } from '../collection/collection-cancel-executor';
import { reversePostedDispositionLineJournals, writeReimbursementReversals } from './disposition-reversal-entries';

interface ExactPayoutAllocation {
  id: string;
  tenantId: string;
  caseId: string;
  caseClientId: string;
  clientPayoutId: string;
  collectionId: string;
  collectionDispositionId: string;
  collectionDispositionLineId: string;
  amount: unknown;
  currency: string;
}

interface PostedDispositionForReversal {
  id: string;
  tenantId: string;
  caseId: string;
  caseClientId: string | null;
  collectionId: string;
  status: string;
  currency: string;
  manualReversalRequiredAt: Date | null;
  manualReversalReason: string | null;
}

/**
 * F04: post() HENUZ calismamis sayilan durumlar. Pre-post -> REVERSED gecisi YALNIZ bu
 * kumedeyken gecerlidir ve kosullu (CAS) yazilir; POSTED bu kumede DEGILDIR.
 */
const PRE_POST_REVERSIBLE_STATUSES = [
  'HELD_PENDING_DISTRIBUTION',
  'DISTRIBUTION_RECOMMENDED',
  'DISTRIBUTION_APPROVED',
] as const;

/** Status-dispatch girdisi - POSTED daliyla AYNI select shape'i. */
type DispositionReversalCandidate = PostedDispositionForReversal;

interface ManualReversalTransaction {
  collectionDisposition: {
    update(args: unknown): Promise<unknown>;
  };
  clientPayoutAllocation: {
    findMany(args: unknown): Promise<ExactPayoutAllocation[]>;
  };
  clientPayoutManualReversal: {
    upsert(args: unknown): Promise<unknown>;
  };
}
/**
 * M1R reversal sonucu. `outcome` davranÄ±ÅŸ matrisini birebir yansÄ±tÄ±r; handler bu nesneyi
 * dÃ¶ndÃ¼rÃ¼r â†’ ActionHandlerService dispatch'i markDone (success:true) yapar ve sonucu
 * timeline/factstore feedback'ine yazar. (BaÅŸarÄ± = THROW etmemek; bu dÃ¶nÃ¼ÅŸ deÄŸeri
 * outbox success/fail'Ä± belirlemez, yalnÄ±z feedback/audit izidir.)
 */
export type ReverseOutcome =
  | 'reversed'
  | 'skip-no-disposition'
  | 'skip-already-reversed'
  | 'skip-already-cancelled'
  | 'posted-manual-reversal-required'
  | 'skip-missing-collection-id'
  | 'skip-unsupported-status';

export interface ReverseResult {
  outcome: ReverseOutcome;
  dispositionId?: string;
  previousStatus?: string;
  /** POSTED senaryosu: finansal reversal M1R kapsamÄ± DIÅI â†’ manuel iÅŸlem sinyali. */
  manualReversalRequired?: boolean;
  /** FU1: POSTED marker ZATEN konmuÅŸtu (ikinci PAYMENT_REVERSED) â†’ idempotent, overwrite YOK. */
  alreadyMarked?: boolean;
  /** Reversal'Ä± tetikleyen outbox action id (provenance). FU1'den itibaren POSTED'de kalÄ±cÄ± kolona da yazÄ±lÄ±r. */
  reversalSourceEventId?: string;
  /** F04: pre-post CAS kaybedildi; kayit yeniden okunup durum yeniden degerlendirildi. */
  revalidatedAfterConflict?: boolean;
}

/**
 * TM3 M1R â€” PAYMENT_REVERSED Disposition Handler (Claude domaini).
 *
 * KÃ¶prÃ¼nÃ¼n TERS yÃ¶nlÃ¼ (reversal) tÃ¼ketici tarafÄ±: CODEX `CollectionService.cancel()` bir
 * PAYMENT_REVERSED outbox event'i Ã¼rettiÄŸinde (TM3-S2), bu servis ilgili CollectionDisposition'Ä±
 * GÃœVENLÄ° ÅŸekilde kapatÄ±r / no-op consume eder. AmaÃ§: `EVENT_PUBLISHED:PAYMENT_REVERSED` action'Ä±
 * "no-handler" yoluna dÃ¼ÅŸÃ¼p sonsuz retry-poison Ã¼retmesin (handler yoksa dispatch erken success:false
 * dÃ¶ner ve action attemptCount artmadan pending kalÄ±r â†’ processPendingActions tekrar tekrar seÃ§er).
 *
 * KÄ°LÄ°TLÄ° KARAR (UlaÅŸ, 2026-06-27): POSTED disposition KÃ–R ÅEKÄ°LDE `REVERSED` YAPILMAZ ve status
 * DEÄÄ°ÅMEZ (POSTED kalÄ±r). POSTED, M2'nin proceeds satÄ±rlarÄ±nÄ± (ve ClientStatement okumasÄ±nÄ±) Ã¼rettiÄŸi
 * anlamÄ±na gelebilir; yalnÄ±z status deÄŸiÅŸtirmek finansal hakikati dÃ¼zeltmez (ekstre hÃ¢lÃ¢ satÄ±rÄ± gÃ¶sterir).
 * Bu yuzden POSTED -> journal storno + handled consume + "manual-reversal-required" sinyali;
 * ClientStatement/BalanceLedger/payout/legal allocation boundary manuel kalir.
 * FU1 (2026-06-27): bu sinyal artÄ±k KALICI kolona persist edilir (manualReversalRequiredAt/Reason/
 * SourceActionId) â†’ operasyonel gÃ¶rÃ¼nÃ¼rlÃ¼k (takip kaÃ§aÄŸÄ± Ã¶nlenir); idempotent (bir kez iÅŸaretlenir).
 *
 * SÄ±nÄ±r (boundary Â§1-12 + M1R/FU1 contract):
 *  - ClientStatement / BalanceLedger / payout / legal allocation (TBK100) tarafÄ±na DOKUNMAZ.
 *  - CollectionService.create/cancel davranÄ±ÅŸÄ±nÄ± DEÄÄ°ÅTÄ°RMEZ; PAYMENT_RECEIVED payload kontratÄ±nÄ± bozmaz.
 *  - clientId VARSAYMAZ; CASE_CREDITOR_CLUSTER kuralÄ±na dokunmaz.
 *  - tenantId zorunlu (outbox satÄ±rÄ±ndan); collectionId @unique ile disposition bulunur; tenant/case
 *    uyuÅŸmazlÄ±ÄŸÄ± fail-closed (mutasyon YOK, gÃ¶rÃ¼nÃ¼r hata â†’ dead-letter).
 *  - HELD_PENDING_DISTRIBUTION â†’ yalnÄ±z `status = REVERSED` (DRAFT/HELD = kanonik enum). POSTED â†’
 *    status KORUNUR, yalnÄ±z FU1 marker alanlarÄ± yazÄ±lÄ±r (additive migration: FU1).
 */
@Injectable()
export class CollectionReversalService {
  private readonly logger = new Logger(CollectionReversalService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly journalWriter: AccountingJournalWriterService = new AccountingJournalWriterService(prisma),
  ) {}

  /**
   * Ã‡aÄŸrÄ±ldÄ±ÄŸÄ± yerler:
   *  - PaymentReversedRegistrar.onModuleInit() â†’ ActionHandlerService 'EVENT_PUBLISHED:PAYMENT_REVERSED' handler (collection cancel downstream reversal consume)
   */
  async reverseFromPaymentReversed(
    payload: Record<string, any>,
    caseId: string,
    context?: ActionHandlerContext,
  ): Promise<ReverseResult> {
    // Boundary invariant: tenantId outbox satÄ±rÄ±ndan (IcrabotOutboxAction.tenantId) thread edilir.
    // Infra invariant (outbox.tenantId NOT NULL) â†’ pratikte hiÃ§ tetiklenmez; tip daraltmasÄ± + fail-closed.
    const tenantId = context?.tenantId;
    if (!tenantId) {
      throw new Error('outbox context.tenantId yok â€” tenant doÄŸrulanmadan reversal iÅŸlenmez');
    }

    const collectionId: string | undefined = payload?.collectionId;
    if (!collectionId) {
      // Malformed reversal payload: hiÃ§bir disposition'a map EDÄ°LEMEZ â†’ poison ÃœRETME.
      // handled no-op (success) + structured warn (sessiz yutma DEÄÄ°L â€” gÃ¶rÃ¼nÃ¼r kalÄ±r).
      this.logger.warn(
        `PAYMENT_REVERSED payload.collectionId yok (tenant=${tenantId}, case=${caseId}, ` +
          `srcEvent=${context?.actionId}) â€” handled no-op (reverse edilecek hedef yok)`,
      );
      return { outcome: 'skip-missing-collection-id' };
    }

    // collectionId @unique â†’ tek disposition. Tenant/case doÄŸrulamasÄ± KODDA yapÄ±lÄ±r:
    // null ise "henÃ¼z draft yok" (benign) ile "cross-tenant" (anomali) ayrÄ±mÄ± iÃ§in unscoped okunur,
    // sonra tenant/case kodda karÅŸÄ±laÅŸtÄ±rÄ±lÄ±r.
    const disp = await this.prisma.collectionDisposition.findUnique({
      where: { collectionId },
      // FU1: manualReversalRequiredAt POSTED idempotency kontrolÃ¼ iÃ§in seÃ§ilir (zaten iÅŸaretliyse overwrite YOK).
      select: {
        id: true,
        tenantId: true,
        caseId: true,
        caseClientId: true,
        collectionId: true,
        status: true,
        currency: true,
        manualReversalRequiredAt: true,
        manualReversalReason: true,
      },
    });

    if (!disp) {
      // PAYMENT_RECEIVED hiÃ§ draft AÃ‡MAMIÅ olabilir (collection CONFIRMED deÄŸildi / 0 alacaklÄ± /
      // event henÃ¼z iÅŸlenmedi). Reverse edilecek bir ÅŸey yok â†’ idempotent handled skip.
      return { outcome: 'skip-no-disposition' };
    }

    // Cross-tenant / wrong-case integrity guard (fail-closed): disposition BU collection iÃ§in VAR ama
    // baÅŸka tenant/case'e ait â†’ gerÃ§ek bir tutarsÄ±zlÄ±k. Mutasyon YOK; gÃ¶rÃ¼nÃ¼r hata (dead-letter).
    // (Sonsuz poison DEÄÄ°L: handler var â†’ throw markFailed â†’ 8 denemede dead-letter.)
    if (disp.tenantId !== tenantId) {
      throw new Error(
        `Disposition tenant mismatch (fail-closed): collection=${collectionId} ` +
          `disp.tenant=${disp.tenantId} event.tenant=${tenantId}`,
      );
    }
    if (disp.caseId !== caseId) {
      throw new Error(
        `Disposition case mismatch (fail-closed): collection=${collectionId} ` +
          `disp.case=${disp.caseId} event.case=${caseId}`,
      );
    }

    return this.applyReversalByStatus(disp, collectionId, context, false);
  }

  /**
   * F04 status-dispatch. Cagrildigi yerler:
   *  - CollectionReversalService.reverseFromPaymentReversed() (ilk degerlendirme, revalidated=false)
   *  - kendisi (pre-post CAS kaybedildiginde TAM BIR KEZ, revalidated=true) - sinirsiz retry YOK.
   */
  private async applyReversalByStatus(
    disp: DispositionReversalCandidate,
    collectionId: string,
    context: ActionHandlerContext | undefined,
    revalidated: boolean,
  ): Promise<ReverseResult> {
    switch (disp.status) {
      // Kanonik enum'da ayrÄ± 'DRAFT'/'HELD' YOK; aktif taslak durumu = HELD_PENDING_DISTRIBUTION.
      // S8-B FAZ-0: DISTRIBUTION_RECOMMENDED/APPROVED de POSTED-Ã¶ncesi (post() henÃ¼z Ã§alÄ±ÅŸmamÄ±ÅŸ) â†’ HELD ile aynÄ±:
      // gÃ¼venli REVERSED, finansal yan etki YOK. (P4 onay talebi PENDING/APPROVED kalsa da post() disp.status'a
      // baÄŸlÄ± olduÄŸundan artÄ±k Ã§alÄ±ÅŸamaz â†’ orphan zararsÄ±z.)
      case 'HELD_PENDING_DISTRIBUTION':
      case 'DISTRIBUTION_RECOMMENDED':
      case 'DISTRIBUTION_APPROVED': {
        // Aktif taslak/Ã¶neri/onay (POSTED Ã¶ncesi) â†’ gÃ¼venli REVERSED. Finansal taraf YOK (post henÃ¼z Ã§alÄ±ÅŸmamÄ±ÅŸ:
        // proceeds satÄ±rÄ±, ClientStatementLine, BalanceLedger, payout YAZILMAMIÅ). YalnÄ±z status set edilir (migration YOK).
        // F04: KOSULLU gecis (CAS). Kosulsuz `update({where:{id}})` bir POSTED commit'ini EZEBILIYORDU:
        // posting'in satir kilidi cozuldugunde, bayat okumaya dayanan bu yazim POSTED'i REVERSED
        // yapiyor; journal storno + manualReversalRequiredAt + reimbursement REVERSAL yazilmadan
        // kaliyordu. Kapsam (tenant/case/collection) da kosula dahildir.
        const cas = await this.prisma.collectionDisposition.updateMany({
          where: {
            id: disp.id,
            tenantId: disp.tenantId,
            caseId: disp.caseId,
            collectionId,
            status: { in: [...PRE_POST_REVERSIBLE_STATUSES] },
          },
          data: { status: 'REVERSED' },
        });

        if (cas.count === 0) {
          // Yaris kaybedildi: kayit, okuma ile yazim arasinda degisti. Sessiz basari YOK, kor
          // overwrite YOK, sinirsiz retry YOK - guncel kayit BIR KEZ yeniden okunur, kapsam
          // dogrulanir ve durum yeniden degerlendirilir (POSTED ise POSTED tersleme yolu isler).
          return this.revalidateAfterPrePostConflict(disp, collectionId, context, revalidated);
        }

        this.logger.log(
          `CollectionDisposition REVERSED: ${disp.id} (collection=${collectionId}, ` +
            `from=${disp.status}, srcEvent=${context?.actionId})`,
        );
        return {
          outcome: 'reversed',
          dispositionId: disp.id,
          previousStatus: disp.status,
          reversalSourceEventId: context?.actionId,
        };
      }

      case 'REVERSED':
        // Ä°dempotent: aynÄ± reversal iki kez gelse de tekrar yazma yok.
        return { outcome: 'skip-already-reversed', dispositionId: disp.id, previousStatus: disp.status };

      case 'CANCELLED':
        // Zaten kapalÄ± (M2 Ã¶ncesi iptal) â†’ idempotent handled skip.
        return { outcome: 'skip-already-cancelled', dispositionId: disp.id, previousStatus: disp.status };

      case 'POSTED': {
        // KÄ°LÄ°TLÄ°: POSTED kÃ¶r REVERSED YAPILMAZ ve status DEÄÄ°ÅMEZ (POSTED kalÄ±r). M2
        // ClientStatementLine Ã¼retmiÅŸ olabilir; status deÄŸiÅŸtirmek finansal hakikati dÃ¼zeltmez.
        // P0-2A: posted disposition line journal etkisi generic storno ile terslenir;
        // ClientStatement/BalanceLedger/payout taraflari otomatik yazilmaz. FU1: manuel
        // reversal sinyali artÄ±k KALICI kolona persist edilir (operasyonel gÃ¶rÃ¼nÃ¼rlÃ¼k â€” takip kaÃ§aÄŸÄ± Ã¶nlenir).
        // Iptal, isareti kendi isleminde koyar (COLLECTION_CANCELLED_DISPOSITION_REASON); o isaret "islendi" demek DEGILDIR:
        // ters fisler ve odeme takibi burada, ilk kez yazilir. Isaretin zamani korunur, neden ve olay kimligi tamamlanir.
        const alreadyMarked = Boolean(disp.manualReversalRequiredAt) && disp.manualReversalReason !== COLLECTION_CANCELLED_DISPOSITION_REASON;
        const workflowCount = await this.prisma.$transaction(async (tx) => {
          // Yeni iptallerde ikisi de iptalle aynı işlemde yazılmıştır (collection-cancel-executor); burada yalnız eksik kalan yazılır.
          const target = { id: disp.id, tenantId: disp.tenantId, caseId: disp.caseId, collectionId };
          await reversePostedDispositionLineJournals(tx, this.journalWriter, target, { userId: null, ref: context?.actionId ?? null });

          if (!alreadyMarked) {
            const reason =
              'PAYMENT_REVERSED POSTED disposition\'a geldi - posted journal storno yazildi; ClientStatement/' +
              'BalanceLedger/payout manual boundary; status POSTED kalir.';
            await (tx as ManualReversalTransaction).collectionDisposition.update({
              where: { id: disp.id },
              data: {
                manualReversalRequiredAt: disp.manualReversalRequiredAt ?? new Date(),
                manualReversalReason: reason,
                manualReversalSourceActionId: context?.actionId ?? null,
              },
            });
          }

          // FAZ-1b: reimbursement application REVERSAL simetrisi â€” POSTED disposition reverse edilirken her APPLY
          // iÃ§in bir REVERSAL row (idempotent) â†’ computeExpenseRemaining geri artar. YalnÄ±z expense projection
          // unwind; ExpenseRequest.paidTotal / payout / TM47 manual-reversal akÄ±ÅŸÄ±na DOKUNMAZ.
          await writeReimbursementReversals(tx, this.journalWriter, target, null);

          return this.createExactPriorPayoutManualReversals(
            tx as ManualReversalTransaction,
            disp as PostedDispositionForReversal,
            collectionId,
            context,
          );
        });

        if (alreadyMarked) {
          // Ä°dempotent: marker ZATEN konmuÅŸ (Ã¶r. ikinci PAYMENT_REVERSED). Overwrite YOK â€” ilk
          // tetikleyen kayÄ±t (zaman/sebep/sourceActionId) korunur; TM47D-3 yine de eksik exact
          // prior-payout workflow kaydÄ±nÄ± dedupeKey ile idempotent ÅŸekilde aÃ§abilir.
          this.logger.warn(
            `MANUAL_REVERSAL_REQUIRED (zaten iÅŸaretli): POSTED disposition ${disp.id} ` +
              `(collection=${collectionId}, srcEvent=${context?.actionId}, exactWorkflows=${workflowCount}) â€” ` +
              `marker korundu, exact workflow idempotent kontrol edildi.`,
          );
          return {
            outcome: 'posted-manual-reversal-required',
            dispositionId: disp.id,
            previousStatus: disp.status,
            manualReversalRequired: true,
            alreadyMarked,
          };
        }

        this.logger.warn(
          `MANUAL_REVERSAL_REQUIRED: POSTED disposition ${disp.id} (collection=${collectionId}, ` +
            `srcEvent=${context?.actionId}) â€” PAYMENT_REVERSED consume edildi; status POSTED korundu, ` +
            `kalici marker yazildi, exactWorkflows=${workflowCount}; statement/balance/payout manuel boundary.`,
        );
        return {
          outcome: 'posted-manual-reversal-required',
          dispositionId: disp.id,
          previousStatus: disp.status,
          manualReversalRequired: true,
          reversalSourceEventId: context?.actionId,
        };
      }

      default:
        // Bilinmeyen/gelecekte eklenmiÅŸ status â†’ mutasyon YOK; handled skip + warn (poison YOK).
        this.logger.warn(
          `PAYMENT_REVERSED: desteklenmeyen disposition status=${disp.status} (id=${disp.id}, ` +
            `collection=${collectionId}) â€” handled no-op`,
        );
        return { outcome: 'skip-unsupported-status', dispositionId: disp.id, previousStatus: disp.status };
    }
  }
  /// <remarks>
  /// Ã‡aÄŸrÄ±ldÄ±ÄŸÄ± yerler:
  /// - CollectionReversalService.reverseFromPaymentReversed() â†’ PAYMENT_REVERSED POSTED disposition exact prior payout workflow creation
  /// </remarks>

  /// <remarks>
  /// Cagrildigi yerler:
  /// - CollectionReversalService.reverseFromPaymentReversed() -> PAYMENT_REVERSED POSTED disposition journal storno
  /// </remarks>
  /**
   * F04: pre-post CAS kaybedildiginde guncel kaydi TEK KEZ yeniden okur, kapsami dogrular ve
   * durumu yeniden degerlendirir. Ikinci kez de pre-post cikarsa gorunur hata (dead-letter) -
   * sessiz basari URETILMEZ.
   *
   * Cagrildigi yerler:
   *  - CollectionReversalService.applyReversalByStatus() -> pre-post dali, cas.count === 0
   */
  private async revalidateAfterPrePostConflict(
    disp: DispositionReversalCandidate,
    collectionId: string,
    context: ActionHandlerContext | undefined,
    revalidated: boolean,
  ): Promise<ReverseResult> {
    if (revalidated) {
      throw new ConflictException(
        `PAYMENT_REVERSED: disposition ${disp.id} yeniden degerlendirmeden sonra da beklenen ` +
          `pre-post durumunda degil (collection=${collectionId}) - handled EDILMEDI`,
      );
    }

    const fresh = await this.prisma.collectionDisposition.findUnique({
      where: { collectionId },
      select: {
        id: true,
        tenantId: true,
        caseId: true,
        caseClientId: true,
        collectionId: true,
        status: true,
        currency: true,
        manualReversalRequiredAt: true,
        manualReversalReason: true,
      },
    });

    if (!fresh) {
      throw new ConflictException(
        `PAYMENT_REVERSED: disposition ${disp.id} CAS kaybindan sonra bulunamadi (collection=${collectionId})`,
      );
    }

    // Kapsam yeniden dogrulanir (fail-closed) - ilk okumadaki tenant/case guard'larinin esi.
    if (fresh.tenantId !== disp.tenantId || fresh.caseId !== disp.caseId || fresh.id !== disp.id) {
      throw new Error(
        `Disposition scope mismatch (fail-closed, revalidation): collection=${collectionId} ` +
          `expected=${disp.tenantId}/${disp.caseId}/${disp.id} got=${fresh.tenantId}/${fresh.caseId}/${fresh.id}`,
      );
    }

    this.logger.warn(
      `PAYMENT_REVERSED pre-post CAS kaybedildi: disposition ${disp.id} ` +
        `(collection=${collectionId}, okunan=${disp.status}, guncel=${fresh.status}, ` +
        `srcEvent=${context?.actionId}) - durum yeniden degerlendiriliyor.`,
    );

    const result = await this.applyReversalByStatus(fresh, collectionId, context, true);
    return { ...result, revalidatedAfterConflict: true };
  }

  private async createExactPriorPayoutManualReversals(
    tx: ManualReversalTransaction,
    disp: PostedDispositionForReversal,
    collectionId: string,
    context?: ActionHandlerContext,
  ): Promise<number> {
    const allocationWhere: Record<string, unknown> = {
      tenantId: disp.tenantId,
      caseId: disp.caseId,
      collectionId,
      collectionDispositionId: disp.id,
      currency: disp.currency,
      clientPayout: { status: 'RECORDED' },
    };
    if (disp.caseClientId) {
      allocationWhere.caseClientId = disp.caseClientId;
    }

    const allocations = await tx.clientPayoutAllocation.findMany({
      where: allocationWhere,
      select: {
        id: true,
        tenantId: true,
        caseId: true,
        caseClientId: true,
        clientPayoutId: true,
        collectionId: true,
        collectionDispositionId: true,
        collectionDispositionLineId: true,
        amount: true,
        currency: true,
      },
      orderBy: [{ clientPayoutId: 'asc' }, { collectionDispositionLineId: 'asc' }],
    });

    for (const allocation of allocations) {
      const dedupeKey = this.exactManualReversalDedupeKey(allocation.tenantId, collectionId, allocation.id);
      await tx.clientPayoutManualReversal.upsert({
        where: { dedupeKey },
        update: {},
        create: {
          tenantId: allocation.tenantId,
          caseId: allocation.caseId,
          caseClientId: allocation.caseClientId,
          amount: allocation.amount,
          currency: allocation.currency,
          status: 'OPEN',
          confidence: 'EXACT',
          dedupeKey,
          sourceActionId: context?.actionId ?? null,
          collectionId: allocation.collectionId,
          collectionDispositionId: allocation.collectionDispositionId,
          collectionDispositionLineId: allocation.collectionDispositionLineId,
          clientPayoutId: allocation.clientPayoutId,
          clientPayoutAllocationId: allocation.id,
          openedById: null,
          note: 'PAYMENT_REVERSED sonrasÄ± exact prior payout manual reversal workflow.',
          metadata: {
            source: 'PAYMENT_REVERSED',
            actionType: context?.actionType ?? null,
          },
        },
      });
    }

    return allocations.length;
  }

  /// <remarks>
  /// Ã‡aÄŸrÄ±ldÄ±ÄŸÄ± yerler:
  /// - CollectionReversalService.createExactPriorPayoutManualReversals() â†’ ClientPayoutManualReversal unique dedupe key Ã¼retimi
  /// </remarks>
  private exactManualReversalDedupeKey(tenantId: string, collectionId: string, allocationId: string): string {
    return `payment-reversed:exact:${tenantId}:${collectionId}:${allocationId}`;
  }
}
