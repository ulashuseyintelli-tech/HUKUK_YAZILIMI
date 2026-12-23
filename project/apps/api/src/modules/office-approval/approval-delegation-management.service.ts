import { Injectable } from '@nestjs/common';
import { Prisma, type ApprovalDelegation } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import {
  DELEGABLE_ACTIONS, decisionTime, delegationPrincipals, lockApprovalPeople,
} from './approval-delegation-policy';
import { approvalRefusal } from './office-approval-refusal';

export interface CreateDelegationInput {
  delegateUserId: string;
  actionCodes: string[];
  startsAt: string;
  endsAt: string;
}

type Principals = Awaited<ReturnType<typeof delegationPrincipals>>;
type DelegationStatus = 'REVOKED' | 'EXPIRED' | 'INVALID' | 'SCHEDULED' | 'ACTIVE';

const actorNotEligible = () => approvalRefusal(403, 'APPROVAL_DELEGATION_ACTOR_NOT_ELIGIBLE', 'Yetkiniz yok');
const delegationNotFound = () => approvalRefusal(404, 'APPROVAL_DELEGATION_NOT_FOUND', 'Devir bulunamadı.');

function requireActor(tenantId: string, actorUserId: string) {
  if (!tenantId || !actorUserId) throw actorNotEligible();
}

export const WITH_TIME_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/;

function timestamp(value: string) {
  // Saat dilimi belirtilmeyen zamanı sunucunun yerel saatine göre yorumlama.
  if (typeof value !== 'string' || !WITH_TIME_ZONE.test(value) || !Number.isFinite(Date.parse(value))) {
    throw approvalRefusal(400, 'APPROVAL_DELEGATION_TIME_INVALID', 'Saat dilimi içeren bir tarih ve saat girin.');
  }
  return new Date(value);
}

function state(row: ApprovalDelegation, people: Principals, now: Date): DelegationStatus {
  if (row.revokedAt) return 'REVOKED';
  if (row.endsAt <= now) return 'EXPIRED';
  const owner = people.get(row.delegatorUserId);
  const delegate = people.get(row.delegateUserId);
  if (!owner?.direct || !delegate || owner.person === delegate.person ||
      owner.proof !== row.delegatorProof || delegate.proof !== row.delegateProof) return 'INVALID';
  return row.startsAt > now ? 'SCHEDULED' : 'ACTIVE';
}

// Kimlik kanıtlarını, geçici kişi anahtarını ve kiracının diğer hesap bilgilerini taşımaz.
function present(row: ApprovalDelegation, people: Principals, now: Date) {
  const name = (id: string, proof: string) => {
    const principal = people.get(id);
    return principal?.proof === proof ? [principal.name, principal.surname].join(' ').trim() : null;
  };
  return {
    delegatorName: name(row.delegatorUserId, row.delegatorProof),
    delegateName: name(row.delegateUserId, row.delegateProof),
    id: row.id, delegatorUserId: row.delegatorUserId, delegateUserId: row.delegateUserId,
    actionCodes: row.actionCodes, startsAt: row.startsAt, endsAt: row.endsAt,
    revokedAt: row.revokedAt, createdAt: row.createdAt, status: state(row, people, now),
  };
}

