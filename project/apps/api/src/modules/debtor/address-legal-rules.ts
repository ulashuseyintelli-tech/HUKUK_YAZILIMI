import type { AddressType, DebtorType, LegalPriority } from "@prisma/client";
import { limited } from "@/common/f03-boundary";

/**
 * Adres türünün TK 21/2 adaylığı ve tebligat sırası (FINAL R04 §3; tek tanım yeri). Yeni tür sınıflanmadan derlenmez.
 * TK 21/2 adres kayıt sistemindeki yerleşim yeri adresine özgüdür; ticaret sicili merkezi aday değildir (owner kararı 27.12.2026, soru 25/B).
 */
const TYPE_RULES: Record<AddressType, { canApply21_2: boolean; legalPriority: LegalPriority }> = {
  MERNIS: { canApply21_2: true, legalPriority: "HIGH" },
  LEGAL_CENTER: { canApply21_2: false, legalPriority: "HIGH" },
  DECLARED: { canApply21_2: false, legalPriority: "MEDIUM" },
  BUSINESS_HQ: { canApply21_2: false, legalPriority: "MEDIUM" },
  BUSINESS_BRANCH: { canApply21_2: false, legalPriority: "LOW" },
  KEP: { canApply21_2: false, legalPriority: "LOW" },
};

/** Özel hukuk tüzel kişisinde iade sonrası yol (soru 25/B); TK 35 yazılmaz, incelemesi önerilir. */
export const COMPANY_NEXT_STEP = "Önce elektronik tebligat değerlendirilsin; yapılamıyorsa TK 35 incelemesini görevli avukat yapsın.";
export const COMPANY_TK21_2_CLOSED = `Özel hukuk tüzel kişisine TK 21/2 uygulanmaz. ${COMPANY_NEXT_STEP}`;

/** "Uygulanabilir" kararının hüküm ifade ettiği adres: türü aday ve borçlu özel hukuk tüzel kişisi değil. Eski elle kararlar da buna tabidir; satırları değişmez. */
export const tk212Open = (type?: string, debtorType?: DebtorType): boolean => !!TYPE_RULES[type as AddressType]?.canApply21_2 && debtorType !== "COMPANY";

/** Karar girilmemiş (sütun boş) satır: hukuki sonuç bilinmiyor. Hiçbir okuma bunu sessizce true ya da false'a çevirmez. */
const UNDETERMINED = "UNDETERMINED";
export const SERVICE_ELIGIBILITY = ["ELIGIBLE", "NOT_ELIGIBLE"] as const;
export const TK21_2_ELIGIBILITY = ["APPLICABLE", "NOT_APPLICABLE"] as const;
/** Kısıtlı profil karar sütunlarını okuyamaz (addressRows): karar olup olmadığı bilinmiyor. */
export const UNAVAILABLE = "UNAVAILABLE";
type Decided<T extends readonly string[]> = T[number] | typeof UNDETERMINED | typeof UNAVAILABLE;
const decided = <T extends readonly string[]>(allowed: T, value?: string | null): Decided<T> =>
  allowed.includes(value ?? "") ? (value as T[number]) : limited && value === undefined ? UNAVAILABLE : UNDETERMINED;

export interface AddressLegalStatus {
  /** Borçlunun kendi adresi mi: doğrulandı / doğrulanmadı / kurum yanıtına göre başka kişinin ya da kime ait olduğu belirsiz */
  ownAddress: "CONFIRMED" | "NOT_CONFIRMED" | "OTHER_OR_UNCLEAR";
  /** Hukuken tebligata elverişlilik: yalnız kayıtlı karar belirler */
  serviceEligibility: Decided<typeof SERVICE_ELIGIBILITY>;
  /** TK 21/2 uygulanabilirliği: yalnız kayıtlı karar belirler */
  tk21_2Eligibility: Decided<typeof TK21_2_ELIGIBILITY>;
  /** Adres türü TK 21/2 değerlendirmesine aday; uygulanabilir demek değildir */
  tk21_2Candidate: boolean;
  /** Yalnız `tk21_2Eligibility` APPLICABLE ise true (alanın eski adı; sütundaki değer yalnız adaylıktır) */
  canApply21_2: boolean;
  /** Eski "uygulanabilir" kararı kayıtlı ama artık hüküm ifade etmiyor; yukarıda "belirlenmedi" görünür (soru 25/B) */
  tk21_2Superseded?: true;
}

/**
 * Adresin birbirinden ayrı üç bilgisi (FINAL R04 ADR-3; tek kural yeri): kimin adresi olduğu, tebligata elverişlilik, TK 21/2.
 * Kurum yanıtı ve her türlü doğrulama yalnız birincisini belirler. Yanıtlara `addressVerificationFields` ile eklenir.
 */
export function addressLegalStatus(address: {
  type?: AddressType;
  verificationBasis?: string;
  responseOrigin?: string;
  serviceEligibility?: string | null;
  tk21_2Eligibility?: string | null;
}, debtorType?: DebtorType): AddressLegalStatus {
  const foreign = !!address.responseOrigin;
  const tk21_2Candidate = !foreign && tk212Open(address.type, debtorType);
  const service = decided(SERVICE_ELIGIBILITY, address.serviceEligibility);
  const tk21_2 = decided(TK21_2_ELIGIBILITY, address.tk21_2Eligibility);
  const tk21_2Eligibility = tk21_2 === "APPLICABLE" && !tk21_2Candidate ? UNDETERMINED : tk21_2;
  return {
    ownAddress: foreign ? "OTHER_OR_UNCLEAR" : address.verificationBasis && address.verificationBasis !== "UNKNOWN" ? "CONFIRMED" : "NOT_CONFIRMED",
    serviceEligibility: foreign && service === "ELIGIBLE" ? UNDETERMINED : service,
    tk21_2Eligibility,
    tk21_2Candidate,
    canApply21_2: tk21_2Eligibility === "APPLICABLE",
    ...(tk21_2 === "APPLICABLE" && !tk212Open(address.type, debtorType) && { tk21_2Superseded: true as const }),
  };
}

/** Kullanıcı seçmeden önerilebilen ya da kullanılabilen adres: borçluya ait sayılmayan ve elverişsizliği kararlaştırılmış adres olamaz. */
export const usableByDefault = (address: { responseOrigin?: string; serviceEligibility?: string | null }): boolean =>
  !address.responseOrigin && address.serviceEligibility !== "NOT_ELIGIBLE";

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
