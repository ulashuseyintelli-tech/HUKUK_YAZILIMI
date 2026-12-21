import type { Prisma } from "@prisma/client";

export type PersonAvailability = {
  eligible: boolean;
  reason: "OK" | "INACTIVE" | "ON_LEAVE" | "NOT_FOUND";
};

export interface PersonAvailabilityContract {
  getAvailability(
    tx: Prisma.TransactionClient,
    tenantId: string,
    userIds: string[],
    at: Date,
  ): Promise<Map<string, PersonAvailability>>;
}
