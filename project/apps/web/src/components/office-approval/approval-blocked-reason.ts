// FINAL R03 / B03-b — bekleyen talebi şu an neden hiç kimse karara bağlayamıyor: sunucu kodu (`blockedReason`) → ekran metni.
// Kural sunucudadır; burada yetki ya da neden ÜRETİLMEZ. Tablo, `apps/api/src/modules/office-approval/
// office-approval-blocked-reason.ts` ile BİREBİR aynıdır (approval-blocked-reason.spec.tsx eşitliği kilitler).

/** title = durumun adı, reason = neden, solution = ne yapılacağı ve nerede. */
export interface ApprovalBlockedText {
  title: string;
  reason: string;
  solution: string;
}

export const APPROVAL_BLOCKED_TEXT = {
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
} satisfies Record<string, ApprovalBlockedText>;

/** Tanınmayan / olmayan kodda null: ekran neden uydurmaz, eski gösterimine döner. */
export function approvalBlockedText(code: string | null | undefined): ApprovalBlockedText | null {
  if (!code || !Object.prototype.hasOwnProperty.call(APPROVAL_BLOCKED_TEXT, code)) return null;
  return APPROVAL_BLOCKED_TEXT[code as keyof typeof APPROVAL_BLOCKED_TEXT];
}
