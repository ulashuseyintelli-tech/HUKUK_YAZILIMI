import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { DebtorAddress, Prisma } from "@prisma/client";
import { computeAddressHash } from "@/common/address-hash.util";
import type { PrismaService } from "@/prisma/prisma.service";
import { AddressEdit, addressTextChanges, recordedOriginAfter } from "./address-verification-basis";

type AddressHistoryEvent = "TEXT_CHANGED" | "VERIFIED" | "VERIFICATION_REMOVED" | "ELIGIBILITY_DECIDED" | "ELIGIBILITY_CLEARED" | "DELETED";

/** Satırın değişiklikten önceki hâlini, değiştireni ve zamanı yazar (FINAL R04 ADR-1). Satırı yazan işlemin içinde çağrılır. */
export const recordAddressHistory = (
  tx: Prisma.TransactionClient,
  tenantId: string,
  before: DebtorAddress,
  event: AddressHistoryEvent,
  verifiedAfter: boolean,
  actorUserId?: string | null,
) =>
  tx.debtorAddressHistory.create({
    data: {
      tenantId, debtorId: before.debtorId, addressId: before.id, event, verifiedAfter, actorUserId: actorUserId ?? null,
      type: before.type, source: before.source, street: before.street, city: before.city, district: before.district,
      postalCode: before.postalCode, country: before.country,
      verified: before.verified, verifiedAt: before.verifiedAt, verifiedSource: before.verifiedSource, recordedOrigin: before.recordedOrigin,
      serviceEligibility: before.serviceEligibility, tk21_2Eligibility: before.tk21_2Eligibility, eligibilityBasis: before.eligibilityBasis,
      eligibilityDecidedById: before.eligibilityDecidedById, eligibilityDecidedAt: before.eligibilityDecidedAt,
    },
  });

/**
 * Adresi siler; son hâli, kararı, kökeni ve sileni geçmişte kalır (FINAL R04 ADR-1). İki silme ucunun tek yazma yolu. Bir dosyada seçili
 * adres silinmez.
 */
export async function deleteDebtorAddress(prisma: PrismaService, tenantId: string, addressId: string, userId?: string | null): Promise<DebtorAddress> {
  return prisma.$transaction(async (tx) => {
    // Kilit: araya giren düzenleme ya da karar geçmişe yazılmadan silinmez.
    await tx.$queryRaw`SELECT "id" FROM "DebtorAddress" WHERE "id" = ${addressId} FOR UPDATE`;
    const address = await tx.debtorAddress.findFirst({ where: { id: addressId, debtor: { tenantId } } });
    if (!address) throw new NotFoundException("Adres bulunamadı");
    if (await tx.caseDebtor.count({ where: { selectedAddressId: addressId } })) {
      throw new BadRequestException("Bu adres aktif takiplerde tebligat adresi olarak seçili. Önce takiplerdeki adresi değiştirin.");
    }
    await recordAddressHistory(tx, tenantId, address, "DELETED", false, userId);
    return tx.debtorAddress.delete({ where: { id: addressId } });
  });
}

/** Tek satırlık adres metni; ekleme ve düzenleme aynı biçimi yazar. */
export const addressFullText = (a: { street: string; district?: string | null; city: string }): string =>
  [a.street, a.district, a.city].filter(Boolean).join(", ");

const UNDECIDED = { serviceEligibility: null, tk21_2Eligibility: null, eligibilityBasis: null, eligibilityDecidedById: null, eligibilityDecidedAt: null };

/** Kararı okunan satıra bakarak verir: satırı değiştirecek alanlar ve bunun yeni bir elle doğrulama olup olmadığı. */
type EditPlan = (row: DebtorAddress) => { data: Prisma.DebtorAddressUncheckedUpdateManyInput; manuallyVerified?: boolean };

const MAX_ATTEMPTS = 5;

/**
 * Adres düzenlemesinin tek yazma yolu (FINAL R04 ADR-1). Satır, okunduğu andaki `updatedAt` değişmediyse yazılır; araya saha teyidi,
 * kurum yanıtı ya da başka düzenleme girdiyse güncel satır yeniden okunur ve karar baştan verilir. Tam metin, tekilleştirme özeti,
 * uygunluk kararının düşmesi ve geçmiş aynı işlemde yazılır.
 */
export async function editDebtorAddress(
  prisma: PrismaService,
  first: DebtorAddress,
  edit: AddressEdit & { postalCode?: string | null },
  actor: { tenantId: string; userId?: string | null },
  plan: EditPlan,
): Promise<{ before: DebtorAddress; after: DebtorAddress }> {
  let before = first;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const { data, manuallyVerified } = plan(before);
    const next = { ...before, ...Object.fromEntries(Object.entries(edit).filter(([, value]) => value !== undefined)) } as DebtorAddress;
    const textChanged = addressTextChanges(before, edit);
    const typeChanged = data.type !== undefined && data.type !== before.type;
    const decided = !!(before.serviceEligibility || before.tk21_2Eligibility);
    const verifiedAfter = (data.verified as boolean | undefined) ?? before.verified;
    try {
      const after = await prisma.$transaction(async (tx) => {
        const addressHash = computeAddressHash(next);
        const taken = addressHash && (await tx.debtorAddress.findFirst({ where: { debtorId: before.debtorId, addressHash, id: { not: before.id } }, select: { id: true } }));
        const { count } = await tx.debtorAddress.updateMany({
          where: { id: before.id, updatedAt: before.updatedAt },
          data: {
            ...data,
            recordedOrigin: recordedOriginAfter(before, edit),
            ...((["street", "district", "city"] as const).some((field) => next[field] !== before[field]) ? { fullText: addressFullText(next) } : {}),
            addressHash: taken ? null : addressHash, // metni başka satırınkiyle aynı olan satır özeti taşıyamaz
            ...(decided && (textChanged || typeChanged) ? UNDECIDED : {}),
          },
        });
        if (!count) return null;
        const event: AddressHistoryEvent | null = textChanged
          ? "TEXT_CHANGED"
          : manuallyVerified
            ? "VERIFIED"
            : before.verified && !verifiedAfter
              ? "VERIFICATION_REMOVED"
              : decided && typeChanged
                ? "ELIGIBILITY_CLEARED"
                : null;
        if (event) await recordAddressHistory(tx, actor.tenantId, before, event, verifiedAfter, actor.userId);
        return tx.debtorAddress.findUniqueOrThrow({ where: { id: before.id } });
      });
      if (after) return { before, after };
    } catch (e: any) {
      if (e?.code !== "P2002") throw e; // aynı metinli satır tam bu arada açıldı: yeniden değerlendirilir
    }
    const current = await prisma.debtorAddress.findFirst({ where: { id: before.id, debtorId: before.debtorId } });
    if (!current) throw new NotFoundException("Adres bulunamadı");
    before = current;
  }
  throw new ConflictException("Adres aynı anda başka bir işlemle değiştiriliyor. Güncel kaydı açıp yeniden deneyin.");
}
