/**
 * Kısıtlı rolün belgeli OKUMA hakları (K-EK-12 testleri). Kaynak: F03-NORMAL-07 politikası `policy07.json`
 * (sha256 11bf2dc5debb2b9f613a4aa94b1b4a3756afea48aa25934681aca6ea8481cbfd); tablo ve sütun düzeyi oradaki gibidir.
 * Aynı dosyadaki yazma hakları `F03_DB_WRITE_RIGHTS` ile aynıdır (ölçüldü). Listede olmayan tablo okunamaz.
 *
 * Buraya elle hak EKLENMEZ: yeni sütun ya politikaya girer ya da kısıtlı profilin okuduğu yollar onu açık `select` ile dışarıda bırakır.
 */
/** Tablo düzeyinde okunanlar: sonradan eklenen sütun da okunur. */
const WHOLE = [
  'AddressAuditLog', 'AddressTask', 'AuditLog', 'CalendarEvent', 'Case', 'CaseClient', 'CaseDebtor', 'CaseGroup', 'CaseInstrument',
  'CaseLawyer', 'CaseLifecycle', 'CaseStaff', 'CaseStatusHistory', 'ClaimFormationSnapshot', 'ClaimItem', 'Client', 'ClientAddress',
  'ClientBankAccount', 'ClientContact', 'ClientIntakeLink', 'ClientIntelStatement', 'ClientNotification', 'ClientPowerOfAttorney',
  'Collection', 'CollectionAllocation', 'CollectionAllocationHold', 'CollectionDisposition', 'CollectionDispositionExpenseApplication',
  'CollectionDispositionLine', 'CollectionOverpayment', 'Court', 'Debtor', 'DecisionLog', 'Due', 'ErrorLog', 'EscalationEvent',
  'ExecutionOffice', 'ExpensePayment', 'ExpenseRequest', 'ExpenseRequestItem', 'FormType', 'GroupDefinition', 'IcrabotTimelineEntry',
  'Lawyer', 'LedgerEntry', 'LookupAsama', 'LookupDurumEtiketi', 'LookupMahiyetTipi', 'LookupRisk', 'LookupTakipTuru', 'Office',
  'OfficeBankAccount', 'OfficeWorkPoolMembership', 'PermissionGrant', 'PoaExpiryNotificationDelivery', 'PoaLawyer', 'RiskReport',
  'SpecialDay', 'StaffMember', 'Task', 'TaskCancellationEvent', 'TaskHistoryEvent', 'Tenant', 'User',
];

