/**
 * Belge metni onayının okunması. Onay tek metnin tek sürümüne verilir: son olay ONAY ise ve sürümü ile özeti bugünkü metinle aynıysa
 * geçerlidir; metin değişmişse ya da onay geri alınmışsa metin onaysızdır. Kayıt okunamıyorsa da onaysız sayılır.
 */
import { roleRefusal } from '../../common/f03-role-refusal';
import type { PrismaService } from '../../prisma/prisma.service';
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

/// <remarks>Çağrıldığı yerler: TemplateEngineService.getCaseData(), readCaseDocumentAmounts().</remarks>
export async function readApprovedTexts(prisma: PrismaService, tenantId: string): Promise<ReadonlySet<DocumentTextKey>> {
  let events: TextApprovalEvent[];
  try {
    events = (await prisma.documentTextApproval?.findMany?.({ where: { tenantId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] })) ?? [];
  } catch (error) {
    if (roleRefusal(error)) return new Set();
    throw error;
  }
  return new Set(DOCUMENT_TEXT_KEYS.filter((key) => isTextApproved(lastDecisionOf(events, key), key)));
}
