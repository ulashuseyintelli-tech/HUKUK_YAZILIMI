import { stableJsonHash } from '../../permission-diagnostics/guided-edge/canonical-json';

/**
 * Taklit Prisma kullanan birim testleri için onay motoru: talebi tutar, `approve` kaydedilmiş işleyiciyi ikinci kişinin kararı gibi çağırır.
 * Onaycı kuralının kendisi gerçek HTTP + PostgreSQL testinde ölçülür (`manual-journal-approval`).
 */
export function fakeJournalApproval(tx: any) {
  const handlers: Record<string, (tx: any, req: any) => Promise<void>> = {};
  const create = jest.fn(async (input: any, _tx: any) => ({
    ...input, id: 'approval-1', status: 'PENDING_APPROVAL', savedIntent: JSON.parse(JSON.stringify(input.savedIntent)), payloadHash: stableJsonHash(input.savedIntent), approverUserId: 'user-2',
  }));
  return {
    officeApproval: { createPendingRequestInTransaction: create } as any,
    domainSync: { registerLedgerCorrectionHandler: (code: string, handler: any) => { handlers[code] = handler; } } as any,
    create,
    async approve(change: object = {}) {
      const req = { ...(await create.mock.results.at(-1)!.value), ...change };
      await handlers[req.actionCode](tx, req);
    },
  };
}

/** Dosyanın tek evrakı EV-1; satırların tarafı cc-1 → case-1 / client-1. */
export function withJournalEvidence(tx: any): void {
  tx.case = {
    ...tx.case,
    findFirst: jest.fn(async ({ where }: any) => (where.id === 'case-1' ? { id: 'case-1' } : null)),
    findMany: tx.case?.findMany ?? jest.fn(async () => [{ id: 'case-1', fileNumber: '2026/1' }]),
  };
  tx.caseClient ??= { findMany: jest.fn(async () => [{ id: 'cc-1', caseId: 'case-1', clientId: 'client-1' }]) };
  tx.client = { ...tx.client, findMany: tx.client?.findMany ?? jest.fn(async () => [{ id: 'client-1', displayName: 'Sentetik Müvekkil' }]) };
  tx.caseDocument = { findMany: jest.fn(async ({ where }: any) => (where.id === 'EV-1' && where.caseId === 'case-1' ? [{ id: 'EV-1', title: 'Sentetik dekont', createdAt: new Date('2026-06-30'), metadata: null }] : [])) };
  tx.portalDocument = { findMany: jest.fn(async () => []) };
}
