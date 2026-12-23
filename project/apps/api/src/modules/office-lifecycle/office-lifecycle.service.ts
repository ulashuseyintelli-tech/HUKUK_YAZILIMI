import { PayoutApprovalPolicy } from "../office-approval/client-payout-approval.policy";
import { ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { createHash, randomUUID } from "node:crypto";
import { PrismaService } from "@/prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { OfficeApprovalService } from "../office-approval/office-approval.service";
import { ResponsibleCandidatesService } from "../case/responsible-candidates.service";
import { CaseViewScopeService, requireCaseViewScope } from "../case/case-view-scope.service";
import { TaskAssignmentService } from "../task/task-assignment.service";
import { isTaskViewScopeEnabled, TASK_VIEW_ALL_KEY, taskViewWhereFor } from "../task/task-view-scope";
import { WorkScopePermissionService } from "../work-scope-permission/work-scope-permission.service";
import { lockManagerScopeInTx, assertManagerContinuityInTx } from "../person-availability/manager-continuity";
import { revokePersonAccessInTx } from "../person-availability/revoke-person-access";
import { runDeparture } from "./departure-transaction";
import { lastLifecycleAction, LifecycleRequest, Person } from "./access-state";
import { readOpenWorkInTx, OpenWorkItem } from "./open-work";
import { lockPeople, lockWork, readCard, refresh } from "./lifecycle-locks";
import { parseTransfer } from "./transfer-command";
import { applyTransfers, readTransferRecords, replayTransfer, recordTransfer } from "./transfer-work";

type Tx = Prisma.TransactionClient;
const write = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 30000 };
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

