import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { limited } from '../../common/f03-boundary';
import { advanceLimits, advanceNotes } from '../case-balance/advance-sufficiency';
import { clientSelectionRequired, requireLinkedClient } from '../case-balance/balance-ledger-owner';
import { loadCaseOwnership, type CaseOwnership } from '../client-statement/client-statement-case-ownership';

/** Ortak dosyada müvekkilin avansı (S41). Öteki müvekkilin ya da dosya toplamının tutarı bu alanlarda yer almaz. */
export interface SharedCaseAdvance {
  /** Müvekkilin kendi kayıtlı avansı (dağıtım mahsubu hariç); null: hesaplanamadı, nedeni `reason`. */
  registered: string | null;
  /** Yeni gider için kullanılabilir tutar; null: hesaplanamadı, nedeni `reason`. */
  available: string | null;
  reason: string | null;
}

/** Ortak dosyada dosya toplamının / bütün hareketlerin yerine yazılan neden (K-8, talimat tercihi 26.12.2026). */
export const SHARED_CASE_ADVANCE_NOTICE =
  'Dosyada birden çok müvekkil var; bir müvekkilin tutarı ötekine açılmasın diye dosyanın toplam avansı ve bütün hareketleri gösterilmiyor. Müvekkilin kendi avansı muhasebe sayfasındadır.';

/** Kısıtlı profil hareketin sahibini okuyamaz: başka müvekkile ait olabilecek tutar dosyanın müvekkiline yazılmaz (MALI-1). */
export const ADVANCE_OWNER_UNREADABLE_NOTICE =
  'Dosyadaki avans hareketlerinin hangi müvekkile ait olduğu bu kurulumda okunamıyor; bu yüzden avans tutarı ve hareketleri gösterilmiyor.';

/** Callers: CaseBalanceController.getLedger. */
export const unreadableAdvanceRefusal = () => new ForbiddenException({ code: 'ADVANCE_OWNER_UNREADABLE', message: ADVANCE_OWNER_UNREADABLE_NOTICE });

/** Callers: CaseBalanceController.getLedger, BalanceLedgerOwnerService.list. */
export const sharedCaseAdvanceRefusal = () => new ForbiddenException({ code: 'ADVANCE_SHARED_CASE', message: SHARED_CASE_ADVANCE_NOTICE });

const MIXED_CURRENCY = 'Dosyadaki eski bir avans hareketinin para birimi avans hesabınınkinden farklı; müvekkilin avansı hesaplanamadı.';
const LIMITED = 'Dosyada birden çok müvekkil var; müvekkilin avansı bu kurulumda hesaplanamadı.';

/**
 * Dosyada bu müvekkilden başkasının izi varsa müvekkilin avansı ve onun defter satırları; yoksa null (dosya bakiyesi müvekkilindir).
 * Kısıtlı profil sahip tablosunu okuyamaz: ortak dosyada ve avans hareketi olan her dosyada tutar ve satır yerine neden döner.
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
    const { named, ownerUnreadable } = await limitedClients(db, tenantId, caseId);
    if ([...named].some((id) => id !== clientId)) return { advance: LIMITED_ADVANCE, ledgerIds: [] };
    return ownerUnreadable ? { advance: UNREADABLE_ADVANCE, ledgerIds: [] } : null;
  }
  const ownership = await loadCaseOwnership(db, { tenantId, caseId, caseBalanceId });
  return ownership && advanceFrom(ownership, clientId, account);
}

const LIMITED_ADVANCE: SharedCaseAdvance = { registered: null, available: null, reason: LIMITED };
const UNREADABLE_ADVANCE: SharedCaseAdvance = { registered: null, available: null, reason: ADVANCE_OWNER_UNREADABLE_NOTICE };

/**
 * Kısıtlı profilin okuyabildiği müvekkil izleri: dosyaya bağlı olanlar ve masraf taleplerinin adlandırdıkları. Avans hareketi (ya da
 * hareketi görünmeyen bakiye) varsa sahibi, dosya bağı kaldırılmış bir müvekkil olabilir; okunabilen hiçbir kayıt bunu dışlamaz.
 */
