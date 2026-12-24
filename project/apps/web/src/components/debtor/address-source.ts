import { AddressSourceLabels, type AddressSource, type AddressVerificationBasis } from "@/lib/api";

/** Kurum adı taşımayan kaynaklar; ötekilerin hepsi kurum etiketidir. Sunucudaki ADDRESS_SOURCE_CLASS ile eşliği testle sınanır. */
const NON_INSTITUTION_SOURCES: readonly string[] = ["CONTRACT", "USER_INPUT", "CLIENT", "CROSS_FILE"] satisfies AddressSource[];

/** Kurum adı taşıyan kaynak. Etikettir; tek başına kurum yanıtı kanıtı değildir (Y-30). */
export const isInstitutionSource = (source?: string): boolean => !!source && !NON_INSTITUTION_SOURCES.includes(source);

/** Adres kaynağının görünen adı; listede olmayan kayıtlı kaynak boş kalmaz. */
export const addressSourceLabel = (source: string): string => AddressSourceLabels[source as AddressSource] ?? source;

interface VerifiableAddress {
  type?: string;
  source?: string;
  verified?: boolean;
  verificationBasis?: AddressVerificationBasis;
  responseOrigin?: string;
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

/**
 * Rozetin yanındaki açıklama: adres kurum adı ya da MERNİS türü taşıyor ama doğrulama o yanıta dayanmıyor, ya da
 * doğrulanmamış adres borçlunun kendi adresini bildirmeyen bir yanıttan geldi. Yalnız bilineni söyler;
 * doğrulanmış satırda dayanak saha ya da elle olsa da kurum yanıtı ayrıca kayıtlı olabilir. Açıklama gerekmiyorsa boş döner.
 */
export function verificationNote({ type, source, verified, verificationBasis, responseOrigin }: VerifiableAddress): string | undefined {
  const institution = isInstitutionSource(source);
  if (!verified && responseOrigin) return `kurum yanıtından: ${responseOrigin}; borçluya ait doğrulanmış adres sayılmaz`;
  if (!verified) return institution ? "kaynak etiketi doğrulama değildir" : undefined;
  if (!institution && type !== "MERNIS") return undefined;
  if (verificationBasis === "FIELD" || verificationBasis === "MANUAL") return "doğrulama kurum yanıtına dayanmıyor";
  if (verificationBasis !== "REGISTRY_RESPONSE") return "doğrulamanın dayanağı bilinmiyor";
  // Tür tebligat hukuku sınıfıdır (TK 21/2), kurum yanıtı değildir. MERNİS yanıtı: nüfus idaresi yazısı ya da UYAP adres sorgusu (AA).
  if (type !== "MERNIS" || source === "MERNIS" || source === "UYAP_AA") return undefined;
  return institution ? "doğrulama MERNİS yanıtına dayanmıyor" : "doğrulayan kurum kaynakta yazmıyor; MERNİS yanıtı olmayabilir";
}
