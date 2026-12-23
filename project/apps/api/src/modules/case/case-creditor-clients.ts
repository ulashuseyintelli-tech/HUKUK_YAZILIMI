import type { Prisma } from "@prisma/client";
import { isClientCaseMembershipRole } from "../client/client-case-membership";

/** Dosya satırının alacaklı müvekkil bilgisi (`caseClients` süzülmemiş gelebilir; rol burada denetlenir). */
export interface CaseCreditorRow {
  clientId: string | null;
  caseClients?: ReadonlyArray<{ clientId: string; role: string }>;
}

/**
 * Dosyanın alacaklı müvekkilleri: `Case.clientId` ∪ alacaklı rollü `CaseClient` (CL-R06 üyelik kuralı,
 * client-case-membership.ts). Her müvekkil bir kez; alacaklı olmayan taraf (ör. müdahil) sayılmaz.
 *
 * @remarks Çağrıldığı yerler:
 *  - loadCasePoaCoverage() → CaseService.findAll → GET /cases (`hasValidPoa`)
 *  - ClientCasesReadService.listClientCases → GET /clients/:clientId/cases (`hasMultipleCreditors`)
 */
export function caseCreditorClientIds(row: CaseCreditorRow): string[] {
  const linked = (row.caseClients ?? []).filter((link) => isClientCaseMembershipRole(link.role)).map((link) => link.clientId);
  return [...new Set([...(row.clientId ? [row.clientId] : []), ...linked])];
}

export interface CasePoaRow extends CaseCreditorRow {
  lawyers: ReadonlyArray<{ lawyerId: string }>;
}

/**
 * FINAL R01 D05-4 (owner kararı: B, "HEPSİ") — dosyanın vekâlet durumu: BÜTÜN alacaklı müvekkillerin, dosya
 * avukatlarından en az biriyle geçerli (ACTIVE, etkin, süresi dolmamış) vekâleti varsa olumlu. Yalnız `Case.clientId`'ye
 * bakmak ortak alacaklının eksik vekâletini gizliyordu.
 * Alacaklı müvekkili ya da avukatı olmayan dosyada aranacak vekâlet yoktur → önceki değer (olumlu) korunur.
 *
 * Vekâletler verilen dosyaların tamamı için TEK sorguyla okunur; dosya başına sorgu yoktur.
 *
 * @remarks Çağrıldığı yer: CaseService.findAll → GET /cases. Dosya listesinin "Vekalet Eksik" rozeti, sayacı ve süzgeci
 * yalnız bu değeri okur.
 */
export async function loadCasePoaCoverage(
  db: Pick<Prisma.TransactionClient, "clientPowerOfAttorney">,
  tenantId: string,
  rows: readonly CasePoaRow[],
  now: Date,
): Promise<(row: CasePoaRow) => boolean> {
  const checked = rows.filter((row) => row.lawyers.length > 0 && caseCreditorClientIds(row).length > 0);
  const lawyersByClient = new Map<string, Set<string>>();
  if (checked.length > 0) {
    const lawyerIds = [...new Set(checked.flatMap((row) => row.lawyers.map((link) => link.lawyerId)))];
    const poas = await db.clientPowerOfAttorney.findMany({
      where: {
        tenantId,
        clientId: { in: [...new Set(checked.flatMap(caseCreditorClientIds))] },
        status: "ACTIVE",
        isActive: true,
        lawyers: { some: { lawyerId: { in: lawyerIds } } },
        OR: [{ isLimited: false }, { isLimited: true, validUntil: { gte: now } }],
      },
      select: { clientId: true, lawyers: { where: { lawyerId: { in: lawyerIds } }, select: { lawyerId: true } } },
    });
    for (const poa of poas) {
      const known = lawyersByClient.get(poa.clientId) ?? new Set<string>();
      for (const link of poa.lawyers) known.add(link.lawyerId);
      lawyersByClient.set(poa.clientId, known);
    }
  }
  return (row) =>
    row.lawyers.length === 0 ||
    caseCreditorClientIds(row).every((clientId) => row.lawyers.some((link) => lawyersByClient.get(clientId)?.has(link.lawyerId)));
}
