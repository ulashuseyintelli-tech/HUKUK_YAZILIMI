/** OFF/OD-11: bildirimi isteyen ile onaylayanlar üç ayrı kişi değilse e-posta gönderilmez. Karar sunucudadır; ekran yalnız nedeni ve çıkışı yazar. */
export const DISCLOSURE_SAME_PERSON_APPROVAL_TEXT =
  'Bildirimi isteyen ile onaylayanlar üç ayrı kişi değil; e-posta gönderilmez. Gönderim daha önce denendiyse “Gönderimi kapat”, hiç denenmediyse “Vazgeç / iptal et” ile kapatın; sonra yeni bildirim hazırlayıp ayrı kişilere onaylatın.';

/** Aynı kişi reddinin metni; başka hatada `null`. */
export const disclosureSamePersonApprovalText = (cause: unknown): string | null =>
  (cause as { body?: { code?: unknown } } | null)?.body?.code === 'DISCLOSURE_PUBLICATION_SAME_PERSON_APPROVAL'
    ? DISCLOSURE_SAME_PERSON_APPROVAL_TEXT : null;
