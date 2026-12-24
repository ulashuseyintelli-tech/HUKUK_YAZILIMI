import { NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { DEBTOR_RECORD_NOT_FOUND, writableDebtorWhere } from "./debtor-case-view-scope.guard";

/** Dosyaya bağlanacak borçlu; `identityNo` yalnız kaydı göremeyen kullanıcı için gerekir. */
export type DebtorBindingLink = { debtorId: string; identityNo?: string | null };

export const CASE_DEBTOR_BOUND_OUTSIDE_VIEW_SCOPE = "CASE_DEBTOR_BOUND_OUTSIDE_VIEW_SCOPE";

/** Verilen borçlulardan aktöre görünmeyenler (8-A). `visibleCase` yok = bayrak kapalı → hiçbiri. */
export async function debtorIdsOutsideViewScope(
  db: Prisma.TransactionClient, tenantId: string, debtorIds: string[], visibleCase: Prisma.CaseWhereInput | undefined,
): Promise<string[]> {
  if (!visibleCase || !debtorIds.length) return [];
  const visible = await db.debtor.findMany({
    where: { id: { in: debtorIds }, ...writableDebtorWhere(tenantId, visibleCase) },
    select: { id: true },
  });
  const seen = new Set(visible.map((row) => row.id));
  return debtorIds.filter((id) => !seen.has(id));
}

/**
 * FINAL R04 8-A — görünmeyen borçlu dosyaya ancak onun kimlik numarasını (TCKN / VKN / DETSİS) bilen kullanıcı tarafından bağlanır: aynı kişi
 * için ikinci borçlu kaydı açılmaz, yalnız kimlik (id) bilmek de kaydı açmaz. Eşleşmeyen istek var olmayan borçluyla aynı 404'ü alır.
 * Çağıranlar: CaseService.validateDebtorOwnershipBeforeCreate (POST /cases), CaseDebtorService.addDebtorToCase.
 */
export async function assertHiddenDebtorsIdentified(
  db: Prisma.TransactionClient, tenantId: string, links: DebtorBindingLink[], visibleCase: Prisma.CaseWhereInput | undefined,
): Promise<string[]> {
  const hidden = await debtorIdsOutsideViewScope(db, tenantId, [...new Set(links.map((link) => link.debtorId))], visibleCase);
  if (!hidden.length) return hidden;
  const rows = await db.debtor.findMany({
    where: { tenantId, id: { in: hidden } },
    select: { id: true, tckn: true, vkn: true, detsisNo: true, identityNo: true },
  });
  const known = new Map(rows.map((row) => [row.id, [row.tckn, row.vkn, row.detsisNo, row.identityNo]]));
  for (const link of links) {
    if (!hidden.includes(link.debtorId)) continue;
    const given = typeof link.identityNo === "string" ? link.identityNo.trim() : "";
    if (!given || !known.get(link.debtorId)?.includes(given)) throw new NotFoundException(DEBTOR_RECORD_NOT_FOUND.debtor);
  }
  return hidden;
}
