import { randomUUID } from "node:crypto";
import { LawyerRank, PrismaClient } from "@prisma/client";

/**
 * FINAL R03 masraf çekirdeği testlerinin ortak sentetik bürosu (tek kullanımlık PostgreSQL). Her test kendi bürosunu kurar;
 * `cleanupOffices` yalnız verilen büroları siler. Bütün kayıtlar sentetiktir.
 */
export interface OfficeActor {
  /** Hesap rolü; verilmezse USER. */
  role?: "ADMIN" | "USER" | "VIEWER";
  /** Avukat kartının unvanı; verilmezse avukat kartı kurulmaz. */
  rank?: LawyerRank;
  cardActive?: boolean;
  canApproveOfficeActions?: boolean;
  /** Personel kartı (avukat kartı yoksa). */
  staff?: boolean;
}

/** Ortak / yönetici yetkisi isteyen masraf işlemlerinde yetkili sayılan aktörler (F07 K12, F07 K5). */
export const ELIGIBLE_ACTORS: Readonly<Record<string, OfficeActor>> = {
  ortak: { rank: "PARTNER" },
  "yönetici avukat": { rank: "MANAGER" },
};

/** Aynı işlemlerde yetkisiz sayılan aktörler: ADMIN rolü, onaycı işareti ya da pasif ortak kartı yetki vermez. */
export const INELIGIBLE_ACTORS: Readonly<Record<string, OfficeActor>> = {
  avukat: { rank: "LAWYER" },
  "onaycı işaretli avukat": { rank: "LAWYER", canApproveOfficeActions: true },
  "yetkili avukat": { rank: "AUTHORIZED" },
  "stajyer avukat": { rank: "INTERN" },
  personel: { staff: true },
  "kartı olmayan ADMIN": { role: "ADMIN" },
  "kartı pasif ortak": { role: "ADMIN", rank: "PARTNER", cardActive: false },
};

export async function createOffice(db: PrismaClient, label: string): Promise<string> {
  const id = `${label}-${randomUUID().slice(0, 12)}`;
  await db.tenant.create({ data: { id, slug: id, name: "Sentetik büro" } });
  return id;
}

/** Hesap + (verilirse) kart; `caseId` verilirse kart o dosyaya bağlanır (avukat: CaseLawyer, personel: CaseStaff). */
export async function createActor(
  db: PrismaClient, tenantId: string, actor: OfficeActor, caseId?: string,
): Promise<{ userId: string; lawyerId?: string }> {
  const userId = (await db.user.create({
    data: { tenantId, email: `${randomUUID()}@example.test`, name: "Sentetik", surname: "Aktör", role: actor.role ?? "USER" },
  })).id;
  if (actor.staff) {
    const staffMemberId = (await db.staffMember.create({
      data: { tenantId, userId, firstName: "Sentetik", lastName: "Personel", staffType: "MUHASEBE", canApproveFinance: true },
    })).id;
    if (caseId) await db.caseStaff.create({ data: { caseId, staffMemberId, roleOnCase: "MUHASEBE", canView: true } });
  }
  if (!actor.rank) return { userId };
  const lawyerId = (await db.lawyer.create({
    data: {
      tenantId, userId, name: "Sentetik", surname: "Avukat", lawyerRank: actor.rank,
      isActive: actor.cardActive ?? true, canApproveOfficeActions: actor.canApproveOfficeActions ?? false,
    },
  })).id;
  if (caseId) await db.caseLawyer.create({ data: { caseId, lawyerId } });
  return { userId, lawyerId };
}

export async function createClient(db: PrismaClient, tenantId: string): Promise<string> {
  return (await db.client.create({ data: { tenantId, type: "INDIVIDUAL", firstName: "Sentetik", lastName: "Müvekkil" } })).id;
}

/** Avans hesabı OLMAYAN dosya; `links`: dosya–müvekkil bağları (müvekkil, rol). */
export async function createCase(
  db: PrismaClient, tenantId: string, links: ReadonlyArray<readonly [clientId: string, role: string]>, extra: { clientId?: string } = {},
): Promise<string> {
  const caseId = (await db.case.create({
    data: { tenantId, type: "GENERAL_EXECUTION", fileNumber: `R03-${randomUUID().slice(0, 12)}`, currency: "TRY", ...extra },
  })).id;
  for (const [clientId, role] of links) await db.caseClient.create({ data: { caseId, clientId, role } });
  return caseId;
}

/** Büronun masraf, avans, yevmiye ve görevle ilgili bütün satırları (içerikleriyle); "hiçbir satır yazılmadı" ölçümü. */
export async function officeFootprint(db: PrismaClient, tenantId: string) {
  const where = { tenantId };
  const orderBy = { id: "asc" } as const;
  const rows = {
    requests: await db.expenseRequest.findMany({ where, orderBy, include: { requestItems: { orderBy } } }),
    payments: await db.expensePayment.findMany({ where: { expenseRequest: where }, orderBy }),
    reversals: await db.expensePaymentReversal.findMany({ where, orderBy }),
    audits: await db.expenseAuditLog.findMany({ where: { expenseRequest: where }, orderBy }),
    balances: await db.caseBalance.findMany({ where, orderBy }),
    ledger: await db.balanceLedger.findMany({ where, orderBy }),
    journals: await db.accountingJournalEntry.findMany({ where, orderBy }),
    tasks: await db.task.findMany({ where, orderBy }),
    taskEvents: await db.taskHistoryEvent.findMany({ where, orderBy }),
  };
  return JSON.parse(JSON.stringify(rows)) as typeof rows;
}

export async function cleanupOffices(db: PrismaClient, tenantIds: readonly string[]): Promise<void> {
  const where = { tenantId: { in: [...tenantIds] } };
  await db.permissionGrant.deleteMany({ where });
  await db.expensePaymentReversal.deleteMany({ where });
  await db.accountingJournalLine.deleteMany({ where });
  await db.accountingJournalEntry.deleteMany({ where });
  await db.balanceLedger.deleteMany({ where });
  await db.clientNotification.deleteMany({ where });
  await db.expenseRequest.deleteMany({ where });
  await db.caseBalance.deleteMany({ where });
  await db.taskHistoryEvent.deleteMany({ where });
  await db.task.deleteMany({ where });
  await db.case.deleteMany({ where });
  await db.client.deleteMany({ where });
  await db.lawyer.deleteMany({ where });
  await db.staffMember.deleteMany({ where });
  await db.auditLog.deleteMany({ where });
  await db.user.deleteMany({ where });
  await db.tenant.deleteMany({ where: { id: { in: [...tenantIds] } } });
}
