import { partyIdentityFields } from "@/lib/client-display";
import { DEBTOR_IDENTITY_REF_PREFIX } from "@/lib/debtor-identity-ref";
import { DebtorType, type CaseDebtor, type Debtor } from "@/types/debtor";

/** Kapsam dışı kayıtlı borçlunun adresi kullanıcıya gösterilmez; Word / PDF taslağında adres yerine bu not basılır. */
export const REGISTERED_ADDRESS_ON_OPENING = "(Kayıtlı adres dosya açılınca gelir)";

const isIdentityRef = (debtorId: string) => debtorId.startsWith(DEBTOR_IDENTITY_REF_PREFIX);

/**
 * Taslak takip talebindeki borçlu. Kart sayfa listesinde yoksa (sihirbazda yeni eklendi) seçili satırdaki kart kullanılır.
 * Adres kuralı kayıtlı dosyanın belgesiyle aynıdır (API template-engine): seçili adres, yoksa ana adres, yoksa ilk adres.
 * Kapsam dışı kayıtlı borçluda yalnız kullanıcının yazdığı ad ve numara vardır; kayıttaki ad ve adres AÇIKLANMAZ.
 */
export function draftDebtorOf(caseDebtor: CaseDebtor, knownDebtors: readonly Debtor[]) {
  const outside = isIdentityRef(caseDebtor.debtorId);
  const debtor = knownDebtors.find((d) => d.id === caseDebtor.debtorId) ?? caseDebtor.debtor;
  const addresses = debtor?.debtorAddresses ?? [];
  const address = addresses.find((a) => a.id && a.id === caseDebtor.selectedAddressId)
    ?? (caseDebtor.selectedAddressId && caseDebtor.selectedAddress?.id === caseDebtor.selectedAddressId ? caseDebtor.selectedAddress : undefined)
    ?? addresses.find((a) => a.isPrimary)
    ?? addresses[0];
  // Kurumda yazılan numara DETSİS olabilir; vergi numarası diye basılmaz.
  const typedIdentityNo = outside && (debtor?.type === DebtorType.INDIVIDUAL || debtor?.type === DebtorType.COMPANY) ? caseDebtor.identityNo : undefined;
  return {
    type: debtor?.type || DebtorType.INDIVIDUAL,
    name: (debtor as { displayName?: string } | undefined)?.displayName || debtor?.name || "",
    ...partyIdentityFields({ type: debtor?.type, tckn: debtor?.tckn, vkn: debtor?.vkn, identityNo: typedIdentityNo }),
    taxOffice: debtor?.taxOffice,
    address: address?.street || "",
    city: address?.city || "",
    district: address?.district || "",
    addressNotice: outside ? REGISTERED_ADDRESS_ON_OPENING : undefined,
    role: caseDebtor.role,
  };
}

/** Borçlu adımında kartı yeni kaydedilen / okunan kayıtlı borçlular (rol, adres seçimi gibi satır değişiklikleri hariç). */
export function freshlySavedDebtors(before: readonly CaseDebtor[], after: readonly CaseDebtor[]): Debtor[] {
  return after
    .filter((cd) => cd.debtor && !isIdentityRef(cd.debtorId) && before.find((b) => b.debtorId === cd.debtorId)?.debtor !== cd.debtor)
    .map((cd) => cd.debtor as Debtor);
}

/** Sayfanın borçlu listesini borçlu adımında kaydedilen kartlarla tazeler; yoksa yeni eklenen adres istekte düşer. */
export function withSavedDebtors(known: readonly Debtor[], saved: readonly Debtor[]): Debtor[] {
  const byId = new Map(known.map((d) => [d.id, d]));
  for (const debtor of saved) byId.set(debtor.id, { ...byId.get(debtor.id), ...debtor });
  return [...byId.values()];
}
