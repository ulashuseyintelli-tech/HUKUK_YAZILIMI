import { BadRequestException } from "@nestjs/common";
import type { CardType } from "./access-state";

export type Destination = { cardType: CardType; cardId: string };
export type Selection = { target: Destination | null; addToCase: boolean };
type Item = Selection & { kind: "TASK" | "LEGAL" | "OPERATION"; id: string };
export type TransferCommand = {
  requestId: string; fingerprint: string;
  all?: Selection; items?: Item[];
};

function invalid(): never {
  throw new BadRequestException("Devir isteği geçersiz. Tek bir devralan veya açık kalem seçimleri belirtin.");
}
export function exactFields(value: unknown, allowed: string[]) {
  if (value == null || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(key => !allowed.includes(key))) invalid();
  return value as Record<string, unknown>;
}
function id(value: unknown) {
  if (typeof value !== "string" || !value.trim() || value !== value.trim() || value.length > 128) invalid();
  return value;
}
export function cardType(value: unknown): CardType {
  if (value !== "LAWYER" && value !== "STAFF") invalid();
  return value;
}
function selection(row: Record<string, unknown>): Selection {
  if (row.addToCase !== undefined && typeof row.addToCase !== "boolean") invalid();
  if (row.target === null && row.addToCase === undefined) return { target: null, addToCase: false };
  const target = exactFields(row.target, ["cardType", "cardId"]);
  const type = cardType(target.cardType);
  if (row.addToCase && type !== "LAWYER") invalid();
  return { target: { cardType: type, cardId: id(target.cardId) }, addToCase: row.addToCase === true };
}

// Fixed property order and a unique key for each selected item also define the replay digest.
export function parseTransfer(value: unknown): TransferCommand {
  const data = exactFields(value, ["requestId", "fingerprint", "target", "addToCase", "items"]);
  const requestId = id(data.requestId), fingerprint = id(data.fingerprint);
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(requestId) || !/^[a-f0-9]{64}$/.test(fingerprint)) invalid();
  if (data.items === undefined) return { requestId, fingerprint, all: selection(data) };
  if ("target" in data || "addToCase" in data || !Array.isArray(data.items) || !data.items.length) invalid();
  const seen = new Set<string>();
  const items = data.items.map((value): Item => {
    const row = exactFields(value, ["kind", "id", "target", "addToCase"]);
    const key = id(row.id), kind = row.kind;
    if (kind !== "TASK" && kind !== "OPERATION" && kind !== "LEGAL") invalid();
    if (seen.has(kind + ":" + key)) invalid();
    seen.add(kind + ":" + key);
    return { kind, id: key, ...selection(row) };
  });
  return { requestId, fingerprint, items };
}
