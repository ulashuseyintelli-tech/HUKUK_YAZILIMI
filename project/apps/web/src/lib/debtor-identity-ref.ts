import { DebtorType, type CaseDebtor, type Debtor } from "@/types/debtor";

/** API `DEBTOR_IDENTITY_REF_PREFIX` ile aynı: görünmeyen kayıtlı borçlunun id'si yerine geçen, istemcinin ürettiği başvuru. */
export const DEBTOR_IDENTITY_REF_PREFIX = "kimlik-ref:";

/** Yalnız bu isteğin satırlarını birbirine bağlar (ör. "lehine aval"); kimlik numarası ya da ad taşımaz. */
export function createDebtorIdentityRef(): string {
  return `${DEBTOR_IDENTITY_REF_PREFIX}${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Borçlunun türüne ait kimlik numarası (tereke borçlusunda murisin TCKN'si). */
export function debtorIdentityNoOf(debtor: Debtor | undefined): string | undefined {
  if (!debtor) return undefined;
  const own = {
    [DebtorType.INDIVIDUAL]: debtor.tckn,
    [DebtorType.COMPANY]: debtor.vkn,
    [DebtorType.PUBLIC_INSTITUTION]: debtor.detsisNo || debtor.vkn,
    [DebtorType.ESTATE]: debtor.deceasedTckn,
  }[debtor.type];
  return own || debtor.identityNo || undefined;
}

/**
 * Dosya açma isteğinde borçlu satırının kimlik alanları. Numara HER borçlu için yollanır: borçlu seçildikten sonra kullanıcının görünüm
 * kapsamından çıkmışsa sunucu bağlamayı bu numarayla kabul eder. Tür yalnız başvuruda gerekir.
 */
export function caseDebtorIdentityFields(caseDebtor: CaseDebtor): { identityNo?: string; debtorType?: DebtorType } {
  const identityNo = caseDebtor.identityNo || debtorIdentityNoOf(caseDebtor.debtor);
  const debtorType = caseDebtor.debtorId.startsWith(DEBTOR_IDENTITY_REF_PREFIX) ? caseDebtor.debtor?.type : undefined;
  return { ...(identityNo ? { identityNo } : {}), ...(debtorType ? { debtorType } : {}) };
}

/** POST /cases "Borçlu bulunamadı" reddi: kayıt silinmiş ya da kullanıcının kapsamından çıkmış olabilir (sunucu ikisini ayırmaz). */
export function formatCaseDebtorNotFoundError(error: unknown): string | null {
  const { status, body } = (error ?? {}) as { status?: number; body?: { message?: unknown } };
  if (status !== 404 || body?.message !== "Borçlu bulunamadı") return null;
  return "Dosya açılmadı: seçili borçlulardan biri artık görüntülenemiyor (kayıt silinmiş ya da görünüm kapsamınızdan çıkmış olabilir). "
    + "Girdiğiniz bilgiler silinmedi. Borçlu adımında ilgili borçluyu listeden çıkarıp \"Yeni Borçlu\" ile kimlik numarasıyla yeniden ekleyin.";
}
