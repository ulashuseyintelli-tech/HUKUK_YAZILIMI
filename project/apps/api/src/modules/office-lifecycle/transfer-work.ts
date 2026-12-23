import { BadRequestException, ConflictException, ForbiddenException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import { ensureTransferLawyerInTx, transferLegalOwnerInTx } from "../case/legal-responsible-lawyer.service";
import type { ResponsibleCandidatesService } from "../case/responsible-candidates.service";
import type { TaskAssignmentService } from "../task/task-assignment.service";
import { assertNotOffboardingInTx, LifecycleRequest, Person } from "./access-state";
import type { TransferCommand } from "./transfer-command";
import type { OpenWorkItem } from "./open-work";
import { readCard, refresh } from "./lifecycle-locks";

type Tx = Prisma.TransactionClient;
type Result = { transferred: number; unassigned: number; addedToCase: number; warnings: string[] };
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const entryId = (tenantId: string, id: string) => "office-transfer-" + digest([tenantId, id]);
const mismatch = () => new ConflictException({ code: "TRANSFER_REQUEST_CONFLICT", message: "İstek kimliği daha önce kullanıldı." });

export async function replayTransfer(tx: Tx, input: LifecycleRequest, command: TransferCommand): Promise<{ result: Result; work: OpenWorkItem[] } | null> {
  const { tenantId, actorUserId, cardId, cardType } = input;
  const existing = await tx.auditLog.findUnique({
    where: { id: entryId(tenantId, command.requestId), tenantId },
    select: { userId: true, entityId: true, entityType: true, action: true, metadata: true, decisionResult: true },
  });
  if (!existing) return null;
  const data = existing.metadata as Prisma.JsonObject | null;
  if (existing.userId !== actorUserId || existing.entityId !== cardId || existing.entityType !== cardType ||
      existing.action !== "OFFICE_WORK_TRANSFER" || existing.decisionResult !== "SUCCESS" ||
      data?.commandDigest !== digest(command) || !data.result || !Array.isArray(data.work) || !data.work.length) throw mismatch();
  return { result: data.result as Result, work: data.work as unknown as OpenWorkItem[] };
}

/**
 * Çağrıldığı yerler: OfficeLifecycleService.transferHistory. Kartın ayrılış devirleri, en yeni önce. Kapsam denetimi çağırana aittir.
 * Doğrudan pasifleştirme de hukuki sorumlulukları devreder ve devredilen dosyaları kendi LAWYER_DEACTIVATE kaydında tutar.
 */
export async function readTransferRecords(tx: Tx, input: LifecycleRequest) {
  const records = await tx.auditLog.findMany({
    where: {
      tenantId: input.tenantId, entityType: input.cardType, entityId: input.cardId,
      OR: [{ action: "OFFICE_WORK_TRANSFER", decisionResult: "SUCCESS" }, { action: "LAWYER_DEACTIVATE" }],
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { action: true, createdAt: true, metadata: true },
  });
  return records.flatMap(({ action, createdAt: at, metadata }) => {
    const data = metadata as Prisma.JsonObject | null;
    if (action === "LAWYER_DEACTIVATE") {
      const caseIds = (data?.responsibilityTransfer as { caseIds?: string[] } | undefined)?.caseIds ?? [];
      const work = caseIds.map((caseId): OpenWorkItem => ({ kind: "LEGAL", id: caseId, caseId, resolution: "TRANSFER" }));
      return work.length ? [{ at, work, result: { transferred: work.length, unassigned: 0, addedToCase: 0 } }] : [];
    }
    if (!data?.result || !Array.isArray(data.work) || !data.work.length) return [];
    return [{ at, work: data.work as unknown as OpenWorkItem[], result: data.result as Result }];
  });
}

// AuditLog.id is the existing unique database key. A concurrent collision rolls back
// every business write. A retry uses the stored receipt only after current authorization.
export async function recordTransfer(
  tx: Tx, input: LifecycleRequest, command: TransferCommand, result: Result, freezeId: string,
  actorRole: string, items: OpenWorkItem[],
) {
  const { tenantId, actorUserId, cardId, cardType } = input;
  const work = items.filter(row => row.resolution === "TRANSFER" && (!command.items ||
    command.items.some(item => item.kind === row.kind && item.id === row.id)))
    .map(({ kind, id, caseId, resolution }) => ({ kind, id, caseId: caseId ?? null, resolution }));
  try {
    await tx.auditLog.create({ data: {
      id: entryId(tenantId, command.requestId), tenantId, action: "OFFICE_WORK_TRANSFER",
      entityType: cardType, entityId: cardId, userId: actorUserId, actorType: "USER", decisionResult: "SUCCESS",
      requestId: command.requestId, correlationId: command.requestId,
      policyRef: "OFFICE_F01", metadata: { actorRole, commandDigest: digest(command), freezeId, result, work },
    } });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") throw mismatch();
    throw error;
  }
}

/** Çağrıldığı yerler: OfficeLifecycleService.transfer ve AbsenceTransferService.transfer. Kişiler, dosyalar, görevler ve üyelikler kilitlidir. */
export async function applyTransfers(
  tx: Tx, input: LifecycleRequest & Person, command: TransferCommand, items: OpenWorkItem[],
  assignment: TaskAssignmentService, owners: ResponsibleCandidatesService, reason: "OFFBOARDING" | "MANUAL",
): Promise<Result> {
  const { tenantId, actorUserId, cardId, cardType, userId } = input;
  const transfers = items.filter(item => item.resolution === "TRANSFER");
  const selected = command.items ?? transfers.map(({ kind, id }) => ({ kind, id, ...command.all! }));
  if (!selected.length) throw new BadRequestException("Devredilecek iş seçin.");
  let unassigned = 0, addedToCase = 0;
  for (const { kind, id, target, addToCase } of selected) {
    const item = transfers.find(row => row.id === id && row.kind === kind);
    if (!item) refresh();
    const caseId = item.caseId;
    if (!target && kind !== "TASK") throw new BadRequestException("Sorumluluk boş bırakılamaz.");
    let nextAssigneeId: string | null = null;
    if (target) {
      const row = await readCard(tx, { ...target, tenantId });
      if (!row.isActive || (target.cardType === cardType && target.cardId === cardId) ||
          (row.userId && row.userId === userId)) throw new BadRequestException("Geçerli bir devralan seçin.");
      await assertNotOffboardingInTx(tx, tenantId, target.cardType, target.cardId);
      if (row.userId && !await tx.user.findFirst({
        where: { tenantId, id: row.userId, isActive: true }, select: { id: true },
      })) throw new BadRequestException("Devralanın hesabı etkin değil.");
      nextAssigneeId = row.userId;
      if (caseId && target.cardType === "LAWYER") {
        const choice = { tenantId, actorUserId, caseId, nextLawyerId: target.cardId, addToCase, requestId: command.requestId };
        const checked = kind === "LEGAL"
          ? await transferLegalOwnerInTx(tx, { ...choice, previousLawyerId: cardId })
          : await ensureTransferLawyerInTx(tx, choice);
        if (checked.addedToCase) addedToCase++;
      } else if (caseId && !await tx.caseStaff.findFirst({
        where: { caseId, staffMemberId: target.cardId, canView: true, case: { tenantId }, staffMember: { tenantId } },
        select: { id: true },
      })) {
        throw new ForbiddenException("Devralan personelin dosyaya erişimi yok.");
      }
    }
    if (kind === "LEGAL") {
      if (!caseId || target?.cardType !== "LAWYER" || cardType !== "LAWYER") {
        throw new BadRequestException("Hukuki sorumlu avukat seçin.");
      }
    } else if (kind === "TASK") {
      if (!userId || (target && !nextAssigneeId)) throw new BadRequestException("Etkin hesaplı bir devralan seçin.");
      const result = await assignment.assignInTx(tx, {
        tenantId, actorUserId, taskId: id, nextAssigneeId, expectedAssigneeId: userId,
        reason, reasonRef: command.requestId,
      });
      if (!result.changed) refresh();
      if (!nextAssigneeId) unassigned++;
    } else if (kind === "OPERATION" && target) {
      const choice = target.cardType === "LAWYER" ? { responsibleLawyerId: target.cardId } : { responsibleStaffId: target.cardId };
      const prior = {
        responsibleLawyerId: cardType === "LAWYER" ? cardId : null,
        responsibleStaffId: cardType === "STAFF" ? cardId : null,
      };
      await owners.assignOperationOwnerInTx(tx, tenantId, id, choice, actorUserId, prior, "OFFICE_LIFECYCLE_TRANSFER", command.requestId);
    } else refresh();
  }
  return { transferred: selected.length, unassigned, addedToCase, warnings: addedToCase ? ["Vekâletini kontrol edin"] : [] };
}
