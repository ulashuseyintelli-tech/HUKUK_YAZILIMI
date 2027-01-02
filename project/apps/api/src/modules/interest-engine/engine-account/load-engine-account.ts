import type { PrismaService } from '../../../prisma/prisma.service';
import { etiket } from '../../case/case-calculation-summary.principal-legacy';
import type { CaseBalanceResult } from '../orchestration/case-balance.service';
import type { Segment } from '../types/domain.types';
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

/**
 * Bütün faiz dönemleri resmî kaynaktan doğrulanmış oran satırına mı dayanıyor? Yalnız ekrandaki "doğrulanmamış oran" uyarısını
 * belirler; belge ve rapor kapısı (`interestAmountsVerified`, soru 56-A) bundan bağımsızdır. Kuşkuda false: dönem yok, satır
 * bulunamadı, oran alacağa elle yazılmış ya da takip öncesi faiz kayıttan gelmiş.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - CaseService.getLegacyCalculationSummary() → GET /cases/:id/calculation-summary (Hesap Özeti)
 * - ReportService.getCaseDebtReport() → GET /reports/case-debt/:caseId (kapak hesabı ekranı)
 * </remarks>
 */
export async function interestRatesVerified(
  prisma: Pick<PrismaService, 'rateSchedule'>,
  tenantId: string,
  segments: readonly Segment[],
): Promise<boolean> {
  const ids = [...new Set(segments.flatMap(rateIdsOf))];
  if (ids.length === 0 || ids.some((id) => !id || id === 'FIXED') || segments.some((segment) => segment.component === 'RECORDED_INTEREST')) return false;
  const rows = await prisma.rateSchedule.findMany({ where: { id: { in: ids }, tenant: { tenantId } }, select: { id: true, verifiedAt: true } });
  const verified = new Set(rows.filter((row) => row.verifiedAt).map((row) => row.id));
  return ids.every((id) => verified.has(id));
}
