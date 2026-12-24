import { ConflictException } from '@nestjs/common';
import { lockCaseOrderForChange } from '@/common/case-task-order';
import { FINANCIAL_CASE_CLOSE_STATUSES } from "../case-status/financial-case-close.constants";
import { LegalCaseStatus, Prisma, type ApprovalDelegation, type OfficeApprovalRequest } from '@prisma/client';
import { approvalIdentityCandidates, readApprovalPeople } from '../../common/approval-identity';
import { limited } from '../../common/f03-boundary';
import { stableJsonHash } from '../permission-diagnostics/guided-edge/canonical-json';
import { isOfficeWriteDeniedForRole } from './office-write-role.policy';
import { approvalRefusal } from './office-approval-refusal';
import { isCaseViewScopeEnabled } from '../case/case-view-scope';
import type { CaseViewScopeService } from '../case/case-view-scope.service';
import { clientCaseObjectScope } from '../client/client-object-scope';

type Db = Prisma.TransactionClient;
export const DELEGABLE_ACTIONS = ['EXPENSE_REQUEST_SEND', 'CHANGE_STATUS'] as const;
type Request = { expiresAt?: Date | null; savedIntent: unknown; payloadHash: string } & Pick<OfficeApprovalRequest, 'id' | 'tenantId' | 'actionCode' | 'targetType' | 'targetRef' | 'requesterUserId'>;

export function isDelegable(request: Pick<Request, 'actionCode' | 'targetType'>) {
  return (request.actionCode === 'CHANGE_STATUS' && request.targetType === 'LegalCase') ||
    (request.actionCode === 'EXPENSE_REQUEST_SEND' && request.targetType === 'ExpenseRequest');
}

/** Kilit beklemesi, kilitlenme ya da serileştirme çakışması. Ham sorguda Prisma P2034 değil, P2010 + PostgreSQL kodunu verir. */
export function isDbLockConflict(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError &&
    (error.code === 'P2034' || (error.code === 'P2010' && ['55P03', '40P01', '40001'].includes(String(error.meta?.code))));
}

/** Yönetim, karar ve masraf gönderimi aynı sırayı kullanır. User kilidi yeni kartın FK kontrolünü de bekletir. */
export async function lockApprovalPeople(tx: Db, tenantId: string, userIds: string[]) {
  const ids = [...new Set(userIds)];
  if (!ids.length) throw approvalRefusal(403, 'OFFICE_APPROVAL_NOT_ELIGIBLE', 'Yetkiniz yok');
  // F04 kişi kilitlerini sıralar. Eski sürümlerle birlikte çalışırken olası ters sırada
  // yalnız bu üç kilit için beklemeyi sınırla, daha dar oturum sınırını genişletme.
  const [previous] = await tx.$queryRaw<{ setting: string }[]>`
    SELECT current_setting('lock_timeout') AS setting`;
  await tx.$queryRaw`
    SELECT set_config('lock_timeout', GREATEST(1, LEAST(
      NULLIF((SELECT setting::int FROM pg_settings WHERE name = 'lock_timeout'), 0),
      (SELECT setting::int / 2 FROM pg_settings WHERE name = 'deadlock_timeout')
    ))::text, true)`;
  try {
    const list = Prisma.join(ids);
    await tx.$queryRaw`SELECT id FROM "Lawyer" WHERE "tenantId" = ${tenantId} AND "userId" IN (${list}) ORDER BY id FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM "StaffMember" WHERE "tenantId" = ${tenantId} AND "userId" IN (${list}) ORDER BY id FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM "User" WHERE "tenantId" = ${tenantId} AND id IN (${list}) ORDER BY id FOR UPDATE`;
    await tx.$queryRaw`SELECT set_config('lock_timeout', ${previous.setting}, true)`;
  } catch (error) {
    if (isDbLockConflict(error)) {
      throw new ConflictException({ code: 'APPROVAL_AUTHORITY_CONFLICT', message: 'Yetki güncelleniyor. Talebi yenileyin.' });
    }
    throw error;
  }
}

