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
  /** Gerekçeli "geçersiz" işareti (owner kararı 27.12.2026, soru 63-A). Kaldırılmaz; belge silinmez, yeni işleme dayanak olmaz. */
  readonly invalid?: { readonly reason: string; readonly byId: string; readonly at: string };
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
  const mark = row.invalid && typeof row.invalid === 'object' ? (row.invalid as Record<string, unknown>) : null;
  return {
    clientId: text('clientId'), uploadedById: text('uploadedById'), fileName: text('fileName'), sha256: text('sha256'),
    // Okunamayan işaret de işarettir: kuşkuda dekont kullanılmaz.
    ...(mark || row.invalid ? { invalid: { reason: String(mark?.reason ?? ''), byId: String(mark?.byId ?? ''), at: String(mark?.at ?? '') } } : {}),
  };
}

/**
 * Dekont yükleme, geçersiz işaretleme ve dayanak seçimi dosya bazında sıraya girer: işaretlenen dekont aynı anda açılan talebe giremez,
 * talebe giren dekont da işaretlenemez. Kilidi alan başka kilit beklemez. Callers: CaseReceiptService, requireAdvanceEvidence().
 */
export const lockCaseReceipts = (tx: Prisma.TransactionClient, tenantId: string, caseId: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`case-receipt|${tenantId}|${caseId}`}, 0))`;

/** Dekont yaşayan bir onay talebinin, avans sahibi kaydının, alacak kaleminin ya da adres kanıtının dayanağı mı? Caller: CaseReceiptService.invalidate. */
export async function isReceiptReferenced(tx: Prisma.TransactionClient, tenantId: string, caseId: string, receiptId: string): Promise<boolean> {
  const like = `%${receiptId}%`;
  const [row] = await tx.$queryRaw<{ used: boolean }[]>`
    SELECT EXISTS (SELECT 1 FROM "OfficeApprovalRequest" WHERE "tenantId" = ${tenantId} AND "status"::text NOT IN ('REJECTED', 'CANCELLED', 'EXPIRED')
                     AND ("savedIntent"::text LIKE ${like} OR "replacementSavedIntent"::text LIKE ${like}))
        OR EXISTS (SELECT 1 FROM "BalanceLedgerOwner" WHERE "tenantId" = ${tenantId} AND "documentRef" = ${receiptId})
        OR EXISTS (SELECT 1 FROM "ClaimItem" WHERE "caseId" = ${caseId} AND "metadata"::text LIKE ${like})
        OR EXISTS (SELECT 1 FROM "AddressEvidenceRef" WHERE "documentId" = ${receiptId}) AS used`;
  return row.used;
}