@Injectable()
export class OfficeLifecycleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly approval: OfficeApprovalService,
    private readonly audit: AuditService,
    private readonly assignment: TaskAssignmentService,
    private readonly owners: ResponsibleCandidatesService,
    private readonly view: CaseViewScopeService,
    private readonly permissions: WorkScopePermissionService,
    private readonly payout: PayoutApprovalPolicy,
  ) {}

  /** Çağrıldığı yerler: openWork, freezeAccess, transfer, complete, AbsenceTransferService.inventory, transfer ve departureHistory. */
  async authorize(tx: Tx, input: Omit<LifecycleRequest, "cardId">) {
    const { tenantId, actorUserId, cardType } = input;
    const deny = () => new ForbiddenException("Kişi yönetimi yetkisi doğrulanamadı.");
    if (!tenantId || !actorUserId ||
        !await this.approval.isF01ActorAuthorized(actorUserId, tenantId, undefined, { write: true, db: tx })) throw deny();
    const actor = await tx.user.findFirst({
      where: { tenantId, id: actorUserId, isActive: true, staffMember: null },
      select: { role: true, lawyer: { select: { tenantId: true, isActive: true } } },
    });
    if (!actor || (actor.lawyer && (!actor.lawyer.isActive || actor.lawyer.tenantId !== tenantId))) throw deny();
    if (cardType === "LAWYER" && (!actor.lawyer || !await this.approval.isApproverEligible(actorUserId, tenantId, tx))) {
      throw deny();
    }
    return actor.role;
  }

  /** Çağrıldığı yerler: inventory, transferHistory, AbsenceTransferService.transfer ve history. Kısmi liste tamamlamaya veya devre dayanak olamaz. */
  async assertScope(tx: Tx, input: LifecycleRequest, items: OpenWorkItem[], view: CaseViewScopeService | undefined) {
    const { tenantId, actorUserId } = input;
    const cases = [...new Set(items.flatMap(item => item.caseId ? [item.caseId] : []))];
    const tasks = items.filter(x => ["TASK", "REJECTED_UNASSIGNED", "AUTO_SYSTEM"].includes(x.kind)).map(x => x.id);
    const deny = () => new ForbiddenException("Envanterin tamamını görme yetkiniz yok.");
    if (cases.length) {
      const scope = await view?.scopeWhere(tenantId, actorUserId, tx);
      if (await tx.case.count({ where: { tenantId, AND: [{ id: { in: cases } }, scope ?? {}] } }) !== cases.length) throw deny();
    }
    if (tasks.length && isTaskViewScopeEnabled()) {
      const result = await this.permissions.resolve(tx, tenantId, actorUserId, TASK_VIEW_ALL_KEY);
      const filter = taskViewWhereFor(result, tenantId, actorUserId);
      if (await tx.task.count({ where: { tenantId, id: { in: tasks }, ...filter } }) !== tasks.length) throw deny();
    }
  }

  /**
   * Çağrıldığı yerler: freezeAccess, complete. Kart kilidi elde edildikten sonraki DB saati.
   * CURRENT_TIMESTAMP işlem başını gösterir, kilitte beklerken daha yeni bir işlem bitmiş olabilir.
   */
  private async receiptTime(tx: Tx, input: LifecycleRequest) {
    const last = await lastLifecycleAction(tx, input);
    const [clock] = await tx.$queryRaw<{ at: Date }[]>`SELECT clock_timestamp() AS at`;
    return new Date(Math.max(clock.at.getTime(), (last?.createdAt.getTime() ?? 0) + 1));
  }

  /** Çağrıldığı yerler: openWork, freezeAccess, transfer, complete. */
  private async state(tx: Tx, person: Person, active: boolean) {
    const { tenantId, userId } = person;
    const user = userId ? await tx.user.findFirst({
      where: { tenantId, id: userId }, select: { isActive: true, tokenVersion: true },
    }) : null;
    if (userId && !user) throw new NotFoundException("Hesap bulunamadı.");
    const event = await lastLifecycleAction(tx, person);
    const metadata = event?.metadata as Prisma.JsonObject | null;
    const verified = !user?.isActive && metadata?.subjectId === userId && metadata?.tokenVersion === (user?.tokenVersion ?? null);
    const frozen = active && verified && event?.action === "OFFICE_ACCESS_FROZEN";
    const completed = !active && verified && event?.action === "OFFICE_DEPARTURE_COMPLETED";
    return {
      state: !active ? (completed ? "COMPLETED" : "INACTIVE") : !user ? "NO_ACCOUNT"
        : frozen ? "FROZEN" : user.isActive ? "ACTIVE" : "ACCOUNT_INACTIVE",
      frozen, accountActive: user?.isActive ?? null, tokenVersion: user?.tokenVersion ?? null,
      receiptId: (frozen || completed) ? event!.id : null,
    };
  }

  /** Çağrıldığı yerler: openWork, transfer, complete, AbsenceTransferService.inventory. */
  async inventory(tx: Tx, input: LifecycleRequest, person: Person, lock: boolean, view = requireCaseViewScope(this.view)) {
    const { tenantId, actorUserId } = input;
    const actor = await tx.user.findFirstOrThrow({ where: { tenantId, id: actorUserId, isActive: true }, select: { role: true } });
    const visibility = {
      actorUserId, admin: actor.role === "ADMIN",
      directApprover: await this.approval.isApproverEligible(actorUserId, tenantId, tx),
      payoutApprover: await this.payout.isEligible(actorUserId, tenantId, tx),
    };
    const before = await readOpenWorkInTx(tx, person, this.assignment, visibility);
    if (lock) await lockWork(tx, input.tenantId, before.items);
    const result = lock ? await readOpenWorkInTx(tx, person, this.assignment, visibility) : before;
    if (result.fingerprint !== before.fingerprint) refresh();
    await this.assertScope(tx, input, result.items, view);
    return result;
  }

  /** Çağrıldığı yerler: OfficeLifecycleController.openWork. */
  async openWork(input: LifecycleRequest) {
    return this.prisma.$transaction(async tx => {
      const role = await this.authorize(tx, input);
      const card = await readCard(tx, input);
      const person = { ...input, userId: card.userId };
      const { state, frozen, accountActive, receiptId } = await this.state(tx, person, card.isActive);
      const work = await this.inventory(tx, input, person, false, requireCaseViewScope(this.view));
      return { ...work, state, frozen, accountActive, receiptId, canAddToCase: role === "ADMIN",
        fingerprint: digest([work.fingerprint, receiptId]) };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 30000 });
  }

  /**
   * Çağrıldığı yerler: OfficeLifecycleController.transferHistory. Ayrılış devirlerinin salt okunur özeti (FINAL-R01 D03-e).
   * Güncel dosya ya da görev görünümü dışındaki kaydın sayıları döndürülmez; yalnız gizlenen kayıt olduğu bildirilir.
   */
  async transferHistory(input: LifecycleRequest) {
    return this.prisma.$transaction(async tx => {
      await this.authorize(tx, input);
      await readCard(tx, input);
      const view = requireCaseViewScope(this.view);
      const transfers: { at: Date; transferred: number; unassigned: number; addedToCase: number }[] = [];
      let restricted = false;
      for (const { at, work, result } of await readTransferRecords(tx, input)) {
        try {
          await this.assertScope(tx, input, work, view);
        } catch (error) {
          if (!(error instanceof ForbiddenException)) throw error;
          restricted = true;
          continue;
        }
        const { transferred, unassigned, addedToCase } = result;
        transfers.push({ at, transferred, unassigned, addedToCase });
      }
      return { transfers, restricted };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 30000 });
  }

  /** Çağrıldığı yerler: OfficeLifecycleController.freezeAccess. */
  async freezeAccess(input: LifecycleRequest) {
    const { tenantId, actorUserId, cardType, cardId } = input;
    await this.authorize(this.prisma, input);
    const before = await readCard(this.prisma, input);
    return runDeparture<{ state: string; receiptId: string }>(this.prisma, { ...input, userId: before.userId, reason: "FREEZE" }, async (tx, unchanged) => {
      const card = await lockPeople(tx, input, []);
      const role = await this.authorize(tx, input);
      if (card.userId !== before.userId) refresh();
      if (!card.isActive) throw new ConflictException("Kart etkin değil.");
      const userId = card.userId;
      const prior = await this.state(tx, { ...input, userId }, true);
      if (prior.frozen) return unchanged({ state: prior.state, receiptId: prior.receiptId! });
      const requestId = randomUUID();
      if (userId) {
        await assertManagerContinuityInTx(tx, tenantId, userId, "CLOSE_ACCOUNT");
        if (actorUserId === userId) throw new ForbiddenException("Kendi erişiminizi kapatamazsınız.");
        const closed = await tx.user.updateMany({
          where: { tenantId, id: userId, tokenVersion: prior.tokenVersion! }, data: { isActive: false },
        });
        if (closed.count !== 1) refresh();
        await revokePersonAccessInTx(tx, {
          tenantId, userId, actorUserId, requestId, actorRole: role, authoritySource: "OFFICE_F01", source: "OFFBOARDING",
        }, this.audit);
      }
      const receipt = await tx.auditLog.create({ data: {
        tenantId, entityType: cardType, entityId: cardId, createdAt: await this.receiptTime(tx, input),
        action: "OFFICE_ACCESS_FROZEN",
        userId: actorUserId, actorType: "USER", decisionResult: "SUCCESS", requestId, correlationId: requestId,
        oldValues: { accountActive: prior.accountActive }, newValues: { accountActive: userId ? false : null },
        policyRef: "OFFICE_F01", metadata: { actorRole: role, subjectId: userId, tokenVersion: userId ? prior.tokenVersion! + 1 : null },
      }, select: { id: true } });
      const verified = await this.state(tx, { ...input, userId }, true);
      if (!verified.frozen || verified.receiptId !== receipt.id) refresh();
      return { state: verified.state, receiptId: receipt.id };
    });
  }

  /** Çağrıldığı yerler: OfficeLifecycleController.transfer. */
  async transfer(input: LifecycleRequest, value: unknown) {
    const command = parseTransfer(value);
    await this.authorize(this.prisma, input);
    return this.prisma.$transaction(async tx => {
      const selections = command.items ?? [command.all!];
      const targets = selections.flatMap(s => s.target ? [s.target] : []);
      const card = await lockPeople(tx, input, targets);
      const role = await this.authorize(tx, input);
      const previous = await replayTransfer(tx, input, command);
      if (previous) {
        await this.assertScope(tx, input, previous.work, requireCaseViewScope(this.view));
        return previous.result;
      }
      const person = { ...input, userId: card.userId };
      const access = await this.state(tx, person, card.isActive);
      if (!access.frozen) throw new ConflictException("Önce erişim kapatma işlemini doğrulayın.");
      const current = await this.inventory(tx, input, person, true);
      if (digest([current.fingerprint, access.receiptId]) !== command.fingerprint) refresh();
      const result = await applyTransfers(tx, person, command, current.items, this.assignment, this.owners, "OFFBOARDING");
      await recordTransfer(tx, input, command, result, access.receiptId!, role, current.items);
      return result;
    }, write);
  }

  /** Çağrıldığı yerler: OfficeLifecycleController.complete. */
  async complete(input: LifecycleRequest) {
    const { tenantId, actorUserId, cardType, cardId } = input;
    await this.authorize(this.prisma, input);
    return this.prisma.$transaction(async tx => {
      await lockManagerScopeInTx(tx, tenantId);
      const card = await lockPeople(tx, input, []);
      const role = await this.authorize(tx, input);
      const person = { ...input, userId: card.userId };
      const access = await this.state(tx, person, card.isActive);
      if (!access.frozen) throw new ConflictException("Önce erişim kapatma işlemini doğrulayın.");
      const current = await this.inventory(tx, input, person, true);
      if (current.counts.transfer) throw new ConflictException({
        code: "OPEN_WORK_REMAINS", message: "Devredilmesi gereken işler var.",
        items: current.items.filter(item => item.resolution === "TRANSFER"),
      });
      const where = { tenantId, id: cardId, userId: person.userId, isActive: true, updatedAt: card.updatedAt };
      const data = { isActive: false };
      const changed = cardType === "LAWYER"
        ? await tx.lawyer.updateMany({ where, data })
        : await tx.staffMember.updateMany({ where, data });
      if (changed.count !== 1) refresh();
      const requestId = randomUUID();
      const event = await tx.auditLog.create({ data: {
        tenantId, entityType: cardType, entityId: cardId, createdAt: await this.receiptTime(tx, input),
        action: "OFFICE_DEPARTURE_COMPLETED",
        userId: actorUserId, actorType: "USER", decisionResult: "SUCCESS", requestId, correlationId: requestId,
        oldValues: { isActive: true }, newValues: { isActive: false },
        policyRef: "OFFICE_F01", metadata: { actorRole: role, subjectId: card.userId, tokenVersion: access.tokenVersion, freezeId: access.receiptId,
          separate: current.counts.separate, transfer: current.counts.transfer },
      }, select: { id: true } });
      const actual = await readCard(tx, input);
      const verified = await this.state(tx, person, actual.isActive);
      const work = await this.inventory(tx, input, person, false);
      if (verified.state !== "COMPLETED" || verified.receiptId !== event.id || work.counts.transfer) refresh();
      return { state: verified.state, accountActive: verified.accountActive, receiptId: event.id, items: work.items, counts: work.counts, restricted: work.restricted };
    }, write);
  }
}
