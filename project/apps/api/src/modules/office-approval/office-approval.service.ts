// P4-1 — OfficeApprovalService (kurumsal Approval Engine substrate; salt-veri omurgası).
//
// İÇ kurumsal onay kaydının yaşam döngüsünü yönetir: requester (işlemi başlatan) ≠ approver
// (PARTNER veya canApproveOfficeActions delege avukat). AKTİF TÜKETİCİLERİ VAR: DispositionPostingService
// (recommend/approve) ve ClientPayoutService (requestPayout/finalize, PAYOUT-APPROVAL-2 route'u) bu servisi
// çağırıyor — "hiçbir controller onu çağırmaz" notu ARTIK GEÇERLİ DEĞİL, düzeltildi (OFFICE WS0.3/T0.3.3
// REVISION 2'de tespit edildi).
//
// KESİN KARARLAR (Ulaş kilidi):
//  - EventStore YOK → olgusal kayıt AuditLog'a (OFFICE_APPROVAL_*). Ham savedIntent audit'e YAZILMAZ (yalnız payloadHash).
//  - Self-approval: approver === requester → 400 (SELF_APPROVAL_FORBIDDEN). R06 / S34 (talimat tercihi 26.12.2026, kesin onay ayrıca
//    alınacak): müvekkile ödemenin eski istisnası (DBIND §5) kaldırıldı; tek yetkilili büroda ödeme talebi bekler.
//  - OFFICE SLICE-02 (OFF/OD-11, RATIFIED T0.3.4 REVISION 3): self-approval karşılaştırması UserAccount-eşitliğine
//    EK OLARAK (additive, ASLA yerine değil) Lawyer/StaffMember TCKN candidate-set kesişimini de kapsar —
//    bkz. isSameApprovalIdentity()/resolveSelfApprovalIdentityCandidates(). TCKN yalnız bu resolver İÇİNDE
//    geçici bir correlation signal'dır, canonical identity DEĞİLDİR, başka hiçbir subsystem'e sızmaz.
//  - Approver yeterliliği: aktif + aynı tenant + linkli Lawyer + (lawyerRank=PARTNER VEYA canApproveOfficeActions=true). Staff ASLA.
//  - Deferred execution P4-3'te; burada yalnız execution durum işaretleyicileri (status=APPROVED ön-koşullu).
//  - Geçişler koşullu-update (updateMany where status=...) ile yarış-güvenli + idempotent.
//  - PAYOUT-APPROVAL-2 (2026-07-04): eligibility artık actionCode'a göre dispatch edilir
//    (resolveApproverEligible). CLIENT_PAYOUT_POST izole PayoutApprovalPolicy'ye gider (MANAGER dahil);
//    her başka actionCode (disposition dahil) yukarıdaki kuralı AYNEN kullanır — sıfır regresyon.
//  - VIEWER ONAY KARARI SINIRI (owner GO 2026-09-10, AK-1a eki): karar anında DB rolü VIEWER ise karar YOK
//    (403 OFFICE_APPROVAL_DECISION_DENIED_VIEWER); bağlı avukatın rütbesi/delegasyonu bu yasağı aşmaz. Okuma ve
//    yürütme bağlamları DEĞİŞMEDİ (bkz. assertApprovalDecisionRoleAllowed).

