import { AddressSourceLabels, type AddressSource, type AddressVerificationBasis } from "@/lib/api";

/** Kurum adı taşıyan kaynak (MERNİS, MERSİS, UYAP ve UYAP alt sorguları). Etikettir; tek başına kurum yanıtı kanıtı değildir (Y-30). */
export const isRegistrySource = (source?: string): boolean =>
  !!source && (source === "MERNIS" || source === "MERSIS" || source.startsWith("UYAP"));

/** Adres kaynağının görünen adı; listede olmayan kayıtlı kaynak boş kalmaz. */
export const addressSourceLabel = (source: string): string => AddressSourceLabels[source as AddressSource] ?? source;

interface VerifiableAddress {
  source?: string;
  verified?: boolean;
  verificationBasis?: AddressVerificationBasis;
}

const VERIFICATION_LABELS: Record<AddressVerificationBasis, string> = {
  REGISTRY_RESPONSE: "Kurum yanıtıyla doğrulandı",
  FIELD: "Sahada doğrulandı",
  MANUAL: "Elle doğrulandı",
  UNKNOWN: "Doğrulanmış (dayanağı belirsiz)",
};

/** Doğrulanmış adresin rozet metni: neye dayandığını yazar. Kod gelmediyse ya da tanınmıyorsa belirsiz sayılır. */
export const verificationLabel = (address: VerifiableAddress): string =>
  VERIFICATION_LABELS[address.verificationBasis ?? "UNKNOWN"] ?? VERIFICATION_LABELS.UNKNOWN;

/** Kaynak kurum adı taşıyor ama kayıtlı kurum yanıtı yok (doğrulanmamış ya da sahada / elle / dayanağı belirsiz doğrulanmış). */
export const lacksRegistryResponse = (address: VerifiableAddress): boolean =>
  isRegistrySource(address.source) && !(address.verified && address.verificationBasis === "REGISTRY_RESPONSE");

export const NO_REGISTRY_RESPONSE_NOTE = "yalnız etiket; kurum yanıtı kayıtlı değil";
