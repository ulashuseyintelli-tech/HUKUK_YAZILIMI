import { BadRequestException, ConflictException, ForbiddenException, Injectable } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { turkeyToday } from "../../common/turkey-calendar";
import { PrismaService } from "../../prisma/prisma.service";
import { OfficeApprovalService } from "../office-approval/office-approval.service";
import { AuditService } from "../audit/audit.service";
import { assertNotOffboardingInTx, LifecycleRequest } from "../office-lifecycle/access-state";
import { lockPeople, readCard } from "../office-lifecycle/lifecycle-locks";
import { exactFields } from "../office-lifecycle/transfer-command";
import { activeAbsenceAt, parseAbsencePeriod } from "./absence-period";
import { boundCard, cardFilter, checkSubstitute, listCandidates, managementRole, missing, Reader, requireManagement, stale, Tx } from "./absence-directory";
import { AbsenceTransferService } from "./absence-transfer.service";

const snapshot = { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead };
type Period = ReturnType<typeof parseAbsencePeriod>;
type Command = { kind: "CREATE"; period: Period } |
  { kind: "UPDATE"; period: Period; id: string; version: string } |
  { kind: "CANCEL"; id: string; version: string };
const date = (value: Date) => value.toISOString().slice(0, 10);
function version(value: unknown) {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) {
    throw new BadRequestException("Güncel izin kaydını seçin.");
  }
  return value;
}
const overlap = () => new ConflictException({ code: "ABSENCE_OVERLAP", message: "Bu günlerde etkin bir izin kaydı var." });

@Injectable()
export class PersonAbsenceService {
  constructor(
    private readonly db: PrismaService,
    private readonly auth: OfficeApprovalService,
    private readonly audit: AuditService,
    private readonly transfers: AbsenceTransferService,
  ) {}

  /** Çağrıldığı yerler: PersonAbsenceController.onLeave. Listeye tarih veya vekil taşınmaz. */
  async onLeave(input: Reader) {
    return this.db.$transaction(async tx => {
      if (!await managementRole(tx, this.auth, input, false)) throw new ForbiddenException();
      const { tenantId } = input;
      const office = await tx.office.findUnique({ where: { tenantId }, select: { id: true } });
      if (!office) throw missing();
      const card = { tenantId, isActive: true, OR: [{ officeId: null }, { officeId: office.id }] };
      const now = new Date();
      const rows = await tx.personAbsence.findMany({
        where: { tenantId, ...activeAbsenceAt(now), AND: [{ OR: [{ lawyer: card }, { staffMember: card }] }] },
        select: { lawyerId: true, staffMemberId: true }, orderBy: { id: "asc" },
      });
      return { asOf: turkeyToday(now), departureHistory: await this.transfers.departureHistory(tx, input), people: rows.map(row => row.lawyerId
        ? { cardType: "LAWYER", cardId: row.lawyerId } : { cardType: "STAFF", cardId: row.staffMemberId }) };
    }, snapshot);
  }

  /** Çağrıldığı yerler: PersonAbsenceController.mine, PersonAbsenceController.list. */
  async read(input: Reader | LifecycleRequest) {
    return this.db.$transaction(async tx => {
      const { tenantId, actorUserId } = input;
      const own = !("cardId" in input);
      const request = "cardId" in input ? input : { ...input, ...await boundCard(tx, tenantId, actorUserId) };
      const card = await readCard(tx, request);
      const manager = !own && !!await managementRole(tx, this.auth, request, false);
      if (!manager) {
        if (!card.isActive || card.userId !== actorUserId) throw new ForbiddenException();
        const current = await boundCard(tx, tenantId, actorUserId);
        if (current.cardType !== request.cardType || current.cardId !== request.cardId) throw missing();
      }
      const canManage = manager && card.isActive && !!await managementRole(tx, this.auth, request, true);
      const rows = await tx.personAbsence.findMany({
        where: cardFilter(request),
        select: {
          id: true, startsAt: true, endsAt: true, updatedAt: true, cancelledAt: true,
          substituteUserId: true, substitute: { select: { tenantId: true, name: true, surname: true } },
        },
        orderBy: [{ startsAt: "desc" }, { id: "desc" }],
      });
      const candidates = canManage ? await listCandidates(tx, request) : [];
      const history = manager ? await this.transfers.history(tx, request, rows.map(row => row.id)) : null;
      const today = turkeyToday();
      const periods = rows.map(row => {
        const startsAt = date(row.startsAt), endsAt = row.endsAt && date(row.endsAt);
        const substitute = row.substitute?.tenantId === tenantId ? row.substitute : null;
        return {
          id: row.id, startsAt, endsAt, cancelled: !!row.cancelledAt, version: row.updatedAt.toISOString(),
          active: !row.cancelledAt && startsAt <= today && (!endsAt || today < endsAt),
          substituteUserId: substitute ? row.substituteUserId : null,
          substituteLabel: substitute ? [substitute.name, substitute.surname].join(" ") : null,
          historyRestricted: history?.restricted.has(row.id) ?? false,
          transfers: history?.rows.get(row.id) ?? [],
        };
      });
      return { asOf: today, canManage, canReadHistory: manager, periods, candidates };
    }, snapshot);
  }

