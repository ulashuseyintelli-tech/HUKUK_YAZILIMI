import { ConflictException, NotFoundException } from '@nestjs/common';
import type { Prisma, StaffType } from '@prisma/client';
import { createHash } from 'node:crypto';
import type { PrismaService } from '@/prisma/prisma.service';
import { availableRecipientIds, departureCardWhere, type Person } from './access-state';
import { OfficeWorkPoolReader } from '../office/work-pool/office-work-pool-reader.service';
import { ActionCode } from '../policy-engine/types/action-code.enum';
import type { TaskAssignmentService } from '../task/task-assignment.service';
import { isAwaitingReview, TASK_REVIEW_ERROR, TASK_REVIEW_STATUS } from '../task/task-review';

const kinds = [
  'TASK', 'REJECTED_UNASSIGNED', 'AUTO_SYSTEM', 'OPERATION', 'LEGAL', 'CASE_STAFF',
  'APPROVAL', 'INVITE', 'OFFICE_RECIPIENT', 'ADDRESS', 'ICRABOT', 'UYAP_APPROVAL', 'UYAP_SIGNATURE',
] as const;
type Kind = typeof kinds[number];
type RecipientChannel = 'ESCALATION_MANAGER' | 'ESCALATION_FOUNDER' | 'TEAM_LEAD' | 'POA_EXPIRY' | 'OP_STAFF_TYPE';
type ReviewerCheck = Pick<TaskAssignmentService, 'assertReviewerExists'>;
type Tx = Prisma.TransactionClient;

export interface OpenWorkVisibility {
  actorUserId: string;
  admin: boolean;
  directApprover: boolean;
  payoutApprover: boolean;
}

export interface OpenWorkItem {
  kind: Kind;
  id: string;
  caseId?: string | null;
  resolution: 'TRANSFER' | 'SEPARATE' | 'INFO';
  stage?: 'OPEN' | 'AWAITING' | 'REVISION_REQUESTED' | 'REJECTED';
  noEligibleReviewer?: boolean;
  channel?: RecipientChannel;
  lastRecipient?: boolean;
  scheduled?: boolean;
  referenceOnly?: boolean;
}

const orderBy = { id: 'asc' } as const;
const openStatus = { in: ['PENDING', 'IN_PROGRESS'] } satisfies Prisma.EnumTaskStatusFilter;

async function taskInventory(
  tx: Tx, tenantId: string, userId: string, items: OpenWorkItem[], assignment: ReviewerCheck,
) {
  // AUTO_SYSTEM bir kapanış atfıdır. Açık görevde reviewStatus=null olağan durumdur.
  const rows = await tx.task.findMany({
    where: {
      tenantId,
      AND: [
        { OR: [{ caseId: null }, { case: { tenantId } }] },
        { OR: [
          { assigneeId: userId, status: openStatus },
          { assigneeId: userId, status: 'COMPLETED', resolutionType: 'AUTO_SYSTEM' },
          // Atama yok. Yalnız gönderim kaydı bu kişiyi açıkça gösteriyorsa bilgi ver.
          { assigneeId: null, reviewSubmittedByUserId: userId, status: 'PENDING', reviewStatus: TASK_REVIEW_STATUS.REJECTED },
          { reviewSubmittedByUserId: userId, status: 'IN_PROGRESS',
            reviewStatus: { in: [TASK_REVIEW_STATUS.AWAITING, TASK_REVIEW_STATUS.REVISION_REQUESTED] } },
        ] },
      ],
    },
    select: {
      id: true, caseId: true, clientId: true, debtorId: true, addressId: true,
      status: true, resolutionType: true, assigneeId: true, createdById: true,
      reviewRequired: true, reviewStatus: true, reviewSubmittedByUserId: true, reviewSubmittedAt: true,
      reviewedByUserId: true, updatedAt: true,
    },
    orderBy,
  });
  for (const row of rows) {
    const { id, caseId } = row;
    if (row.status === 'COMPLETED') {
      items.push({ kind: 'AUTO_SYSTEM', id, caseId, resolution: 'INFO' });
      continue;
    }
    if (!row.assigneeId && row.reviewStatus === TASK_REVIEW_STATUS.REJECTED) {
      items.push({ kind: 'REJECTED_UNASSIGNED', id, caseId, resolution: 'INFO' });
      continue;
    }
    const stage = isAwaitingReview(row) ? 'AWAITING'
      : row.reviewStatus === TASK_REVIEW_STATUS.REVISION_REQUESTED ? 'REVISION_REQUESTED'
      : row.reviewStatus === TASK_REVIEW_STATUS.REJECTED ? 'REJECTED' : 'OPEN';
    const item: OpenWorkItem = {
      kind: 'TASK', id, caseId, stage, resolution: row.assigneeId === userId ? 'TRANSFER' : 'INFO',
    };
    if (stage === 'AWAITING') {
      // F03 ile aynı gerçek kişi ve görünürlük kararı. Teknik hatalar boş sonuç olamaz.
      if (!row.reviewSubmittedByUserId) item.noEligibleReviewer = true;
      else {
        try {
          await assignment.assertReviewerExists(tx, tenantId, row, row.reviewSubmittedByUserId, 'COMPLETE');
        } catch (error) {
          if (!(error instanceof ConflictException) ||
              (error.getResponse() as { code?: string }).code !== TASK_REVIEW_ERROR.NO_ELIGIBLE_REVIEWER) throw error;
          item.noEligibleReviewer = true;
        }
      }
    }
    items.push(item);
  }
  return rows;
}

