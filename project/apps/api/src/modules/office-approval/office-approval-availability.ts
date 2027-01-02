import type { OfficeApprovalRequest, Prisma } from '@prisma/client';
import { isCaseViewScopeEnabled } from '../case/case-view-scope';
import type { CaseViewScopeService } from '../case/case-view-scope.service';
import { applicableDelegations, currentDelegations, isDelegable } from './approval-delegation-policy';
import { isUsableApproverCard, readApprovalPeople, readReplacedApprovalIdentities } from '../../common/approval-identity';
import { isDisclosureApproverEligible } from '../client-financial-disclosure/client-financial-disclosure-approval-eligibility';
import { ActionCode } from '../policy-engine/types/action-code.enum';
import { isPayoutApprover } from './client-payout-approval.policy';
import { isJournalCorrection } from './ledger-correction-approval';
import { ledgerEffectHiddenFrom } from './ledger-correction-visibility';
import type { ApprovalBlockedReason } from './office-approval-blocked-reason';
import { isClientFinanceApproval, readApprovalCaseAccess } from './office-approval-case-scope';
import { isDomainOwnedApprovalActionCode } from './office-approval-domain-ownership';
import { financeApprovers, isFinancialApproval, staffSecondApproverMayDecide, staffSecondFinanceApproverId } from '../work-scope-permission/second-finance-approver';
import { isOfficeWriteDeniedForRole } from './office-write-role.policy';

/**
 * `independentApproverCount: null` = sayılamadı (talep edenin / dışlananın kişi anahtarı yok, ya da masraf gönderim
 * talebinde hedef masraf kaydı okunamadığı için dışlanacak üretici bilinmiyor, ya da dosya kapsamı açıkken çağıran kapsam
 * servisini vermedi); 0 = gerçekten yok.
 * `blockedReason` (B03-b, K-EK-03) = talebi şu an HİÇ KİMSENİN karara bağlayamamasının nedeni; karar yolu aynı durumda
 * 400 / 403 / 404 verir. Kendi karar yolu olan türlerde (FD) yazılmaz: o akışın kuralı ayrıdır. Müvekkile ödemede talep eden
 * kendi talebini onaylayamaz (R06 / S34); bağımsız onaycı yoksa neden yazılır ve talep bekler.
 * Y-8: dosya kapsamı açıkken yalnız talebin dosyasını GÖREN onaycı sayılır. Yeterli onaycı var ama hiçbiri dosyayı görmüyorsa
 * neden `NO_APPROVER_WITH_CASE_ACCESS`'tir (sayım kuralı ortak olduğundan mali bildirimde de yazılır).
 * Talebin dosyası bulunamıyorsa sayım null, neden `APPROVAL_CASE_NOT_FOUND`'dur ve öteki nedenlerin önündedir: onların çözümü bu
 * talebi açmaz. Mali bildirimde bu neden yazılmaz: genel kutudan geri çekilemez, kısıtlı profilde de kayıt yalnız okunamıyordur.
 */
