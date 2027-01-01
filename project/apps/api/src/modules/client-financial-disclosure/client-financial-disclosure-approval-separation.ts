import { findUnresolvedApprovalParties, isSameApprovalIdentity, type ApprovalIdentityDb, type ApprovalIdentityParty } from '../../common/approval-identity';
import { isFinanceMessageLawyer } from '../work-scope-permission/notification-finance-scope';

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
 * REDDEDİLMEZ: kanıt zorunluluğu ayrı kuraldır (`findUnprovenDisclosureParties`).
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

/**
 * R06 / S34 — tek kanıtlı kişi kimliği olmayan taraflar (kart yok, geçerli TCKN yok ya da kartlarda iki farklı TCKN).
 * Ayardan bağımsızdır; hesabı okunamayan taraf da kanıtsızdır. Boş olmayan sonuçta onay da gönderim de yapılmaz.
 *
 * Cagrildigi yerler:
 * - ClientFinancialDisclosureApprovalService (ofis onayı, karar kurtarma, içerik onayı)
 * - ClientFinancialDisclosurePublicationService (ilk yayın / yeniden gönderim)
 * - ClientFinancialDisclosureOfficeService -> ekrandaki yayın / yeniden gönderim yetenekleri
 */
export async function findUnprovenDisclosureParties(
  db: ApprovalIdentityDb,
  tenantId: string,
  parties: ReadonlyArray<{ party: ApprovalIdentityParty; userId: string | null | undefined }>,
): Promise<ApprovalIdentityParty[]> {
  const unproven: ApprovalIdentityParty[] = [];
  for (const { party, userId } of parties) {
    if (!userId) unproven.push(party);
    else unproven.push(...await findUnresolvedApprovalParties(db, tenantId, [{ party, userId }]));
  }
  return unproven;
}

/** Üç tarafın kanıt denetimi için ortak dizilim. */
export function disclosureParties(parties: DisclosureApprovalParties): ReadonlyArray<{ party: ApprovalIdentityParty; userId: string | null }> {
  return [
    { party: 'REQUESTER', userId: parties.requesterUserId },
    { party: 'OFFICE_APPROVER', userId: parties.officeApproverUserId },
    { party: 'CONTENT_APPROVER', userId: parties.contentApproverUserId },
  ];
}

/**
 * S34 (A) — mali bildirim müvekkile avukat onayı olmadan gitmez: iki onaydan en az birini stajyer olmayan etkin avukat vermiş olmalıdır.
 * Onaycının kim olduğuna (mali yetki sahibi / ikinci mali yetkili) karışmaz.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ClientFinancialDisclosureApprovalService.completeContentApproval() -> son onay anı
 * - ClientFinancialDisclosurePublicationService.assertApprovalPeopleDistinct() -> gönderimden önce
 * - ClientFinancialDisclosureOfficeService.loadApprovalPeopleBlocks() -> ekrandaki neden ve yayın yetenekleri
 * </remarks>
 */
export async function hasDisclosureLawyerApproval(
  db: Parameters<typeof isFinanceMessageLawyer>[0],
  tenantId: string,
  { officeApproverUserId, contentApproverUserId }: Pick<DisclosureApprovalParties, 'officeApproverUserId' | 'contentApproverUserId'>,
): Promise<boolean> {
  return await isFinanceMessageLawyer(db, tenantId, contentApproverUserId) || isFinanceMessageLawyer(db, tenantId, officeApproverUserId);
}
