import { Injectable, Logger, NotFoundException, BadRequestException, Optional } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { lockCaseOrderForChange } from '@/common/case-task-order';
import { LegalCaseStatus, type Prisma } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { CaseBalanceService } from '../interest-engine/orchestration/case-balance.service';
import { assertCloseInterestSettled, assertCloseRequestClear, LEGACY_CLOSED } from './case-close-interest-gate';
import { caseRecoveryHidden, RECOVERY_HIDDEN } from '../work-scope-permission/case-recovery-scope';
import {
  assertApprovalNotOlderThanFinancialClose,
  assertNoPendingFinancialClose,
  auditPendingFinancialCloseRefusal,
  lockCaseStatus,
} from './pending-financial-close';

// Statü -> Otomasyon davranışı mapping (B.15)
const STATUS_AUTOMATION_CONFIG: Record<LegalCaseStatus, 'ON' | 'OFF' | 'CONDITIONAL'> = {
  DERDEST: 'ON',
  ISLEMDE: 'ON',
  DERKENAR: 'ON',
  HITAM: 'OFF',
  INFAZ: 'OFF',
  MUVEKKILE_IADE: 'OFF',
  ACIZ: 'OFF',
  BATAK: 'OFF',
  MAHSUP: 'OFF',
  TEMLIK: 'OFF',
  AZIL: 'OFF',
  FERAGAT: 'OFF',
  SULH: 'OFF',
};

// Statü açıklamaları
export const STATUS_DESCRIPTIONS: Record<LegalCaseStatus, string> = {
  DERDEST: 'Aktif takip, otomasyon açık',
  ISLEMDE: 'İşlem yapılıyor, otomasyon açık',
  DERKENAR: 'Beklemede, otomasyon açık',
  HITAM: 'Sonuçlandı, otomasyon kapalı',
  INFAZ: 'İnfaz edildi, otomasyon kapalı',
  MUVEKKILE_IADE: 'Müvekkile iade, otomasyon kapalı',
  ACIZ: 'Aciz vesikası, otomasyon kapalı',
  BATAK: 'Tahsil imkansız, otomasyon kapalı',
  MAHSUP: 'Mahsup edildi, otomasyon kapalı',
  TEMLIK: 'Temlik edildi, otomasyon kapalı',
  AZIL: 'Azil - vekalet sona erdi, otomasyon kapalı',
  FERAGAT: 'Feragat - alacaklı vazgeçti, otomasyon kapalı',
  SULH: 'Sulh - taraflar anlaştı, otomasyon kapalı',
};

// Statü grupları (G.33)
export const STATUS_GROUPS = {
  ACTIVE: ['DERDEST', 'ISLEMDE', 'DERKENAR'] as LegalCaseStatus[],
  COMPLETED: ['HITAM', 'INFAZ', 'MUVEKKILE_IADE'] as LegalCaseStatus[],
  IMPOSSIBLE: ['ACIZ', 'BATAK', 'MAHSUP', 'TEMLIK'] as LegalCaseStatus[],
};

// Başlangıç statüleri - sadece bunlar takip oluştururken seçilebilir (B.5)
export const INITIAL_STATUSES: LegalCaseStatus[] = ['DERDEST', 'ISLEMDE', 'DERKENAR'];

// Kapanış statüleri - sadece aktif dosyalardan geçilebilir (B.6)
export const CLOSING_STATUSES: LegalCaseStatus[] = ['HITAM', 'INFAZ', 'MUVEKKILE_IADE', 'ACIZ', 'BATAK', 'MAHSUP', 'TEMLIK'];

// Başlangıç statüsü mü kontrol et
export function isInitialStatus(status: LegalCaseStatus): boolean {
  return INITIAL_STATUSES.includes(status);
}

// Kapanış statüsü mü kontrol et
export function isClosingStatus(status: LegalCaseStatus): boolean {
  return CLOSING_STATUSES.includes(status);
}

const KNOWN_STATUSES: ReadonlySet<string> = new Set([
  ...STATUS_GROUPS.ACTIVE,
  ...STATUS_GROUPS.COMPLETED,
  ...STATUS_GROUPS.IMPOSSIBLE,
  'AZIL',
  'FERAGAT',
  'SULH',
]);

/**
 * OFFICE-A07 — onay yurutme bagi.
 *
 * YALNIZ guvenilir executor baglamindan gecirilir. HTTP govdesinden TURETILMEZ:
 * `ChangeCaseStatusDto` bu alanlari TANIMAZ (global ValidationPipe `forbidNonWhitelisted`
 * ile 400) ve controller onlari servise GECIRMEZ. Boylece istemci sahte bir yurutme
 * kaniti URETEMEZ.
 */
export interface CaseStatusApprovalBinding {
  approvalRequestId: string;
  approvalAttempt: number;
}

