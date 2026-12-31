/**
 * F03 KISITLI PROFİL — BELGELİ YAZMA İZİN MATRİSİ (K-EK-12, owner 23.12.2026).
 *
 * Kısıtlı kurulumda (`HUKUK_F03_LIMITED_WRITES=1` + `HUKUK_INTERACTIVE_ONLY=1`) uygulama, yazma hakkı dar bir veritabanı
 * rolüyle bağlanır. Bu dosya aynı sınırı HTTP katmanında da kurar:
 *  - `F03_DB_WRITE_RIGHTS`: rolün belgeli yazma hakları. Kaynak: owner paketi F03-NORMAL-06, `policy06.json`
 *    (sha256 c3b0ca426a7939d76e8ba2edcaaca95202ae7f64c221caef241a15a06d0255f0). Hiçbir tabloda DELETE hakkı yoktur.
 *  - `F03_WRITE_ROUTES`: bu haklarla çalışan uçlar. Burada OLMAYAN her yazma ucu 403 F03_READ_ONLY döner; yeni eklenen uç
 *    kendiliğinden kapalıdır.
 *  - `F03_PREVIEW_ROUTES`: fiili POST olduğu hâlde yalnız hesaplayan ya da okuyan, yazmadığı ölçülmüş önizlemeler.
 *
 * Bu dosya veritabanına hak VERMEZ, rolün yerine de geçmez: açık bir uç hakkı olmayan bir sütuna yazarsa veritabanı yine
 * reddeder. Satır eklemek için hak önce belgeli listede olmalıdır. `f03-write-matrix.spec.ts` satırları uygulamanın gerçek
 * rotalarıyla karşılaştırır; `f03-restricted-role` HTTP testi her satırı bu haklarla kurulmuş gerçek bir rolle çalıştırır.
 */
type Columns = true | readonly string[];
export type F03TableRights = Readonly<{ INSERT?: Columns; UPDATE?: Columns }>;

/** Belgenin dayandığı hesap kaydının bütün sütunları; kayıt yazılırken aynı satır geri okunur. */
const CALCULATION_RECORD = [
  'calculationDate', 'caseId', 'createdAt', 'createdById', 'engineVersion', 'id', 'input', 'purpose', 'rateRows', 'rateTableVersion', 'referenceId', 'result',
  'ruleVersion', 'status', 'tenantId',
] as const;

const FINANCE_AUTHORITY_CHANGE = ['action', 'actorUserId', 'createdAt', 'id', 'permissionKey', 'reason', 'reopenedApprovals', 'subjectUserId', 'tenantId'] as const;

