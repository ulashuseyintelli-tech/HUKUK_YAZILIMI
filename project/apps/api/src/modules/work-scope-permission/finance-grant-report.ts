import { PermissionGrantScope, Prisma } from '@prisma/client';
import { clientIdOfFinanceKey, CLIENT_FINANCE_KEY_PREFIX } from './client-finance-scope';
import { CLIENT_FINANCE_MANAGE_KEY, SECOND_FINANCE_APPROVER_KEY, assertFinanceManager } from './second-finance-approver';

/**
 * Owner kararı 31.12.2026, S17 (A) — eski mali izinlerin salt okunur listesi. Hiçbir izni değiştirmez; geri alma kişi kartındadır.
 *
 *  - `grants`: bugün etkin ya da ileride başlayacak her mali izin satırı; `byManager` bugünkü mali yetki sahibinin verip vermediğidir.
 *    Kural gelmeden önce başka bir yöneticinin yazdığı satır burada ayrılır.
 *  - `legacy`: kişi kartında ve dosya ekibinde duran eski mali işaretler. Bunlar müvekkilin mali bilgisini AÇMAZ; ne işe yaradıklarını ekran yazar.
 */
const STAFF_FLAGS = ['canSeeFinance', 'canApproveFinance', 'canPrepareCollectionDisposition'] as const;
const CASE_FLAGS = ['canViewFinance', 'canEditFinance'] as const;

export interface FinanceGrantReport {
  grants: Array<{
    id: string; kind: 'MANAGER' | 'SECOND_APPROVER' | 'CLIENT_VIEW'; effect: string; personName: string; accountActive: boolean; clientName: string | null;
    grantedByName: string; byManager: boolean; reason: string | null; from: string; until: string | null;
  }>;
  legacy: Array<{ cardType: 'LAWYER' | 'STAFF'; cardId: string; personName: string; flags: string[]; caseCount: number | null }>;
}

type Db = Prisma.TransactionClient;
const UNKNOWN = 'Bilinmeyen hesap';
const fullName = (...parts: Array<string | null | undefined>) => parts.filter(Boolean).join(' ');

/** Caller: WorkScopePermissionService.financeGrantReport (GET /office/view-all-permissions/finance-grants). Yetki burada: yalnız mali yetki sahibi. */
export async function readFinanceGrantReport(db: Db, tenantId: string, actorUserId: string): Promise<FinanceGrantReport> {
  await assertFinanceManager(db, tenantId, actorUserId);
  const now = new Date();
  const [rows, staff, caseLinks] = [
    await db.permissionGrant.findMany({
      where: {
        tenantId, scope: PermissionGrantScope.GLOBAL,
        AND: [
          { OR: [{ permissionKey: { in: [CLIENT_FINANCE_MANAGE_KEY, SECOND_FINANCE_APPROVER_KEY] } }, { permissionKey: { startsWith: CLIENT_FINANCE_KEY_PREFIX } }] },
          { OR: [{ validUntil: null }, { validUntil: { gt: now } }] },
        ],
      },
      orderBy: [{ validFrom: 'asc' }, { id: 'asc' }],
      select: { id: true, subjectUserId: true, permissionKey: true, effect: true, grantedByUserId: true, reason: true, validFrom: true, validUntil: true },
    }),
    await db.staffMember.findMany({
      where: { tenantId, isActive: true, OR: STAFF_FLAGS.map((flag) => ({ [flag]: true })) },
      orderBy: [{ firstName: 'asc' }, { id: 'asc' }],
      select: { id: true, firstName: true, lastName: true, canSeeFinance: true, canApproveFinance: true, canPrepareCollectionDisposition: true },
    }),
    await db.caseLawyer.findMany({
      where: { case: { tenantId }, lawyer: { tenantId, isActive: true }, OR: CASE_FLAGS.map((flag) => ({ casePermissions: { path: [flag], equals: true } })) },
      select: { caseId: true, casePermissions: true, lawyer: { select: { id: true, name: true, surname: true } } },
    }),
  ];
  const userIds = [...new Set(rows.flatMap((row) => [row.subjectUserId, row.grantedByUserId]).filter((id): id is string => !!id))];
  const clientIds = [...new Set(rows.flatMap((row) => clientIdOfFinanceKey(row.permissionKey) ?? []))];
  const users = new Map((await db.user.findMany({ where: { tenantId, id: { in: userIds } }, select: { id: true, name: true, surname: true, isActive: true } })).map((user) => [user.id, user]));
  const clients = new Map((await db.client.findMany({
    where: { tenantId, id: { in: clientIds } }, select: { id: true, displayName: true, companyName: true, firstName: true, lastName: true, name: true },
  })).map((client) => [client.id, client.displayName || client.companyName || fullName(client.firstName, client.lastName) || client.name || 'Adsız müvekkil']));
  const userName = (id: string | null) => { const user = id ? users.get(id) : undefined; return user ? fullName(user.name, user.surname) || UNKNOWN : UNKNOWN; };

  const lawyers = new Map<string, FinanceGrantReport['legacy'][number] & { cases: Set<string> }>();
  for (const { caseId, casePermissions, lawyer } of caseLinks) {
    const entry = lawyers.get(lawyer.id) ?? { cardType: 'LAWYER' as const, cardId: lawyer.id, personName: fullName(lawyer.name, lawyer.surname), flags: [], caseCount: 0, cases: new Set<string>() };
    for (const flag of CASE_FLAGS) {
      if ((casePermissions as Record<string, unknown> | null)?.[flag] === true && !entry.flags.includes(flag)) entry.flags.push(flag);
    }
    entry.cases.add(caseId);
    lawyers.set(lawyer.id, entry);
  }
  return {
    grants: rows.map((row) => {
      const clientId = clientIdOfFinanceKey(row.permissionKey);
      return {
        id: row.id, kind: row.permissionKey === CLIENT_FINANCE_MANAGE_KEY ? 'MANAGER' : row.permissionKey === SECOND_FINANCE_APPROVER_KEY ? 'SECOND_APPROVER' : 'CLIENT_VIEW',
        effect: row.effect, personName: userName(row.subjectUserId), accountActive: users.get(row.subjectUserId ?? '')?.isActive === true,
        clientName: clientId ? clients.get(clientId) ?? 'Bulunamayan müvekkil' : null,
        grantedByName: userName(row.grantedByUserId), byManager: row.grantedByUserId === actorUserId, reason: row.reason,
        from: row.validFrom.toISOString(), until: row.validUntil?.toISOString() ?? null,
      };
    }),
    legacy: [
      ...staff.map((card) => ({ cardType: 'STAFF' as const, cardId: card.id, personName: fullName(card.firstName, card.lastName), flags: STAFF_FLAGS.filter((flag) => card[flag]), caseCount: null })),
      ...[...lawyers.values()].map(({ cases, ...entry }) => ({ ...entry, caseCount: cases.size })),
    ],
  };
}
