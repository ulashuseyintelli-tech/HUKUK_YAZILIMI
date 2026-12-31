import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { APPROVAL_IDENTITY_REPLACED, approvalIdentityKey } from '../../common/approval-identity';
import type { AuditService } from '../audit/audit.service';
import { SECOND_FINANCE_APPROVER_KEY, financeManagerId, holdsFinanceAuthority, lockFinanceAuthorityInTx } from './second-finance-approver';

/**
 * Owner kararı 31.12.2026, S39 (A) — mali ileti yönünü ve mali yetkililerin yetkisini etkileyen yönetim işlemleri yalnız mali yetki
 * sahibinindir. Yönetici rolü yetmez; ikinci mali yetkili kendi yetki alanlarını da değiştiremez. İletişim bilgisi gibi yetkiyi
 * etkilemeyen alanlar bu kuralın dışındadır. Kural mevcut yönetici denetimlerinin YERİNE geçmez, onlara eklenir.
 */
type Tx = Prisma.TransactionClient;

export const FINANCE_MANAGER_REQUIRED_FOR_MESSAGING = {
  code: 'FINANCE_MANAGER_REQUIRED_FOR_MESSAGING',
  message: 'E-posta ve SMS gönderim ayarlarını yalnız büronun mali yetki sahibi değiştirebilir; yönetici olmak yetmez. Hiçbir ayar kaydedilmedi.',
} as const;
export const FINANCE_AUTHORITY_ACCOUNT_PROTECTED = {
  code: 'FINANCE_AUTHORITY_ACCOUNT_PROTECTED',
  message: 'Bu kişi mali yetki taşıyor. Rütbe, görev, izin, TCKN ve hesap durumunu yalnız büronun mali yetki sahibi değiştirebilir. Hiçbir değişiklik kaydedilmedi.',
} as const;
export const APPROVAL_IDENTITY_PROTECTED = {
  code: 'APPROVAL_IDENTITY_PROTECTED',
  message: 'Giriş hesabı olan kişinin TCKN bilgisi mali onayda iki ayrı kişi şartını belirler. Bu bilgiyi yalnız büronun mali yetki sahibi değiştirebilir. Hiçbir değişiklik kaydedilmedi.',
} as const;
/** Kart bağlamanın reddi: hesabın onayda kim sayılacağını kartta yazılı TCKN belirler. */
export const APPROVAL_IDENTITY_LINK_PROTECTED = {
  code: 'APPROVAL_IDENTITY_LINK_PROTECTED',
  message: 'Bu kartta geçerli TCKN yazılı. Kartın bir giriş hesabına bağlanması mali onayda iki ayrı kişi şartını belirler; bağlamayı yalnız büronun mali yetki sahibi yapabilir. Hesap karta bağlanmadı.',
} as const;

/**
 * Gönderim ayarı yazımının ilk işi: yetki değişikliğiyle sıralanır ve kilit altında okunur. Mali yetki sahibi kurulmamışsa kimse yazamaz.
 *
 * <remarks>Çağrıldığı yerler: OfficeService.updateSmtpSettings, OfficeService.updateSmsSettings.</remarks>
 */
export async function assertMessagingSettingsManagerInTx(tx: Tx, tenantId: string, actorUserId: string | undefined): Promise<void> {
  await lockFinanceAuthorityInTx(tx, tenantId, 'USE');
  if (!actorUserId || (await financeManagerId(tx, tenantId)) !== actorUserId) throw new ForbiddenException(FINANCE_MANAGER_REQUIRED_FOR_MESSAGING);
}

/**
 * Hedef hesap mali yetki taşıyorsa aktör mali yetki sahibi olmalıdır. Kart yazımının kendi işleminde okunur. Mali yetki kilidi alınmaz:
 * atamayla aynı anda gelen kart değişikliği, atamadan önce yapılmış sayılır (o an kişi mali yetkili değildir) ve sonucu bozmaz.
 *
 * <remarks>Çağrıldığı yerler: LawyerService.update, StaffService.update, AccountCardLinkService.link, assertSecondApproverClosable.</remarks>
 */
