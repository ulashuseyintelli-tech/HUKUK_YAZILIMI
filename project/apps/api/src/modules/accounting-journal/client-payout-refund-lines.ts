import { Prisma } from '@prisma/client';

/**
 * Müvekkilin geri ödediği tutarlar. Ödeme kaydı (`ClientPayout`) değişmez ve silinmez; iade, takip "iade edildi" (REFUND) diye
 * kapatılırken yazılan yevmiye fişidir. Ödemeyi borçtan düşen her okuyucu iadeyi AYNI satırdan geri ekler: ekstre, özet, ödenebilir
 * tutar ve mizan böylece ayrışmaz. Kaynağın yevmiye olması bilinçlidir: kısıtlı profil iade takip tablosunu okuyamaz, bu sütunları okur.
 */
export interface PayoutRefundScope {
  readonly tenantId: string;
  readonly caseClientId: string | { in: string[] };
  readonly caseId?: string;
  readonly currency?: string;
  readonly postedAt?: Prisma.DateTimeFilter;
}

export interface PayoutRefundRow {
  readonly id: string;
  readonly amount: Prisma.Decimal;
  readonly currency: string;
  readonly caseId: string | null;
  readonly caseClientId: string | null;
  readonly journalEntry: { readonly postedAt: Date };
}

const ZERO = new Prisma.Decimal(0);

const refundLines = ({ postedAt, ...line }: PayoutRefundScope): Prisma.AccountingJournalLineWhereInput => ({
  ...line,
  accountCode: 'CLIENT_PAYABLE',
  journalEntry: { tenantId: line.tenantId, sourceType: 'CLIENT_PAYOUT', sourceAction: 'refunded', ...(postedAt ? { postedAt } : {}) },
});

/**
 * <remarks>
 * Çağrıldığı yerler: ClientSettlementReadService (ödenebilir tutar, özet), ClientPayoutService.planPayoutAllocations(),
 * ClientStatementService (dosya ve müvekkil ekstresinin devri).
 * </remarks>
 */
export async function sumPayoutRefunds(db: Prisma.TransactionClient, scope: PayoutRefundScope): Promise<Prisma.Decimal> {
  const total = await db.accountingJournalLine.aggregate({ _sum: { amount: true }, where: refundLines(scope) });
  return total._sum.amount ?? ZERO;
}

/** <remarks>Çağrıldığı yerler: ClientSettlementReadService (hareketler), ClientStatementService (dönem satırları).</remarks> */
export async function listPayoutRefunds(db: Prisma.TransactionClient, scope: PayoutRefundScope): Promise<PayoutRefundRow[]> {
  return db.accountingJournalLine.findMany({
    where: refundLines(scope),
    select: { id: true, amount: true, currency: true, caseId: true, caseClientId: true, journalEntry: { select: { postedAt: true } } },
    orderBy: { id: 'asc' },
  });
}