/** `true` = tablonun her sütunu. Listede olmayan tabloya yazılamaz. */
export const F03_DB_WRITE_RIGHTS: Readonly<Record<string, F03TableRights>> = {
  AuditLog: { INSERT: true },
  CalendarEvent: {
    INSERT: ['caseId', 'createdAt', 'createdById', 'date', 'id', 'isCompleted', 'tenantId', 'title', 'type', 'updatedAt'],
    UPDATE: ['title', 'updatedAt'],
  },
  Client: {
    INSERT: [
      'canCollect', 'canRelease', 'canSettle', 'canWaive', 'companyName', 'createdAt', 'displayName', 'email', 'firstName',
      'greetingChannel', 'hasPortalAccess', 'id', 'isActive', 'isForeigner', 'lastName', 'name', 'notes', 'phone',
      'sendAnniversaryGreeting', 'sendBirthdayGreeting', 'sendHolidayGreeting', 'sortOrder', 'taxOffice', 'tenantId', 'type',
      'updatedAt', 'useMernisAddress', 'useUyapAddress', 'version',
    ],
    UPDATE: ['contactFollowUpStatus', 'displayName', 'email', 'firstName', 'lastName', 'name', 'notes', 'phone', 'updatedAt', 'version'],
  },
  ClientAddress: {
    INSERT: ['city', 'clientId', 'createdAt', 'district', 'id', 'isCurrent', 'isPrimary', 'postalCode', 'region', 'street', 'type', 'updatedAt'],
    UPDATE: ['city', 'district', 'isPrimary', 'postalCode', 'street', 'updatedAt'],
  },
  // İletişim satırı silmek yalnız `f03_guard.clear_channels` işleviyle yapılır; rolün silme hakkı yoktur.
  ClientContact: { INSERT: ['clientId', 'createdAt', 'id', 'isPrimary', 'label', 'type', 'value'] },
  ErrorLog: { INSERT: true, UPDATE: ['lastSeenAt', 'occurrenceCount'] },
  Lawyer: { UPDATE: ['email', 'name', 'phone', 'surname', 'updatedAt'] },
  Office: {
    UPDATE: [
      'address', 'autoGreetingEnabled', 'autoGreetingTime', 'city', 'district', 'email', 'inactivityThresholdDays',
      'inactivityWarningDays', 'name', 'opFounderDays', 'opReminderDays', 'phone', 'poaExpiryThresholdDays', 'postalCode',
      'updatedAt', 'website',
    ],
  },
  ReportingLine: {
    INSERT: ['actorUserId', 'createdAt', 'disposition', 'id', 'managerUserId', 'tenantId', 'updatedAt', 'validFrom'],
    UPDATE: ['updatedAt', 'validUntil'],
  },
  // Mali üç yetki sütunu (canSeeFinance, canApproveFinance, canPrepareCollectionDisposition) bilinçli olarak yoktur.
  StaffMember: {
    INSERT: [
      'canApproveDocuments', 'canCreateCase', 'canEditCase', 'canGenerateDocuments', 'canSendNotifications', 'createdAt',
      'email', 'firstName', 'id', 'isActive', 'isDefaultForNewCases', 'lastName', 'mobilePhone', 'officeId', 'phone',
      'sortOrder', 'staffType', 'tenantId', 'updatedAt',
    ],
    UPDATE: ['email', 'firstName', 'lastName', 'mobilePhone', 'phone', 'sortOrder', 'updatedAt'],
  },
  Task: { INSERT: true, UPDATE: true },
  TaskCancellationEvent: { INSERT: true },
  TaskHistoryEvent: { INSERT: true },
  // Satır kilidi (FOR SHARE / FOR UPDATE) için gereken en dar hak; hesabın başka hiçbir alanı yazılamaz.
  User: { UPDATE: ['updatedAt'] },
};

/**
 * Politikada HENÜZ OLMAYAN, kurulumu ayrı onay bekleyen ek hak (owner kararı 27.12.2026, soru 5-B: görev açma iznini yönetici
 * kişi kartından verir). Politika listesi bilerek değişmedi: bu hak veritabanında kurulana kadar izin yazan iki uç rol reddi
 * (403 F03_ROLE_DENIED) alır, satır kalmaz ve kimse dosyaya bağlı görev açamaz. Silme ve satırın sahibini, anahtarını, etkisini
 * değiştirme hakkı istenmez.
 *
 * `InterestCalculationRecord` (K-14): takip talebi, ödeme / icra emri ve müzekkereler dayandığı faiz hesabını saklar. Hak kurulana kadar bu
 * belgeler 400 `HESAP_KAYDI_YAZILAMADI` ile nedenini söyleyerek durur; hesapsız belge çıkmaz. Yalnız ekleme ve okuma istenir;
 * değiştirme ve silmeyi tablo zaten reddeder.
 */
export const F03_PENDING_DB_WRITE_RIGHTS: Readonly<Record<string, F03TableRights & { SELECT?: readonly string[] }>> = {
  InterestCalculationRecord: { SELECT: CALCULATION_RECORD, INSERT: CALCULATION_RECORD },
  PermissionGrant: {
    INSERT: [
      'createdAt', 'effect', 'grantedByUserId', 'id', 'permissionKey', 'reason', 'scope', 'subjectUserId', 'tenantId', 'updatedAt',
      'validFrom', 'validUntil',
    ],
    UPDATE: ['updatedAt', 'validUntil'],
  },
  // S2 (owner 31.12.2026): ikinci mali yetkilinin geçmişi. Yalnız eklenir; UPDATE / DELETE hakkı istenmez.
  FinanceAuthorityChange: { SELECT: FINANCE_AUTHORITY_CHANGE, INSERT: FINANCE_AUTHORITY_CHANGE },
};

export type F03WriteRoute = Readonly<{
  /** Uç çalışırken yazılabilen tablolar (`Tablo:İŞLEM`); hepsi `F03_DB_WRITE_RIGHTS` ya da `F03_PENDING_DB_WRITE_RIGHTS` içindedir. Boş = hiç yazmaz. */
  writes: readonly string[];
  /** Satırın dayanağı. */
  basis: string;
}>;