async function accountInventory(
  tx: Tx, tenantId: string, userId: string, at: Date, items: OpenWorkItem[],
  allowed: { approvals: boolean; payouts: boolean; invites: boolean },
) {
  // OfficeApprovalController.detail ile aynı ayrım. Görünmeyen satırlar parmak izine de giremez.
  const payout = ActionCode.CLIENT_PAYOUT_POST;
  const approvals = allowed.approvals || allowed.payouts ? await tx.officeApprovalRequest.findMany({
    where: {
      tenantId, requesterUserId: userId, status: 'PENDING_APPROVAL',
      actionCode: !allowed.approvals ? payout : !allowed.payouts ? { not: payout } : undefined,
    },
    select: { id: true, actionCode: true, targetType: true, targetRef: true, status: true, executionStatus: true,
      payloadHash: true, expiresAt: true, approverUserId: true },
    orderBy,
  }) : [];
  for (const { id } of approvals) items.push({ kind: 'APPROVAL', id, resolution: 'SEPARATE' });
  const invites = allowed.invites ? await tx.userInvite.findMany({
    where: { tenantId, userId, consumedAt: null, revokedAt: null, expiresAt: { gt: at } },
    select: { id: true, expiresAt: true, updatedAt: true }, orderBy,
  }) : [];
  for (const { id } of invites) items.push({ kind: 'INVITE', id, resolution: 'SEPARATE' });
  const address = await tx.addressTask.findMany({
    where: {
      tenantId, assignedToId: userId, case: { tenantId }, debtor: { tenantId },
      status: { in: ['PENDING', 'IN_PROGRESS', 'WAITING_EXTERNAL', 'OVERDUE'] },
    },
    select: { id: true, caseId: true, debtorId: true, status: true, updatedAt: true }, orderBy,
  });
  // IcrabotTask üzerinde tenant veya kişi FK'si yoktur. Aynı dosya id'si ve tam hesap
  // referansı gerekir. Her iki dış işte de metin eşleşmesi kişiye devir yetkisi vermez.
  const icrabot = await tx.$queryRaw<Array<{ id: string; caseId: string; status: string; updatedAt: Date }>>`
    SELECT t."id", t."caseId", t."status", t."updatedAt" FROM "IcrabotTask" t
    JOIN "Case" c ON c."id" = t."caseId" AND c."tenantId" = ${tenantId}
    WHERE t."assignee" = ${userId} AND t."status" IN ('pending', 'in_progress') ORDER BY t."id"`;
  for (const { id, caseId } of address) items.push({ kind: 'ADDRESS', id, caseId, resolution: 'SEPARATE', referenceOnly: true });
  for (const { id, caseId } of icrabot) items.push({ kind: 'ICRABOT', id, caseId, resolution: 'SEPARATE', referenceOnly: true });
  return { approvals, invites, address, icrabot };
}

