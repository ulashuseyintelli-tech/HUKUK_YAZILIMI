import { BadRequestException } from "@nestjs/common";
import { toTurkeyCalendarDay, turkeyCalendarDate } from "../../common/turkey-calendar";

function invalid(): never {
  throw new BadRequestException("İzin başlangıcını, varsa işe dönüş gününü ve vekili kontrol edin.");
}

// PostgreSQL DATE saat taşımaz. Prisma bu takvim gününü UTC gece yarısıyla temsil eder.
function day(value: unknown) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      value.startsWith("0000") || toTurkeyCalendarDay(value) !== value) invalid();
  return new Date(value);
}

export function parseAbsencePeriod(body: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).some(key => !["startsAt", "endsAt", "substituteUserId"].includes(key))) invalid();
  const input = body as Record<string, unknown>;
  const startsAt = day(input.startsAt);
  const endsAt = input.endsAt == null ? null : day(input.endsAt);
  if (endsAt && endsAt <= startsAt) invalid();
  const substituteUserId = input.substituteUserId ?? null;
  if (substituteUserId !== null && (typeof substituteUserId !== "string" || !substituteUserId ||
      substituteUserId !== substituteUserId.trim() || substituteUserId.length > 128)) invalid();
  return { startsAt, endsAt, substituteUserId };
}

/** Başlangıç dahil, işe dönüş günü hariç. */
export function activeAbsenceAt(instant: Date) {
  const today = new Date(turkeyCalendarDate(instant));
  return { startsAt: { lte: today }, cancelledAt: null, OR: [{ endsAt: null }, { endsAt: { gt: today } }] };
}
