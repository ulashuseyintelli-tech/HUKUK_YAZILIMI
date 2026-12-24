import { AddressType, LegalPriority } from "@prisma/client";

/** Adres türünün TK 21/2 adaylığı ve tebligat sırası (FINAL R04 §3; tek tanım yeri). Yeni tür sınıflanmadan derlenmez. */
const TYPE_RULES: Record<AddressType, { canApply21_2: boolean; legalPriority: LegalPriority }> = {
  MERNIS: { canApply21_2: true, legalPriority: "HIGH" },
  LEGAL_CENTER: { canApply21_2: true, legalPriority: "HIGH" },
  DECLARED: { canApply21_2: false, legalPriority: "MEDIUM" },
  BUSINESS_HQ: { canApply21_2: false, legalPriority: "MEDIUM" },
  BUSINESS_BRANCH: { canApply21_2: false, legalPriority: "LOW" },
  KEP: { canApply21_2: false, legalPriority: "LOW" },
};

/** Satıra yazılan türe bağlı sütunlar: türü yazan her yol bunları da yazar. */
export const typeDerivedFields = (type: AddressType) => TYPE_RULES[type];

/**
 * Öneri sırası: borçlunun kendi adresini bildirmeyen kurum yanıtından gelen adres (aile, ortak, işveren, belirsiz) her zaman
 * borçlununkilerden sonradır. Sıranın öteki ölçütleri değişmez.
 */
export const ownAddressesFirst = (a: { responseOrigin?: string }, b: { responseOrigin?: string }): number =>
  Number(!!a.responseOrigin) - Number(!!b.responseOrigin);

/** Böyle bir adres yine de önerilirse önerinin içinde görünen uyarı; borçlunun kendi adresinde yok. */
export const foreignAddressWarning = (address?: { responseOrigin?: string } | null): string | undefined =>
  address?.responseOrigin
    ? `Uyarı: bu adres borçlunun doğrulanmış adresi değildir. Kurum yanıtının bildirdiği: ${address.responseOrigin}.`
    : undefined;
