import { Injectable, Logger, Optional, NotFoundException, BadRequestException, ForbiddenException, ConflictException } from '@nestjs/common';
import { Prisma, CollectionDispositionLineType, OfficeApprovalStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { assertNoActiveCollectionAllocationHold } from '../collection/collection-allocation-hold';
import { OfficeApprovalService } from '../office-approval/office-approval.service';
import {
  AccountingJournalWriterService,
  buildAccountingJournal,
  validateJournalDraft,
  type AccountingAccountCode,
  type CollectionDispositionExpenseApplicationJournalSource,
  type CollectionDispositionLineJournalSource,
  type DistributionDebitAccountCode,
  type ValidatedJournalEntryDraft,
} from '../accounting-journal';
import { PostDispositionDto } from './dto/post-disposition.dto';
import {
  PREPARE_ELIGIBILITY_INCLUDE,
  isPrepareEligibleUser,
} from '../client-financial-disclosure/client-financial-disclosure-prepare-eligibility';
import { ClientSettlementReadService } from './client-settlement-read.service';
import { sumOpenReimbursementReservations } from './reimbursement-reservation';
import { FinanceApprovalIntentBuilder } from './finance-approval-intent.builder';
import { FinanceRiskEngine } from './finance-risk.engine';
import { FinanceRiskCollectionDispositionInput, FinanceRiskDecision, FinanceRiskEvaluation } from './finance-risk.types';
import { lockExpenseTargets } from './expense-remaining-lock';
import { syncExpenseTasksWithRemaining } from '../expense-request/expense-task-link';
import { closeSettledExpenseApprovals } from '../expense-request/expense-settled-approvals';
import { ExpenseSendApprovalService } from '../client-notification/expense-send-approval.service';
import { actorExpenseScopeWhere } from './expense-visibility';
import { WorkScopePermissionService } from '../work-scope-permission/work-scope-permission.service';
import { assertClientFinanceVisibleInTx, assertFinanceExecutionInTx, isStaffSecondFinanceApprover } from '../work-scope-permission/second-finance-approver';

const HELD = CollectionDispositionLineType.HELD_PENDING_DISTRIBUTION;
/** CLUSTER'da caseClientId zorunlu olan müvekkile-atfedilen tipler. */
const CLIENT_ATTRIBUTED = new Set<CollectionDispositionLineType>([
  CollectionDispositionLineType.CLIENT_PAYABLE,
  CollectionDispositionLineType.CLIENT_EXPENSE_REIMBURSEMENT,
]);
/** S8-B FAZ-1b — ExpenseRequest'i kapatan reimbursement satır tipleri (post()'ta APPLY application yazar). */
const REIMBURSEMENT_TYPES = new Set<CollectionDispositionLineType>([
  CollectionDispositionLineType.CLIENT_EXPENSE_REIMBURSEMENT,
  CollectionDispositionLineType.FIRM_EXPENSE_REIMBURSEMENT,
]);

/**
 * F06 R03 PR-4 — iade satırına bağlanan masraf talebinin ret kodları (kararlı sözleşme; recommend() ve post() aynı kodları verir).
 * Gövde: `{ statusCode: 400, error: 'Bad Request', code, message }` — eski kodsuz 400 gövdesinin üst kümesidir.
 */
export const EXPENSE_REIMBURSEMENT_ERROR = {
  NOT_FOUND: 'EXPENSE_REIMBURSEMENT_NOT_FOUND',
  CANCELLED: 'EXPENSE_REIMBURSEMENT_CANCELLED',
  NOT_APPROVED: 'EXPENSE_REIMBURSEMENT_NOT_APPROVED',
  CURRENCY_MISMATCH: 'EXPENSE_REIMBURSEMENT_CURRENCY_MISMATCH',
  CLIENT_MISMATCH: 'EXPENSE_REIMBURSEMENT_CLIENT_MISMATCH',
  /** FINAL R01 D05-1 — çok alacaklı dosyada büro masraf iadesi satırının alacaklısı seçilmemiş. */
  CREDITOR_REQUIRED: 'EXPENSE_REIMBURSEMENT_CREDITOR_REQUIRED',
  EXCEEDS_REMAINING: 'EXPENSE_REIMBURSEMENT_EXCEEDS_REMAINING',
} as const;
export type ExpenseReimbursementErrorCode = (typeof EXPENSE_REIMBURSEMENT_ERROR)[keyof typeof EXPENSE_REIMBURSEMENT_ERROR];

/** Callers: DispositionPostingService.assertReimbursementTargetsBindable (recommend) ve post() iade doğrulaması. */
function reimbursementRejection(code: ExpenseReimbursementErrorCode, message: string): BadRequestException {
  return new BadRequestException({ statusCode: 400, error: 'Bad Request', code, message });
}

/** K4-A — avans mahsubunun alacaklısı belli olmalı. Callers: resolveLines (öneri), post() (karardan önce onaylanmış satır). */
function offsetCreditorRejection(kind: 'REQUIRED' | 'MISMATCH', message: string): BadRequestException {
  return new BadRequestException({ statusCode: 400, error: 'Bad Request', code: `OFFSET_CLIENT_ADVANCE_CREDITOR_${kind}`, message });
}

/** P4 OfficeApprovalRequest action sözleşmesi (disposition post onayı). */
const APPROVAL_ACTION_CODE = 'COLLECTION_DISPOSITION_POST';
const APPROVAL_TARGET_TYPE = 'COLLECTION_DISPOSITION';

interface ExpenseApplicationJournalRow {
  id: string;
  caseId: string;
  expenseRequestId: string;
  collectionDispositionId: string;
  collectionDispositionLineId: string;
  kind: 'APPLY' | 'REVERSAL';
  amount: Prisma.Decimal;
  currency: string;
  reimbursementScope: 'CLIENT_FRONTED' | 'FIRM_FRONTED';
  reversesApplicationId: string | null;
  createdAt: Date;
  createdById: string | null;
}
interface ResolvedLine {
  type: CollectionDispositionLineType;
  amount: Prisma.Decimal;
  caseClientId: string | null;
  note: string | null;
  expenseRequestId: string | null; // FAZ-1b: REIMBURSEMENT tiplerinde dolu (kapatılan ExpenseRequest)
}

/**
 * TM3 M2 + S8-B FAZ-0 — Disposition Approval Lifecycle (Claude domaini).
 *
 * Politikanın çekirdek vaadi: **Partner/Manager onayı olmadan disposition POSTED olamaz.**
 * Akış: HELD_PENDING_DISTRIBUTION → recommend() → DISTRIBUTION_RECOMMENDED → approve() (P4 + capability)
 *       → DISTRIBUTION_APPROVED → post() → POSTED (finansal etki YALNIZ burada).
 *
 * - recommend(): kullanıcı dağıtım satırlarını yazar; line'lar DB'ye yazılır AMA finansal etki YOK;
 *   P4 OfficeApprovalRequest (PENDING) açılır (4-göz: requester onaylayamaz).
 * - approve(): yalnız PARTNER/yetkilendirilmiş avukat (isApproverEligible) + P4.approve (requester≠approver);
 *   line'lar bu noktadan sonra DONDU; finansal etki YOK.
 * - post(): yalnız PARTNER/yetkilendirilmiş avukat + DISTRIBUTION_APPROVED + APPROVED P4 request; OFFSET_CLIENT_ADVANCE→BalanceLedger CREDIT
 *   ve status→POSTED bu tek $transaction'da. İnvariantlar: sum==totalAmount; collection CONFIRMED; çift-sayım yok.
 */
@Injectable()
export class DispositionPostingService {
  private readonly logger = new Logger(DispositionPostingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly officeApproval: OfficeApprovalService,
    private readonly readService: ClientSettlementReadService,
    private readonly financeRisk: FinanceRiskEngine = new FinanceRiskEngine(),
    private readonly approvalIntentBuilder: FinanceApprovalIntentBuilder = new FinanceApprovalIntentBuilder(),
    private readonly journalWriter: AccountingJournalWriterService = new AccountingJournalWriterService(prisma),
    @Optional() private readonly workScope?: WorkScopePermissionService,
    // F07 K11: kalanı iadeyle biten talebin bekleyen gönderim onayları aynı işlemde kapanır.
    @Optional() private readonly sendApproval?: ExpenseSendApprovalService,
  ) {}

  /**
   * S8-B FAZ-0 — Dağıtım önerisi: line'ları yazar (finansal etki YOK) + P4 onay talebi açar. HELD → DISTRIBUTION_RECOMMENDED.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * ///  - DispositionController.recommend() → POST /collection-dispositions/:id/recommend
   * /// </remarks>
   */
  async recommend(
    tenantId: string,
    dispositionId: string,
    dto: PostDispositionDto,
    actor: { userId: string },
  ): Promise<{ recommended: boolean; dispositionId: string; lineCount: number; approvalRequestId: string }> {
    if (!actor?.userId) throw new BadRequestException('recommend için actor (requester) gerekir');
    await this.assertCanPrepareDisposition(actor.userId, tenantId);
    const disp = await this.requireDisposition(tenantId, dispositionId);
    if (disp.status !== 'HELD_PENDING_DISTRIBUTION') {
      throw new BadRequestException(`Yalnız HELD_PENDING_DISTRIBUTION önerilebilir (durum: ${disp.status})`);
    }
    await this.assertCollectionConfirmed(disp);
    const resolved = this.resolveLines(disp, dto?.lines ?? []);
    await this.assertCaseClientRoles(tenantId, disp.caseId, resolved);
    // F06 R03 PR-4: iade satırının bağlandığı masraf talebi öneri anında da doğrulanır — onay isteği OLUŞMADAN önce
    // (reddedilen öneri onay kuyruğuna düşmez). Bu ilk doğrulama kilitsizdir (geçersiz istek kilit almadan düşer); önerinin
    // kararı aşağıda, ortak kilit altında yinelenen doğrulamadır (Y-56). Kesinleşme kararı post() içindedir.
    // Önerenin masraf kapsamı dışındaki talep, olmayan taleple aynı yanıtı alır (ödeme ve mahsupla aynı kural). Yalnız önerende
    // aranır: masrafı satıra o bağlar; onaylayan ve kesinleştiren satırı değiştiremez.
    const reimbursedIds = this.reimbursedExpenseIds(resolved);
    const expenseScope = reimbursedIds.length > 0
      ? await actorExpenseScopeWhere(this.prisma, this.workScope, tenantId, actor.userId)
      : null;
    await this.assertReimbursementTargetsBindable(this.prisma, tenantId, disp, resolved, expenseScope);

    const riskInput = this.toRiskInput(tenantId, disp, resolved);
    const recommendRisk = this.financeRisk.evaluateCollectionDispositionRecommend(riskInput);
    this.assertRiskAllowsDomainMutation(recommendRisk);

    const postRisk = this.financeRisk.evaluateCollectionDispositionPost(riskInput);
    this.assertRiskRequiresApprovalRequest(postRisk);
    const savedIntent = this.approvalIntentBuilder.buildCollectionDispositionPostIntent({
      ...riskInput,
      riskEvaluation: postRisk,
    });

    // FINAL R03 Y-56: ortak kalan kilidi → dağıtım satırı → yeniden doğrulama → onay talebi + satırlar + durum, TEK işlemde.
    // İptal, ödeme, mahsup ve başka bir öneri aynı kilidi tutarak yazar: kilidi önce alan kazanır, öteki onun sonucunu okur.
    // Reddedilen öneri onay talebi bırakmaz. Kilit sırası post() ile aynıdır (ortak kilit → dağıtım satırı). READ COMMITTED
    // açıkça sabitlenir: kilit altındaki okuma, kilidi bırakan işlemin yazdığını görmek zorundadır.
    const approval = await this.prisma.$transaction(async (tx) => {
      await assertClientFinanceVisibleInTx(tx, tenantId, actor.userId, { cases: { id: disp.caseId } }); // Soru 17 (B): kapıdan sonra geri alınan izin burada görülür (ortak kalandan önce)
      await this.lockReimbursementTargets(tx, tenantId, disp, reimbursedIds);
      const held = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "CollectionDisposition"
        WHERE "id" = ${dispositionId} AND "tenantId" = ${tenantId} AND "status" = 'HELD_PENDING_DISTRIBUTION' FOR NO KEY UPDATE`;
      if (held.length === 0) throw new ConflictException('Disposition eşzamanlı değişti (HELD değil); öneri uygulanmadı');
      await this.assertReimbursementTargetsBindable(tx, tenantId, disp, resolved, expenseScope);

      // P4 onay talebi: 4-goz (requester onaylayamaz). OfficeApproval risk motoru degil; REQUIRE_APPROVAL tuketicisidir.
      const approval = await this.officeApproval.createPendingRequestInTransaction({
        tenantId,
        actionCode: APPROVAL_ACTION_CODE,
        targetType: APPROVAL_TARGET_TYPE,
        targetRef: dispositionId,
        requesterUserId: actor.userId,
        savedIntent,
        reason: this.approvalIntentBuilder.buildOfficeApprovalReason(postRisk),
        idempotencyKey: `collection-disposition-recommend:${dispositionId}`,
      }, tx);
      await tx.collectionDispositionLine.deleteMany({ where: { dispositionId } });
      for (const r of resolved) {
        await tx.collectionDispositionLine.create({
          data: { dispositionId, type: r.type, amount: r.amount, caseClientId: r.caseClientId, note: r.note, expenseRequestId: r.expenseRequestId },
        });
      }
      // Yalnız HELD ise RECOMMENDED yap (yarış-güvenli; eşzamanlı recommend/post fence).
      const upd = await tx.collectionDisposition.updateMany({
        where: { id: dispositionId, tenantId, status: 'HELD_PENDING_DISTRIBUTION' },
        data: {
          status: 'DISTRIBUTION_RECOMMENDED',
          recommendedAt: new Date(),
          recommendedById: actor.userId,
          approvalRequestId: approval.id,
        },
      });
      if (upd.count === 0) throw new ConflictException('Disposition eşzamanlı değişti (HELD değil); öneri uygulanmadı');
      return approval;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });

    this.logger.log(`CollectionDisposition RECOMMENDED: ${dispositionId} (${resolved.length} satır, approval=${approval.id})`);
    return { recommended: true, dispositionId, lineCount: resolved.length, approvalRequestId: approval.id };
  }

  /**
   * S8-B FAZ-0 — Onay: yalnız PARTNER/yetkilendirilmiş avukat + P4.approve (4-göz). DISTRIBUTION_RECOMMENDED → DISTRIBUTION_APPROVED.
   * Finansal etki YOK; line'lar bu noktadan sonra dondu.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * ///  - DispositionController.approve() → POST /collection-dispositions/:id/approve
   * /// </remarks>
   */
  async approve(
    tenantId: string,
    dispositionId: string,
    actor: { userId: string },
    note?: string,
  ): Promise<{ approved: boolean; dispositionId: string; approvalRequestId: string }> {
    if (!actor?.userId) throw new BadRequestException('approve için actor (approver) gerekir');
    const disp = await this.requireDisposition(tenantId, dispositionId);
    if (disp.status !== 'DISTRIBUTION_RECOMMENDED') {
      throw new BadRequestException(`Yalnız DISTRIBUTION_RECOMMENDED onaylanabilir (durum: ${disp.status})`);
    }
    if (!disp.approvalRequestId) throw new ConflictException('Onay talebi bulunamadı (approvalRequestId yok)');

    // K2: capability guard = bypass engeli (P4 da ayrıca enforce eder; defense-in-depth). S2: ikinci mali yetkili personel de onaylar; post() avukatta kalır.
    if (!(await this.officeApproval.isApproverEligible(actor.userId, tenantId)) && !(await isStaffSecondFinanceApprover(this.prisma, tenantId, actor.userId))) {
      throw new ForbiddenException('Onay yetkisi yok (PARTNER veya yetkilendirilmiş avukat gerekir)');
    }
    // K2: P4 approval = business karar kaydı (4-göz: requester onaylayamaz → SELF_APPROVAL_FORBIDDEN). Dış-etki YÜRÜTÜLMEZ.
    await this.officeApproval.approve(disp.approvalRequestId, actor.userId, note);

    // CollectionDisposition state sync OfficeApprovalService transaction'i icindeki domain sync handler tarafindan yapilir.

    this.logger.log(`CollectionDisposition APPROVED: ${dispositionId} (approver=${actor.userId})`);
    return { approved: true, dispositionId, approvalRequestId: disp.approvalRequestId };
  }

  /**
   * TM3 M2 + S8-B FAZ-0 — Finansal post: yalnız PARTNER/yetkilendirilmiş avukat + DISTRIBUTION_APPROVED + APPROVED P4 request. DISTRIBUTION_APPROVED → POSTED.
   * Finansal etki (OFFSET_CLIENT_ADVANCE→BalanceLedger CREDIT, proceeds line'ları) BU adımda doğar.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * ///  - DispositionController.post() → POST /collection-dispositions/:id/post
   * /// </remarks>
   */
  async post(
    tenantId: string,
    dispositionId: string,
    actor?: { userId?: string },
  ): Promise<{ posted: boolean; dispositionId: string; lineCount: number }> {
    if (!actor?.userId) throw new BadRequestException('post için actor (approver) gerekir');
    const disp = await this.requireDisposition(tenantId, dispositionId);
    if (disp.status !== 'DISTRIBUTION_APPROVED') {
      throw new BadRequestException(`Yalnız DISTRIBUTION_APPROVED post edilebilir — Partner/Manager onayı gerekir (durum: ${disp.status})`);
    }
    if (!disp.approvalRequestId) throw new ConflictException('Onay talebi bulunamadı (approvalRequestId yok)');

    // K2: post da approve() ile aynı capability guard'a tabidir; approved kaydı sıradan kullanıcı finalize edemez.
    if (!(await this.officeApproval.isApproverEligible(actor.userId, tenantId))) {
      throw new ForbiddenException('Onay yetkisi yok (PARTNER veya yetkilendirilmiş avukat gerekir)');
    }

    // P4 approval kaydını TÜKET: gerçekten APPROVED mı (disp.status ile P4 arasında drift guard).
    const approval = await this.prisma.officeApprovalRequest.findFirst({
      where: { id: disp.approvalRequestId, tenantId },
      select: { status: true, approverUserId: true, decidedAt: true },
    });
    if (!approval || (approval.status !== OfficeApprovalStatus.APPROVED && approval.status !== OfficeApprovalStatus.APPROVED_WITH_CHANGES)) {
      throw new ConflictException('Onay kaydı APPROVED değil — post yasak');
    }

    // Posting anında collection YENİDEN doğrulanır (approve→post arası iptal/değişim guard).
    // F04: bu, transaction DIŞINDA çalışan UCUZ ERKEN-FAIL'dir; READ COMMITTED'da sonraki iptal
    // commit'ini göremez, bu yüzden YETKİLİ KARAR DEĞİLDİR. Yetkili kontrol, $transaction içindeki
    // assertCollectionConfirmedForUpdate() (SELECT ... FOR NO KEY UPDATE) ile verilir.
    await this.assertCollectionConfirmed(disp);

    // Line'lar recommend'da yazıldı + approve'da donduruldu. Defense-in-depth: sum==totalAmount yeniden doğrula.
    const lines = await this.prisma.collectionDispositionLine.findMany({
      where: { dispositionId },
      select: { id: true, type: true, amount: true, expenseRequestId: true, caseClientId: true },
    });
    if (lines.length === 0) throw new BadRequestException('Dağıtım satırı yok');
    // K4-A: karardan önce alacaklısız onaylanmış mahsup satırı sahibi belirsiz avans doğurmaz (iade satırıyla aynı çıkış yolu).
    if (lines.some((l) => l.type === CollectionDispositionLineType.OFFSET_CLIENT_ADVANCE && !this.effectiveReimbursementCreditor(disp, l))) {
      throw offsetCreditorRejection('REQUIRED', 'Çok alacaklı dosyada avans mahsubu satırının alacaklısı seçilmemiş; dağıtım kesinleştirilemez. Onaylanmış dağıtım değiştirilemez: tahsilatın iptal edilip yeniden kaydedilmesi ve dağıtımın alacaklı seçilerek önerilmesi gerekir.');
    }
    const sum = lines.reduce((acc, l) => acc.plus(new Prisma.Decimal(l.amount)), new Prisma.Decimal(0));
    if (!sum.equals(disp.totalAmount)) {
      throw new BadRequestException(`POSTED dağıtım toplamı (${sum.toString()}) tahsilat tutarına (${disp.totalAmount.toString()}) eşit olmalı`);
    }

    const postRisk = this.financeRisk.evaluateCollectionDispositionPost(this.toRiskInput(tenantId, disp, lines));
    this.assertRiskAllowsFinancialPosting(postRisk);

    const postedAt = new Date();
    const clientIdsByCaseClientId = await this.resolveJournalLineClientIds(tenantId, disp.caseId, lines);
    const messageScope = lines.some((l) => REIMBURSEMENT_TYPES.has(l.type)) ? await this.postExpenseMessageScope(tenantId, actor.userId) : null;

    await this.prisma.$transaction(async (tx) => {
      await assertClientFinanceVisibleInTx(tx, tenantId, actor.userId, { cases: { id: disp.caseId } }); // Soru 17 (B): kapıdan sonra geri alınan izin burada görülür
      // B4+B10: YETKILI aktor kontrolu. Yukaridaki isApproverEligible yalniz UCUZ ERKEN-FAIL'dir; yetki
      // iptaliyle serilesen, VIEWER'i reddeden karar burada, ILK finansal yazimdan ONCE verilir.
      await this.officeApproval.assertApproverExecutionAuthorityInTx(tx, actor.userId!, tenantId);
      // Soru 51 (B): karar verilmiş talepte onaylayan değişmez; yetkisinin sürdüğü burada, kilit altında aranır.
      await assertFinanceExecutionInTx(tx, tenantId, [{ userId: approval.approverUserId, decidedAt: approval.decidedAt }]);

      // F04: YETKILI tahsilat kontrolu. Collection satiri ILK finansal yazimdan ONCE kilitlenir
      // ve kilit transaction sonuna kadar tutulur (asagidaki metodun dokumantasyonuna bakiniz).
      await this.assertCollectionConfirmedForUpdate(tx, disp, tenantId);
      // S16-A: tahsilat kilidi altında; tahsilat fişinin kasaya girişi görülmeden dağıtım fişinin borç bacağı belirlenemez.
      const journalDrafts = this.buildCollectionDispositionJournalDrafts(
        tenantId,
        disp,
        lines,
        clientIdsByCaseClientId,
        postedAt,
        actor?.userId ?? null,
        await this.distributionDebitAccount(tx, tenantId, disp.collectionId),
      );
      // ROLL-001: iade satırlarının ortak kalan kilitleri, ilk finansal yazımdan ÖNCE ve tek sırayla (over-apply + kilitlenme önlenir).
      await this.lockReimbursementTargets(tx, tenantId, disp, this.reimbursedExpenseIds(lines));

      let caseBalanceId: string | null = null;
      // FINAL R03 K-EK-05: iade alan talebin bu işlemden önceki ve sonraki ortak kalanı (aynı talebe birden çok satır olabilir).
      const reimbursed = new Map<string, { before: Prisma.Decimal; after: Prisma.Decimal }>();
      for (const l of lines) {
        // OFFSET_CLIENT_ADVANCE → bakiye etkisi YALNIZ BalanceLedger'dan (avans defteri; çift-sayım yok).
        // Yön CREDIT(+): borçlu tahsilatı müvekkilin avansladığı masrafı geri ödüyor → avans havuzuna para döner.
        if (l.type === CollectionDispositionLineType.OFFSET_CLIENT_ADVANCE) {
          if (!caseBalanceId) {
            const cb = await tx.caseBalance.findFirst({ where: { caseId: disp.caseId, tenantId }, select: { id: true, currency: true } });
            if (cb && (!cb.currency || cb.currency !== disp.currency)) {
              throw new ConflictException({ code: 'ADVANCE_CURRENCY_MISMATCH', message: 'Dağıtım ve mevcut masraf avansı para birimi aynı olmalıdır' });
            }
            caseBalanceId = cb?.id
              ?? (await tx.caseBalance.create({ data: { tenantId, caseId: disp.caseId, currency: disp.currency }, select: { id: true } })).id;
          }
          await tx.balanceLedger.create({
            data: {
              tenantId,
              caseBalanceId,
              type: 'CREDIT',
              amount: new Prisma.Decimal(l.amount),
              currency: disp.currency,
              source: `disposition_line:${l.id}`,
              sourceId: l.id,
              description: 'Tahsilat avans mahsubu (OFFSET_CLIENT_ADVANCE)',
              createdById: actor?.userId,
            },
          });
        } else if (REIMBURSEMENT_TYPES.has(l.type)) {
          // FAZ-1b: reimbursement → ExpenseRequest kapatma PROJECTION'ı (APPLY application). paidTotal MUTATE YOK
          // (projection-first); kapanış computeExpenseRemaining tarafından Σ application'lardan türetilir.
          if (!l.expenseRequestId) throw new BadRequestException(`Reimbursement satırı expenseRequestId taşımıyor (line ${l.id})`);
          // Ortak kalan kilidi döngüden önce alındı; bu okuma ve hesap kilit altındadır.
          const er = await tx.expenseRequest.findFirst({
            where: { id: l.expenseRequestId, tenantId, caseId: disp.caseId },
            select: { totalAmount: true, paidTotal: true, currency: true, status: true, expenseApprovalStatus: true, clientId: true },
          });
          if (!er) throw reimbursementRejection(EXPENSE_REIMBURSEMENT_ERROR.NOT_FOUND, `Reimbursement hedefi masraf bulunamadı/scope dışı (line ${l.id})`);
          if (er.status === 'CANCELLED') throw reimbursementRejection(EXPENSE_REIMBURSEMENT_ERROR.CANCELLED, `Reimbursement hedefi masraf CANCELLED (line ${l.id})`);
          if (er.expenseApprovalStatus !== 'APPROVED') throw reimbursementRejection(EXPENSE_REIMBURSEMENT_ERROR.NOT_APPROVED, `Reimbursement hedefi masraf onaylı (APPROVED) değil (line ${l.id})`);
          if ((er.currency ?? 'TRY') !== disp.currency) throw reimbursementRejection(EXPENSE_REIMBURSEMENT_ERROR.CURRENCY_MISMATCH, `Cross-currency reimbursement yasak (line ${l.id})`);
          // F06 R03 PR-4 + FINAL R01 D05-1: alacaklı–müvekkil eşleşmesi HER iade satırında aranır (yetkili karar; kilit altında).
          // Etkin alacaklısı olmayan satır kesinleşmez: çok alacaklı dosyada karardan önce onaylanmış alacaklısız firma satırı
          // da burada kodlu 400 alır (satırlar onaydan sonra donuk olduğundan alacaklı burada tamamlanamaz / tahmin edilmez).
          // Onaylanmış kayıttan yeniden öneri yolu yoktur; ileti tek açık yolu söyler (iptal → REVERSED, yeni tahsilat → yeni taslak).
          const creditorCaseClientId = this.effectiveReimbursementCreditor(disp, l);
          if (!creditorCaseClientId) {
            throw l.type === CollectionDispositionLineType.FIRM_EXPENSE_REIMBURSEMENT
              ? reimbursementRejection(EXPENSE_REIMBURSEMENT_ERROR.CREDITOR_REQUIRED, `Çok alacaklı dosyada büro masraf iadesi satırının alacaklısı seçilmemiş; dağıtım kesinleştirilemez. Onaylanmış dağıtım değiştirilemez: tahsilatın iptal edilip yeniden kaydedilmesi ve dağıtımın alacaklı seçilerek önerilmesi gerekir.`)
              : reimbursementRejection(EXPENSE_REIMBURSEMENT_ERROR.CLIENT_MISMATCH, `Müvekkil masraf iadesi satırının alacaklısı yok (line ${l.id})`);
          }
          const creditor = await tx.caseClient.findFirst({
            where: { id: creditorCaseClientId, caseId: disp.caseId, client: { tenantId } },
            select: { clientId: true },
          });
          if (!creditor || creditor.clientId !== er.clientId) {
            throw reimbursementRejection(EXPENSE_REIMBURSEMENT_ERROR.CLIENT_MISMATCH, `Masraf talebinin müvekkili iade satırının alacaklısıyla eşleşmiyor (line ${l.id})`);
          }
          const remaining = await this.readService.computeExpenseRemaining(tx, tenantId, l.expenseRequestId, er.totalAmount, er.paidTotal);
          const reimbAmount = new Prisma.Decimal(l.amount);
          if (reimbAmount.gt(remaining)) {
            // Y-81: kesinleştiren masrafı göremiyorsa ret aynıdır, kalan tutar yazılmaz.
            const hidden = messageScope !== null
              && (await tx.expenseRequest.count({ where: { AND: [{ id: l.expenseRequestId, tenantId }, messageScope] } })) === 0;
            throw reimbursementRejection(
              EXPENSE_REIMBURSEMENT_ERROR.EXCEEDS_REMAINING,
              `Reimbursement tutarı (${reimbAmount.toString()}) masraf kalanını${hidden ? '' : ` (${remaining.toString()})`} aşamaz (line ${l.id})`,
            );
          }
          const application = await tx.collectionDispositionExpenseApplication.create({
            data: {
              tenantId,
              caseId: disp.caseId,
              expenseRequestId: l.expenseRequestId,
              collectionDispositionId: dispositionId,
              collectionDispositionLineId: l.id,
              kind: 'APPLY',
              amount: reimbAmount,
              currency: disp.currency,
              reimbursementScope: l.type === CollectionDispositionLineType.CLIENT_EXPENSE_REIMBURSEMENT ? 'CLIENT_FRONTED' : 'FIRM_FRONTED',
              createdById: actor?.userId ?? null,
            },
            select: {
              id: true,
              caseId: true,
              expenseRequestId: true,
              collectionDispositionId: true,
              collectionDispositionLineId: true,
              kind: true,
              amount: true,
              currency: true,
              reimbursementScope: true,
              reversesApplicationId: true,
              createdAt: true,
              createdById: true,
            },
          }) as ExpenseApplicationJournalRow;
          await this.writeExpenseApplicationJournal(tx, {
            tenantId,
            collectionId: disp.collectionId,
            clientId: er.clientId,
            application,
          });
          reimbursed.set(l.expenseRequestId, {
            before: reimbursed.get(l.expenseRequestId)?.before ?? remaining,
            after: remaining.minus(reimbAmount),
          });
        }
      }
      const upd = await tx.collectionDisposition.updateMany({
        where: { id: dispositionId, tenantId, status: 'DISTRIBUTION_APPROVED' },
        data: { status: 'POSTED', postedAt, postedById: actor?.userId },
      });
      if (upd.count === 0) throw new ConflictException('Disposition eşzamanlı değişti (APPROVED değil); post uygulanmadı');

      for (const draft of journalDrafts) {
        const write = await this.journalWriter.write({ draft }, tx);
        if (!write.ok) {
          throw new ConflictException('Accounting journal write failed: ' + write.errors.map((error) => error.code).join(', '));
        }
      }

      // FINAL R03 K-EK-05: iade kalanı bitirdiyse talebin açık görevleri kapanır (talep "ödendi" yazılmaz). Talep ve görev
      // satırları EN SON ve talep kimliği sırasıyla kilitlenir.
      for (const [expenseRequestId, { before, after }] of [...reimbursed].sort(([a], [b]) => (a < b ? -1 : 1))) {
        await syncExpenseTasksWithRemaining(tx, tenantId, {
          expenseRequestId, remainingBefore: before, remainingAfter: after, producer: 'EXPENSE_REIMBURSEMENT',
        });
        await closeSettledExpenseApprovals(tx, this.sendApproval, tenantId, actor.userId!, expenseRequestId, after);
      }
    });

    // P4 yürütme işaretleyici (bookkeeping; finansal truth zaten commit). Hata olursa post'u bozma — reconcile sonradan.
    try {
      await this.officeApproval.markExecutionSucceeded(disp.approvalRequestId, actor?.userId ?? disp.approvedById ?? '');
    } catch (e) {
      this.logger.warn(`markExecutionSucceeded başarısız (post commit edildi): ${dispositionId} — ${(e as Error).message}`);
    }

    this.logger.log(`CollectionDisposition POSTED: ${dispositionId} (${lines.length} satır)`);
    return { posted: true, dispositionId, lineCount: lines.length };
  }

  /**
   * S8-B — Dağıtım HAZIRLAMA (recommend/preview) yetkisi predikatı. OfficeApprovalService.isApproverEligible'dan
   * TAMAMEN AYRI bir predikattir; final-onay (approve/post) yetkisini hiçbir şekilde ETKİLEMEZ (Staff hâlâ
   * final-approver OLAMAZ — bu kural burada dokunulmadan kalır).
   */
  async isPrepareEligible(userId: string, tenantId: string): Promise<boolean> {
    // PR-1.2: predikat tek kanonik yardımcıya taşındı; X1 ofis projeksiyonu da
    // `canCreateFinancialDisclosure` bayrağını AYNI kuraldan hesaplar (kopya yok).
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: PREPARE_ELIGIBILITY_INCLUDE,
    });
    return isPrepareEligibleUser(user, tenantId);
  }

  /** isPrepareEligible false ise 403 — dağıtım hazırlama (recommend/preview) yetkisi yok. */
  async assertCanPrepareDisposition(userId: string, tenantId: string): Promise<void> {
    if (!(await this.isPrepareEligible(userId, tenantId))) {
      throw new ForbiddenException('Dağıtım hazırlama yetkisi yok (avukat veya yetkilendirilmiş muhasebe personeli gerekir)');
    }
  }

  // ───────────────────────── internals ─────────────────────────

  private async writeExpenseApplicationJournal(
    tx: Prisma.TransactionClient,
    params: {
      tenantId: string;
      collectionId: string | null;
      clientId: string;
      application: ExpenseApplicationJournalRow;
    },
  ): Promise<void> {
    const source = this.expenseApplicationJournalSource(params);
    const built = buildAccountingJournal(source);
    if (!built.ok) {
      throw new ConflictException(`Expense application journal mapping failed: ${built.errors.map((error) => error.code).join(', ')}`);
    }

    const validated = validateJournalDraft(built.draft);
    if (!validated.ok) {
      throw new ConflictException(`Expense application journal validation failed: ${validated.errors.map((error) => error.code).join(', ')}`);
    }

    const write = await this.journalWriter.write({ draft: validated.draft }, tx);
    if (!write.ok) {
      throw new ConflictException(`Expense application journal write failed: ${write.errors.map((error) => error.code).join(', ')}`);
    }
  }

  private expenseApplicationJournalSource(params: {
    tenantId: string;
    collectionId: string | null;
    clientId: string;
    application: ExpenseApplicationJournalRow;
  }): CollectionDispositionExpenseApplicationJournalSource {
    const createdAtIso = params.application.createdAt.toISOString();
    const sourceAction = params.application.kind === 'REVERSAL' ? 'reversal' : 'apply';
    return {
      tenantId: params.tenantId,
      sourceType: 'COLLECTION_DISPOSITION_EXPENSE_APPLICATION',
      sourceId: params.application.id,
      sourceVersion: `${createdAtIso}:${params.application.id}:${params.application.kind}`,
      sourceAction,
      occurredAt: createdAtIso,
      effectiveDate: createdAtIso,
      actorId: params.application.createdById,
      currency: params.application.currency,
      sourceHash: null,
      metadata: {
        sourceName: 'CollectionDispositionExpenseApplication',
      },
      payload: {
        kind: params.application.kind,
        amount: params.application.amount.toString(),
        caseId: params.application.caseId,
        clientId: params.clientId,
        expenseRequestId: params.application.expenseRequestId,
        expenseApplicationId: params.application.id,
        collectionId: params.collectionId,
        collectionDispositionId: params.application.collectionDispositionId,
        collectionDispositionLineId: params.application.collectionDispositionLineId,
        reimbursementScope: params.application.reimbursementScope,
        reversesApplicationId: params.application.reversesApplicationId,
      },
    };
  }

  /**
   * Owner kararı S16-A (31.12.2026): dağıtımlı tahsilatta kasa bir kez borçlanır. Tahsilat fişi kasayı borçlandırıp ara hesabı
   * (CASE_COLLECTION_CLEARING — dağıtım bekleyen tahsilat) alacaklandırmıştır; dağıtım ara hesabı kapatır. Tahsilat fişi hiç yazılmamış
   * ya da terslenmiş eski kayıtta para kasaya bu fişle ilk kez girer.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * ///  - DispositionPostingService.post() → $transaction içinde, tahsilat satırı kilitliyken
   * /// </remarks>
   */
  private async distributionDebitAccount(tx: Prisma.TransactionClient, tenantId: string, collectionId: string): Promise<DistributionDebitAccountCode> {
    const received = await tx.accountingJournalEntry.findFirst({
      where: { tenantId, sourceType: 'COLLECTION', sourceId: collectionId, sourceAction: 'recorded', reversedByEntry: { is: null } },
      select: { id: true },
    });
    return received ? 'CASE_COLLECTION_CLEARING' : 'CASH_CLEARING';
  }

  private buildCollectionDispositionJournalDrafts(
    tenantId: string,
    disp: {
      id: string;
      collectionId: string;
      caseId: string;
      currency: string;
      manualReversalRequiredAt?: Date | null;
    },
    lines: Array<{ id: string; type: CollectionDispositionLineType; amount: Prisma.Decimal; caseClientId?: string | null }>,
    clientIdsByCaseClientId: Map<string, string>,
    postedAt: Date,
    actorUserId: string | null,
    debitAccountCode: DistributionDebitAccountCode,
  ): ValidatedJournalEntryDraft[] {
    return lines.map((line) => {
      const source = this.collectionDispositionLineJournalSource(
        tenantId,
        disp,
        line,
        clientIdsByCaseClientId,
        postedAt,
        actorUserId,
        debitAccountCode,
      );
      const built = buildAccountingJournal(source);
      if (!built.ok) {
        throw new ConflictException(`Accounting journal mapping failed: ${built.errors.map((error) => error.code).join(', ')}`);
      }
      const validated = validateJournalDraft(built.draft);
      if (!validated.ok) {
        throw new ConflictException(`Accounting journal validation failed: ${validated.errors.map((error) => error.code).join(', ')}`);
      }
      return validated.draft;
    });
  }

  private collectionDispositionLineJournalSource(
    tenantId: string,
    disp: {
      id: string;
      collectionId: string;
      caseId: string;
      currency: string;
      manualReversalRequiredAt?: Date | null;
    },
    line: { id: string; type: CollectionDispositionLineType; amount: Prisma.Decimal; caseClientId?: string | null },
    clientIdsByCaseClientId: Map<string, string>,
    postedAt: Date,
    actorUserId: string | null,
    debitAccountCode: DistributionDebitAccountCode,
  ): CollectionDispositionLineJournalSource {
    const creditAccountCode = this.dispositionCreditAccount(line.type);
    if (!creditAccountCode) {
      throw new ConflictException(`Accounting journal mapping yok; ${line.type} manual review gerektirir`);
    }

    const postedAtIso = postedAt.toISOString();
    return {
      tenantId,
      sourceType: 'COLLECTION_DISPOSITION_LINE',
      sourceId: line.id,
      sourceVersion: `${postedAtIso}:${line.id}`,
      sourceAction: 'posted',
      occurredAt: postedAtIso,
      effectiveDate: postedAtIso.slice(0, 10),
      actorId: actorUserId,
      currency: disp.currency,
      sourceHash: null,
      metadata: {
        dispositionId: disp.id,
        lineType: line.type,
        manualReversalRequiredAt: disp.manualReversalRequiredAt?.toISOString() ?? null,
      },
      payload: {
        lineType: line.type,
        amount: line.amount.toString(),
        caseId: disp.caseId,
        caseClientId: line.caseClientId ?? null,
        clientId: line.caseClientId ? (clientIdsByCaseClientId.get(line.caseClientId) ?? null) : null,
        collectionId: disp.collectionId,
        dispositionLineId: line.id,
        debitAccountCode,
        creditAccountCode,
        manualReversalRequiredAt: disp.manualReversalRequiredAt?.toISOString() ?? null,
      },
    };
  }

  private async resolveJournalLineClientIds(
    tenantId: string,
    caseId: string,
    lines: Array<{ caseClientId?: string | null }>,
  ): Promise<Map<string, string>> {
    const caseClientIds = [...new Set(lines.map((line) => line.caseClientId).filter((id): id is string => !!id))];
    if (caseClientIds.length === 0) return new Map();

    const rows = await this.prisma.caseClient.findMany({
      where: { id: { in: caseClientIds }, caseId, client: { tenantId } },
      select: { id: true, clientId: true },
    });
    const byId = new Map(rows.map((row) => [row.id, row.clientId]));
    const missing = caseClientIds.find((id) => !byId.has(id));
    if (missing) {
      throw new BadRequestException(`journal caseClientId scope disi veya yabanci: ${missing}`);
    }
    return byId;
  }

  private dispositionCreditAccount(type: CollectionDispositionLineType): AccountingAccountCode | null {
    switch (type) {
      case CollectionDispositionLineType.CLIENT_PAYABLE:
        return 'CLIENT_PAYABLE';
      case CollectionDispositionLineType.CLIENT_EXPENSE_REIMBURSEMENT:
        return 'CLIENT_EXPENSE_REIMBURSEMENT_PAYABLE';
      case CollectionDispositionLineType.CONTRACTUAL_FEE_WITHHELD:
        return 'ATTORNEY_FEE_REVENUE';
      case CollectionDispositionLineType.FIRM_EXPENSE_REIMBURSEMENT:
        return 'FIRM_EXPENSE_REIMBURSEMENT';
      case CollectionDispositionLineType.OFFSET_CLIENT_ADVANCE:
        return 'CLIENT_ADVANCE_BALANCE';
      default:
        return null;
    }
  }
  private toRiskInput(
    tenantId: string,
    disp: {
      id: string;
      collectionId: string;
      caseId: string;
      totalAmount: Prisma.Decimal;
      currency: string;
      status: string;
      manualReversalRequiredAt?: Date | null;
    },
    lines: Array<{
      id?: string;
      type: CollectionDispositionLineType;
      amount: Prisma.Decimal;
      caseClientId?: string | null;
      note?: string | null;
    }>,
  ): FinanceRiskCollectionDispositionInput {
    return {
      tenantId,
      dispositionId: disp.id,
      caseId: disp.caseId,
      collectionId: disp.collectionId,
      status: disp.status,
      totalAmount: disp.totalAmount.toString(),
      currency: disp.currency,
      manualReversalRequiredAt: disp.manualReversalRequiredAt ?? null,
      lines: lines.map((line) => ({
        id: line.id,
        type: line.type,
        amount: line.amount.toString(),
        caseClientId: line.caseClientId ?? null,
        note: line.note ?? null,
      })),
    };
  }

  private assertRiskRequiresApprovalRequest(evaluation: FinanceRiskEvaluation): void {
    if (evaluation.decision === FinanceRiskDecision.REQUIRE_APPROVAL) return;
    this.throwForRiskDecision(evaluation, 'Onay talebi olusturulamaz');
  }

  private assertRiskAllowsDomainMutation(evaluation: FinanceRiskEvaluation): void {
    if (evaluation.decision === FinanceRiskDecision.ALLOW_DIRECT || evaluation.decision === FinanceRiskDecision.REQUIRE_APPROVAL) return;
    this.throwForRiskDecision(evaluation, 'Dagitim onerisi uygulanamaz');
  }

  private assertRiskAllowsFinancialPosting(evaluation: FinanceRiskEvaluation): void {
    if (evaluation.decision === FinanceRiskDecision.ALLOW_DIRECT || evaluation.decision === FinanceRiskDecision.REQUIRE_APPROVAL) return;
    this.throwForRiskDecision(evaluation, 'Dagitim kesinlestirilemez');
  }

  private throwForRiskDecision(evaluation: FinanceRiskEvaluation, prefix: string): never {
    const message = `${prefix}: ${this.riskPublicMessage(evaluation)}`;
    if (evaluation.decision === FinanceRiskDecision.BLOCK) throw new BadRequestException(message);
    if (evaluation.decision === FinanceRiskDecision.MANUAL_REVIEW) throw new ConflictException(message);
    throw new ConflictException(message);
  }

  private riskPublicMessage(evaluation: FinanceRiskEvaluation): string {
    const messages = evaluation.reasons.map((reason) => reason.publicMessage).filter(Boolean);
    return messages.length > 0 ? messages.join(' | ') : evaluation.decision;
  }
  private async requireDisposition(tenantId: string, dispositionId: string) {
    const disp = await this.prisma.collectionDisposition.findFirst({
      where: { id: dispositionId, tenantId },
      select: {
        id: true, collectionId: true, caseId: true, beneficiaryScope: true,
        caseClientId: true, totalAmount: true, currency: true, status: true,
        approvalRequestId: true, approvedById: true, manualReversalRequiredAt: true,
      },
    });
    if (!disp) throw new NotFoundException('Dağıtım kaydı bulunamadı');
    return disp;
  }

  /**
   * F04 YETKILI KONTROL. `assertCollectionConfirmed` transaction DISINDA calisir; READ COMMITTED'da
   * siradan bir SELECT, kaydin sonradan degismesini engellemez ve sonraki iptal commit'ini gormez.
   * Bu yuzden karar BURADA, `SELECT ... FOR NO KEY UPDATE` ile kilitlenmis GUNCEL satir uzerinde verilir.
   *
   * NEDEN `FOR NO KEY UPDATE` (FOR UPDATE DEGIL): PostgreSQL, foreign key dogrulamasi icin
   * REFERANS VERILEN satirda ORTULU bir `KEY SHARE` kilidi alir. `ClientPayoutAllocation.collectionId`
   * -> `Collection(id)` FK'si nedeniyle, ClientPayoutService.create() payout advisory kilidini
   * TUTARKEN yaptigi allocation INSERT'i bu ortulu kilide ihtiyac duyar. `FOR UPDATE` KEY SHARE ile
   * CAKISIR ve su donguyu MUMKUN kilardi:
   *   gecikmis posting (Collection kilidi tutar, clientOffset bekler)
   *     -> offset (clientOffset tutar, payout bekler)
   *       -> payout (payout tutar, allocation INSERT'in Collection FK kontrolunde bekler)
   *         -> gecikmis posting
   * `FOR NO KEY UPDATE` KEY SHARE ile CAKISMAZ; boylece FK kenari ortadan kalkar. Iptalin
   * `Collection.status` degisikligi ise (key olmayan kolon) yine ayni sinifta kilit
   * istedigi icin BEKLEMEYE devam eder — F04'un kazanimi korunur.
   * Kilit transaction sonuna kadar tutulur; CollectionCancelExecutor ayni satiri UPDATE ettiginden
   * posting ile iptal bu satirda serialize olur (iptal once commit ederse posting CONFIRMED
   * goremez ve HIC finansal yazim birakmaz).
   *
   * KILIT SIRASI (dongusel bekleme analizi — yalniz asagida SAYILAN yollar icin):
   *   post()                    : Collection(row) -> clientOffset(advisory, reimb. satiri varsa; anahtar sirasiyla)
   *                               -> CollectionDisposition(row, CAS) -> journal
   *                               -> ExpenseRequest(row) -> Task(row)  [yalniz iade kalani bitirdiyse]
   *   CollectionCancelExecutor  : dosya(advisory) -> Collection(row, FOR NO KEY UPDATE) -> CollectionDisposition(row, yalniz POSTED)
   *                               -> clientOffset(advisory, iade varsa; anahtar sirasiyla) -> ledger/journal
   *                               -> ExpenseRequest(row) -> Task(row)  [yalniz kalan yeniden acildiysa]
   *   recommend()               : clientOffset(advisory, iade satiri varsa) -> CollectionDisposition(row)
   *                               -> onay talebi + satirlar             [Collection/ExpenseRequest(row) ALMAZ]
   *   Reversal PRE-POST (CAS)   : CollectionDisposition(row, tek-ifade)    [Collection/clientOffset ALMAZ]
   *   Reversal POSTED yolu      : journal storno -> CollectionDisposition(row, marker)
   *                               -> clientOffset(advisory, writeReimbursementReversals; anahtar sirasiyla)
   *                               -> ExpenseRequest(row) -> Task(row)  [yalniz kalan yeniden acildiysa]
   *   ClientOffsetService       : clientOffset -> payout                   [Collection ALMAZ]
   *                               -> ExpenseRequest(row) -> Task(row)  [yalniz kalan bittiyse / yeniden acildiysa]
   *   ExpenseRequestService     : clientOffset -> ExpenseRequest(row) -> CaseBalance(row) / Task(row)
   *                               (odeme, iptal, odeme ters kaydi)       [Collection/disposition ALMAZ]
   *
   * ExpenseRequest ve Task satirlari her yolda clientOffset'ten SONRA ve en son alinir (gorev adimi:
   * expense-task-link.ts, syncExpenseTasksWithRemaining); bu iki satiri tutan hicbir yol clientOffset istemez.
   *
   * Birden cok clientOffset alan yollar (post, recommend, iptal, Reversal POSTED) hepsini lockExpenseTargets ile, ilk yazimdan
   * ONCE ve anahtar sirasiyla alir; iki muvekkili ters sirada kilitleyen iki islem olusmaz.
   *
   * DIKKAT: post() ile Reversal POSTED yolu (iptal dahil), clientOffset ve CollectionDisposition ciftini
   * TERS sirada alir (post: clientOffset->disposition; POSTED yolu: disposition->clientOffset).
   * Buna ragmen dongu KAPANMAZ, iki nedenle:
   *   (1) AYNI disposition: POSTED yoluna girebilmek icin kaydin POSTED GORUNMESI gerekir; bu da
   *       ancak post() commit edip TUM kilitlerini biraktiktan sonra mumkundur (READ COMMITTED).
   *       Iki akis ayni disposition uzerinde kilitleri es zamanli TUTAMAZ.
   *   (2) FARKLI disposition: her akis YALNIZ kendi disposition satirini kilitler; digerinin
   *       satirini hicbir zaman istemez. Ortak kaynak yalniz clientOffset advisory'sidir ve tek
   *       kaynak uzerindeki bekleme dongu degildir.
   * Yeni Collection kilidi bu degerlendirmeyi degistirmez. Collection satirinda kilit isteyen
   * UC yol vardir: post() (bu metod), cancel executor (ayni kip: FOR NO KEY UPDATE) ve FK dogrulamasinin ORTULU
   * `KEY SHARE` kilidi (ClientPayoutAllocation/ClientPayoutManualReversal -> Collection).
   * Ilk ikisi Collection'i ILK kaynak olarak alir, dolayisiyla Collection'i beklerken
   * clientOffset/disposition tutmazlar. Ucuncusu ise payout advisory kilidi TUTULURKEN gelir;
   * bu yuzden ikisinde de mod `FOR NO KEY UPDATE`'tir ve o ortulu kilitle CAKISMAZ (yukaridaki gerekce). Mevcut clientOffset->payout asimetrisi (CBND-5)
   * korunur. SKIP LOCKED KULLANILMAZ: atlanan finansal is asla basarili sayilmaz.
   *
   * Cagrildigi yerler:
   *  - DispositionPostingService.post() -> $transaction icinde, ilk finansal yazimdan ONCE
   */
  private async assertCollectionConfirmedForUpdate(
    tx: Prisma.TransactionClient,
    disp: { collectionId: string; caseId: string },
    tenantId: string,
  ) {
    const locked = await tx.$queryRaw<Array<{ status: string }>>`
      SELECT "status"
      FROM "Collection"
      WHERE "id" = ${disp.collectionId}
        AND "caseId" = ${disp.caseId}
        AND "tenantId" = ${tenantId}
      FOR NO KEY UPDATE
    `;
    if (locked.length === 0) {
      throw new BadRequestException('Tahsilat scope dışı (tenant/case/collection mismatch)');
    }
    if (locked[0].status !== 'CONFIRMED') {
      throw new BadRequestException(`Tahsilat ${locked[0].status} — posting yasak (CONFIRMED değil)`);
    }
  }

  private async assertCollectionConfirmed(disp: { collectionId: string; caseId: string }) {
    const col = await this.prisma.collection.findFirst({
      where: { id: disp.collectionId, caseId: disp.caseId },
      select: { status: true },
    });
    if (!col) throw new BadRequestException('Tahsilat scope dışı (tenant/case/collection mismatch)');
    if (col.status !== 'CONFIRMED') {
      throw new BadRequestException(`Tahsilat ${col.status} — posting yasak (CONFIRMED değil)`);
    }
    await this.assertNoActiveAllocationHold(disp);
  }

  /**
   * K3-L — mahsubu BEKLETİLEN tahsilat (CollectionAllocationHold HELD) müvekkile dağıtılamaz/önerilemez: para hangi
   * borçlunun hangi kalemine düştüğü belli olmadan dağıtım tutarı ve alacaklı payı hesaplanamaz. Bekletme
   * tamamlanınca (RELEASED) kapı açılır. Model mock'ta yoksa (eski birim testleri) kapı devre dışı kalır.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * ///  - DispositionPostingService.assertCollectionConfirmed() → recommend()/post()
   * /// </remarks>
   */
  private async assertNoActiveAllocationHold(disp: { collectionId: string }) {
    await assertNoActiveCollectionAllocationHold(this.prisma, { collectionId: disp.collectionId });
  }

  /** Line validasyonu + çözümleme (sum==totalAmount; pozitif; HELD yasak; caseClientId scope). */
  private resolveLines(
    disp: { beneficiaryScope: string; caseClientId: string | null; totalAmount: Prisma.Decimal },
    lines: PostDispositionDto['lines'],
  ): ResolvedLine[] {
    if (!Array.isArray(lines)) throw new BadRequestException('Dağıtım satırları liste olarak gönderilmelidir');
    if (lines.length === 0) throw new BadRequestException('En az bir dağıtım satırı gerekir');
    let sum = new Prisma.Decimal(0);
    const resolved = lines.map((ln, i) => {
      if (!ln || typeof ln !== 'object') throw new BadRequestException(`Satır ${i}: dağıtım satırı okunamadı`);
      if (!Object.values(CollectionDispositionLineType).includes(ln.type)) throw new BadRequestException(`Satır ${i}: dağıtım türü tanınmıyor`);
      if (ln.type === HELD) {
        throw new BadRequestException(`Satır ${i}: HELD_PENDING_DISTRIBUTION dağıtım satırı olamaz`);
      }
      let amount: Prisma.Decimal;
      try {
        amount = new Prisma.Decimal(ln.amount as Prisma.Decimal.Value);
      } catch {
        throw new BadRequestException(`Satır ${i}: geçersiz tutar`);
      }
      if (amount.lte(0)) throw new BadRequestException(`Satır ${i}: tutar pozitif olmalı`);
      // Sütun iki ondalıktır: kuruş altı satır yuvarlanır, onaylanan dağıtım tahsilat tutarını tutmaz ve kesinleşemezdi.
      if (amount.decimalPlaces() > 2) throw new BadRequestException(`Satır ${i}: tutar en çok iki ondalık basamak taşıyabilir`);
      if (ln.note != null && typeof ln.note !== 'string') throw new BadRequestException(`Satır ${i}: not metin olmalı`);
      sum = sum.plus(amount);

      let caseClientId: string | null;
      if (disp.beneficiaryScope === 'SINGLE_CASE_CLIENT') {
        // Q3: yalnız müvekkile-atfedilen tipler (CLIENT_PAYABLE, CLIENT_EXPENSE_REIMBURSEMENT) tek-alacaklının
        // caseClientId'sini devralır. Büro-geliri/firm tipleri (CONTRACTUAL_FEE_WITHHELD, OFFSET_CLIENT_ADVANCE,
        // FIRM_EXPENSE_REIMBURSEMENT, OTHER) client-attributed DEĞİLDİR → caseClientId null kalır (fee = büro geliri,
        // müvekkil alacağı değil; SINGLE scope'ta dahi client'a override edilmez).
        caseClientId = CLIENT_ATTRIBUTED.has(ln.type)
          ? (disp.caseClientId ?? ln.caseClientId ?? null)
          : (ln.caseClientId ?? null);
        if (ln.type === CollectionDispositionLineType.OFFSET_CLIENT_ADVANCE && caseClientId && disp.caseClientId && caseClientId !== disp.caseClientId) {
          throw offsetCreditorRejection('MISMATCH', `Satır ${i}: avans mahsubunun alacaklısı dağıtımın alacaklısından farklı olamaz`);
        }
      } else {
        caseClientId = ln.caseClientId ?? null;
        if (CLIENT_ATTRIBUTED.has(ln.type) && !caseClientId) {
          throw new BadRequestException(`Satır ${i}: çoklu-alacaklı (CLUSTER) ${ln.type} için caseClientId zorunlu`);
        }
        // FINAL R04 K4-A: avans mahsubu hangi müvekkilin avansına yazılacağı bilinmeden önerilemez.
        if (ln.type === CollectionDispositionLineType.OFFSET_CLIENT_ADVANCE && !caseClientId) {
          throw offsetCreditorRejection('REQUIRED', `Satır ${i}: çok alacaklı dosyada avans mahsubu için alacaklı seçilmelidir`);
        }
        // FINAL R01 D05-1: alacaklısız büro masraf iadesi satırında müvekkil eşleşmesi sınanamaz (masraf dosyadaki herhangi
        // bir müvekkilin olabilir) → alacaklı zorunlu. Tek alacaklı kapsamında etkin alacaklı dağıtımınkidir; kural orada yok.
        if (ln.type === CollectionDispositionLineType.FIRM_EXPENSE_REIMBURSEMENT && !caseClientId) {
          throw reimbursementRejection(EXPENSE_REIMBURSEMENT_ERROR.CREDITOR_REQUIRED, `Satır ${i}: çok alacaklı dosyada büro masraf iadesi için alacaklı seçilmelidir`);
        }
      }
      // FAZ-1b: reimbursement satırı bir ExpenseRequest'i kapatır → expenseRequestId ZORUNLU (1:1 binding;
      // hedef ExpenseRequest tam doğrulaması post()'ta finansal anda yapılır: APPROVED + remaining + currency).
      let expenseRequestId: string | null = ln.expenseRequestId ?? null;
      if (REIMBURSEMENT_TYPES.has(ln.type)) {
        if (typeof expenseRequestId !== 'string' || !expenseRequestId.trim()) {
          throw new BadRequestException(`Satır ${i}: ${ln.type} için expenseRequestId zorunlu (kapatılan masraf)`);
        }
      } else {
        expenseRequestId = null; // reimbursement-dışı satırlar masraf bağlamaz
      }
      return { type: ln.type, amount, caseClientId, note: ln.note ?? null, expenseRequestId };
    });
    if (!sum.equals(disp.totalAmount)) {
      throw new BadRequestException(
        `Dağıtım toplamı (${sum.toString()}) tahsilat tutarına (${disp.totalAmount.toString()}) eşit olmalı`,
      );
    }
    return resolved;
  }

  /**
   * F06 R03 PR-4 — iade satırının ETKİN alacaklısı: SINGLE_CASE_CLIENT kapsamında dağıtımın `caseClientId`'si; CLUSTER
   * kapsamında satırın `caseClientId`'si (null yalnız D05-1'den önce yazılmış alacaklısız firma satırında; kesinleşmez).
   * Callers: assertReimbursementTargetsBindable (recommend), post() iade doğrulaması.
   */
  private effectiveReimbursementCreditor(
    disp: { beneficiaryScope: string; caseClientId: string | null },
    line: { caseClientId?: string | null },
  ): string | null {
    // Tek alacaklı kapsamında etkin alacaklı HER ZAMAN dağıtımın alacaklısıdır: satırdaki başka bir alacaklı kimliği
    // (firma satırında resolveLines satırın değerini korur) eşleşmeyi başka müvekkile kaydıramaz.
    if (disp.beneficiaryScope === 'SINGLE_CASE_CLIENT') return disp.caseClientId ?? line.caseClientId ?? null;
    return line.caseClientId ?? null;
  }

  /** İade satırı bağlanan talepler (yinelenmeden). Callers: recommend(), post(). */
  private reimbursedExpenseIds(resolved: ReadonlyArray<{ type: CollectionDispositionLineType; expenseRequestId?: string | null }>): string[] {
    return [...new Set(resolved.filter((line) => REIMBURSEMENT_TYPES.has(line.type)).map((line) => line.expenseRequestId as string).filter(Boolean))];
  }

  /**
   * FINAL R03 Y-56 — hedef masraf taleplerini mahsup, ödeme ve iptal ile BİREBİR aynı ortak kilitle, anahtar sırasıyla kilitler.
   * Callers: recommend(), post().
   */
  private async lockReimbursementTargets(
    tx: Prisma.TransactionClient, tenantId: string, disp: { caseId: string; currency: string }, expenseRequestIds: string[],
  ): Promise<void> {
    await lockExpenseTargets(tx, { tenantId, caseId: disp.caseId }, expenseRequestIds.map((expenseRequestId) => ({ expenseRequestId, currency: disp.currency })));
  }

  /**
   * F06 R03 PR-4 — öneri anı iade doğrulaması (onay isteği oluşmadan ÖNCE). Her iade satırının masraf talebi: bu büroda ve bu
   * dosyada var; iptal değil; APPROVED; para birimi dağıtımınkiyle aynı; müvekkili satırın etkin alacaklısının müvekkili;
   * aynı talebe bağlanan satırların TOPLAMI ≤ kalan (kalan = ClientSettlementReadService.computeExpenseRemaining, post() ile
   * aynı hesap). recommend() iki kez çağırır: kilit almadan erken ret için ve ortak kilit altında önerinin kararı için (Y-56).
   * Kesinleşme kararı post() içinde ortak kilit altında yeniden verilir.
   * Callers: recommend().
   */
  private async assertReimbursementTargetsBindable(
    db: Prisma.TransactionClient,
    tenantId: string,
    disp: { id: string; caseId: string; currency: string; beneficiaryScope: string; caseClientId: string | null },
    resolved: ResolvedLine[],
    scope: Prisma.ExpenseRequestWhereInput | null,
  ): Promise<void> {
    const reimbursements = resolved
      .map((line, index) => ({ line, index }))
      .filter(({ line }) => REIMBURSEMENT_TYPES.has(line.type));
    if (reimbursements.length === 0) return;

    const expenseRequestIds = this.reimbursedExpenseIds(resolved);
    const requests = await db.expenseRequest.findMany({
      where: { id: { in: expenseRequestIds }, tenantId, caseId: disp.caseId, ...(scope ? { AND: [scope] } : {}) },
      select: { id: true, totalAmount: true, paidTotal: true, currency: true, status: true, expenseApprovalStatus: true, clientId: true },
    });
    const requestById = new Map(requests.map((request) => [request.id, request]));

    const creditorIds = [...new Set(
      reimbursements.map(({ line }) => this.effectiveReimbursementCreditor(disp, line)).filter((id): id is string => !!id),
    )];
    const creditors = creditorIds.length === 0
      ? []
      : await db.caseClient.findMany({
          where: { id: { in: creditorIds }, caseId: disp.caseId, client: { tenantId } },
          select: { id: true, clientId: true },
        });
    const clientIdByCreditor = new Map(creditors.map((creditor) => [creditor.id, creditor.clientId]));

    const requestedByExpense = new Map<string, Prisma.Decimal>();
    for (const { line, index } of reimbursements) {
      const expenseRequestId = line.expenseRequestId as string;
      const request = requestById.get(expenseRequestId);
      if (!request) {
        throw reimbursementRejection(EXPENSE_REIMBURSEMENT_ERROR.NOT_FOUND, `Satır ${index}: masraf talebi bulunamadı ya da bu dosyanın kapsamı dışında`);
      }
      if (request.status === 'CANCELLED') {
        throw reimbursementRejection(EXPENSE_REIMBURSEMENT_ERROR.CANCELLED, `Satır ${index}: iptal edilmiş masraf talebi iade satırına bağlanamaz`);
      }
      if (request.expenseApprovalStatus !== 'APPROVED') {
        throw reimbursementRejection(EXPENSE_REIMBURSEMENT_ERROR.NOT_APPROVED, `Satır ${index}: masraf talebi dağıtım için onaylı (APPROVED) değil`);
      }
      if ((request.currency ?? 'TRY') !== disp.currency) {
        throw reimbursementRejection(EXPENSE_REIMBURSEMENT_ERROR.CURRENCY_MISMATCH, `Satır ${index}: masraf talebinin para birimi dağıtımın para birimiyle (${disp.currency}) aynı olmalı`);
      }
      // Eşleşme her iade satırında aranır; alacaklısı olmayan satırda sessizce atlanmaz (CLUSTER'da alacaklı zorunluluğu:
      // resolveLines, D05-1).
      const creditorId = this.effectiveReimbursementCreditor(disp, line);
      if (!creditorId || clientIdByCreditor.get(creditorId) !== request.clientId) {
        throw reimbursementRejection(EXPENSE_REIMBURSEMENT_ERROR.CLIENT_MISMATCH, `Satır ${index}: masraf talebinin müvekkili satırın alacaklısıyla eşleşmiyor`);
      }
      requestedByExpense.set(expenseRequestId, (requestedByExpense.get(expenseRequestId) ?? new Prisma.Decimal(0)).plus(line.amount));
    }

    // Post edilmemiş başka açık dağıtımların aynı talebe ayırdığı tutar kalandan düşülür (aynı kalan iki kez önerilmesin).
    const reservedByExpense = await sumOpenReimbursementReservations(db, tenantId, [...requestedByExpense.keys()], disp.id);
    for (const [expenseRequestId, requested] of requestedByExpense) {
      const request = requestById.get(expenseRequestId)!;
      const actualRemaining = await this.readService.computeExpenseRemaining(db, tenantId, expenseRequestId, request.totalAmount, request.paidTotal);
      const remaining = Prisma.Decimal.max(0, actualRemaining.minus(reservedByExpense.get(expenseRequestId) ?? 0));
      if (requested.gt(remaining)) {
        throw reimbursementRejection(
          EXPENSE_REIMBURSEMENT_ERROR.EXCEEDS_REMAINING,
          `İade tutarı (${requested.toString()}) masraf talebinin kalanını (${remaining.toString()}) aşamaz`,
        );
      }
    }
  }

  /**
   * Y-81 — kesinleştirmenin ret iletisinde kalan tutar yazılabilir mi? `null` = hepsi görünür (bayrak kapalı → sorgu yok). Kapsam
   * çözülemezse hiçbiri görünmez sayılır (kısıtlayıcı yön); kesinleştirme kararı ve kaydı bundan etkilenmez.
   */
  private async postExpenseMessageScope(tenantId: string, actorUserId: string): Promise<Prisma.ExpenseRequestWhereInput | null> {
    try {
      return await actorExpenseScopeWhere(this.prisma, this.workScope, tenantId, actorUserId);
    } catch {
      return { id: { in: [] } };
    }
  }

  /** Her caseClientId BU case'in eligible alacaklısı (ALACAKLI/ORTAK_ALACAKLI) olmalı; yabancı/uygunsuz rol reddedilir. */
  private async assertCaseClientRoles(tenantId: string, caseId: string, resolved: ResolvedLine[]): Promise<void> {
    const caseClientIds = [...new Set(resolved.map((r) => r.caseClientId).filter((x): x is string => !!x))];
    if (caseClientIds.length === 0) return;
    const valid = await this.prisma.caseClient.findMany({
      where: { id: { in: caseClientIds }, caseId, role: { in: ['ALACAKLI', 'ORTAK_ALACAKLI'] }, client: { tenantId } },
      select: { id: true },
    });
    const validSet = new Set(valid.map((v) => v.id));
    const foreign = caseClientIds.find((id) => !validSet.has(id));
    if (foreign) {
      throw new BadRequestException(`caseClientId geçersiz/yabancı veya uygun rolde değil (ALACAKLI/ORTAK_ALACAKLI): ${foreign}`);
    }
  }
}
