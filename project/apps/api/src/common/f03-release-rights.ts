/**
 * F03 KISITLI PROFİL — R06 SÜRÜMÜNÜN YENİ TABLOLARI İÇİN TEK HAK LİSTESİ (K-YETKI, 31.12.2026).
 *
 * 27.12.2026 ve sonraki migration'ların açtığı her tablo ya istenen dar hakla `F03_RELEASE_RIGHTS`'ta ya da nedeniyle `F03_RELEASE_CLOSED`'dadır.
 * Var olan tablolara eklenen sütunlar için ayrı liste tutulmaz: tablo bütün okunuyorsa sütun da okunur; sütun düzeyinde okunuyorsa sütun ya
 * buradaki SELECT'tedir ya `F03_CLOSED_READ_COLUMNS`'ta adıyla kapalıdır. `f03-release-rights.spec.ts` migration dosyalarını okuyup bunu ölçer:
 * sınıflanmamış yeni tablo ya da sütun testi düşürür.
 *
 * Bu dosya veritabanına hak VERMEZ. Hakkı operatör `scripts/f03-rights-r06.sql` ile kurar; dosyadaki GRANT satırları bu listeyle aynıdır (test).
 * Hiçbir tabloda DELETE hakkı istenmez.
 */
import { F03_PENDING_DB_WRITE_RIGHTS } from './f03-write-matrix';

export const F03_RELEASE_FIRST_MIGRATION = '20261227';

/**
 * Oran motorunun ve oran listesinin okuma eki (politikanın verdiği `rate_schedule` sütunlarına ektir). Kısıtlı profil oran satırı eklemez,
 * değiştirmez, silmez.
 */
export const F03_RATE_READ_ADDITION: Readonly<Record<'rate_schedule' | 'rate_proposal' | 'rate_schedule_history', readonly string[]>> = {
  rate_schedule: [
    'approvedAt', 'approvedById', 'calculationMethod', 'changeReason', 'gazetteDate', 'gazetteNumber', 'previousRateId', 'sourceDocumentId', 'sourceUrl', 'status', 'verificationMethod',
    'verifiedAt',
  ],
  // Onaylı asgari giderim tutarları (GET /interest-rates/minimum-recovery). Aday hazırlama, onay ve belge indirme bu profilde kapalıdır.
  rate_proposal: ['amount', 'createdAt', 'decidedAt', 'decidedById', 'decisionReason', 'id', 'kind', 'previousVersionId', 'sourceDocumentId', 'sourceRef', 'sourceUrl', 'status', 'tenantId', 'validFrom', 'validTo'],
  // `id` ekranda gösterilmez; Prisma birincil anahtarı kendiliğinden okur.
  rate_schedule_history: ['action', 'annualRate', 'createdAt', 'id', 'interestType', 'reason', 'tenantId', 'validFrom', 'validTo'],
};

const DOCUMENT_TEXT_APPROVAL = ['createdAt', 'decidedById', 'decision', 'digest', 'fullText', 'id', 'note', 'tenantId', 'textKey', 'version'] as const;

export type F03ReleaseRight = Readonly<Partial<Record<'SELECT' | 'INSERT' | 'UPDATE', readonly string[]>>>;

/** İstenen haklar; hepsi sütun düzeyindedir, sonradan eklenen sütunu kendiliğinden açmaz. */
export const F03_RELEASE_RIGHTS: Readonly<Record<string, F03ReleaseRight>> = {
  // Belge hesap kaydı, görev açma / mali görme izni ve mali yetki geçmişi.
  ...(F03_PENDING_DB_WRITE_RIGHTS as Readonly<Record<string, F03ReleaseRight>>),
  ...Object.fromEntries(Object.entries(F03_RATE_READ_ADDITION).map(([table, SELECT]) => [table, { SELECT }])),
  // Belge metni onayı okunamazsa metin onaysız sayılır ve belge çıkmaz. Onay verme bu profilde kapalıdır: INSERT istenmez.
  DocumentTextApproval: { SELECT: DOCUMENT_TEXT_APPROVAL },
};

/** Hiç hak istenmeyen yeni tablolar ve kısıtlı profilde görülen sonuç. */
export const F03_RELEASE_CLOSED: Readonly<Record<string, string>> = {
  AdvanceOffsetSplit: 'Mahsup ayrımı: sahip kaydına dayanan avans ekranları bu profilde 403 verir.',
  UnownedExpense: 'Sahibi bekleyen gider: liste ve kayıt 403 F03_READ_ONLY verir.',
  UnownedExpenseTransfer: 'Sahibi bekleyen giderin aktarımı: uç 403 F03_READ_ONLY verir.',
  OfficeLoss: 'Büronun üstlendiği avans eksiği: avans sahipliği ekranı ve kayıt ucu kapalıdır.',
  CaseSecurityDeposit: 'Teminat kaydı: liste 403 F03_ROLE_DENIED, ekleme ve kapatma 403 F03_READ_ONLY verir.',
  CollectionFxConversion: 'Dövizle ödeme karşılığı: dosya okuması bu alanı istemez; tahsilat yazımı kapalıdır.',
  rate_source_document: 'Resmî oranın kaynak belgesi: hazırlama, onay ve belge indirme kapalıdır.',
  TaskServiceDateWarning: 'Tebliğ günü değişikliği uyarısı: görev okuması bu tabloya gitmez, uyarı yazılmaz.',
  OwnerConfirmation: 'Takvim onayı ve hukukçu incelemesi: okunmaz, karar yazılamaz.',
};

/** Listenin GRANT satırları; operatör dosyasıyla birebir aynıdır. */
/// <remarks>Çağrıldığı yerler: f03-release-rights.spec.ts (dosya karşılaştırması).</remarks>
export const releaseGrants = (): string[] => Object.entries(F03_RELEASE_RIGHTS).map(([table, rights]) =>
  `${Object.entries(rights).map(([operation, columns]) => `${operation} (${columns.map((column) => `"${column}"`).join(', ')})`).join(', ')} ON public."${table}"`);
