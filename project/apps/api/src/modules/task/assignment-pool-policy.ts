import type { AssignmentPoolMember, Prisma } from '@prisma/client';
import { approvalIdentityCandidates } from '../../common/approval-identity';
import { stableJsonHash } from '../permission-diagnostics/guided-edge/canonical-json';

type Candidate = { displayName: string; person: number | null; proof: string; role: string };

/** Kart ve hesap kilitlerinden sonra okunan üyelik dayanağı. Kişi kimliği bu çağrının dışına taşınmaz. */
export async function poolPeople(tx: Prisma.TransactionClient, tenantId: string, ids?: string[]) {
  const result = new Map<string, Candidate>();
  const office = await tx.office.findUnique({ where: { tenantId }, select: { id: true } });
  if (!office) return result;
  const card = { id: true, tenantId: true, officeId: true, isActive: true, tckn: true } as const;
  const users = await tx.user.findMany({
    where: { tenantId, isActive: true, role: { not: 'VIEWER' }, ...(ids && { id: { in: ids } }) },
    select: { id: true, name: true, surname: true, role: true, lawyer: { select: card }, staffMember: { select: card } },
    orderBy: [{ name: 'asc' }, { surname: 'asc' }, { id: 'asc' }],
  });
  const events = await tx.auditLog.findMany({
    where: { tenantId, OR: [
      { entityType: 'LAWYER', action: { in: ['LAWYER_DEACTIVATE', 'LAWYER_REACTIVATE'] },
        entityId: { in: users.flatMap(u => u.lawyer ? [u.lawyer.id] : []) } },
      { entityType: 'STAFF', action: { in: ['STAFF_DEACTIVATE', 'STAFF_REACTIVATE'] },
        entityId: { in: users.flatMap(u => u.staffMember ? [u.staffMember.id] : []) } },
    ] },
    select: { id: true, entityId: true, entityType: true }, orderBy: { id: 'asc' },
  });
  const history = new Map<string, string[]>();
  for (const event of events) {
    const key = event.entityType + ':' + event.entityId;
    const rows = history.get(key) ?? [];
    rows.push(event.id);
    history.set(key, rows);
  }
  const persons = new Map<string, number>();
  for (const user of users) {
    const link = user.lawyer ?? user.staffMember;
    if (!link?.isActive || link.tenantId !== tenantId || link.officeId !== office.id || (user.lawyer && user.staffMember)) continue;
    const [identity] = approvalIdentityCandidates(user, tenantId);
    if (identity && !persons.has(identity)) persons.set(identity, persons.size);
    const ref = (user.lawyer ? 'LAWYER:' : 'STAFF:') + link.id;
    result.set(user.id, {
      displayName: (user.name + ' ' + user.surname).trim(), role: user.role,
      person: identity ? persons.get(identity)! : null,
      proof: stableJsonHash({ office: office.id, ref, user: user.id, events: history.get(ref) ?? [] }),
    });
  }
  return result;
}

type Seat = Pick<AssignmentPoolMember, 'position' | 'userId'>;

/** Girdi kalıcı sıra ile gelir. Sorgu kilit sırası, dağıtım sırası değildir. */
export function afterCursor<T extends Seat>(members: T[], cursor: Seat | null) {
  if (!cursor) return members;
  const next = members.findIndex(m => m.position > cursor.position);
  return next < 1 ? members : [...members.slice(next), ...members.slice(0, next)];
}

/** Çift sayılar etkin sıralardır. Son kişi çıkarılırsa ilk kalan ardılının hemen önünü sakla. */
export function retiredPosition(members: Seat[], cursor: Seat, ordered: string[]) {
  const successor = afterCursor(members, cursor).find(m => ordered.includes(m.userId));
  return successor ? ordered.indexOf(successor.userId) * 2 + 1 : 0;
}
