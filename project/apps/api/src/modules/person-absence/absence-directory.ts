import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import type { OfficeApprovalService } from "../office-approval/office-approval.service";
import type { Card, CardType, LifecycleRequest } from "../office-lifecycle/access-state";

export type Tx = Prisma.TransactionClient;
export type Reader = Pick<LifecycleRequest, "actorUserId" | "tenantId">;
export const missing = () => new NotFoundException("Kişi veya izin dönemi bulunamadı.");
export function stale(): never {
  throw new ConflictException({ code: "ABSENCE_STALE", message: "İzin kaydı değişti. Listeyi yenileyin." });
}

export function cardFilter({ tenantId, cardType, cardId }: Card) {
  return { tenantId, ...(cardType === "LAWYER" ? { lawyerId: cardId } : { staffMemberId: cardId }) };
}

export async function managementRole(tx: Tx, auth: OfficeApprovalService, input: Reader, write: boolean) {
  const { tenantId, actorUserId } = input;
  if (!actorUserId || !tenantId || !await auth.isF01ActorAuthorized(actorUserId, tenantId, undefined, { db: tx, write })) return null;
  const actor = await tx.user.findFirst({
    where: { id: actorUserId, tenantId, isActive: true, staffMember: null, OR: [
      { lawyer: null }, { lawyer: { tenantId, isActive: true } },
    ] }, select: { role: true },
  });
  return actor?.role ?? null;
}

export async function requireManagement(tx: Tx, auth: OfficeApprovalService, input: Reader) {
  const role = await managementRole(tx, auth, input, true);
  if (!role) throw new ForbiddenException("İzin yönetimi yetkiniz yok.");
  return role;
}

// Dolu kart bağı aynı büroda ve tek olmalı. Birbirinden farklı iki kartı tahminle birleştirme.
export async function boundCard(tx: Tx, tenantId: string, userId: string) {
  const fields = { tenantId: true, officeId: true, id: true, isActive: true } as const;
  const user = await tx.user.findFirst({
    where: { id: userId, tenantId, isActive: true },
    select: { lawyer: { select: fields }, staffMember: { select: fields } },
  });
  if (!user || !!user.lawyer === !!user.staffMember) throw missing();
  const card = user.lawyer ?? user.staffMember!;
  if (!card.isActive || card.tenantId !== tenantId) throw missing();
  const office = await tx.office.findUnique({ where: { tenantId }, select: { id: true } });
  if (!office || (card.officeId !== null && card.officeId !== office.id)) throw missing();
  return { cardType: (user.lawyer ? "LAWYER" : "STAFF") as CardType, cardId: card.id };
}

export async function checkSubstitute(tx: Tx, input: Card, id: string) {
  const destination = await boundCard(tx, input.tenantId, id);
  if (destination.cardId === input.cardId && destination.cardType === input.cardType) {
    throw new BadRequestException("Kişi kendisinin vekili olamaz.");
  }
  return destination;
}

export async function listCandidates(tx: Tx, input: Card) {
  const { tenantId } = input;
  const office = await tx.office.findUnique({ where: { tenantId }, select: { id: true } });
  if (!office) throw missing();
  const where = { tenantId, isActive: true, OR: [{ officeId: office.id }, { officeId: null }] };
  const lawyers = await tx.lawyer.findMany({
    where: { ...where, AND: [{ OR: [{ userId: null }, { user: { tenantId, isActive: true, staffMember: null } }] }] },
    select: { id: true, userId: true, name: true, surname: true }, orderBy: [{ surname: "asc" }, { id: "asc" }],
  });
  const staff = await tx.staffMember.findMany({
    where: { ...where, AND: [{ OR: [{ userId: null }, { user: { tenantId, isActive: true, lawyer: null } }] }] },
    select: { id: true, userId: true, firstName: true, lastName: true }, orderBy: [{ lastName: "asc" }, { id: "asc" }],
  });
  return [
    ...lawyers.map(l => ({ cardType: "LAWYER" as const, cardId: l.id, userId: l.userId, label: [l.name, l.surname].join(" ") })),
    ...staff.map(s => ({ cardType: "STAFF" as const, cardId: s.id, userId: s.userId, label: [s.firstName, s.lastName].join(" ") })),
  ].filter(row => row.cardType !== input.cardType || row.cardId !== input.cardId);
}
