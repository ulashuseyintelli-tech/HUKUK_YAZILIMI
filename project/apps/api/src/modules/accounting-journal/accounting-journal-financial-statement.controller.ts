import { BadRequestException, Controller, Get, Optional, Query, UseGuards } from '@nestjs/common';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PrismaService } from '../../prisma/prisma.service';
import { CaseViewScopeService } from '../case/case-view-scope.service';
import { assertStatementOffsetExpensesVisible } from '../client-settlement/expense-visibility';
import { AccountingJournalFinancialStatementProjectionService } from './accounting-journal-financial-statement.projection.service';
import type {
  FinancialStatementDateBasis,
  FinancialStatementReadReport,
  FinancialStatementReadRequest,
  FinancialStatementType,
} from './accounting-journal-financial-statement.types';
import { CaseViewScopedBy } from '../case/case-view-scope.guard';
import { assertKnownFilters } from './journal-report-query';

type QueryValue = string | string[] | undefined;

interface FinancialStatementQuery {
  tenantId?: QueryValue;
  statementType?: QueryValue;
  from?: QueryValue;
  to?: QueryValue;
  dateBasis?: QueryValue;
  currency?: QueryValue;
  caseId?: QueryValue;
  clientId?: QueryValue;
  caseClientId?: QueryValue;
}

const STATEMENT_TYPES: readonly FinancialStatementType[] = ['CLIENT_CASE_STATEMENT'];
const FILTERS = ['statementType', 'from', 'to', 'dateBasis', 'currency', 'caseId', 'clientId', 'caseClientId'] as const;
const DATE_BASIS: readonly FinancialStatementDateBasis[] = ['postedAt'];

@Controller('accounting-journal')
@UseGuards(JwtAuthGuard)
export class AccountingJournalFinancialStatementController {
  constructor(
    private readonly projection: AccountingJournalFinancialStatementProjectionService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
    @Optional() private readonly prisma?: PrismaService,
  ) {}

  /// <remarks>
  /// Cagrildigi yerler:
  /// - AccountingJournalFinancialStatementController.getFinancialStatement() -> GET /accounting-journal/financial-statements (read-only Financial Statement HTTP boundary).
  /// - AccountingJournalFinancialStatementProjectionService.getClientCaseStatement() -> journal-derived projection reader, no posting/writer/legal-ledger/TBK100 behavior.
  ///
  /// ACCT-5A (owner karar 2026-07-02): AdminGuard KALDIRILDI. Codebase kurali: case-scope finansal OKUMA
  /// = office-wide (yalniz JwtAuthGuard + tenant-scope; ayni desen case-fee-agreement/disposition-outstanding/
  /// distribution-recommendation okumalarinda zaten var). Finansal MUTASYON icin ayri capability/approval
  /// ekseni var (fee-agreement create/update/terminate, offset apply/reverse, journal manual-adjustment) — bu
  /// endpoint salt-okuma oldugu icin o eksene girmez. Yeni bir PartnerGuard/rol-ekseni EKLENMEDI (owner karari:
  /// mevcut iki-eksenli modeli [read=JwtAuthGuard, write=capability] bozma).
  /// </remarks>
  @Get('financial-statements')
  @CaseViewScopedBy('query') // F02 P3 tarama S1: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  async getFinancialStatement(
    @CurrentUser('tenantId') tenantId: string,
    @Query() query: FinancialStatementQuery = {},
    @CurrentUser('id') actorUserId?: string,
  ): Promise<FinancialStatementReadReport> {
    const request = buildFinancialStatementRequest(tenantId, query);
    const report = await this.projection.getClientCaseStatement(request);
    // Y-84: bu ekstreye masraf tutarı yalnız mahsupla girer; giren mahsuplardan birinin masrafı bile gizliyse 403 (satır düşürülmez).
    // Okumadan SONRA sorulur: arada yazılan mahsubun tutarı yanıta girmez.
    await assertStatementOffsetExpensesVisible(this.prisma, this.caseViewScope, tenantId, actorUserId, request.scope, () => this.projection.expenseRequestIdsOf(request));
    return report;
  }
}

function buildFinancialStatementRequest(
  tenantId: string,
  query: FinancialStatementQuery,
): FinancialStatementReadRequest {
  // Yanlış yazılan `caseClientId` yok sayılırsa daha geniş kapsamın toplamı, süzülmüş gibi okunur.
  assertKnownFilters(query, ['tenantId'], FILTERS);
  return {
    tenantId,
    statementType: enumQuery('statementType', query.statementType, STATEMENT_TYPES),
    period: {
      from: dateQuery('from', query.from),
      to: dateQuery('to', query.to),
      dateBasis: enumQuery('dateBasis', query.dateBasis, DATE_BASIS),
    },
    currency: requiredQueryString('currency', query.currency),
    scope: {
      caseId: requiredQueryString('caseId', query.caseId),
      clientId: requiredQueryString('clientId', query.clientId),
      caseClientId: optionalQueryString('caseClientId', query.caseClientId) ?? null,
    },
  };
}

function optionalQueryString(field: string, value: QueryValue): string | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) {
    throw new BadRequestException(`${field} must be a single query value.`);
  }
  if (value.trim().length === 0) {
    throw new BadRequestException(`${field} must not be empty.`);
  }
  return value;
}

function requiredQueryString(field: string, value: QueryValue): string {
  const candidate = optionalQueryString(field, value);
  if (candidate === undefined) {
    throw new BadRequestException(`${field} is required.`);
  }
  return candidate;
}

function enumQuery<T extends string>(
  field: string,
  value: QueryValue,
  allowedValues: readonly T[],
): T {
  const candidate = requiredQueryString(field, value);
  if (!allowedValues.includes(candidate as T)) {
    throw new BadRequestException(`${field} must be one of: ${allowedValues.join(', ')}.`);
  }
  return candidate as T;
}

function dateQuery(field: 'from' | 'to', value: QueryValue): string {
  const candidate = requiredQueryString(field, value);
  const date = new Date(candidate);
  if (Number.isNaN(date.getTime())) {
    throw new BadRequestException(`${field} must be a valid ISO date or Date.`);
  }
  return date.toISOString();
}
