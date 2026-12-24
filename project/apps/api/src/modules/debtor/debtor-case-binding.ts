import { NotFoundException } from "@nestjs/common";
import { DebtorType, Prisma } from "@prisma/client";
import { DEBTOR_RECORD_NOT_FOUND, writableDebtorWhere } from "./debtor-case-view-scope.guard";
import { debtorIdentitiesOfType, debtorIdentityWhere, normalizeDebtorIdentityNo } from "./debtor-identity";

/** Dosyaya bağlanacak borçlu; `identityNo` yalnız kaydı göremeyen kullanıcı için gerekir. */
export type DebtorBindingLink = { debtorId: string; identityNo?: string | null; debtorType?: string | null };

/**
 * İstekte borçlu id'si yerine geçen başvuru: istemci görünmeyen kaydın id'sini bilmez (ret yanıtı da söylemez), kendi ürettiği
 * `kimlik-ref:<ayırt edici>` değerini `debtorId` olarak kullanır ve aynı satırda kimlik numarası ile borçlu türünü yollar.
 */
export const DEBTOR_IDENTITY_REF_PREFIX = "kimlik-ref:";

/**
 * Başvuruları büronun kayıtlı borçlusuna çözer: başvuru → Debtor.id. Başvuru yoksa sorgu yapılmaz. Aynı kimlikte birden çok eski kayıt varsa
 * aktöre görünen, yoksa en eski kayıt seçilir. Eşleşme yoksa ya da numara / tür eksikse var olmayan borçluyla aynı 404.
 * Çağıranlar: CaseService.create (POST /cases), CaseDebtorService.addDebtorToCase.
 */
export async function resolveIdentityReferences(
  db: Prisma.TransactionClient, tenantId: string, links: readonly DebtorBindingLink[], visibleCase: Prisma.CaseWhereInput | undefined,
): Promise<Map<string, string>> {
  const resolved = new Map<string, string>();
  for (const link of links) {
    if (!link.debtorId?.startsWith(DEBTOR_IDENTITY_REF_PREFIX) || resolved.has(link.debtorId)) continue;
    let found: { id: string } | null = null;
    for (const identity of debtorIdentitiesOfType(link.debtorType as DebtorType, link.identityNo)) {
      const match = await debtorIdentityWhere(db, tenantId, identity);
      const pick = (extra: Prisma.DebtorWhereInput) =>
        db.debtor.findFirst({ where: { AND: [match!, extra], tenantId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { id: true } });
      found = (visibleCase ? await pick(writableDebtorWhere(tenantId, visibleCase)) : null) ?? (await pick({}));
      if (found) break;
    }
    if (!found) throw new NotFoundException(DEBTOR_RECORD_NOT_FOUND.debtor);
    resolved.set(link.debtorId, found.id);
  }
  return resolved;
}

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
    select: { id: true, tckn: true, vkn: true, detsisNo: true, deceasedTckn: true, identityNo: true },
  });
  const known = new Map(rows.map((row) => [row.id, [row.tckn, row.vkn, row.detsisNo, row.deceasedTckn, row.identityNo].map(normalizeDebtorIdentityNo)]));
  for (const link of links) {
    if (!hidden.includes(link.debtorId)) continue;
    const given = normalizeDebtorIdentityNo(link.identityNo);
    if (!given || !known.get(link.debtorId)?.includes(given)) throw new NotFoundException(DEBTOR_RECORD_NOT_FOUND.debtor);
  }
  return hidden;
}
