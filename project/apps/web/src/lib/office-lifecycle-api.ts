import { z } from "zod";
import { api } from "./api";

export function lawyerCreationReviewMessage(error: unknown): string | null {
  const failure = error as { status?: number; body?: { code?: string } } | null;
  if (failure?.status !== 409) return null;
  switch (failure.body?.code) {
    case "LAWYER_REACTIVATION_REVIEW":
      return "Pasif avukat kartı bulundu. Büro Ayarları > Avukatlar bölümünde pasif kartı inceleyin. Kart etkinleştirilirse kayıtlı avukatı seçin.";
    case "LAWYER_IDENTITY_REVIEW":
      return "Ad ve soyad benzerliği kimliği doğrulamak için yeterli değil. Avukatın baro ve sicil bilgilerini kontrol edin.";
    default:
      return null;
  }
}

export interface InactiveLawyer {
  id: string;
  name: string;
  surname: string;
  barCity?: string | null;
  barNumber?: string | null;
}

export async function listInactiveLawyers(): Promise<InactiveLawyer[]> {
  const { data } = await api.get<(InactiveLawyer & { isActive: boolean })[]>("/lawyers?includeInactive=true");
  if (!Array.isArray(data) || data.some(row => !row?.id || typeof row.isActive !== "boolean" || !row.name || !row.surname)) {
    throw new Error("Pasif avukatlar yüklenemedi.");
  }
  return data.filter(row => !row.isActive).map(({ id, name, surname, barCity, barNumber }) => ({ id, name, surname, barCity, barNumber }));
}

// Önceki rütbe, izinler ve hesap bilgileri bu işlemde gönderilmez.
export const reactivateLawyer = (id: string) => api.post(`/lawyers/${encodeURIComponent(id)}/reactivate`, {});
export type DepartureCard = { cardType: "LAWYER" | "STAFF"; cardId: string; label: string };
type CardRef = Pick<DepartureCard, "cardType" | "cardId">;
type Choice = { target: CardRef; addToCase?: true } | { target: null };
type WorkKind = "TASK" | "OPERATION" | "LEGAL";
export type TransferPlan = Choice | { items: (Choice & { id: string; kind: WorkKind })[] };
export type TransferRequest = TransferPlan & { fingerprint: string; requestId: string };

const id = z.string().trim().min(1);
const count = z.number().int().nonnegative();
const row = z.object({
  id, caseId: id.nullish(),
  kind: z.enum(["TASK", "REJECTED_UNASSIGNED", "AUTO_SYSTEM", "OPERATION", "LEGAL", "CASE_STAFF",
    "APPROVAL", "INVITE", "OFFICE_RECIPIENT", "ADDRESS", "ICRABOT", "UYAP_APPROVAL", "UYAP_SIGNATURE"]),
  resolution: z.enum(["TRANSFER", "SEPARATE", "INFO"]),
  stage: z.enum(["OPEN", "AWAITING", "REVISION_REQUESTED", "REJECTED"]).optional(),
  channel: z.enum(["ESCALATION_MANAGER", "ESCALATION_FOUNDER", "TEAM_LEAD", "POA_EXPIRY", "OP_STAFF_TYPE"]).optional(),
  scheduled: z.boolean().optional(), referenceOnly: z.boolean().optional(),
  lastRecipient: z.boolean().optional(), noEligibleReviewer: z.boolean().optional(),
});
export type DepartureItem = z.infer<typeof row>;
export type TransferItem = DepartureItem & { kind: WorkKind };
export function isTransferItem(item: DepartureItem): item is TransferItem {
  return item.resolution === "TRANSFER" && ["TASK", "OPERATION", "LEGAL"].includes(item.kind);
}

// Kısmi ya da tutarsız bir yanıt, "açık iş yok" kararı üretemez.
const inventory = z.object({
  items: z.array(row),
  counts: z.object({ total: count, transfer: count, separate: count, info: count, noEligibleReviewer: count }),
  receiptId: id.nullable(), accountActive: z.boolean().nullable(),
  restricted: z.array(z.string()).default([]),
});
function consistent({ items, counts }: z.infer<typeof inventory>) {
  const transfers = items.filter(isTransferItem);
  return counts.total === items.length && counts.transfer === transfers.length &&
    counts.separate === items.filter(item => item.resolution === "SEPARATE").length &&
    counts.info === items.filter(item => item.resolution === "INFO").length &&
    counts.noEligibleReviewer === items.filter(item => item.noEligibleReviewer).length &&
    counts.transfer + counts.separate + counts.info === counts.total &&
    new Set(transfers.map(item => item.kind + ":" + item.id)).size === transfers.length &&
    items.every(item => !["LEGAL", "OPERATION"].includes(item.kind) || (isTransferItem(item) && !!item.caseId));
}
const open = inventory.extend({
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  state: z.enum(["ACTIVE", "FROZEN", "ACCOUNT_INACTIVE", "NO_ACCOUNT", "INACTIVE", "COMPLETED"]),
  frozen: z.boolean(), canAddToCase: z.boolean().default(false),
}).refine(data => consistent(data) &&
  Boolean(data.receiptId) === (data.frozen || data.state === "COMPLETED") &&
  data.frozen === (data.state === "FROZEN" || (data.state === "NO_ACCOUNT" && !!data.receiptId)) &&
  (data.state !== "NO_ACCOUNT" || data.accountActive === null) &&
  (data.state !== "ACTIVE" || data.accountActive === true) &&
  (!["FROZEN", "ACCOUNT_INACTIVE"].includes(data.state) || data.accountActive === false) &&
  (data.state !== "COMPLETED" || (data.accountActive !== true && !data.counts.transfer)));
const done = inventory.extend({
  state: z.literal("COMPLETED"), accountActive: z.literal(false).nullable(), receiptId: id,
}).refine(data => consistent(data) && data.counts.transfer === 0);
export type DepartureStatus = z.infer<typeof open> | z.infer<typeof done>;

const path = (card: CardRef) => "/office-lifecycle/people/" + card.cardType + "/" + encodeURIComponent(card.cardId);
export async function readDeparture(card: CardRef) {
  return open.parse((await api.get<unknown>(path(card) + "/open-work")).data);
}
export async function freezeDeparture(card: CardRef) {
  const { data } = await api.post<unknown>(path(card) + "/freeze-access", {});
  return z.object({ state: z.enum(["NO_ACCOUNT", "FROZEN"]), receiptId: id }).parse(data);
}
export async function transferDeparture(card: CardRef, command: TransferRequest, expected: number) {
  const { data } = await api.post<unknown>(path(card) + "/transfer", command);
  return z.object({ transferred: count, unassigned: count, addedToCase: count, warnings: z.array(z.string()) })
    .refine(result => result.transferred === expected && expected > 0 &&
      result.unassigned + result.addedToCase <= expected).parse(data);
}
export async function completeDeparture(card: CardRef) {
  return done.parse((await api.post<unknown>(path(card) + "/complete", {})).data);
}
