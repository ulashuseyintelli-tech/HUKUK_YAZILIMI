import { api } from "@/lib/api";

/** Soru 25-A: teminat ayrı kayıt türüdür; ödeme sayılmaz, kalan borcu değiştirmez. */
export interface SecurityDeposit {
  id: string;
  basis: keyof typeof DEPOSIT_BASIS;
  form: keyof typeof DEPOSIT_FORM;
  amount: string | number;
  currency: string;
  depositedAt: string;
  depositorName: string;
  heldBy: string;
  documentNo?: string | null;
  notes?: string | null;
  status: keyof typeof DEPOSIT_STATUS;
  closedAt?: string | null;
  closeReason?: string | null;
  collection?: { id: string; status: string; date: string; amount: string | number; currency: string } | null;
}

export const DEPOSIT_BASIS = {
  STAY_OF_EXECUTION: "İcranın geri bırakılması",
  PRECAUTIONARY_ATTACHMENT: "İhtiyati haciz / tedbir",
  OBJECTION_OR_LAWSUIT: "İtiraz, şikâyet ya da dava",
  OTHER: "Diğer",
} as const;
export const DEPOSIT_FORM = { CASH: "Nakit", BANK_GUARANTEE_LETTER: "Teminat mektubu", OTHER: "Diğer" } as const;
export const DEPOSIT_STATUS = { HELD: "Duruyor", RETURNED: "İade edildi", PAID_TO_CREDITOR: "Alacaklıya ödendi", CANCELLED: "Kayıt iptal edildi" } as const;

/** Yanıt liste değilse okuma hatası sayılır; boş liste gibi gösterilmez. */
export async function listSecurityDeposits(caseId: string): Promise<SecurityDeposit[]> {
  const rows = await api.getSecurityDeposits(caseId);
  if (!Array.isArray(rows)) throw new Error("Teminatlar okunamadı");
  return rows;
}

// Sunucudaki kuralın aynısı: apps/api/src/modules/case-security-deposit/security-deposit-text.ts
const DEPOSIT_TEXT = /teminat|tehir[^a-z0-9]*i?[^a-z0-9]*icra|geri[^a-z0-9]*birakil|depozit|(?<![a-z0-9])depo(?:[^a-z0-9]*edil|(?![a-z0-9]|[^a-z0-9]*kira))/;
const mentionsDeposit = (text: string): boolean => {
  const plain = text.normalize("NFKD").replace(/[\p{M}\p{Cf}]/gu, "").toLowerCase().replace(/ı/g, "i");
  const spelled = plain.replace(/(?<![a-z0-9])([a-z])[^a-z0-9]+(?=[a-z](?![a-z0-9]))/g, "$1");
  return [plain, spelled, plain.replace(/[^a-z0-9\s]/g, "")].some((form) => DEPOSIT_TEXT.test(form));
};

/**
 * Tahsilat metni teminattan söz ediyorsa kişiye sorar. Dönen değer isteğe eklenir; null = kişi vazgeçti, istek gönderilmez.
 * Kesin denetim sunucudadır (aynı kural).
 *
 * <remarks>Çağrıldığı yerler: CollectionModal (Yeni Ödeme), BankPanel (hareket eşleştirme), ThirdPartyPanel (haricî dosya tahsilatı).</remarks>
 */
export function confirmNotSecurityDeposit(...texts: Array<string | null | undefined>): { confirmedNotSecurityDeposit?: true } | null {
  if (!texts.some((text) => text && mentionsDeposit(text))) return {};
  return window.confirm(
    "Açıklama teminattan ya da depo edilen paradan söz ediyor. Teminat ödeme sayılmaz ve borçtan düşülmez; dosyanın Teminatlar bölümüne kaydedilir.\n\nBu para teminat DEĞİL, borca yapılan gerçek bir ödeme mi? Onaylarsanız ödeme olarak kaydedilir ve borçtan düşülür.",
  ) ? { confirmedNotSecurityDeposit: true } : null;
}
