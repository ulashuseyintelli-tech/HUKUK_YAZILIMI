import { AddressSource, AddressType, DebtorType } from "@prisma/client";
import { foldField } from "@/common/address-hash.util";
import { addressLegalStatus, AddressLegalStatus, typeDerivedFields, UNAVAILABLE, usableByDefault } from "./address-legal-rules";

/**
 * Elle doğrulamanın `DebtorAddress.verifiedSource` dayanağı (FINAL R03 düzeltmesi 2-C, Y-30). Sütunun öteki değerleri: 'FIELD' (saha),
 * 'UYAP <kod> - <sorgu>', 'Kurum Yazısı - <yazı>' ve doğrulanmamış satırda unattributedResponseReference. Saha teyidi ya da kurum yanıtı
 * yerine geçmez.
 */
export const MANUAL_VERIFICATION_BASIS = "MANUAL";

const UNATTRIBUTED_RESPONSE = "Borçluya ait sayılmayan yanıt: ";

/** Borçlunun kendi adresini bildirmeyen kurum yanıtının açtığı satırın kaydı: adresin ne olduğu ve yanıtın referansı. Doğrulama dayanağı değildir. */
export const unattributedResponseReference = (about: string, reference: string) => `${UNATTRIBUTED_RESPONSE}${about} (${reference})`;

const EDITED_SINCE = ", metni sonradan değiştirildi";

/**
 * Satırı açan yanıt borçlunun kendi adresini bildirmiyorsa bildirdiği (FINAL R04 ADR-3; tek okuma yeri). Kalıcı sütundan, o sütun
 * gelmeden yazılmış satırda dayanak metninden okunur. Doğrulama bu bilgiyi silmez, yalnız engellemesini durdurur.
 */
const originOf = (address: { recordedOrigin?: string | null; verifiedSource?: string | null }): string | undefined => {
  if (address.recordedOrigin) return address.recordedOrigin;
  const reference = address.verifiedSource;
  return reference?.startsWith(UNATTRIBUTED_RESPONSE) ? reference.slice(UNATTRIBUTED_RESPONSE.length, reference.lastIndexOf(" (")) : undefined;
};

/** Mevcut satırı yazan her yolun `recordedOrigin` sütununa koyduğu değer: bilgi korunur, adres metni değiştiyse bunu da söyler. */
export function recordedOriginAfter(address: { recordedOrigin: string | null; verifiedSource: string | null } & AddressText, next: AddressEdit = {}): string | null {
  const origin = originOf(address);
  if (!origin) return null;
  return addressTextChanges(address, next) && !origin.endsWith(EDITED_SINCE) ? origin + EDITED_SINCE : origin;
}

/**
 * Böyle bir satırın adres metni kullanıcı eliyle değişince kayıt bunu da söyler: yeni metni yanıt bildirmedi, ama ilk adresin kime ait
 * olduğu bilgisi de silinmez (yazım düzeltmesi yakının adresini borçlununki yapmaz). Öteki satırlarda dayanak aynen döner.
 */
export function verifiedSourceAfterEdit(address: { verified: boolean; verifiedSource: string | null } & AddressText, next: AddressEdit): string | null {
  const { verified, verifiedSource } = address;
  if (verified || !verifiedSource?.startsWith(UNATTRIBUTED_RESPONSE) || !addressTextChanges(address, next)) return verifiedSource;
  const at = verifiedSource.lastIndexOf(" (");
  const about = verifiedSource.slice(0, at);
  return about.endsWith(EDITED_SINCE) ? verifiedSource : about + EDITED_SINCE + verifiedSource.slice(at);
}

type AddressText = { street: string; city: string; district: string | null; country: string };
export type AddressEdit = { street?: string | null; city?: string | null; district?: string | null; country?: string | null };

/** Sokak, il, ilçe ya da ülke gerçekten değişiyor; harf büyüklüğü, boşluk ve noktalama farkı değişiklik sayılmaz. */
export const addressTextChanges = (address: AddressText, next: AddressEdit): boolean =>
  (["street", "city", "district", "country"] as const).some(
    (field) => next[field] !== undefined && foldField(next[field]) !== foldField(address[field]),
  );

/**
 * Her kaynak etiketinin sınıfı; tek tanım yeri (beşinci tur). QUERY ve RECORD bir kurumun adını taşır ve doğrulanmış satırda o kurumun
 * yanıtı gibi okunur. Etiket tek başına kurum yanıtı kanıtı değildir. Yeni enum değeri sınıflanmadan derlenmez.
 */
