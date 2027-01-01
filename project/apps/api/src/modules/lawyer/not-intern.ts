import type { Prisma } from "@prisma/client";

/**
 * Stajyer avukat sayılmaz: kartın rütbesi de türü de stajyer olmamalıdır. Tek kural yeri; yeni yetki değildir.
 * <remarks>Çağrıldığı yerler: assigned-lawyer.ts (görevli avukat), isFinanceMessageLawyer (mali ileti), HeldClientMessageService.isResponsible</remarks>
 */
export const notIntern = { lawyerRank: { not: "INTERN" }, role: { not: "INTERN" } } satisfies Prisma.LawyerWhereInput;