/** Sütun düzeyinde okunanlar. Tablonun bugünkü bütün sütunları yazılı olsa bile sonradan eklenen sütun okunamaz. */
const COLUMNS: Record<string, string[]> = {
  AccountingJournalEntry: ['id', 'postedAt', 'sourceAction', 'sourceType', 'tenantId'],
  AccountingJournalLine: ['accountCode', 'amount', 'caseClientId', 'caseId', 'clientId', 'currency', 'direction', 'id', 'journalEntryId', 'lineNo', 'tenantId'],
  AddressResearch: ['caseDebtorId', 'id', 'status'],
  Asset: ['createdAt', 'debtorId', 'description', 'details', 'id', 'status', 'type', 'updatedAt', 'value'],
  AssetQuery: ['caseDebtorId', 'completedAt', 'id', 'queryType', 'requestedAt', 'requestedBy', 'result', 'startedAt', 'status', 'tenantId'],
  BalanceLedger: ['amount', 'caseBalanceId', 'createdAt', 'currency', 'id', 'tenantId', 'type'],
  BankAccount: ['accountType', 'bankCode', 'bankName', 'currency', 'id', 'isActive', 'isIntegrated', 'isPrimary', 'lastSyncAt', 'ownerId', 'ownerType', 'tenantId'],
  BankTransaction: ['amount', 'bankAccountId', 'currency', 'id', 'isMatched', 'matchedCaseId', 'matchedCollectionId', 'tenantId', 'transactionDate', 'transactionType'],
  CaseBalance: ['balance', 'caseId', 'currency', 'id', 'lowThreshold', 'tenantId'],
  CaseCollateral: [
    'caseId', 'collateralAmount', 'collateralType', 'createdAt', 'currency', 'description', 'documentId', 'id', 'isPledgorDebtor', 'metadata', 'notes',
    'pledgorIdentity', 'pledgorName', 'propertyAddress', 'propertyCity', 'propertyDistrict', 'propertyType', 'rank', 'registrationDate', 'registrationNo',
    'registrationOffice', 'tapuInfo', 'tenantId', 'updatedAt', 'vehicleBrand', 'vehicleModel', 'vehiclePlate', 'vehicleType', 'vehicleYear',
  ],
  CaseFeeAgreement: [
    'caseClientId', 'createdAt', 'createdById', 'effectiveFrom', 'feeBase', 'feeType', 'flatAmount', 'id', 'percentageBps', 'status', 'supersedesId',
    'tenantId', 'updatedAt',
  ],
  CaseJudgment: [
    'caseId', 'caseNo', 'courtCity', 'courtName', 'courtType', 'createdAt', 'currency', 'decisionDate', 'decisionNo', 'documentId', 'finalizationDate',
    'finalizationNote', 'id', 'interestRate', 'interestStartDate', 'interestType', 'isFinalized', 'judgmentAmount', 'judgmentSummary', 'metadata',
    'monthlyNafaka', 'nafakaStartDate', 'nafakaType', 'notes', 'requiresFinalization', 'tenantId', 'updatedAt',
  ],
  CaseLease: [
    'caseId', 'contractDate', 'createdAt', 'currency', 'documentId', 'endDate', 'evictionCommitmentDate', 'evictionNoticeDate', 'evictionReason', 'id',
    'landlordIdentity', 'landlordName', 'metadata', 'monthlyRent', 'notes', 'paymentDay', 'propertyAddress', 'propertyCity', 'propertyDistrict', 'propertyType',
    'rentPeriods', 'startDate', 'tenantId', 'tenantIdentity', 'tenantName', 'updatedAt',
  ],
  ClaimItemLiabilityParty: ['caseDebtorId', 'createdAt', 'id', 'limitAmount', 'mode', 'setId', 'shareWeight', 'sortOrder', 'unlimited'],
  ClaimItemLiabilitySet: [
    'appliedVia', 'approvalRequestId', 'basis', 'basisDocumentId', 'basisNote', 'bulkOperationId', 'caseId', 'claimItemId', 'createdAt', 'decidedAt',
    'decidedByUserId', 'id', 'limitScope', 'mode', 'status', 'supersededAt', 'supersededBySetId', 'tenantId', 'version',
  ],
  ClientApprovalEvent: ['approvalRequestId', 'byUserId', 'createdAt', 'eventType', 'fromStatus', 'id', 'note', 'toStatus'],
  ClientApprovalRequest: [
    'caseId', 'channel', 'clientId', 'createdAt', 'decidedAt', 'decision', 'decisionNote', 'description', 'expiresAt', 'id', 'requestedById', 'sentAt',
    'status', 'subjectId', 'subjectLabel', 'subjectType', 'tenantId', 'title', 'updatedAt',
  ],
  ClientConsent: [
    'activity', 'clientId', 'createdAt', 'grantedAt', 'grantedByUserId', 'id', 'note', 'revokedAt', 'revokedByUserId', 'source', 'status', 'tenantId',
    'updatedAt',
  ],
  ClientDataSubjectRequest: [
    'assignedToUserId', 'channel', 'clientId', 'createdAt', 'createdByUserId', 'dueAt', 'id', 'receivedAt', 'respondedAt', 'respondedByUserId', 'responseNote',
    'status', 'summary', 'tenantId', 'type', 'updatedAt',
  ],
  ClientDisclosureDelivery: ['clientId', 'createdAt', 'deliveredAt', 'deliveredByUserId', 'disclosureTextId', 'id', 'method', 'note', 'tenantId', 'updatedAt'],
  ClientDisclosureText: ['content', 'createdAt', 'createdByUserId', 'effectiveFrom', 'id', 'tenantId', 'title', 'updatedAt', 'version'],
  ClientDocumentRequest: ['caseId', 'channel', 'clientId', 'createdAt', 'id', 'sentAt', 'status', 'tenantId', 'updatedAt'],
  ClientInfoRequest: [
    'caseId', 'clientId', 'createdAt', 'debtorId', 'emailBody', 'emailSubject', 'emailTo', 'id', 'reminderCount', 'reminderSentAt', 'respondedAt',
    'responseNotes', 'sentAt', 'status', 'tenantId', 'updatedAt',
  ],
  ClientIntakeField: [
    'category', 'createdAt', 'id', 'label', 'note', 'promotedAt', 'promotedById', 'promotedRefId', 'promotedRefType', 'reviewNote', 'reviewStatus',
    'submissionId', 'value',
  ],
  ClientIntakeLinkDelivery: ['caseId', 'channel', 'clientId', 'id', 'status', 'tenantId', 'updatedAt'],
  ClientIntakeSubmission: [
    'caseId', 'claimedAt', 'claimedById', 'clientId', 'createdAt', 'id', 'intakeLinkId', 'reviewedAt', 'reviewedById', 'sourceMeta', 'status', 'submittedAt',
    'tenantId',
  ],
  ClientLegalHold: [
    'caseId', 'clientId', 'createdAt', 'id', 'placedAt', 'placedByUserId', 'reason', 'recordFamily', 'releaseReason', 'releaseRequestedAt',
    'releaseRequestedByUserId', 'releasedAt', 'releasedByUserId', 'scopeType', 'status', 'tenantId', 'updatedAt',
  ],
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
  CostPackage: ['caseTypes', 'code', 'createdAt', 'description', 'id', 'isActive', 'isSystem', 'messageTemplateCode', 'name', 'sortOrder', 'tenantId', 'updatedAt'],
  DebtorAddress: [
    'addressCategory', 'addressHash', 'addressType', 'canApply21_2', 'city', 'confidenceLevel', 'confidenceScore', 'country', 'createdAt', 'debtorId',
    'district', 'evidenceId', 'evidenceType', 'fullText', 'id', 'isCurrent', 'isCurrentCandidate', 'isMernis', 'isPrimary', 'legalPriority', 'notes',
    'postalCode', 'priorityScore', 'rawAddress', 'retrievedAt', 'riskFlags', 'riskNotes', 'source', 'sourceDetail', 'street', 'subType', 'tk21_2Applied',
    'tk21_2DoorPostDate', 'tk21_2MuhtarDate', 'tk21_2NoticeDate', 'type', 'updatedAt', 'verified', 'verifiedAt', 'verifiedSource',
  ],
  DebtorCommunication: [
    'callDuration', 'callNotes', 'caseId', 'channel', 'content', 'createdAt', 'debtorId', 'deliveredAt', 'failReason', 'id', 'sentAt', 'status', 'templateId',
    'templateName', 'tenantId',
  ],
  DocumentTemplate: [
    'category', 'code', 'createdAt', 'currency', 'description', 'footerContent', 'headerContent', 'id', 'iikMaddesi', 'isActive', 'name', 'sortOrder',
    'subCategory', 'templateContent', 'title', 'updatedAt', 'uyapCode', 'variables',
  ],
  EstateHeir: ['address', 'city', 'createdAt', 'debtorId', 'district', 'email', 'id', 'name', 'phone', 'shareRatio', 'sortOrder', 'tckn', 'updatedAt'],
  ExpenseAuditLog: ['action', 'createdAt', 'details', 'expenseRequestId', 'id'],
  MessageTemplate: [
    'availableTokens', 'body', 'category', 'channel', 'code', 'createdAt', 'description', 'id', 'isActive', 'isSystem', 'name', 'sortOrder', 'subject',
    'tenantId', 'updatedAt',
  ],
  NotificationQueue: ['caseId', 'channel', 'createdAt', 'deliveredAt', 'expiresAt', 'id', 'scheduledAt', 'sentAt', 'status', 'tenantId', 'type'],
  OfficeApprovalRequest: [
    'actionCode', 'approverUserId', 'createdAt', 'decidedAt', 'decisionNote', 'executedAt', 'executionStatus', 'expiresAt', 'id', 'idempotencyKey',
    'lastRetryAt', 'payloadHash', 'reason', 'replacementPayloadHash', 'replacementSavedIntent', 'requesterUserId', 'retryCount', 'runningStartedAt',
    'savedIntent', 'status', 'targetRef', 'targetType', 'tenantId',
  ],
  PortalDocument: [
    'caseId', 'clientId', 'createdAt', 'description', 'fileName', 'filePath', 'fileSize', 'id', 'mimeType', 'reviewNote', 'reviewedAt', 'reviewedBy', 'status',
    'tenantId', 'title', 'type', 'updatedAt',
  ],
  PortalMessage: ['caseId', 'clientId', 'content', 'createdAt', 'id', 'isRead', 'readAt', 'senderId', 'senderName', 'senderType', 'tenantId'],
  PrecautionaryOrder: [
    'appliedAt', 'caseId', 'courtCity', 'courtName', 'coveredDebtorIds', 'createdAt', 'createdById', 'currency', 'decisionDate', 'decisionDocumentId',
    'decisionNo', 'expiresAt', 'id', 'liftReason', 'liftedAt', 'metadata', 'notes', 'orderType', 'requiresSecurityDeposit', 'scopeNote', 'securedAmount',
    'securityDepositAmount', 'securityDepositNote', 'securityDepositPaidAt', 'securityDepositType', 'status', 'tenantId', 'updatedAt',
  ],
  PublicInstitution: ['category', 'id', 'isActive'],
  ReportingLine: ['actorUserId', 'createdAt', 'disposition', 'id', 'managerUserId', 'tenantId', 'updatedAt', 'validFrom', 'validUntil'],
  Tebligat: [
    'addressId', 'addressText', 'addressType', 'barcodeNo', 'caseDebtorId', 'caseId', 'channel', 'city', 'createdAt', 'deliveredAt', 'district', 'documentId',
    'id', 'ilanDate', 'metadata', 'muhtarlikDate', 'nextAction', 'nextActionDate', 'notes', 'preparedAt', 'pttResult', 'pttResultDate', 'pttResultNote',
    'recipientName', 'recipientTcVkn', 'returnedAt', 'sentAt', 'status', 'tebligSayilmaDate', 'tebligatType', 'tenantId', 'tk21Type', 'updatedAt',
  ],
  UserInvite: ['consumedAt', 'createdAt', 'email', 'expiresAt', 'id', 'revokedAt', 'tenantId', 'userId'],
  rate_schedule: ['annualRate', 'createdAt', 'createdBy', 'id', 'interestType', 'source', 'sourceRef', 'tenantId', 'validFrom', 'validTo', 'versionHash'],
};