const ADDRESS_SOURCE_CLASS: Record<AddressSource, "QUERY" | "RECORD" | "NONE"> = {
  MERNIS: "QUERY", // nüfus idaresi; NUFUS kurum yazısı yanıtı da bu etiketi alır
  MERSIS: "QUERY", // Ticaret Bakanlığı şirket sicili
  UYAP: "QUERY", // alt kodu ayrılmamış UYAP sorguları (gümrük, ortaklar, aile)
  UYAP_AA: "QUERY", // UYAP üzerinden nüfus / adres
  UYAP_AB: "QUERY", // UYAP üzerinden SGK
  UYAP_AF: "QUERY", // UYAP üzerinden ticaret odası
  UYAP_AJ: "QUERY", // UYAP üzerinden vergi dairesi
  UYAP_AR: "QUERY", // UYAP üzerinden GSM
  TICARET_SICILI: "RECORD", // ticaret sicili gazetesi: resmî sicil kaydı
  SGK_LETTER: "RECORD", // SGK'nin yazılı yanıtı
  VERGI_LETTER: "RECORD", // vergi dairesinin yazılı yanıtı
  TICARET_SICILI_LETTER: "RECORD", // ticaret sicilinin yazılı yanıtı
  BELEDIYE_LETTER: "RECORD", // belediyenin yazılı yanıtı
  CONTRACT: "NONE", // taraflar arasındaki sözleşme
  USER_INPUT: "NONE", // kullanıcının yazdığı
  CLIENT: "NONE", // müvekkilin beyanı
  CROSS_FILE: "NONE", // büronun başka dosyasından kopya
};

/** Kurum adı taşıyan kaynak etiketi. */
export const isInstitutionAddressSource = (source: AddressSource): boolean => ADDRESS_SOURCE_CLASS[source] !== "NONE";

/**
 * Elle doğrulamanın birleşemediği kurum sorgusu etiketleri (MERNİS, MERSİS, UYAP ve alt sorguları). Sicil gazetesi ve kurum yazısını
 * kullanıcı okuyup elle doğrulayabilir; dayanak MANUAL yazılır ve ekranda "Elle doğrulandı" görünür.
 */
export const isRegistryQuerySource = (source: AddressSource): boolean => ADDRESS_SOURCE_CLASS[source] === "QUERY";

/**
 * Doğrulanmış kalan satır, doğrulamanın dayandığından başka bir kurumu ima edemez: kurum yanıtına dayanan satırın kaynağı hiç
 * değişmez, öteki satır kurum etiketi alamaz.
 */
export const misstatesInstitution = (
  address: { verified: boolean; source: AddressSource; verifiedSource: string | null },
  nextSource: AddressSource,
): boolean =>
  nextSource !== address.source &&
  (addressVerificationBasis(address) === "REGISTRY_RESPONSE" || isInstitutionAddressSource(nextSource));

/** Kaynak kurum etiketinden kurum dışına çevriliyor ve doğrulamanın yazılı dayanağı yok: doğrulama yalnız eski etikete dayanıyordu, düşer. */
export const losesUnsupportedVerification = (
  address: { verified: boolean; source: AddressSource; verifiedSource: string | null },
  nextSource: AddressSource,
): boolean =>
  address.verified && !address.verifiedSource && isInstitutionAddressSource(address.source) && !isInstitutionAddressSource(nextSource);

/** Doğrulamanın dayanağı; yanıtlara yalnız bu kod çıkar (dördüncü tur). `UNKNOWN`: doğrulanmış satırda dayanak kaydı yok ya da tanınmıyor. */
export type AddressVerificationBasis = "REGISTRY_RESPONSE" | "FIELD" | "MANUAL" | "UNKNOWN";

/** Doğrulanmamış satırda dayanak yoktur (undefined); eski dayanak metni satırda kalsa da doğrulama sayılmaz. */
export function addressVerificationBasis(address: { verified: boolean; verifiedSource?: string | null }): AddressVerificationBasis | undefined {
  if (!address.verified) return undefined;
  const basis = address.verifiedSource;
  if (basis?.startsWith("UYAP ") || basis?.startsWith("Kurum Yazısı - ")) return "REGISTRY_RESPONSE";
  return basis === "FIELD" || basis === MANUAL_VERIFICATION_BASIS ? basis : "UNKNOWN";
}

type AddressRow = {
  type?: AddressType;
  verified: boolean;
  verifiedSource?: string | null;
  recordedOrigin?: string | null;
  serviceEligibility?: string | null;
  tk21_2Eligibility?: string | null;
};

