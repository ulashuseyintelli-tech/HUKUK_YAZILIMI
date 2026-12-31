import { Prisma, type Tebligat } from "@prisma/client";
import { limited } from "@/common/f03-boundary";
import { DELIVERY_STATUSES, writesDebtorCard } from "../debtor/service-status-history";
import { isServed, legalServiceDayOf, NOT_CALCULATED, noticeTerm, withheldTermOf } from "../debtor/service-term";
import type { LegalPeriodCalculationService } from "../legal-deadline/legal-period-calculation.service";
import { TK_32_DECLARED } from "../legal-deadline/service-occurrence-deadline-rule";
import { CALCULATION_VERSION, type ServiceOccurrenceDeadlineCalculationService } from "../legal-deadline/service-occurrence-deadline-calculation.service";
import { warnTasksOfServiceDate } from "../task/service-date-warning";
import { closeTk212ReviewTask, openTk212ReviewTask } from "./tk212-review-task";

export interface TermServices { periods?: LegalPeriodCalculationService; deadlines?: ServiceOccurrenceDeadlineCalculationService }

/** Yazımdan önceki geçerli tebliğ günü ve yazan kişi; verilirse bağlı görevler uyarılır (S35-A). */
export interface TermChange { previousDay: string | null; actorUserId: string }

/**
 * Evrakın süreye esas alınan tebliğ günü ve süreyi durduran neden; gün kullanılamıyorsa null.
 *
 * <remarks>Çağrıldığı yerler: refreshingDebtorTerms, TebligatService.update.</remarks>
 */
export async function usableServiceDay(tx: Prisma.TransactionClient, tenantId: string, row: Tebligat): Promise<{ reason?: string; day: string | null }> {
  const withheld = await withheldTermOf(tx, tenantId, row);
  const day = withheld ? withheld.serviceDay : legalServiceDayOf(row);
  return { reason: withheld?.reason, day: day?.toISOString().slice(0, 10) ?? null };
}

/**
 * Evrakın dayanağı posta sonucu ya da tarih düzeltmesi dışında bir kayıtla değişti (gönderim günü, adresin TK 21/2 kararı, borçlunun türü): kayıtlı süre ve
 * görev aynı işlemde ekrandaki süreyle eşitlenir (owner kararı 27.12.2026, soru 71). İnceleme gerekiyorsa kayıtlı süre geri çekilir ve görev
 * açılır; süre yeniden belli olduysa evrakın geçerli olgusundan yazılır ve görev kapanır. Evrak ile borçlu kartı değişmez: sonuç karta günsüz
 * yazılmışsa kart hâlâ incelemededir, görev avukat günü gerekçeyle karta geçirene kadar açık kalır. Tebliğ günü düşerse ya da geri
 * gelirse bağlı görevlerin uyarısı da burada yazılır ve kaldırılır; vade taşınmaz.
 * Çağrıldığı yerler: TebligatService.update (gönderim günü), refreshingDebtorTerms.
 */
export async function refreshServiceTerm(
  tx: Prisma.TransactionClient,
  services: TermServices,
  tenantId: string,
  row: Tebligat,
  change?: TermChange,
): Promise<void> {
  if (!isServed(row)) return;
  const term = (await noticeTerm(tx, services.periods, tenantId, row))!;
  if (change) {
    await warnTasksOfServiceDate(tx, { tenantId, caseId: row.caseId, caseDebtorId: row.caseDebtorId, tebligatId: row.id, from: change.previousDay, to: term.serviceDay, actorUserId: change.actorUserId });
  }
  if (term.status === "REVIEW") {
    await services.deadlines?.supersedeInTransaction(tx, tenantId, row.id);
    return openTk212ReviewTask(tx, { tenantId, caseId: row.caseId, tebligatId: row.id, kind: "TERM", description: term.text });
  }
  const card = row.caseDebtorId && writesDebtorCard(row)
    ? await tx.caseDebtor.findFirst({ where: { id: row.caseDebtorId, case: { tenantId } }, select: { serviceStatus: true, deliveredAt: true } })
    : null;
  if (card && !card.deliveredAt && DELIVERY_STATUSES.includes(card.serviceStatus ?? "")) {
    const description = `${NOT_CALCULATED} Evrakta tebliğ günü belli, borçlu kartında yazılı değil. Evrakta "Tebliğ tarihini düzelt" düğmesine basıp gerekçeyle kaydedin; kart da güncellenir.`;
    await openTk212ReviewTask(tx, { tenantId, caseId: row.caseId, tebligatId: row.id, kind: "TERM", description });
  } else await closeTk212ReviewTask(tx, tenantId, row.id);
  const objectionDays = term.status === "OK" ? (await services.periods?.termFor(tenantId, row.caseId, new Date(term.serviceDay!), tx))?.objectionDays : null;
  const latest = await tx.serviceOccurrence.findFirst({ where: { tenantId, sourceTebligatId: row.id }, orderBy: { recordedAt: "desc" } });
  if (!objectionDays || latest?.status !== "ACTIVE" || !(latest.serviceRegimeCode || latest.sourceCode === TK_32_DECLARED) || !latest.addressTypeAtOccurrence) return;
  await services.deadlines?.calculateInTransaction(tx, { tenantId, serviceOccurrenceId: latest.id, calculationVersion: CALCULATION_VERSION, objectionPeriodDays: objectionDays }, row.id);
}

/**
 * Borçlunun tebliğ edilmiş evraklarının süresini etkileyebilen yazım (adres kararı, borçlu türü): yazımdan önceki ve sonraki inceleme nedeni
 * karşılaştırılır, yalnız nedeni değişen evrakın kayıtlı süresi ve görevi yenilenir. Evrak satırları önce kilitlenir; posta sonucu ve
 * düzeltme de aynı sırayı izler.
 * Çağrıldığı yerler: AddressService.decideEligibility, DebtorService.update (tür değişikliği).
 */
export async function refreshingDebtorTerms<T>(
  tx: Prisma.TransactionClient, services: TermServices, tenantId: string, debtorId: string, write: () => Promise<T>, actorUserId?: string,
): Promise<T> {
  if (limited || !services.deadlines) return write();
  const where = {
    tenantId, status: { in: ["TESLIM_EDILDI", "TEBLIG_EDILMIS_SAYILDI", "MUHTARLIGA_BIRAKILDI"] },
    OR: [{ caseDebtor: { debtorId } }, { caseDebtorId: null, case: { debtors: { some: { debtorId } } } }],
  } satisfies Prisma.TebligatWhereInput;
  const ids = (await tx.tebligat.findMany({ where, select: { id: true }, orderBy: { id: "asc" } })).map((row) => row.id);
  if (!ids.length) return write();
  await tx.$queryRaw`SELECT "id" FROM "Tebligat" WHERE "id" IN (${Prisma.join(ids)}) ORDER BY "id" FOR NO KEY UPDATE`;
  const rows = (await tx.tebligat.findMany({ where: { tenantId, id: { in: ids } } })).filter(isServed);
  const states = async () => {
    const found: Array<{ reason?: string; day: string | null }> = [];
    for (const row of rows) found.push(await usableServiceDay(tx, tenantId, row));
    return found;
  };
  const before = await states();
  const result = await write();
  const after = await states();
  for (const [index, row] of rows.entries()) {
    if (before[index].reason !== after[index].reason) await refreshServiceTerm(tx, services, tenantId, row, actorUserId ? { previousDay: before[index].day, actorUserId } : undefined);
  }
  return result;
}