import { Injectable, Optional, ForbiddenException, ConflictException, HttpException } from '@nestjs/common';
import {
  Prisma,
  OfficeApprovalRequest,
  OfficeApprovalStatus,
  OfficeApprovalExecutionStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { stableJsonHash } from '../permission-diagnostics/guided-edge/canonical-json';
import { ActionCode } from '../policy-engine/types/action-code.enum';
import {
  assertFinanceDecisionInTx, isFinanceApprovalCurrent, isFinancialApproval, isStaffSecondFinanceApprover, lockFinanceAuthorityInTx, staffSecondApproverMayDecide,
} from '../work-scope-permission/second-finance-approver';
import { OfficeApprovalDomainSyncService } from './office-approval-domain-sync.service';
import { PayoutApprovalPolicy, payoutApprovalWindow } from './client-payout-approval.policy';
import type { OfficeApprovalDetailDto } from './dto/office-approval.dto';
import { ClientFinancialDisclosureApprovalPolicy } from './client-financial-disclosure-approval.policy';
import {
  APPROVAL_IDENTITY_UNPROVEN,
  approvalIdentityUnprovenMessage,
  findUnresolvedApprovalParties,
  hasReplacedApprovalIdentity,
  isSameApprovalIdentity,
  isUsableApproverCard,
  resolveApprovalIdentityCandidates,
  type ApprovalIdentityParty,
} from '../../common/approval-identity';
import { CaseViewScopeService, requireCaseViewScope } from '../case/case-view-scope.service';
import { lockExpenseRequest } from '../expense-request/expense-request-lock';
import {
  applicableDelegations, currentDelegations, decisionTime, delegationRefusal, isDelegable, lockApprovalPeople, lockDelegatedDecision,
  type DecisionBasis,
} from './approval-delegation-policy';
import { isDirectOfficeApprover, readApprovalAvailability, type Availability } from './office-approval-availability';
import { type ApprovalCaseAccess, isClientFinanceApproval, readApprovalCaseAccess } from './office-approval-case-scope';
import { ledgerEffectHiddenFrom, ledgerEffectHiddenRefusal } from './ledger-correction-visibility';
import { assertGenericDecisionAllowed } from './office-approval-domain-ownership';
import { approvalRefusal, approvalRequestNotFound, withTargetRefusalCode } from './office-approval-refusal';
import { assertApprovalDecisionRole, isOfficeWriteDeniedForRole } from './office-write-role.policy';
import { lockAndAssertExecutionRole, lockExecutionActorRows } from './office-approval-execution-authority';

export interface CreatePendingRequestInput {
  tenantId: string;
  actionCode: string;
  targetType: string;
  targetRef: string;
  requesterUserId: string;
  savedIntent: unknown; // onaylanınca yürütülecek niyet (ham GİRDİ; kod/closure değil)
  reason?: string;
  expiresAt?: Date;
  idempotencyKey?: string;
}

/** Talebi açan yüzeye dönen durum: onaycı sayısı + (varsa) talebin neden karara kapalı olduğu. Karar / iptal izni taşımaz. */
function availabilityForProducer(state: Availability): Pick<Availability, 'independentApproverCount' | 'blockedReason'> {
  const { independentApproverCount, blockedReason } = state;
  return { independentApproverCount, ...(blockedReason ? { blockedReason } : {}) };
}

/** Yürütme durumunu yazan transaction'ın ilk işi: fırlatırsa hiçbir satır yazılmaz. */
export type ExecutionWriteGuard = (tx: Prisma.TransactionClient) => Promise<void>;

@Injectable()
export class OfficeApprovalService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly domainSync?: OfficeApprovalDomainSyncService,
    // PAYOUT-APPROVAL-2: mevcut 2/3-argümanlı çağıranlar (testler dahil) etkilenmez — prisma'dan
    // kendi kendine kurulur (ClientPayoutService.journalWriter ile AYNI desen).
    private readonly payoutApprovalPolicy: PayoutApprovalPolicy = new PayoutApprovalPolicy(prisma),
    private readonly clientFinancialDisclosureApprovalPolicy: ClientFinancialDisclosureApprovalPolicy = new ClientFinancialDisclosureApprovalPolicy(
      prisma,
    ),
    @Optional() private readonly caseScope?: CaseViewScopeService,
  ) {}

  /**
   * PENDING_APPROVAL + NOT_RUN kayıt oluşturur. idempotencyKey verildiyse VE mevcut kayıt HÂLÂ PENDING_APPROVAL
   * ise onu döner (çift-talep engeli, davranış DEĞİŞMEDİ). H7: mevcut kayıt TERMİNAL (karara bağlanmış —
   * APPROVED/APPROVED_WITH_CHANGES/REJECTED/CANCELLED/REVISION_REQUESTED/EXPIRED) ise ARTIK O KAYIT DÖNDÜRÜLMEZ
   * (önceden: caller'a "PENDING_APPROVAL" yalanı söyletiyordu + aynı niyet bir daha ASLA yeni talep açamıyordu —
   * kalıcı liveness kilidi). Terminal kaydın idempotencyKey'i CAS ile namespace'lenip boşaltılır (kayıt SİLİNMEZ,
   * kendi id'siyle denetim izinde kalır), ardından normal create() akışı devam eder → taze, gerçekten
   * PENDING_APPROVAL bir kayıt oluşur. Eşzamanlı çağrılar: CAS'i kaybeden de create()'e düşer; create P2002 alırsa
   * MEVCUT catch bloğu (aşağıda) taze kaydı bulup döner — race-safe, ekstra kilit gerekmez.
   */
  async createPendingRequest(input: CreatePendingRequestInput): Promise<OfficeApprovalRequest> {
    return this.createPendingRequestWithTransaction(input);
  }

  /** Caller: ExpenseSendApprovalService.prepare; append and strict audit share the caller's transaction. */
  async createPendingRequestInTransaction(input: CreatePendingRequestInput, tx: Prisma.TransactionClient): Promise<OfficeApprovalRequest> {
    return this.createPendingRequestWithTransaction(input, tx);
  }

  /** OfficeApprovalController.inbox, mine ve detail. Durum ve yetki her okumada yeniden hesaplanır. */
  approvalAvailability(rows: OfficeApprovalRequest[], actorUserId: string, db: Prisma.TransactionClient = this.prisma) {
    return readApprovalAvailability(db, rows.filter(r => r.status === OfficeApprovalStatus.PENDING_APPROVAL), actorUserId, this.caseScope);
  }

  private async createPendingRequestWithTransaction(input: CreatePendingRequestInput, tx?: Prisma.TransactionClient): Promise<OfficeApprovalRequest> {
    const db = tx ?? this.prisma;
    const withAvailability = async (row: OfficeApprovalRequest) => {
      const state = (await this.approvalAvailability([row], input.requesterUserId, db)).get(row.id);
      return state ? Object.assign(row, availabilityForProducer(state)) : row;
    };
    const existing = input.idempotencyKey ? await db.officeApprovalRequest.findUnique({
      where: { tenantId_idempotencyKey: { tenantId: input.tenantId, idempotencyKey: input.idempotencyKey } },
    }) : null;
    if (existing?.status === OfficeApprovalStatus.PENDING_APPROVAL) return withAvailability(existing);

    // Gösterge ve hash, dış transaction yokken de ilk yazmadan (terminal anahtar CAS'ı dahil) önce hazırdır.
    const payloadHash = stableJsonHash(input.savedIntent);
    const state = (await readApprovalAvailability(db, [{ ...input, payloadHash, id: 'pending', createdAt: new Date() }], input.requesterUserId, this.caseScope)).get('pending')!;
    if (existing && input.idempotencyKey) {
      await db.officeApprovalRequest.updateMany({
        where: { id: existing.id, idempotencyKey: input.idempotencyKey },
        data: { idempotencyKey: `${input.idempotencyKey}::superseded:${existing.id}` },
      });
    }
    let created: OfficeApprovalRequest;
    try {
      created = await db.officeApprovalRequest.create({
        data: {
          tenantId: input.tenantId,
          actionCode: input.actionCode,
          targetType: input.targetType,
          targetRef: input.targetRef,
          requesterUserId: input.requesterUserId,
          savedIntent: input.savedIntent as object,
          payloadHash,
          reason: input.reason ?? null,
          idempotencyKey: input.idempotencyKey ?? null,
          expiresAt: input.expiresAt ?? null,
          status: OfficeApprovalStatus.PENDING_APPROVAL,
          executionStatus: OfficeApprovalExecutionStatus.NOT_RUN,
        },
      });
    } catch (e) {
      // P4-1A: eşzamanlı çift-talep yarışı → unique(tenantId,idempotencyKey) ihlali (P2002) → mevcut kaydı dön (idempotent).
      if (
        input.idempotencyKey &&
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === 'P2002'
      ) {
        const existing = await db.officeApprovalRequest.findUnique({
          where: { tenantId_idempotencyKey: { tenantId: input.tenantId, idempotencyKey: input.idempotencyKey } },
        });
        if (existing) return withAvailability(existing);
      }
      throw e;
    }
    await this.auditLog('OFFICE_APPROVAL_REQUESTED', created, input.requesterUserId, tx);
    return Object.assign(created, availabilityForProducer(state));
  }

  /** Approver (≠requester, yetkili) PENDING talebi APPROVED yapar. Dış-etki YÜRÜTÜLMEZ (yalnız karar). */
  async approve(id: string, approverUserId: string, note?: string): Promise<OfficeApprovalRequest> {
    const req = await this.requireRequest(id);
    // PR-1.3: domain-owned tur ise generic yuzey KARAR VEREMEZ (statu mutasyonundan ONCE).
    assertGenericDecisionAllowed(req.actionCode);
    this.assertStatus(req, OfficeApprovalStatus.PENDING_APPROVAL);
    await this.assertNotSelfApproval(req, approverUserId);
    await this.assertApproverEligibleForRequest(req, approverUserId);
    return this.commitDecision(id, OfficeApprovalStatus.APPROVED, approverUserId, note ?? null, 'OFFICE_APPROVAL_APPROVED', req);
  }

  /** Approver PENDING talebi REJECTED yapar. Gerekçe (note) ZORUNLU. İç taslak silinmez; dış-etki oluşmaz. */
  async reject(id: string, approverUserId: string, note: string): Promise<OfficeApprovalRequest> {
    if (!note || !note.trim()) throw approvalRefusal(400, 'OFFICE_APPROVAL_NOTE_REQUIRED', 'Reddetme gerekçesi zorunludur.');
    const req = await this.requireRequest(id);
    assertGenericDecisionAllowed(req.actionCode);
    this.assertStatus(req, OfficeApprovalStatus.PENDING_APPROVAL);
    await this.assertNotSelfApproval(req, approverUserId);
    await this.assertApproverEligibleForRequest(req, approverUserId);
    return this.commitDecision(id, OfficeApprovalStatus.REJECTED, approverUserId, note, 'OFFICE_APPROVAL_REJECTED', req);
  }

  /**
   * P4-1A — "Değiştirerek onayla": approver requester'ın önerisini DEĞİŞTİREREK kesinleştirir (ör. ACIZ→BATAK).
   * Orijinal savedIntent ASLA ezilmez; approver'ın kararı replacementSavedIntent + replacementPayloadHash olarak
   * AYRI iz bırakır (audit çizgisi korunur). status → APPROVED_WITH_CHANGES.
   */
  async approveWithChanges(
    id: string,
    approverUserId: string,
    replacementSavedIntent: unknown,
    note?: string,
  ): Promise<OfficeApprovalRequest> {
    if (replacementSavedIntent === undefined || replacementSavedIntent === null) {
      throw approvalRefusal(400, 'OFFICE_APPROVAL_REPLACEMENT_REQUIRED', 'Değiştirilmiş niyet (replacementSavedIntent) zorunludur.');
    }
    const req = await this.requireRequest(id);
    assertGenericDecisionAllowed(req.actionCode);
    this.assertStatus(req, OfficeApprovalStatus.PENDING_APPROVAL);
    await this.assertNotSelfApproval(req, approverUserId);
    await this.assertApproverEligibleForRequest(req, approverUserId);
    const replacementPayloadHash = stableJsonHash(replacementSavedIntent);
    return this.commitDecision(
      id,
      OfficeApprovalStatus.APPROVED_WITH_CHANGES,
      approverUserId,
      note ?? null,
      'OFFICE_APPROVAL_APPROVED_WITH_CHANGES',
      req,
      { replacementSavedIntent: replacementSavedIntent as object, replacementPayloadHash },
    );
  }

  /**
   * P4-1A — "Düzelt ve tekrar gönder": REJECTED DEĞİL (farklı kurumsal karar). Revizyon notu ZORUNLU.
   * status → REVISION_REQUESTED. (Resubmit akışı P4-2+; bu substrate yalnız kararı kaydeder.)
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * ///  - OfficeApprovalController.requestRevision() → POST /office-approvals/:id/request-revision.
   * /// </remarks>
   */
  async requestRevision(id: string, approverUserId: string, note: string): Promise<OfficeApprovalRequest> {
    if (!note || !note.trim()) throw approvalRefusal(400, 'OFFICE_APPROVAL_NOTE_REQUIRED', 'Revizyon notu zorunludur.');
    const req = await this.requireRequest(id);
    // CLF-O0-01 (owner GO 2026-09-10): PR-1.3 kapısı burada da — domain-owned talep genel kutudan REVISION_REQUESTED'a
    // çekilemez (FD sürümü tüketilmiş talebi kurtaramaz). Durum / öz-onay / yetki denetiminden ve her yazmadan ÖNCE.
    assertGenericDecisionAllowed(req.actionCode);
    this.assertStatus(req, OfficeApprovalStatus.PENDING_APPROVAL);
    await this.assertNotSelfApproval(req, approverUserId);
    await this.assertApproverEligibleForRequest(req, approverUserId);
    return this.commitDecision(id, OfficeApprovalStatus.REVISION_REQUESTED, approverUserId, note, 'OFFICE_APPROVAL_REVISION_REQUESTED', req);
  }

  /**
   * Talep sahibi (requester) kendi PENDING talebini geri çeker → CANCELLED.
   * FD İPTAL SINIRI (owner GO 2026-09-10): domain-owned talep (PR-1.3) genel kutudan geri ÇEKİLEMEZ → 409
   * DOMAIN_ACTION_REQUIRED, kalıcı yazma YOK. Kapı talep sahibi denetiminden SONRA çalışır: talep sahibi olmayan (başka
   * tenant dahil) bugünkü gibi 403 alır; FD dışı iptal DEĞİŞMEZ. Yeni FD geri çekme akışı / geçmiş kayıt kurtarması YOK.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * ///  - OfficeApprovalController.cancel() → POST /office-approvals/:id/cancel.
   * /// </remarks>
   */
  async cancel(id: string, byUserId: string): Promise<OfficeApprovalRequest> {
    const req = await this.requireRequest(id);
    this.assertStatus(req, OfficeApprovalStatus.PENDING_APPROVAL);
    if (byUserId !== req.requesterUserId) {
      throw approvalRefusal(403, 'OFFICE_APPROVAL_NOT_REQUESTER', 'Yalnız talep sahibi iptal edebilir.');
    }
    // FD İPTAL SINIRI: domain-owned talep genel kutudan tüketilemez (FD sürümü CANCELLED talebi kurtaramaz).
    assertGenericDecisionAllowed(req.actionCode);
    let updated: OfficeApprovalRequest | null = null;
    await this.prisma.$transaction(async (tx) => {
      const res = await tx.officeApprovalRequest.updateMany({
        where: { id, status: OfficeApprovalStatus.PENDING_APPROVAL },
        data: { status: OfficeApprovalStatus.CANCELLED, decidedAt: new Date() },
      });
      if (res.count === 0) throw approvalRefusal(409, 'OFFICE_APPROVAL_CONCURRENT_CHANGE', 'Talep eszamanli degistirildi.');
      updated = await this.requireRequestInTransaction(tx, id);
      await this.syncDomainAfterDecision(tx, updated);
    });
    if (!updated) throw approvalRefusal(409, 'OFFICE_APPROVAL_CONCURRENT_CHANGE', 'Talep eszamanli degistirildi.');
    await this.auditLog('OFFICE_APPROVAL_CANCELLED', updated, byUserId);
    return updated;
  }

  /** Deferred execution sonucu: APPROVED talebi yürütme başarılı işaretler. (Yürütmeyi caller yapar — P4-3.) */
  markExecutionSucceeded(id: string, byUserId: string, beforeWrite?: ExecutionWriteGuard): Promise<OfficeApprovalRequest> {
    return this.markExecution(id, OfficeApprovalExecutionStatus.SUCCEEDED, 'OFFICE_APPROVAL_EXECUTION_SUCCEEDED', byUserId, true, {}, beforeWrite);
  }

  /**
   * P4-5C-1: FAILED işaretler + retry metadata yazar (retryCount++ , lastRetryAt=now). Bu metadata 5C-1'de yalnız KAYDEDİLİR
   * (tüketen retry yolu 5C-2'de). reconcile'ın not-applied dalı da buraya gelir → orphan da retryCount'a sayılır (sonsuz-döngü önlenir).
   */
  markExecutionFailed(id: string, byUserId: string, beforeWrite?: ExecutionWriteGuard): Promise<OfficeApprovalRequest> {
    return this.markExecution(id, OfficeApprovalExecutionStatus.FAILED, 'OFFICE_APPROVAL_EXECUTION_FAILED', byUserId, false, {
      retryCount: { increment: 1 },
      lastRetryAt: new Date(),
    }, beforeWrite);
  }

  /** Bayat-onay: APPROVED ama yürütme anında ön-koşul tutmadı → STALE (otomatik replay YOK). */
  markExecutionStale(id: string, byUserId: string, beforeWrite?: ExecutionWriteGuard): Promise<OfficeApprovalRequest> {
    return this.markExecution(id, OfficeApprovalExecutionStatus.STALE, 'OFFICE_APPROVAL_EXECUTION_STALE', byUserId, false, {}, beforeWrite);
  }

  /**
   * P4-5A — Yürütme KİLİDİ (compare-and-set): yalnız NOT_RUN → RUNNING. Deferred executor APPLY'dan ÖNCE çağırır;
   * eşzamanlı/ikinci claim (zaten RUNNING ya da terminal) → updateMany count 0 → ConflictException (çift-apply fence).
   * NOT: terminal markExecution* {NOT_RUN,RUNNING} kabul eder; bu marker STRICT NOT_RUN-only — RUNNING re-claim'i de fence'ler.
   * Geçiş tek yerde (compare-and-set otoritesi bu sınıfta); executor kendi updateMany'ini kopyalamaz (K3-3a).
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * ///  - OfficeApprovalExecutorService.execute() → CHANGE_STATUS deferred executor (P4-5A; route/cron YOK).
   * /// </remarks>
   */
  async markExecutionRunning(id: string, byUserId: string, beforeWrite?: ExecutionWriteGuard): Promise<OfficeApprovalRequest> {
    const req = await this.requireRequest(id);
    const executable =
      req.status === OfficeApprovalStatus.APPROVED || req.status === OfficeApprovalStatus.APPROVED_WITH_CHANGES;
    if (!executable) {
      throw new ConflictException('Yalnız APPROVED/APPROVED_WITH_CHANGES talep yürütülebilir/işaretlenebilir.');
    }
    const res = await this.guardedUpdate(beforeWrite, {
      where: {
        id,
        status: { in: [OfficeApprovalStatus.APPROVED, OfficeApprovalStatus.APPROVED_WITH_CHANGES] },
        executionStatus: OfficeApprovalExecutionStatus.NOT_RUN, // STRICT: yalnız NOT_RUN → RUNNING (çift-claim fence)
      },
      // P4-5C-1: runningStartedAt=claim anı → precise stuck-RUNNING timeout (reconcile yaşa bakar; age-blind değil).
      data: { executionStatus: OfficeApprovalExecutionStatus.RUNNING, runningStartedAt: new Date() },
    });
    if (res.count === 0) throw new ConflictException('Yürütme zaten talep edilmiş veya sonlanmış (RUNNING-lock).');
    const updated = await this.requireRequest(id);
    await this.auditLog('OFFICE_APPROVAL_EXECUTION_STARTED', updated, byUserId);
    return updated;
  }

  /**
   * P4-5C-2 — RETRY KİLİDİ (compare-and-set): FAILED → RUNNING, yalnız retryCount < maxAttempts (BOUNDED). Cron PASS-FAILED
   * (executeRetry) APPLY'dan ÖNCE çağırır. count===0 → ConflictException (FAILED değil / retryCount>=MAX / eşzamanlı claim).
   * runningStartedAt=now (yeni claim anı → precise stuck-timeout retry'da da geçerli). retryCount BURADA artmaz (fail'de artar).
   * markExecutionRunning'den AYRI metod (NOT_RUN-only claim'i bozmaz); markExecution helper'ı da genişletilmez.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler: OfficeApprovalExecutorService.executeRetry() → cron PASS-FAILED bounded retry (P4-5C-2; internal; route YOK).
   * /// </remarks>
   */
  async markExecutionRetrying(id: string, byUserId: string, maxAttempts: number): Promise<OfficeApprovalRequest> {
    const req = await this.requireRequest(id);
    const executable =
      req.status === OfficeApprovalStatus.APPROVED || req.status === OfficeApprovalStatus.APPROVED_WITH_CHANGES;
    if (!executable) {
      throw new ConflictException('Yalnız APPROVED/APPROVED_WITH_CHANGES talep yürütülebilir/işaretlenebilir.');
    }
    const res = await this.prisma.officeApprovalRequest.updateMany({
      where: {
        id,
        status: { in: [OfficeApprovalStatus.APPROVED, OfficeApprovalStatus.APPROVED_WITH_CHANGES] },
        executionStatus: OfficeApprovalExecutionStatus.FAILED, // STRICT: yalnız FAILED → RUNNING (retry claim)
        retryCount: { lt: maxAttempts }, // BOUNDED: tükenmiş satır (retryCount>=MAX) yarışta bile re-claim edilemez
      },
      data: { executionStatus: OfficeApprovalExecutionStatus.RUNNING, runningStartedAt: new Date() },
    });
    if (res.count === 0) {
      throw new ConflictException('Retry claim alınamadı (FAILED değil / retryCount>=MAX / eşzamanlı claim).');
    }
    const updated = await this.requireRequest(id);
    await this.auditLog('OFFICE_APPROVAL_EXECUTION_RETRYING', updated, byUserId);
    return updated;
  }

  // ───────────────────────── P4-4 read (Inbox/Detail; TENANT-SCOPED) ─────────────────────────

  /**
   * P4-4 — Inbox/Mine listesi (tenant-scoped). view='inbox' → tenant'ın PENDING havuzu, requester'ın KENDİ talebi HARİÇ
   * (self-approval paritesi); view='mine' → caller'ın KENDİ talepleri (tüm statüler). status verilirse filtreler.
   * NOT: inbox eligibility KONTROLÜ controller'da (yetkisiz→403); bu metod yalnız tenant+view filtresi uygular.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * ///  - OfficeApprovalController.inbox()/mine() → GET /office-approvals/inbox · GET /office-approvals/mine.
   * /// </remarks>
   */
  async listForTenant(
    tenantId: string,
    opts: { view: 'inbox' | 'mine'; callerUserId: string; status?: OfficeApprovalStatus; actionCode?: ActionCode },
  ): Promise<OfficeApprovalRequest[]> {
    const where: Prisma.OfficeApprovalRequestWhereInput = { tenantId };
    if (opts.actionCode) where.actionCode = opts.actionCode;
    if (opts.view === 'inbox') {
      where.status = opts.status ?? OfficeApprovalStatus.PENDING_APPROVAL; // default: bekleyenler
      where.requesterUserId = { not: opts.callerUserId }; // KENDİ talebini onaylama paritesi → inbox'ta gösterme
    } else {
      where.requesterUserId = opts.callerUserId; // mine: yalnız kendi talepleri
      if (opts.status) where.status = opts.status;
    }
    const rows = await this.prisma.officeApprovalRequest.findMany({ where, orderBy: { createdAt: 'desc' } });
    // Y-8, soru 17: kutuda yalnız dosyası ve mali verisi görülebilen talepler; `mine` talep sahibinin kendi kayıtlarıdır, süzülmez.
    const access = opts.view === 'inbox' && rows.length ? await this.readAccess(tenantId, rows) : undefined;
    if (!access) return rows;
    const visible: OfficeApprovalRequest[] = [];
    for (const row of rows) if (await access.isVisible(opts.callerUserId, row.id)) visible.push(row);
    return visible;
  }

  /** OfficeApprovalController.inbox. Filtre ve sunum tek uygunluk okumasını paylaşır. */
  async delegatedInbox(tenantId: string, actorId: string, includePayout: boolean, status?: OfficeApprovalStatus) {
    const requests = await this.prisma.officeApprovalRequest.findMany({
      where: {
        tenantId, requesterUserId: { not: actorId }, status: status ?? OfficeApprovalStatus.PENDING_APPROVAL,
        OR: [
          { status: 'PENDING_APPROVAL', actionCode: 'CHANGE_STATUS', targetType: 'LegalCase' },
          { status: 'PENDING_APPROVAL', actionCode: 'EXPENSE_REQUEST_SEND', targetType: 'ExpenseRequest' },
          ...(includePayout ? [{ actionCode: ActionCode.CLIENT_PAYOUT_POST }] : []),
        ],
      },
      orderBy: { createdAt: 'desc' },
    });
    const availability = await this.approvalAvailability(requests, actorId);
    const access = await this.readAccess(tenantId, requests);
    const inScope = new Set<string>();
    for (const row of requests) if (!access || await access.isVisible(actorId, row.id)) inScope.add(row.id);
    const rows = requests.filter(row => inScope.has(row.id) && (row.actionCode === ActionCode.CLIENT_PAYOUT_POST
      ? includePayout : availability.get(row.id)?.viaDelegation === true));
    return { rows, availability };
  }

  /** OfficeApprovalController.inbox. Yalnız süreli ve kanıtlı devirler. */
  async hasDelegatedInbox(actorId: string, tenantId: string): Promise<boolean> {
    return (await currentDelegations(this.prisma, tenantId, actorId)).length > 0;
  }

  /**
   * Payout-only read eligibility; never widens the generic approver set.
   * Callers: OfficeApprovalController.inbox/detail and payoutExecutionState below.
   */
  async isPayoutApproverEligible(userId: string, tenantId: string): Promise<boolean> {
    try {
      await this.payoutApprovalPolicy.assertEligible(userId, tenantId);
      return true;
    } catch (error) {
      if (error instanceof ForbiddenException) return false;
      throw error;
    }
  }

  /** Caller: payout detail projection. This is advisory UI state, not execution authority. */
  async payoutExecutionState(req: OfficeApprovalRequest, actorUserId: string): Promise<OfficeApprovalDetailDto['payoutExecution']> {
    const window = payoutApprovalWindow(req.decidedAt);
    const actor = await this.prisma.user.findUnique({ where: { id: actorUserId }, select: { role: true, isActive: true, tenantId: true } });
    const canWrite = !!actor && actor.isActive && actor.tenantId === req.tenantId && !isOfficeWriteDeniedForRole(actor.role);
    const intent = req.savedIntent as Record<string, unknown> | null;
    const validIntent = !!intent && typeof intent.idempotencyKey === 'string' && typeof intent.caseId === 'string' &&
      typeof intent.caseClientId === 'string' && typeof intent.amount === 'string' && typeof intent.currency === 'string';
    const recorded = validIntent ? await this.prisma.clientPayout.findUnique({
      where: { tenantId_idempotencyKey: { tenantId: req.tenantId, idempotencyKey: intent.idempotencyKey as string } },
      select: { id: true, caseId: true, caseClientId: true, amount: true, currency: true },
    }) : null;
    let matches = false;
    try {
      matches = !!recorded && recorded.caseId === intent?.caseId && recorded.caseClientId === intent?.caseClientId &&
        recorded.currency === intent?.currency && recorded.amount.eq(new Prisma.Decimal(intent?.amount as string));
    } catch { /* An unprovable intent cannot authorize a replay projection. */ }
    const approved = req.actionCode === ActionCode.CLIENT_PAYOUT_POST && req.status === OfficeApprovalStatus.APPROVED;
    return {
      validUntil: window.validUntil,
      approvalExpired: window.expired,
      canFinalize: approved && validIntent && canWrite && await this.isPayoutApproverEligible(actorUserId, req.tenantId) &&
        (matches || (!recorded && !window.expired && await this.hasIndependentProvenApprover(req))),
      canRequestRenewal: approved && validIntent && canWrite && window.expired && !recorded,
      recordedPayoutId: matches ? recorded!.id : null,
    };
  }

  /** Kesinleştirmenin aradığı iki kişi kuralı (ClientPayoutService.finalize ile aynı); ekran yapılamayacak işlemi sunmaz. Caller: payoutExecutionState. */
  private async hasIndependentProvenApprover({ requesterUserId, approverUserId, decidedAt, tenantId }: OfficeApprovalRequest): Promise<boolean> {
    if (!approverUserId || await isSameApprovalIdentity(this.prisma, requesterUserId, approverUserId, tenantId)) return false;
    if (!(await isFinanceApprovalCurrent(this.prisma, tenantId, { userId: approverUserId, decidedAt }))) return false;
    const parties = [{ party: 'REQUESTER' as const, userId: requesterUserId }, { party: 'APPROVER' as const, userId: approverUserId }];
    return (await findUnresolvedApprovalParties(this.prisma, tenantId, parties)).length === 0;
  }

  /**
   * P4-4 — DETAIL için TENANT-SCOPED tek kayıt. private requireRequest TENANT-FİLTRESİZ olduğundan HTTP'ye AÇILMAZ;
   * bu metod where:{id,tenantId} ile çapraz-tenant okumayı engeller → mismatch'te 404 (existence-oracle yok).
   * (Görünürlük [requester ∨ eligible-approver] kontrolü controller'da.)
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * ///  - OfficeApprovalController.detail() ve approve / reject / requestRevision / approveWithChanges / cancel ön kontrolü.
   * /// </remarks>
   */
  async getByIdForTenant(id: string, tenantId: string): Promise<OfficeApprovalRequest> {
    if (!tenantId) throw approvalRequestNotFound();
    const req = await this.prisma.officeApprovalRequest.findFirst({ where: { id, tenantId } });
    if (!req) throw approvalRequestNotFound();
    return req;
  }

  /**
   * Y-8 — karar uçlarının ön kontrolü: talep aktörün bürosunda VE dosyası aktörün görme kapsamında; değilse var olmayan
   * taleple AYNI 404. Not / durum / yeterlilik retlerinden önce çalışır, böylece hiçbir ret gizli talebi ele vermez.
   * Talep sahibi için istisna YOKTUR (karar vermek, kendi talebini görmek değildir). Yetkili denetim karar
   * transaction'ında yinelenir (`authorizeDecisionInTx`).
   *
   * /// <remarks>
   * /// Çağrıldığı yerler: OfficeApprovalController.approve / reject / requestRevision / approveWithChanges.
   * /// </remarks>
   */
  async getForDecision(id: string, tenantId: string, actorUserId: string): Promise<OfficeApprovalRequest> {
    const req = await this.getByIdForTenant(id, tenantId);
    await this.assertCaseVisible(req, actorUserId);
    return req;
  }

  /**
   * Y-8 — okuma ve geri çekme: `getForDecision` ile aynı kural; TEK istisna talep sahibidir. Dosya erişimini sonradan
   * kaybetse de kendi talebini görür ve geri çeker (talep sahipsiz ve kapanamaz kalmasın diye).
   *
   * /// <remarks>
   * /// Çağrıldığı yerler: OfficeApprovalController.detail / cancel.
   * /// </remarks>
   */
  async getForReader(id: string, tenantId: string, actorUserId: string): Promise<OfficeApprovalRequest> {
    const req = await this.getByIdForTenant(id, tenantId);
    if (req.requesterUserId !== actorUserId) await this.assertCaseVisible(req, actorUserId);
    return req;
  }

  /**
   * Y-8 — aktör talebin dosyasını görmüyorsa `approvalRequestNotFound`. Soru 17: mali talepte müvekkil mali izni eksikse de aynı yanıt.
   * Transaction içinde o transaction'ın istemcisiyle çağrılır.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler: getForDecision, getForReader, authorizeDecisionInTx,
   * /// OfficeApprovalControlledExecutionService.execute / reconcile.
   * /// </remarks>
   */
  async assertCaseVisible(req: OfficeApprovalRequest, actorUserId: string, db: Prisma.TransactionClient = this.prisma): Promise<void> {
    const access = await this.readAccess(req.tenantId, [req], db);
    if (access && !(await access.isVisible(actorUserId, req.id))) throw approvalRequestNotFound();
  }

  /** Dosya kapsamı (kendi bayrağıyla) ve müvekkil bazında mali izin. İkisi de uygulanmıyorsa undefined (sorgu yok). */
  private async readAccess(tenantId: string, requests: OfficeApprovalRequest[], db: Prisma.TransactionClient = this.prisma): Promise<ApprovalCaseAccess | undefined> {
    const scope = requireCaseViewScope(this.caseScope);
    return scope || requests.some(isClientFinanceApproval) ? readApprovalCaseAccess(db, tenantId, requests, scope) : undefined;
  }

  /**
   * Soru 17 / 59 — mali bilgisi bu kişiye (talep eden dahil) kapalı taleplerin kimlikleri.
   * Callers: OfficeApprovalController.presentDetail, withRequesterNames.
   */
  async clientFinanceHidden(tenantId: string, requests: readonly OfficeApprovalRequest[], actorUserId: string): Promise<Set<string>> {
    const finance = requests.filter(isClientFinanceApproval);
    const hidden = new Set<string>();
    if (!finance.length) return hidden;
    const access = await readApprovalCaseAccess(this.prisma, tenantId, finance, undefined);
    for (const req of finance) if (await access.isFinanceHidden(actorUserId, req.id)) hidden.add(req.id);
    return hidden;
  }

  /** OfficeApprovalController.presentDetail: avans düzeltmesinin tutarları bu kişiye kapalı mı (R06b). */
  ledgerEffectHidden(req: OfficeApprovalRequest, actorUserId: string): Promise<boolean> {
    return ledgerEffectHiddenFrom(this.prisma, this.caseScope, req, actorUserId);
  }

  // ───────────────────────── internals ─────────────────────────

  private async requireRequest(id: string): Promise<OfficeApprovalRequest> {
    const req = await this.prisma.officeApprovalRequest.findUnique({ where: { id } });
    if (!req) throw approvalRequestNotFound();
    return req;
  }

  private async requireRequestInTransaction(tx: Prisma.TransactionClient, id: string): Promise<OfficeApprovalRequest> {
    const req = await tx.officeApprovalRequest.findUnique({ where: { id } });
    if (!req) throw approvalRequestNotFound();
    return req;
  }

  private assertStatus(req: OfficeApprovalRequest, expected: OfficeApprovalStatus): void {
    if (req.status !== expected) {
      throw approvalRefusal(409, 'OFFICE_APPROVAL_STATUS_CONFLICT', `Onay talebi '${req.status}' durumunda; '${expected}' bekleniyordu.`);
    }
  }

  /**
   * OFFICE SLICE-02 (OFF/OD-11, RATIFIED T0.3.4 REVISION 3) — bir userId'nin, VERİLEN tenantId kapsamında,
   * self-approval karşılaştırması için geçerli TCKN candidate'larını üretir. TCKN yalnız bu resolver İÇİNDE
   * geçici bir correlation signal'dır — canonical identity DEĞİLDİR, başka hiçbir subsystem bu eşitliği
   * tüketemez.
   *
   * Candidate eklenebilir IFF: profile mevcut AND profile.tenantId === tenantId (User.tenantId'ye
   * BAĞIMSIZ GÜVENİLMEZ — User↔Lawyer/StaffMember tenant tutarlılığı DB-seviyesinde zorlanmıyor) AND
   * normalize edilmiş TCKN isValidTckn() ile geçerli. isValidTckn() yalnız boolean döner; normalize edilmiş
   * karşılaştırma anahtarını BURADA ayrıca üretiyoruz.
   */
  private async resolveSelfApprovalIdentityCandidates(
    userId: string,
    tenantId: string,
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<Set<string>> {
    // F02-A: tek kaynak `common/approval-identity` — domain'e ait onay akışları (FD) aynı yüklemi tüketir.
    return resolveApprovalIdentityCandidates(db, userId, tenantId);
  }

  /**
   * OFFICE SLICE-02 — nihai self-approval eşleşme kuralı: sameUserAccount OR candidate-set kesişimi.
   * ADDITIVE: mevcut UserAccount-eşitlik kontrolü hiçbir dalda kaldırılmaz, yalnız üstüne eklenir —
   * bu resolver'daki bir hata/boş küme EN KÖTÜ İHTİMALLE bugünkü davranışa (UserAccount-only) düşer,
   * asla ondan daha gevşek bir sonuç üretmez.
   */
  private async isSameApprovalIdentity(
    userIdA: string,
    userIdB: string,
    tenantId: string,
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<boolean> {
    return isSameApprovalIdentity(db, userIdA, userIdB, tenantId);
  }

  private async assertNotSelfApproval(
    req: OfficeApprovalRequest,
    approverUserId: string,
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<void> {
    if (await this.isSameApprovalIdentity(approverUserId, req.requesterUserId, req.tenantId, db)) {
      throw approvalRefusal(400, 'SELF_APPROVAL_FORBIDDEN', 'SELF_APPROVAL_FORBIDDEN: Kendi talebinizi onaylayamaz/reddedemezsiniz.');
    }
  }

  /**
   * Approver yeterliliği PREDİKATI (paylaşılan; P4-4 inbox filtresi + assertApproverEligible + shadow service aynı
   * lawyerRank/canApproveOfficeActions kuralını kullansın → drift YOK). aktif + aynı tenant + linkli ve ETKİN Lawyer
   * kartı (B03-c: kartı pasif hesap onaycı sayılmaz) + (PARTNER veya canApproveOfficeActions). Staff DEĞİL (Lawyer
   * linki yok). THROW ETMEZ → bool döner. Mali karar ve kesinleştirme (`isApproverEligibleInTx`,
   * `assertApproverExecutionAuthorityInTx`) aynı yüklemi kullandığından kart şartı orada da geçerlidir.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * ///  - OfficeApprovalService.assertApproverEligible() (karar metodları) · OfficeApprovalController (inbox eligibility + detail visibility).
   * /// </remarks>
   */
  async isApproverEligible(
    userId: string,
    tenantId: string,
    // B10: yürütme transaction'ı yüklemi kilit ALTINDA, kendi client'ıyla değerlendirir. Verilmezse eskisi gibi.
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<boolean> {
    const user = await db.user.findUnique({
      where: { id: userId },
      include: {
        lawyer: { select: { tenantId: true, isActive: true, lawyerRank: true, canApproveOfficeActions: true } },
        staffMember: { select: { id: true } },
      },
    });
    return isDirectOfficeApprover(user, tenantId);
  }

  /**
   * B4 + B10 — `isApproverEligible` yüklemine bağlı MALİ YÜRÜTMENİN yetkili kontrolü: yürütme transaction'ı
   * içinde, ilk mali yazmadan ÖNCE çağrılır. Aktör satırları kilitlenir (yetki iptaliyle serileşir), VIEWER
   * reddedilir, yüklem kilit altında yeniden değerlendirilir. Transaction dışındaki erken kontrol UCUZ ERKEN-FAIL
   * olarak kalır; YETKİLİ karar budur (F04 `assertCollectionConfirmedForUpdate` emsali).
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * ///  - DispositionPostingService.post() → POST /collection-dispositions/:id/post ($transaction başı).
   * /// </remarks>
   */
  async assertApproverExecutionAuthorityInTx(tx: Prisma.TransactionClient, userId: string, tenantId: string): Promise<void> {
    await lockAndAssertExecutionRole(tx, userId);
    if (!(await this.isApproverEligible(userId, tenantId, tx))) {
      throw approvalRefusal(403, 'OFFICE_APPROVAL_NOT_ELIGIBLE', 'Onay yetkisi yok (PARTNER veya yetkilendirilmiş avukat gerekir)');
    }
  }

  /**
   * F01 actor kapısı: Office yönetim mutasyonları ve hassas Office okuması için
   * canonical genel allowlist. Bu, action-specific approval politikalarını
   * genişletmez; approval kararları hâlâ resolveApproverEligible() üzerinden
   * kendi dar politikalarını uygular.
   *
   * AK-1a (owner GO 2026-09-10): `options.write` verilirse VIEWER elenir (OFFICE salt-okuma); verilmezse
   * davranış DEĞİŞMEZ. Mutasyon rotaları `isF01WriteActorAuthorized` üzerinden çağırır.
   */
  async isF01ActorAuthorized(
    userId: string,
    tenantId: string,
    targetOfficeId?: string,
    // K4-2..4: `db` verilirse yüklem o transaction istemcisiyle (aktör satırları kilitliyken) değerlendirilir.
    options?: { write?: boolean; db?: Prisma.TransactionClient },
  ): Promise<boolean> {
    const db = options?.db ?? this.prisma;
    const user = await db.user.findUnique({
      where: { id: userId },
      select: {
        role: true,
        isActive: true,
        tenantId: true,
        staffMember: { select: { id: true, officeId: true } },
        lawyer: {
          select: {
            officeId: true,
            lawyerRank: true,
            canApproveOfficeActions: true,
          },
        },
      },
    });

    if (!user || !user.isActive || user.tenantId !== tenantId) return false;

    // AK-1a: YAZMA niyetinde VIEWER, bağlı avukatın rütbesi veya delege bayrağı ne olursa olsun elenir.
    // OKUMA (options.write yok) davranışı DEĞİŞMEZ — F01 GET'leri ve projeksiyonlar aynı kalır.
    if (options?.write && isOfficeWriteDeniedForRole(user.role)) return false;

    // A staff/personnel identity cannot become an Office actor through a
    // mistakenly-true capability flag.
    if (user.staffMember) return false;

    const linkedOfficeId = user.lawyer?.officeId ?? undefined;
    // B1 (owner GO 2026-09-27): hedef ofis istemcinin beyanından DEĞİL, doğrulanan kaynaktan gelir. Çağıran
    // vermezse (F01 guard'ı, liste projeksiyonları) hedef, tenant'ın DB'deki TEK ofisidir (Office.tenantId
    // @unique; kontrollü yürütme servisindeki sunucu-tarafı çözümle aynı). Böylece cross-office kontrolü rota
    // kapısında da çalışır; bağlı avukatının officeId'si tenant'ın ofisini göstermeyen aktör elenir.
    // Tenant ofisi çözülemiyorsa bağ tenant'a ait bir ofisi göstermiyor demektir → fail-closed (kontrollü
    // yürütmenin OFFICE_CONTEXT_UNRESOLVED emsali).
    if (linkedOfficeId && !targetOfficeId) {
      const tenantOfficeId = await this.resolveTenantOfficeId(tenantId, db);
      if (!tenantOfficeId || tenantOfficeId !== linkedOfficeId) return false;
    }
    if (targetOfficeId && linkedOfficeId && targetOfficeId !== linkedOfficeId) return false;

    // UserRole.ADMIN is the canonical super-admin mapping. No SUPER_ADMIN role
    // or enum is introduced here.
    if (user.role === 'ADMIN') return true;

    const lawyer = user.lawyer;
    if (!lawyer || !linkedOfficeId) return false;
    return (
      lawyer.lawyerRank === 'PARTNER' ||
      lawyer.lawyerRank === 'MANAGER' ||
      lawyer.canApproveOfficeActions === true
    );
  }

  /**
   * AK-1a — F01 YAZMA yüklemi: `isF01ActorAuthorized` + VIEWER eleme (DB rolüne göre). OFFICE yazma
   * rotalarının guard'ı (`OfficeF01AuthorizationGuard`, POST/PUT/PATCH/DELETE) bunu kullanır.
   */
  async isF01WriteActorAuthorized(userId: string, tenantId: string, targetOfficeId?: string): Promise<boolean> {
    return this.isF01ActorAuthorized(userId, tenantId, targetOfficeId, { write: true });
  }

  /**
   * K4-2 (owner GO 2026-09-28) — F01 YAZMA yetkisinin yazma transaction'ı İÇİNDEKİ yetkili değerlendirmesi: aktörün
   * `Lawyer` → `User` satırları `FOR SHARE` kilitlenir (iptal yollarıyla aynı sıra) ve AYNI yüklem (`write: true`)
   * kilit altında, aynı tx istemcisiyle yeniden sorulur. İptal önce commit ettiyse → false; bu kilit önce alındıysa
   * iptal (rütbe/delege/ofis değişikliği, pasifleştirme) yazma commit edene kadar bekler.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * ///  - CaseService.withCasePermissionGrantAuthority() → PATCH /cases/:id/lawyers/:id, PATCH /cases/:id/staff/:id, POST /cases/:id/lawyers (yetki alanı varsa)
   * /// </remarks>
   */
  async isF01WriteActorAuthorizedInTx(tx: Prisma.TransactionClient, userId: string, tenantId: string): Promise<boolean> {
    await lockExecutionActorRows(tx, userId);
    return this.isF01ActorAuthorized(userId, tenantId, undefined, { write: true, db: tx });
  }

  /**
   * K4-3/K4-4 (owner GO 2026-09-28) — `isApproverEligible` yüklemine bağlı yetki VERME / erişim açma yazılarının
   * (portal hesabı, dosya ücret sözleşmesi) transaction İÇİNDEKİ yetkili değerlendirmesi: kilit + AYNI yüklem.
   * Mali yürütme kontrolü (`assertApproverExecutionAuthorityInTx`) DEĞİLDİR — VIEWER kodu/semantiği eklemez;
   * yolların mevcut kuralı aynen korunur.
   */
  async isApproverEligibleInTx(tx: Prisma.TransactionClient, userId: string, tenantId: string): Promise<boolean> {
    await lockExecutionActorRows(tx, userId);
    return this.isApproverEligible(userId, tenantId, tx);
  }

  /** B1 — tenant'ın tek ofisinin kimliği (Office.tenantId @unique); ofis yoksa undefined (kontrol uygulanamaz). */
  private async resolveTenantOfficeId(
    tenantId: string,
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<string | undefined> {
    const office = await db.office.findUnique({ where: { tenantId }, select: { id: true } });
    return office?.id;
  }

  /**
   * PAYOUT-APPROVAL-2 (2026-07-04, owner kararı) — eligibility'yi actionCode'a göre dispatch eder.
   * isApproverEligible() KASITLI OLARAK DEĞİŞTİRİLMEDİ: disposition ve her başka actionCode bu
   * metodun eski davranışını AYNEN kullanmaya devam eder (sıfır regresyon). Yalnız CLIENT_PAYOUT_POST
   * izole PayoutApprovalPolicy'ye yönlendirilir (money-out için MANAGER'ı da kabul eder; bu genişleme
   * disposition'a veya başka bir actionCode'a SIZMAZ). Üçüncü bir action-özel policy gerekirse buraya
   * yeni bir dal eklenir — registry ŞİMDİLİK kurulmuyor (YAGNI, tek dal yeterli).
   */
  private async resolveApproverEligible(
    req: OfficeApprovalRequest,
    approverUserId: string,
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<boolean> {
    if (req.actionCode === ActionCode.CLIENT_PAYOUT_POST) {
      return await this.payoutApprovalPolicy.isEligible(approverUserId, req.tenantId, db) || this.isStaffSecondApproverFor(req, approverUserId, db);
    }
    // CLIENT-P2-U03-TRACK-B-I03 (charter §41, owner kararı PR #1761) — ÜÇÜNCÜ dal. Aynı izolasyon
    // deseni: yalnız bu actionCode disclosure politikasına gider (MANAGER dahil), diğer hiçbir
    // actionCode etkilenmez ve paylaşılan isApproverEligible() DEĞİŞTİRİLMEZ.
    if (req.actionCode === ActionCode.CLIENT_FINANCIAL_DISCLOSURE_APPROVE) {
      return this.clientFinancialDisclosureApprovalPolicy.isEligible(approverUserId, req.tenantId, db);
    }
    if (await this.isApproverEligible(approverUserId, req.tenantId, db)) return true;
    if (await this.delegatedDecision(req, approverUserId, db)) return true;
    return this.isStaffSecondApproverFor(req, approverUserId, db);
  }

  /**
   * S2 (owner 31.12.2026): ikinci mali yetkili personel, yalnız kendisine açık para işlemlerinde onaycıdır; genel `isApproverEligible` genişlemez.
   * Callers: resolveApproverEligible, OfficeApprovalController.detail.
   */
  async isStaffSecondApproverFor(req: Pick<OfficeApprovalRequest, 'actionCode' | 'tenantId'>, userId: string, db: Prisma.TransactionClient = this.prisma): Promise<boolean> {
    return staffSecondApproverMayDecide(req) && isStaffSecondFinanceApprover(db, req.tenantId, userId);
  }

  /** Personel ikinci yetkilinin onay kutusu: yalnız karar verebileceği türler; yetkili değilse null. Caller: OfficeApprovalController.inbox. */
  async staffSecondApproverInbox(tenantId: string, actorId: string, status?: OfficeApprovalStatus): Promise<OfficeApprovalRequest[] | null> {
    if (!(await isStaffSecondFinanceApprover(this.prisma, tenantId, actorId))) return null;
    return (await this.listForTenant(tenantId, { view: 'inbox', callerUserId: actorId, status })).filter(staffSecondApproverMayDecide);
  }

  private async delegatedDecision(req: OfficeApprovalRequest, actorId: string, db: Prisma.TransactionClient) {
    if (!isDelegable(req) || req.status !== OfficeApprovalStatus.PENDING_APPROVAL) return undefined;
    const rows = await currentDelegations(db, req.tenantId, actorId);
    return (await applicableDelegations(db, [req], rows, this.caseScope)).get(req.id)?.[0];
  }

  /** Approver yeterliliği — değilse 403. (Predikat resolveApproverEligible'da; karar metodları bunu çağırır.) */
  private async assertApproverEligibleForRequest(
    req: OfficeApprovalRequest,
    approverUserId: string,
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<void> {
    await this.assertApprovalDecisionRoleAllowed(approverUserId, db); // VIEWER ONAY KARARI SINIRI — rütbe/delege denetiminden ÖNCE
    if (!(await this.resolveApproverEligible(req, approverUserId, db))) {
      throw await this.notEligibleRefusal(req, approverUserId, db);
    }
  }

  /** S04-B1: devralana, bu işlem için aldığı devrin durumunu (başlamadı / doldu / geri alındı / bu talebe uymuyor) ayrı kodla söyler. */
  private async notEligibleRefusal(req: OfficeApprovalRequest, actorId: string, db: Prisma.TransactionClient): Promise<Error> {
    return (isDelegable(req) ? await delegationRefusal(db, req.tenantId, actorId, req.actionCode) : undefined)
      ?? approvalRefusal(403, 'OFFICE_APPROVAL_NOT_ELIGIBLE', 'Onay yetkisi yok (aktif, aynı tenant, PARTNER veya yetkilendirilmiş avukat gerekir).');
  }

  /**
   * VIEWER ONAY KARARI SINIRI (owner GO 2026-09-10, AK-1a eki): rol KARAR ANINDA DB'den okunur (çağıranın beyanı
   * değil); VIEWER hiçbir actionCode'da (payout ve FD politikaları dahil) karar veremez — bağlı avukatın
   * rütbesi/delegasyonu bu yasağı AŞMAZ. Yalnız karar metotları (approve / reject / requestRevision /
   * approveWithChanges) çağırır ve commitDecision'dan ÖNCE çalışır → ret halinde karar kaydı, domain senkronu ve
   * audit YOK. isApproverEligible() DEĞİŞMEDİ: inbox/detay görünürlüğü ve onu kullanan diğer kapılar aynen kalır.
   */
  private async assertApprovalDecisionRoleAllowed(
    approverUserId: string,
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<void> {
    const actor = await db.user.findUnique({ where: { id: approverUserId }, select: { role: true } });
    assertApprovalDecisionRole(actor?.role);
  }

  /**
   * K4-1 (owner GO 2026-09-28) — karar YETKİSİNİN transaction içindeki yetkili değerlendirmesi.
   *
   * Karar metodlarının transaction DIŞINDAKİ kontrolleri ucuz erken-fail olarak kalır; YETKİLİ karar burasıdır:
   * ilk durum değişikliğinden ve domain senkronundan (tahsilat iptali, ClaimItem yüksek etkili değişiklik, mali
   * dosya kapama, dağıtım onayı) ÖNCE, aynı transaction'da. Aktörün `Lawyer` → `User` satırları `FOR SHARE`
   * kilitlenir — iptal yollarıyla AYNI sıra (LawyerService.update delegasyon/rütbe: Lawyer; LawyerService.delete:
   * önce Lawyer sonra User):
   *  - iptal ÖNCE commit ettiyse kilitli okuma en son satırı görür → 403, karar/senkron/denetim YOK;
   *  - karar kilidi ÖNCE aldıysa iptalin UPDATE'i karar commit/rollback olana kadar BEKLER.
   * Her yolun KENDİ kuralı ayrı ayrı yeniden değerlendirilir: karar rolü sınırı (VIEWER), öz-onay yasağı
   * (bütün türlerde ve bütün karar yollarında kesin; R06 / S34) ve
   * actionCode'a göre uygunluk (payout / FD / genel). Mali YÜRÜTME kontrolü (`assertApproverExecutionAuthorityInTx`,
   * `FINANCIAL_EXECUTION_DENIED_VIEWER`) KULLANILMAZ — kararın kuralları farklıdır; yalnız kilit yardımcısı ortaktır.
   * Durum CAS'ı ve domain senkronunun stale-state kontrolleri aynen korunur.
   */
  private async authorizeDecisionInTx(
    tx: Prisma.TransactionClient,
    req: OfficeApprovalRequest,
    approverUserId: string,
    next: OfficeApprovalStatus,
  ): Promise<DecisionBasis | undefined> {
    // Owner kararı 27.12.2026, soru 51 (B): mali onayı yalnız mali yetki sahibi ya da ikinci mali yetkili verir. Ret ve revizyon para
    // hareketi doğurmaz, açıktır. Kilit bütün satır kilitlerinden ÖNCE alınır; yetki arada geri alınırsa karar olmaz.
    const financeGrant = isFinancialApproval(req) && (next === OfficeApprovalStatus.APPROVED || next === OfficeApprovalStatus.APPROVED_WITH_CHANGES);
    if (financeGrant) await lockFinanceAuthorityInTx(tx, req.tenantId, 'USE');
    const expense = req.actionCode === 'EXPENSE_REQUEST_SEND';
    if (expense) await lockExpenseRequest(tx, req.tenantId, req.targetRef);
    const direct = !isDelegable(req) || await this.isApproverEligible(approverUserId, req.tenantId, tx);
    const grant = direct ? undefined : await this.delegatedDecision(req, approverUserId, tx);
    if (!direct && !grant) {
      await this.assertCaseVisible(req, approverUserId, tx);
      throw await this.notEligibleRefusal(req, approverUserId, tx);
    }
    const creator = expense ? (await tx.expenseRequest.findFirst({
      where: { tenantId: req.tenantId, id: req.targetRef }, select: { createdById: true },
    }))?.createdById : undefined;
    let basis: DecisionBasis | undefined;
    if (grant) {
      try {
        basis = await lockDelegatedDecision(tx, req, approverUserId, grant, creator, this.caseScope);
      } catch (error) {
        // Y-8: devir, kilit beklenirken kaybedilen dosya bağı yüzünden düştüyse yanıt devir reddi değil 404'tür.
        if (error instanceof HttpException) await this.assertCaseVisible(req, approverUserId, tx);
        throw error;
      }
    } else if (expense) {
      await lockApprovalPeople(tx, req.tenantId, [req.requesterUserId, approverUserId, ...(creator && creator !== 'system' ? [creator] : [])]);
      basis = { authority: 'DIRECT', decidedAt: (await decisionTime(tx)).toISOString() };
    } else {
      await lockExecutionActorRows(tx, approverUserId);
    }
    // Y-8: dosya görme kapsamı aktör satırları kilitliyken, öteki kurallardan ve ilk yazmadan ÖNCE yeniden okunur.
    await this.assertCaseVisible(req, approverUserId, tx);
    // R06b: etkisini göremediği avans düzeltmesine kimse karar veremez (ekrandaki `canDecide` ile aynı kural).
    if (await ledgerEffectHiddenFrom(tx, this.caseScope, req, approverUserId)) throw ledgerEffectHiddenRefusal(req);
    // Görme denetiminden sonra: gizli talebin varlığı bu retle öğrenilemez.
    if (financeGrant) await assertFinanceDecisionInTx(tx, req.tenantId, approverUserId);
    // B03-b: karar okumaya hizalıdır — talep eden ve karar veren TEK kanıtlı kişi olmalıdır (ekrandaki `canDecide` ile aynı
    // kural; işlem türünden ve bayraktan bağımsız). Uygunluk ve öz-onay kurallarından ÖNCE, ilk yazmadan ÖNCE.
    await this.assertPartiesProven(tx, req.tenantId, [
      { party: 'REQUESTER', userId: req.requesterUserId },
      ...(approverUserId === req.requesterUserId ? [] : [{ party: 'APPROVER' as const, userId: approverUserId }]),
    ]);
    // F05: pasif karar vereni kabul etme. Kart şartı artık yalnız bu iki koda ait değildir (B03-c): mali kararlar dahil
    // bütün türlerde uygunluk yüklemi aynı `isUsableApproverCard` kuralını kullanır.
    if (req.actionCode === ActionCode.CHANGE_STATUS || req.actionCode === 'EXPENSE_REQUEST_SEND') {
      const actor = await tx.user.findUnique({
        where: { id: approverUserId },
        select: { lawyer: { select: { tenantId: true, isActive: true } } },
      });
      if (!isUsableApproverCard(actor?.lawyer, req.tenantId)) {
        throw approvalRefusal(403, 'OFFICE_APPROVAL_LAWYER_CARD_REQUIRED', 'Geçerli avukat kartı gerekiyor.');
      }
    }
    // 3a/T-3: masrafı oluşturan da bağımsız ve kanıtlı kişi olmalıdır (`creator` masraf kilidi altında okundu).
    // Okunamayan ya da masraf olmayan hedefte dışlanacak kişi bilinmez → ekrandaki gibi karar yok.
    if (expense) {
      if (req.targetType !== 'ExpenseRequest' || !creator) throw approvalRefusal(404, 'EXPENSE_NOT_FOUND', 'Masraf talebi bulunamadı');
      if (creator !== 'system') {
        await this.assertPartiesProven(tx, req.tenantId, [{ party: 'EXPENSE_CREATOR', userId: creator }]);
        if (await isSameApprovalIdentity(tx, approverUserId, creator, req.tenantId)) {
          throw approvalRefusal(400, 'SELF_APPROVAL_FORBIDDEN', 'SELF_APPROVAL_FORBIDDEN: Kendi masraf talebinizi onaylayamazsınız.');
        }
      }
    }
    await this.assertNotSelfApproval(req, approverUserId, tx);
    // Kişi ayrılığı okunduktan SONRA bakılır: arada kesinleşen kimlik değişikliğinin izi de görünür. Ret ve revizyon açıktır.
    if ((next === OfficeApprovalStatus.APPROVED || next === OfficeApprovalStatus.APPROVED_WITH_CHANGES)
      && await hasReplacedApprovalIdentity(tx, req.tenantId, [req.requesterUserId, approverUserId], req.createdAt)) {
      throw approvalRefusal(409, 'OFFICE_APPROVAL_IDENTITY_CHANGED',
        'Talep açıldıktan sonra talep edenin ya da karar verenin TCKN bilgisi değişti; bu talep onaylanamaz. Talebi reddedin, işlem yeniden istensin.');
    }
    if (isDelegable(req)) {
      await this.assertApprovalDecisionRoleAllowed(approverUserId, tx);
      if (!grant && !(await this.isApproverEligible(approverUserId, req.tenantId, tx))) {
        throw approvalRefusal(403, 'OFFICE_APPROVAL_NOT_ELIGIBLE', 'Doğrudan onay yetkisi sona erdi.');
      }
    } else {
      await this.assertApproverEligibleForRequest(req, approverUserId, tx);
    }
    return basis;
  }

  /**
   * FINAL R03 / B03-b (owner kararı B) — genel onay motorunda kimliği kanıtsız tarafın talebi karara KAPALIDIR: kart yok,
   * geçerli TCKN yok ya da iki kartta farklı TCKN → 403 APPROVAL_IDENTITY_UNPROVEN; karar, domain senkronu ve denetim kaydı
   * YOK. K-A1 sınırının bayrağa ve dört duyarlı türe bağlı dar hâli bu motorda bununla DEĞİŞTİ (yalnız sıkılaştı); bayrak
   * kendi karar yolu olan FD onayında sürer. Talep açma ve geri çekme etkilenmez: talep bekler, kart bağlanınca açılır.
   */
  private async assertPartiesProven(
    db: Prisma.TransactionClient,
    tenantId: string,
    parties: ReadonlyArray<{ party: ApprovalIdentityParty; userId: string }>,
  ): Promise<void> {
    const unproven = await findUnresolvedApprovalParties(db, tenantId, parties);
    if (unproven.length > 0) {
      throw new ForbiddenException({ code: APPROVAL_IDENTITY_UNPROVEN, unproven, message: approvalIdentityUnprovenMessage(unproven) });
    }
  }

  private async commitDecision(
    id: string,
    next: OfficeApprovalStatus,
    approverUserId: string,
    note: string | null,
    auditAction: string,
    // Yetki yalnız talebin DEĞİŞMEZ alanlarına (talep sahibi, actionCode, tenant) dayanır; durum aşağıdaki CAS ile korunur.
    req: OfficeApprovalRequest,
    extra: Record<string, unknown> = {},
  ): Promise<OfficeApprovalRequest> {
    let updated: OfficeApprovalRequest | null = null;
    let afterSync: OfficeApprovalRequest | null = null;
    let basis: DecisionBasis | undefined;
    await this.prisma.$transaction(async (tx) => {
      // K4-1: yetki kilit ALTINDA ve ilk yazmadan (durum CAS'ı + domain senkronu) ÖNCE.
      basis = await this.authorizeDecisionInTx(tx, req, approverUserId, next);
      if (basis?.authority === 'DELEGATED' && next === OfficeApprovalStatus.APPROVED_WITH_CHANGES) {
        throw approvalRefusal(403, 'APPROVAL_DELEGATION_CHANGES_NOT_ALLOWED', 'Süreli devir işlem içeriğini değiştirme yetkisi vermez.');
      }
      const res = await tx.officeApprovalRequest.updateMany({
        where: { id, status: OfficeApprovalStatus.PENDING_APPROVAL },
        // NOT: savedIntent (orijinal niyet) burada ASLA guncellenmez; approver degisikligi yalniz extra (replacement*) ile gelir.
        data: { status: next, approverUserId, decidedAt: basis ? new Date(basis.decidedAt) : new Date(), decisionNote: note, ...extra },
      });
      if (res.count === 0) throw approvalRefusal(409, 'OFFICE_APPROVAL_CONCURRENT_CHANGE', 'Talep eszamanli degistirildi; karar uygulanmadi.');
      updated = await this.requireRequestInTransaction(tx, id);
      if (basis) await this.auditLog(auditAction, updated, approverUserId, tx, basis);
      if (this.domainSync) {
        await this.syncDomainAfterDecision(tx, updated);
        // Alan eşitlemesi AYNI işlem içinde talebi uygulayıp yürütme durumunu değiştirebilir (ör. NOT_RUN → SUCCEEDED).
        // Yanıt, eşitlemeden ÖNCEKİ okumayı değil eşitleme SONRASI kaydı taşır; aksi hâlde onaylayan, uygulanmış
        // değişikliği "çalışmadı" görür. Denetim kaydı karar anı görüntüsünü yazmaya devam eder (aşağıda `updated`).
        afterSync = await this.requireRequestInTransaction(tx, id);
      }
    });
    if (!updated) throw approvalRefusal(409, 'OFFICE_APPROVAL_CONCURRENT_CHANGE', 'Talep eszamanli degistirildi; karar uygulanmadi.');
    if (!basis) await this.auditLog(auditAction, updated, approverUserId);
    return afterSync ?? updated;
  }

  /** Hedef kaydın kuralı kararı kodsuz reddederse ret karar yüzeyinin koduyla döner (S04-B1); işlem yine bütünüyle geri alınır. */
  private async syncDomainAfterDecision(tx: Prisma.TransactionClient, decided: OfficeApprovalRequest): Promise<void> {
    try {
      await this.domainSync?.syncAfterDecision(tx, decided);
    } catch (error) {
      throw withTargetRefusalCode(error);
    }
  }

  /** Yürütme işaretleyicisi: yalnız status=APPROVED + executionStatus NOT_RUN/RUNNING → tek-yön geçiş (idempotent). */
  private async markExecution(
    id: string,
    next: OfficeApprovalExecutionStatus,
    auditAction: string,
    byUserId: string,
    setExecutedAt: boolean,
    extraData: Prisma.OfficeApprovalRequestUpdateManyMutationInput = {}, // P4-5C-1: FAILED'de retryCount/lastRetryAt için
    beforeWrite?: ExecutionWriteGuard,
  ): Promise<OfficeApprovalRequest> {
    const req = await this.requireRequest(id);
    // APPROVED ve APPROVED_WITH_CHANGES yürütülebilir onay durumlarıdır (ikisi de "onaylandı").
    const executable =
      req.status === OfficeApprovalStatus.APPROVED || req.status === OfficeApprovalStatus.APPROVED_WITH_CHANGES;
    if (!executable) {
      throw new ConflictException('Yalnız APPROVED/APPROVED_WITH_CHANGES talep yürütülebilir/işaretlenebilir.');
    }
    const res = await this.guardedUpdate(beforeWrite, {
      where: {
        id,
        status: { in: [OfficeApprovalStatus.APPROVED, OfficeApprovalStatus.APPROVED_WITH_CHANGES] },
        executionStatus: { in: [OfficeApprovalExecutionStatus.NOT_RUN, OfficeApprovalExecutionStatus.RUNNING] },
      },
      data: { executionStatus: next, ...(setExecutedAt ? { executedAt: new Date() } : {}), ...extraData },
    });
    if (res.count === 0) throw new ConflictException('Yürütme zaten sonlanmış (idempotent guard).');
    const updated = await this.requireRequest(id);
    await this.auditLog(auditAction, updated, byUserId);
    return updated;
  }

  /** Yürütme CAS'ı: koruma verilmişse onunla AYNI transaction'da (kontrollü yürütme), verilmemişse (cron) eskisi gibi tek yazma. */
  private guardedUpdate(guard: ExecutionWriteGuard | undefined, args: Prisma.OfficeApprovalRequestUpdateManyArgs): Promise<Prisma.BatchPayload> {
    if (!guard) return this.prisma.officeApprovalRequest.updateMany(args);
    return this.prisma.$transaction(async (tx) => {
      await guard(tx);
      return tx.officeApprovalRequest.updateMany(args);
    });
  }

  /** Olgusal kayıt AuditLog'a. GİZLİLİK: ham savedIntent YAZILMAZ — yalnız payloadHash + kimlik/durum alanları. */
  private async auditLog(action: string, req: OfficeApprovalRequest, actorUserId: string, tx?: Prisma.TransactionClient, basis?: DecisionBasis): Promise<void> {
    const input = {
      tenantId: req.tenantId,
      action,
      entityType: 'OFFICE_APPROVAL',
      entityId: req.id,
      userId: actorUserId, // truthful actor (system/unknown DEĞİL)
      metadata: {
        ...(basis ? { ...basis, approvalRequestId: req.id } : {}),
        actionCode: req.actionCode,
        targetType: req.targetType,
        targetRef: req.targetRef,
        status: req.status,
        executionStatus: req.executionStatus,
        payloadHash: req.payloadHash, // HASH only — ham savedIntent/payload audit'e SIZMAZ
        ...(req.replacementPayloadHash ? { replacementPayloadHash: req.replacementPayloadHash } : {}), // yalnız hash
        requesterUserId: req.requesterUserId,
        ...(req.approverUserId ? { approverUserId: req.approverUserId } : {}),
        // NOT: ham decisionNote/reason/savedIntent/replacementSavedIntent audit metadata'ya YAZILMAZ (yalnız DB alanları).
      },
    };
    if (tx) await this.audit.logInTransaction(tx, input);
    else await this.audit.log(input);
  }
}