/**
 * Yanıtlara eklenen alanlar: dayanak kodu, hukuki durum (addressLegalStatus) ve adresin kökeni. `recordedOrigin`: adresi açan kurum
 * yanıtı borçlunun kendi adresini bildirmiyordu; değeri o adresin tanımıdır ve doğrulanmış satırda da görünür. `responseOrigin`: aynı
 * bilgi, satır doğrulanmamışken; adresin borçlununki sayılmasını engeller. Borçlunun türünü bilen okuma onu da verir: özel hukuk tüzel
 * kişisinde TK 21/2 adres türünden bağımsız kapalıdır (soru 25/B).
 */
export function addressVerificationFields(address: AddressRow, debtorType?: DebtorType): AddressLegalStatus & {
  verificationBasis?: AddressVerificationBasis;
  responseOrigin?: string;
  recordedOrigin?: string;
} {
  const recordedOrigin = originOf(address);
  const origin = {
    verificationBasis: addressVerificationBasis(address),
    recordedOrigin,
    responseOrigin: address.verified ? undefined : recordedOrigin,
  };
  return { ...origin, ...addressLegalStatus({ ...address, ...origin }, debtorType) };
}

/** Mevcut satıra tür yazılırken türe bağlı sütunlar: borçluya ait sayılmayan adresin türü ne yapılırsa yapılsın TK 21/2 adayı yazılmaz. */
export const typeColumnsFor = (address: AddressRow, type: AddressType) => {
  const fields = typeDerivedFields(type);
  return { ...fields, canApply21_2: fields.canApply21_2 && !addressVerificationFields(address).responseOrigin };
};

/** Yanıta gömülen tek adres satırı (dosya borçlusunun seçili adresi gibi). */
export const withAddressFields = <A extends AddressRow>(address: A, debtorType?: DebtorType) => ({ ...address, ...addressVerificationFields(address, debtorType) });

const isUsable = (address: AddressRow) => usableByDefault(addressVerificationFields(address));

/**
 * Kullanıcı adres seçmemişse kullanılacak adres (belge, UYAP çıktısı, dosya borçlusu, uyarılar): kullanılabilen adreslerden birincil
 * olan, yoksa en eskisi. Kullanılabilen adres yoksa boş döner; başkasının adresi sessizce geçmez.
 */
export function defaultDebtorAddress<A extends AddressRow & { isPrimary?: boolean; createdAt?: Date }>(addresses?: A[] | null): A | undefined {
  const usable = (addresses ?? []).filter(isUsable).sort((a, b) => (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0));
  return usable.find((address) => address.isPrimary) ?? usable[0];
}

/** Dosya borçlusunun adresini kim seçti (`CaseDebtor.selectedAddressSource`). Sütun boşsa bilinmiyor; hiçbir okuma bunu uydurmaz. */
type SelectionSource = "SYSTEM" | "USER";
type Selection<A> = { selectedAddress?: A | null; selectedAddressSource?: string | null };

/** Yeni dosya borçlusunun adres seçimi (tek kural yeri): istek adres taşımıyorsa sunucu seçer; taşıyıp kimin seçtiğini söylemiyorsa kaynak boş kalır. */
export const initialAddressSelection = (
  requested: { selectedAddressId?: string | null; selectedAddressSource?: "USER" },
  addresses?: (AddressRow & { id: string; isPrimary?: boolean; createdAt?: Date })[] | null,
): { selectedAddressId?: string; selectedAddressSource?: SelectionSource } => {
  if (requested.selectedAddressId) return { selectedAddressId: requested.selectedAddressId, selectedAddressSource: requested.selectedAddressSource };
  const selectedAddressId = defaultDebtorAddress(addresses)?.id;
  return selectedAddressId ? { selectedAddressId, selectedAddressSource: "SYSTEM" } : {};
};

const unreadable = (address?: AddressRow): { code: AddressSelectionWarningCode; message: string } | undefined =>
  address && addressVerificationFields(address).serviceEligibility === UNAVAILABLE
    ? { code: "DECISION_UNAVAILABLE", message: "Adres uyarısı: kullanılan adresin tebligata elverişlilik kararı bu profilde okunamıyor; elverişsiz kararı kayıtlı olabilir." }
    : undefined;

export type AddressSelectionWarningCode = "SYSTEM_SELECTION_REPLACED" | "SELECTION_NOT_USABLE" | "SELECTION_SOURCE_UNKNOWN" | "NO_USABLE_ADDRESS" | "DECISION_UNAVAILABLE";