async function limitedClients(db: Prisma.TransactionClient, tenantId: string, caseId: string) {
  const file = await db.case.findFirst({
    where: { id: caseId, tenantId },
    select: { clientId: true, caseClients: { select: { clientId: true } }, expenseRequests: { where: { tenantId }, select: { clientId: true }, distinct: ['clientId'] } },
  });
  const linkedClientIds = new Set([file?.clientId, ...(file?.caseClients ?? []).map((c) => c.clientId)].filter((id): id is string => !!id));
  const ownerUnreadable = !!(await db.caseBalance.findFirst({ where: { tenantId, caseId, OR: [{ balance: { not: 0 } }, { ledger: { some: {} } }] }, select: { id: true } }));
  return { linkedClientIds, ownerUnreadable, named: new Set([...linkedClientIds, ...(file?.expenseRequests ?? []).map((r) => r.clientId)]) };
}

function advanceFrom(ownership: CaseOwnership, clientId: string, account?: { balance: Prisma.Decimal; currency: string }) {
  if (!ownership.hasOtherClient(clientId)) return null;
  const ledgerIds = ownership.ledger.filter((row) => row.clientId === clientId).map((row) => row.id);
  const limits = account ? advanceLimits(ownership, clientId, account) : null;
  if (!limits?.own) return { advance: { registered: null, available: null, reason: MIXED_CURRENCY }, ledgerIds };
  const { available, own } = limits;
  const registered = own.spendable.plus(own.unassignedShortfall).toFixed(2);
  return {
    advance: { registered, available: Prisma.Decimal.max(available, 0).toFixed(2), reason: advanceNotes(own) || null },
    ledgerIds,
  };
}

/**
 * Dosya ortak mı, avansın sahibi okunabiliyor mu (kısıtlı profil) ve (istenmişse) seçilen müvekkilin avansı. Yalnız dosya düzeyindeki kapılardan geçmiş okumalar içindir: müvekkilin
 * öteki dosyalarına bakmaz, bu yüzden yalnız kendi dosyasını gören kişi de yanıt alır. Seçilen müvekkil dosyaya bağlı olmalıdır.
 *
 * <remarks>
 * Çağrıldığı yerler (CaseBalanceController): getBalance(), getLedger(), withoutHiddenBalance().
 * </remarks>
 */
export async function readCaseAdvanceView(
  db: Prisma.TransactionClient,
  { tenantId, caseId, clientId }: { tenantId: string; caseId: string; clientId?: string },
): Promise<{ shared: boolean; ownerUnreadable?: boolean; advance?: SharedCaseAdvance }> {
  if (limited) {
    const { linkedClientIds, named, ownerUnreadable } = await limitedClients(db, tenantId, caseId);
    if (clientId !== undefined) requireLinkedClient({ linkedClientIds }, clientId);
    const shared = linkedClientIds.size > 0 && named.size > 1;
    return shared ? { shared, ...(clientId ? { advance: LIMITED_ADVANCE } : {}) } : { shared, ownerUnreadable, ...(ownerUnreadable && clientId ? { advance: UNREADABLE_ADVANCE } : {}) };
  }
  const account = await db.caseBalance.findFirst({ where: { tenantId, caseId }, select: { id: true, balance: true, currency: true } });
  const ownership = await loadCaseOwnership(db, { tenantId, caseId, caseBalanceId: account?.id ?? null });
  if (clientId !== undefined) requireLinkedClient(ownership, clientId);
  const shared = !!ownership && clientSelectionRequired(ownership);
  const own = shared && account && clientId ? advanceFrom(ownership, clientId, account) : null;
  return { shared, ...(own ? { advance: own.advance } : {}) };
}