export async function applyCaseStatusChange(
  prisma: any,
  tenantId: string,
  caseId: string,
  newStatus: LegalCaseStatus,
  actorUserId: string,
  reason?: string,
  approvalBinding?: CaseStatusApprovalBinding,
  /** K-EK-04: işlem içinde dosyayı kilitleyip denetler, güncel satırı döner. Mali kapanışın onayı yalnız mali engeli denetler (soru 49-A). */
  lockAndCheck?: (tx: Prisma.TransactionClient) => Promise<{ caseStatus: LegalCaseStatus; isAutomationEnabled: boolean; status?: string }>,
): Promise<any> {
  if (!newStatus || !KNOWN_STATUSES.has(newStatus)) {
    throw new BadRequestException(`Geçersiz statü değeri: ${String(newStatus)}`);
  }

  const caseData = await prisma.case.findFirst({
    where: { id: caseId, tenantId },
    select: { caseStatus: true, isAutomationEnabled: true },
  });

  if (!caseData) {
    throw new NotFoundException('Dosya bulunamadı');
  }

  const applyInTransaction = async (tx: any) => {
    if (!lockAndCheck) await lockCaseOrderForChange(tx, [caseId]);
    const current: { caseStatus: LegalCaseStatus; isAutomationEnabled: boolean; status?: string } = lockAndCheck ? await lockAndCheck(tx) : caseData;
    const oldStatus = current.caseStatus;
    const automationMode = STATUS_AUTOMATION_CONFIG[newStatus];
    const nextAutomationEnabled = automationMode === 'OFF' ? false : current.isAutomationEnabled;
    const automationChanged = current.isAutomationEnabled !== nextAutomationEnabled;

    // U-MALI-5: yeniden açılan dosyada eski durum alanı kapalı kalmaz; kalırsa dosya açık görünür ama kapalı sayılmaya devam eder.
    const reopensLegacy = STATUS_GROUPS.ACTIVE.includes(newStatus) && LEGACY_CLOSED.has(String(current.status));

    const updatedCase = await tx.case.update({
      where: { id: caseId },
      data: {
        caseStatus: newStatus,
        ...(reopensLegacy ? { status: 'ACTIVE' } : {}),
        isAutomationEnabled: nextAutomationEnabled,
        nextActionAt: nextAutomationEnabled ? undefined : null,
      },
    });

    await tx.caseStatusHistory.create({
      data: {
        caseId,
        fromStatus: oldStatus,
        toStatus: newStatus,
        reason,
        changedById: actorUserId,
        automationWasEnabled: automationChanged ? nextAutomationEnabled : null,
        // OFFICE-A07: kanit, Case degisikligiyle AYNI transaction'da yazilir.
        // Sonradan iliski ekleyerek kanit URETILEMEZ; transaction geri alinirsa
        // Case degisikligi gibi bu bag da KALMAZ.
        ...(approvalBinding
          ? {
              approvalRequestId: approvalBinding.approvalRequestId,
              approvalAttempt: approvalBinding.approvalAttempt,
            }
          : {}),
      },
    });

    await tx.decisionLog.create({
      data: {
        caseId,
        decisionType: 'STATUS_CHANGE',
        decision: `Statü değiştirildi: ${oldStatus} -> ${newStatus}${reopensLegacy ? ` (eski durum alanı: ${current.status} -> ACTIVE)` : ''}`,
        reasoning: reason,
        isAutomatic: false,
        executedAt: new Date(),
      },
    });

    return updatedCase;
  };

  if (typeof prisma.$transaction === 'function') {
    return prisma.$transaction(applyInTransaction);
  }

  return applyInTransaction(prisma);
}

@Injectable()
export class CaseStatusService {
  private readonly logger = new Logger(CaseStatusService.name);

  constructor(
    private prisma: PrismaService,
    // K-EK-04 ret kaydı (AuditModule küreseldir; uygulamada her zaman vardır).
    @Optional() private readonly audit?: AuditService,
    @Optional() private readonly caseBalance?: CaseBalanceService,
  ) {}

  // Başlangıç statüsü doğrula (B.5)
  validateInitialStatus(status: LegalCaseStatus): void {
    if (!isInitialStatus(status)) {
      throw new Error(`Geçersiz başlangıç statüsü: ${status}. Sadece DERDEST, ISLEMDE veya DERKENAR seçilebilir.`);
    }
  }

