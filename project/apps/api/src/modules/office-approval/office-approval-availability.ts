import type { OfficeApprovalRequest, Prisma } from '@prisma/client';
import { isCaseViewScopeEnabled } from '../case/case-view-scope';
import type { CaseViewScopeService } from '../case/case-view-scope.service';
import { applicableDelegations, currentDelegations, isDelegable } from './approval-delegation-policy';
import { isUsableApproverCard, readApprovalPeople } from '../../common/approval-identity';
import { isDisclosureApproverEligible } from '../client-financial-disclosure/client-financial-disclosure-approval-eligibility';
import { ActionCode } from '../policy-engine/types/action-code.enum';
import { isPayoutApprover } from './client-payout-approval.policy';
import { ledgerEffectHiddenFrom } from './ledger-correction-visibility';
import type { ApprovalBlockedReason } from './office-approval-blocked-reason';
import { readApprovalCaseAccess, type ApprovalCaseAccess } from './office-approval-case-scope';
import { isDomainOwnedApprovalActionCode } from './office-approval-domain-ownership';
import { isOfficeWriteDeniedForRole } from './office-write-role.policy';

/**
 * `independentApproverCount: null` = sayılamadı (talep edenin / dışlananın kişi anahtarı yok, ya da masraf gönderim
 * talebinde hedef masraf kaydı okunamadığı için dışlanacak üretici bilinmiyor, ya da dosya kapsamı açıkken çağıran kapsam
 * servisini vermedi); 0 = gerçekten yok.
 * `blockedReason` (B03-b, K-EK-03) = talebi şu an HİÇ KİMSENİN karara bağlayamamasının nedeni; karar yolu aynı durumda
 * 400 / 403 / 404 verir. Kendi karar yolu olan türlerde (FD) yazılmaz: o akışın kuralı ayrıdır. Müvekkile ödemede "onaycı yok"
 * nedeni de yazılmaz: DBIND §5 dar istisnasıyla kanıtlı üst seviye talep eden kendi ödeme talebine karar verebilir.
 * Y-8: dosya kapsamı açıkken yalnız talebin dosyasını GÖREN onaycı sayılır. Yeterli onaycı var ama hiçbiri dosyayı görmüyorsa
 * neden `NO_APPROVER_WITH_CASE_ACCESS`'tir (sayım kuralı ortak olduğundan mali bildirimde de yazılır).
 * Talebin dosyası bulunamıyorsa sayım null, neden `APPROVAL_CASE_NOT_FOUND`'dur ve öteki nedenlerin önündedir: onların çözümü bu
 * talebi açmaz. Mali bildirimde bu neden yazılmaz: genel kutudan geri çekilemez, kısıtlı profilde de kayıt yalnız okunamıyordur.
 */
