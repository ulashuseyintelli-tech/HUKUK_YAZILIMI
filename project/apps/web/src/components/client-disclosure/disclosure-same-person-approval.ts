/** OFF/OD-11: bildirimi isteyen ile onaylayanlar üç ayrı kişi değilse e-posta gönderilmez. Karar sunucudadır; ekran yalnız nedeni ve çıkışı yazar. */
export const DISCLOSURE_SAME_PERSON_APPROVAL_TEXT =
  'Bildirimi isteyen ile onaylayanlar üç ayrı kişi değil; e-posta gönderilmez. Gönderim daha önce denendiyse “Gönderimi kapat”, hiç denenmediyse “Vazgeç / iptal et” ile kapatın; sonra yeni bildirim hazırlayıp ayrı kişilere onaylatın.';

/** R06 / S34: bir tarafın kişi kimliği kanıtsız; işlem bekler, kart tamamlanınca sürer. */
export const DISCLOSURE_IDENTITY_UNPROVEN_TEXT =
  'Bildirimi isteyenin ya da onaylayanlardan birinin kişi kartı veya kartında geçerli TCKN yok; işlem yapılmadı. Büro Ayarları ekranında kart tamamlanınca yeniden deneyin.';

/** Aynı kişi ya da kanıtsız kimlik reddinin metni; başka hatada `null`. */
export const disclosureSamePersonApprovalText = (cause: unknown): string | null => {
  const code = (cause as { body?: { code?: unknown } } | null)?.body?.code;
  if (code === 'DISCLOSURE_PUBLICATION_SAME_PERSON_APPROVAL') return DISCLOSURE_SAME_PERSON_APPROVAL_TEXT;
  return code === 'DISCLOSURE_PUBLICATION_IDENTITY_UNPROVEN' || code === 'DISCLOSURE_APPROVAL_IDENTITY_UNPROVEN'
    ? DISCLOSURE_IDENTITY_UNPROVEN_TEXT : null;
};
