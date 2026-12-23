import {
  APPROVAL_BLOCKED_REASONS,
  APPROVAL_BLOCKED_TEXT,
  approvalBlockedMessage,
  approvalBlockedReasonOf,
  approvalRequestedMessage,
} from '../office-approval-blocked-reason';

/** FINAL R03 / B03-b, K-EK-03 — karara kapalı talebin nedeni ve çözümü tek tablodan gelir; talebi açan yüzey aynı metni gösterir. */
describe('onay talebi neden karara bağlanamıyor — ortak kod ve metin', () => {
  it('her kodun durumu, nedeni ve ne yapılacağı yazılıdır', () => {
    expect(Object.keys(APPROVAL_BLOCKED_TEXT)).toEqual([...APPROVAL_BLOCKED_REASONS]);
    for (const code of APPROVAL_BLOCKED_REASONS) {
      const { title, reason, solution } = APPROVAL_BLOCKED_TEXT[code];
      for (const text of [title, reason, solution]) expect(text.trim().length).toBeGreaterThan(0);
      expect(reason).toMatch(/\.$/);
      expect(solution).toMatch(/\.$/);
      expect(approvalBlockedMessage({ blockedReason: code })).toBe(`${title}. ${reason} ${solution}`);
      expect(approvalRequestedMessage({ blockedReason: code })).toBe(`Onay talebi oluşturuldu. ${title}. ${reason} ${solution}`);
    }
  });

  it('kimlik nedenleri nerede ne yapılacağını söyler ve talebin kaybolmadığını belirtir', () => {
    for (const code of ['REQUESTER_IDENTITY_UNPROVEN', 'EXPENSE_CREATOR_IDENTITY_UNPROVEN'] as const) {
      const { solution } = APPROVAL_BLOCKED_TEXT[code];
      for (const part of ['Büro Ayarları', 'Avukatlar ya da Personel', 'giriş hesabını', 'TCKN', 'Talep bekler']) expect(solution).toContain(part);
    }
  });

  it('K-EK-03: tek kişilik büroda neden öz-onay yasağıdır, çözüm ikinci onaycı eklemektir ve nerede yapılacağı yazar', () => {
    const { title, reason, solution } = APPROVAL_BLOCKED_TEXT.NO_INDEPENDENT_APPROVER;
    expect(title).toBe('Uygun bağımsız onaycı yok');
    expect(reason).toMatch(/kendi talebini.*kendi masrafını onaylayamaz.*başka bir onaycı gerekir/);
    expect(solution).toMatch(/^İkinci onaycı ekleyin: /);
    for (const part of ['Büro Ayarları', 'Avukatlar', 'Ortak Avukat', 'onay yetkisi (delege)', 'TCKN', 'giriş hesabını', 'Talep bekler']) {
      expect(solution).toContain(part);
    }
  });

  it('Y-8: dosyayı gören onaycı yoksa çözüm iki yolu ve nerede yapılacağını yazar; "onaycı yok" ile karışmaz', () => {
    const { title, solution } = APPROVAL_BLOCKED_TEXT.NO_APPROVER_WITH_CASE_ACCESS;
    expect(title).not.toBe(APPROVAL_BLOCKED_TEXT.NO_INDEPENDENT_APPROVER.title);
    for (const part of ['Onaycıyı dosyaya ekleyin', 'Dosya Ekibi', 'Büro Ayarları', 'Büro Geneli Görünüm İzinleri', 'Dosyalar', 'Talep bekler']) expect(solution).toContain(part);
  });

  it('Y-8: dosyası bulunamayan talepte çözüm geri çekmektir; izin vermeyi ya da beklemeyi önermez', () => {
    const { reason, solution } = APPROVAL_BLOCKED_TEXT.APPROVAL_CASE_NOT_FOUND;
    expect(reason).toContain('bulunamıyor');
    expect(solution).toMatch(/^Talep eden bu talebi geri çekmeli/);
    expect(solution).not.toMatch(/Talep bekler|Dosya Ekibi|izni verin/);
  });

  it('neden yoksa ya da kod tanınmıyorsa talep yalnız "onay bekliyor" der; neden uydurulmaz', () => {
    for (const source of [{}, { independentApproverCount: 2 }, { blockedReason: undefined }, { blockedReason: 'BASKA_BIR_KOD' }]) {
      expect(approvalBlockedReasonOf(source)).toBeUndefined();
      expect(approvalBlockedMessage(source)).toBeUndefined();
      expect(approvalRequestedMessage(source)).toBe('Onay talebi oluşturuldu, yetkili onayı bekleniyor.');
    }
  });
});
