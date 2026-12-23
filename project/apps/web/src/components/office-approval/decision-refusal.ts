/**
 * FINAL R03 / K-EK-11 (S04-B1) — karar reddinin ekran metni sunucunun `code` alanından seçilir; ileti ayrıştırılmaz.
 * Yalnız sunucu iletisi ham durum adı, kod öneki ya da teknik terim taşıyan retler buradadır; ötekilerde sunucunun iletisi
 * (ör. süresi dolan / geri alınan onay devri, kimlik eksikliği) aynen gösterilir.
 */
export const DECISION_REFUSAL_TEXT: ReadonlyMap<string, string> = new Map([
  ['OFFICE_APPROVAL_STATUS_CONFLICT', 'Bu talep zaten sonuçlandı; kararınız uygulanmadı. Güncel durumu görmek için pencereyi kapatıp listede Yenile düğmesine basın.'],
  ['OFFICE_APPROVAL_CONCURRENT_CHANGE', 'Talep aynı anda değişti; kararınız uygulanmadı. Pencereyi kapatıp listede Yenile düğmesine basın.'],
  ['SELF_APPROVAL_FORBIDDEN', 'Kendi talebiniz ya da oluşturduğunuz masraf için karar veremezsiniz. Kararı başka bir onaycı vermelidir.'],
  ['OFFICE_APPROVAL_CHANGES_NOT_SUPPORTED', 'Bu talep değiştirilerek onaylanamaz. Revizyon isteyin ya da olduğu gibi onaylayın.'],
  ['OFFICE_APPROVAL_NOT_ELIGIBLE', 'Bu talep için onay yetkiniz yok. Karar için etkin avukat kartı ile Ortak Avukat tipi ya da onay yetkisi gerekir.'],
]);

export function decisionRefusalText(error: unknown): string | undefined {
  const code = (error as { body?: { code?: unknown } } | null)?.body?.code;
  return typeof code === 'string' ? DECISION_REFUSAL_TEXT.get(code) : undefined;
}
