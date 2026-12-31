import type { PrismaClient } from '@prisma/client';
import { DOCUMENT_TEXT_KEYS, documentText, documentTextDigest, type DocumentTextKey } from '../src/modules/template-engine/document-text-registry';

/** Test bürosunda belge metnini bugünkü sürümüyle onaylar; anahtar verilmezse hepsini. Ürünün onay kuralını ölçen test bunu kullanmaz, ucu çağırır. */
export async function metinOnayla(db: Pick<PrismaClient, 'documentTextApproval'>, tenantId: string, userId: string, ...keys: DocumentTextKey[]): Promise<void> {
  await db.documentTextApproval.createMany({
    data: (keys.length > 0 ? keys : [...DOCUMENT_TEXT_KEYS]).map((key) => ({
      tenantId, textKey: key, version: documentText(key).version, digest: documentTextDigest(key), decision: 'ONAY', fullText: 'sentetik onay', decidedById: userId,
    })),
  });
}

/** Onayların hepsini geri alır: aynı bürodaki sonraki test onaysız başlar. */
export async function metinOnayiniGeriAl(db: Pick<PrismaClient, 'documentTextApproval'>, tenantId: string, userId: string): Promise<void> {
  await db.documentTextApproval.createMany({
    data: DOCUMENT_TEXT_KEYS.map((key) => ({
      tenantId, textKey: key, version: documentText(key).version, digest: documentTextDigest(key), decision: 'GERI_ALMA', fullText: 'sentetik onay', decidedById: userId, createdAt: new Date(Date.now() + 1),
    })),
  });
}