@Injectable()
export class ApprovalDelegationManagementService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  /** Çağrıldığı yerler: ApprovalDelegationController.list() -> GET /approval-delegations. */
  async list(tenantId: string, actorUserId: string) {
    requireActor(tenantId, actorUserId);
    return this.prisma.$transaction(async tx => {
      const rows = await tx.approvalDelegation.findMany({
        where: { tenantId, OR: [{ delegatorUserId: actorUserId }, { delegateUserId: actorUserId }] },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      });
      const ids = new Set([actorUserId, ...rows.flatMap(row => [row.delegatorUserId, row.delegateUserId])]);
      const people = await delegationPrincipals(tx, tenantId, [...ids]);
      if (!people.has(actorUserId)) throw actorNotEligible();
      const now = await decisionTime(tx);
      return rows.map(row => present(row, people, now));
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  /** Çağrıldığı yerler: ApprovalDelegationController.candidates() -> GET /approval-delegations/candidates. */
  async candidates(tenantId: string, actorUserId: string) {
    requireActor(tenantId, actorUserId);
    return this.prisma.$transaction(async tx => {
      const people = await delegationPrincipals(tx, tenantId);
      const actor = people.get(actorUserId);
      if (!actor?.direct) throw actorNotEligible();
      return [...people.values()]
        .filter(candidate => candidate.person !== actor.person)
        .map(({ id, name, surname }) => ({ userId: id, name, surname }))
        .sort((a, b) => a.surname.localeCompare(b.surname, 'tr') || a.name.localeCompare(b.name, 'tr'));
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  /** Çağrıldığı yerler: ApprovalDelegationController.create() -> POST /approval-delegations. */
  async create(tenantId: string, actorUserId: string, input: CreateDelegationInput) {
    requireActor(tenantId, actorUserId);
    const { delegateUserId, actionCodes } = input;
    if (!delegateUserId || !Array.isArray(actionCodes) || !actionCodes.length ||
        new Set(actionCodes).size !== actionCodes.length ||
        !actionCodes.every(code => DELEGABLE_ACTIONS.some(allowed => allowed === code))) {
      throw approvalRefusal(400, 'APPROVAL_DELEGATION_SCOPE_INVALID', 'Geçersiz devir kapsamı.');
    }
    const startsAt = timestamp(input.startsAt);
    const endsAt = timestamp(input.endsAt);
    if (endsAt <= startsAt) throw approvalRefusal(400, 'APPROVAL_DELEGATION_PERIOD_INVALID', 'Bitiş başlangıçtan sonra olmalıdır.');

    return this.prisma.$transaction(async tx => {
      // Office FK kontrolünü kişi kilitlerinden önce al. Ayrılış Office FOR UPDATE ile başlar.
      const office = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "Office" WHERE "tenantId" = ${tenantId} FOR KEY SHARE`;
      if (!office.length) throw approvalRefusal(404, 'APPROVAL_DELEGATION_OFFICE_NOT_FOUND', 'Büro bulunamadı.');
      const ids = [actorUserId, delegateUserId];
      // İki tarafın kilidi aynı çiftin eşzamanlı isteklerini de sıraya alır.
      await lockApprovalPeople(tx, tenantId, ids);
      const people = await delegationPrincipals(tx, tenantId, ids);
      const owner = people.get(actorUserId);
      if (!owner?.direct) throw actorNotEligible();
      const delegate = people.get(delegateUserId);
      if (!delegate) {
        const local = await tx.user.findFirst({ where: { id: delegateUserId, tenantId }, select: { id: true } });
        if (!local) throw approvalRefusal(404, 'APPROVAL_DELEGATION_DELEGATE_NOT_FOUND', 'Avukat bulunamadı.');
        throw approvalRefusal(403, 'APPROVAL_DELEGATION_DELEGATE_NOT_ELIGIBLE', 'Bu kişiye onay yetkisi devredilemez.');
      }
      if (owner.person === delegate.person) throw approvalRefusal(403, 'APPROVAL_DELEGATION_TO_SELF', 'Kendinize devir yapamazsınız.');
      const now = await decisionTime(tx);
      if (endsAt <= now) throw approvalRefusal(400, 'APPROVAL_DELEGATION_PERIOD_PAST', 'Bitiş gelecekte olmalıdır.');
      const parties = {
        tenantId, delegatorUserId: actorUserId, delegateUserId,
        delegatorProof: owner.proof, delegateProof: delegate.proof,
      };
      const overlap = await tx.approvalDelegation.findFirst({
        where: {
          ...parties, revokedAt: null, actionCodes: { hasSome: actionCodes },
          startsAt: { lt: endsAt }, endsAt: { gt: startsAt > now ? startsAt : now },
        },
        select: { id: true },
      });
      if (overlap) throw approvalRefusal(409, 'APPROVAL_DELEGATION_OVERLAP', 'Bu kişi ve işlem için çakışan bir devir var.');
      const row = await tx.approvalDelegation.create({
        data: { ...parties, createdById: actorUserId, actionCodes, startsAt, endsAt, createdAt: now },
      });
      await this.record(tx, row, actorUserId, 'OFFICE_APPROVAL_DELEGATION_CREATED');
      return present(row, people, now);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  /** Çağrıldığı yerler: ApprovalDelegationController.revoke() -> POST /approval-delegations/:id/revoke. */
  async revoke(tenantId: string, actorUserId: string, id: string) {
    requireActor(tenantId, actorUserId);
    if (!id) throw delegationNotFound();
    return this.prisma.$transaction(async tx => {
      const parties = await tx.approvalDelegation.findFirst({
        where: { tenantId, id }, select: { delegatorUserId: true, delegateUserId: true },
      });
      if (!parties) throw delegationNotFound();
      if (parties.delegatorUserId !== actorUserId) throw approvalRefusal(403, 'APPROVAL_DELEGATION_NOT_OWNER', 'Yetkiniz yok');

      const ids = [actorUserId, parties.delegateUserId];
      await lockApprovalPeople(tx, tenantId, ids);
      await tx.$queryRaw`SELECT "id" FROM "ApprovalDelegation"
        WHERE "tenantId" = ${tenantId} AND "id" = ${id} FOR UPDATE`;
      const row = await tx.approvalDelegation.findFirst({ where: { id, tenantId, ...parties } });
      if (!row) throw delegationNotFound();
      const people = await delegationPrincipals(tx, tenantId, ids);
      // Doğrudan yetki kaybolsa da geçerli kimliğiyle devir sahibi, kendi kaydını geri alabilir.
      if (!people.has(actorUserId)) throw actorNotEligible();
      const now = await decisionTime(tx);
      if (row.revokedAt) return present(row, people, now);
      const revoked = await tx.approvalDelegation.update({
        where: { id, tenantId, ...parties }, data: { revokedAt: now, revokedById: actorUserId },
      });
      await this.record(tx, revoked, actorUserId, 'OFFICE_APPROVAL_DELEGATION_REVOKED');
      return present(revoked, people, now);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  /** Çağrıldığı yerler: create() ve revoke() -> devirle aynı transaction içinde zorunlu kayıt. */
  private record(
    tx: Prisma.TransactionClient, row: ApprovalDelegation, actorUserId: string,
    action: 'OFFICE_APPROVAL_DELEGATION_CREATED' | 'OFFICE_APPROVAL_DELEGATION_REVOKED',
  ) {
    return this.audit.logInTransaction(tx, {
      tenantId: row.tenantId, action, entityType: 'OFFICE_APPROVAL_DELEGATION', entityId: row.id, userId: actorUserId,
      metadata: {
        delegatorUserId: row.delegatorUserId, delegateUserId: row.delegateUserId, actionCodes: row.actionCodes,
        startsAt: row.startsAt.toISOString(), endsAt: row.endsAt.toISOString(), revokedAt: row.revokedAt?.toISOString() ?? null,
      },
    });
  }
}