const MEASURED = 'F03 paketlerinde kısıtlı rolle başarılı ölçüldü';
const COVERED = 'yazdığı her sütun belgeli haklarda; ekranı bu ucu kullanıyor';
const REFUSES = 'işleyici veritabanına gitmeden kendi nedeniyle 403 verir';
const PENDING = 'ek hak (`F03_PENDING_DB_WRITE_RIGHTS`) kurulana kadar rol reddeder; hak kurulunca kısıtlı rolle başarılı ölçüldü';
const READS = 'POST ile okur, hiçbir satır yazmaz; ekranı bu ucu kullanıyor';

const AUDIT = 'AuditLog:INSERT';
const TASK_CREATE = ['Task:INSERT', 'TaskHistoryEvent:INSERT', AUDIT];
const TASK_CHANGE = ['Task:UPDATE', 'TaskHistoryEvent:INSERT', AUDIT];
const OFFICE = ['Office:UPDATE', AUDIT];
const STAFF = ['StaffMember:UPDATE', AUDIT];
const REPORTING = ['ReportingLine:INSERT', 'ReportingLine:UPDATE', AUDIT];
// Müvekkil kartı kaydı eksik iletişim takibini de günceller: aynı işlemde görev açılır ya da kapanır.
const CLIENT_CARD = ['Client:UPDATE', 'ClientContact:INSERT', 'ClientAddress:INSERT', ...TASK_CREATE];

/** Anahtar: `FİİL /yol` — denetleyici ve işleyici dekoratörlerindeki yol (genel `api` öneki hariç). */
export const F03_WRITE_ROUTES: Readonly<Record<string, F03WriteRoute>> = {
  'POST /auth/login': { writes: [], basis: MEASURED },
  'POST /auth/account-recovery/find-tenants': { writes: [], basis: READS },

  'POST /calendar/events': { writes: ['CalendarEvent:INSERT'], basis: MEASURED },
  'PUT /calendar/events/:id': { writes: ['CalendarEvent:UPDATE'], basis: MEASURED },

  'POST /clients': { writes: ['Client:INSERT', ...CLIENT_CARD], basis: MEASURED },
  'PUT /clients/:id': { writes: [...CLIENT_CARD, 'Task:UPDATE'], basis: MEASURED },
  'POST /clients/:clientId/addresses': { writes: ['ClientAddress:INSERT', 'ClientAddress:UPDATE', AUDIT], basis: MEASURED },
  'PUT /clients/:clientId/addresses/:addressId': { writes: ['ClientAddress:UPDATE', AUDIT], basis: MEASURED },
  'POST /clients/:id/special-category-records': { writes: [], basis: REFUSES },

  'PUT /lawyers/:id': { writes: ['Lawyer:UPDATE', AUDIT], basis: MEASURED },
  'POST /lawyers/:id/account-reopen': { writes: [], basis: REFUSES },

  'PUT /office': { writes: OFFICE, basis: MEASURED },
  'PUT /office/escalation-settings': { writes: OFFICE, basis: MEASURED },
  'PUT /office/greeting-settings': { writes: OFFICE, basis: MEASURED },
  'PUT /office/iik78-settings': { writes: OFFICE, basis: MEASURED },
  'PUT /office/poa-expiry-settings': { writes: OFFICE, basis: MEASURED },
  'PATCH /office-contact/office': { writes: OFFICE, basis: COVERED },
  'PATCH /office-contact/staff/:id': { writes: STAFF, basis: COVERED },

  // Owner kararı 27.12.2026, soru 5-B ve 17-B: yalnız dosyaya bağlı görev açma ve müvekkil mali bilgisini görme izinleri (büro geneli
  // görünüm izinlerini servis F03_READ_ONLY ile reddeder).
  'POST /office/view-all-permissions': { writes: ['PermissionGrant:INSERT', 'PermissionGrant:UPDATE', 'FinanceAuthorityChange:INSERT', AUDIT], basis: PENDING },
  'POST /office/view-all-permissions/revoke': { writes: ['PermissionGrant:UPDATE', 'FinanceAuthorityChange:INSERT', AUDIT], basis: PENDING },

  'POST /reporting-lines/assign': { writes: REPORTING, basis: MEASURED },
  'POST /reporting-lines/end': { writes: ['ReportingLine:UPDATE', AUDIT], basis: MEASURED },
  'POST /reporting-lines/top-level': { writes: REPORTING, basis: MEASURED },

  // Mali üç sütunu veritabanı varsayılanına bırakan F03 istemcisi gerekir; standart istemci onları da yazar ve rol reddeder.
  'POST /staff': { writes: ['StaffMember:INSERT', AUDIT], basis: MEASURED },
  'PUT /staff/:id': { writes: STAFF, basis: MEASURED },
  'PUT /staff/order/update': { writes: ['StaffMember:UPDATE'], basis: COVERED },
  'POST /staff/:id/reactivate': { writes: [], basis: REFUSES },

  // Dosyaya bağlı görev, rol dosya satırını kilitleyemediği için ortak danışma kilidiyle sıralanır (`case-task-order.ts`); ek hak
  // istemez. Tetikleyici yoksa ya da kapalıysa rol çağrıyı reddeder (403 F03_ROLE_DENIED). Kişiye atama ve kontrol kararı da ek
  // hak istemez: bu profilde izin kaydı okunmaz (`person-availability.service.ts`).
  'POST /tasks': { writes: TASK_CREATE, basis: MEASURED },
  'PUT /tasks/:id': { writes: TASK_CHANGE, basis: MEASURED },
  'POST /tasks/:id/cancel': { writes: ['Task:UPDATE', 'TaskCancellationEvent:INSERT', AUDIT], basis: MEASURED },
  'POST /tasks/:id/review': { writes: TASK_CHANGE, basis: MEASURED },
  'POST /tasks/:id/review-requirement': { writes: TASK_CHANGE, basis: COVERED },

  // Taslak belge iş verisi yazmaz; kayıtlı müvekkilin tam numarasına erişim denetim izine girer (Y-60).
  'POST /template-engine/takip-talebi/pdf': { writes: [AUDIT], basis: COVERED },
  'POST /template-engine/takip-talebi/word': { writes: [AUDIT], basis: COVERED },
  'POST /template-engine/takip-talebi/xml': { writes: [AUDIT], basis: COVERED },

  'POST /error-logs/log': { writes: ['ErrorLog:INSERT', 'ErrorLog:UPDATE'], basis: COVERED },
  'POST /uyap-export/batch/download': { writes: [], basis: READS },
};

