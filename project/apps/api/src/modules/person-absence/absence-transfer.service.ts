import { ConflictException, ForbiddenException, Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import { turkeyToday } from "../../common/turkey-calendar";
import { PrismaService } from "../../prisma/prisma.service";
import { OfficeLifecycleService } from "../office-lifecycle/office-lifecycle.service";
import { assertNotOffboardingInTx, LifecycleRequest } from "../office-lifecycle/access-state";
import { lockPeople, readCard, refresh } from "../office-lifecycle/lifecycle-locks";
import { parseTransfer } from "../office-lifecycle/transfer-command";
import { applyTransfers } from "../office-lifecycle/transfer-work";
import type { OpenWorkItem } from "../office-lifecycle/open-work";
import { TaskAssignmentService } from "../task/task-assignment.service";
import { ResponsibleCandidatesService } from "../case/responsible-candidates.service";
import { requireCaseViewScope, CaseViewScopeService } from "../case/case-view-scope.service";
import { activeAbsenceAt } from "./absence-period";
import { cardFilter, missing, stale, Tx } from "./absence-directory";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const action = "PERSON_ABSENCE_TRANSFER";
const entityType = "PERSON_ABSENCE";
type Result = Awaited<ReturnType<typeof applyTransfers>>;
type Receipt = { at: Date; transferred: number; unassigned: number; addedToCase: number };
type RecordData = { work: OpenWorkItem[]; commandDigest: string; result: Result };

@Injectable()
export class AbsenceTransferService {
  constructor(
    private readonly db: PrismaService,
    private readonly lifecycle: OfficeLifecycleService,
    private readonly assignment: TaskAssignmentService,
    private readonly owners: ResponsibleCandidatesService,
    private readonly view: CaseViewScopeService,
  ) {}

  /**
   * Çağrıldığı yerler: PersonAbsenceService.onLeave. Ayrılış ve devir kaydını okuyabildiği kart türleri: ekran girişi yalnız
   * bunlarda çizer. Kural ayrıca yazılmaz, kaydı açan denetimin kendisi sorulur (avukat kartı doğrudan onay yetkisi ister).
   */
  async departureHistory(tx: Tx, input: Omit<LifecycleRequest, "cardId" | "cardType">) {
    const readable: LifecycleRequest["cardType"][] = [];
    for (const cardType of ["LAWYER", "STAFF"] as const) {
      try {
        await this.lifecycle.authorize(tx, { ...input, cardType });
        readable.push(cardType);
      } catch (error) {
        if (!(error instanceof ForbiddenException)) throw error;
      }
    }
    return readable;
  }

  /** Çağrıldığı yerler: PersonAbsenceController.openWork. */
  async openWork(input: LifecycleRequest, id: string) {
    return this.db.$transaction(async tx => {
      const card = await readCard(tx, input);
      const scope = requireCaseViewScope(this.view);
      const { inventory } = await this.inventory(tx, input, card, id, false, scope);
      return inventory;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 30000 });
  }

  /** Çağrıldığı yerler: openWork, transfer. İzin devri ayrı bir yetki ve durum kontrolünden geçer. */
  private async inventory(
    tx: Tx, input: LifecycleRequest, card: Awaited<ReturnType<typeof readCard>>, id: string, lock: boolean,
    scope: CaseViewScopeService | undefined, at = new Date(),
  ) {
    const { tenantId, cardType, cardId } = input;
    const role = await this.lifecycle.authorize(tx, input);
    if (!card.isActive) throw missing();
    await assertNotOffboardingInTx(tx, tenantId, cardType, cardId);
    if (card.userId && !await tx.user.findFirst({
      where: { tenantId, id: card.userId, isActive: true }, select: { id: true },
    })) stale();
    const period = await tx.personAbsence.findFirst({
      where: { ...cardFilter(input), id, ...activeAbsenceAt(at) }, select: { id: true, updatedAt: true },
    });
    if (!period) {
      if (!await tx.personAbsence.findFirst({ where: { ...cardFilter(input), id }, select: { id: true } })) throw missing();
      stale();
    }
    const person = { ...input, userId: card.userId };
    const work = await this.lifecycle.inventory(tx, input, person, lock, scope);
    // İzin ekranı ayrılışa özgü onay, davet ve alıcı bilgilerini taşımaz.
    const items = work.items.filter(item => item.resolution === "TRANSFER");
    const inventory = {
      periodVersion: period.updatedAt.toISOString(),
      items, restricted: [], canAddToCase: role === "ADMIN",
      counts: { total: items.length, transfer: items.length, separate: 0, info: 0,
        noEligibleReviewer: items.filter(item => item.noEligibleReviewer).length },
      fingerprint: digest([period.id, period.updatedAt, work.fingerprint]),
    };
    return { actorRole: role, inventory };
  }

  /** Çağrıldığı yerler: PersonAbsenceController.transfer. Ayrılışın erişim kapatma yolunu çağırmaz. */
  async transfer(input: LifecycleRequest, id: string, value: unknown) {
    const command = parseTransfer(value);
    const { tenantId, actorUserId } = input;
    const receiptId = "absence-transfer-" + digest([tenantId, command.requestId]);
    const commandDigest = digest([input.cardType, input.cardId, id, actorUserId, command]);
    const selections = command.items ?? [command.all!];
    const targets = selections.flatMap(item => item.target ? [item.target] : []);
    await this.lifecycle.authorize(this.db, input);
    try {
      return await this.db.$transaction(async tx => {
        const card = await lockPeople(tx, input, targets);
        const view = requireCaseViewScope(this.view);
        const previous = await tx.auditLog.findUnique({
          where: { id: receiptId, tenantId }, select: { userId: true, action: true, entityType: true, entityId: true, metadata: true },
        });
        if (previous) {
          await this.lifecycle.authorize(tx, input);
          const data = previous.metadata as unknown as RecordData;
          if (previous.entityType !== entityType || previous.entityId !== id || previous.userId !== actorUserId ||
              previous.action !== action || data?.commandDigest !== commandDigest) stale();
          await this.lifecycle.assertScope(tx, input, data.work, view);
          return data.result;
        }
        const at = new Date();
        const { actorRole, inventory } = await this.inventory(tx, input, card, id, true, view, at);
        if (inventory.fingerprint !== command.fingerprint) refresh();
        if (targets.length && await tx.personAbsence.findFirst({
          where: { tenantId, ...activeAbsenceAt(at), AND: [{ OR: targets.map(target => cardFilter({ tenantId, ...target })) }] },
          select: { id: true },
        })) throw new ConflictException({ code: "SUBSTITUTE_ON_LEAVE", message: "Devralan izinli. Başka bir kişi seçin." });
        const work = inventory.items.filter(row => !command.items ||
          command.items.some(item => item.kind === row.kind && item.id === row.id))
          .map(({ kind, id, caseId, resolution }) => ({ kind, id, caseId, resolution }));
        const person = { ...input, userId: card.userId };
        const result = await applyTransfers(tx, person, command, inventory.items, this.assignment, this.owners, "MANUAL");
        await tx.auditLog.create({ data: {
          id: receiptId, tenantId, action, entityType, entityId: id, userId: actorUserId, actorType: "USER",
          requestId: command.requestId, correlationId: command.requestId, decisionResult: "SUCCESS",
          policyRef: "OFFICE_F01", metadata: { actorRole, work, commandDigest, result },
        } });
        // Aynı kilitler altında karar verilen gün sona ermişse bütün aktarımı geri al.
        if (turkeyToday() !== turkeyToday(at)) refresh();
        return result;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 30000 });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") stale();
      throw error;
    }
  }

  /** Çağrıldığı yerler: PersonAbsenceService.read. Güncel kapsam dışındaki kalemlere ait makbuzları döndürme. */
  async history(tx: Tx, input: LifecycleRequest, ids: string[]) {
    const result = new Map<string, Receipt[]>();
    const restricted = new Set<string>();
    if (!ids.length) return { rows: result, restricted };
    try {
      await this.lifecycle.authorize(tx, input);
    } catch (error) {
      if (error instanceof ForbiddenException) return { rows: result, restricted: new Set(ids) };
      throw error;
    }
    const records = await tx.auditLog.findMany({
      where: { tenantId: input.tenantId, action, entityType, entityId: { in: ids }, decisionResult: "SUCCESS" },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { createdAt: true, metadata: true, entityId: true },
    });
    const scope = requireCaseViewScope(this.view);
    for (const record of records) {
      const data = record.metadata as unknown as RecordData;
      if (!record.entityId || !data?.result || !Array.isArray(data.work) || !data.work.length) continue;
      try {
        await this.lifecycle.assertScope(tx, input, data.work, scope);
      } catch (error) {
        if (error instanceof ForbiddenException) {
          restricted.add(record.entityId);
          continue;
        }
        throw error;
      }
      const { transferred, unassigned, addedToCase } = data.result;
      const rows = result.get(record.entityId) ?? [];
      rows.push({ at: record.createdAt, transferred, unassigned, addedToCase });
      result.set(record.entityId, rows);
    }
    return { rows: result, restricted };
  }
}
