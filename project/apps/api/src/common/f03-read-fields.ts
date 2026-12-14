import type { Prisma } from '@prisma/client';
export { limited } from './f03-boundary';

// Only interactive F03 reads use these lists. Scope predicates remain in the services.
// Filter keys can require SQL rights without appearing in an HTTP response.
export const notificationQueue = {
  id: true, caseId: true, type: true, channel: true,
  status: true, scheduledAt: true, sentAt: true, deliveredAt: true,
  expiresAt: true, createdAt: true,
} as const satisfies Prisma.NotificationQueueSelect;

export const bankAccount = {
  id: true, bankCode: true, bankName: true, currency: true,
  accountType: true, ownerType: true, isIntegrated: true, lastSyncAt: true,
  isActive: true, isPrimary: true,
} as const satisfies Prisma.BankAccountSelect;

export const assetQuery = {
  id: true, queryType: true, status: true, requestedAt: true,
  requestedBy: true, startedAt: true, completedAt: true, result: true,
  requestedByUser: { select: { name: true, surname: true } },
  caseDebtor: { select: { lifecycleStatus: true } },
} as const satisfies Prisma.AssetQuerySelect;

export const caseFeeAgreement = {
  id: true, tenantId: true, caseClientId: true, feeType: true,
  flatAmount: true, percentageBps: true, feeBase: true, status: true,
  effectiveFrom: true, supersedesId: true, createdById: true, createdAt: true,
  updatedAt: true,
} as const satisfies Prisma.CaseFeeAgreementSelect;

export const clientOffset = {
  id: true, clientId: true, amount: true, currency: true,
  kind: true, payableCaseId: true, payableCaseClientId: true, expenseCaseId: true,
  expenseRequestId: true, createdById: true, reversesOffsetId: true, createdAt: true,
} as const satisfies Prisma.ClientOffsetSelect;

export const clientStatement = {
  id: true, caseId: true, clientId: true, periodStart: true,
  periodEnd: true, openingBalance: true, closingBalance: true, currency: true,
  status: true, supersededById: true, createdAt: true,
} as const satisfies Prisma.ClientStatementSelect;

export const bankTransaction = {
  id: true, bankAccountId: true, transactionDate: true, amount: true,
  currency: true, transactionType: true, isMatched: true, matchedCaseId: true,
  matchedCollectionId: true,
} as const satisfies Prisma.BankTransactionSelect;

export const clientStatementLine = {
  id: true, statementId: true, lineDate: true, lineType: true,
  caseId: true, debit: true, credit: true, runningBalance: true,
  interestAmount: true, createdAt: true,
} as const satisfies Prisma.ClientStatementLineSelect;

export const notificationWithCase = { ...notificationQueue, case: { select: { fileNumber: true } } } as const;
export const unmatched = {
  ...bankTransaction, bankAccount: { select: { bankName: true } },
} as const satisfies Prisma.BankTransactionSelect;

export const statementDetail = {
  ...clientStatement,
  lines: { select: clientStatementLine, orderBy: [{ lineDate: 'asc' }, { createdAt: 'asc' }] },
} satisfies Prisma.ClientStatementSelect;
