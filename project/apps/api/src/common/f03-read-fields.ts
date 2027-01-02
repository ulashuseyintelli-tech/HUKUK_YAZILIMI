import type { Prisma } from '@prisma/client';
import { limited } from './f03-boundary';
export { limited };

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

/** Politika 07'nin DebtorAddress sütunları. FINAL R04 ile gelen karar ve köken sütunları listede yoktur. */
const debtorAddress = {
  id: true, debtorId: true, type: true, subType: true, addressType: true, addressCategory: true,
  street: true, district: true, city: true, postalCode: true, country: true, fullText: true, rawAddress: true, addressHash: true,
  source: true, sourceDetail: true, retrievedAt: true, evidenceId: true, evidenceType: true, notes: true,
  isPrimary: true, isMernis: true, isCurrent: true, isCurrentCandidate: true, legalPriority: true, priorityScore: true,
  confidenceLevel: true, confidenceScore: true, riskFlags: true, riskNotes: true,
  verified: true, verifiedAt: true, verifiedSource: true, canApply21_2: true, tk21_2Applied: true,
  tk21_2DoorPostDate: true, tk21_2MuhtarDate: true, tk21_2NoticeDate: true, createdAt: true, updatedAt: true,
} as const satisfies Prisma.DebtorAddressSelect;

/**
 * Bütün adres satırını isteyen okumanın bağımsız değişkeni. Kısıtlı profilde yalnız okunabilen sütunları ister; gelmeyen karar
 * sütunlarını addressLegalStatus UNAVAILABLE diye bildirir, "karar yok" saymaz.
 */
export const addressRows = <T extends true | Prisma.DebtorAddressFindManyArgs>(args: T): T => {
  if (!limited) return args;
  const { include, ...rest }: Prisma.DebtorAddressFindManyArgs = args === true ? {} : args;
  return { ...rest, select: { ...debtorAddress, ...include } } as unknown as T;
};

/** Politika 07'nin CaseCollateral sütunları. S45 ile gelen rehin bilgisi sütunları (malik, ipoteğin niteliği…) listede yoktur. */
const caseCollateral = {
  id: true, tenantId: true, caseId: true, collateralType: true, description: true,
  propertyType: true, propertyAddress: true, propertyCity: true, propertyDistrict: true, tapuInfo: true,
  vehiclePlate: true, vehicleType: true, vehicleBrand: true, vehicleModel: true, vehicleYear: true,
  collateralAmount: true, currency: true, pledgorName: true, pledgorIdentity: true, isPledgorDebtor: true,
  registrationDate: true, registrationNo: true, registrationOffice: true, rank: true, documentId: true,
  notes: true, metadata: true, createdAt: true, updatedAt: true,
} as const satisfies Prisma.CaseCollateralSelect;

/**
 * Bütün teminat satırını isteyen okumanın bağımsız değişkeni. Kısıtlı profilde yalnız okunabilen sütunları ister; gelmeyen rehin
 * bilgisi boş sayılır, rehinli takip belgesi bu nedenle durur.
 * <remarks>Çağrıldığı yerler: CaseCollateralService.findAllByCase(), findOne(); readPledgeRows(); ValidationGateService.</remarks>
 */
export const collateralRows = <T extends object>(args: T): T => (limited ? { ...args, select: caseCollateral } : args);

export const notificationWithCase = { ...notificationQueue, case: { select: { fileNumber: true } } } as const;
export const unmatched = {
  ...bankTransaction, bankAccount: { select: { bankName: true } },
} as const satisfies Prisma.BankTransactionSelect;

/** Aynı yazımda üretilen satırlar tarih ve anı paylaşır; kimlik yazım sırasını izler ve ara bakiye satırlarla uyumlu kalır. */
export const statementLineOrder = [{ lineDate: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }] satisfies Prisma.ClientStatementLineOrderByWithRelationInput[];

export const statementDetail = {
  ...clientStatement,
  lines: { select: clientStatementLine, orderBy: statementLineOrder },
} satisfies Prisma.ClientStatementSelect;

/**
 * Ödemenin kur dayanağı (`CollectionFxConversion`) okunabilir mi? Tam profilde hep; kısıtlı profilde rolün bugünkü hakkına bakılır
 * (ek hak dosyası `scripts/f03-rights-r06-ek.sql` bu sütunları okunur yapabilir).
 * `columns`: çağıranın okuduğu sütunlar (bağlantı sütunuyla); biri bile kapalıysa kayıt hiç istenmez, uç kapanmaz.
 * <remarks>Çağrıldığı yerler: CaseBalanceService.computeCaseBalance(), CaseService.getCaseCollections().</remarks>
 */
export async function readsPaymentRates(db: Pick<Prisma.TransactionClient, '$queryRaw'>, columns: (keyof Prisma.CollectionFxConversionSelect)[]): Promise<boolean> {
  return roleReads(db, 'CollectionFxConversion', ['id', ...columns]);
}

/**
 * Ödemenin kalem dağılımı (`LedgerAllocation`) okunabilir mi? Kısıtlı profilde kapalıdır, ek hak dosyası açar. Kapalıyken faiz motoru
 * dağılımı kendi kuralıyla kurar; kalan borcu doğrulayan denetim ayrıca kapanır, doğrulanmamış borç gösterilmez.
 * <remarks>Çağrıldığı yerler: CaseBalanceService.computeCaseBalance(), CasePaymentPreviewService.preview(), caseAllocationVerified().</remarks>
 */
export const readsLedgerShares = (db: Pick<Prisma.TransactionClient, '$queryRaw'>): Promise<boolean> =>
  roleReads(db, 'LedgerAllocation', ['id', 'ledgerEntryId', 'claimItemId', 'amount', 'debtAmount']);

async function roleReads(db: Pick<Prisma.TransactionClient, '$queryRaw'>, table: Prisma.ModelName, columns: string[]): Promise<boolean> {
  if (!limited) return true;
  const [row] = await db.$queryRaw<{ open: boolean }[]>`
    SELECT bool_and(has_column_privilege(${`public."${table}"`}::text, name, 'SELECT')) AS "open"
      FROM unnest(${columns}::text[]) AS name`;
  return row?.open === true;
}
