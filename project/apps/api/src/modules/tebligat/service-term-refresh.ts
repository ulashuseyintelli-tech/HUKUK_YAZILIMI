import type { Prisma, Tebligat } from "@prisma/client";
import { isServed, noticeTerm } from "../debtor/service-term";
import type { LegalPeriodCalculationService } from "../legal-deadline/legal-period-calculation.service";
import { TK_32_DECLARED } from "../legal-deadline/service-occurrence-deadline-rule";
import { CALCULATION_VERSION, type ServiceOccurrenceDeadlineCalculationService } from "../legal-deadline/service-occurrence-deadline-calculation.service";
import { closeTk212ReviewTask, openTk212ReviewTask } from "./tk212-review-task";

/**
 * Evrakın dayanağı posta sonucu ya da tarih düzeltmesi dışında bir kayıtla değişti (gönderim günü, adresin TK 21/2 kararı): kayıtlı süre ve
 * görev aynı işlemde ekrandaki süreyle eşitlenir (owner kararı 27.12.2026, soru 71). İnceleme gerekiyorsa kayıtlı süre geri çekilir ve görev
 * açılır; süre yeniden belli olduysa evrakın geçerli olgusundan yazılır ve görev kapanır. Evrak ile borçlu kartı değişmez.
 * Çağrıldığı yer: TebligatService.update (gönderim günü).
 */
export async function refreshServiceTerm(
  tx: Prisma.TransactionClient,
  services: { periods?: LegalPeriodCalculationService; deadlines?: ServiceOccurrenceDeadlineCalculationService },
  tenantId: string,
  row: Tebligat,
): Promise<void> {
  if (!isServed(row)) return;
  const term = (await noticeTerm(tx, services.periods, tenantId, row))!;
  if (term.status === "REVIEW") {
    await services.deadlines?.supersedeInTransaction(tx, tenantId, row.id);
    return openTk212ReviewTask(tx, { tenantId, caseId: row.caseId, tebligatId: row.id, kind: "TERM", description: term.text });
  }
  await closeTk212ReviewTask(tx, tenantId, row.id);
  const objectionDays = term.status === "OK" ? (await services.periods?.termFor(tenantId, row.caseId, new Date(term.serviceDay!)))?.objectionDays : null;
  const latest = await tx.serviceOccurrence.findFirst({ where: { tenantId, sourceTebligatId: row.id }, orderBy: { recordedAt: "desc" } });
  if (!objectionDays || latest?.status !== "ACTIVE" || !(latest.serviceRegimeCode || latest.sourceCode === TK_32_DECLARED) || !latest.addressTypeAtOccurrence) return;
  await services.deadlines?.calculateInTransaction(tx, { tenantId, serviceOccurrenceId: latest.id, calculationVersion: CALCULATION_VERSION, objectionPeriodDays: objectionDays }, row.id);
}
