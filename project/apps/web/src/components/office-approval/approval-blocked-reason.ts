// FINAL R03 / B03-b, K-EK-03 — bekleyen talebi şu an neden hiç kimse karara bağlayamıyor: sunucu kodu (`blockedReason`) → ekran metni.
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
  NO_INDEPENDENT_APPROVER: {
    title: 'Uygun bağımsız onaycı yok',
    reason: 'Talep eden kendi talebini, masrafı oluşturan kendi masrafını onaylayamaz; karar için başka bir onaycı gerekir.',
    solution: 'İkinci onaycı ekleyin: ADMIN hesabıyla Büro Ayarları ekranında (Avukatlar) başka bir avukatın kartında "Ortak Avukat" tipini ya da "Büro yönetim ve onay yetkisi (delege)" ayarını seçin, TCKN alanını doldurun ve giriş hesabını karta bağlayın. Talep bekler; onaycı eklenince karara açılır.',
  },
  NO_APPROVER_WITH_CASE_ACCESS: {
    title: 'Dosyayı görebilen onaycı yok',
    reason: 'Onay yetkisi olan avukat var, ancak hiçbiri talebin bağlı olduğu dosyayı göremiyor; karar için onaycının dosyayı görmesi gerekir.',
    solution: 'Onaycıyı dosyaya ekleyin (dosya ekranında "Dosya Ekibi") ya da ADMIN hesabıyla Büro Ayarları ekranında (Avukatlar) onaycının kartında "Büro Geneli Görünüm İzinleri" bölümünden "Dosyalar" için büro geneli izni verin. Talep bekler; erişim verilince karara açılır.',
  },
  NO_APPROVER_WITH_EXPENSE_ACCESS: {
    title: 'Masrafları görebilen onaycı yok',
    reason: 'Onay yetkisi olan avukat var, ancak hiçbiri dosyanın bütün masraflarını göremiyor; karar için onaycının düzeltmenin tutarlarını görmesi gerekir.',
    solution: 'Onaycıyı dosyaya ekleyin (dosya ekranında "Dosya Ekibi") ya da ADMIN hesabıyla Büro Ayarları ekranında (Avukatlar) onaycının kartında "Büro Geneli Görünüm İzinleri" bölümünden "Masraflar" için büro geneli izni verin. Talep bekler; izin verilince karara açılır.',
  },
  NO_APPROVER_WITH_CLIENT_FINANCE_ACCESS: {
    title: 'Müvekkil mali bilgisini görebilen onaycı yok',
    reason: 'Onay yetkisi olan avukat var, ancak hiçbirinin bu talepteki müvekkil mali bilgilerinin tamamını görme izni yok; karar için bu izin gerekir.',
    solution: 'ADMIN hesabıyla Büro Ayarları ekranında (Avukatlar) onaycının kartında "Müvekkil Mali Bilgileri" bölümünden ilgili müvekkil için izin verin. Talep bekler; izin verilince karara açılır.',
  },
  APPROVAL_CASE_NOT_FOUND: {
    title: 'Talep karara kapalı',
    reason: 'Talebin bağlı olduğu dosya ya da kayıt bulunamıyor; bu talep hiçbir izinle karara açılmaz.',
    solution: 'Talep eden bu talebi geri çekmeli; işlem hâlâ gerekiyorsa ilgili dosyada yeniden başlatmalı.',
  },
} satisfies Record<string, ApprovalBlockedText>;

/** Tanınmayan / olmayan kodda null: ekran neden uydurmaz, eski gösterimine döner. */
export function approvalBlockedText(code: string | null | undefined): ApprovalBlockedText | null {
  if (!code || !Object.prototype.hasOwnProperty.call(APPROVAL_BLOCKED_TEXT, code)) return null;
  return APPROVAL_BLOCKED_TEXT[code as keyof typeof APPROVAL_BLOCKED_TEXT];
}
