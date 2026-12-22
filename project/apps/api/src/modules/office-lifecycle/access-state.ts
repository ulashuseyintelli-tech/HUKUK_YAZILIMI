import { ConflictException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";

export type CardType = "LAWYER" | "STAFF";
export type Card = { tenantId: string; cardType: CardType; cardId: string };
export type Person = Card & { userId: string | null };
export type LifecycleRequest = Card & { actorUserId: string };

// Envanter ve eski DELETE aynı yerel karta ve aynı tekil hesap bağına dayanır.
export function departureCardWhere({ tenantId, cardType, cardId, userId }: Person) {
  return {
    tenantId, id: cardId, userId,
    responsibleForCases: { none: { tenantId: { not: tenantId } } },
    user: userId ? {
      tenantId,
      ...(cardType === "LAWYER" ? { staffMember: null } : { lawyer: null }),
    } : null,
  };
}

function lifecycleEvents(tenantId: string, cardType: CardType) {
  return {
    where: {
      tenantId, entityType: cardType,
      action: { in: ["OFFICE_ACCESS_FROZEN", "OFFICE_DEPARTURE_COMPLETED", "STAFF_REACTIVATE", "LAWYER_REACTIVATE"] },
      decisionResult: "SUCCESS", actorType: "USER",
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  } satisfies Prisma.AuditLogFindManyArgs;
}

// Alıcı adayı çok olsa da kart başına ayrı sorgu yapılmaz.
export async function availableRecipientIds(
  tx: Prisma.TransactionClient, tenantId: string, cardType: CardType, candidates: { id: string }[],
) {
  if (!candidates.length) return [];
  const ids = candidates.map(row => row.id);
  const { where, orderBy } = lifecycleEvents(tenantId, cardType);
  const events = await tx.auditLog.findMany({
    where: { ...where, entityId: { in: ids } }, orderBy, distinct: ["entityId"],
    select: { entityId: true, action: true },
  });
  const frozen = new Set(events.filter(event => event.action === "OFFICE_ACCESS_FROZEN").map(event => event.entityId));
  return ids.filter(id => !frozen.has(id));
}

// The receipt proves intent only. Transfer also requires the current card binding,
// account state and token version under lock. A passive user alone proves nothing.
export async function lastLifecycleAction(tx: Prisma.TransactionClient, card: Card) {
  const { where, orderBy } = lifecycleEvents(card.tenantId, card.cardType);
  return tx.auditLog.findFirst({
    where: { ...where, entityId: card.cardId }, orderBy,
    select: { id: true, action: true, metadata: true, createdAt: true },
  });
}

/** Kart kilitliyken çağrılır. Davet, hesap bağlama veya açma, ayrılışı geçersiz kılamaz. */
export async function assertNotOffboardingInTx(
  tx: Prisma.TransactionClient, tenantId: string, cardType: CardType, cardId: string,
) {
  const last = await lastLifecycleAction(tx, { tenantId, cardType, cardId });
  if (last?.action === "OFFICE_ACCESS_FROZEN") {
    throw new ConflictException({ code: "OFFBOARDING_IN_PROGRESS", message: "Ayrılış işlemi devam ediyor." });
  }
}