/**
 * Dosya borçlusunun gerçekte kullanılacak adresi (FINAL R04 ADR-3; belge, UYAP çıktısı, haciz öncesi denetim ve ekranın tek kuralı).
 * Sistemin seçtiği adres sonradan elverişsiz bulunursa ya da borçlununki sayılmazsa kullanılmaz, yerine varsayılan adres geçer.
 * Kullanıcının açık seçimi engellenmez (K6); kimin seçtiği bilinmeyen eski seçim de değiştirilmez. Seçim yokken kayıtlı adreslerin hiçbiri
 * kullanılamıyorsa adres boş kalır. Kararı okunamayan adres (kısıtlı profil) kullanılır ama elverişli sayılmaz. Bu hâllerin hepsi uyarı taşır; hiç adresi olmayan borçluda uyarı yoktur (eksiklik kayıttadır).
 */
export function effectiveDebtorAddress<A extends AddressRow & { isPrimary?: boolean; createdAt?: Date }>(
  selection: Selection<A>,
  addresses?: A[] | null,
): { address?: A; warning?: { code: AddressSelectionWarningCode; message: string } } {
  const { selectedAddress: selected, selectedAddressSource: source } = selection;
  if (!selected) {
    const address = defaultDebtorAddress(addresses);
    if (address || !addresses?.length) return { address, warning: unreadable(address) };
    return { warning: { code: "NO_USABLE_ADDRESS", message: "Adres uyarısı: borçlunun kullanılabilen adresi yok, adres boş bırakıldı. Kayıtlı adresler tebligata elverişsiz ya da borçlunun kendi adresi sayılmıyor." } };
  }
  if (isUsable(selected)) return { address: selected, warning: unreadable(selected) };
  const { responseOrigin } = addressVerificationFields(selected);
  const reason = responseOrigin ? `borçlunun kendi adresi sayılmıyor (${responseOrigin})` : "tebligata elverişsiz kararı kayıtlı";
  if (source === "SYSTEM") {
    const address = defaultDebtorAddress(addresses);
    const outcome = address ? "kullanılmadı, yerine borçlunun kullanılabilen başka adresi geçti" : "kullanılmadı; kullanılabilen başka adres yok";
    return { address, warning: { code: "SYSTEM_SELECTION_REPLACED", message: `Adres uyarısı: sistemin seçtiği adres ${outcome}. Nedeni: ${reason}.` } };
  }
  return {
    address: selected,
    warning:
      source === "USER"
        ? { code: "SELECTION_NOT_USABLE", message: `Adres uyarısı: kullanıcının seçtiği adres kullanılıyor, ancak ${reason}.` }
        : { code: "SELECTION_SOURCE_UNKNOWN", message: `Adres uyarısı: seçili adres kullanılıyor, ancak ${reason} ve adresi kimin seçtiği kayıtlı değil.` },
  };
}

/** Dosya borçlusu yanıtlarına eklenen seçim bilgisi; adres seçili değilse ikisi de yoktur. */
export const addressSelectionFields = <A extends AddressRow>(selection: Selection<A>, addresses?: A[] | null) => ({
  selectedAddressSource: selection.selectedAddress ? (selection.selectedAddressSource ?? "UNKNOWN") : undefined,
  selectedAddressWarning: effectiveDebtorAddress(selection, addresses).warning?.message,
});

/** Adres satırlarını gömen borçlu yanıtına dayanak kodunu ve kullanıcı seçmezse sunucunun seçeceği adresi ekler; öteki alanlar değişmez. */
export const withAddressVerificationBasis = <A extends AddressRow & { id: string }, T extends { type?: DebtorType; debtorAddresses: A[] }>(debtor: T) => ({
  ...debtor,
  debtorAddresses: debtor.debtorAddresses?.map((address) => withAddressFields(address, debtor.type)),
  defaultAddressId: defaultDebtorAddress(debtor.debtorAddresses)?.id,
});

/** Dosya borçlusu yanıtı: borçlunun adresleri ve seçili adres aynı alanları taşır. */
export const withCaseDebtorAddressFields = <
  A extends AddressRow & { id: string },
  T extends { debtor: { type?: DebtorType; debtorAddresses: A[] }; selectedAddress: A | null; selectedAddressSource?: string | null },
>(row: T) => ({
  ...row,
  ...addressSelectionFields(row, row.debtor.debtorAddresses),
  debtor: withAddressVerificationBasis(row.debtor),
  selectedAddress: row.selectedAddress && withAddressFields(row.selectedAddress, row.debtor.type),
});

/**
 * Doğrulanmış satırın sokağı, ili, ilçesi veya ülkesi gerçekten değişiyor: hangi dayanakla doğrulanmış olursa olsun (kurum, saha, elle)
 * doğrulanan adres artık bu değildir, doğrulama düşer (owner kararı, FINAL R04 ADR-1).
 */
export const verifiedTextChanges = (address: { verified: boolean } & AddressText, next: AddressEdit): boolean =>
  address.verified && addressTextChanges(address, next);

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
