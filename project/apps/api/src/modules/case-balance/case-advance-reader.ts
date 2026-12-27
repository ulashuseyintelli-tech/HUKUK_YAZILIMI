import { Prisma, type PrismaClient } from '@prisma/client';
import { loadCaseOwnership, type CaseOwnership } from '../client-statement/client-statement-case-ownership';

export interface CaseAdvance {
  /** Dosyanın avans hesabı; yoksa null. */
  account: { id: string; balance: Prisma.Decimal; currency: string } | null;
  /** Dosya yoksa null. */
  ownership: CaseOwnership | null;
}

/**
 * Dosyanın avans bakiyesi ile hareketlerinin sahipleri, BİRLİKTE (M-1). İkisi ayrı anda okunursa araya giren masraf ödemesi yarım
 * görülür ve sahibi belirsiz açık sayılır: müvekkilin avansı yanlış çıkar. Ödeme avans kilidini değil yalnız hesap satırını tutar.
 *
 * - `lock` (yazan işlem, `lockCaseAdvance`'tan SONRA): hesap satırı gider ve ödeme geri almayla aynı kipte kilitlenir, sonra okunur.
 * - İşlem dışı istemci: tek tutarlı görüntü (REPEATABLE READ); satır kilidi ve yazma hakkı gerektirmez.
 * - İşlem içinde kilitsiz: çağıranın kendi görüntüsü. Tutarlılık çağırandadır; yalnız REPEATABLE READ okuma işlemi kullanır.
 *
 * Kısıtlı kurulum hareketin sahibini okuyamaz; çağıranlar o profilde buraya gelmez.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - BalanceLedgerOwnerService.load() → liste ve önizleme (görüntü), talep ve onay (kilit)
 * - CaseBalanceService.assertSpendable() → ortak dosyada gider (kilit)
 * - shared-case-advance → müvekkil carisi ve dosya bakiyesi ucu (görüntü)
 * - StageTriggerService.handleUyapPrepare() → UYAP hazırlığı (görüntü)
 * </remarks>
 */
export async function readCaseAdvance(
  db: Prisma.TransactionClient | PrismaClient,
  { tenantId, caseId, lock = false }: { tenantId: string; caseId: string; lock?: boolean },
): Promise<CaseAdvance> {
  const read = async (tx: Prisma.TransactionClient): Promise<CaseAdvance> => {
    const account = await tx.caseBalance.findFirst({ where: { tenantId, caseId }, select: { id: true, balance: true, currency: true } });
    return { account, ownership: await loadCaseOwnership(tx, { tenantId, caseId, caseBalanceId: account?.id ?? null }) };
  };
  if ('$transaction' in db && typeof db.$transaction === 'function') {
    if (lock) throw new Error('readCaseAdvance: kilitli okuma yazan işlemin içinde yapılır');
    return db.$transaction(read, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, maxWait: 5000, timeout: 20000 });
  }
  if (lock) await db.$executeRaw`SELECT "id" FROM "CaseBalance" WHERE "caseId" = ${caseId} AND "tenantId" = ${tenantId} FOR NO KEY UPDATE`;
  return read(db);
}