async function recipientInventory(
  tx: Tx, person: Person, officeId: string | null, staffType: StaffType | null, at: Date, items: OpenWorkItem[],
) {
  const { tenantId, cardId } = person;
  // Ayar GET'lerinin getOrCreate yan etkisi burada istenmez.
  const office = await tx.office.findUnique({
    where: { tenantId },
    select: {
      id: true, opStaffTypes: true, escalationManagerLawyerIds: true, escalationFounderLawyerIds: true,
      escalationTeamLeadLawyerIds: true, poaExpiryRecipientLawyerIds: true,
    },
  });
  if (officeId && officeId !== office?.id) throw new NotFoundException('Kişi bulunamadı.');
  if (!office) return null;
  // Mevcut okuyucu yalnız findUnique/findMany çalıştırır, çağıranın snapshot'ında kalır.
  const pools = OfficeWorkPoolReader.fromPrisma(tx as PrismaService);
  const account = { OR: [{ userId: null }, { user: { tenantId, isActive: true } }] };
  if (staffType) {
    const types = await pools.staffTypes(tenantId, office.opStaffTypes, at);
    if (!types.includes(staffType)) return null;
    const candidates = await tx.staffMember.findMany({
      where: {
        tenantId, isActive: true, id: { not: cardId }, staffType: { in: types }, email: { not: '' },
        OR: [{ officeId: office.id }, { officeId: null }], AND: [account],
      }, select: { id: true }, orderBy,
    });
    const others = await availableRecipientIds(tx, tenantId, 'STAFF', candidates);
    items.push({ kind: 'OFFICE_RECIPIENT', id: office.id, channel: 'OP_STAFF_TYPE', resolution: 'INFO', lastRecipient: others.length === 0 });
    return { types, others };
  }
  const channels = {
    ESCALATION_MANAGER: await pools.lawyers(tenantId, 'ESCALATION_MANAGER', office.escalationManagerLawyerIds, at),
    ESCALATION_FOUNDER: await pools.lawyers(tenantId, 'ESCALATION_FOUNDER', office.escalationFounderLawyerIds, at),
    TEAM_LEAD: office.escalationTeamLeadLawyerIds,
    POA_EXPIRY: office.poaExpiryRecipientLawyerIds,
  };
  const relevant = Object.entries(channels).filter(([, ids]) => ids.includes(cardId));
  // Alıcı olmayan kart ve boş iletişim alanı son alıcı uyarısını bastırmamalı.
  // E-posta ve telefon sadece sorgu koşulunda kullanılır.
  const backups: string[][] = [];
  for (const [channel, ids] of relevant) {
    const contact: Prisma.LawyerWhereInput = channel === 'POA_EXPIRY'
      ? { email: { contains: '@' } }
      : channel === 'ESCALATION_FOUNDER'
        ? { OR: [{ email: { not: '' } }, { mobilePhone: { not: '' } }] }
        : { email: { not: '' } };
    const candidates = await tx.lawyer.findMany({
      where: {
        tenantId, isActive: true, id: { in: ids, not: cardId },
        AND: [{ OR: [{ officeId: office.id }, { officeId: null }] }, account, contact],
      }, select: { id: true }, orderBy,
    });
    const others = await availableRecipientIds(tx, tenantId, 'LAWYER', candidates);
    backups.push(others);
    items.push({
      kind: 'OFFICE_RECIPIENT', id: office.id, channel: channel as RecipientChannel, resolution: 'SEPARATE',
      lastRecipient: others.length === 0,
    });
  }
  // Kaynağı okuyucu seçer. Kişinin yürürlükteki ve ileri tarihli bağları ayrıca
  // özete girer; geçerlilik sınırı değiştiğinde aynı üye kümesi de bayat olabilir.
  const rows = await tx.officeWorkPoolMembership.findMany({
    where: {
      tenantId, memberLawyerId: cardId,
      AND: [
        { OR: [{ validUntil: null }, { validUntil: { gt: at } }] },
        { OR: [{ revokedAt: null }, { revokedAt: { gt: at } }] },
      ],
    },
    select: { id: true, poolKind: true, validFrom: true, validUntil: true, revokedAt: true }, orderBy,
  });
  // İleri tarihli üyeliği iptal eden işlem revokedAt = validFrom yazar.
  // Boş aralık ne açık iştir ne de geçerlilik parmak izinin parçasıdır.
  const memberships = rows.filter(row => (!row.revokedAt || row.validFrom < row.revokedAt)
    && (!row.validUntil || row.validFrom < row.validUntil));
  for (const row of memberships) {
    if (row.validFrom > at) {
      items.push({ kind: 'OFFICE_RECIPIENT', id: row.id, channel: row.poolKind, resolution: 'SEPARATE', scheduled: true });
    }
  }
  return { relevant, memberships, backups };
}

/**
 * Çağrıldığı yerler: OfficeLifecycleService envanter, dondurma, devir ve tamamlama.
 * Çağıran aktör yetkilerini sağlar, görev ile dosya görünürlüğünü doğrular. Kilit ve transaction açmaz.
 * İç doğrulama alanlarını istemciye yansıtmaz. Sorgu sırası ve okuma anı özete katılmaz.
 */
