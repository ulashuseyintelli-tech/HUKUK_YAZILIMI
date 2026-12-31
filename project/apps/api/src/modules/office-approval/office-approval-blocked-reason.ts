/**
 * FINAL R03 / B03-b, K-EK-03 — bekleyen talebi ŞU AN neden hiç kimsenin karara bağlayamadığı: makine okunur kod + ortak metin.
 *
 * Kod, onay okumalarında (`GET /office-approvals/inbox | mine | :id`) `blockedReason` alanıyla döner; talebi açan yüzeye
 * `createPendingRequest` sonucunda da verilir. Yetki ÜRETMEZ ve kapı DEĞİLDİR: karar kuralı
 * `OfficeApprovalService.authorizeDecisionInTx` içindedir; bu dosya yalnız aynı durumun nedenini ve çözümünü yazar.
 * `APPROVAL_IDENTITY_CHANGED`: talep edenin ya da tek uygun onaycının TCKN'si talepten sonra değişti; onay 409 verir, ret ve geri çekme açıktır.
 * `NO_INDEPENDENT_APPROVER` (K-EK-03) tek avukatlı büronun durumudur: kilit sürer, öz-onay istisnası yoktur.
 * `NO_APPROVER_WITH_CASE_ACCESS` (Y-8) yalnız dosya kapsamı açıkken yazılır: yeterli onaycı var, dosyayı gören yok.
 * `NO_APPROVER_WITH_EXPENSE_ACCESS` (R06b) yalnız avans düzeltmesinde ve masraf kapsamı açıkken: onaycı dosyayı görüyor, tutarları göremiyor.
 * `NO_APPROVER_WITH_CLIENT_FINANCE_ACCESS` (soru 17): onaycı var, ilgili müvekkillerin hepsinin mali bilgisini görme izni olan yok.
 * `NO_SECOND_FINANCE_APPROVER` ve `NO_FINANCE_AUTHORIZED_APPROVER` (soru 51-B): kural `second-finance-approver.ts` içindedir.
 * `APPROVAL_CASE_NOT_FOUND` (Y-8) yine yalnız kapsam açıkken yazılır: talebin dosyası bulunamıyor (silinmiş kayıt, tanınmayan tür);
 * erişim vermek talebi açmaz, tek yol geri çekmektir.
 *
 * Ekran karşılığı `apps/web/src/components/office-approval/approval-blocked-reason.ts`: kodlar ve metinler BİREBİR aynıdır
 * (web testi bu dosyayı okuyup eşitliği kilitler). Metinler kişisel veri (ad, TCKN, e-posta) içermez.
 */
export const APPROVAL_BLOCKED_REASONS = [
  'REQUESTER_IDENTITY_UNPROVEN',
  'APPROVAL_IDENTITY_CHANGED',
  'EXPENSE_CREATOR_IDENTITY_UNPROVEN',
  'EXPENSE_NOT_FOUND',
  'NO_INDEPENDENT_APPROVER',
  'NO_APPROVER_WITH_CASE_ACCESS',
  'NO_APPROVER_WITH_EXPENSE_ACCESS',
  'NO_APPROVER_WITH_CLIENT_FINANCE_ACCESS',
  'NO_SECOND_FINANCE_APPROVER',
  'NO_FINANCE_AUTHORIZED_APPROVER',
  'APPROVAL_CASE_NOT_FOUND',
] as const;
export type ApprovalBlockedReason = (typeof APPROVAL_BLOCKED_REASONS)[number];

/** title = durumun adı, reason = neden, solution = ne yapılacağı ve nerede. */
export const APPROVAL_BLOCKED_TEXT: Record<ApprovalBlockedReason, { title: string; reason: string; solution: string }> = {
  REQUESTER_IDENTITY_UNPROVEN: {
    title: 'Talep karara kapalı',
    reason: 'Talep edenin kimliği doğrulanamıyor: kişi kartı ya da kartında tek ve geçerli TCKN yok.',
    solution: 'ADMIN hesabıyla Büro Ayarları ekranında (Avukatlar ya da Personel) talep edenin giriş hesabını kendi kartına bağlayın ve TCKN alanını doldurun. Talep bekler; bilgi tamamlanınca karara açılır.',
  },
  APPROVAL_IDENTITY_CHANGED: {
    title: 'Talep onaylanamaz',
    reason: 'Talep açıldıktan sonra talep edenin ya da onay verebilecek kişinin TCKN bilgisi değişti; iki ayrı kişi şartı bu taleple doğrulanamaz.',
    solution: 'Talep eden bu talebi geri çekmeli; işlem hâlâ gerekiyorsa yeniden istemeli.',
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
    solution: 'Mali yetki sahibi, Büro Ayarları ekranında (Avukatlar) onaycının kartında "Müvekkil Mali Bilgileri" bölümünden ilgili müvekkil için izin verin. Talep bekler; izin verilince karara açılır.',
  },
  NO_SECOND_FINANCE_APPROVER: {
    title: 'İkinci mali yetkili henüz belirlenmedi',
    reason: 'Mali işlemlerde onayı ancak büronun mali yetki sahibi ya da ikinci mali yetkilisi verir; ikinci mali yetkili belirlenmeden bu işlemler onaylanamaz ve yürütülemez.',
    solution: 'Mali yetki sahibi, Büro Ayarları ekranında (Avukatlar) seçtiği kişinin kartında "İkinci mali yetkili" ayarını açmalı. Talep bekler; kişi belirlenince karara açılır.',
  },
  NO_FINANCE_AUTHORIZED_APPROVER: {
    title: 'Mali onay verebilecek kişi yok',
    reason: 'Mali onayı yalnız büronun mali yetki sahibi ya da ikinci mali yetkilisi verir; talebi açan kendi talebini onaylayamaz ve ötekinin onay yetkisi yok.',
    solution: 'Mali yetki sahibinin ve ikinci mali yetkilinin kartında "Ortak Avukat" tipi ya da "Büro yönetim ve onay yetkisi (delege)" ayarı seçili olmalı. Talep bekler; koşul sağlanınca karara açılır.',
  },
  APPROVAL_CASE_NOT_FOUND: {
    title: 'Talep karara kapalı',
    reason: 'Talebin bağlı olduğu dosya ya da kayıt bulunamıyor; bu talep hiçbir izinle karara açılmaz.',
    solution: 'Talep eden bu talebi geri çekmeli; işlem hâlâ gerekiyorsa ilgili dosyada yeniden başlatmalı.',
  },
};

/** `createPendingRequest` sonucundaki neden kodu; alan yoksa ya da kod tanınmıyorsa undefined. */
export function approvalBlockedReasonOf(source: object): ApprovalBlockedReason | undefined {
  const code = (source as { blockedReason?: unknown }).blockedReason;
  return APPROVAL_BLOCKED_REASONS.find((reason) => reason === code);
}

/** Karara kapalı talebin tek satırlık metni (durum + neden + ne yapılacağı); karara açık talepte undefined. */
export function approvalBlockedMessage(source: object): string | undefined {
  const code = approvalBlockedReasonOf(source);
  if (!code) return undefined;
  const { title, reason, solution } = APPROVAL_BLOCKED_TEXT[code];
  return `${title}. ${reason} ${solution}`;
}

/** Talebi açan yüzeyin göstereceği ileti: talep açıldı; karara kapalıysa neden ve ne yapılacağı. */
export function approvalRequestedMessage(source: object): string {
  const blocked = approvalBlockedMessage(source);
  return blocked ? `Onay talebi oluşturuldu. ${blocked}` : 'Onay talebi oluşturuldu, yetkili onayı bekleniyor.';
}
