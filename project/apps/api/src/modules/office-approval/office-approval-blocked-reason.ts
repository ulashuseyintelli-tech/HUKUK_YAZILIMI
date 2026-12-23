/**
 * FINAL R03 / B03-b — bekleyen talebi ŞU AN neden hiç kimsenin karara bağlayamadığı: makine okunur kod + ortak metin.
 *
 * Kod, onay okumalarında (`GET /office-approvals/inbox | mine | :id`) `blockedReason` alanıyla döner; talebi açan yüzeye
 * `createPendingRequest` sonucunda da verilir. Yetki ÜRETMEZ ve kapı DEĞİLDİR: karar kuralı
 * `OfficeApprovalService.authorizeDecisionInTx` içindedir; bu dosya yalnız aynı durumun nedenini ve çözümünü yazar.
 *
 * Ekran karşılığı `apps/web/src/components/office-approval/approval-blocked-reason.ts`: kodlar ve metinler BİREBİR aynıdır
 * (web testi bu dosyayı okuyup eşitliği kilitler). Metinler kişisel veri (ad, TCKN, e-posta) içermez.
 */
export const APPROVAL_BLOCKED_REASONS = [
  'REQUESTER_IDENTITY_UNPROVEN',
  'EXPENSE_CREATOR_IDENTITY_UNPROVEN',
  'EXPENSE_NOT_FOUND',
] as const;
export type ApprovalBlockedReason = (typeof APPROVAL_BLOCKED_REASONS)[number];

/** title = durumun adı, reason = neden, solution = ne yapılacağı ve nerede. */
export const APPROVAL_BLOCKED_TEXT: Record<ApprovalBlockedReason, { title: string; reason: string; solution: string }> = {
  REQUESTER_IDENTITY_UNPROVEN: {
    title: 'Talep karara kapalı',
    reason: 'Talep edenin kimliği doğrulanamıyor: kişi kartı ya da kartında tek ve geçerli TCKN yok.',
    solution: 'ADMIN hesabıyla Büro Ayarları ekranında (Avukatlar ya da Personel) talep edenin giriş hesabını kendi kartına bağlayın ve TCKN alanını doldurun. Talep bekler; bilgi tamamlanınca karara açılır.',
  },
  EXPENSE_CREATOR_IDENTITY_UNPROVEN: {
    title: 'Talep karara kapalı',
    reason: 'Masrafı oluşturanın kimliği doğrulanamıyor: kişi kartı ya da kartında tek ve geçerli TCKN yok.',
    solution: 'ADMIN hesabıyla Büro Ayarları ekranında (Avukatlar ya da Personel) masrafı oluşturanın giriş hesabını kendi kartına bağlayın ve TCKN alanını doldurun. Talep bekler; bilgi tamamlanınca karara açılır.',
  },
  EXPENSE_NOT_FOUND: {
    title: 'Talep karara kapalı',
    reason: 'Talebin bağlı olduğu masraf bulunamıyor.',
    solution: 'Talep eden bu talebi geri çekmeli; masraf hâlâ gerekiyorsa yeniden oluşturup onaya göndermeli.',
  },
};

/** `createPendingRequest` sonucundaki neden kodu; alan yoksa ya da kod tanınmıyorsa undefined. */
export function approvalBlockedReasonOf(source: object): ApprovalBlockedReason | undefined {
  const code = (source as { blockedReason?: unknown }).blockedReason;
  return APPROVAL_BLOCKED_REASONS.find((reason) => reason === code);
}

/** Talebi açan yüzeyin göstereceği ileti: talep açıldı; karara kapalıysa neden ve ne yapılacağı. */
export function approvalRequestedMessage(source: object): string {
  const code = approvalBlockedReasonOf(source);
  if (!code) return 'Onay talebi oluşturuldu, yetkili onayı bekleniyor.';
  const { title, reason, solution } = APPROVAL_BLOCKED_TEXT[code];
  return `Onay talebi oluşturuldu. ${title}. ${reason} ${solution}`;
}