export async function assertFinanceAccountManageable(
  tx: Tx, tenantId: string, actorUserId: string | undefined, targetUserId: string | null | undefined, keys?: readonly string[],
): Promise<void> {
  if (!targetUserId || !(await holdsFinanceAuthority(tx, tenantId, targetUserId, keys))) return;
  if (!actorUserId || (await financeManagerId(tx, tenantId)) !== actorUserId) throw new ForbiddenException(FINANCE_AUTHORITY_ACCOUNT_PROTECTED);
}

/**
 * Giriş hesabına bağlı karttaki onay kimliği (TCKN): iki ayrı kişi şartı buradan okunur. Yönetici kendi ikinci hesabının kimliğini
 * değiştirerek ayrı kişi gibi görünemesin diye bu alanı yalnız mali yetki sahibi yazar; ilk doldurma ve silme de bu kurala girer.
 * Kartsız hesaba kimlikli kart bağlamak da ilk doldurmadır (`before` = null, kendi ret iletisiyle).
 * Mali yetki sahibi kurulmamış büroda mali onay zaten kapalıdır ve kurulum için yönetici yazabilir. Kimlik aynı kalıyorsa ret yoktur.
 *
 * <remarks>Çağrıldığı yerler: LawyerService.update, StaffService.update, AccountCardLinkService.link.</remarks>
 */
export async function assertApprovalIdentityManageable(
  tx: Tx, tenantId: string, actorUserId: string | undefined, targetUserId: string | null | undefined, before: string | null, after: string | null,
  refusal: { code: string; message: string } = APPROVAL_IDENTITY_PROTECTED,
): Promise<void> {
  if (!targetUserId || approvalIdentityKey(before) === approvalIdentityKey(after)) return;
  const manager = await financeManagerId(tx, tenantId);
  if (manager && manager !== actorUserId) throw new ForbiddenException(refusal);
}

/**
 * Kanıtlı onay kimliği değişti ya da silindiyse hesabın izini kart yazımıyla aynı işlemde yazar; değerler ize girmez.
 *
 * <remarks>Çağrıldığı yerler: LawyerService.update, StaffService.update.</remarks>
 */
export async function recordApprovalIdentityReplacedInTx(
  audit: Pick<AuditService, 'logInTransaction'> | undefined, tx: Tx, tenantId: string, actorUserId: string | undefined,
  targetUserId: string | null | undefined, before: string | null, after: string | null,
): Promise<void> {
  if (!targetUserId || !approvalIdentityKey(before) || approvalIdentityKey(before) === approvalIdentityKey(after)) return;
  if (!audit) throw new ServiceUnavailableException('Kimlik değişikliğinin izi yazılamıyor; değişiklik kaydedilmedi.');
  await audit.logInTransaction(tx, {
    tenantId, action: APPROVAL_IDENTITY_REPLACED, entityType: 'USER', entityId: targetUserId, userId: actorUserId, actorType: 'USER',
    metadata: { changedFields: ['tckn'] },
  });
}

/**
 * Hesap kapatma: ikinci mali yetkiliyi yalnız mali yetki sahibi kapatır. Sahibin kendi hesabı burada sorulmaz; onu hiç kimse ekrandan
 * kapatamaz (`assertNotFinanceManagerAccount`, kendi yanıtıyla).
 *
 * <remarks>Çağrıldığı yer: runDeparture (dondurma, avukat ve personel pasifleştirme).</remarks>
 */
export const assertSecondApproverClosable = (tx: Tx, tenantId: string, actorUserId: string, targetUserId: string | null | undefined): Promise<void> =>
  assertFinanceAccountManageable(tx, tenantId, actorUserId, targetUserId, [SECOND_FINANCE_APPROVER_KEY]);

/** Kartta yetkiyi ya da onay ayrılığının dayandığı kimliği belirleyen alanlar. */
export const LAWYER_AUTHORITY_FIELDS = [
  'lawyerRank', 'role', 'canApproveOfficeActions', 'canModifyOtherPermissions', 'permissionsLocked', 'defaultPermissions', 'canSign', 'tckn',
] as const;
export const STAFF_AUTHORITY_FIELDS = [
  'staffType', 'canCreateCase', 'canEditCase', 'canGenerateDocuments', 'canApproveDocuments', 'canSeeFinance', 'canApproveFinance',
  'canPrepareCollectionDisposition', 'canSendNotifications', 'tckn',
] as const;