/** Tablo → okunan sütunlar; `true` = tablo düzeyinde hak. */
export const F03_DB_READ_RIGHTS: Readonly<Record<string, true | readonly string[]>> = { ...Object.fromEntries(WHOLE.map((table) => [table, true as const])), ...COLUMNS };

/**
 * R06b EK-M8 — talimat tercihi (26.12.2026), kesin onay ayrıca alınacak: test rolüne sekiz tabloda toplu okuma verilmez. Politika kaydı
 * yukarıda aynen durur; test rolü ondan DARDIR. Burada yalnız testlerin çalıştırdığı ürün sorgusunun istediği alanlar vardır.
 *
 * Sekizden altısı bu listeden hiç verilmez: PortalDocument ve PortalMessage (portal bu profilde kapalıdır), ClaimItemLiabilityParty ve
 * ExpenseAuditLog (kısıtlı rol testlerinin hiçbiri onlarsız düşmez), DebtorCommunication (borçlu kartı ileti okumaz; owner kararı 27.12.2026,
 * soru 35/a), rate_schedule (tek hesap kaynağı olan oran motoru okur; hakkı ayrı ve gerekçeli `F03_TEST_RATE_READS` listesindedir). Kalan iki tabloyu borçlu ekranının sorgusu satır olarak seçer (`GET /debtors/:id`: assets, estateHeirs); bu yüzden her alan ayrı ayrı zorunludur. Alanın kendi gerekçesi yanındadır ve
 * tek tek kapatılarak `f03-restricted-role` testinde ölçülür. Testteki satırlar sentetiktir.
 */
