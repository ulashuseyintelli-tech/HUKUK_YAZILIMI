import type { Prisma } from '@prisma/client';
import {
  loadDisclosureDeliveryEvidence,
  type DisclosureDeliveryEvidenceVersion,
} from './client-financial-disclosure-delivery-evidence';
import {
  CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ACTIONS,
  CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ENTITY,
  CLIENT_FINANCIAL_DISCLOSURE_SEND_CLOSABLE_STATUSES,
} from './client-financial-disclosure-publication.contract';

/**
 * F09 K1 (B) + K2 (A) — GÖNDERİMİ KAPATMA KURALI. Tek tanım: komut (`closeClaimedSend`) ve ofis detayındaki
 * görünürlük bilgisi aynı kararı kullanır; ekranda görünen ile denetim kaydına yazılan kanıt sınıfı ayrışamaz.
 *
 * Gönderimi en az bir kez sahiplenilmiş, yayımlanmamış sürüm kapatılabilir: sonucu belirsiz `SEND_FAILED`, kesin
 * reddedilmiş `SEND_FAILED`, yanıt vermeden kesilmiş `SEND_PENDING` ve kesin retten sonra yeniden deneme için serbest
 * bırakılmış `SEND_PENDING`. Hiç sahiplenilmemiş sürümün yolu iptaldir (`cancelUnsentVersion`).
 */

/**
 * Sahiplenilmiş ama sonucu henüz yazılmamış gönderim bu süre dolmadan kapatılmaz: sağlayıcı çağrısı hâlâ sürüyor ve
 * birazdan kabul edilecek olabilir. SMTP istemcisinin en uzun beklemesi 10 dakikadır (soket boşta kalma sınırı);
 * bağlantı ve karşılama süreleriyle birlikte 15 dakika bunun üzerindedir.
 */
export const CLIENT_FINANCIAL_DISCLOSURE_SEND_IN_PROGRESS_WINDOW_MS = 15 * 60 * 1000;

export type DisclosureSendClosureVerdict =
  /** Gönderimi kapatılacak bir sürüm değil: hiç gönderilmedi, yayımlandı ya da zaten kapandı. */
  | { readonly state: 'NOT_APPLICABLE' }
  /** K2: sağlayıcı e-postayı kabul etmiş. Kapatılamaz; yayının tamamlanması gerekir. */
  | { readonly state: 'PROVIDER_ACCEPTED' }
  | { readonly state: 'SEND_IN_PROGRESS'; readonly availableAt: Date }
  /** `UNKNOWN`: e-posta müvekkile ulaşmış olabilir. `REJECTED`: bütün denemeler sağlayıcı tarafından kesin reddedildi. */
  | { readonly state: 'AVAILABLE'; readonly deliveryEvidence: 'REJECTED' | 'UNKNOWN' };

/**
 * Cagrildigi yerler:
 * - ClientFinancialDisclosurePublicationService.closeClaimedSend() -> kök kilidi altında, yazımdan önce
 * - ClientFinancialDisclosureOfficeService.getDetail() -> ekranda gösterilecek kapatma bilgisi
 */
export async function loadDisclosureSendClosure(
  db: Pick<Prisma.TransactionClient, 'auditLog'>,
  version: DisclosureDeliveryEvidenceVersion,
  nowMs: number,
): Promise<DisclosureSendClosureVerdict> {
  if (version.publishedAt !== null || !(CLIENT_FINANCIAL_DISCLOSURE_SEND_CLOSABLE_STATUSES as readonly string[]).includes(version.status)) {
    return { state: 'NOT_APPLICABLE' };
  }
  const outcomes = await db.auditLog.findMany({
    where: {
      tenantId: version.tenantId,
      entityType: CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ENTITY,
      entityId: version.id,
      action: { in: [CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ACTIONS.SENT, CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ACTIONS.SEND_FAILED] },
    },
    select: { action: true, metadata: true },
  });
  // Kabulün TEK bir izi bile yeter. `loadDisclosureDeliveryEvidence` bu soruya yetmez: gönderim sırasında mührü değişmiş
  // ama sağlayıcının kabul ettiği sürüme bilerek "belirsiz" der (yayın engellensin diye).
  if (
    version.providerMessageId !== null || version.providerAcceptedAt !== null ||
    outcomes.some((outcome) => outcome.action === CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ACTIONS.SENT)
  ) {
    return { state: 'PROVIDER_ACCEPTED' };
  }
  const unclaimed = version.status === 'SEND_PENDING' && version.sendRequestedAt === null && version.sendFailureCode === null;
  if (unclaimed && outcomes.length === 0) return { state: 'NOT_APPLICABLE' };
  if (version.status === 'SEND_PENDING' && version.sendRequestedAt !== null) {
    const availableAt = version.sendRequestedAt.getTime() + CLIENT_FINANCIAL_DISCLOSURE_SEND_IN_PROGRESS_WINDOW_MS;
    if (nowMs < availableAt) return { state: 'SEND_IN_PROGRESS', availableAt: new Date(availableAt) };
  }
  // Kesin ret yalnız kanıtlıysa söylenir: bütün denemeler reddedilmiş olmalı ve son deneme satırla tutmalı.
  const allRejected = outcomes.length > 0 && outcomes.every((outcome) => (outcome.metadata as Prisma.JsonObject | null)?.deliveryOutcome === 'REJECTED');
  const rejected = allRejected &&
    (unclaimed || (await loadDisclosureDeliveryEvidence(db, [version])).get(version.id) === 'REJECTED');
  return { state: 'AVAILABLE', deliveryEvidence: rejected ? 'REJECTED' : 'UNKNOWN' };
}
