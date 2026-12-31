// "Onaylanırsa ne değişir?" — actionCode başına SABİT domain açıklaması.
// KURAL: bu metinler savedIntent payload'ından TÜRETİLMEZ; kilitli state-machine/domain bilgisidir
// (Ulaş kararı, GO-IMPLEMENT — Approval Inbox Satır/Detay Zenginleştirmesi, 2026-07-03).
// Yalnız yetkili tarafından onaylanmış actionCode'lar burada yer alır; girilmeyen actionCode için
// impactNotes GÖSTERİLMEZ (uydurma yok) — registry.ts bunu handle eder.
export const ACTION_BEHAVIOR_CATALOG: Record<string, string[]> = {
  EXPENSE_REQUEST_SEND: [
    'Yalnız bu içerik ve alıcı için masraf gönderim onayı verilir; dağıtım uygunluğu onaylanmaz.',
    'Onay kararı e-postayı kendiliğinden göndermez. Dosyanın Finans bölümünden gönderim yapılır.',
    'Tutar, içerik veya alıcı değişirse eski onay kullanılamaz.',
  ],
  EXPENSE_PAYMENT_CORRECTION: [
    'Ödemenin tamamı ters kaydedilir; özgün ödeme kaydı silinmez. Bankadan para iadesi yapılmaz.',
    'Müvekkilin avansı eksiye düşerse açık kapanana kadar bu müvekkil için yeni gider yazılamaz.',
    'Talepten sonra avans, ödeme ya da evrak değiştiyse onay reddedilir ve kayıt yazılmaz.',
  ],
  BALANCE_LEDGER_OWNER_ASSIGNMENT: [
    'Hareketin tutarı değişmez; yalnız hangi müvekkile ait olduğu kaydedilir. Önceki kayıt geçmişte kalır.',
    'Eski müvekkilin avansı eksiye düşebilir; açık başka müvekkile dağıtılmaz ve kapanana kadar yeni gider yazılamaz.',
    'Talepten sonra avans tutarı, kayıt ya da evrak değiştiyse onay reddedilir ve kayıt yazılmaz.',
  ],
  ADVANCE_BALANCE_DIFFERENCE: [
    'Müvekkile eksi tutarlı yeni bir düzeltme satırı yazılır; eski hareketler ve dosyanın avans bakiyesi değişmez.',
    'Satır müvekkilin sonraki ekstrelerinde görünür. Kayıt silinemez.',
    'Talepten sonra fark, avans tutarı ya da evrak değiştiyse onay reddedilir ve kayıt yazılmaz.',
  ],
  ADVANCE_OFFSET_SPLIT: [
    'Yalnız serbest avans kısmı müvekkilin kullanılabilir avansına ve dosya bakiyesine bir kez eklenir; borç kapatan kısım eklenmez.',
    'Mahsup hareketi ve ekstre değişmez. Mahsup bir kez ayrılır; kayıt değiştirilemez ve silinemez.',
    'Talepten sonra avans, mahsup, tahsilat ya da evrak değiştiyse onay reddedilir ve kayıt yazılmaz.',
  ],
  UNOWNED_EXPENSE_RECORD: [
    'Gider "sahibi bekleyen gider" olarak kaydedilir; hiçbir müvekkile borç, avans hareketi ya da ekstre satırı yazılmaz.',
    'Kaydı yalnız büronun bütün müvekkillerinin mali bilgilerini görebilen kişiler görür. Kayıt değiştirilemez ve silinemez.',
    'Talepten sonra dosyaya müvekkil eklendiyse ya da evrak değiştiyse onay reddedilir ve kayıt yazılmaz.',
  ],
  OFFICE_LOSS_RECORD: [
    'Eksiği büro üstlenir: tutar dosyanın avans bakiyesine eklenir; hiçbir müvekkile hareket, borç ya da ekstre satırı yazılmaz.',
    'Kayıt değiştirilemez ve silinemez. Muhasebe fişi kendiliğinden yazılmaz.',
    'Talepten sonra fark, bakiye ya da evrak değiştiyse onay reddedilir ve kayıt yazılmaz.',
  ],
  UNOWNED_EXPENSE_TRANSFER: [
    'Müvekkile aktarılırsa gider o müvekkile masraf talebi olarak yazılır ve sonraki ekstrelerinde görünür; müvekkile ileti gönderilmez.',
    'Büroya aktarılırsa gider hiçbir müvekkile borç yazılmadan kapanır. Bir gider yalnız bir kez aktarılır; ilk kayıt değişmez.',
    'Talepten sonra gider aktarıldıysa, müvekkil dosyadan ayrıldıysa ya da evrak değiştiyse onay reddedilir ve kayıt yazılmaz.',
  ],
  MANUAL_JOURNAL_ENTRY: [
    'Muhasebe fişi yazılır ve mizana girer; onaya kadar hiçbir hesap değişmez.',
    'Müvekkilin avans hareketi, tahsilatı ya da ödemesi değişmez. Fiş silinemez; yalnız ikinci kişinin onayıyla ters çevrilir.',
    'Talepten sonra evrak ya da talep edenin yetkisi değiştiyse onay reddedilir ve fiş yazılmaz.',
  ],
  JOURNAL_ENTRY_REVERSAL: [
    'Elle yazılmış fişin tamamı ters kayıtla kapatılır; eski fiş olduğu gibi kalır.',
    'Bir fiş yalnız bir kez ters çevrilir; ters kayıt yeniden ters çevrilemez.',
    'Fiş bu arada ters çevrildiyse ya da evrak değiştiyse onay reddedilir ve kayıt yazılmaz.',
  ],
  COLLECTION_DISPOSITION_POST: [
    "Tahsilat dağıtımı onaylanır.",
    "Onay sonrası dağıtım post edilmeye hazır hale gelir.",
    "Post aşamasında müvekkil/caseClient payable, kesinti, masraf/mahsup satırları kesinleşir.",
  ],
  COLLECTION_VOID: [
    "Tahsilat iptal edilir ve ters kaydı yazılır; tutar dosyanın borcundan düşülmüş sayılmaz. Bankadan para iadesi yapılmaz.",
    "Onay verilene kadar tahsilat ve dosyanın borcu değişmez.",
    "Dosya bu arada kapandıysa ya da tahsilat değiştiyse iptal uygulanmaz.",
  ],
  FINANCIAL_CASE_CLOSE: [
    "Dosya finansal kapanış statüsüne geçirilir.",
    "Onay verilene kadar dosya statüsü değişmez.",
    "Kapanış işlemi mevcut CaseStatusService statü geçmişi ve decision log akışıyla uygulanır.",
  ],
};

export function actionBehaviorNotes(actionCode: string): string[] | undefined {
  return ACTION_BEHAVIOR_CATALOG[actionCode];
}