export const F03_TEST_REASONED_READS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  Asset: {
    id: 'satır kimliği', debtorId: 'borçluya bağ; ilişki bu alanla kurulur ve sayılır', type: 'varlık türü', description: 'varlık açıklaması',
    value: 'kayıtlı değer', details: 'türe özgü ek bilgi', status: 'kaydın durumu', createdAt: 'kayıt zamanı', updatedAt: 'son değişiklik zamanı',
  },
  ClaimItemLiabilityParty: {},
  DebtorCommunication: {},
  EstateHeir: {
    id: 'satır kimliği; mirasçı eksikliği uyarısı satırın varlığına bakar', debtorId: 'terekeye bağ; ilişki bu alanla kurulur', name: 'mirasçının adı',
    tckn: 'mirasçı kimlik numarası; borçlu listesi ve ayrıntısı satırla birlikte seçer', address: 'mirasçının adresi', city: 'mirasçının ili', district: 'mirasçının ilçesi',
    shareRatio: 'miras payı', phone: 'mirasçının telefonu', email: 'mirasçının e-postası', sortOrder: 'mirasçıların sırası', createdAt: 'kayıt zamanı',
    updatedAt: 'son değişiklik zamanı',
  },
  ExpenseAuditLog: {},
  PortalDocument: {},
  PortalMessage: {},
  rate_schedule: {},
};

