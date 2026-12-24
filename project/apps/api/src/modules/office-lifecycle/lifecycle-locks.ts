import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { lockCaseOrderForChange } from "@/common/case-task-order";
import { assertCardOfficeInTx } from "../person-availability/manager-continuity";
import type { Card, LifecycleRequest } from "./access-state";
import type { Destination } from "./transfer-command";
import type { OpenWorkItem } from "./open-work";

type Tx = Prisma.TransactionClient;
const fields = { id: true, officeId: true, userId: true, isActive: true, updatedAt: true } as const;
export function refresh(): never {
  throw new ConflictException({ code: "OPEN_WORK_CHANGED", message: "Kayıtlar değişti. Listeyi yenileyin." });
}
export async function readCard(tx: Tx, { tenantId, cardType, cardId }: Card) {
  const where = { id: cardId, tenantId };
  const row = cardType === "LAWYER"
    ? await tx.lawyer.findFirst({ where, select: fields })
    : await tx.staffMember.findFirst({ where, select: fields });
  if (!row) throw new NotFoundException("Kişi bulunamadı.");
  await assertCardOfficeInTx(tx, tenantId, row.officeId);
  return row;
}

export async function lockPeople(tx: Tx, request: LifecycleRequest, targets: Destination[]) {
  const { tenantId, actorUserId } = request;
  const cards = [request, ...targets];
  const rows = await Promise.all(cards.map(c => readCard(tx, { ...c, tenantId })));
  const accounts = [...new Set([actorUserId, ...rows.flatMap(row => row.userId ? [row.userId] : [])])];
  const ids = [...new Set(cards.map(card => card.cardId))];
  // Include the actor and both possible card links. A missing row cannot be proof of a locked binding.
  const lawyers = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "Lawyer" WHERE "tenantId" = ${tenantId}
    AND ("id" IN (${Prisma.join(ids)}) OR "userId" IN (${Prisma.join(accounts)})) ORDER BY "id" FOR UPDATE`;
  const staff = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "StaffMember" WHERE "tenantId" = ${tenantId}
    AND ("id" IN (${Prisma.join(ids)}) OR "userId" IN (${Prisma.join(accounts)})) ORDER BY "id" FOR UPDATE`;
  const users = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "User" WHERE "tenantId" = ${tenantId} AND "id" IN (${Prisma.join(accounts)}) ORDER BY "id" FOR UPDATE`;
  if (users.length !== accounts.length) throw new NotFoundException("Hesap bulunamadı.");
  const bindings = await tx.user.findMany({
    where: { tenantId, id: { in: accounts } },
    select: { id: true, lawyer: { select: { id: true } }, staffMember: { select: { id: true } } },
  });
  for (const binding of bindings) {
    if ((binding.lawyer && !lawyers.some(row => row.id === binding.lawyer!.id)) ||
        (binding.staffMember && !staff.some(row => row.id === binding.staffMember!.id)) ||
        (binding.lawyer && binding.staffMember)) {
      if (binding.id === actorUserId) throw new ForbiddenException("İşlem yetkisi doğrulanamadı.");
      throw new NotFoundException("Kişi bağlantısı doğrulanamadı.");
    }
  }
  for (const [i, card] of cards.entries()) {
    const current = await readCard(tx, { ...card, tenantId });
    if (current.userId !== rows[i].userId || current.updatedAt.getTime() !== rows[i].updatedAt.getTime() ||
        !(card.cardType === "LAWYER" ? lawyers : staff).some(row => row.id === card.cardId)) refresh();
  }
  return rows[0];
}

export async function lockWork(tx: Tx, tenantId: string, items: OpenWorkItem[]) {
  const cases = [...new Set(items.flatMap(item => item.caseId ? [item.caseId] : []))];
  const tasks = items.filter(item => ["TASK", "AUTO_SYSTEM", "REJECTED_UNASSIGNED"].includes(item.kind)).map(row => row.id);
  if (cases.length) await lockCaseOrderForChange(tx, cases);
  if (cases.length) await tx.$queryRaw`SELECT "id" FROM "Case" WHERE "tenantId" = ${tenantId}
    AND "id" IN (${Prisma.join(cases)}) ORDER BY "id" FOR UPDATE`;
  if (tasks.length) await tx.$queryRaw`SELECT "id" FROM "Task" WHERE "tenantId" = ${tenantId}
    AND "id" IN (${Prisma.join(tasks)}) ORDER BY "id" FOR UPDATE`;
  if (cases.length) {
    await tx.$queryRaw`SELECT "id" FROM "CaseLawyer" WHERE "caseId" IN (${Prisma.join(cases)}) ORDER BY "id" FOR UPDATE`;
    await tx.$queryRaw`SELECT "id" FROM "CaseStaff" WHERE "caseId" IN (${Prisma.join(cases)}) ORDER BY "id" FOR SHARE`;
  }
}
