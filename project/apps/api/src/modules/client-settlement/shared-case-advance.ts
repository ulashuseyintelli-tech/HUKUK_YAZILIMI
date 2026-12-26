import { Prisma } from '@prisma/client';
import { limited } from '../../common/f03-boundary';
import { advanceLimits, advanceNotes } from '../case-balance/advance-sufficiency';
import { loadCaseOwnership } from '../client-statement/client-statement-case-ownership';

/** Ortak dosyada müvekkilin avansı (S41). Öteki müvekkilin ya da dosya toplamının tutarı bu alanlarda yer almaz. */
export interface SharedCaseAdvance {
  /** Müvekkilin kendi kayıtlı avansı (dağıtım mahsubu hariç); null: hesaplanamadı, nedeni `reason`. */
  registered: string | null;
  /** Yeni gider için kullanılabilir tutar; null: sayı yazılmadı, nedeni `reason`. */
  available: string | null;
  reason: string | null;
}

const FILE_BOUND = 'Kullanılabilir tutar dosyanın avans bakiyesiyle sınırlı; öteki müvekkillerin bilgisi korunduğu için tutarı yazılmadı.';
const MIXED_CURRENCY = 'Dosyadaki eski bir avans hareketinin para birimi avans hesabınınkinden farklı; müvekkilin avansı hesaplanamadı.';
const LIMITED = 'Dosyada birden çok müvekkil var; müvekkilin avansı bu kurulumda hesaplanamadı.';

/**
 * Dosyada bu müvekkilden başkasının izi varsa müvekkilin avansı ve onun defter satırları; yoksa null (dosya bakiyesi müvekkilindir).
 * Kısıtlı profil sahip tablosunu okuyamaz: ortak dosyada tutar ve satır yerine neden döner.
 *
 * <remarks>
 * Çağrıldığı yerler (ClientSettlementReadService):
 * - getClientAccountingSummary() → dosya satırı ve avans toplamı
 * - getClientAccountingMovements() → hangi avans hareketlerinin listeleneceği (`account` verilmez)
 * </remarks>
 */
export async function readSharedCaseAdvance(
  db: Prisma.TransactionClient,
  scope: { tenantId: string; caseId: string; clientId: string; caseBalanceId: string; account?: { balance: Prisma.Decimal; currency: string } },
): Promise<{ advance: SharedCaseAdvance; ledgerIds: string[] } | null> {
  const { tenantId, caseId, clientId, caseBalanceId, account } = scope;
  if (limited) {
    const file = await db.case.findFirst({
      where: { id: caseId, tenantId },
      select: { clientId: true, caseClients: { select: { clientId: true } }, expenseRequests: { where: { tenantId }, select: { clientId: true }, distinct: ['clientId'] } },
    });
    const others = [file?.clientId, ...(file?.caseClients ?? []).map((c) => c.clientId), ...(file?.expenseRequests ?? []).map((r) => r.clientId)];
    return others.some((id) => id && id !== clientId) ? { advance: { registered: null, available: null, reason: LIMITED }, ledgerIds: [] } : null;
  }
  const ownership = await loadCaseOwnership(db, { tenantId, caseId, caseBalanceId });
  if (!ownership?.hasOtherClient(clientId)) return null;
  const ledgerIds = ownership.ledger.filter((row) => row.clientId === clientId).map((row) => row.id);
  const limits = account ? advanceLimits(ownership, clientId, account) : null;
  if (!limits?.own) return { advance: { registered: null, available: null, reason: MIXED_CURRENCY }, ledgerIds };
  const { available, own } = limits;
  const registered = own.spendable.plus(own.unassignedShortfall).toFixed(2);
  // K-8: dosya bakiyesi belirliyorsa sayı, öteki müvekkilin eksisini farktan ele verir.
  if (available.lt(own.spendable)) return { advance: { registered, available: null, reason: FILE_BOUND }, ledgerIds };
  return {
    advance: { registered, available: Prisma.Decimal.max(available, 0).toFixed(2), reason: advanceNotes(available, own) || null },
    ledgerIds,
  };
}
