import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

/** Avans düzeltmesinin dayanağı olabilecek, bu dosyada kayıtlı evrak. Ekrana yalnız başlığı ve tarihi çıkar; dosya yolu çıkmaz. */
export interface AdvanceEvidence {
  readonly id: string;
  readonly title: string;
  readonly createdAt: Date;
}

/**
 * Dosyanın gerçek evrakı: dosya evrakı (`CaseDocument`) ve bu dosyaya yüklenip büronun ONAYLADIĞI müvekkil belgesi. İncelenmemiş belgeyi
 * müvekkil silebilir, reddedilen belge dayanak değildir. Sistemin kendi ürettiği çıktı da (`DocumentArtifact`) dayanak sayılmaz.
 * Callers: requireAdvanceEvidence(); BalanceLedgerOwnerService.list; ExpenseRequestService.getPaymentReversalOptions.
 */
export async function listAdvanceEvidence(db: Prisma.TransactionClient, tenantId: string, caseId: string, id?: string): Promise<AdvanceEvidence[]> {
  const select = { id: true, title: true, createdAt: true } as const;
  const orderBy = [{ createdAt: 'desc' as const }, { id: 'asc' as const }];
  const only = id === undefined ? {} : { id };
  const documents = await db.caseDocument.findMany({ where: { ...only, caseId, isGenerated: false, case: { tenantId } }, select, orderBy });
  const uploads = await db.portalDocument.findMany({ where: { ...only, caseId, tenantId, status: 'APPROVED' }, select, orderBy });
  return [...documents, ...uploads];
}

/**
 * Seçilen kimlik bu dosyanın evrakı değilse aynı 400: yok, başka dosyanın / büronun ya da incelenmemiş olduğu ayırt edilmez.
 * Callers: BalanceLedgerOwnerService (talep + onay), ExpenseRequestService ödeme düzeltmesi (talep + onay).
 */
export async function requireAdvanceEvidence(db: Prisma.TransactionClient, tenantId: string, caseId: string, id: unknown): Promise<AdvanceEvidence> {
  const [found] = typeof id === 'string' && id ? await listAdvanceEvidence(db, tenantId, caseId, id) : [];
  if (!found) {
    throw new BadRequestException({
      code: 'ADVANCE_EVIDENCE_INVALID', message: 'Dayanak evrak bu dosyanın kayıtlı evrakları arasından seçilmelidir. Kayıt yapılmadı.',
    });
  }
  return found;
}
