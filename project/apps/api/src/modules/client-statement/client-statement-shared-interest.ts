import { ClientStatementLineType, type Prisma } from '@prisma/client';
import { loadCaseOwnership, type CaseOwnership } from './client-statement-case-ownership';
import { interestAmountsVerified } from '../template-engine/verified-interest-rate';
import { toClientSafeFileReference, type ClientStatementRenderV1 } from './client-statement-render.contract';

/** Aylık teslim nedeni: belge ortak dosyanın toplam faizini ya da doğrulanmamış faiz tutarını taşıyor; gönderilmez, güncel kuralla yenilenmesi gerekir. */
export const STATEMENT_RENEWAL_REQUIRED = 'statement-renewal-required';

/** Etkilenen set güncel kuralla neden yenilenemedi: dönemde müvekkile ait kayıt yok ya da kaynak kayıtlar yeni belgeye izin vermiyor. */
export type StatementRenewalBlock = 'EMPTY_PERIOD' | 'SOURCE_REFUSED';

export interface InterestStatement {
  readonly caseId: string | null;
  readonly clientId: string;
  readonly lines?: readonly { readonly lineType: string; readonly caseId: string | null; readonly refId?: string | null }[];
}

export interface InterestSet {
  readonly clientId: string;
  readonly createdAt: Date;
  readonly sourceCaseIds: readonly string[];
  /** Faiz satırlarının dosyaları; belgede faiz satırı varken boşsa set bu bağdan önce üretilmiştir. */
  readonly interestCaseIds: readonly string[];
  readonly documents: readonly { readonly render: unknown }[];
}

/** Para birimi başına eski set, doğrulanmamış oranla hesaplanan faiz tutarı taşıyor mu? (soru 56-A) Uyarıyla iner; müvekkile gönderilmez. */
export function carriesUnverifiedInterest(documents: InterestSet['documents']): boolean {
  return !interestAmountsVerified() && documents.some((doc) => (doc.render as ClientStatementRenderV1).lines.some((line) => line.informationalAmount !== null));
}

/**
 * K1-B / K3-A — üretilmiş ekstre, müvekkilin TEK müvekkili olmadığı bir dosyanın toplam tahakkuk faizini taşıyor mu? Yalnız okur.
 * Dosya kalıcı kimliğiyle bulunur; kimliği kurulamayan ya da bugün bulunamayan dosya ortak sayılır (kapsayan yön).
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ClientStatementReviewService.list() → etkilenen ekstre listesi
 * - ClientStatementMonthlyDeliveryService → aylık yenileme ve teslim kapısı (genel ekstre)
 * - ClientStatementNativeService.ensureMonthly(), ClientStatementNativeMonthlyService.deliver() → para birimi başına set
 * </remarks>
 */
export function sharedInterestCheck(db: Prisma.TransactionClient, tenantId: string) {
  const files = new Map<string, Promise<CaseOwnership | null>>();
  const ownership = async (caseId: string) => {
    const balance = await db.caseBalance.findFirst({ where: { tenantId, caseId }, select: { id: true } });
    return loadCaseOwnership(db, { tenantId, caseId, caseBalanceId: balance?.id ?? null });
  };
  const shared = async (caseId: string, clientId: string): Promise<boolean> => {
    if (!files.has(caseId)) files.set(caseId, ownership(caseId));
    return (await files.get(caseId))?.hasOtherClient(clientId) ?? true;
  };
  const anyShared = async (caseIds: Iterable<string | null>, clientId: string): Promise<boolean> => {
    for (const caseId of caseIds) if (!caseId || (await shared(caseId, clientId))) return true;
    return false;
  };

  return {
    shared,
    /** Dosya ya da genel ekstre: faiz satırı dosyasını `refId` / `caseId` ile taşır. */
    statement: (s: InterestStatement): Promise<boolean> =>
      anyShared(
        new Set((s.lines ?? []).filter((line) => line.lineType === ClientStatementLineType.INFORMATIONAL_ACCRUED_INTEREST).map((line) => s.caseId ?? line.caseId ?? line.refId ?? null)),
        s.clientId,
      ),
    /** Para birimi başına set: belge metni yalnız dosya numarası taşır; dosya `interestCaseIds`ten, eski sette numara geçmişinden bulunur. */
    async set(set: InterestSet): Promise<boolean> {
      const interest = set.documents.flatMap((doc) => (doc.render as ClientStatementRenderV1).lines.filter((line) => line.informationalAmount !== null));
      if (interest.length === 0) return false;
      if (set.interestCaseIds.length > 0) return anyShared(set.interestCaseIds, set.clientId);
      if (!(await anyShared(set.sourceCaseIds, set.clientId))) return false;
      const numbers = new Set(interest.map((line) => line.fileReference?.value ?? null));
      const sole = await soleFilesByNumber(db, tenantId, set, shared);
      return [...numbers].some((number) => number === null || !sole.has(number));
    },
  };
}

/**
 * Eski set: belge üretildiği anda numarası bu olduğu KANITLANAN tek müvekkilli kaynak dosyaların numaraları. Numara büroda tekildir;
 * dosya kaydı setten sonra hiç değişmemişse ya da değişiklik izi numaranın o günden beri aynı olduğunu gösteriyorsa kanıtlıdır.
 */
async function soleFilesByNumber(
  db: Prisma.TransactionClient,
  tenantId: string,
  set: InterestSet,
  shared: (caseId: string, clientId: string) => Promise<boolean>,
): Promise<Set<string>> {
  const cases = await db.case.findMany({ where: { tenantId, id: { in: [...set.sourceCaseIds] } }, select: { id: true, fileNumber: true, updatedAt: true } });
  const proven = new Set<string>();
  for (const file of cases) {
    const number = toClientSafeFileReference(file.fileNumber)?.value;
    if (!number || (await shared(file.id, set.clientId))) continue;
    if (file.updatedAt > set.createdAt) {
      const trail = (await db.auditLog.findMany({
        where: { tenantId, entityType: 'CASE', entityId: file.id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { createdAt: true, newValues: true },
      })).flatMap(({ createdAt, newValues }) => {
        const value = (newValues as { fileNumber?: unknown } | null)?.fileNumber;
        return typeof value === 'string' ? [{ createdAt, value }] : [];
      });
      const before = trail.filter((entry) => entry.createdAt <= set.createdAt).pop();
      if (before?.value !== file.fileNumber || trail.some((entry) => entry.createdAt > set.createdAt && entry.value !== file.fileNumber)) continue;
    }
    proven.add(number);
  }
  return proven;
}
