import { Controller, Get, Optional, Query, UseGuards } from '@nestjs/common';
import { F03JournalReportGuard } from '../../common/f03-read.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { PrismaService } from '../../prisma/prisma.service';
import { AdminGuard } from '../auth/guards/admin.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CaseViewScopeService, requireCaseViewScope } from '../case/case-view-scope.service';
import { assertJournalReportExpensesVisible } from '../client-settlement/expense-visibility';
import { assertJournalReportFilterScope } from './accounting-journal-case-scope';
import { AccountingJournalTrialBalanceService } from './accounting-journal-trial-balance.service';
import type {
  AccountingJournalTrialBalanceFilters,
  AccountingJournalTrialBalanceReport,
} from './accounting-journal-trial-balance.types';
import type {
  AccountingAccountCode,
  AccountingJournalEntryType,
  AccountingJournalSourceType,
} from './accounting-journal.types';
import { assertKnownFilters, dateQuery, enumQuery, queryString, type QueryValue } from './journal-report-query';

interface AccountingJournalTrialBalanceQuery {
  tenantId?: QueryValue;
  currency?: QueryValue;
  caseId?: QueryValue;
  clientId?: QueryValue;
  caseClientId?: QueryValue;
  accountCode?: QueryValue;
  sourceType?: QueryValue;
  sourceAction?: QueryValue;
  entryType?: QueryValue;
  postedFrom?: QueryValue;
  postedTo?: QueryValue;
}

const ACCOUNT_CODES: readonly AccountingAccountCode[] = [
  'CASH_CLEARING',
  'CASE_COLLECTION_CLEARING',
  'CLIENT_PAYABLE',
  'CLIENT_EXPENSE_REIMBURSEMENT_PAYABLE',
  'CLIENT_EXPENSE_RECEIVABLE',
  'ATTORNEY_FEE_REVENUE',
  'FIRM_EXPENSE_REIMBURSEMENT',
  'CLIENT_ADVANCE_BALANCE',
];

const SOURCE_TYPES: readonly AccountingJournalSourceType[] = [
  'COLLECTION',
  'COLLECTION_DISPOSITION_LINE',
  'CLIENT_PAYOUT',
  'CLIENT_OFFSET',
  'BALANCE_LEDGER',
  'EXPENSE_REQUEST',
  'EXPENSE_PAYMENT',
  'COLLECTION_DISPOSITION_EXPENSE_APPLICATION',
  'ACCOUNTING_JOURNAL_ENTRY',
];

const ENTRY_TYPES: readonly AccountingJournalEntryType[] = [
  'COLLECTION_CASH_RECEIPT_RECORDED',
  'COLLECTION_CASH_RECEIPT_REVERSED',
  'COLLECTION_DISTRIBUTION_POSTED',
  'CLIENT_PAYOUT_RECORDED',
  'CLIENT_OFFSET_APPLIED',
  'CLIENT_OFFSET_REVERSED',
  'CLIENT_ADVANCE_LEDGER_RECORDED',
  'EXPENSE_REQUEST_RECORDED',
  'EXPENSE_REQUEST_CANCELLED',
  'EXPENSE_PAYMENT_RECORDED',
  'COLLECTION_DISPOSITION_EXPENSE_APPLICATION_APPLIED',
  'COLLECTION_DISPOSITION_EXPENSE_APPLICATION_REVERSED',
  'ACCOUNTING_JOURNAL_REVERSAL',
  'ACCOUNTING_JOURNAL_MANUAL_ADJUSTMENT',
];

const FILTERS = ['currency', 'caseId', 'clientId', 'caseClientId', 'accountCode', 'sourceType', 'sourceAction', 'entryType', 'postedFrom', 'postedTo'] as const;

@Controller('accounting-journal')
@UseGuards(JwtAuthGuard)
export class AccountingJournalTrialBalanceController {
  constructor(
    private readonly trialBalance: AccountingJournalTrialBalanceService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
    @Optional() private readonly prisma?: PrismaService,
  ) {}

  /// <remarks>
  /// Cagrildigi yerler:
  /// - AccountingJournalTrialBalanceController.getTrialBalance() -> GET /accounting-journal/trial-balance (read-only admin diagnostic evidence).
  /// - AccountingJournalTrialBalanceService.getTrialBalance() -> DB aggregate based persisted journal trial balance reader.
  /// </remarks>
  @Get('trial-balance')
  @UseGuards(AdminGuard, F03JournalReportGuard)
  async getTrialBalance(
    @CurrentUser('tenantId') tenantId: string,
    @Query() query: AccountingJournalTrialBalanceQuery = {},
    @CurrentUser('id') actorUserId?: string,
  ): Promise<AccountingJournalTrialBalanceReport> {
    const filters = buildTrialBalanceFilters(tenantId, query);
    await assertJournalReportFilterScope(requireCaseViewScope(this.caseViewScope), actorUserId, filters);
    await assertJournalReportExpensesVisible(this.prisma, this.caseViewScope, actorUserId, filters);
    return this.trialBalance.getTrialBalance(filters);
  }
}

function buildTrialBalanceFilters(
  tenantId: string,
  query: AccountingJournalTrialBalanceQuery,
): AccountingJournalTrialBalanceFilters {
  // `tenantId` kabul edilir ama kullanılmaz: büro her zaman oturumdan gelir.
  assertKnownFilters(query, ['tenantId'], FILTERS);
  const currency = queryString('currency', query.currency);
  const caseId = queryString('caseId', query.caseId);
  const clientId = queryString('clientId', query.clientId);
  const caseClientId = queryString('caseClientId', query.caseClientId);
  const sourceAction = queryString('sourceAction', query.sourceAction);
  const accountCode = enumQuery('accountCode', query.accountCode, ACCOUNT_CODES);
  const sourceType = enumQuery('sourceType', query.sourceType, SOURCE_TYPES);
  const entryType = enumQuery('entryType', query.entryType, ENTRY_TYPES);
  const postedFrom = dateQuery('postedFrom', query.postedFrom);
  const postedTo = dateQuery('postedTo', query.postedTo);

  return {
    tenantId,
    ...(currency ? { currency } : {}),
    ...(caseId ? { caseId } : {}),
    ...(clientId ? { clientId } : {}),
    ...(caseClientId ? { caseClientId } : {}),
    ...(accountCode ? { accountCode } : {}),
    ...(sourceType ? { sourceType } : {}),
    ...(sourceAction ? { sourceAction } : {}),
    ...(entryType ? { entryType } : {}),
    ...(postedFrom ? { postedFrom } : {}),
    ...(postedTo ? { postedTo } : {}),
  };
}
