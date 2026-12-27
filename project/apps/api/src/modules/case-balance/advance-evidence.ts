import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { clientObjectScope } from '../client/client-object-scope';
import { financeClientIds } from '../work-scope-permission/client-finance-scope';
import { lockCaseReceipts, readCaseReceipt } from './case-receipt';

/** Avans düzeltmesinin dayanağı olabilecek, bu dosyada kayıtlı evrak. Ekrana yalnız başlığı ve tarihi çıkar; dosya yolu çıkmaz. */
export interface AdvanceEvidence {
  readonly id: string;
  readonly title: string;
  readonly createdAt: Date;
  /** Yalnız büronun yüklediği dekontta: dekontun ait olduğu müvekkil. */
  readonly clientId?: string;
}

export interface AdvanceEvidenceScope {
  readonly tenantId: string;
  readonly caseId: string;
  /** Evrakı gören / seçen kişi. Onay anında talep edendir. */
  readonly userId: string;
  /**
   * İşlemin ilgilendirdiği müvekkiller. Verilirse başka müvekkilin DEKONTU yokmuş gibi davranılır (owner kararı 27.12.2026, soru 8-A).
   * Müvekkili yazılı olmayan öteki dosya evrakı eskisi gibi seçilir.
   */
  readonly clientIds?: readonly string[];
}

/**
 * Dosyanın gerçek evrakı: dosya evrakı (`CaseDocument`) ve bu dosyaya yüklenip büronun ONAYLADIĞI müvekkil belgesi. İncelenmemiş belgeyi
 * müvekkil silebilir, reddedilen belge dayanak değildir. Müvekkil belgesi yalnız kişinin görme kapsamındaki (K16) müvekkilinse listelenir. Sistemin kendi ürettiği çıktı da (`DocumentArtifact`) dayanak sayılmaz.
 * Callers: requireAdvanceEvidence(); BalanceLedgerOwnerService.list; ExpenseRequestService.getPaymentReversalOptions.
 */
export async function listAdvanceEvidence(db: Prisma.TransactionClient, { tenantId, caseId, userId, clientIds }: AdvanceEvidenceScope, id?: string): Promise<AdvanceEvidence[]> {
  const select = { id: true, title: true, createdAt: true } as const;
  const orderBy = [{ createdAt: 'desc' as const }, { id: 'asc' as const }];
  const only = id === undefined ? {} : { id };
  const evidence = (await db.caseDocument.findMany({ where: { ...only, caseId, isGenerated: false, case: { tenantId } }, select: { ...select, metadata: true }, orderBy }))
    .map(({ metadata, ...row }) => ({ row, receipt: readCaseReceipt(metadata) }))
    .filter(({ receipt }) => !receipt?.invalid); // soru 63-A: geçersiz işaretli dekont yeni işlemde yoktur
  // Soru 17 (B): mali izni olmayan müvekkilin dekontu, işlemin müvekkili olsa da yokmuş gibidir.
  const financeIds = evidence.some(({ receipt }) => receipt) ? await financeClientIds(db, tenantId, userId) : null;
  const documents = evidence
    .filter(({ receipt }) => !receipt || ((!clientIds || clientIds.includes(receipt.clientId)) && (!financeIds || financeIds.includes(receipt.clientId))))
    .map(({ row, receipt }) => (receipt ? { ...row, clientId: receipt.clientId } : row));
  const uploads = await db.portalDocument.findMany({ where: { ...only, caseId, tenantId, status: 'APPROVED' }, select: { ...select, clientId: true }, orderBy });
  const visible = new Set((uploads.length === 0 ? [] : await db.client.findMany({
    where: { id: { in: uploads.map((row) => row.clientId) }, tenantId, AND: [await clientObjectScope(db, tenantId, userId, caseId)] }, select: { id: true },
  })).map((client) => client.id));
  return [...documents, ...uploads.filter((row) => visible.has(row.clientId)).map(({ clientId: _clientId, ...row }) => row)];
}

/**
 * Seçilen kimlik bu dosyanın evrakı değilse aynı 400: yok, başka dosyanın / büronun ya da incelenmemiş olduğu ayırt edilmez.
 * Callers: BalanceLedgerOwnerService (talep + onay), ExpenseRequestService ödeme düzeltmesi (talep + onay).
 */
export async function requireAdvanceEvidence(db: Prisma.TransactionClient, scope: AdvanceEvidenceScope, id: unknown): Promise<AdvanceEvidence> {
  const chosen = typeof id === 'string' && id ? id : null;
  if (chosen) await lockCaseReceipts(db, scope.tenantId, scope.caseId); // talep kesinleşene kadar dekont geçersiz işaretlenemez
  const [found] = chosen ? await listAdvanceEvidence(db, scope, chosen) : [];
  if (!found) {
    throw new BadRequestException({
      code: 'ADVANCE_EVIDENCE_INVALID', message: 'Dayanak evrak bu dosyanın kayıtlı evrakları arasından seçilmelidir. Kayıt yapılmadı.',
    });
  }
  return found;
}

export interface NamedEvidenceChoice {
  readonly documentRef: unknown;
  /** Kişinin beyanı: belgede müvekkilin adı yazıyor mu? */
  readonly clientNamedInDocument?: boolean;
  readonly supportingDocumentRef?: unknown;
}

/**
 * Soru 12 (A): belgede müvekkilin adı yoksa belge tek başına yetmez; farklı bir ikinci evrak ister. Beyan verilmemişse kapalıdır.
 * Callers: AdvanceCorrectionService (mahsup ayrımı), BalanceLedgerOwnerService (ayrılmış müvekkilin hareketi); talep ve onay.
 */
export async function requireNamedEvidence(db: Prisma.TransactionClient, scope: AdvanceEvidenceScope, choice: NamedEvidenceChoice): Promise<{ document: AdvanceEvidence; supporting: AdvanceEvidence | null }> {
  const document = await requireAdvanceEvidence(db, scope, choice.documentRef);
  if (typeof choice.clientNamedInDocument !== 'boolean') {
    throw new BadRequestException({ code: 'ADVANCE_DOCUMENT_NAME_REVIEW_REQUIRED', message: 'Dayanak evrakta müvekkilin adının yazıp yazmadığını belirtin. Talep açılmadı.' });
  }
  if (choice.clientNamedInDocument) return { document, supporting: null };
  if (!choice.supportingDocumentRef || choice.supportingDocumentRef === document.id) {
    throw new BadRequestException({
      code: 'ADVANCE_SUPPORTING_EVIDENCE_REQUIRED',
      message: 'Belgede müvekkilin adı yazmıyorsa tek başına yetmez; ödemenin bu müvekkile ait olduğunu gösteren farklı bir ikinci evrak seçin. Talep açılmadı.',
    });
  }
  return { document, supporting: await requireAdvanceEvidence(db, scope, choice.supportingDocumentRef) };
}
