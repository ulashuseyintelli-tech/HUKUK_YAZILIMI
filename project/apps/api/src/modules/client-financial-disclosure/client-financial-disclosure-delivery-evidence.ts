import type { Prisma } from '@prisma/client';
import {
  CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ACTIONS,
  CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ENTITY,
  isClientFinancialDisclosureApprovedDispatchReceipt,
} from './client-financial-disclosure-publication.contract';

export type DisclosureDeliveryEvidence = 'NONE' | 'REJECTED' | 'ACCEPTED' | 'UNKNOWN';

export interface DisclosureDeliveryEvidenceVersion {
  readonly id: string;
  readonly tenantId: string;
  readonly disclosureId: string;
  readonly version: number;
  readonly status: string;
  readonly sendRequestedAt: Date | null;
  readonly providerMessageId: string | null;
  readonly providerAcceptedAt: Date | null;
  readonly sendFailureCode: string | null;
  readonly publishedAt: Date | null;
}

/** Same attempt-bound evidence is used by command gates and curated office capabilities. */
export async function loadDisclosureDeliveryEvidence(
  db: Pick<Prisma.TransactionClient, 'auditLog'>,
  versions: readonly DisclosureDeliveryEvidenceVersion[],
  configuredProvider?: string,
): Promise<Map<string, DisclosureDeliveryEvidence>> {
  const claimed = versions.filter((v) => v.sendRequestedAt != null && v.publishedAt == null);
  const audits = claimed.length === 0 ? [] : await db.auditLog.findMany({
    where: {
      OR: claimed.map((v) => ({ tenantId: v.tenantId, entityId: v.id })),
      entityType: CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ENTITY,
      action: { in: [CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ACTIONS.SENT, CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ACTIONS.SEND_FAILED] },
      actorType: 'SYSTEM',
      decisionResult: 'ALLOWED',
    },
    select: { tenantId: true, entityId: true, action: true, metadata: true },
  });
  return new Map(versions.map((v): [string, DisclosureDeliveryEvidence] => {
    if (v.publishedAt != null) return [v.id, 'NONE'];
    const hasReceipt = v.providerMessageId != null || v.providerAcceptedAt != null;
    if (v.sendRequestedAt == null) {
      return [v.id, hasReceipt || v.sendFailureCode != null || v.status === 'SEND_FAILED' ? 'UNKNOWN' : 'NONE'];
    }
    // Provider and outcome are claims to verify, never filters on the attempt.
    const requestedAt = v.sendRequestedAt.toISOString();
    const matching = audits.filter((a) => {
      const m = a.metadata;
      if (!m || typeof m !== 'object' || Array.isArray(m)) return false;
      return a.tenantId === v.tenantId && a.entityId === v.id &&
        m.disclosureId === v.disclosureId && m.version === v.version &&
        m.sendRequestedAt === requestedAt;
    });
    if (!matching.length) return [v.id, 'UNKNOWN'];
    const provider = configuredProvider === undefined
      ? (matching[0].metadata as Prisma.JsonObject).provider
      : configuredProvider;
    if (!matching.every((a) => isClientFinancialDisclosureApprovedDispatchReceipt(
      provider, (a.metadata as Prisma.JsonObject).provider,
    ))) return [v.id, 'UNKNOWN'];
    if (hasReceipt) {
      const accepted = v.status === 'SEND_PENDING' && v.sendFailureCode == null &&
        typeof v.providerMessageId === 'string' && v.providerMessageId.trim().length > 0 &&
        v.providerAcceptedAt instanceof Date && matching.every((a) => {
          const m = a.metadata as Prisma.JsonObject;
          return a.action === CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ACTIONS.SENT &&
            m.failureCode == null && (m.deliveryOutcome === undefined || m.deliveryOutcome === 'ACCEPTED') &&
            m.providerMessageId === v.providerMessageId &&
            m.providerAcceptedAt === v.providerAcceptedAt!.toISOString();
        });
      return [v.id, accepted ? 'ACCEPTED' : 'UNKNOWN'];
    }
    const rejected = v.status === 'SEND_FAILED' && v.sendFailureCode != null &&
      v.sendFailureCode.trim().length > 0 && matching.every((a) => {
        const m = a.metadata as Prisma.JsonObject;
        return a.action === CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ACTIONS.SEND_FAILED &&
          m.providerMessageId == null && m.providerAcceptedAt == null &&
          m.deliveryOutcome === 'REJECTED' && m.failureCode === v.sendFailureCode;
      });
    return [v.id, rejected ? 'REJECTED' : 'UNKNOWN'];
  }));
}
