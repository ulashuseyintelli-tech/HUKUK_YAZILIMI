import type { CaseLawyerRole, Prisma } from "@prisma/client";
import type { PrismaService } from "../../prisma/prisma.service";
import { CASE_ASSIGNMENT_COUNTED_ROLES, type ActingLawyerResolverService } from "../lawyer/acting-lawyer-resolver.service";

const countsForCase = { role: { in: [...CASE_ASSIGNMENT_COUNTED_ROLES] as CaseLawyerRole[] } };
const notIntern = { lawyerRank: { not: "INTERN" }, role: { not: "INTERN" } } satisfies Prisma.LawyerWhereInput;

/** Dosyada görevli sayılan en az bir avukat var mı (isAssignedLawyer ile aynı kural, kullanıcıdan bağımsız). */
export async function hasAssignedLawyer(tx: Prisma.TransactionClient, tenantId: string, caseId: string): Promise<boolean> {
  const files = { id: caseId, tenantId };
  return (await tx.lawyer.count({ where: { ...notIntern, OR: [{ responsibleForCases: { some: files } }, { caseLawyers: { some: { ...countsForCase, case: files } } }] } })) > 0;
}

/**
 * Kullanıcı, süzgece uyan dosyalardan en az birinde görevli etkin avukat mı (R06b S21 K2; tek kural yeri). Görevli: dosya sorumlusu ya da
 * geçerli avukat ataması (CASE_ASSIGNMENT_COUNTED_ROLES); stajyer, yardımcı rolü, personel ve yönetici rolü tek başına yetmez.
 */
export async function isAssignedLawyer(
  tx: Prisma.TransactionClient, resolver: ActingLawyerResolverService | undefined, tenantId: string, userId: string | undefined, files: Prisma.CaseWhereInput,
): Promise<boolean> {
  const acting = userId ? await resolver?.tryResolve({ userId, tenantId }, tx as unknown as PrismaService) : undefined;
  if (!acting?.resolved) return false;
  const assigned = await tx.lawyer.count({
    where: {
      id: acting.actingLawyer.lawyerId,
      ...notIntern,
      OR: [
        { responsibleForCases: { some: { ...files, tenantId } } },
        { caseLawyers: { some: { ...countsForCase, case: { ...files, tenantId } } } },
      ],
    },
  });
  return assigned > 0;
}
