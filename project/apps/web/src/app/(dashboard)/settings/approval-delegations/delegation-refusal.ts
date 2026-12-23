/** FINAL R03 / K-EK-11 (S04-B1) — devir reddinin ekran metni; anahtar sunucunun `code` alanıdır. Sunucu iletisi ekrana yazılmaz. */
export const DELEGATION_REFUSAL_TEXT: ReadonlyMap<string, string> = new Map([
  ["APPROVAL_AUTHORITY_CONFLICT", "Yetki güncelleniyor. Devir listesini kontrol edin."],
  ["APPROVAL_DELEGATION_ACTOR_NOT_ELIGIBLE", "Devir için etkin avukat kartı, kartta geçerli TCKN ve doğrudan onay yetkisi gerekir."],
  ["APPROVAL_DELEGATION_DELEGATE_NOT_ELIGIBLE", "Seçilen avukata onay yetkisi devredilemez. Başka bir avukat seçin."],
  ["APPROVAL_DELEGATION_DELEGATE_NOT_FOUND", "Seçilen avukat bulunamadı. Listeden yeniden seçin."],
  ["APPROVAL_DELEGATION_TO_SELF", "Kendinize devir yapamazsınız. Başka bir avukat seçin."],
  ["APPROVAL_DELEGATION_PERIOD_PAST", "Bitiş gelecekte olmalıdır."],
  ["APPROVAL_DELEGATION_OVERLAP", "Bu kişi ve işlem için çakışan bir devir var. Önce o devri geri alın ya da başka bir zaman aralığı seçin."],
  ["APPROVAL_DELEGATION_NOT_OWNER", "Bu devri yalnız devreden avukat geri alabilir."],
  ["APPROVAL_DELEGATION_NOT_FOUND", "Devir kaydı bulunamadı. Devir listesini kontrol edin."],
]);

function statusText(status?: number) {
  switch (status) {
    case 400: return "Devir bilgilerini ve tarih aralığını kontrol edin.";
    case 401: return "Oturum doğrulanamadı.";
    case 403: return "Bu işlem için yetkiniz yok.";
    case 404: return "Devir veya avukat bulunamadı.";
    case 409: return "Bu kişi ve işlem için çakışan bir devir var.";
  }
}

/** Kesin ret değilse (ağ hatası, 5xx) undefined: sonuç bilinmiyordur. Tanınmayan kodda HTTP durumunun genel metni kalır. */
export function delegationRejection(error: unknown): string | undefined {
  const { status, body } = (error ?? {}) as { status?: number; body?: { code?: unknown } };
  const general = statusText(status);
  return general && ((typeof body?.code === "string" ? DELEGATION_REFUSAL_TEXT.get(body.code) : undefined) ?? general);
}
