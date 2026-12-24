import { AddressSource } from "@prisma/client";
import { foldField } from "@/common/address-hash.util";

/**
 * Elle doğrulamanın `DebtorAddress.verifiedSource` dayanağı (FINAL R03 düzeltmesi 2-C, Y-30). Sütunun öteki değerleri: 'FIELD' (saha),
 * 'UYAP <kod> - <sorgu>' ve 'Kurum Yazısı - <yazı>'. Saha teyidi ya da kurum yanıtı yerine geçmez.
 */
export const MANUAL_VERIFICATION_BASIS = "MANUAL";

/** Kurum adı taşıyan kaynak etiketi (MERNİS, MERSİS, UYAP ve alt sorguları). Tek başına kurum yanıtı kanıtı değildir. */
export const isRegistryAddressSource = (source: string): boolean =>
  source === "MERNIS" || source === "MERSIS" || source.startsWith("UYAP");

/** Kaynak kurum etiketinden kurum dışına çevriliyor ve doğrulamanın yazılı dayanağı yok: doğrulama yalnız eski etikete dayanıyordu, düşer. */
export const losesUnsupportedVerification = (
  address: { verified: boolean; source: string; verifiedSource: string | null },
  nextSource: string,
): boolean =>
  address.verified && !address.verifiedSource && isRegistryAddressSource(address.source) && !isRegistryAddressSource(nextSource);

/** Doğrulamanın dayanağı; yanıtlara yalnız bu kod çıkar (dördüncü tur). `UNKNOWN`: doğrulanmış satırda dayanak kaydı yok ya da tanınmıyor. */
export type AddressVerificationBasis = "REGISTRY_RESPONSE" | "FIELD" | "MANUAL" | "UNKNOWN";

/** Doğrulanmamış satırda dayanak yoktur (undefined); eski dayanak metni satırda kalsa da doğrulama sayılmaz. */
export function addressVerificationBasis(address: { verified: boolean; verifiedSource?: string | null }): AddressVerificationBasis | undefined {
  if (!address.verified) return undefined;
  const basis = address.verifiedSource;
  if (basis?.startsWith("UYAP ") || basis?.startsWith("Kurum Yazısı - ")) return "REGISTRY_RESPONSE";
  return basis === "FIELD" || basis === MANUAL_VERIFICATION_BASIS ? basis : "UNKNOWN";
}

/** Adres satırlarını gömen borçlu yanıtına dayanak kodunu ekler; satırın öteki alanları değişmez. */
export const withAddressVerificationBasis = <A extends { verified: boolean; verifiedSource?: string | null }, T extends { debtorAddresses: A[] }>(debtor: T) => ({
  ...debtor,
  debtorAddresses: debtor.debtorAddresses?.map((address) => ({ ...address, verificationBasis: addressVerificationBasis(address) })),
});

/**
 * Kurum yanıtına (ya da dayanağı belirsizse kurum etiketine) dayanan doğrulanmış satırın sokağı, ili veya ilçesi gerçekten değişiyor:
 * kurum bu adresi bildirmedi, doğrulama düşer. Harf büyüklüğü, boşluk ve noktalama farkı değişiklik sayılmaz. Saha ve elle doğrulamada
 * kural uygulanmaz (ayrı ürün kararı).
 */
export function registryVerifiedTextChanges(
  address: { verified: boolean; source: string; verifiedSource: string | null; street: string; city: string; district: string | null },
  next: { street?: string | null; city?: string | null; district?: string | null },
): boolean {
  const basis = addressVerificationBasis(address);
  if (basis !== "REGISTRY_RESPONSE" && !(basis === "UNKNOWN" && isRegistryAddressSource(address.source))) return false;
  return (["street", "city", "district"] as const).some(
    (field) => next[field] !== undefined && foldField(next[field]) !== foldField(address[field]),
  );
}

/** Adres güven puanı (0-100): kaynak %50, doğrulama %50. */
export function addressConfidenceScore(source: AddressSource, verified: boolean): number {
  const sourceScores: Record<AddressSource, number> = {
    MERNIS: 100,
    MERSIS: 95,
    TICARET_SICILI: 90,
    CONTRACT: 75,
    USER_INPUT: 40,
    UYAP: 95,
    UYAP_AA: 95,
    UYAP_AB: 90,
    UYAP_AF: 90,
    UYAP_AJ: 85,
    UYAP_AR: 80,
    SGK_LETTER: 85,
    VERGI_LETTER: 85,
    TICARET_SICILI_LETTER: 90,
    BELEDIYE_LETTER: 75,
    CLIENT: 60,
    CROSS_FILE: 70,
  };
  const totalScore = Math.round((sourceScores[source] || 30) * 0.5 + (verified ? 100 : 30) * 0.5);
  return Math.min(100, Math.max(0, totalScore));
}
