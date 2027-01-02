/**
 * S40 — önceden tanımlı, gerekçeli olay atlama listesi (KAPALI liste).
 *
 * Dayanak: talimat tercihi (26.12.2026), kesin onay ayrıca alınacak.
 *
 * Kural: her olay ya tek etki ya önceden tanımlı gerekçeli atlama. Listede olmayan tür için davranış değişmez:
 * NO_REGISTERED_HANDLER ile hata kuyruğunda kalır. İşleyici eksikliği tek başına atlama gerekçesi DEĞİLDİR; bir tür
 * buraya yalnız etkisinin üretici işlemde tamamlandığı koddan kanıtlanınca girer.
 *
 * Yalnız kayıt sayılanlar (owner kararı 27.12.2026, soru 41-A): CASE_OPENED ve INTEREST_POLICY_ASSIGNED. Bu iki olay geçmişi
 * tutar; ayrıca yapılacak iş yoktur.
 *
 * Bilerek dışarıda bırakılan:
 *  - CLAIM_ITEM_COLLECTED: aynı kararla tahsilat kaydı olmadan artık oluşamaz; kararın "yalnız kayıt" saydığı olaylar arasında değildir.
 *    Eski, karşılıksız bir olay sessizce kapanmasın diye hata kuyruğunda görünür kalır.
 */
export interface PredefinedOutboxSkip {
  readonly actionType: string;
  /** Çizelgeye yazılan sade gerekçe. */
  readonly reason: string;
  /** Etkinin tamamlandığı yer. */
  readonly effectCompletedAt: string;
}

const KALEM_OKUMA = 'Bakiye, okuma anında kalem satırlarından hesaplanır; ayrıca güncellenecek özet tutulmaz.';

function skip(eventType: string, reason: string, effectCompletedAt: string): PredefinedOutboxSkip {
  return Object.freeze({ actionType: `EVENT_PUBLISHED:${eventType}`, reason, effectCompletedAt });
}

export const PREDEFINED_OUTBOX_SKIPS: readonly PredefinedOutboxSkip[] = Object.freeze([
  skip(
    'CLAIM_ITEM_CREATED',
    `Alacak kalemi ve denetim kaydı olayla aynı işlemde yazıldı. ${KALEM_OKUMA}`,
    'Alacak kalemi oluşturma işlemi (kalem satırı + denetim kaydı)',
  ),
  skip(
    'CLAIM_ITEM_UPDATED',
    `Alacak kalemindeki değişiklik ve denetim kaydı olayla aynı işlemde yazıldı. ${KALEM_OKUMA}`,
    'Alacak kalemi güncelleme işlemi (kalem satırı + denetim kaydı)',
  ),
  skip(
    'CLAIM_ITEM_CANCELLED',
    `Alacak kaleminin iptali ve denetim kaydı olayla aynı işlemde yazıldı. ${KALEM_OKUMA}`,
    'Alacak kalemi iptal işlemi (kalem durumu + denetim kaydı)',
  ),
  skip(
    'CLAIM_ITEM_WAIVED',
    `Alacak kalemindeki feragat ve denetim kaydı olayla aynı işlemde yazıldı. ${KALEM_OKUMA}`,
    'Büro onayının uygulandığı kalem güncelleme işlemi (kalem durumu + denetim kaydı)',
  ),
  skip(
    'CLAIM_ITEM_ROLLED_BACK',
    `Toplu aktarımla oluşan kalemin geri alınması ve denetim kaydı olayla aynı işlemde tamamlandı. ${KALEM_OKUMA}`,
    'Toplu aktarımın geri alma işlemi (kalem satırının kaldırılması + denetim kaydı)',
  ),
  skip(
    'OVERPAYMENT_BLOCKED',
    'Bu olay yalnız uyarı kaydıdır; bakiye ekranı uyarıyı doğrudan dosya çizelgesinden okur.',
    'Tahsilat kayıt işlemi (dosya çizelgesindeki uyarı kaydı)',
  ),
  skip(
    'OVERPAYMENT_RECORDED',
    'Fazla ödeme kaydı olayla aynı işlemde yazıldı; bakiye ekranı bu kaydı doğrudan okur.',
    'Tahsilat kayıt işlemi (fazla ödeme kaydı)',
  ),
  skip(
    'PAYMENT_ALLOCATION_COMPLETED',
    'Mahsup, defter kaydı ve bekletmenin kaldırılması olayla aynı işlemde tamamlandı; dağıtım, bekletme durumunu işlem anında kendisi denetler.',
    'Bekletilen tahsilatın mahsup tamamlama işlemi (defter + bekletme kaydı)',
  ),
  skip(
    'CASE_OPENED',
    'Bu olay yalnız dosyanın açıldığını kaydeder; olaya bağlı ayrıca yapılacak iş yoktur.',
    'Dosya açılış işlemi (dosya kaydı + dosya çizelgesindeki açılış kaydı)',
  ),
  skip(
    'INTEREST_POLICY_ASSIGNED',
    'Bu olay yalnız dosyaya hangi faiz kuralının atandığını kaydeder; faiz, okuma anında dosya ve kalem kayıtlarından hesaplanır.',
    'Dosya açılış işlemi (dosya kaydı + dosya çizelgesindeki faiz kuralı kaydı)',
  ),
]);

const BY_ACTION_TYPE: ReadonlyMap<string, PredefinedOutboxSkip> = new Map(
  PREDEFINED_OUTBOX_SKIPS.map((entry) => [entry.actionType, entry]),
);

/** Tam eşleşme arar; bulunamazsa `null` (tür hata kuyruğunda kalır). */
export function resolvePredefinedOutboxSkip(actionType: string): PredefinedOutboxSkip | null {
  return BY_ACTION_TYPE.get(actionType) ?? null;
}