/** now() transaction başlangıcını döndürür. Kilit beklemesinden sonra gerçek zamanı ölç. */
export async function decisionTime(tx: Db): Promise<Date> {
  const [row] = await tx.$queryRaw<{ at: Date }[]>`SELECT clock_timestamp() AS "at"`;
  return row.at;
}

/** F04 işlem içi pasifleştirme / dondurma bağlantısı. Gelecek başlangıçlı kayıtları da kapatır. */
export async function revokeApprovalDelegationsInTx(tx: Db, tenantId: string, userId: string, actorUserId: string, effectiveAt?: Date) {
  return tx.approvalDelegation.updateMany({
    where: { tenantId, revokedAt: null, OR: [{ delegatorUserId: userId }, { delegateUserId: userId }] },
    data: { revokedAt: effectiveAt ?? await decisionTime(tx), revokedById: actorUserId },
  });
}

type Principal = { id: string; name: string; surname: string; direct: boolean; person: number; proof: string };

/**
 * Aynı büro, tek kanıtlı gerçek kişi ve etkin hesap. Mevcut yaşam döngüsü kayıtları
 * görevden ayrılma ve ayrıcalık değişimlerinde aynı transaction'da yazılır.
 * Olay kimlikleri zaman damgasına göre sıralanmaz. Aynı milisaniyedeki kayıp ve iadeyi de ayırır.
 */
export async function delegationPrincipals(db: Db, tenantId: string, userIds?: string[]) {
  const result = new Map<string, Principal>();
  const office = await db.office.findUnique({ where: { tenantId }, select: { id: true } });
  if (!office) return result;
  const users = await db.user.findMany({
    where: { tenantId, isActive: true, ...(userIds ? { id: { in: userIds } } : {}),
      staffMember: null, lawyer: { tenantId, officeId: office.id, isActive: true,
        role: { not: 'INTERN' }, lawyerRank: { not: 'INTERN' } } },
    select: { id: true, name: true, surname: true, role: true,
      lawyer: { select: { id: true, tenantId: true, tckn: true, lawyerRank: true, canApproveOfficeActions: true } } },
  });
  const events = await db.auditLog.findMany({
    where: { tenantId, entityType: 'LAWYER', entityId: { in: users.map(u => u.lawyer!.id) },
      action: { in: ['LAWYER_DEACTIVATE', 'LAWYER_REACTIVATE', 'LAWYER_PRIVILEGE_CHANGED', 'LAWYER_OFFICE_APPROVAL_DELEGATION_CHANGED'] } },
    select: { id: true, entityId: true, action: true, metadata: true }, orderBy: { id: 'asc' },
  });
  const history = new Map<string, string[]>();
  for (const event of events) {
    if (!event.entityId) continue;
    const fields = (event.metadata as { changedFields?: unknown } | null)?.changedFields;
    if (event.action === 'LAWYER_PRIVILEGE_CHANGED' && Array.isArray(fields) && !fields.includes('lawyerRank')) continue;
    const ids = history.get(event.entityId) ?? [];
    ids.push(event.id);
    history.set(event.entityId, ids);
  }
  const persons = new Map<string, number>();
  for (const user of users) {
    if (isOfficeWriteDeniedForRole(user.role) || !user.lawyer) continue;
    const keys = approvalIdentityCandidates({ lawyer: user.lawyer, staffMember: null }, tenantId);
    if (keys.size !== 1) continue;
    const [key] = keys;
    if (!persons.has(key)) persons.set(key, persons.size);
    const lawyer = user.lawyer;
    result.set(user.id, {
      id: user.id, name: user.name, surname: user.surname, person: persons.get(key)!,
      direct: lawyer.lawyerRank === 'PARTNER' || lawyer.canApproveOfficeActions,
      proof: stableJsonHash({ office: office.id, user: user.id, card: lawyer.id, identity: key, events: history.get(lawyer.id) ?? [] }),
    });
  }
  return result;
}

