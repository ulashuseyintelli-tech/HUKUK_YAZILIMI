import { Prisma, PrismaClient, TriggerType, WorkflowStage } from '@prisma/client';
import { lockCaseOrderForChange } from '@/common/case-task-order';

/**
 * YR-3: itiraz durumu denetlenmeden dosya kesinleşme / haciz aşamasına geçirilmez. Sürenin dolması itiraz edilmediğini
 * göstermez; otomatik işler aşama yazmak yerine dosyada görünen bir uyarı bırakır. Denetimi kimin, hangi belgeyle
 * yapacağı kararlaştırılana kadar aşamayı açan bir yol YOKTUR. Talimat tercihi (26.12.2026), kesin onay ayrıca alınacak.
 */
export const OBJECTION_REVIEW_REQUIRED = 'İtiraz denetimi gerekli';
export const OBJECTION_REVIEW_STAGE_MESSAGE = 'İtiraz durumu denetlenmeden dosya kesinleşme aşamasına geçirilemez.';

const STAGES_NEEDING_REVIEW: ReadonlySet<string> = new Set([WorkflowStage.ENFORCEMENT, 'ENFORCEMENT_REQUESTED']);
export const needsObjectionReview = (stage: string | null | undefined): boolean => Boolean(stage && STAGES_NEEDING_REVIEW.has(stage));

/**
 * Uyarıyı bir kez yazar. `since` (dolan süre ya da son dosya hareketi) sonrasında uyarı zaten varsa yenisi yazılmaz.
 * Karar kaydı `withDecision` ile yazılır; olay kuralı kendi karar kaydını taşıdığı için istemez.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - SchedulerService.processExpiredPaymentOrder()
 * - WorkflowEngine.executeRule() / applyEventRule()
 * - AutomationService.processPendingCases()
 * </remarks>
 */
export async function recordObjectionReviewInTx(
  tx: Prisma.TransactionClient,
  params: { caseId: string; since: Date; trigger: string; withDecision: boolean },
): Promise<boolean> {
  const { caseId, since, trigger, withDecision } = params;
  await lockCaseOrderForChange(tx, [caseId]);
  await tx.$queryRaw`SELECT id FROM "Case" WHERE id = ${caseId} FOR UPDATE`;
  const written = await tx.caseLifecycle.findFirst({
    where: { caseId, action: OBJECTION_REVIEW_REQUIRED, createdAt: { gte: since } },
    select: { id: true },
  });
  if (written) return false;

  const { workflowStage } = await tx.case.findUniqueOrThrow({ where: { id: caseId }, select: { workflowStage: true } });
  const objection = await tx.caseLifecycle.findFirst({ where: { caseId, stage: WorkflowStage.OBJECTION }, select: { id: true } });
  const description = `${trigger} Dosyada ${objection ? 'itiraz kaydı var' : 'itiraz kaydı yok; bu, itiraz edilmediğini göstermez'}. İtiraz durumunu avukat denetlemelidir; aşama değiştirilmedi.`;
  await tx.caseLifecycle.create({
    data: { caseId, stage: workflowStage, action: OBJECTION_REVIEW_REQUIRED, description, triggeredBy: TriggerType.AUTO },
  });
  if (withDecision) {
    await tx.decisionLog.create({
      data: { caseId, decisionType: 'NEXT_ACTION', decision: OBJECTION_REVIEW_REQUIRED, reasoning: description, isAutomatic: true, executedAt: new Date() },
    });
  }
  return true;
}

export const recordObjectionReview = (
  prisma: Pick<PrismaClient, '$transaction'>,
  params: { caseId: string; since: Date; trigger: string },
): Promise<boolean> => prisma.$transaction((tx) => recordObjectionReviewInTx(tx, { ...params, withDecision: true }), { maxWait: 10_000, timeout: 10_000 });
