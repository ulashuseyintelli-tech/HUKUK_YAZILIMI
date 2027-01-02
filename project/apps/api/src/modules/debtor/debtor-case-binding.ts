import { ConflictException, NotFoundException } from "@nestjs/common";
import { DebtorType, Prisma } from "@prisma/client";
import { DEBTOR_RECORD_NOT_FOUND, debtorScopeWhere } from "./debtor-case-view-scope.guard";
import { debtorIdentitiesOfType, debtorIdentityWhere } from "./debtor-identity";

/** Dosyaya bağlanacak borçlu; `identityNo` ve `debtorType` yalnız kimlik başvurusunda okunur. */
export type DebtorBindingLink = { debtorId: string; identityNo?: string | null; debtorType?: string | null };

/**
 * İstekte borçlu id'si yerine geçen başvuru: `debtorId` yerine `kimlik-ref:<ayırt edici>`, aynı satırda kimlik numarası ile borçlu türü.
 * Ekran artık üretmez; önceden saklanmış taslaklar taşıyabilir.
 */
export const DEBTOR_IDENTITY_REF_PREFIX = "kimlik-ref:";

/**
 * Başvuruları aktörün GÖRDÜĞÜ kayıtlı borçluya çözer: başvuru → Debtor.id. Başvuru yoksa sorgu yapılmaz; birden çok kayıt varsa en eskisi
 * seçilir. Eşleşme yoksa, numara / tür eksikse ya da kayıt aktöre görünmüyorsa var olmayan borçluyla aynı 404 (R06b S25: numarayı bilmek
 * görünmeyen kaydı bağlatmaz).
 * Çağıranlar: CaseService.create (POST /cases), CaseDebtorService.addDebtorToCase.
 */
export async function resolveIdentityReferences(
  db: Prisma.TransactionClient, tenantId: string, actorUserId: string | undefined, links: readonly DebtorBindingLink[],
  visibleCase: Prisma.CaseWhereInput | undefined,
): Promise<Map<string, string>> {
  const resolved = new Map<string, string>();
  for (const link of links) {
    if (!link.debtorId?.startsWith(DEBTOR_IDENTITY_REF_PREFIX) || resolved.has(link.debtorId)) continue;
    let found: { id: string } | null = null;
    for (const identity of debtorIdentitiesOfType(link.debtorType as DebtorType, link.identityNo)) {
      const match = await debtorIdentityWhere(db, tenantId, identity);
      found = await db.debtor.findFirst({
        where: { AND: [match!, await debtorScopeWhere(db, tenantId, actorUserId, visibleCase)], tenantId },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { id: true },
      });
      if (found) break;
    }
    if (!found) throw new NotFoundException(DEBTOR_RECORD_NOT_FOUND.debtor);
    resolved.set(link.debtorId, found.id);
  }
  return resolved;
}

/** Verilen borçlulardan aktöre görünmeyenler (8-A). `visibleCase` yok = bayrak kapalı → hiçbiri. */
export async function debtorIdsOutsideViewScope(
  db: Prisma.TransactionClient, tenantId: string, actorUserId: string | undefined, debtorIds: string[],
  visibleCase: Prisma.CaseWhereInput | undefined,
): Promise<string[]> {
  if (!visibleCase || !debtorIds.length) return [];
  const visible = await db.debtor.findMany({
    where: { id: { in: debtorIds }, ...(await debtorScopeWhere(db, tenantId, actorUserId, visibleCase)) },
    select: { id: true },
  });
  const seen = new Set(visible.map((row) => row.id));
  return debtorIds.filter((id) => !seen.has(id));
}

/**
 * R06b S25 — görünmeyen borçlu dosyaya bağlanamaz; kimlik numarasını ya da id'sini bilmek yetmez. Var olmayan borçluyla aynı 404.
 * Çağıranlar: CaseService.create (POST /cases; işlem öncesinde ve bağ yazılırken), CaseDebtorService.addDebtorToCase.
 */
export async function assertDebtorsInViewScope(
  db: Prisma.TransactionClient, tenantId: string, actorUserId: string | undefined, debtorIds: string[],
  visibleCase: Prisma.CaseWhereInput | undefined,
): Promise<void> {
  const hidden = await debtorIdsOutsideViewScope(db, tenantId, actorUserId, [...new Set(debtorIds)], visibleCase);
  if (hidden.length) throw new NotFoundException(DEBTOR_RECORD_NOT_FOUND.debtor);
}

/** Denetim izi eylemi: yazma, aktöre görünmeyen bir borçlunun kimliğiyle çakıştığı için reddedildi. Kullanıcıya nedeni söylenmez. */
export const DEBTOR_REVIEW_REQUIRED = "DEBTOR_REVIEW_REQUIRED";

/**
 * R06b S25 — görünmeyen borçluyla çakışan yazmanın tek yanıtı: kaydın varlığı, görünürlüğü ya da dosyası söylenmez. İnceleyecek yetkili
 * hangi kaydın çakıştığını denetim izinden görür.
 * Çağıranlar: DebtorService.create / update, CaseService.resolveInlinePartiesInTx.
 */
export function debtorReviewRequired(): ConflictException {
  return new ConflictException({
    code: DEBTOR_REVIEW_REQUIRED,
    message: "Bu işlem için yetkili incelemesi gerekiyor. Kayıt yapılmadı; büro yöneticinize başvurun.",
  });
}
