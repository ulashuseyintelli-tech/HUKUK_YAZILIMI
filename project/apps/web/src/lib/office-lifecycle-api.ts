import { z } from "zod/v3";
import { api } from "./api";
import { isCalendarDay } from "./turkey-calendar";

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
function consistent({ items, counts }: Pick<z.infer<typeof inventory>, "items" | "counts">) {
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
  return transferResult(data, expected);
}
function transferResult(data: unknown, expected: number) {
  return z.object({ transferred: count, unassigned: count, addedToCase: count, warnings: z.array(z.string()) })
    .refine(result => result.transferred === expected && expected > 0 &&
      result.unassigned + result.addedToCase <= expected).parse(data);
}
export async function completeDeparture(card: CardRef) {
  return done.parse((await api.post<unknown>(path(card) + "/complete", {})).data);
}

const day = z.string().refine(value => isCalendarDay(value) && !value.startsWith("0000"));
const card = z.object({ cardType: z.enum(["LAWYER", "STAFF"]), cardId: id });
// `departureHistory`: ayrılış ve devir kaydını okuyabildiği kart türleri. Sunucu bildirmezse giriş açılmaz.
const onLeave = z.object({ asOf: day, people: z.array(card), departureHistory: z.array(card.shape.cardType).default([]) });
const period = z.object({
  id, startsAt: day, endsAt: day.nullable(), version: z.string().datetime(),
  historyRestricted: z.boolean(), cancelled: z.boolean(), active: z.boolean(), substituteUserId: id.nullable(), substituteLabel: id.nullable(),
  transfers: z.array(z.object({ at: z.string().datetime(), transferred: count, unassigned: count, addedToCase: count })),
}).refine(p => !(p.cancelled && p.active) && (!p.endsAt || p.startsAt < p.endsAt));
const absences = z.object({
  asOf: day, canManage: z.boolean(), canReadHistory: z.boolean().optional(), periods: z.array(period),
  candidates: z.array(card.extend({ label: id, userId: id.nullable() })),
}).refine(data =>
  new Set(data.periods.map(p => p.id)).size === data.periods.length &&
  new Set(data.candidates.map(c => c.cardType + ":" + c.cardId)).size === data.candidates.length);
const absenceWork = inventory.omit({ accountActive: true, receiptId: true }).extend({
  periodVersion: z.string().datetime(),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/), canAddToCase: z.boolean(), restricted: z.array(z.string()),
}).refine(consistent);
export type AbsencePeriod = z.infer<typeof period>;
export type AbsenceDetails = z.infer<typeof absences>;
export type AbsenceWork = z.infer<typeof absenceWork>;
export type AbsenceInput = Pick<AbsencePeriod, "startsAt" | "endsAt" | "substituteUserId">;

const periodsPath = (person: CardRef) => path(person) + "/absences";
const periodPath = (person: CardRef, periodId: string) => periodsPath(person) + "/" + encodeURIComponent(periodId);

// Kişi listesine tarih aralığı, vekil veya başka profil bilgisi taşınmaz.
export async function readOnLeave() {
  return onLeave.parse((await api.get<unknown>("/office-lifecycle/people/on-leave")).data);
}

export async function readAbsences(person: CardRef | null): Promise<AbsenceDetails> {
  const endpoint = person ? periodsPath(person) : "/office-lifecycle/people/me/absences";
  const result = absences.parse((await api.get<unknown>(endpoint)).data);
  if (person && result.canManage) return result;
  if (person && result.canReadHistory) return { ...result, candidates: [] };
  return { asOf: result.asOf, canManage: false, candidates: [], periods: result.periods.map(p => ({ ...p, historyRestricted: false, transfers: [] })) };
}

export async function saveAbsence(person: CardRef, input: AbsenceInput, prior: AbsencePeriod | null) {
  const { startsAt, endsAt, substituteUserId } = input;
  const body = { startsAt, endsAt, substituteUserId };
  const result = prior
    ? await api.put<unknown>(periodPath(person, prior.id), { ...body, version: prior.version })
    : await api.post<unknown>(periodsPath(person), body);
  return z.object({ id: prior ? z.literal(prior.id) : id }).parse(result.data);
}

export async function cancelAbsence(person: CardRef, prior: AbsencePeriod) {
  const result = await api.post<unknown>(periodPath(person, prior.id) + "/cancel", { version: prior.version });
  return z.object({ id: z.literal(prior.id) }).parse(result.data);
}

export async function readAbsenceWork(person: CardRef, periodId: string) {
  const result = await api.get<unknown>(periodPath(person, periodId) + "/open-work");
  return absenceWork.parse(result.data);
}

export async function transferAbsenceWork(person: CardRef, periodId: string, command: TransferRequest, expected: number) {
  const result = await api.post<unknown>(periodPath(person, periodId) + "/transfer", command);
  return transferResult(result.data, expected);
}