export type Availability = {
  independentApproverCount: number | null; canDecide: boolean; canCancel: boolean; viaDelegation?: true;
  blockedReason?: ApprovalBlockedReason;
};
type Pending = { savedIntent: unknown; payloadHash: string; expiresAt?: Date | null } & Pick<OfficeApprovalRequest, 'id' | 'createdAt' | 'tenantId' | 'requesterUserId' | 'actionCode' | 'targetRef' | 'targetType'>;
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
 * Yetki kararı transaction içinde kendi politikasıyla doğrulanır. FD kararları kendi ekranında kalır.
 * Y-8, soru 17: aktör ne talep eden ne de dosyayı (mali talepte müvekkil mali bilgisini de) görebilen biriyse satır kapalı döner (sayılamadı, karar / geri çekme yok); sayım ve neden sızmaz.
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
  // S2: ikinci mali yetkili personel ise yalnız ona açık para işlemlerinde sayılır.
  const staffSecond = requests.some(staffSecondApproverMayDecide) ? await staffSecondFinanceApproverId(db, tenantId) : null;
  const people = await readApprovalPeople(db, tenantId, related, staffSecond);

  const grants = requests.some(isDelegable) ? await currentDelegations(db, tenantId) : [];
  const byRequest = await applicableDelegations(db, requests, grants, scope, people);
  const scoped = isCaseViewScopeEnabled();
  const access = scoped ? (scope && await readApprovalCaseAccess(db, tenantId, requests, scope))
    : requests.some(isClientFinanceApproval) ? await readApprovalCaseAccess(db, tenantId, requests, undefined) : undefined;
  // Soru 51 (B): mali talepte yalnız mali yetki sahibi ve ikinci mali yetkili onaycı sayılır (karar kuralıyla aynı yardımcı).
  const finance = requests.some(isFinancialApproval) ? await financeApprovers(db, tenantId) : null;
  // Talepten sonra TCKN'si değişen tarafla onay verilemez (karar yolu 409); kural genel onay motorunundur, kendi karar yolu olan türe uygulanmaz.
  const dated = requests.filter(req => !isDomainOwnedApprovalActionCode(req.actionCode)).map(req => req.createdAt.getTime());
  const identityChanged = dated.length ? await readReplacedApprovalIdentities(db, tenantId, new Date(Math.min(...dated))) : () => false;
  for (const req of requests) {
    const financeOnly = finance && isFinancialApproval(req) ? finance : null;
    const hidden = !!access && !(await access.isCaseVisible(actorId, req.id));
    if ((hidden || (!!access && await access.isFinanceHidden(actorId, req.id))) && req.requesterUserId !== actorId) {
      output.set(req.id, { independentApproverCount: null, canDecide: false, canCancel: false });
      continue;
    }
    const expense = req.actionCode === 'EXPENSE_REQUEST_SEND';
    const creatorId = creators.get(req.targetRef);
    const generic = !isDomainOwnedApprovalActionCode(req.actionCode);
    const eligible = new Set<number>();
    let withoutCaseAccess = false; // yeterli ama talebin dosyasını göremeyen onaycı var
    let withoutFinanceAccess = false; // dosyayı görüyor, müvekkil mali izni eksik (soru 17)
    let withoutExpenseAccess = false; // dosyayı görüyor, avans düzeltmesinin tutarlarını göremiyor (R06b)
    let withoutFinanceAuthority = false; // onaycı ama mali yetki sahibi ya da ikinci mali yetkili değil (soru 51)
    let withoutStableIdentity = false; // yeterli onaycı, ama TCKN'si talepten sonra değişmiş
    let canDecide = false;
    let viaDelegation = false;
    const delegates = new Set(byRequest.get(req.id)?.map(row => row.delegateUserId));
    // Masraf gönderimi ama hedef masraf kaydı okunamadı (kayıt yok / silinmiş / başka büronun / hedef türü masraf
    // değil): dışlanacak üretici bilinmez, kişiler hiç sayılmadı → 0 değil "sayılamadı". Yetki üretmez (canDecide false).
    const targetReadable = !expense || (req.targetType === 'ExpenseRequest' && !!creatorId);
    const excluded = expense && creatorId !== 'system' ? creatorId : undefined;
    const caseMissing = hidden && await access!.isCaseMissing(req.id);
    const requesterChanged = generic && identityChanged(req.requesterUserId, req.createdAt);
    const uncountable: ApprovalBlockedReason | undefined = caseMissing && targetReadable && generic ? 'APPROVAL_CASE_NOT_FOUND'
      : requesterChanged ? 'APPROVAL_IDENTITY_CHANGED'
      : !people.proven(req.requesterUserId) ? 'REQUESTER_IDENTITY_UNPROVEN'
      : !targetReadable ? 'EXPENSE_NOT_FOUND'
      : excluded && !people.proven(excluded) ? 'EXPENSE_CREATOR_IDENTITY_UNPROVEN' : undefined;
    if (targetReadable && !requesterChanged) {
      for (const user of people.independent(req.requesterUserId, excluded, staffSecondApproverMayDecide(req))) {
        if (isOfficeWriteDeniedForRole(user.role)) continue;
        const authorized = user.id === staffSecond ? true
          : req.actionCode === ActionCode.CLIENT_PAYOUT_POST ? isPayoutApprover(user, tenantId)
          : req.actionCode === ActionCode.CLIENT_FINANCIAL_DISCLOSURE_APPROVE ? isDisclosureApproverEligible(user, tenantId)
          : isDirectOfficeApprover(user, tenantId);
        if (!authorized && !delegates.has(user.id)) continue;
        if (financeOnly && !financeOnly.has(user.id)) {
          withoutFinanceAuthority = true;
          continue;
        }
        if (scoped && !(await access?.isCaseVisible(user.id, req.id))) {
          withoutCaseAccess = true;
          continue;
        }
        if (access && await access.isFinanceHidden(user.id, req.id)) {
          withoutFinanceAccess = true;
          continue;
        }
        if (await ledgerEffectHiddenFrom(db, scope, req, user.id)) {
          if (isJournalCorrection(req)) withoutFinanceAccess = true;
          else withoutExpenseAccess = true;
          continue;
        }
        if (generic && identityChanged(user.id, req.createdAt)) {
          withoutStableIdentity = true;
          continue;
        }
        if (user.id === actorId && !authorized) viaDelegation = true;
        eligible.add(user.person);
        if (generic && user.id === actorId) canDecide = true;
      }
    }
    const noAccess = !!access && !caseMissing && eligible.size === 0 && (withoutCaseAccess || withoutFinanceAccess);
    const secondMissing = financeOnly?.size === 0 ? 'NO_SECOND_FINANCE_APPROVER' as const : undefined;
    const blockedReason = uncountable
      ?? secondMissing
      ?? (eligible.size === 0 && withoutExpenseAccess ? 'NO_APPROVER_WITH_EXPENSE_ACCESS' as const : undefined)
      ?? (eligible.size === 0 && withoutFinanceAccess ? 'NO_APPROVER_WITH_CLIENT_FINANCE_ACCESS' as const : undefined)
      ?? (noAccess ? 'NO_APPROVER_WITH_CASE_ACCESS' as const : undefined)
      ?? (eligible.size === 0 && withoutStableIdentity ? 'APPROVAL_IDENTITY_CHANGED' as const : undefined)
      ?? (eligible.size === 0 && withoutFinanceAuthority ? 'NO_FINANCE_AUTHORIZED_APPROVER' as const : undefined)
      ?? (eligible.size === 0 ? 'NO_INDEPENDENT_APPROVER' as const : undefined);
    output.set(req.id, {
      independentApproverCount: uncountable || caseMissing || (scoped && !access) ? null : eligible.size,
      canDecide,
      ...(viaDelegation ? { viaDelegation: true as const } : {}),
      canCancel: generic && actorId === req.requesterUserId,
      ...(blockedReason && (generic || noAccess || secondMissing) && (access || !scoped) ? { blockedReason } : {}),
    });
  }
  return output;
}
