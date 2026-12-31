import type { PrismaClient } from '@prisma/client';
import { DOCUMENT_TEXT_KEYS, documentText, documentTextDigest, isOfficialTextKey, type DocumentTextKey } from '../src/modules/template-engine/document-text-registry';

/** Test bürosunda belge metnini bugünkü sürümüyle onaylar; anahtar verilmezse hepsini. Ürünün onay kuralını ölçen test bunu kullanmaz, ucu çağırır. */
export async function metinOnayla(db: Pick<PrismaClient, 'documentTextApproval'>, tenantId: string, userId: string, ...keys: DocumentTextKey[]): Promise<void> {
  await db.documentTextApproval.createMany({
    data: (keys.length > 0 ? keys : [...DOCUMENT_TEXT_KEYS]).map((key) => ({
      tenantId, textKey: key, version: documentText(key).version, digest: documentTextDigest(key), decision: 'ONAY', fullText: 'sentetik onay', decidedById: userId,
    })),
  });
}

/** Resmî ihtarlar ile işlemiş faiz satırı ve notu: karma / dönemli faiz cümleleri DIŞINDAKİ metinler (o cümlelerin onayını sınayan dosyalar için). */
export const SABIT_METINLER: readonly DocumentTextKey[] = DOCUMENT_TEXT_KEYS.filter((key) => isOfficialTextKey(key) || key === 'ISLEMIS_FAIZ' || key === 'TASLAK_ISLEMIS_FAIZ');
export const DEGISKEN_METINLER: readonly DocumentTextKey[] = DOCUMENT_TEXT_KEYS.filter((key) => !SABIT_METINLER.includes(key));

/** Veritabanı olmayan testte `prisma.documentTextApproval` karşılığı: bugünkü bütün metinler onaylı. */
export const onayliMetinler = { findMany: async () => DOCUMENT_TEXT_KEYS.map((key) => ({ textKey: key, version: documentText(key).version, digest: documentTextDigest(key), decision: 'ONAY', createdAt: new Date() })) };

/** Verilen metinlerin (verilmezse hepsinin) onayını geri alır: aynı bürodaki sonraki test onaysız başlar. */
export async function metinOnayiniGeriAl(db: Pick<PrismaClient, 'documentTextApproval'>, tenantId: string, userId: string, ...keys: DocumentTextKey[]): Promise<void> {
  await db.documentTextApproval.createMany({
    data: (keys.length > 0 ? keys : [...DOCUMENT_TEXT_KEYS]).map((key) => ({
      tenantId, textKey: key, version: documentText(key).version, digest: documentTextDigest(key), decision: 'GERI_ALMA', fullText: 'sentetik onay', decidedById: userId, createdAt: new Date(Date.now() + 1),
    })),
  });
}