/**
 * Yürürlükteki süreli devirler. Kısıtlı profilde (F03) süreli devir yoktur ve veritabanı rolü tabloyu okuyamaz: sorgu
 * göndermeden boş döner; onay okumaları yalnız doğrudan onaycılarla çalışır. Boş sonuç yetki üretmez.
 */
export async function currentDelegations(db: Db, tenantId: string, delegateUserId?: string, id?: string, at?: Date): Promise<(ApprovalDelegation & { assessedAt: Date })[]> {
  if (limited) return [];
  const instant = at ?? await decisionTime(db);
  const rows = await db.approvalDelegation.findMany({
    where: { tenantId, delegateUserId, id, revokedAt: null, startsAt: { lte: instant }, endsAt: { gt: instant } },
    orderBy: [{ endsAt: 'asc' }, { id: 'asc' }],
  });
  if (!rows.length) return [];
  const people = await delegationPrincipals(db, tenantId, rows.flatMap(row => [row.delegatorUserId, row.delegateUserId]));
  return rows.filter(row => {
    const from = people.get(row.delegatorUserId);
    const to = people.get(row.delegateUserId);
    return from?.direct && to && from.person !== to.person && from.proof === row.delegatorProof && to.proof === row.delegateProof;
  }).map(row => ({ ...row, assessedAt: instant }));
}

/**
 * S04-B1 — devralanın bu işlem için devri neden karar yetkisi vermiyor: yürürlükte devir varsa bu talebe uymuyordur; yoksa
 * EN SON verilen devrin durumu. Devir kaydı yoksa undefined. Yalnız ret nedenidir, yetki ÜRETMEZ; kişi yalnız KENDİSİNE
 * verilmiş devri öğrenir (aynı bilgi GET /approval-delegations yanıtındadır).
 */
