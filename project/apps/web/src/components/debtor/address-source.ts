import { AddressSourceLabels, type AddressLegalStatusDTO, type AddressSource, type AddressVerificationBasis } from "@/lib/api";

/** Kurum adı taşımayan kaynaklar; ötekilerin hepsi kurum etiketidir. Sunucudaki ADDRESS_SOURCE_CLASS ile eşliği testle sınanır. */
const NON_INSTITUTION_SOURCES: readonly string[] = ["CONTRACT", "USER_INPUT", "CLIENT", "CROSS_FILE"] satisfies AddressSource[];

/** Kurum adı taşıyan kaynak. Etikettir; tek başına kurum yanıtı kanıtı değildir (Y-30). */
export const isInstitutionSource = (source?: string): boolean => !!source && !NON_INSTITUTION_SOURCES.includes(source);

/** Adres kaynağının görünen adı; listede olmayan kayıtlı kaynak boş kalmaz. */
export const addressSourceLabel = (source: string): string => AddressSourceLabels[source as AddressSource] ?? source;

/**
 * Tebligata elverişlilik ve TK 21/2 durumu (FINAL R04 ADR-3). Doğrulama rozeti bunları söylemez: ikisi de yalnız kayıtlı kararla
 * belirlenir, karar yoksa "belirlenmedi" yazar. TK 21/2 satırı yalnız aday türde ya da karar varken görünür.
 */
export function legalStatusLabels({ serviceEligibility, tk21_2Eligibility, tk21_2Candidate }: AddressLegalStatusDTO): string[] {
  const service = { ELIGIBLE: "Tebligata elverişli (karar)", NOT_ELIGIBLE: "Tebligata elverişsiz (karar)", UNDETERMINED: "Tebligata elverişlilik belirlenmedi" };
  const tk21_2 = { APPLICABLE: "TK 21/2 uygulanabilir (karar)", NOT_APPLICABLE: "TK 21/2 uygulanamaz (karar)", UNDETERMINED: "TK 21/2 belirlenmedi" };
  const decided = tk21_2Eligibility === "APPLICABLE" || tk21_2Eligibility === "NOT_APPLICABLE";
  return [service[serviceEligibility ?? "UNDETERMINED"], ...(tk21_2Candidate || decided ? [tk21_2[tk21_2Eligibility ?? "UNDETERMINED"]] : [])];
}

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
