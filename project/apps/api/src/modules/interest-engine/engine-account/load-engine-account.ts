import type { PrismaService } from '../../../prisma/prisma.service';
import { etiket } from '../../case/case-calculation-summary.principal-legacy';
import type { CaseBalanceResult } from '../orchestration/case-balance.service';
import { buildEngineAccount, rateIdsOf, type EngineAccount } from './engine-account';

/** Motor bakiyesinin dökümünü alacak adları ve oran satırlarının kendi kaynağıyla kurar. Salt okuma. */
export async function loadEngineAccount(
  prisma: Pick<PrismaService, 'claimItem' | 'rateSchedule'>,
  { tenantId, caseId, balance }: { tenantId: string; caseId: string; balance: CaseBalanceResult },
): Promise<EngineAccount> {
  const rateIds = [
    ...new Set(balance.currencyResults.flatMap((row) => row.result?.segments.flatMap(rateIdsOf) ?? [])),
  ].filter((id) => id && id !== 'FIXED');
  const items = await prisma.claimItem.findMany({
    where: { caseId, tenantId },
    select: { id: true, itemType: true, description: true, attorneyFeeBasis: true, interestAccrualStatus: true },
  });
  // rate_schedule.tenantId büro (Office) kimliğidir; kiracı sınırı ilişki üzerinden kurulur
  const rates = rateIds.length === 0
    ? []
    : await prisma.rateSchedule.findMany({ where: { id: { in: rateIds }, tenant: { tenantId } }, select: { id: true, source: true, sourceRef: true, sourceUrl: true, gazetteDate: true, gazetteNumber: true, verifiedAt: true } });
  return buildEngineAccount({
    balance,
    itemLabels: new Map(items.map((item) => [item.id, etiket(item)])),
    accrualStatuses: new Map(items.map((item) => [item.id, item.interestAccrualStatus])),
    rateRows: new Map(rates.map((rate) => [rate.id, rate])),
  });
}
