import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Optional,
} from "@nestjs/common";
import { PrismaService } from "@/prisma/prisma.service";
import { addressRows } from "@/common/f03-read-fields";
import { ADDRESS_ORIGIN_SELECT, foreignSelectionAudit, justifyForeignAddress } from "./foreign-address-selection";
import { Prisma, TebligatStatus } from "@prisma/client";
import {
  AddDebtorToCaseDto,
  UpdateCaseDebtorDto,
  NotificationMode,
} from "./dto/case-debtor.dto";
import { initialAddressSelection, withCaseDebtorAddressFields } from "./address-verification-basis";
import { AuditService } from "../audit/audit.service";
import { OfficeApprovalService } from "../office-approval/office-approval.service";
import { CaseDebtorLifecycleGuardService } from "../case-debtor-lifecycle-guard/case-debtor-lifecycle-guard.service";
import type { AuditActor } from "@/modules/client/client.service";
import { buildCaseDebtorFieldDiff } from "./case-debtor-audit.util";
import { CaseViewScopeService, requireCaseViewScope } from "../case/case-view-scope.service";
import { assertDebtorsInViewScope, resolveIdentityReferences } from "./debtor-case-binding";

const ALREADY_IN_CASE_MESSAGE = "Bu borçlu zaten bu takipte aynı rolle mevcut";

/** Eşzamanlı eklemede ön denetimi geçen ikinci yazma: yalnız `[caseId, debtorId, role]` benzersizliği aynı 409'a çevrilir. */
function rethrowCaseDebtorConflict(error: unknown): never {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
    const target = error.meta?.target;
    if (Array.isArray(target) && target.length === 3 && ["caseId", "debtorId", "role"].every((column) => target.includes(column))) {
      throw new ConflictException(ALREADY_IN_CASE_MESSAGE);
    }
  }
  throw error;
}

