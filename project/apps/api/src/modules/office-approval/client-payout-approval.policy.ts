import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { isUsableApproverCard } from '../../common/approval-identity';
import { PrismaService } from '../../prisma/prisma.service';
import { lockAndAssertExecutionRole } from './office-approval-execution-authority';
import { approvalRefusal } from './office-approval-refusal';
import { Capacity } from '../policy-engine/types/effective-permission.types';

/** PayoutApprovalPolicy.assertEligible ve onay kutusundaki bağımsız kişi sayımı. Kartı pasif hesap onaycı değildir (B03-c). */
export function isPayoutApprover(
  user: {
    isActive: boolean; tenantId: string | null; staffMember?: unknown;
    lawyer: { lawyerRank: string; canApproveOfficeActions: boolean; tenantId?: string; isActive?: boolean } | null;
  } | null,
  tenantId: string,
): boolean {
  // Personel kartı bağlı hesap onaycı değildir (`isDirectOfficeApprover` ve sayımla aynı dışlama; B03-b).
  if (!user || !user.isActive || user.tenantId !== tenantId || user.staffMember) return false;
  if (!isUsableApproverCard(user.lawyer, tenantId)) return false;
  const lw = user.lawyer;
  return lw.lawyerRank === 'PARTNER' || lw.lawyerRank === 'MANAGER' || lw.canApproveOfficeActions === true;
}

const PAYOUT_APPROVAL_VALIDITY_MS = 168 * 60 * 60 * 1000;

/** M-4/J-08: payout-only read projection; enforcement uses fresh server time inside the financial transaction. */
export function payoutApprovalWindow(decidedAt: Date | null, now = new Date()): { validUntil: Date | null; expired: boolean } {
  const decided = decidedAt instanceof Date ? decidedAt.getTime() : NaN;
  const validUntil = new Date(decided + PAYOUT_APPROVAL_VALIDITY_MS);
  if (!Number.isFinite(decided) || decided > now.getTime() || !Number.isFinite(validUntil.getTime())) {
    return { validUntil: null, expired: true };
  }
  return { validUntil, expired: now.getTime() >= validUntil.getTime() };
}

/**
 * PAYOUT-APPROVAL-2 (2026-07-04, owner kararı) — CLIENT_PAYOUT_POST için İZOLE approver yeterlilik
 * politikası. Paylaşılan OfficeApprovalService.isApproverEligible() KASITLI OLARAK DEĞİŞTİRİLMEDİ:
 * disposition ve gelecekteki her başka actionCode o metodu aynen kullanmaya devam eder — MANAGER'ı
 * yalnız money-out (payout) için yetkili sayan bu karar, OfficeApproval'daki HER onaya sızmaz.
 *
 * Kural: aktif + aynı tenant + linkli ve ETKİN Lawyer kartı (B03-c) + (lawyerRank IN (PARTNER, MANAGER) VEYA
 * canApproveOfficeActions=true). Staff DEĞİL (personel kartı bağlı hesap elenir — isApproverEligible ile aynı dışlama).
 */
@Injectable()
export class PayoutApprovalPolicy {
  constructor(private readonly prisma: PrismaService) {}

  /** Bool predikat — THROW ETMEZ. office-approval'ın generic approve()/reject() dispatcher'ı bunu kullanır. */
  async isEligible(userId: string, tenantId: string, db: Prisma.TransactionClient = this.prisma): Promise<boolean> {
    try {
      await this.assertEligible(userId, tenantId, db);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Değilse 403 fırlatır; eligible ise yetkilendiren capacity'yi döner (audit izinde görünür olsun diye —
   * ClientPayoutService.assertOfficeAdmin() ile AYNI sözleşme).
   */
  async assertEligible(
    userId: string,
    tenantId: string,
    // B10: yürütme transaction'ı yüklemi kilit ALTINDA, kendi client'ıyla değerlendirir. Verilmezse eskisi gibi.
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<Capacity> {
    const user = await db.user.findUnique({
      where: { id: userId },
      include: {
        lawyer: { select: { tenantId: true, isActive: true, lawyerRank: true, canApproveOfficeActions: true } },
        staffMember: { select: { id: true } },
      },
    });
    if (!isPayoutApprover(user, tenantId)) {
      throw approvalRefusal(
        403, 'OFFICE_APPROVAL_NOT_ELIGIBLE', 'Payout onay yetkisi yok (aktif, aynı tenant, PARTNER/MANAGER veya yetkilendirilmiş avukat gerekir).',
      );
    }
    return user!.lawyer!.lawyerRank as Capacity;
  }

  /**
   * B4 + B10 — payout KESİNLEŞTİRMENİN yetkili kontrolü: finalize transaction'ı içinde, ilk yazmadan ÖNCE.
   * Aktör satırları kilitlenir (yetki iptaliyle serileşir), VIEWER reddedilir, bu politika kilit altında
   * yeniden değerlendirilir. `isEligible` (generic approve/reject dispatcher'ı) DEĞİŞMEZ.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * ///  - ClientPayoutService.finalize() → POST /client-payouts/:id/finalize ($transaction başı).
   * /// </remarks>
   */
  async assertExecutionEligibleInTx(tx: Prisma.TransactionClient, userId: string, tenantId: string): Promise<Capacity> {
    await lockAndAssertExecutionRole(tx, userId);
    return this.assertEligible(userId, tenantId, tx);
  }
}
