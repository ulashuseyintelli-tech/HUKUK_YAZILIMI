import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Optional,
  NotFoundException,
} from "@nestjs/common";
import { PrismaService } from "@/prisma/prisma.service";
import { Prisma } from "@prisma/client";
import { lockCaseOrderForChange } from "@/common/case-task-order";
import { assertNotOffboardingInTx } from "../office-lifecycle/access-state";
import { assertCardOfficeInTx } from "../person-availability/manager-continuity";
import { CaseViewScopeService, requireCaseViewScope } from "./case-view-scope.service";
import { PermissionHardGuardService } from "../permission-diagnostics/permission-hard-guard.service";

// WP-1d-5-4 — Hukuki Sorumlu Avukat (CaseLawyer.isResponsible) KONTROLLÜ DEĞİŞİKLİĞİ (backend, ilk impl).
// Sözleşmeler: #470 contract · #471 matrix · #472 product/legal decisions · #473 endpoint/audit contract.
// Kanonik ilke: "Hukuki sorumlu avukat DEVREDİLMEZ; hukuki sorumlu avukat kaydı KURALLI şekilde DEĞİŞTİRİLİR."
//
// İZOLE servis: operation owner (Case.responsibleLawyer/StaffId), sorumluPersonelId, CaseStaff.roleOnCase,
// Task alanlarına DOKUNMAZ. Yapısal olarak yalnız Lawyer (CaseLawyer bir Lawyer'a bağlanır; staff hedef olamaz).
//
// State: eski responsible → {isResponsible:false, role:'ASSIGNED'} · yeni → {isResponsible:true, role:'RESPONSIBLE'}
// (isResponsible ⇔ role==='RESPONSIBLE' coupling korunur). clear-before-set sırası: partial unique index
// `case_lawyer_one_responsible_per_case (caseId) WHERE isResponsible=true` mid-tx >1 true'yu engeller (#229).
//
// Audit: AuditLog TEK otorite. Tek CASE_LAWYER event'i (promote) `metadata.changeType=LEGAL_RESPONSIBLE_LAWYER_CHANGED`
// + caseId taşır → responsibility-history mevcut legalResponsibleEvents tanıyıcısı bunu EVENT_CONFIRMED okur
// (reconstruction refactor YOK). Not: LEGAL_RESPONSIBLE_MISSING ayrı bir READ-side warn/report sinyalidir (karışmaz).
// State-transition + audit AYNI $transaction içinde (atomik).

export interface ChangeLegalResponsibleResult {
  caseId: string;
  previousLawyerId: string;
  newLawyerId: string;
  changedAt: string;
  auditLogId: string;
}

@Injectable()
export class LegalResponsibleLawyerService {
  constructor(
    private prisma: PrismaService,
    private hardGuard: PermissionHardGuardService,
    @Optional() private readonly caseView?: CaseViewScopeService,
  ) {}