  // P3-2B-1: Statü GEÇİŞ kuralı GEVŞETİLDİ — hiçbir statü çifti yasak değildir (kapanış→kapanış dahil).
  // Düzeltme / yeniden-sınıflandırma / dosya sonucu netleşmesi gerçek büro ihtiyacı; geçiş YASAKLANMAZ,
  // reason + caseStatusHistory + decisionLog + CHANGE_STATUS observe ile İZLENİR (Guided-Open: blok değil, audit+gerekçe).

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CaseStatusController.changeStatus() → POST /case-status/:caseId/change
  /// - OfficeApprovalExecutorService.applyValidatedIntent() → onaylanmış CHANGE_STATUS talebi
  /// P2b-2c-1 hardening: tenant-scoped lookup (cross-tenant/missing → NotFound 404) + truthful actorUserId = changedById.
  /// K-EK-04: bekleyen mali kapanış onayı varken 409; onaylı talep, ondan sonra onaylanan kapanışı geri açamaz. Denetim dosya
  /// kilidi altında yapılır.
  /// Soru 19-A: işlemiş faizi yazılmamış dosya onaysız kapatılmaz; mali izni eksik kişi dosyanın durumundan bağımsız aynı reddi alır (409).
  /// </remarks>
  // Statü değiştir (B.17)
  async changeStatus(
    tenantId: string,
    caseId: string,
    newStatus: LegalCaseStatus,
    actorUserId: string,
    reason?: string,
    // OFFICE-A07: YALNIZ executor gecirir. Controller bu parametreyi HIC vermez.
    approvalBinding?: CaseStatusApprovalBinding,
  ): Promise<any> {
    const result = await auditPendingFinancialCloseRefusal(this.audit, { tenantId, caseId, actorUserId, refusedStatus: newStatus }, () =>
      applyCaseStatusChange(this.prisma, tenantId, caseId, newStatus, actorUserId, reason, approvalBinding, async (tx) => {
        const current = await lockCaseStatus(tx, tenantId, caseId);
        await assertNoPendingFinancialClose(tx, tenantId, caseId);
        await assertCloseInterestSettled(tx, this.caseBalance, { tenantId, caseId, actorUserId, status: newStatus, approved: Boolean(approvalBinding) });
        if (approvalBinding) await assertApprovalNotOlderThanFinancialClose(tx, tenantId, caseId, approvalBinding.approvalRequestId);
        return current;
      }),
    );

    this.logger.log(`Case ${caseId} status changed to ${newStatus}`);
    // Soru 61 (A): risk puanı tahsilat oranından hesaplanır; izinsiz kişiye yanıtta dönmez.
    return (await caseRecoveryHidden(this.prisma, tenantId, actorUserId, caseId)) ? { ...result, riskScore: null, ...RECOVERY_HIDDEN } : result;
  }

  /**
   * K-EK-04 — erken ret: bekleyen mali kapanış varken ikinci onay talebi ya da teyit isteği üretilmesin.
   *
   * @remarks Çağrıldığı yer: CaseStatusController.changeStatus() → POST /case-status/:caseId/change (onay ve teyit kapılarından ÖNCE).
   */
  async assertNoPendingFinancialClose(tenantId: string, caseId: string, newStatus: LegalCaseStatus, actorUserId: string): Promise<void> {
    await auditPendingFinancialCloseRefusal(this.audit, { tenantId, caseId, actorUserId, refusedStatus: newStatus }, () =>
      assertNoPendingFinancialClose(this.prisma, tenantId, caseId),
    );
    await assertCloseRequestClear(this.prisma, this.caseBalance, { tenantId, caseId, actorUserId, status: newStatus }); // soru 49-A
  }

  // Statü listesi al
  getStatusList(): any[] {
    return Object.entries(STATUS_DESCRIPTIONS).map(([status, description]) => ({
      status,
      description,
      automationMode: STATUS_AUTOMATION_CONFIG[status as LegalCaseStatus],
      group: STATUS_GROUPS.ACTIVE.includes(status as LegalCaseStatus)
        ? 'ACTIVE'
        : STATUS_GROUPS.COMPLETED.includes(status as LegalCaseStatus)
        ? 'COMPLETED'
        : 'IMPOSSIBLE',
    }));
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - CaseStatusController.getStatusHistory() → GET /case-status/:caseId/history
  /// H5 hardening: changeStatus (P2b-2c-1) ile AYNI tenant-scoped lookup deseni;
  /// cross-tenant veya yok → NotFound (404; varlık sızdırma yok).
  /// </remarks>
  // Statü geçmişi al
  async getStatusHistory(tenantId: string, caseId: string): Promise<any[]> {
    const caseExists = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
      select: { id: true },
    });

    if (!caseExists) {
      throw new NotFoundException('Dosya bulunamadı');
    }

    return this.prisma.caseStatusHistory.findMany({
      where: { caseId },
      include: {
        changedBy: { select: { name: true, surname: true } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
  }

  // Otomasyon durumunu kontrol et
  shouldAutomationRun(status: LegalCaseStatus): boolean {
    return STATUS_AUTOMATION_CONFIG[status] === 'ON';
  }
}
