import type { CaseLawyerRole, Prisma } from "@prisma/client";
import type { PrismaService } from "../../prisma/prisma.service";
import { CASE_ASSIGNMENT_COUNTED_ROLES, type ActingLawyerResolverService } from "../lawyer/acting-lawyer-resolver.service";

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
      lawyerRank: { not: "INTERN" },
      role: { not: "INTERN" },
      OR: [
        { responsibleForCases: { some: { ...files, tenantId } } },
        { caseLawyers: { some: { role: { in: [...CASE_ASSIGNMENT_COUNTED_ROLES] as CaseLawyerRole[] }, case: { ...files, tenantId } } } },
      ],
    },
  });
  return assigned > 0;
}
