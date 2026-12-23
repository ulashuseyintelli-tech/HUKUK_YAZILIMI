import type { OfficeApprovalRequest, Prisma } from '@prisma/client';
import type { CaseViewScopeService } from '../case/case-view-scope.service';
import { applicableDelegations, currentDelegations, isDelegable } from './approval-delegation-policy';
import { isUsableApproverCard, readApprovalPeople } from '../../common/approval-identity';
import { isDisclosureApproverEligible } from '../client-financial-disclosure/client-financial-disclosure-approval-eligibility';
import { ActionCode } from '../policy-engine/types/action-code.enum';
import { isPayoutApprover } from './client-payout-approval.policy';
import type { ApprovalBlockedReason } from './office-approval-blocked-reason';
import { isDomainOwnedApprovalActionCode } from './office-approval-domain-ownership';
import { isOfficeWriteDeniedForRole } from './office-write-role.policy';

/**
 * `independentApproverCount: null` = sayılamadı (talep edenin / dışlananın kişi anahtarı yok, ya da masraf gönderim
 * talebinde hedef masraf kaydı okunamadığı için dışlanacak üretici bilinmiyor); 0 = gerçekten yok.
 * `blockedReason` (B03-b, K-EK-03) = talebi şu an HİÇ KİMSENİN karara bağlayamamasının nedeni; karar yolu aynı durumda
 * 400 / 403 / 404 verir. Kendi karar yolu olan türlerde (FD) yazılmaz: o akışın kuralı ayrıdır. Müvekkile ödemede "onaycı yok"
 * nedeni de yazılmaz: DBIND §5 dar istisnasıyla kanıtlı üst seviye talep eden kendi ödeme talebine karar verebilir.
 */
export type Availability = {
  independentApproverCount: number | null; canDecide: boolean; canCancel: boolean; viaDelegation?: true;
  blockedReason?: ApprovalBlockedReason;
};
type Pending = { savedIntent: unknown; payloadHash: string; expiresAt?: Date | null } & Pick<OfficeApprovalRequest, 'id' | 'tenantId' | 'requesterUserId' | 'actionCode' | 'targetRef' | 'targetType'>;
type Candidate = {
  tenantId: string | null; isActive: boolean; staffMember: unknown;
  lawyer: { lawyerRank: string; canApproveOfficeActions: boolean; tenantId?: string; isActive?: boolean } | null;
};

/** OfficeApprovalService.isApproverEligible ve sayımın ortak doğrudan yetki kuralı. Kartı pasif hesap onaycı değildir (B03-c). */
export function isDirectOfficeApprover(user: Candidate | null, tenantId: string) {
  if (!user || !user.isActive || user.tenantId !== tenantId || user.staffMember) return false;
  if (!isUsableApproverCard(user.lawyer, tenantId)) return false;
  return user.lawyer.lawyerRank === 'PARTNER' || user.lawyer.canApproveOfficeActions === true;
}

/**
 * Yalnız bekleyen talepler için bilgi amaçlı projeksiyon. Kişi anahtarları dışarı çıkmaz.
 * Yetki kararı transaction içinde kendi politikasıyla doğrulanır. Öz-onay istisnası
 * bağımsız ikinci bir kişi üretmez. FD kararları kendi ekranında kalır.
 */
export async function readApprovalAvailability(
  db: Prisma.TransactionClient, requests: Pending[], actorId: string, scope?: CaseViewScopeService,
): Promise<Map<string, Availability>> {
  const output = new Map<string, Availability>();
  if (!requests.length) return output;
  const tenantId = requests[0].tenantId;
  if (!tenantId || requests.some(row => row.tenantId !== tenantId)) throw new Error('APPROVAL_TENANT_MISMATCH');
  const targets = requests.filter(row => row.actionCode === 'EXPENSE_REQUEST_SEND').map(row => row.targetRef);
  const expenses = targets.length ? await db.expenseRequest.findMany({
    where: { tenantId, id: { in: targets } }, select: { id: true, createdById: true },
  }) : [];
  const creators = new Map(expenses.map(row => [row.id, row.createdById]));
  const related = new Set([...requests.map(r => r.requesterUserId), ...creators.values()]);
  const people = await readApprovalPeople(db, tenantId, related);

  const grants = requests.some(isDelegable) ? await currentDelegations(db, tenantId) : [];
  const byRequest = await applicableDelegations(db, requests, grants, scope, people);
  for (const req of requests) {
    const expense = req.actionCode === 'EXPENSE_REQUEST_SEND';
    const creatorId = creators.get(req.targetRef);
    const generic = !isDomainOwnedApprovalActionCode(req.actionCode);
    const eligible = new Set<number>();
    let canDecide = false;
    let viaDelegation = false;
    const delegates = new Set(byRequest.get(req.id)?.map(row => row.delegateUserId));
    // Masraf gönderimi ama hedef masraf kaydı okunamadı (kayıt yok / silinmiş / başka büronun / hedef türü masraf
    // değil): dışlanacak üretici bilinmez, kişiler hiç sayılmadı → 0 değil "sayılamadı". Yetki üretmez (canDecide false).
    const targetReadable = !expense || (req.targetType === 'ExpenseRequest' && !!creatorId);
    const excluded = expense && creatorId !== 'system' ? creatorId : undefined;
    const uncountable: ApprovalBlockedReason | undefined = !people.proven(req.requesterUserId) ? 'REQUESTER_IDENTITY_UNPROVEN'
      : !targetReadable ? 'EXPENSE_NOT_FOUND'
      : excluded && !people.proven(excluded) ? 'EXPENSE_CREATOR_IDENTITY_UNPROVEN' : undefined;
    if (targetReadable) {
      for (const user of people.independent(req.requesterUserId, excluded)) {
        if (isOfficeWriteDeniedForRole(user.role)) continue;
        const authorized = req.actionCode === ActionCode.CLIENT_PAYOUT_POST ? isPayoutApprover(user, tenantId)
          : req.actionCode === ActionCode.CLIENT_FINANCIAL_DISCLOSURE_APPROVE ? isDisclosureApproverEligible(user, tenantId)
          : isDirectOfficeApprover(user, tenantId);
        if (!authorized && !delegates.has(user.id)) continue;
        if (user.id === actorId && !authorized) viaDelegation = true;
        eligible.add(user.person);
        if (generic && user.id === actorId) canDecide = true;
      }
    }
    const blockedReason = uncountable
      ?? (eligible.size === 0 && req.actionCode !== ActionCode.CLIENT_PAYOUT_POST ? 'NO_INDEPENDENT_APPROVER' as const : undefined);
    output.set(req.id, {
      independentApproverCount: uncountable ? null : eligible.size,
      canDecide,
      ...(viaDelegation ? { viaDelegation: true as const } : {}),
      canCancel: generic && actorId === req.requesterUserId,
      ...(generic && blockedReason ? { blockedReason } : {}),
    });
  }
  return output;
}
