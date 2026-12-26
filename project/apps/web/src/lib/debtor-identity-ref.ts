import { DebtorType, type CaseDebtor, type Debtor } from "@/types/debtor";

/**
 * API `DEBTOR_IDENTITY_REF_PREFIX` ile aynı: borçlu id'si yerine geçen başvuru. Ekran artık üretmez (R06b S25: görünmeyen borçlu kimlik
 * numarasıyla bağlanamaz); tarayıcıda saklı eski taslaklar taşıyabilir.
 */
export const DEBTOR_IDENTITY_REF_PREFIX = "kimlik-ref:";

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
 * Dosya açma isteğinde borçlu satırının kimlik alanları. Sunucu numarayı ve türü yalnız başvuruda (`kimlik-ref:…`) okur ve yalnız
 * kullanıcının gördüğü borçluya çözer.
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
    + "Girdiğiniz bilgiler silinmedi. Bu borçluyla devam etmek için yetkili incelemesi gerekir; büro yöneticinize başvurun ya da borçluyu listeden çıkarın.";
}
