import { isSameApprovalIdentity, type ApprovalIdentityDb } from '../../common/approval-identity';

/** Mali bildirimin üç tarafı. `requesterUserId` yalnız bağlı onay talebi okunamıyorsa `null`. */
export interface DisclosureApprovalParties {
  readonly requesterUserId: string | null;
  readonly officeApproverUserId: string;
  readonly contentApproverUserId: string;
}

export type DisclosureApprovalSamePerson =
  /** Talep eden ile onaylayanlardan biri aynı kişi. */
  | 'REQUESTER_IS_APPROVER'
  /** Ofis onaylayıcısı ile içerik onaylayıcısı aynı kişi. */
  | 'SAME_APPROVER';

/**
 * OFF/OD-11 — bildirimi isteyen, ofis onayını veren ve içerik onayını veren üç AYRI KİŞİ olmalıdır. Kişi eşitliğinin
 * ölçütü `isSameApprovalIdentity`'dir (aynı hesap ya da aynı büroda geçerli TCKN kesişimi). Kimliği kanıtsız taraf burada
 * REDDEDİLMEZ: kanıt zorunluluğu ayrı kuraldır (`findUnprovenApprovalIdentities`).
 *
 * Cagrildigi yerler:
 * - ClientFinancialDisclosureApprovalService.completeContentApproval() -> onay anı
 * - ClientFinancialDisclosurePublicationService (ilk yayın / yeniden gönderim) -> sağlayıcı çağrısından önce, kök kilidi altında
 * - ClientFinancialDisclosureOfficeService -> ekrandaki yayın / yeniden gönderim yetenekleri
 */
export async function findDisclosureApprovalSamePerson(
  db: ApprovalIdentityDb,
  tenantId: string,
  { requesterUserId, officeApproverUserId, contentApproverUserId }: DisclosureApprovalParties,
): Promise<DisclosureApprovalSamePerson | null> {
  if (requesterUserId && await isSameApprovalIdentity(db, requesterUserId, contentApproverUserId, tenantId)) return 'REQUESTER_IS_APPROVER';
  if (await isSameApprovalIdentity(db, officeApproverUserId, contentApproverUserId, tenantId)) return 'SAME_APPROVER';
  if (requesterUserId && await isSameApprovalIdentity(db, requesterUserId, officeApproverUserId, tenantId)) return 'REQUESTER_IS_APPROVER';
  return null;
}
