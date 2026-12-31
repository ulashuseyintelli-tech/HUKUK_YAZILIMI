import { Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { roleRefusal } from '../../common/f03-role-refusal';
import { turkeyToday } from '../../common/turkey-calendar';
import { readActiveAllocationHoldSummary } from '../collection/collection-allocation-hold';
import { hasPendingCollectionVoid, PENDING_VOID_REASON } from '../collection/collection-pending-void';
import type { CaseBalanceService } from '../interest-engine/orchestration/case-balance.service';
import { caseAllocationVerified } from '../interest-engine/orchestration/collection-split-check';
import { debtUnavailableReason, readCaseDebt, UNVERIFIED_SPLIT_REASON } from '../report/report-interest';
import { caseRecoveryHidden } from '../work-scope-permission/case-recovery-scope';
import { CLIENT_FINANCE_HIDDEN_NOTICE } from '../work-scope-permission/client-finance-scope';
import type { ComputedMetrics } from './rule-engine';

/** Kural motorunun borç ölçüleri; olgu deposundaki `case.total_debt_amount` / `case.collected_amount` kayıtları karar vermez. */
export type CaseDebtMetrics = Pick<ComputedMetrics, 'totalDebtAmount' | 'collectedAmount' | 'remainingDebt' | 'collectionRate'>;
export interface CaseDebtReading {
  /** Boş: borç bilinmiyor; borca dayanan hiçbir kural karar üretmez. */
  readonly metrics: CaseDebtMetrics;
  readonly unavailableReason?: string;
}

const logger = new Logger('CaseDebtMetrics');
const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;
const unavailable = (reason: string): CaseDebtReading => ({ metrics: {}, unavailableReason: `Borca bağlı öneri üretilmedi. ${reason}` });

/**
 * Borç hesap motorundan, kapanış kontrolüyle (CollectionService.checkCaseCompletion) aynı kurallarla okunur: hesap durduysa,
 * tahsilat ayrımı doğrulanamıyorsa ya da mahsubu yahut iptali bekleyen tahsilat varsa ölçü yerine neden döner. İzin sorusu her okumadan önce
 * sorulur: izinsiz kişinin yanıtı tahsilat olsun olmasın aynıdır (soru 61-A).
 *
 * <remarks>Çağrıldığı yerler: PolicyEngineController.getNextActions() → GET /policy-engine/cases/:caseId/next-actions</remarks>
 */
export async function readCaseDebtMetrics(
  db: Prisma.TransactionClient,
  balances: CaseBalanceService | undefined,
  { tenantId, caseId, actorUserId }: { tenantId: string; caseId: string; actorUserId: string | undefined },
): Promise<CaseDebtReading> {
  try {
    if (await caseRecoveryHidden(db, tenantId, actorUserId, caseId)) return unavailable(CLIENT_FINANCE_HIDDEN_NOTICE);
  } catch (error) {
    return unavailable(readFailure(caseId, error));
  }
  const reading = await readComputedCaseDebt(db, balances, { tenantId, caseId });
  return reading.unavailableReason ? unavailable(reading.unavailableReason) : reading;
}

/** Okuma hatası neden metnine çevrilir; ayrıntı yalnız günlüktedir. */
const readFailure = (caseId: string, error: unknown): string => {
  if (roleRefusal(error)) return 'Kalan borç hesabı bu kullanım kipinde kapalı.';
  logger.error(`Borç ölçüsü okunamadı (dosya ${caseId})`, error instanceof Error ? error.stack : String(error));
  return 'Kalan borç şu anda hesaplanamadı.';
};

/**
 * Dosyanın hesaplanmış borcu ya da neden hesaplanamadığı. İzin sorusu SORULMAZ: çağıran, mali izni ayrıca denetler ya da sonucu kişiye göstermez.
 * Hesaplanamayan borç yerine asıl alacak ya da sıfır dönmez (S30-A).
 *
 * <remarks>Çağrıldığı yerler: readCaseDebtMetrics(); RiskService.analyzeCase(); AutomationService.updateRiskScores(); AiService.getPrediction()</remarks>
 */
export async function readComputedCaseDebt(
  db: Prisma.TransactionClient,
  balances: CaseBalanceService | undefined,
  { tenantId, caseId }: { tenantId: string; caseId: string },
): Promise<CaseDebtReading> {
  const unavailable = (reason: string): CaseDebtReading => ({ metrics: {}, unavailableReason: reason });
  try {
    const record = await db.case.findFirst({ where: { id: caseId, tenantId }, select: { currency: true } });
    const { interest, others } = await readCaseDebt(balances, tenantId, caseId, record?.currency || 'TRY', turkeyToday());
    const reason = debtUnavailableReason(interest);
    if (reason) return unavailable(reason);
    if (!(await caseAllocationVerified(db, balances, { tenantId, caseId }))) return unavailable(UNVERIFIED_SPLIT_REASON);
    if ((await readActiveAllocationHoldSummary(db, tenantId, caseId)).count > 0) {
      return unavailable('Dosyada mahsubu bekleyen tahsilat var; bu tahsilat borçtan düşülmedi.');
    }
    if (await hasPendingCollectionVoid(db, tenantId, caseId)) return unavailable(PENDING_VOID_REASON);
    const unknown = others.find((row) => row.remainingDebt === null);
    if (unknown) return unavailable(unknown.reason ?? `${unknown.currency} borcu hesaplanamadı.`);
    const totals = interest.available ? interest.totals : undefined;
    const total = totals?.totalClaim ?? null;
    const remaining = totals?.remainingDebt ?? null;
    if (total === null || remaining === null) return unavailable('Kalan borç hesaplanamadı.');
    const collected = round2(total - remaining);
    // Oran bütün dosyanındır: başka para biriminde borç sürerken dosya parasındaki oran kapatma nedeni olamaz
    const settledElsewhere = others.every((row) => row.remainingDebt === 0);
    return {
      metrics: {
        totalDebtAmount: total, collectedAmount: collected, remainingDebt: remaining,
        ...(total > 0 && settledElsewhere ? { collectionRate: remaining <= 0 ? 100 : (collected / total) * 100 } : {}),
      },
    };
  } catch (error) {
    // Borç okunamadı diye öteki öneriler düşmez; neden yazılır
    return unavailable(readFailure(caseId, error));
  }
}