/**
 * Hiçbir satır yazmadığı gerçek rolle ölçülen POST önizlemeleri (`f03-restricted-role` HTTP testi her satırı çalıştırır).
 * `@AllowViewerReadOnlyPost()` işareti tek başına yetmez: o işaret VIEWER için "iş verisi yazmaz" demektir, teknik iz yazan
 * ucu da kapsar. `POST /uyap/debtor/assets` bu yüzden işaretli olduğu hâlde burada yoktur: `UyapRequestLog`a yazar.
 * `POST /policy-engine/cases/:caseId/can-perform-action` da yoktur: işlem koduyla çağrılınca `CpeDecisionLog`a karar kaydı yazar
 * (Y-46'ya kadar yalnız boş gövdeyle ölçülebiliyordu ve yazmıyor görünüyordu). Kaldırılmış
 * `POST /claim-items/calculate-interest` de yoktur: her çağrıda hata verir ve tek etkisi hata kaydı satırıdır.
 */
export const F03_PREVIEW_ROUTES: ReadonlySet<string> = new Set([
  'POST /case-instruments/chain/analyze',
  'POST /cases/suggest-type',
  'POST /claim-engine/calculate-penalty',
  'POST /claim-engine/classify',
  'POST /claim-engine/generate-items',
  'POST /claim-engine/route',
  'POST /claim-engine/validate',
  'POST /claim-items/calculate-check-penalty',
  'POST /claim-items/case/:caseId/validate',
  'POST /claim-items/cek-formation/preview',
  'POST /cost-packages/compute',
  'POST /client-offsets/preview',
  'POST /debtors/check-duplicate',
  'POST /documents/templates/:code/preview',
  'POST /expense-requests/calculate-preview',
  'POST /icrabot/v28/compute/:engineName',
  'POST /interest-engine/preview',
  'POST /limitation-engine/check',
  'POST /limitation-engine/recommend',
  'POST /notifications/collection-templates',
  'POST /ocr/classify-text',
  'POST /ocr/supported-formats',
  'POST /poa/check/valid-for-lawyers',
  'POST /template-engine/haciz-tutanagi',
  'POST /template-engine/icra-emri',
  'POST /template-engine/odeme-emri',
  'POST /template-engine/takip-talebi',
  'POST /template-engine/takip-talebi/download',
  'POST /template-engine/takip-talebi/preview',
  'POST /template-engine/takip-talebi/udf',
  'POST /uyap/xml/validate',
  'POST /validation-gate/bank-claim-validation',
]);
