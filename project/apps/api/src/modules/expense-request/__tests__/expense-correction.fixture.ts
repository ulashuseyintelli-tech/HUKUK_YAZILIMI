import { Prisma, PrismaClient } from '@prisma/client';
import { stableJsonHash } from '../../permission-diagnostics/guided-edge/canonical-json';
import type { ExpenseRequestService } from '../expense-request.service';

/**
 * Ödeme düzeltmesinin ORTAK test düzeneği. Owner kararı 27.12.2026 (soru 80): avans yetse de düzeltme belge ve ikinci kişinin onayıyla
 * yazılır; tek kişilik uç kalmadı. Bu dosya onaylanan düzeltmenin ÜRÜN yolunu (`applyApprovedPaymentCorrection`: aynı kilitler, yetki,
 * belge ve değişmezlik denetimleri) onay motoru kurmadan yürütür; motorun kendisi `expense-payment-correction-approval` testlerindedir.
 */
export interface CorrectionTarget {
  tenantId: string;
  requestId: string;
  paymentId: string;
  actorId: string;
  reason?: string;
}

const APPROVER = 'sentetik-ikinci-kisi';
const ISOLATION = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted };

/** Talebi kurar (belge + niyet); dönen işlev onay anını yürütür ve yazılan ters kaydı döner. Yarış testleri ikisini ayırır. */
export async function prepareApprovedCorrection(db: PrismaClient, service: ExpenseRequestService, target: CorrectionTarget) {
  const { tenantId, requestId, paymentId, actorId, reason = 'Sentetik düzeltme gerekçesi' } = target;
  const { caseId } = await db.expenseRequest.findUniqueOrThrow({ where: { id: requestId } });
  const documentId = (await db.caseDocument.create({ data: { caseId, documentType: 'OTHER', title: 'Sentetik dekont' } })).id;
  const inner = service as any;
  const savedIntent = await db.$transaction(async (tx) => {
    const locked = await inner.lockReversalTarget(tx, tenantId, requestId, paymentId, actorId);
    return inner.paymentCorrectionIntent(tx, tenantId, locked, locked.impact, { reason, documentId }, actorId);
  }, ISOLATION);
  const request = {
    id: `sentetik-onay-${paymentId}`, tenantId, targetRef: paymentId, requesterUserId: actorId, approverUserId: APPROVER,
    savedIntent, payloadHash: stableJsonHash(savedIntent),
  };
  return async (runner: ExpenseRequestService = service, client: PrismaClient = db) => {
    const prisma = ((runner as any).prisma ?? client) as PrismaClient;
    await prisma.$transaction((tx) => runner.applyApprovedPaymentCorrection(tx, request as never), ISOLATION);
    return db.expensePaymentReversal.findFirstOrThrow({ where: { tenantId, expensePaymentId: paymentId, kind: 'REVERSAL' } });
  };
}

/** Belgeli ve onaylı düzeltmeyi baştan sona yürütür; yazılan ters kaydı döner. */
export async function correctExpensePayment(db: PrismaClient, service: ExpenseRequestService, target: CorrectionTarget) {
  return (await prepareApprovedCorrection(db, service, target))();
}
