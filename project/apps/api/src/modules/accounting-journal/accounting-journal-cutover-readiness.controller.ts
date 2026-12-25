import { Controller, Get, Optional, Query, UseGuards } from '@nestjs/common';
import { F03JournalReportGuard } from '../../common/f03-read.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { PrismaService } from '../../prisma/prisma.service';
import { AdminGuard } from '../auth/guards/admin.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CaseViewScopeService, requireCaseViewScope } from '../case/case-view-scope.service';
import { assertJournalReportExpensesVisible } from '../client-settlement/expense-visibility';
import { assertJournalReportFilterScope, withVisibleSignoffRows } from './accounting-journal-case-scope';
import { AccountingJournalCutoverReadinessService } from './accounting-journal-cutover-readiness.service';
import type {
  AccountingJournalCutoverReadinessFilters,
  AccountingJournalCutoverReadinessReport,
} from './accounting-journal-cutover-readiness.types';
import { assertKnownFilters, dateQuery, queryString, type QueryValue } from './journal-report-query';

interface AccountingJournalCutoverReadinessQuery {
  tenantId?: QueryValue;
  currency?: QueryValue;
  caseId?: QueryValue;
  postedFrom?: QueryValue;
  postedTo?: QueryValue;
}

const FILTERS = ['currency', 'caseId', 'postedFrom', 'postedTo'] as const;

@Controller('accounting-journal')
@UseGuards(JwtAuthGuard)
export class AccountingJournalCutoverReadinessController {
  constructor(
    private readonly readiness: AccountingJournalCutoverReadinessService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
    @Optional() private readonly prisma?: PrismaService,
  ) {}

  /// <remarks>
  /// Cagrildigi yerler:
  /// - HTTP GET /accounting-journal/cutover-readiness (admin-only read-only Primary SoT cutover gate).
  /// - AccountingJournalCutoverReadinessService.getCutoverReadiness() -> Trial Balance + Legal Shadow Compare evidence aggregation.
  /// </remarks>
  @Get('cutover-readiness')
  @UseGuards(AdminGuard, F03JournalReportGuard)
  async getCutoverReadiness(
    @CurrentUser('tenantId') tenantId: string,
    @Query() query: AccountingJournalCutoverReadinessQuery = {},
    @CurrentUser('id') actorUserId?: string,
  ): Promise<AccountingJournalCutoverReadinessReport> {
    const filters = buildCutoverReadinessFilters(tenantId, query);
    const scope = requireCaseViewScope(this.caseViewScope);
    await assertJournalReportFilterScope(scope, actorUserId, filters);
    await assertJournalReportExpensesVisible(this.prisma, this.caseViewScope, actorUserId, filters);
    return withVisibleSignoffRows(scope, tenantId, actorUserId, await this.readiness.getCutoverReadiness(filters));
  }
}

function buildCutoverReadinessFilters(
  tenantId: string,
  query: AccountingJournalCutoverReadinessQuery,
): AccountingJournalCutoverReadinessFilters {
  // `tenantId` kabul edilir ama kullanılmaz: büro her zaman oturumdan gelir.
  assertKnownFilters(query, ['tenantId'], FILTERS);
  const currency = queryString('currency', query.currency);
  const caseId = queryString('caseId', query.caseId);
  const postedFrom = dateQuery('postedFrom', query.postedFrom);
  const postedTo = dateQuery('postedTo', query.postedTo);

  return {
    tenantId,
    ...(currency ? { currency } : {}),
    ...(caseId ? { caseId } : {}),
    ...(postedFrom ? { postedFrom } : {}),
    ...(postedTo ? { postedTo } : {}),
  };
}
