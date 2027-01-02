/**
 * Belge metni onayının okunması. Onay tek metnin tek sürümüne verilir: son olay ONAY ise ve sürümü ile özeti bugünkü metinle aynıysa
 * geçerlidir; metin değişmişse ya da onay geri alınmışsa metin onaysızdır. Kayıt okunamıyorsa da onaysız sayılır.
 */
import { roleRefusal } from '../../common/f03-role-refusal';
import type { PrismaService } from '../../prisma/prisma.service';
import { textPendingError } from './interest-text-plan';
import { DOCUMENT_TEXT_KEYS, documentText, documentTextDigest, type DocumentTextKey } from './document-text-registry';

export type TextDecision = 'ONAY' | 'GERI_ALMA';

export interface TextApprovalEvent {
  textKey: string;
  version: string;
  digest: string;
  decision: string;
  createdAt: Date;
}

/** Metnin son olayı (en yeni önce sıralı kayıtlardan). */
export const lastDecisionOf = <T extends TextApprovalEvent>(events: readonly T[], key: string): T | undefined => events.find(({ textKey }) => textKey === key);

export function isTextApproved(event: TextApprovalEvent | undefined, key: DocumentTextKey): boolean {
  return event?.decision === 'ONAY' && event.version === documentText(key).version && event.digest === documentTextDigest(key);
}

/// <remarks>Çağrıldığı yerler: TemplateEngineService (dosya belgesi ve taslak), readCaseDocumentAmounts(), ThirdPartyService, AiController, assertTextsApproved().</remarks>
export async function readApprovedTexts(prisma: PrismaService, tenantId: string): Promise<ReadonlySet<DocumentTextKey>> {
  const events = await readEvents(prisma, tenantId);
  return new Set(DOCUMENT_TEXT_KEYS.filter((key) => isTextApproved(lastDecisionOf(events, key), key)));
}

async function readEvents(prisma: PrismaService, tenantId: string): Promise<TextApprovalEvent[]> {
  try {
    return (await prisma.documentTextApproval?.findMany?.({ where: { tenantId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] })) ?? [];
  } catch (error) {
    if (roleRefusal(error)) return [];
    throw error;
  }
}

/**
 * Kayıtlı dosya, bugün de geçerli olan onaydan SONRA mı üretildi? Dosyanın hangi metinle basıldığı satırda yazmaz; bu yüzden aynı türün
 * metinlerinden birinde dosyadan sonra bir karar varsa ya da onay bugünkü metne ait değilse dosya onaylı sayılmaz.
 */
/// <remarks>Çağrıldığı yerler: TemplateEngineService.downloadArtifact().</remarks>
export async function printedUnderApproval(prisma: PrismaService, tenantId: string, keys: readonly DocumentTextKey[], printedAt: Date): Promise<boolean> {
  const events = await readEvents(prisma, tenantId);
  const last = keys.flatMap((key) => { const event = lastDecisionOf(events, key); return event ? [{ key, event }] : []; });
  return last.some(({ key, event }) => isTextApproved(event, key))
    && last.every(({ key, event }) => event.createdAt.getTime() <= printedAt.getTime() && (event.decision !== 'ONAY' || isTextApproved(event, key)));
}

/** Verilen metinlerden biri onaysızsa belge durur. */
/// <remarks>Çağrıldığı yerler: DocumentService.assertLetterText() (haciz, satış, 89, alacak haczi), DocumentTemplateService.generateDocument() (kayıtlı ödeme emri şablonu).</remarks>
export async function assertTextsApproved(prisma: PrismaService, tenantId: string | undefined, keys: readonly DocumentTextKey[]): Promise<void> {
  const approved = tenantId ? await readApprovedTexts(prisma, tenantId) : new Set<DocumentTextKey>();
  const missing = keys.filter((key) => !approved.has(key));
  if (missing.length > 0) throw textPendingError(missing);
}
