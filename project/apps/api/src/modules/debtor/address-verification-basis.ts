import { AddressSource } from "@prisma/client";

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