export async function readOpenWorkInTx(
  tx: Tx, person: Person, assignment: ReviewerCheck, visibility: OpenWorkVisibility,
) {
  const { tenantId, cardId, cardType, userId } = person;
  if (!visibility.actorUserId || !tenantId || !cardId || (userId !== null && !userId)) {
    throw new NotFoundException('Kişi bulunamadı.');
  }
  // Dosya filtreleri bozuk bir devri gizlememeli. Yabancı kaydı getirmeden yerel kartın
  // bağlarını doğrula. Başka kiracının görevi bu kişinin envanterine dahil değildir.
  const owner = cardType === 'LAWYER' ? { responsibleLawyerId: cardId } : { responsibleStaffId: cardId };
  const binding = departureCardWhere(person);
  const where = {
    ...binding,
    user: binding.user ? {
      ...binding.user,
      assignedTasks: { none: {
        tenantId, assigneeId: userId, status: openStatus, caseId: { not: null }, case: { isNot: { tenantId } },
      } },
    } : null,
  };
  const select = { isActive: true, officeId: true, user: { select: { tenantId: true, isActive: true, tokenVersion: true } } };
  const staff = cardType === 'STAFF'
    ? await tx.staffMember.findFirst({ where, select: { ...select, staffType: true } }) : null;
  const card = cardType === 'LAWYER' ? await tx.lawyer.findFirst({
    where: { ...where, caseLawyers: { none: { lawyerId: cardId, isResponsible: true, case: { isNot: { tenantId } } } } },
    select,
  }) : staff;
  if (!card || (userId && card.user?.tenantId !== tenantId)) throw new NotFoundException('Kişi bulunamadı.');
  const items: OpenWorkItem[] = [];
  const at = new Date();
  const recipients = await recipientInventory(tx, person, card.officeId, staff?.staffType ?? null, at, items);
  const tasks = userId ? await taskInventory(tx, tenantId, userId, items, assignment) : [];
  const requester = visibility.actorUserId === userId;
  const allowed = {
    approvals: requester || visibility.directApprover,
    payouts: requester || visibility.payoutApprover,
    invites: visibility.admin,
  };
  // Kısıt işaretleri veri bulunup bulunmadığından bağımsızdır.
  const restricted: string[] = [];
  if (!allowed.approvals || !allowed.payouts) restricted.push('APPROVAL');
  if (!allowed.invites) restricted.push('INVITE');
  const account = userId ? await accountInventory(tx, tenantId, userId, at, items, allowed) : null;
  const operations = await tx.case.findMany({
    where: { tenantId, ...owner },
    select: { id: true }, orderBy,
  });
  for (const { id } of operations) items.push({ kind: 'OPERATION', id, caseId: id, resolution: 'TRANSFER' });
  if (cardType === 'LAWYER') {
    const legal = await tx.caseLawyer.findMany({
      where: { lawyerId: cardId, case: { tenantId }, isResponsible: true },
      select: { id: true, caseId: true }, orderBy,
    });
    for (const { id, caseId } of legal) items.push({ kind: 'LEGAL', id, caseId, resolution: 'TRANSFER' });
  } else {
    const links = await tx.caseStaff.findMany({
      where: { staffMemberId: cardId, case: { tenantId } }, select: { id: true, caseId: true }, orderBy,
    });
    for (const { id, caseId } of links) items.push({ kind: 'CASE_STAFF', id, caseId, resolution: 'SEPARATE' });
  }
  const uyap = await tx.uyapOperation.findMany({
    where: {
      tenantId, cancelledAt: null,
      OR: [
        ...(userId ? [{ internalState: 'AWAITING_APPROVAL' as const, approverId: userId }] : []),
        ...(cardType === 'LAWYER' ? [{ internalState: 'AWAITING_SIGNATURE' as const, signatureOwnerId: cardId }] : []),
      ],
    },
    select: { id: true, caseId: true, internalState: true, version: true, updatedAt: true }, orderBy,
  });
  for (const { id, caseId, internalState } of uyap) {
    items.push({
      kind: internalState === 'AWAITING_APPROVAL' ? 'UYAP_APPROVAL' : 'UYAP_SIGNATURE',
      id, caseId, resolution: 'SEPARATE',
    });
  }

  // Yeni CaseLawyer / CaseStaff bağı, görünürlük ve devir uygunluğunu değiştirebilir.
  const caseIds = [...new Set(items.flatMap(item => item.caseId ? [item.caseId] : []))];
  const cases = await tx.case.findMany({
    where: { tenantId, id: { in: caseIds } },
    select: {
      id: true, status: true, responsibleLawyerId: true, responsibleStaffId: true,
      lawyers: { where: { lawyer: { tenantId } }, select: { id: true, lawyerId: true, isResponsible: true, updatedAt: true }, orderBy },
      staff: { where: { staffMember: { tenantId } }, select: { id: true, staffMemberId: true, canView: true, updatedAt: true }, orderBy },
    },
    orderBy,
  });
  const byKind = Object.fromEntries(kinds.map(kind => [kind, 0])) as Record<Kind, number>;
  for (const item of items) byKind[item.kind]++;
  const counts = {
    total: items.length, transfer: items.filter(item => item.resolution === 'TRANSFER').length,
    separate: items.filter(item => item.resolution === 'SEPARATE').length,
    info: items.filter(item => item.resolution === 'INFO').length,
    noEligibleReviewer: items.filter(item => item.noEligibleReviewer).length, byKind,
  };
  const fingerprint = createHash('sha256').update(JSON.stringify({
    tenantId, cardType, cardId, userId, card, tasks, account, cases, uyap, recipients, items,
  })).digest('hex');
  return { fingerprint, items, counts, restricted };
}