export async function delegationRefusal(db: Db, tenantId: string, delegateUserId: string, actionCode: string) {
  const rows = await db.approvalDelegation.findMany({
    where: { tenantId, delegateUserId, actionCodes: { has: actionCode } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { startsAt: true, endsAt: true, revokedAt: true },
  });
  if (!rows.length) return undefined;
  const now = await decisionTime(db);
  const [latest] = rows;
  if (rows.some(row => !row.revokedAt && row.startsAt <= now && row.endsAt > now)) {
    return approvalRefusal(403, 'APPROVAL_DELEGATION_NOT_APPLICABLE',
      'Onay yetkisi yok: size verilen onay devri bu talepte kullanılamaz. Devreden ve devralan talepten bağımsız olmalı, ikisi de dosyayı görebilmeli ve devir geçerliliğini korumalıdır.');
  }
  if (latest.revokedAt) {
    return approvalRefusal(403, 'APPROVAL_DELEGATION_REVOKED',
      'Onay yetkisi yok: size verilen onay devri geri alındı. Gerekiyorsa devreden avukattan yeni devir isteyin.');
  }
  return latest.startsAt > now
    ? approvalRefusal(403, 'APPROVAL_DELEGATION_NOT_STARTED',
      'Onay yetkisi yok: size verilen onay devri henüz başlamadı. Başlangıç saati "Onay yetkisi devri" ekranında yazar.')
    : approvalRefusal(403, 'APPROVAL_DELEGATION_EXPIRED',
      'Onay yetkisi yok: size verilen onay devrinin süresi doldu. Gerekiyorsa devreden avukattan yeni devir isteyin.');
}

/** Aynı süzgeç liste, detay, gösterge, kilitli karar ve onaylı gönderimde çalışır. */
export async function applicableDelegations(
  db: Db, requests: Request[], rows: (ApprovalDelegation & { assessedAt: Date })[], scope?: CaseViewScopeService,
  people?: Awaited<ReturnType<typeof readApprovalPeople>>,
) {
  const matches = new Map<string, ApprovalDelegation[]>();
  // Yeni üretici mali kapanışları ayrı koda yönlendirir. Eski veya tutarsız
  // kayıtların yalnız işlem koduna bakarak aynı yetkiyi kazanmasına izin verme.
  const relevant = requests.filter(req => {
    if (!isDelegable(req) || stableJsonHash(req.savedIntent) !== req.payloadHash) return false;
    const intent = req.savedIntent as Record<string, unknown> | null;
    if (req.actionCode === 'CHANGE_STATUS') {
      const status = intent?.status;
      return typeof status === 'string' && Object.values(LegalCaseStatus).includes(status as LegalCaseStatus)
        && !FINANCIAL_CASE_CLOSE_STATUSES.has(status);
    }
    return intent?.version === 'EXPENSE_SEND_V1' && intent.expenseRequestId === req.targetRef;
  });
  if (!rows.length || !relevant.length) return matches;
  const tenantId = relevant[0].tenantId;
  if (relevant.some(r => r.tenantId !== tenantId) || rows.some(r => r.tenantId !== tenantId)) {
    throw approvalRefusal(403, 'OFFICE_APPROVAL_NOT_ELIGIBLE', 'Yetkiniz yok');
  }
  const expenseIds = relevant.filter(r => r.targetType === 'ExpenseRequest').map(r => r.targetRef);
  const expenses = expenseIds.length ? await db.expenseRequest.findMany({
    where: { tenantId, id: { in: expenseIds } }, select: { id: true, createdById: true, caseId: true, clientId: true },
  }) : [];
  const byId = new Map(expenses.map(e => [e.id, e]));
  const accounts = people ?? await readApprovalPeople(db, tenantId,
    new Set([...relevant.map(r => r.requesterUserId), ...expenses.map(e => e.createdById)]));
  const actions = new Set(relevant.map(r => r.actionCode));
  const relevantRows = rows.filter(row => row.actionCodes.some(action => actions.has(action)));
  const visible = new Map<string, Set<string>>();
  const cases = relevant.filter(r => r.targetType === 'LegalCase').map(r => r.targetRef);
  const sharedCases = !isCaseViewScopeEnabled() && cases.length ? await db.case.findMany({
    where: { tenantId, id: { in: cases } }, select: { id: true },
  }) : undefined;
  for (const userId of new Set(relevantRows.flatMap(row => [row.delegatorUserId, row.delegateUserId]))) {
    const targets = new Set<string>();
    if (cases.length && (!isCaseViewScopeEnabled() || scope)) {
      const filter = await scope?.scopeWhere(tenantId, userId, db);
      const found = sharedCases ?? await db.case.findMany({
        where: { tenantId, id: { in: cases }, ...(filter ? { AND: [filter] } : {}) }, select: { id: true },
      });
      for (const target of found) targets.add('LegalCase:' + target.id);
    }
    if (expenses.length) {
      const clientScope = await clientCaseObjectScope(db, tenantId, userId);
      const links = await db.caseClient.findMany({
        where: { caseId: { in: expenses.map(e => e.caseId) }, clientId: { in: expenses.map(e => e.clientId) }, client: { tenantId }, case: clientScope },
        select: { clientId: true, caseId: true },
      });
      for (const expense of expenses) {
        if (links.some(l => l.caseId === expense.caseId && l.clientId === expense.clientId)) targets.add('ExpenseRequest:' + expense.id);
      }
    }
    visible.set(userId, targets);
  }
  for (const req of relevant) {
    if (req.expiresAt && req.expiresAt <= rows[0].assessedAt) continue;
    const creator = req.targetType === 'ExpenseRequest' ? byId.get(req.targetRef)?.createdById : undefined;
    if (req.targetType === 'ExpenseRequest') {
      const expense = byId.get(req.targetRef);
      const intent = req.savedIntent as Record<string, unknown>;
      if (!creator || !expense || intent.caseId !== expense.caseId || intent.clientId !== expense.clientId) continue;
    }
    const ids = new Set(accounts.independent(req.requesterUserId, creator === 'system' ? undefined : creator).map(u => u.id));
    const target = req.targetType + ':' + req.targetRef;
    matches.set(req.id, rows.filter(row => row.actionCodes.includes(req.actionCode) &&
      [row.delegatorUserId, row.delegateUserId].every(id => ids.has(id) && visible.get(id)?.has(target))));
  }
  return matches;
}

export type DecisionBasis = {
  authority: 'DIRECT' | 'DELEGATED';
  delegationId?: string;
  delegatorUserId?: string;
  decidedAt: string;
};

/** Başka kart veya başkasının talebiyle sonradan eşleştirme yok. */
export async function lockDelegatedDecision(
  tx: Db, req: OfficeApprovalRequest, actorId: string, selected: ApprovalDelegation,
  creatorId?: string, scope?: CaseViewScopeService,
): Promise<DecisionBasis> {
  const { tenantId, targetRef } = req;
  await lockApprovalPeople(tx, tenantId, [actorId, selected.delegatorUserId, req.requesterUserId,
    ...(creatorId && creatorId !== 'system' ? [creatorId] : [])]);
  const caseId = req.targetType === 'LegalCase' ? targetRef :
    (await tx.expenseRequest.findFirst({ where: { tenantId, id: targetRef }, select: { caseId: true } }))?.caseId;
  if (caseId) await lockDelegationTarget(tx, tenantId, caseId);
  await tx.$queryRaw`SELECT id FROM "ApprovalDelegation" WHERE "tenantId" = ${tenantId} AND id = ${selected.id} FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM "OfficeApprovalRequest" WHERE "tenantId" = ${tenantId} AND id = ${req.id} FOR UPDATE`;
  const now = await decisionTime(tx);
  const current = await tx.officeApprovalRequest.findFirst({
    where: { id: req.id, tenantId, requesterUserId: req.requesterUserId, actionCode: req.actionCode,
      targetType: req.targetType, targetRef, status: 'PENDING_APPROVAL', payloadHash: req.payloadHash },
  });
  if (!current || (current.expiresAt && current.expiresAt <= now) || stableJsonHash(current.savedIntent) !== current.payloadHash) {
    throw approvalRefusal(403, 'OFFICE_APPROVAL_REQUEST_STALE', 'Karar isteği artık geçerli değil.');
  }
  const rows = await currentDelegations(tx, tenantId, actorId, selected.id, now);
  const matched = (await applicableDelegations(tx, [current], rows, scope)).get(req.id)?.[0];
  if (!matched || matched.delegatorUserId !== selected.delegatorUserId) {
    throw (await delegationRefusal(tx, tenantId, actorId, req.actionCode))
      ?? approvalRefusal(403, 'APPROVAL_DELEGATION_NOT_APPLICABLE', 'Onay devri geçersiz.');
  }
  return { authority: 'DELEGATED', delegationId: matched.id, delegatorUserId: matched.delegatorUserId, decidedAt: now.toISOString() };
}

export async function lockDelegationTarget(tx: Db, tenantId: string, caseId: string) {
  await lockCaseOrderForChange(tx, [caseId]);
  const targets = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "Case" WHERE "tenantId" = ${tenantId} AND id = ${caseId} FOR SHARE`;
  if (!targets.length) throw approvalRefusal(403, 'APPROVAL_DELEGATION_NOT_APPLICABLE', 'Onay devri geçersiz.');
  await tx.$queryRaw`SELECT id FROM "CaseLawyer" WHERE "caseId" = ${caseId} ORDER BY id FOR SHARE`;
  await tx.$queryRaw`SELECT id FROM "CaseClient" WHERE "caseId" = ${caseId} ORDER BY id FOR SHARE`;
}
