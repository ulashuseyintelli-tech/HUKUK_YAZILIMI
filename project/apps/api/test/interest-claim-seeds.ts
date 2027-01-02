import type { PrismaClient } from '@prisma/client';

/**
 * Yalnız test yardımcısı: ana faiz motorunun ölçebildiği sentetik alacak kalemleri.
 * `ACCRUING`: sabit %36,5 → 10.000 anaparada günde tam 10,00 faiz (oran tablosu gerekmez).
 * `INTEREST_FREE`: denetim alanları tam faizsizlik beyanı.
 */
export const INTEREST_FREE = {
  interestAccrualStatus: 'NO_INTEREST', noInterestReason: 'Sentetik faizsiz alacak', noInterestConfirmedById: 'sentetik-kullanici',
  noInterestConfirmedAt: new Date('2026-01-01T00:00:00Z'),
} as const;
export const accruing = (from: string) => ({
  interestAccrualStatus: 'ACCRUES', interestTypeCode: 'COMMERCIAL_FIXED', interestRate: 36.5, interestStartDate: new Date(`${from}T00:00:00Z`),
  interestStartDateProvenance: 'DOCUMENT_DUE_DATE',
} as const);

export async function seedClaimItem(
  db: PrismaClient, scope: { tenantId: string; caseId: string; currency?: string }, itemType: string, amount: number, extra: Record<string, unknown> = {},
): Promise<string> {
  return (await db.claimItem.create({
    data: {
      tenantId: scope.tenantId, caseId: scope.caseId, itemType, originalAmount: amount, demandedAmount: amount, amount, currency: scope.currency ?? 'TRY',
      liableDebtorIds: [], ...extra,
    } as never,
  })).id;
}

/** Sahte motorun ödeme dağılımı: gerçek motor gibi her ödemeyi kalem kalem bildirir; kaynak defterin kendisidir. */
export async function ledgerSteps(db: PrismaClient, caseId: string) {
  const rows = await db.ledgerAllocation.findMany({ where: { ledgerEntry: { caseId, entryType: 'PAYMENT', status: 'CONFIRMED' } }, include: { claimItem: { select: { itemType: true } } } });
  return rows.map((row) => ({
    paymentId: row.ledgerEntryId, claimBucketId: row.claimItemId,
    allocations: [{ category: /INTEREST$/.test(row.claimItem.itemType) ? 'INTEREST' : row.claimItem.itemType, amountAllocated: Number(row.debtAmount ?? row.amount) }],
  }));
}

/**
 * Faiz motoru modülü kurulmadan doğrudan kurulan `SummaryEngineService` için: dosyada işlemiş faiz yoktur (YR-4). Faizin kendisini ölçen
 * testler gerçek motoru kullanır; bu yardımcı yalnız mahsup sırası, borçlu kapsamı ve defter davranışını ölçen fikstürler içindir.
 */
export const noAccruedInterest = {
  computeCaseBalance: async (_tenantId: string, caseId: string, _day: string, db: PrismaClient, options: { withDebtDue?: boolean } = {}) => ({
    source: 'NONE',
    currencyResults: [{
      currency: 'TRY', grossPrincipal: 0,
      // Çok alacaklı dosyada mahsup sırası her asıl alacağın faizini sorar (S22-A)
      result: { totalInterest: 0, finalDebtStates: options.withDebtDue ? (await db.claimItem.findMany({ where: { caseId, itemType: 'PRINCIPAL' } })).map((item) => ({ claimId: item.id, accruedInterest: 0 })) : [], allocations: db?.ledgerAllocation ? await ledgerSteps(db, caseId) : undefined },
    }],
    diagnostics: { fatal: [], warnings: [] }, paymentsInScope: [],
  }),
} as never;

/** Veritabanısız (taklit işlemli) mahsup birim testleri: işlemiş faiz ölçümü "karşılanıyor" döner; ölçümün kendisi kendi testindedir. */
export function withCoveredInterest<T extends object>(service: T): T {
  return Object.assign(service, {
    assessAccruedInterestCoverage: async () => ({ covered: true, reason: null, asOfDate: '2026-01-01', accruedInterest: 0, claimedInterest: 0 }),
  });
}
