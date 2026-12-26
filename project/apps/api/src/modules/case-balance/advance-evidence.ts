import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { clientObjectScope } from '../client/client-object-scope';

/** Avans düzeltmesinin dayanağı olabilecek, bu dosyada kayıtlı evrak. Ekrana yalnız başlığı ve tarihi çıkar; dosya yolu çıkmaz. */
export interface AdvanceEvidence {
  readonly id: string;
  readonly title: string;
  readonly createdAt: Date;
}

export interface AdvanceEvidenceScope {
  readonly tenantId: string;
  readonly caseId: string;
  /** Evrakı gören / seçen kişi. Onay anında talep edendir. */
  readonly userId: string;
}

/**
 * Dosyanın gerçek evrakı: dosya evrakı (`CaseDocument`) ve bu dosyaya yüklenip büronun ONAYLADIĞI müvekkil belgesi. İncelenmemiş belgeyi
 * müvekkil silebilir, reddedilen belge dayanak değildir. Müvekkil belgesi yalnız kişinin görme kapsamındaki (K16) müvekkilinse listelenir. Sistemin kendi ürettiği çıktı da (`DocumentArtifact`) dayanak sayılmaz.
 * Callers: requireAdvanceEvidence(); BalanceLedgerOwnerService.list; ExpenseRequestService.getPaymentReversalOptions.
 */
export async function listAdvanceEvidence(db: Prisma.TransactionClient, { tenantId, caseId, userId }: AdvanceEvidenceScope, id?: string): Promise<AdvanceEvidence[]> {
  const select = { id: true, title: true, createdAt: true } as const;
  const orderBy = [{ createdAt: 'desc' as const }, { id: 'asc' as const }];
  const only = id === undefined ? {} : { id };
  const documents = await db.caseDocument.findMany({ where: { ...only, caseId, isGenerated: false, case: { tenantId } }, select, orderBy });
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
  const [found] = typeof id === 'string' && id ? await listAdvanceEvidence(db, scope, id) : [];
  if (!found) {
    throw new BadRequestException({
      code: 'ADVANCE_EVIDENCE_INVALID', message: 'Dayanak evrak bu dosyanın kayıtlı evrakları arasından seçilmelidir. Kayıt yapılmadı.',
    });
  }
  return found;
}