/** Test rolüne gerçekten verilen okuma hakları: politika, sekiz tabloda yalnız gerekçesi yazılı alanlarla. */
export const F03_TEST_ROLE_READS: Readonly<Record<string, true | readonly string[]>> = Object.fromEntries(
  Object.entries({ ...F03_DB_READ_RIGHTS, ...Object.fromEntries(Object.entries(F03_TEST_REASONED_READS).map(([table, fields]) => [table, Object.keys(fields)])) })
    .filter(([, columns]) => columns === true || columns.length > 0),
);

/**
 * Doğrulanmış oran tablosunun istediği EK okuma hakkı (R06 faiz). Politika 07'de YOKTUR: `F03_DB_READ_RIGHTS`'a ve özetine
 * girmez; politika eki owner kararı bekler. Verilmeden bu sürüm kısıtlı kurulumda değişken oranlı hesabı 403 ile durdurur. Yalnız
 * SELECT; yazma hakkı yoktur.
 */
export const F03_RATE_READ_ADDITION: Readonly<Record<string, readonly string[]>> = {
  rate_schedule: [
    'approvedAt', 'approvedById', 'calculationMethod', 'changeReason', 'gazetteDate', 'gazetteNumber', 'previousRateId', 'sourceDocumentId', 'sourceUrl', 'status', 'verificationMethod',
    'verifiedAt',
  ],
  // Onaylı asgari giderim tutarları (GET /interest-rates/minimum-recovery). Aday hazırlama, onay ve belge indirme bu profilde kapalıdır.
  rate_proposal: ['amount', 'createdAt', 'decidedAt', 'decidedById', 'decisionReason', 'id', 'kind', 'previousVersionId', 'sourceDocumentId', 'sourceRef', 'sourceUrl', 'status', 'tenantId', 'validFrom', 'validTo'],
  // `id` ekranda gösterilmez; Prisma birincil anahtarı kendiliğinden okur.
  rate_schedule_history: ['action', 'annualRate', 'createdAt', 'id', 'interestType', 'reason', 'tenantId', 'validFrom', 'validTo'],
};

/**
 * Test rolünün oran motoru için okuduğu sütunlar: politikanın `rate_schedule` sütunları ve onay bekleyen ek. Sütun düzeyindedir; sonradan
 * eklenen sütun kendiliğinden okunur olmaz.
 */
export const F03_TEST_RATE_READS: Readonly<Record<string, readonly string[]>> = {
  rate_schedule: [...COLUMNS.rate_schedule, ...F03_RATE_READ_ADDITION.rate_schedule],
  rate_schedule_history: F03_RATE_READ_ADDITION.rate_schedule_history,
  rate_proposal: F03_RATE_READ_ADDITION.rate_proposal,
};

