import { BadRequestException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { foldField } from "@/common/address-hash.util";
import type { AuditLogInput } from "../audit/audit.service";

/**
 * Tereke ve kamu kurumu borçlusunda muhatap kararı (owner kararı 27.12.2026, soru 26/A). Görevli avukat muhatabı ve gerekçesini yazar;
 * terekede mirasçılar tek tek seçilir (İİK 53), kamu kurumunda elektronik tebligat esastır (TK 7/a), başka yol nedeni yazılarak seçilir.
 * Karar tebliğ rejimi, tebliğ tarihi ya da süre YAZMAZ. Bütün mirasçılara tebliğ gerekip gerekmediğini program söylemez; avukat belirler.
 *
 * `Tebligat.metadata` içinde iki ayrı kayıt durur: `recipientDecision` evrak oluşturulurken verilen karar (evrakla birlikte kalır),
 * `recipientReview` bekleyen incelemeyi kapatan karar (yeni posta sonucu girilince düşer, inceleme yeniden açılır).
 */
export interface RecipientDecision {
  kind: "ESTATE" | "PUBLIC_INSTITUTION";
  /** Mirasçı listesi yeniden yazılınca kimlikler değişir; ad da tutulur. */
  heirId: string | null;
  recipientName: string;
  reason: string;
  electronicNotPossibleReason: string | null;
  decidedById: string;
  decidedAt: string;
}
export interface RecipientDecisionInput {
  recipientHeirId?: string | null;
  recipientName?: string | null;
  reason?: string | null;
  electronicNotPossibleReason?: string | null;
}

export const ONLY_ASSIGNED_LAWYER = "Bu kararı yalnız dosyada görevli avukat kaydedebilir.";
/** Dosyada görevli avukat hiç yoksa ret, ne yapılacağını da söyler. */
export const NO_ASSIGNED_LAWYER = `${ONLY_ASSIGNED_LAWYER} Dosyada görevli avukat yok; önce dosyaya avukat atayın.`;
const ELECTRONIC_FIRST = "Kamu kurumu borçluda elektronik tebligat esastır (TK 7/a). Başka yol seçiyorsanız elektronik tebligatın neden yapılamadığını yazın.";
const MAX_LENGTH = 1000;
const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
export const isElectronic = (channel: string): boolean => channel === "UETS" || channel === "KEP";

type StoredKey = "recipientDecision" | "recipientReview";
const asObject = (metadata: unknown): Prisma.JsonObject => (metadata && typeof metadata === "object" && !Array.isArray(metadata) ? (metadata as Prisma.JsonObject) : {});
export const storedDecision = (metadata: unknown, key: StoredKey): RecipientDecision | undefined => (asObject(metadata)[key] as unknown as RecipientDecision | undefined) ?? undefined;
/** Tereke evrakı tek mirasçıya çıkarıldı: tebliği borçlu kartına, yani öteki mirasçılara geçmez (soru 26/A). Karar evrak oluşturulurken yazılır, sonradan değişmez. */
export const isOneHeirNotice = (row: { metadata?: unknown }): boolean => storedDecision(row.metadata, "recipientDecision")?.kind === "ESTATE";
export const withDecision = (metadata: unknown, key: StoredKey, decision: RecipientDecision): Prisma.InputJsonObject => ({ ...asObject(metadata), [key]: { ...decision } }) as Prisma.InputJsonObject;
export const withoutReview = (metadata: unknown): Prisma.InputJsonObject => {
  const { recipientReview: _closed, ...rest } = asObject(metadata);
  return rest as Prisma.InputJsonObject;
};

/** Kararı ve mirasçının kayıttaki kimliğini döner; eksik ya da tutarsız girişte hiçbir şey yazılmadan 400. Yetkiyi çağıran denetler. */
export async function decideRecipient(
  db: Pick<Prisma.TransactionClient, "estateHeir">,
  target: { kind: RecipientDecision["kind"]; debtorId: string; channel: string; earlier?: RecipientDecision },
  given: RecipientDecisionInput,
  userId: string,
): Promise<{ decision: RecipientDecision; tckn: string | null }> {
  const { kind, debtorId, channel, earlier } = target;
  const [reason, noElectronic, name] = [text(given.reason), text(given.electronicNotPossibleReason), text(given.recipientName)];
  if (!reason) throw new BadRequestException("Muhatap kararının gerekçesini yazın.");
  if ([reason, noElectronic, name].some((value) => value.length > MAX_LENGTH)) throw new BadRequestException(`Muhatap ve gerekçe en çok ${MAX_LENGTH} karakter olabilir.`);
  const record = { reason, decidedById: userId, decidedAt: new Date().toISOString() };
  if (kind === "ESTATE") {
    const heirId = text(given.recipientHeirId);
    const heir = heirId ? await db.estateHeir.findFirst({ where: { id: heirId, debtorId } }) : null;
    if (!heir) throw new BadRequestException("Mirasçıyı seçin; tereke borçlusunda her mirasçı için ayrı karar yazılır. Mirasçı listede yoksa önce borçlu kartına ekleyin.");
    if (earlier && !sameHeir(earlier, heir)) throw new BadRequestException("Bu evrak başka bir mirasçıya çıkarıldı; o mirasçıyı seçin.");
    return { decision: { kind, heirId: heir.id, recipientName: heir.name, electronicNotPossibleReason: null, ...record }, tckn: heir.tckn };
  }
  if (!name) throw new BadRequestException("Muhatap kurumu ya da birimini yazın.");
  const electronicNotPossibleReason = noElectronic || earlier?.electronicNotPossibleReason || null;
  if (!isElectronic(channel) && !electronicNotPossibleReason) throw new BadRequestException(ELECTRONIC_FIRST);
  return { decision: { kind, heirId: null, recipientName: name, electronicNotPossibleReason: isElectronic(channel) ? null : electronicNotPossibleReason, ...record }, tckn: null };
}

export const sameHeir = (decision: Pick<RecipientDecision, "heirId" | "recipientName"> | undefined, heir: { id: string; name: string }): boolean =>
  !!decision && (decision.heirId === heir.id || foldField(decision.recipientName) === foldField(heir.name));

export const recipientAudit = (action: "TEBLIGAT_RECIPIENT_DECIDED" | "TEBLIGAT_RECIPIENT_REVIEW_CLOSED", tenantId: string, tebligatId: string, decision: RecipientDecision): AuditLogInput => ({
  tenantId, action, entityType: "TEBLIGAT", entityId: tebligatId, userId: decision.decidedById, metadata: { ...decision },
});