  /** Çağrıldığı yerler: PersonAbsenceController.create. */
  create(input: LifecycleRequest, body: unknown) {
    return this.change(input, { kind: "CREATE", period: parseAbsencePeriod(body) });
  }

  /** Çağrıldığı yerler: PersonAbsenceController.update. */
  update(input: LifecycleRequest, id: string, body: unknown) {
    const { version: previous, ...fields } = exactFields(body, ["version", "startsAt", "endsAt", "substituteUserId"]);
    return this.change(input, { kind: "UPDATE", id, version: version(previous), period: parseAbsencePeriod(fields) });
  }

  /** Çağrıldığı yerler: PersonAbsenceController.cancel. */
  cancel(input: LifecycleRequest, id: string, body: unknown) {
    return this.change(input, { kind: "CANCEL", id, version: version(exactFields(body, ["version"]).version) });
  }

  /** Çağrıldığı yerler: create, update, cancel. Kart kilidi boş izin kümesini de korur. */
  private async change(input: LifecycleRequest, command: Command) {
    const { tenantId, actorUserId, cardId, cardType } = input;
    const match = cardFilter(input);
    const period = command.kind === "CANCEL" ? null : command.period;
    const substitute = period?.substituteUserId;
    await requireManagement(this.db, this.auth, input);
    try {
      return await this.db.$transaction(async tx => {
        // Office FK kilidini kartlardan önce al. Dağıtımı kapatan işlem de bürodan başlar.
        const office = await tx.$queryRaw<{ id: string }[]>`
          SELECT "id" FROM "Office" WHERE "tenantId" = ${tenantId} FOR KEY SHARE`;
        if (!office.length) throw missing();
        const target = substitute ? await checkSubstitute(tx, input, substitute) : null;
        const card = await lockPeople(tx, input, target ? [target] : []);
        const actorRole = await requireManagement(tx, this.auth, input);
        if (!card.isActive) throw missing();
        await assertNotOffboardingInTx(tx, tenantId, cardType, cardId);
        if (target && substitute) {
          const current = await checkSubstitute(tx, input, substitute);
          if (target.cardType !== current.cardType || target.cardId !== current.cardId) stale();
          await assertNotOffboardingInTx(tx, tenantId, current.cardType, current.cardId);
        }

        const previous = command.kind === "CREATE" ? null : await this.current(tx, input, command.id, command.version);
        if (period && await tx.personAbsence.findFirst({
          where: {
            ...match, cancelledAt: null, ...(previous ? { id: { not: previous.id } } : {}),
            ...(period.endsAt ? { startsAt: { lt: period.endsAt } } : {}),
            OR: [{ endsAt: null }, { endsAt: { gt: period.startsAt } }],
          }, select: { id: true },
        })) throw overlap();
        const now = new Date(Math.max(Date.now(), (previous?.updatedAt.getTime() ?? 0) + 1));
        const row = previous
          ? await tx.personAbsence.update({
            where: { id: previous.id, ...match, updatedAt: previous.updatedAt, cancelledAt: null },
            data: period ? { ...period, updatedAt: now } : { cancelledAt: now, cancelledById: actorUserId, updatedAt: now },
            select: { id: true },
          })
          : await tx.personAbsence.create({
            data: { ...match, ...period!, createdById: actorUserId, updatedAt: now }, select: { id: true },
          });
        const changedFields = period ? [
          ...(period.startsAt.getTime() !== previous?.startsAt.getTime() ? ["startsAt"] : []),
          ...(period.endsAt?.getTime() !== previous?.endsAt?.getTime() ? ["endsAt"] : []),
          ...(period.substituteUserId !== (previous?.substituteUserId ?? null) ? ["substituteUserId"] : []),
        ] : ["cancelledAt", "cancelledById"];
        const requestId = randomUUID();
        await this.audit.logInTransaction(tx, {
          requestId, correlationId: requestId, policyRef: "F01",
          metadata: { actorRole, changedFields, previousVersion: previous?.updatedAt.toISOString() ?? null, version: now.toISOString() },
          tenantId, userId: actorUserId, actorType: "USER", entityType: "PERSON_ABSENCE", entityId: row.id,
          action: "PERSON_ABSENCE_" + command.kind, decisionResult: "SUCCESS",
        });
        return row;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        if (error.code === "P2025") stale();
        if (error.code === "P2004" && /PersonAbsence_(lawyer|staff)_overlap/.test(String(error.meta?.database_error))) {
          throw overlap();
        }
      }
      throw error;
    }
  }

  /** Çağrıldığı yerler: change. */
  private async current(tx: Tx, input: LifecycleRequest, id: string, expected: string) {
    const row = await tx.personAbsence.findFirst({
      where: { id, ...cardFilter(input) },
      select: { id: true, cancelledAt: true, updatedAt: true, startsAt: true, endsAt: true, substituteUserId: true },
    });
    if (!row) throw missing();
    if (row.cancelledAt || row.updatedAt.toISOString() !== expected) stale();
    return row;
  }
}