export type Availability = {
  independentApproverCount: number | null; canDecide: boolean; canCancel: boolean; viaDelegation?: true;
  blockedReason?: ApprovalBlockedReason;
};
type Pending = { savedIntent: unknown; payloadHash: string; expiresAt?: Date | null } & Pick<OfficeApprovalRequest, 'id' | 'tenantId' | 'requesterUserId' | 'actionCode' | 'targetRef' | 'targetType'>;
type Candidate = {
  tenantId: string | null; isActive: boolean; staffMember: unknown;
  lawyer: { lawyerRank: string; canApproveOfficeActions: boolean; tenantId?: string; isActive: boolean } | null;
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
 * Y-8: aktör ne talep eden ne de dosyayı görebilen biriyse satır kapalı döner (sayılamadı, karar / geri çekme yok); sayım ve neden sızmaz.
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
  const scoped = isCaseViewScopeEnabled();
  const access = scoped && scope ? await readApprovalCaseAccess(db, tenantId, requests, scope) : undefined;
  for (const req of requests) {
    const hidden = !!access && !(await access.isCaseVisible(actorId, req.id));
    if (hidden && req.requesterUserId !== actorId) {
      output.set(req.id, { independentApproverCount: null, canDecide: false, canCancel: false });
      continue;
    }
    const expense = req.actionCode === 'EXPENSE_REQUEST_SEND';
    const creatorId = creators.get(req.targetRef);
    const generic = !isDomainOwnedApprovalActionCode(req.actionCode);
    const eligible = new Set<number>();
    let withoutCaseAccess = false; // yeterli ama talebin dosyasını göremeyen onaycı var
    let withoutExpenseAccess = false; // dosyayı görüyor, avans düzeltmesinin tutarlarını göremiyor (R06b)
    let canDecide = false;
    let viaDelegation = false;
    const delegates = new Set(byRequest.get(req.id)?.map(row => row.delegateUserId));
    // Masraf gönderimi ama hedef masraf kaydı okunamadı (kayıt yok / silinmiş / başka büronun / hedef türü masraf
    // değil): dışlanacak üretici bilinmez, kişiler hiç sayılmadı → 0 değil "sayılamadı". Yetki üretmez (canDecide false).
    const targetReadable = !expense || (req.targetType === 'ExpenseRequest' && !!creatorId);
    const excluded = expense && creatorId !== 'system' ? creatorId : undefined;
    const caseMissing = hidden && await access!.isCaseMissing(req.id);
    const uncountable: ApprovalBlockedReason | undefined = caseMissing && targetReadable ? 'APPROVAL_CASE_NOT_FOUND'
      : !people.proven(req.requesterUserId) ? 'REQUESTER_IDENTITY_UNPROVEN'
      : !targetReadable ? 'EXPENSE_NOT_FOUND'
      : excluded && !people.proven(excluded) ? 'EXPENSE_CREATOR_IDENTITY_UNPROVEN' : undefined;
    if (targetReadable) {
      for (const user of people.independent(req.requesterUserId, excluded)) {
        if (isOfficeWriteDeniedForRole(user.role)) continue;
        const authorized = req.actionCode === ActionCode.CLIENT_PAYOUT_POST ? isPayoutApprover(user, tenantId)
          : req.actionCode === ActionCode.CLIENT_FINANCIAL_DISCLOSURE_APPROVE ? isDisclosureApproverEligible(user, tenantId)
          : isDirectOfficeApprover(user, tenantId);
        if (!authorized && !delegates.has(user.id)) continue;
        if (scoped && !(await access?.isCaseVisible(user.id, req.id))) {
          withoutCaseAccess = true;
          continue;
        }
        if (await ledgerEffectHiddenFrom(db, scope, req, user.id)) {
          withoutExpenseAccess = true;
          continue;
        }
        if (user.id === actorId && !authorized) viaDelegation = true;
        eligible.add(user.person);
        if (generic && user.id === actorId) canDecide = true;
      }
    }
    const noAccess = !!access && !caseMissing && eligible.size === 0 && withoutCaseAccess
      && !(req.actionCode === ActionCode.CLIENT_PAYOUT_POST && await canDecideOwnPayout(db, req, access));
    const blockedReason = uncountable
      ?? (eligible.size === 0 && withoutExpenseAccess ? 'NO_APPROVER_WITH_EXPENSE_ACCESS' as const : undefined)
      ?? (noAccess ? 'NO_APPROVER_WITH_CASE_ACCESS' as const : undefined)
      ?? (eligible.size === 0 && req.actionCode !== ActionCode.CLIENT_PAYOUT_POST ? 'NO_INDEPENDENT_APPROVER' as const : undefined);
    output.set(req.id, {
      independentApproverCount: uncountable || (scoped && !access) ? null : eligible.size,
      canDecide,
      ...(viaDelegation ? { viaDelegation: true as const } : {}),
      canCancel: generic && actorId === req.requesterUserId,
      ...(blockedReason && (generic || noAccess) && (access || !scoped) ? { blockedReason } : {}),
    });
  }
  return output;
}

/** Ödeme talebinde kanıtlı üst seviye talep eden, dosyayı da görüyorsa kendi talebine karar verebilir (DBIND §5): talep kapalı değildir. */
async function canDecideOwnPayout(db: Prisma.TransactionClient, req: Pending, access: ApprovalCaseAccess): Promise<boolean> {
  if (!(await access.isCaseVisible(req.requesterUserId, req.id))) return false;
  const requester = await db.user.findUnique({
    where: { id: req.requesterUserId },
    select: {
      role: true, isActive: true, tenantId: true, staffMember: { select: { id: true } },
      lawyer: { select: { tenantId: true, isActive: true, lawyerRank: true, canApproveOfficeActions: true } },
    },
  });
  return !isOfficeWriteDeniedForRole(requester?.role) && isPayoutApprover(requester, req.tenantId);
}