  /** Çağrıldığı yer: CaseController.changeLegalResponsibleLawyer. */
  async changeLegalResponsibleLawyer(
    tenantId: string,
    caseId: string,
    dto: { lawyerId?: string; reason?: string; note?: string },
    userId: string,
    role: string,
  ): Promise<ChangeLegalResponsibleResult> {
    const actorContext = {
      tenantId,
      actorUserId: userId,
      role,
      entityId: caseId,
      requestPath: `PATCH /cases/${caseId}/legal-responsible-lawyer`,
    };
    // AK-1c: DB-backed staff denial precedes the technical ADMIN shortcut.
    try {
      await this.assertActorBoundary(this.prisma, tenantId, userId, role);
    } catch (error) {
      if (error instanceof ForbiddenException) {
        await this.hardGuard.emitDenied("cases.legalResponsibleLawyer", actorContext, error.message);
      }
      throw error;
    }
    await this.hardGuard.assertBridgeAdmin("cases.legalResponsibleLawyer", actorContext);

    // 2) Payload (reason ZORUNLU; trim sonrası boş olamaz).
    const lawyerId = dto.lawyerId?.trim();
    const reason = dto.reason?.trim();
    if (!lawyerId) {
      throw new BadRequestException("Hedef avukat (lawyerId) zorunludur. [INVALID_LEGAL_RESPONSIBLE_PAYLOAD]");
    }
    if (!reason) {
      throw new BadRequestException("Değişiklik gerekçesi (reason) zorunludur. [LEGAL_RESPONSIBLE_REASON_REQUIRED]");
    }
    const note = dto.note?.trim() || undefined;

    // 3) Dosya bu tenant'ta mı (cross-tenant → 404).
    const view = requireCaseViewScope(this.caseView);
    const scope = await view?.scopeWhere(tenantId, userId);
    const kase = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId, ...(scope ? { AND: [scope] } : {}) }, select: { id: true },
    });
    if (!kase) throw new NotFoundException("Dosya bulunamadı. [CASE_NOT_FOUND]");

    // 4) Hedef avukat bu dosyaya bağlı bir CaseLawyer olmalı (ilk sürümde otomatik ekleme YOK; staff yapısal olarak
    //    CaseLawyer olamaz → staff hedef otomatik elenir).
    const target = await this.prisma.caseLawyer.findFirst({
      where: { caseId, lawyerId },
      select: { id: true, lawyerId: true, isResponsible: true },
    });
    if (!target) {
      throw new NotFoundException("Hedef avukat bu dosyaya bağlı değil. [TARGET_CASE_LAWYER_NOT_FOUND]");
    }

    // 5) Mevcut hukuki sorumlu(lar): tam-1 invariant. 0 veya (DB index'iyle imkânsız olsa da) >1 → 409; uç ONARMAZ.
    const responsibles = await this.prisma.caseLawyer.findMany({
      where: { caseId, isResponsible: true },
      select: { id: true, lawyerId: true },
    });
    if (responsibles.length !== 1) {
      throw new ConflictException(
        "Dosyanın hukuki sorumlu avukat kaydı tam-1 değil; bu işlem onarım yapmaz. [LEGAL_RESPONSIBLE_INVARIANT_VIOLATION]",
      );
    }
    const current = responsibles[0];

    // 6) Hedef zaten current responsible ise no-op değil → 409 (state değişmez, audit yazılmaz).
    if (current.id === target.id || current.lawyerId === lawyerId) {
      throw new ConflictException(
        "Hedef avukat zaten hukuki sorumlu. [LEGAL_RESPONSIBLE_LAWYER_ALREADY_CURRENT]",
      );
    }

    const previousLawyerId = current.lawyerId;

    // 7) Ayrılış ve hesap kapatma ile aynı kilit sırası. User UPDATE yeni FK bağını da sıralar.
    const audit = await this.prisma.$transaction(async tx => {
      const cards = await tx.$queryRaw<{ id: string; userId: string | null }[]>`
        SELECT "id", "userId" FROM "Lawyer"
        WHERE "tenantId" = ${tenantId} AND ("id" IN (${previousLawyerId}, ${lawyerId}) OR "userId" = ${userId})
        ORDER BY "id" FOR UPDATE`;
      const targetCard = cards.find(card => card.id === lawyerId);
      if (!targetCard || !cards.some(card => card.id === previousLawyerId)) {
        throw new NotFoundException("Avukat bulunamadı.");
      }
      const accounts = Prisma.join(targetCard.userId ? [userId, targetCard.userId] : [userId]);
      await tx.$queryRaw`SELECT "id" FROM "StaffMember"
        WHERE "tenantId" = ${tenantId} AND "userId" IN (${accounts}) ORDER BY "id" FOR UPDATE`;
      await tx.$queryRaw`SELECT "id" FROM "User"
        WHERE "tenantId" = ${tenantId} AND "id" IN (${accounts}) ORDER BY "id" FOR UPDATE`;
      const actorCardId = await this.assertActorBoundary(tx, tenantId, userId, role);
      // Kart taraması ile User kilidi arasında bağlanan avukatı ters sırada kilitleme.
      if (actorCardId !== (cards.find(card => card.userId === userId)?.id ?? null)) {
        throw new ConflictException("Hesap bağlantısı değişti. İşlemi yeniden başlatın.");
      }
      await lockCaseOrderForChange(tx, [caseId]);
      const lockedCase = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "Case" WHERE "tenantId" = ${tenantId} AND "id" = ${caseId} FOR UPDATE`;
      if (!lockedCase.length) throw new NotFoundException("Dosya bulunamadı. [CASE_NOT_FOUND]");
      await tx.$queryRaw`SELECT "id" FROM "CaseLawyer" WHERE "caseId" = ${caseId} ORDER BY "id" FOR UPDATE`;
      const result = await changeUnderLocks(tx, {
        tenantId, actorUserId: userId, caseId, previousLawyerId, nextLawyerId: lawyerId, addToCase: false,
      }, {
        currentId: current.id, targetId: target.id, reason, note, scope: await view?.scopeWhere(tenantId, userId, tx),
      });
      return result.audit;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted }).catch(async (error: unknown) => {
      // Emit outside the rolled-back transaction, after releasing its User lock.
      if (error instanceof ForbiddenException) {
        await this.hardGuard.emitDenied("cases.legalResponsibleLawyer", actorContext, error.message);
      }
      throw error;
    });

    return {
      caseId,
      previousLawyerId,
      newLawyerId: lawyerId,
      changedAt: audit.createdAt.toISOString(),
      auditLogId: audit.id,
    };
  }

  private async assertActorBoundary(
    db: Prisma.TransactionClient,
    tenantId: string,
    userId: string,
    role: string,
  ): Promise<string | null> {
    if (typeof tenantId !== "string" || !tenantId.trim() || typeof userId !== "string" || !userId.trim()) {
      throw new ForbiddenException("Bu işlem için yetkiniz yok. [LEGAL_RESPONSIBLE_CHANGE_FORBIDDEN]");
    }
    const actor = await db.user.findFirst({
      where: { id: userId, tenantId },
      select: { role: true, isActive: true, staffMember: { select: { id: true } },
        lawyer: { select: { id: true, tenantId: true, officeId: true, isActive: true } } },
    });
    // Staff linkage is disqualifying even for inactive personnel or a dual profile.
    // Existing ADMIN-only authority remains necessary; F01 rank/delegation is not substituted.
    if (!actor || !actor.isActive || actor.staffMember || role !== "ADMIN" || actor.role !== "ADMIN" ||
        (actor.lawyer && (!actor.lawyer.isActive || actor.lawyer.tenantId !== tenantId))) {
      throw new ForbiddenException("Bu işlem için yetkiniz yok. [LEGAL_RESPONSIBLE_CHANGE_FORBIDDEN]");
    }
    if (actor.lawyer) await assertCardOfficeInTx(db, tenantId, actor.lawyer.officeId);
    return actor.lawyer?.id ?? null;
  }
}

type LegalTransfer = {
  requestId?: string;
  tenantId: string;
  actorUserId: string;
  caseId: string;
  previousLawyerId: string;
  nextLawyerId: string;
  addToCase: boolean;
};

/**
 * Çağıran: OfficeLifecycleService.transfer → applyTransfers. F01 + B3, görünür dosya ve kişi → dosya → görev → üyelik
 * kilitleri çağıranın aynı işlemi içindedir. Burada ters sırada kişi kilidi alınmaz.
 */
export async function transferLegalOwnerInTx(
  tx: Prisma.TransactionClient, input: LegalTransfer,
): Promise<{ addedToCase: boolean }> {
  if (![input.tenantId, input.caseId, input.previousLawyerId].every(id => typeof id === "string" && id.trim())) {
    throw new BadRequestException("Hukuki sorumlu bilgileri eksik.");
  }
  const { addedToCase } = await changeUnderLocks(tx, input);
  return { addedToCase };
}

/**
 * Çağıranlar: OfficeLifecycleService.transfer → applyTransfers (dosyalı görev, dosya sorumlusu), changeUnderLocks (hukuki sorumlu).
 * F01 + B3, dosya kapsamı ve satır kilitleri çağıranda. Üyelik açılması ayrıca açık seçim ve ADMIN gerektirir.
 */
export async function ensureTransferLawyerInTx(
  tx: Prisma.TransactionClient, input: Omit<LegalTransfer, "previousLawyerId">,
): Promise<{ addedToCase: boolean; id: string }> {
  const { tenantId, actorUserId, caseId, nextLawyerId } = input;
  if (![tenantId, actorUserId, caseId, nextLawyerId].every(id => typeof id === "string" && id.trim())) {
    throw new BadRequestException("Dosya üyeliği bilgileri eksik.");
  }
  const kase = await tx.case.findFirst({
    where: { id: caseId, tenantId },
    select: { lawyers: { where: { lawyerId: nextLawyerId }, select: { id: true } } },
  });
  if (!kase) throw new NotFoundException("Dosya bulunamadı. [CASE_NOT_FOUND]");
  const recipient = await tx.lawyer.findFirst({
    where: { id: nextLawyerId, tenantId },
    select: { isActive: true, officeId: true, userId: true,
      user: { select: { isActive: true, tenantId: true, staffMember: { select: { id: true } } } } },
  });
  if (!recipient || (recipient.userId !== null && recipient.user?.tenantId !== tenantId)) {
    throw new NotFoundException("Avukat bulunamadı.");
  }
  await assertCardOfficeInTx(tx, tenantId, recipient.officeId);
  if (!recipient.isActive || (recipient.user && (!recipient.user.isActive || recipient.user.staffMember))) {
    throw new ConflictException("Hedef avukat yeni görev için uygun değil. [LEGAL_RESPONSIBLE_INELIGIBLE]");
  }

  const target = kase.lawyers[0];
  if (target) return { addedToCase: false, id: target.id };
  if (input.addToCase !== true) {
    throw new ConflictException({
      code: "REPLACEMENT_NOT_ASSIGNED_TO_CASES", message: "Yeni sorumlu avukat dosyaya henüz atanmamış.",
    });
  }
  const admin = await tx.user.findFirst({
    where: { id: actorUserId, tenantId, isActive: true, role: "ADMIN", staffMember: { is: null } },
    select: { id: true },
  });
  if (!admin) throw new ForbiddenException("Dosyaya avukat ekleme yetkiniz yok.");
  const link = await tx.caseLawyer.create({
    data: { caseId, lawyerId: nextLawyerId, assignedById: actorUserId, role: "ASSIGNED",
      canSign: false, hasSignatureAuthority: false },
    select: { id: true },
  });
  // Geçmiş okuyucusu isResponsible=false değerini sorumluluk kaldırma olayı sayar.
  // Üyelik CREATE olayı yalnız eklenen avukatı ve rolü bildirir.
  await tx.auditLog.create({
    data: { tenantId, userId: actorUserId, action: "CREATE", entityType: "CASE_LAWYER", entityId: link.id,
      requestId: input.requestId, correlationId: input.requestId,
      newValues: { lawyerId: nextLawyerId, role: "ASSIGNED" }, metadata: { caseId, source: "OFFICE_LIFECYCLE_TRANSFER" } },
  });
  return { addedToCase: true, id: link.id };
}

// Çağıranlar: transferLegalOwnerInTx ve LegalResponsibleLawyerService.changeLegalResponsibleLawyer.
// PATCH üyelik yaratamaz. Ön okumadaki satırların silinip yeniden eklenmesi de çakışmadır.
async function changeUnderLocks(
  tx: Prisma.TransactionClient,
  input: LegalTransfer,
  patch?: { currentId: string; targetId: string; reason: string; note?: string; scope?: Prisma.CaseWhereInput | null },
) {
  const { tenantId, actorUserId, caseId, previousLawyerId, nextLawyerId } = input;
  if (patch?.scope) {
    const visible = await tx.case.findFirst({
      where: { id: caseId, tenantId, AND: [patch.scope] }, select: { id: true },
    });
    if (!visible) throw new NotFoundException("Dosya bulunamadı. [CASE_NOT_FOUND]");
  }
  const current = await tx.caseLawyer.findMany({
    where: { caseId, isResponsible: true, case: { tenantId } },
    select: { id: true, lawyerId: true, lawyer: { select: { tenantId: true, officeId: true } } },
  });
  const stale = () => new ConflictException("Dosya ekibi veya hukuki sorumlu değişti. [LEGAL_RESPONSIBLE_CHANGED]");
  if (current.length !== 1 || current[0].lawyerId !== previousLawyerId || previousLawyerId === nextLawyerId ||
      (patch && current[0].id !== patch.currentId)) throw stale();
  if (current[0].lawyer.tenantId !== tenantId) throw new NotFoundException("Avukat bulunamadı.");
  await assertCardOfficeInTx(tx, tenantId, current[0].lawyer.officeId);
  // applyTransfers tüm hedefleri denetler. PATCH aynı kontrolü hesapsız avukatlar için de yapar.
  if (patch) await assertNotOffboardingInTx(tx, tenantId, "LAWYER", nextLawyerId);
  const { id: targetId, addedToCase } = await ensureTransferLawyerInTx(tx, input);
  if (patch && targetId !== patch.targetId) throw stale();

  const demoted = await tx.caseLawyer.updateMany({
    where: { id: current[0].id, caseId, lawyerId: previousLawyerId, isResponsible: true },
    data: { isResponsible: false, role: "ASSIGNED" },
  });
  if (demoted.count !== 1) throw stale();
  const promoted = await tx.caseLawyer.updateMany({
    where: { id: targetId, caseId, lawyerId: nextLawyerId, isResponsible: false },
    data: { isResponsible: true, role: "RESPONSIBLE" },
  });
  if (promoted.count !== 1) throw stale();
  const audit = await tx.auditLog.create({
    data: {
      tenantId, action: "UPDATE", entityType: "CASE_LAWYER", entityId: targetId, userId: actorUserId,
      ...(input.requestId ? { requestId: input.requestId, correlationId: input.requestId } : {}),
      oldValues: { isResponsible: false, lawyerId: nextLawyerId },
      newValues: { isResponsible: true, role: "RESPONSIBLE", lawyerId: nextLawyerId },
      metadata: {
        caseId, changeType: "LEGAL_RESPONSIBLE_LAWYER_CHANGED", previousLawyerId, newLawyerId: nextLawyerId,
        ...(patch ? {
          reason: patch.reason, ...(patch.note ? { note: patch.note } : {}), source: "LEGAL_RESPONSIBLE_LAWYER_CHANGE_ENDPOINT",
        } : { source: "OFFICE_LIFECYCLE_TRANSFER" }),
      },
    },
    select: { id: true, createdAt: true },
  });
  return { audit, addedToCase };
}