/** Okunan tablolarda politikanın bilerek ya da henüz vermediği model sütunları. Bu tabloları `select`siz okuyan yol 403 alır. */
export const F03_CLOSED_READ_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  AccountingJournalEntry: [
    'caseId', 'createdAt', 'currency', 'entryType', 'idempotencyKey', 'metadata', 'postedById', 'reversalOfEntryId', 'sourceHash', 'sourceId',
    'sourceOccurredAt',
  ],
  AccountingJournalLine: [
    'balanceLedgerId', 'collectionId', 'createdAt', 'dispositionLineId', 'expenseApplicationId', 'expensePaymentId', 'expenseRequestId', 'offsetId', 'payoutId',
  ],
  AddressResearch: [
    'clientInfoRequested', 'completedAt', 'createdAt', 'crossFileChecked', 'failedNotifications', 'institutionLettersSent', 'lastSuggestion',
    'lastSuggestionAt', 'startedAt', 'tenantId', 'totalAddressesFound', 'updatedAt', 'uyapQueriesCompleted',
  ],
  AssetQuery: ['createdAt', 'errorMessage', 'idempotencyKey', 'reason', 'resultData', 'updatedAt'],
  BalanceLedger: ['createdById', 'description', 'entryKind', 'postingKey', 'source', 'sourceId'],
  BankAccount: ['accountNo', 'branchCode', 'branchName', 'createdAt', 'iban', 'integrationProvider', 'notes', 'ownerName', 'updatedAt'],
  BankTransaction: [
    'bankReferenceId', 'candidateStatus', 'counterpartyBank', 'counterpartyIban', 'counterpartyName', 'createdAt', 'description', 'externalSettledAt',
    'matchedAt', 'matchedById', 'rawData', 'referenceNo', 'settlementEvidenceId', 'updatedAt', 'valueDate',
  ],
  CaseBalance: ['createdAt', 'updatedAt'],
  // S45 rehin bilgisi; teminat okuyan yollar `collateralRows` ile açık sütun ister.
  CaseCollateral: [
    'accountStatementServedAt', 'mortgageDeedNature', 'ownerAddress', 'ownerName', 'ownerStatus', 'subsequentAddress', 'subsequentCreditor',
  ],
  CaseFeeAgreement: ['note'],
  ClientDocumentRequest: ['attemptCount', 'createdById', 'dedupeKey', 'idempotencyKey', 'lastError', 'notificationId', 'requestedDocumentCodes', 'templateCode'],
  ClientIntakeLinkDelivery: ['attemptCount', 'createdAt', 'createdById', 'dedupeKey', 'idempotencyKey', 'intakeLinkId', 'lastError', 'notificationId'],
  ClientOffset: ['approvalRef', 'approvedById', 'idempotencyKey', 'reason'],
  ClientPayout: ['createdAt', 'idempotencyKey', 'note', 'updatedAt'],
  ClientPortalUser: ['createdAt', 'isActive', 'passwordHash', 'resetToken', 'resetTokenExp', 'tokenVersion', 'twoFactorEnabled', 'twoFactorSecret', 'updatedAt'],
  ClientSpecialCategoryRecord: ['contentEncrypted', 'updatedAt'],
  ClientStatement: ['generatedById', 'note', 'ruleVersion', 'supersededAt', 'voidNote', 'voidedAt', 'voidedById'],
  ClientStatementLine: ['caseClientId', 'note', 'refId', 'refType', 'sourceDispositionLineId', 'sourceLedgerAllocationId'],
  // FINAL R04 ADR-1/2/3 adres kararı ve kökeni; adres okuyan yollar `addressRows` ile açık sütun ister.
  DebtorAddress: ['eligibilityBasis', 'eligibilityDecidedAt', 'eligibilityDecidedById', 'recordedOrigin', 'serviceEligibility', 'tk21_2Eligibility'],
  ExpenseAuditLog: ['userId'],
  NotificationQueue: ['content', 'errorMessage', 'metadata', 'recipient', 'recipientName', 'responseAt', 'subject', 'templateCode', 'updatedAt'],
  PublicInstitution: [
    'address', 'city', 'createdAt', 'detsisNo', 'district', 'email', 'fax', 'kepAddress', 'name', 'parentId', 'phone', 'postalCode', 'shortName', 'sortOrder',
    'updatedAt', 'website',
  ],
  UserInvite: ['invitedById', 'tokenHash', 'updatedAt'],
  // R06 faiz sütunları; `proposalId` ve `supersededById` dışındakiler politika eki bekler (`F03_RATE_READ_ADDITION`).
  rate_schedule: [
    'approvedAt', 'approvedById', 'calculationMethod', 'changeReason', 'gazetteDate', 'gazetteNumber', 'previousRateId', 'proposalId', 'sourceDocumentId', 'sourceUrl', 'status',
    'supersededById', 'verificationMethod', 'verifiedAt',
  ],
};
