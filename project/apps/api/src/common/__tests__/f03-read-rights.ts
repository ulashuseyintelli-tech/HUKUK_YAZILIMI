/**
 * Kısıtlı rolün belgeli OKUMA hakları (K-EK-12 testleri). Kaynak yazma haklarıyla aynıdır: F03-NORMAL-06 `policy06.json`.
 * Listede olmayan tablo okunamaz; F03'ten sonra eklenen tablolar (`PersonAbsence`, `AssignmentPool` …) bu yüzden kapalıdır.
 */
/** Her sütunu okunan tablolar. */
const WHOLE = [
  'AddressAuditLog', 'AddressTask', 'AuditLog', 'CalendarEvent', 'Case', 'CaseClient', 'CaseCollateral', 'CaseDebtor', 'CaseGroup',
  'CaseInstrument', 'CaseJudgment', 'CaseLawyer', 'CaseLease', 'CaseLifecycle', 'CaseStaff', 'CaseStatusHistory', 'ClaimFormationSnapshot',
  'ClaimItem', 'ClaimItemLiabilitySet', 'Client', 'ClientAddress', 'ClientApprovalEvent', 'ClientApprovalRequest', 'ClientBankAccount',
  'ClientConsent', 'ClientContact', 'ClientDataSubjectRequest', 'ClientDisclosureDelivery', 'ClientDisclosureText', 'ClientInfoRequest',
  'ClientIntakeField', 'ClientIntakeLink', 'ClientIntakeSubmission', 'ClientIntelStatement', 'ClientLegalHold', 'ClientNotification',
  'ClientPowerOfAttorney', 'Collection', 'CollectionAllocation', 'CollectionAllocationHold', 'CollectionDisposition',
  'CollectionDispositionExpenseApplication', 'CollectionDispositionLine', 'CollectionOverpayment', 'CostPackage', 'Court', 'Debtor',
  'DebtorAddress', 'DecisionLog', 'DocumentTemplate', 'Due', 'ErrorLog', 'EscalationEvent', 'ExecutionOffice', 'ExpensePayment',
  'ExpenseRequest', 'ExpenseRequestItem', 'FormType', 'GroupDefinition', 'IcrabotTimelineEntry', 'Lawyer', 'LedgerEntry', 'LookupAsama',
  'LookupDurumEtiketi', 'LookupMahiyetTipi', 'LookupRisk', 'LookupTakipTuru', 'MessageTemplate', 'Office', 'OfficeApprovalRequest',
  'OfficeBankAccount', 'OfficeWorkPoolMembership', 'PermissionGrant', 'PoaExpiryNotificationDelivery', 'PoaLawyer', 'PrecautionaryOrder',
  'ReportingLine', 'RiskReport', 'SpecialDay', 'StaffMember', 'Task', 'TaskCancellationEvent', 'TaskHistoryEvent', 'Tebligat', 'Tenant', 'User',
];

/** Yalnız bu sütunları okunan tablolar. */
const PARTIAL: Record<string, string[]> = {
  AccountingJournalEntry: ['id', 'postedAt', 'sourceAction', 'sourceType', 'tenantId'],
  AccountingJournalLine: ['accountCode', 'amount', 'caseClientId', 'caseId', 'clientId', 'currency', 'direction', 'id', 'journalEntryId', 'lineNo', 'tenantId'],
  AddressResearch: ['caseDebtorId', 'id', 'status'],
  AssetQuery: ['caseDebtorId', 'completedAt', 'id', 'queryType', 'requestedAt', 'requestedBy', 'result', 'startedAt', 'status', 'tenantId'],
  BalanceLedger: ['amount', 'caseBalanceId', 'createdAt', 'currency', 'id', 'tenantId', 'type'],
  BankAccount: ['accountType', 'bankCode', 'bankName', 'currency', 'id', 'isActive', 'isIntegrated', 'isPrimary', 'lastSyncAt', 'ownerId', 'ownerType', 'tenantId'],
  BankTransaction: ['amount', 'bankAccountId', 'currency', 'id', 'isMatched', 'matchedCaseId', 'matchedCollectionId', 'tenantId', 'transactionDate', 'transactionType'],
  CaseBalance: ['balance', 'caseId', 'currency', 'id', 'lowThreshold', 'tenantId'],
  CaseFeeAgreement: [
    'caseClientId', 'createdAt', 'createdById', 'effectiveFrom', 'feeBase', 'feeType', 'flatAmount', 'id', 'percentageBps', 'status', 'supersedesId', 'tenantId', 'updatedAt',
  ],
  ClientDocumentRequest: ['caseId', 'channel', 'clientId', 'createdAt', 'id', 'sentAt', 'status', 'tenantId', 'updatedAt'],
  ClientIntakeLinkDelivery: ['caseId', 'channel', 'clientId', 'id', 'status', 'tenantId', 'updatedAt'],
  ClientOffset: [
    'amount', 'clientId', 'createdAt', 'createdById', 'currency', 'expenseCaseId', 'expenseRequestId', 'id', 'kind', 'payableCaseClientId', 'payableCaseId',
    'reversesOffsetId', 'tenantId',
  ],
  ClientPayout: ['amount', 'caseClientId', 'caseId', 'currency', 'id', 'paidAt', 'paidById', 'status', 'tenantId'],
  ClientPortalUser: ['clientId', 'email', 'id', 'lastLoginAt', 'loginCount'],
  ClientSpecialCategoryRecord: ['category', 'clientId', 'createdAt', 'createdByUserId', 'id', 'tenantId'],
  ClientStatement: [
    'caseId', 'clientId', 'closingBalance', 'createdAt', 'currency', 'id', 'openingBalance', 'periodEnd', 'periodStart', 'status', 'supersededById', 'tenantId',
  ],
  ClientStatementLine: ['caseId', 'createdAt', 'credit', 'debit', 'id', 'interestAmount', 'lineDate', 'lineType', 'runningBalance', 'statementId'],
  NotificationQueue: ['caseId', 'channel', 'createdAt', 'deliveredAt', 'expiresAt', 'id', 'scheduledAt', 'sentAt', 'status', 'tenantId', 'type'],
  PublicInstitution: ['category', 'id', 'isActive'],
  UserInvite: ['consumedAt', 'createdAt', 'email', 'expiresAt', 'id', 'revokedAt', 'tenantId', 'userId'],
};

/** Tablo → okunan sütunlar; `true` = hepsi. */
export const F03_DB_READ_RIGHTS: Readonly<Record<string, true | readonly string[]>> = { ...Object.fromEntries(WHOLE.map((table) => [table, true as const])), ...PARTIAL };