@Injectable()
export class CaseDebtorService {
  // C1A: OfficeApprovalService passivate capability-gate için (DebtorService.
  // assertCanManageDebtorLifecycle / LawyerService.assertCanManageLawyerLifecycle ile birebir
  // desen). AuditService @Global (AuditModule) — DebtorModule zaten import ediyor (Task D1A).
  // DBND-D2: caseDebtorLifecycleGuard opsiyonel — DebtorService'teki AYNI desen (mevcut test
  // dosyalarının çoğu updateCaseDebtor()'a dokunmuyor, kırılmasınlar).
  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
    private officeApproval: OfficeApprovalService,
    private readonly caseDebtorLifecycleGuard?: CaseDebtorLifecycleGuardService,
    // FINAL R04 8-A: dosyaya bağlanan borçlunun görünürlüğü (bayrak açıkken zorunlu; yoksa 403)
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
  ) {}

  private requireCaseDebtorLifecycleGuard(): CaseDebtorLifecycleGuardService {
    if (!this.caseDebtorLifecycleGuard) {
      throw new Error("CaseDebtorLifecycleGuardService yapılandırılmadı");
    }
    return this.caseDebtorLifecycleGuard;
  }

  // ==================== CASE DEBTOR OPERATIONS ====================

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CaseDebtorService.addDebtorToCase() → POST /cases/:caseId/debtors (seçili adres ownership guard)
  /// - CaseDebtorService.updateCaseDebtor() → PUT /case-debtors/:id (seçili adres ownership guard)
  /// </remarks>
  private async assertSelectedAddressBelongsToDebtor(
    debtorId: string,
    selectedAddressId?: string | null
  ): Promise<void> {
    if (selectedAddressId === undefined || selectedAddressId === null) return;

    const address = await this.prisma.debtorAddress.findFirst({
      where: { id: selectedAddressId, debtorId },
      select: { id: true },
    });

    if (!address) {
      throw new NotFoundException("Adres bulunamadı veya bu borçluya ait değil");
    }
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CaseDebtorController.getCaseDebtors() → GET /cases/:caseId/debtors (legacy CaseDebtor okuyucu; ACTIVE-only default)
  /// </remarks>
  async getCaseDebtors(tenantId: string, caseId: string) {
    // Verify case belongs to tenant
    const caseRecord = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
    });

    if (!caseRecord) {
      throw new NotFoundException("Takip bulunamadı");
    }

    const caseDebtors = await this.prisma.caseDebtor.findMany({
      where: { caseId, lifecycleStatus: "ACTIVE" },
      include: {
        debtor: {
          include: { debtorAddresses: addressRows(true) },
        },
        selectedAddress: addressRows(true),
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    return caseDebtors.map((row) => withCaseDebtorAddressFields(row));
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CaseDebtorController.addDebtorToCase() → POST /cases/:caseId/debtors (Dosyaya mevcut borçlu ekleme)
  /// - CaseDebtorService.bulkAddDebtorsToCase() → Çoklu borçlu ekleme
  /// </remarks>
  async addDebtorToCase(tenantId: string, caseId: string, input: AddDebtorToCaseDto, actorUserId?: string) {
    // Verify case belongs to tenant
    const caseRecord = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
    });

    if (!caseRecord) {
      throw new NotFoundException("Takip bulunamadı");
    }

    const visibleCase = await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(tenantId, actorUserId);
    const references = await resolveIdentityReferences(this.prisma, tenantId, actorUserId, [input], visibleCase);
    const dto: AddDebtorToCaseDto = { ...input, debtorId: references.get(input.debtorId) ?? input.debtorId };

    // Verify debtor belongs to tenant
    const debtor = await this.prisma.debtor.findFirst({
      where: { id: dto.debtorId, tenantId },
      include: { debtorAddresses: true },
    });

    if (!debtor) {
      throw new NotFoundException("Borçlu bulunamadı");
    }

    await assertDebtorsInViewScope(this.prisma, tenantId, actorUserId, [dto.debtorId], visibleCase); // R06b S25

    // Check if debtor already exists in case with same role
    const existing = await this.prisma.caseDebtor.findFirst({
      where: {
        caseId,
        debtorId: dto.debtorId,
        role: dto.role || "ASIL_BORCLU",
      },
    });

    if (existing) {
      throw new ConflictException(ALREADY_IN_CASE_MESSAGE);
    }

    // Validate notification mode
    this.validateNotificationMode(dto.notificationMode, debtor.kepAddress, dto.ilanenJustification);

    const avalForDebtorId = await this.resolveAvalBeneficiary(caseId, dto.debtorId, dto.role || "ASIL_BORCLU", dto.avalForDebtorId);

    await this.assertSelectedAddressBelongsToDebtor(dto.debtorId, dto.selectedAddressId);
    const foreign = dto.selectedAddressId ? justifyForeignAddress(debtor.debtorAddresses.find((row) => row.id === dto.selectedAddressId), dto) : undefined;

    const create = (db: Prisma.TransactionClient) => db.caseDebtor.create({
      data: {
        caseId,
        debtorId: dto.debtorId,
        role: dto.role || "ASIL_BORCLU",
        avalForDebtorId,
        liabilityAmount: dto.liabilityAmount,
        liabilityType: dto.liabilityType,
        notificationMode: dto.notificationMode || "NORMAL",
        ...initialAddressSelection(dto, debtor.debtorAddresses),
        prepareNotification: dto.prepareNotification ?? true,
        ilanenJustification: dto.ilanenJustification,
        debtorLawyerId: dto.debtorLawyerId,
        debtorLawyerName: dto.debtorLawyerName,
        debtorLawyerBarNo: dto.debtorLawyerBarNo,
        caseNote: dto.caseNote,
      },
      include: {
        debtor: { include: { debtorAddresses: true } },
        selectedAddress: true,
      },
    }).catch(rethrowCaseDebtorConflict);

    // TODO: If prepareNotification is true, create notification record

    if (!foreign) return withCaseDebtorAddressFields(await create(this.prisma));
    return this.prisma.$transaction(async (tx) => {
      const caseDebtor = await create(tx);
      await this.audit.logInTransaction(tx, foreignSelectionAudit(tenantId, "CASE_DEBTOR", caseDebtor.id, actorUserId, foreign));
      return withCaseDebtorAddressFields(caseDebtor);
    });
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CaseDebtorController.updateCaseDebtor() → PUT /case-debtors/:id (Dosya borçlusu bilgilerini güncelleme;
  ///   userId req.user.id'den — DBND-D2)
  /// DBND-D2: PASSIVE kontrolü artık merkezi CaseDebtorLifecycleGuardService (diğer tüm CaseDebtor
  /// mutasyon yollarıyla aynı desen) — eski kopya inline kontrol kaldırıldı. role/liabilityAmount
  /// dahil değişen alanlar CASE_DEBTOR_UPDATE audit'e yazılır (değişiklik yoksa audit YOK).
  /// </remarks>
  async updateCaseDebtor(tenantId: string, caseDebtorId: string, dto: UpdateCaseDebtorDto, actor?: AuditActor) {
    const caseDebtor = await this.prisma.caseDebtor.findFirst({
      where: { id: caseDebtorId, case: { tenantId } },
      include: {
        case: true,
        debtor: true,
      },
    });

    if (!caseDebtor) {
      throw new NotFoundException("Dosya borçlusu bulunamadı");
    }

    await this.requireCaseDebtorLifecycleGuard().assertActiveByCaseDebtorId(tenantId, caseDebtorId, {
      expectedCaseId: caseDebtor.caseId,
    });

    // Validate notification mode if changing
    if (dto.notificationMode) {
      this.validateNotificationMode(
        dto.notificationMode,
        caseDebtor.debtor.kepAddress,
        dto.ilanenJustification || caseDebtor.ilanenJustification
      );
    }

    // Check role uniqueness if changing role
    if (dto.role && dto.role !== caseDebtor.role) {
      const existing = await this.prisma.caseDebtor.findFirst({
        where: {
          caseId: caseDebtor.caseId,
          debtorId: caseDebtor.debtorId,
          role: dto.role,
          id: { not: caseDebtorId },
        },
      });

      if (existing) {
        throw new ConflictException("Bu borçlu zaten bu takipte bu rolle mevcut");
      }
    }

    await this.assertSelectedAddressBelongsToDebtor(caseDebtor.debtorId, dto.selectedAddressId);

    // K3-L: lehine aval bilgisi yalnız AVAL rolünde; rol AVAL'dan çıkarsa bilgi temizlenir (DB CHECK ile aynı kural).
    const effectiveRole = dto.role ?? caseDebtor.role;
    const { addressReason, addressBasis, ...fields } = dto; // gerekçe ve dayanak sütun değildir, denetim kaydına yazılır
    const data: Record<string, unknown> = { ...fields };
    let foreign: ReturnType<typeof justifyForeignAddress>;
    // Başka adres seçmek kullanıcının açık seçimidir. Ekranın aynı adresi geri göndermesi seçim sayılmaz; kaynak değişmez.
    if (dto.selectedAddressId !== undefined && dto.selectedAddressId !== caseDebtor.selectedAddressId) {
      data.selectedAddressSource = dto.selectedAddressId ? "USER" : null;
      const address = dto.selectedAddressId
        ? await this.prisma.debtorAddress.findUnique({ where: { id: dto.selectedAddressId }, select: { id: true, ...ADDRESS_ORIGIN_SELECT } })
        : null;
      foreign = justifyForeignAddress(address, { addressReason, addressBasis });
    }
    if (dto.avalForDebtorId !== undefined) {
      data.avalForDebtorId = await this.resolveAvalBeneficiary(
        caseDebtor.caseId,
        caseDebtor.debtorId,
        effectiveRole,
        dto.avalForDebtorId,
      );
    } else if (effectiveRole !== "AVAL" && caseDebtor.avalForDebtorId) {
      data.avalForDebtorId = null;
    }

    const update = (db: Prisma.TransactionClient) => db.caseDebtor.update({
      where: { id: caseDebtorId },
      data,
      include: {
        debtor: { include: { debtorAddresses: true } },
        selectedAddress: true,
      },
    });
    const result = foreign
      ? await this.prisma.$transaction(async (tx) => {
          const updated = await update(tx);
          await this.audit.logInTransaction(tx, foreignSelectionAudit(tenantId, "CASE_DEBTOR", caseDebtorId, actor?.userId, foreign!));
          return updated;
        })
      : await update(this.prisma);

    // DBND-D2: role/liabilityAmount dahil değişen alanlar audit'e yazılır; gerçek değişiklik
    // yoksa (fieldDiff boş) audit YOK.
    const fieldDiff = buildCaseDebtorFieldDiff(caseDebtor, result);
    if (fieldDiff.length > 0) {
      await this.audit.log({
        tenantId,
        action: "CASE_DEBTOR_UPDATE",
        entityType: "CASE_DEBTOR",
        entityId: caseDebtorId,
        userId: actor?.userId,
        metadata: { fieldDiff },
      });
    }

    return withCaseDebtorAddressFields(result);
  }

  /**
   * K3-L (owner kararı 2026-09-28) — aval veren, lehine aval verdiği borçlu gibi sorumludur (çek tazminatı yalnız
   * keşideci ve keşideci lehine aval veren). Lehine aval bilgisi yalnız AVAL rolünde, kendisini göstermez ve aynı
   * dosyanın ETKİN borçlusunu gösterir; aksi 400 (sessiz kabul YOK).
   */
  private async resolveAvalBeneficiary(
    caseId: string,
    debtorId: string,
    role: string,
    avalForDebtorId: string | null | undefined,
  ): Promise<string | null> {
    if (avalForDebtorId === undefined || avalForDebtorId === null) return null;
    if (role !== "AVAL") {
      throw new BadRequestException({
        code: "AVAL_BENEFICIARY_ROLE_MISMATCH",
        message: "Lehine aval bilgisi yalnız aval veren rolünde girilebilir.",
      });
    }
    if (avalForDebtorId === debtorId) {
      throw new BadRequestException({
        code: "AVAL_BENEFICIARY_SELF",
        message: "Aval veren kendi lehine aval veremez.",
      });
    }
    const beneficiary = await this.prisma.caseDebtor.findFirst({
      where: { caseId, debtorId: avalForDebtorId, lifecycleStatus: "ACTIVE" },
      select: { id: true },
    });
    if (!beneficiary) {
      throw new BadRequestException({
        code: "AVAL_BENEFICIARY_NOT_IN_CASE",
        message: "Lehine aval verilen kişi bu dosyanın etkin borçlusu değil.",
      });
    }
    return avalForDebtorId;
  }

  /**
   * C1A (owner-locked 2026-07-02) — CaseDebtor passivate yetkisi. ClientService.
   * assertCanManageLifecycle / DebtorService.assertCanManageDebtorLifecycle / LawyerService.
   * assertCanManageLawyerLifecycle / PoaService.assertCanManagePoaLifecycle ile BİREBİR desen
   * (reuse, yeni altyapı YOK): PARTNER veya canApproveOfficeActions=true delege avukat.
   */
  private async assertCanManageCaseDebtorLifecycle(userId: string | undefined | null, tenantId: string): Promise<void> {
    if (!userId || !(await this.officeApproval.isApproverEligible(userId, tenantId))) {
      throw new ForbiddenException(
        "Dosya borçlusunu pasifleştirme yetkiniz yok (PARTNER veya yetkilendirilmiş avukat gerekir)"
      );
    }
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CaseDebtorController.removeCaseDebtor() → DELETE /case-debtors/:id (dosya borçlusunu aktif işlem öznesi olmaktan çıkarır; userId req.user.id'den; Task C1A)
  ///
  /// Task C1A: passivate semantiği DEĞİŞMEDİ (lifecycleStatus=PASSIVE, hard delete YOK, zaten
  /// PASSIVE ise no-op). Eklenen: capability gate (mutasyondan ÖNCE, addressTask iptali dahil hiçbir
  /// yazma yetkisiz aktörle olmaz) + aynı transaction içinde AuditLog (yalnız GERÇEK geçiş olduğunda
  /// — no-op dalında audit YOK, çünkü oldValues=newValues anlamsız olurdu).
  /// </remarks>
  async removeCaseDebtor(
    tenantId: string,
    caseDebtorId: string,
    currentUserId?: string | null
  ) {
    const caseDebtor = await this.prisma.caseDebtor.findFirst({
      where: { id: caseDebtorId, case: { tenantId } },
    });

    if (!caseDebtor) {
      throw new NotFoundException("Dosya borçlusu bulunamadı");
    }

    // C1A: passivate yetkisi — transaction'dan ÖNCE (yetkisiz aktör addressTask iptali dahil
    // hiçbir yazma yapmaz).
    await this.assertCanManageCaseDebtorLifecycle(currentUserId, tenantId);

    return this.prisma.$transaction(async (tx) => {
      const now = new Date();

      await tx.addressTask.updateMany({
        where: {
          tenantId,
          caseId: caseDebtor.caseId,
          debtorId: caseDebtor.debtorId,
          status: { in: ["PENDING", "IN_PROGRESS", "WAITING_EXTERNAL"] },
        },
        data: {
          status: "CANCELLED",
          cancellationReason: "MANUAL_CANCEL",
          completedAt: now,
          updatedAt: now,
        },
      });

      if (caseDebtor.lifecycleStatus === "PASSIVE") {
        return caseDebtor;
      }

      const updated = await tx.caseDebtor.update({
        where: { id: caseDebtorId },
        data: {
          lifecycleStatus: "PASSIVE",
          passivatedAt: now,
          passivatedById: currentUserId ?? null,
          passivationReason: "MANUAL",
          passivationNote: null,
          passivationEffectiveAt: null,
        },
      });

      await this.audit.logInTransaction(tx, {
        tenantId,
        action: "CASE_DEBTOR_PASSIVATE",
        entityType: "CASE_DEBTOR",
        entityId: caseDebtorId,
        userId: currentUserId ?? undefined,
        oldValues: caseDebtor,
        newValues: {
          lifecycleStatus: "PASSIVE",
          passivatedAt: now,
          passivatedById: currentUserId ?? null,
          passivationReason: "MANUAL",
        },
      });

      return updated;
    });
  }


  // ==================== VALIDATION ====================

  private validateNotificationMode(
    mode?: NotificationMode | string,
    kepAddress?: string | null,
    ilanenJustification?: string | null
  ) {
    if (!mode) return;

    // KEP/UETS requires KEP address
    if ((mode === NotificationMode.KEP || mode === NotificationMode.UETS) && !kepAddress) {
      throw new BadRequestException(
        "KEP veya UETS tebligat modu için borçlunun KEP adresi gereklidir"
      );
    }

    // ILANEN requires justification
    if (mode === NotificationMode.ILANEN && !ilanenJustification) {
      throw new BadRequestException(
        "İlanen tebligat için gerekçe belirtilmelidir"
      );
    }
  }

  // ==================== BULK OPERATIONS ====================

  async addMultipleDebtorsToCase(
    tenantId: string,
    caseId: string,
    debtors: AddDebtorToCaseDto[],
    actorUserId?: string
  ) {
    const results = [];
    const errors = [];

    for (const dto of debtors) {
      try {
        const result = await this.addDebtorToCase(tenantId, caseId, dto, actorUserId);
        results.push(result);
      } catch (error) {
        errors.push({
          debtorId: dto.debtorId,
          error: error.message,
        });
      }
    }

    return { success: results, errors };
  }

  // ==================== STATISTICS ====================

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CaseDebtorController.getCaseDebtorStatistics() → GET /cases/:caseId/debtors/statistics (legacy CaseDebtor istatistikleri; ACTIVE-only)
  /// </remarks>
  async getCaseDebtorStatistics(tenantId: string, caseId: string) {
    const caseDebtors = await this.prisma.caseDebtor.findMany({
      where: { caseId, lifecycleStatus: "ACTIVE", case: { tenantId } },
      include: { debtor: true },
    });

    const byRole = caseDebtors.reduce((acc, cd) => {
      acc[cd.role] = (acc[cd.role] || 0) + 1;
      return acc;
    }, {} as Record<string, number>);

    const byNotificationMode = caseDebtors.reduce((acc, cd) => {
      acc[cd.notificationMode] = (acc[cd.notificationMode] || 0) + 1;
      return acc;
    }, {} as Record<string, number>);

    const totalLiability = caseDebtors.reduce((sum, cd) => {
      return sum + (cd.liabilityAmount?.toNumber() || 0);
    }, 0);

    return {
      total: caseDebtors.length,
      byRole,
      byNotificationMode,
      totalLiability,
      pendingNotifications: caseDebtors.filter((cd) => cd.prepareNotification).length,
    };
  }

  /**
   * DBND-D6-TEBLIGAT-BRIDGE (owner-locked, bkz `docs/design/d6-legal-semantics-triage.md` Q5):
   * Salt-okuma sinyal — bu CaseDebtor'a bağlı AKTİF/BEKLEYEN Tebligat sayısını döner.
   * Otomatik hukukî hüküm ÜRETMEZ (tebligatı geçersiz kılmaz, icra/tahsilatı durdurmaz),
   * Collection/Tebligat kaydına hiçbir YAZMA yapmaz. Yalnız "manuel hukukî inceleme
   * önerilir" seviyesinde bir gözlemdir. Collection bu bridge'in KAPSAMI DIŞINDA (owner
   * kararı: Collection bir "aktif süreç" değil, mali işlem kaydıdır — ayrı bir backlog
   * adayı, D6-Collection attribution signal, ileride ayrıca değerlendirilebilir).
   * NULL caseDebtorId'li Tebligat kayıtları (bu CaseDebtor'a hiç bağlanmamış olanlar) bu
   * sorgunun kapsamı dışındadır — "aktif süreç yok" ile "veri bağlanmamış" birbirine
   * KARIŞTIRILMAMALI.
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DebtorController.getCaseDebtorActiveProcessSummary() → GET /debtors/case-debtors/:caseDebtorId/active-process-summary
  /// </remarks>
  async getActiveProcessSummary(tenantId: string, caseDebtorId: string) {
    const caseDebtor = await this.prisma.caseDebtor.findFirst({
      where: { id: caseDebtorId, case: { tenantId } },
      select: { id: true },
    });
    if (!caseDebtor) {
      throw new NotFoundException("Dosya borçlusu bulunamadı");
    }

    const activeTebligatCount = await this.prisma.tebligat.count({
      where: {
        caseDebtorId,
        status: {
          in: [
            TebligatStatus.HAZIRLANDI,
            TebligatStatus.GONDERILDI,
            TebligatStatus.MUHTARLIGA_BIRAKILDI,
            TebligatStatus.IADE_GELDI,
          ],
        },
      },
    });

    return {
      caseDebtorId,
      activeTebligatCount,
      manualReviewRecommended: activeTebligatCount > 0,
    };
  }
}
