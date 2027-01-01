/** OFF/OD-11: bildirimi isteyen ile onaylayanlar üç ayrı kişi değilse e-posta gönderilmez. Karar sunucudadır; ekran yalnız nedeni ve çıkışı yazar. */
export const DISCLOSURE_SAME_PERSON_APPROVAL_TEXT =
  'Bildirimi isteyen ile onaylayanlar üç ayrı kişi değil; e-posta gönderilmez. Gönderim daha önce denendiyse “Gönderimi kapat”, hiç denenmediyse “Vazgeç / iptal et” ile kapatın; sonra yeni bildirim hazırlayıp ayrı kişilere onaylatın.';

/** R06 / S34: bir tarafın kişi kimliği kanıtsız; işlem bekler, kart tamamlanınca sürer. */
export const DISCLOSURE_IDENTITY_UNPROVEN_TEXT =
  'Bildirimi isteyenin ya da onaylayanlardan birinin kişi kartı veya kartında geçerli TCKN yok; işlem yapılmadı. Büro Ayarları ekranında kart tamamlanınca yeniden deneyin.';

/** Owner kararı 27.12.2026, soru 51 (B): mali onay yetkisi eksik ya da artık yok. */
export const DISCLOSURE_FINANCE_AUTHORITY_TEXT = {
  SECOND_APPROVER_MISSING: 'İkinci mali yetkili henüz belirlenmedi. Belirlenene kadar bildirim onaylanamaz ve gönderilemez; kayıt bekler.',
  APPROVAL_SUPERSEDED: 'Onayı veren kişi şu anda mali yetki sahibi ya da ikinci mali yetkili değil; bildirim gönderilmez. Gönderim daha önce denendiyse “Gönderimi kapat”, hiç denenmediyse “Vazgeç / iptal et” ile kapatıp yeni bildirim hazırlayın.',
} as const;

/** S34 (A): onaylayanlardan en az biri stajyer olmayan etkin avukat olmalı. */
export const DISCLOSURE_LAWYER_REQUIRED_TEXT =
  'Bildirimi onaylayanlardan en az biri stajyer olmayan, etkin bir avukat olmalıdır; bu koşul sağlanmadan bildirim gönderilmez. Gönderim daha önce denendiyse “Gönderimi kapat”, hiç denenmediyse “Vazgeç / iptal et” ile kapatıp yeni bildirim hazırlayın.';

/** Aynı kişi, kanıtsız kimlik, eksik avukat onayı ya da mali yetki reddinin metni; başka hatada `null`. */
export const disclosureSamePersonApprovalText = (cause: unknown): string | null => {
  const code = (cause as { body?: { code?: unknown } } | null)?.body?.code;
  if (code === 'SECOND_FINANCE_APPROVER_MISSING') return DISCLOSURE_FINANCE_AUTHORITY_TEXT.SECOND_APPROVER_MISSING;
  if (code === 'FINANCE_APPROVAL_SUPERSEDED') return DISCLOSURE_FINANCE_AUTHORITY_TEXT.APPROVAL_SUPERSEDED;
  if (code === 'DISCLOSURE_PUBLICATION_SAME_PERSON_APPROVAL') return DISCLOSURE_SAME_PERSON_APPROVAL_TEXT;
  if (code === 'DISCLOSURE_PUBLICATION_LAWYER_REQUIRED' || code === 'DISCLOSURE_APPROVAL_LAWYER_REQUIRED') return DISCLOSURE_LAWYER_REQUIRED_TEXT;
  return code === 'DISCLOSURE_PUBLICATION_IDENTITY_UNPROVEN' || code === 'DISCLOSURE_APPROVAL_IDENTITY_UNPROVEN'
    ? DISCLOSURE_IDENTITY_UNPROVEN_TEXT : null;
};
