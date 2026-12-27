import type { Prisma } from '@prisma/client';

/**
 * Büronun dosyaya yüklediği dekont (owner kararı 27.12.2026, soru 8-A). Ayrı tablo yoktur: dosya evrakıdır (`CaseDocument`, OTHER) ve
 * müvekkili, yükleyeni ve dosyanın özeti `metadata` alanında durur. Para kaydı değildir; hiçbir yol onu değiştirmez ya da silmez.
 */
const KIND = 'OFFICE_RECEIPT';

export type CaseReceiptData = {
  readonly clientId: string;
  readonly uploadedById: string;
  /** Yüklenen dosyanın okunur adı; yalnız ekranda gösterilir, yol ya da yanıt başlığı olmaz. */
  readonly fileName: string;
  readonly sha256: string;
};

export const CASE_RECEIPT_WHERE = { isGenerated: false, metadata: { path: ['kind'], equals: KIND } } satisfies Prisma.CaseDocumentWhereInput;

/** Caller: CaseReceiptService.upload. */
export const caseReceiptMetadata = (data: CaseReceiptData) => ({ kind: KIND, ...data });

/**
 * Evrak büronun dekontu değilse null. Dekontsa verisi; müvekkili okunamayan dekontun `clientId` değeri boştur ve hiçbir müvekkille eşleşmez.
 * Callers: CaseReceiptService, listAdvanceEvidence().
 */
export function readCaseReceipt(metadata: unknown): CaseReceiptData | null {
  const row = metadata && typeof metadata === 'object' ? (metadata as Record<string, unknown>) : {};
  if (row.kind !== KIND) return null;
  const text = (key: keyof CaseReceiptData) => (typeof row[key] === 'string' ? (row[key] as string) : '');
  return { clientId: text('clientId'), uploadedById: text('uploadedById'), fileName: text('fileName'), sha256: text('sha256') };
}
