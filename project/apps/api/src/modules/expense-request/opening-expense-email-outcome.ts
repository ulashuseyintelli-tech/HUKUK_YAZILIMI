/**
 * Açılış masraf talebi — MASRAF E-POSTASI GÖNDERİLEMEDİ sonucu (neden + tamamlanması gereken bilgi).
 *
 * Ölçülen kusur (main 6681b1d5, gerçek tarayıcı + derlenmiş API + disposable PostgreSQL + yerel sahte SMTP alıcısı):
 * sihirbazdan "Oluştur ve Masraf Maili Gönder" ile açılan TL dosyada e-posta gönderilemediğinde (varsayılan banka hesabı
 * yok / birden fazla, IBAN yok, müvekkil e-postası yok, SMTP ayarı yok, şablon yok, SMTP reddi, SMTP'ye ulaşılamadı)
 * talep PENDING kalıyor, kullanıcıya hiçbir şey gösterilmiyor, sunucu günlüğü yine "Masraf talebi maili gönderildi"
 * yazıyordu; dosya ise müvekkilden hiç istenmemiş ödemeyi bekleyerek UYAP masraf kapısında kilitli kalıyordu.
 *
 * Owner kararı (2026-10-01): sonuç kullanıcıya gösterilir — dosya açılış yanıtında (sihirbaz uyarısı; e-posta denemesi
 * en çok 10 sn beklenir), dosya sayfasında kalıcı olarak ve görev olarak; günlük satırı sonuca göre yazılır. Başarılı
 * gönderimde akış ve metinler DEĞİŞMEZ. E-postanın gönderilme kuralları (owner sözleşmesi W4: eksik / muğlak ödeme
 * talimatıyla müvekkile e-posta çıkmaz) DEĞİŞMEZ; bu yardımcı yalnız kararı ve nedenini ADLANDIRIR.
 *
 * Bu yardımcı kayıt YAZMAZ, e-posta GÖNDERMEZ ve yeniden deneme kuralı SEÇMEZ.
 */
import { CLIENT_REACTIVATION_UNAVAILABLE } from '../client-notification/inactive-client';

/** Dosya açılış yanıtının e-posta denemesi için beklediği en uzun süre (owner kararı 2026-10-01). */
export const OPENING_EXPENSE_EMAIL_WAIT_MS = 10_000;

/** Bir masraf talebinin e-posta denemesi sonucunu taşıyan denetim kaydı eylemleri (`ExpenseAuditLog.action`). */
export const EXPENSE_EMAIL_ATTEMPT_ACTIONS = ['EMAIL_SENT', 'EMAIL_FAILED'] as const;

export const OPENING_EXPENSE_EMAIL_REASON_CODES = [
  'PAYMENT_ACCOUNT_MISSING',
  'PAYMENT_ACCOUNT_AMBIGUOUS',
  'PAYMENT_IBAN_MISSING',
  'PAYMENT_ACCOUNT_HOLDER_MISSING',
  'REQUEST_ITEMS_INVALID',
  // Owner kararı 27.12.2026, soru 4 (satır 31): hazır paketle açılan talep müvekkile e-postayla gönderilmez.
  'PACKAGE_REQUEST_SEND_DISABLED',
  'TEMPLATE_MISSING',
  // F07 R03 PR-3 (7.2b): şablon VAR ama karşılığı bulunmayan alan içeriyor (eksik şablondan ayrı neden).
  'TEMPLATE_FIELD_UNRESOLVED',
  // F07 K10: hatırlatma kendi şablonundan gönderilir; nedeni ilk gönderimin şablonundan ayrı bildirilir.
  'REMINDER_TEMPLATE_MISSING',
  'REMINDER_TEMPLATE_FIELD_UNRESOLVED',
  'RECIPIENT_MISSING',
  // F09 K20: pasif müvekkile gönderilmez (kesin gönderilmedi; müvekkil etkinleştirilince yeniden denenebilir).
  'CLIENT_INACTIVE',
  'SMTP_NOT_CONFIGURED',
  // K-EK-23: bu kurulumda gönderim tek anahtarla kapalı (kesin gönderilmedi; gönderim açılınca yeniden denenebilir).
  'OUTBOUND_DISABLED',
  // K-EK-21: sunucuya ulaşılamadı / zamanında yanıt yok, ileti VERİLMEDİ (kesin gönderilmedi; yeniden denenebilir).
  'DELIVERY_TEMPORARILY_UNAVAILABLE',
  // Taşıyıcıdan hemen önceki denetim okuma hatasıyla bitmedi: taşıyıcı ÇAĞRILMADI (kesin gönderilmedi; yeniden denenebilir).
  'PRE_SEND_CHECK_INCOMPLETE',
  'DELIVERY_REJECTED',
  'DELIVERY_UNCERTAIN',
  'DELIVERY_NOT_CONFIRMED',
  'OPENING_REQUEST_NOT_CREATED',
  // Gönderim onayı yalnız dosya ekibindeki kişiye açıktır; dosyayı ekipte yer almadan açan kişinin gönderimi durur (kesin gönderilmedi).
  'SENDER_NOT_ON_CASE_TEAM',
  'SEND_ERROR',
] as const;

export type OpeningExpenseEmailReasonCode = (typeof OPENING_EXPENSE_EMAIL_REASON_CODES)[number];

/** Dağıtıcı düzeyindeki başarısızlığın güvenli (ham sağlayıcı metni içermeyen) nedeni. */
export const EXPENSE_EMAIL_DISPATCH_FAILURE_REASONS = [
  'TEMPLATE_MISSING',
  'TEMPLATE_FIELD_UNRESOLVED',
  'REMINDER_TEMPLATE_MISSING',
  'REMINDER_TEMPLATE_FIELD_UNRESOLVED',
  'RECIPIENT_MISSING',
  'CLIENT_INACTIVE',
  'SMTP_NOT_CONFIGURED',
  'OUTBOUND_DISABLED',
  'DELIVERY_TEMPORARILY_UNAVAILABLE',
  'PRE_SEND_CHECK_INCOMPLETE',
  'DELIVERY_REJECTED',
  'DELIVERY_UNCERTAIN',
] as const;

export type ExpenseEmailDispatchFailureReason = (typeof EXPENSE_EMAIL_DISPATCH_FAILURE_REASONS)[number];

export interface OpeningExpenseEmailFailure {
  readonly reasonCode: OpeningExpenseEmailReasonCode;
  /** Kullanıcıya gösterilecek neden (tam cümle). */
  readonly message: string;
  /** E-postanın gönderilebilmesi için tamamlanması gereken bilgi. */
  readonly requiredInfo: readonly string[];
  /** Görev başlığının dosya numarasından önceki kısmı. */
  readonly taskTitle: string;
}

/** Dosya açılış yanıtındaki sonuç: açılış masraf talebi oluşturuldu, istenen masraf e-postası GÖNDERİLEMEDİ. */
export interface OpeningExpenseEmailNotSentOutcome {
  readonly status: 'EMAIL_NOT_SENT';
  readonly reasonCode: OpeningExpenseEmailReasonCode;
  readonly message: string;
  readonly requiredInfo: readonly string[];
  readonly expenseEmailRequested: true;
  readonly expenseEmailSent: false;
}

/** Dosya açılış yanıtındaki sonuç: e-posta denemesi bekleme süresi içinde sonuçlanmadı (arka planda sürüyor). */
export interface OpeningExpenseEmailResultPendingOutcome {
  readonly status: 'EMAIL_RESULT_PENDING';
  readonly reasonCode: 'RESULT_PENDING';
  readonly message: string;
  readonly requiredInfo: readonly string[];
  readonly expenseEmailRequested: true;
  readonly expenseEmailSent: false;
}

/** Dosya sayfası (GET .../opening-status → `openingRequestEmail`): açılış talebinin son e-posta denemesi başarısız. */
export interface OpeningExpenseEmailNotSentStatus {
  readonly status: 'NOT_SENT';
  readonly reasonCode: OpeningExpenseEmailReasonCode;
  readonly message: string;
  readonly requiredInfo: readonly string[];
  /** Son denemenin kayıt anı (ISO 8601). */
  readonly attemptedAt: string;
}

const NOT_RESENT = 'Bu e-posta kendiliğinden yeniden gönderilmez.';
const TITLE_NOT_SENT = 'Masraf e-postası gönderilemedi';
const TITLE_NOT_CONFIRMED = 'Masraf e-postası doğrulanamadı';

const FAILURES: Record<OpeningExpenseEmailReasonCode, Omit<OpeningExpenseEmailFailure, 'reasonCode'>> = {
  PAYMENT_ACCOUNT_MISSING: {
    message: `Büroda varsayılan banka hesabı tanımlı değil; ödeme yapılacak hesap bildirilemediği için masraf e-postası gönderilmedi. ${NOT_RESENT}`,
    requiredInfo: ['Büro Ayarları → Banka Hesapları: tek bir varsayılan hesap'],
    taskTitle: TITLE_NOT_SENT,
  },
  PAYMENT_ACCOUNT_AMBIGUOUS: {
    message: `Büroda birden fazla varsayılan banka hesabı var; ödeme yapılacak hesap belirsiz olduğu için masraf e-postası gönderilmedi. ${NOT_RESENT}`,
    requiredInfo: ['Büro Ayarları → Banka Hesapları: tek bir varsayılan hesap'],
    taskTitle: TITLE_NOT_SENT,
  },
  PAYMENT_IBAN_MISSING: {
    message: `Varsayılan banka hesabında IBAN yok; masraf e-postası gönderilmedi. ${NOT_RESENT}`,
    requiredInfo: ['Varsayılan banka hesabının IBAN bilgisi'],
    taskTitle: TITLE_NOT_SENT,
  },
  PAYMENT_ACCOUNT_HOLDER_MISSING: {
    message: `Ödeme hesabının sahibi (hesap sahibi ya da büro adı) belirlenemedi; masraf e-postası gönderilmedi. ${NOT_RESENT}`,
    requiredInfo: ['Hesap sahibi ya da büro adı'],
    taskTitle: TITLE_NOT_SENT,
  },
  REQUEST_ITEMS_INVALID: {
    message: `Masraf talebinde geçerli kalem ya da tutar yok; masraf e-postası gönderilmedi. ${NOT_RESENT}`,
    requiredInfo: ['Masraf talebinin kalemleri ve tutarları'],
    taskTitle: TITLE_NOT_SENT,
  },
  PACKAGE_REQUEST_SEND_DISABLED: {
    message: `Hazır paketle açılan masraf talebi müvekkile e-postayla gönderilemiyor; masraf e-postası gönderilmedi. ${NOT_RESENT}`,
    requiredInfo: ['E-posta gerekiyorsa bu talep iptal edilip kalemleri elle girilen yeni bir masraf talebi açılması'],
    taskTitle: TITLE_NOT_SENT,
  },
  TEMPLATE_MISSING: {
    message: `Masraf talebi e-posta şablonu tanımlı değil; masraf e-postası gönderilmedi. ${NOT_RESENT}`,
    requiredInfo: ['Masraf talebi e-posta şablonu (EXPENSE_REQUEST)'],
    taskTitle: TITLE_NOT_SENT,
  },
  TEMPLATE_FIELD_UNRESOLVED: {
    message: `Masraf talebi e-posta şablonunda karşılığı bulunmayan alan var; masraf e-postası gönderilmedi. ${NOT_RESENT}`,
    requiredInfo: ['Masraf talebi e-posta şablonundaki (EXPENSE_REQUEST) alan adlarının düzeltilmesi'],
    taskTitle: TITLE_NOT_SENT,
  },
  REMINDER_TEMPLATE_MISSING: {
    message: `Büroda etkin bir masraf hatırlatma şablonu yok; önce şablonu Büro Ayarları'ndan yükleyin ya da kapalıysa etkinleştirin. ${NOT_RESENT}`,
    requiredInfo: ['Büro Ayarları → İleti şablonları: masraf hatırlatma şablonu (EXPENSE_REMINDER)'],
    taskTitle: TITLE_NOT_SENT,
  },
  REMINDER_TEMPLATE_FIELD_UNRESOLVED: {
    message: `Masraf hatırlatma şablonunda karşılığı bulunmayan alan var; önce şablondaki alan adlarını düzeltin. ${NOT_RESENT}`,
    requiredInfo: ['Masraf hatırlatma şablonundaki (EXPENSE_REMINDER) alan adlarının düzeltilmesi'],
    taskTitle: TITLE_NOT_SENT,
  },
  RECIPIENT_MISSING: {
    message: `Müvekkilin e-posta adresi kayıtlı değil; masraf e-postası gönderilmedi. ${NOT_RESENT}`,
    requiredInfo: ['Müvekkilin e-posta adresi'],
    taskTitle: TITLE_NOT_SENT,
  },
  CLIENT_INACTIVE: {
    message: `Müvekkil pasif; masraf e-postası gönderilmedi. Göndermek için önce müvekkili etkinleştirin. ${CLIENT_REACTIVATION_UNAVAILABLE} ${NOT_RESENT}`,
    requiredInfo: ['Müvekkilin yeniden etkinleştirilmesi'],
    taskTitle: TITLE_NOT_SENT,
  },
  SMTP_NOT_CONFIGURED: {
    message: `Büronun e-posta gönderim (SMTP) ayarları yapılmamış; masraf e-postası gönderilmedi. ${NOT_RESENT}`,
    requiredInfo: ['Büro Ayarları → SMTP ayarları'],
    taskTitle: TITLE_NOT_SENT,
  },
  OUTBOUND_DISABLED: {
    message: `Gönderim kapalı: bu kurulumda e-posta gönderimi sistem yöneticisi tarafından kapatılmış. Masraf e-postası gönderilmedi. ${NOT_RESENT}`,
    requiredInfo: ['Sistem yöneticisinin e-posta gönderimini açması'],
    taskTitle: TITLE_NOT_SENT,
  },
  DELIVERY_TEMPORARILY_UNAVAILABLE: {
    message: `E-posta sunucusuna ulaşılamadı ya da sunucu zamanında yanıt vermedi; masraf e-postası gönderilmedi. Lütfen birkaç dakika sonra tekrar deneyin. ${NOT_RESENT}`,
    requiredInfo: ['Büro SMTP ayarlarının ve e-posta sunucusuna erişimin doğruluğu'],
    taskTitle: TITLE_NOT_SENT,
  },
  PRE_SEND_CHECK_INCOMPLETE: {
    message: `Gönderim öncesi son denetim tamamlanamadı; masraf e-postası gönderilmedi. Lütfen birkaç dakika sonra tekrar deneyin. ${NOT_RESENT}`,
    requiredInfo: [],
    taskTitle: TITLE_NOT_SENT,
  },
  DELIVERY_REJECTED: {
    message: `E-posta sunucusu iletiyi reddetti; masraf e-postası gönderilmedi. ${NOT_RESENT}`,
    requiredInfo: ['Müvekkilin e-posta adresinin ve büro SMTP ayarlarının doğruluğu'],
    taskTitle: TITLE_NOT_SENT,
  },
  DELIVERY_UNCERTAIN: {
    message: `E-posta sunucusundan yanıt alınamadı; masraf e-postasının gönderildiği doğrulanamadı. ${NOT_RESENT}`,
    requiredInfo: ['Büro SMTP ayarlarının ve e-posta sunucusuna erişimin doğruluğu'],
    taskTitle: TITLE_NOT_CONFIRMED,
  },
  DELIVERY_NOT_CONFIRMED: {
    message: `Masraf e-postasının gönderildiği doğrulanamadı. ${NOT_RESENT}`,
    requiredInfo: [],
    taskTitle: TITLE_NOT_CONFIRMED,
  },
  OPENING_REQUEST_NOT_CREATED: {
    message: 'Açılış masraf talebi oluşturulamadı; masraf e-postası gönderilmedi.',
    requiredInfo: [],
    taskTitle: TITLE_NOT_SENT,
  },
  SENDER_NOT_ON_CASE_TEAM: {
    message: `Dosyayı açan kişi dosyanın ekibinde olmadığı için masraf e-postası gönderilmedi; masraf talebini müvekkile yalnız dosya ekibindeki kişi gönderebilir. ${NOT_RESENT}`,
    requiredInfo: ['Dosyayı açan kişinin dosya ekibine eklenmesi ya da ekipteki bir avukatın masraf talebini dosyanın Finans bölümünden göndermesi'],
    taskTitle: TITLE_NOT_SENT,
  },
  SEND_ERROR: {
    message: `Masraf e-postası gönderilirken beklenmeyen bir hata oluştu; e-posta gönderilmedi. ${NOT_RESENT}`,
    requiredInfo: [],
    taskTitle: TITLE_NOT_SENT,
  },
};

/** Fail-closed kapıların denetim kaydındaki sonuç kodu → neden. */
const GATE_OUTCOME_REASONS: Record<string, OpeningExpenseEmailReasonCode> = {
  'client-inactive': 'CLIENT_INACTIVE',
  'default-account-missing': 'PAYMENT_ACCOUNT_MISSING',
  'default-account-ambiguous': 'PAYMENT_ACCOUNT_AMBIGUOUS',
  'iban-missing-fail-closed': 'PAYMENT_IBAN_MISSING',
  'account-holder-missing': 'PAYMENT_ACCOUNT_HOLDER_MISSING',
  'items-missing': 'REQUEST_ITEMS_INVALID',
  'non-positive-amount': 'REQUEST_ITEMS_INVALID',
  'package-request': 'PACKAGE_REQUEST_SEND_DISABLED',
};

const isDispatchFailureReason = (value: unknown): value is ExpenseEmailDispatchFailureReason =>
  typeof value === 'string' && (EXPENSE_EMAIL_DISPATCH_FAILURE_REASONS as readonly string[]).includes(value);

/**
 * `EMAIL_FAILED` denetim kaydının ayrıntısından neden kodu. Tanınmayan ya da eski (nedensiz) kayıt tahmin edilmez:
 * `DELIVERY_NOT_CONFIRMED` döner.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ExpenseRequestService.getOpeningExpenseAutomationStatus() → GET /expense-requests/case/:caseId/opening-status
 * - ExpenseRequestService.recordOpeningExpenseEmailNotSent() → CaseService.create() (POST /cases)
 * </remarks>
 */
export function openingExpenseEmailReasonOfAuditDetails(details: unknown): OpeningExpenseEmailReasonCode {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return 'DELIVERY_NOT_CONFIRMED';
  const { outcome, reason } = details as { outcome?: unknown; reason?: unknown };
  if (typeof outcome === 'string' && GATE_OUTCOME_REASONS[outcome]) return GATE_OUTCOME_REASONS[outcome];
  if (outcome === 'delivery-not-confirmed' && isDispatchFailureReason(reason)) return reason;
  return 'DELIVERY_NOT_CONFIRMED';
}

/**
 * <remarks>
 * Çağrıldığı yerler:
 * - ExpenseRequestService.getOpeningExpenseAutomationStatus(), ExpenseRequestService.recordOpeningExpenseEmailNotSent()
 * - CaseService.create() → görev / neden okunamadığında genel sonuç
 * </remarks>
 */
export function describeOpeningExpenseEmailFailure(reasonCode: OpeningExpenseEmailReasonCode): OpeningExpenseEmailFailure {
  return { reasonCode, ...FAILURES[reasonCode] };
}

/**
 * <remarks>
 * Çağrıldığı yerler:
 * - CaseService.create() → POST /cases yanıtındaki `openingExpenseRequest` alanı (yalnız e-posta istenmiş ve gönderilememişse)
 * </remarks>
 */
export function buildOpeningExpenseEmailNotSentOutcome(failure: OpeningExpenseEmailFailure): OpeningExpenseEmailNotSentOutcome {
  return {
    status: 'EMAIL_NOT_SENT',
    reasonCode: failure.reasonCode,
    message: failure.message,
    requiredInfo: failure.requiredInfo,
    expenseEmailRequested: true,
    expenseEmailSent: false,
  };
}

/**
 * <remarks>
 * Çağrıldığı yerler:
 * - CaseService.create() → e-posta denemesi OPENING_EXPENSE_EMAIL_WAIT_MS içinde sonuçlanmadıysa
 * </remarks>
 */
export function buildOpeningExpenseEmailResultPendingOutcome(): OpeningExpenseEmailResultPendingOutcome {
  return {
    status: 'EMAIL_RESULT_PENDING',
    reasonCode: 'RESULT_PENDING',
    message:
      'Masraf e-postasının sonucu henüz belli değil. Gönderilemezse dosya sayfasındaki Hesap Özeti panelinde ve Görevler sayfasında bildirilir.',
    requiredInfo: [],
    expenseEmailRequested: true,
    expenseEmailSent: false,
  };
}

/**
 * <remarks>
 * Çağrıldığı yerler:
 * - ExpenseRequestService.getOpeningExpenseAutomationStatus() → GET /expense-requests/case/:caseId/opening-status
 * </remarks>
 */
export function buildOpeningExpenseEmailNotSentStatus(failure: OpeningExpenseEmailFailure, attemptedAt: Date): OpeningExpenseEmailNotSentStatus {
  return {
    status: 'NOT_SENT',
    reasonCode: failure.reasonCode,
    message: failure.message,
    requiredInfo: failure.requiredInfo,
    attemptedAt: attemptedAt.toISOString(),
  };
}

/**
 * Masraf talebi penceresinden ("Oluştur ve Gönder" / "Yeniden Dene") istenen e-posta denemesinin sonucu.
 * Mevcut sonuç sözleşmesi (`status` + `reasonCode` + `message` + `requiredInfo`) AYNEN kullanılır; başarı için yalnız şu iki
 * alan eklenir: sağlayıcı (SMTP sunucusu) KABULÜ ile alıcıya TESLİM ayrı ifade edilir — teslim bilgisi bu sistemde bilinmez
 * (SMTP teslim makbuzu yok), bu yüzden başarıda `deliveryConfirmed` her zaman false'tur.
 */
export interface ExpenseEmailAcceptedOutcome {
  readonly status: 'EMAIL_ACCEPTED';
  readonly deliveryConfirmed: false;
  readonly message: string;
}

/**
 * Değişmemiş içerikle yinelenen gönderim / hatırlatma, ÖNCEDEN gönderilmiş kayda denk geldi (F07 R03 PR-3, §3.6): bu
 * çağrıda e-posta GÖNDERİLMEDİ. Çağrı hata değildir (önceki gönderimin kalıcı kanıtı var), ama YENİ kabul de değildir:
 * `status` "kabul edildi" demez ve metin "Yeniden gönderilmedi" ile başlar.
 */
export interface ExpenseEmailNotResentOutcome {
  readonly status: 'EMAIL_ALREADY_SENT';
  readonly resent: false;
  readonly deliveryConfirmed: false;
  readonly message: string;
}

/**
 * <remarks>
 * Çağrıldığı yerler:
 * - ExpenseRequestService.sendExpenseEmailWithOutcome() → POST /expense-requests/:id/send-email (kayıtlı gönderime denk gelen çağrı)
 * - ExpenseNotificationService.sendReminder() → POST /expense-requests/:id/send-reminder (kayıtlı hatırlatmaya denk gelen çağrı)
 * </remarks>
 */
export function buildExpenseEmailNotResentOutcome(): ExpenseEmailNotResentOutcome {
  return {
    status: 'EMAIL_ALREADY_SENT',
    resent: false,
    deliveryConfirmed: false,
    message:
      'Yeniden gönderilmedi. Bu içerik daha önce e-posta gönderim sunucusuna iletilmişti; yeni e-posta gönderilmedi. Alıcıya teslim edildiği doğrulanmaz.',
  };
}

/** Sonucu belirsiz denemeler: gönderilmiş olabilir; başarı sayılmaz ve mükerrer e-posta riski yüzünden tekrar gönderilmez. */
export const EXPENSE_EMAIL_UNCERTAIN_REASON_CODES = ['DELIVERY_UNCERTAIN', 'DELIVERY_NOT_CONFIRMED'] as const;

/**
 * Aynı talep üzerinden yeniden denemenin sonuç değiştirmeyeceği nedenler: belirsiz sonuçlar + talebin kalemleri e-posta için geçersiz
 * (kalem satırı yok / tutar <= 0 — talep oluşunca düzeltilemez; yeniden deneme her seferinde aynı reddi üretir) + hazır paket talebi.
 */
export const EXPENSE_EMAIL_NOT_RETRYABLE_REASON_CODES = [...EXPENSE_EMAIL_UNCERTAIN_REASON_CODES, 'REQUEST_ITEMS_INVALID', 'PACKAGE_REQUEST_SEND_DISABLED'] as const;

export interface ExpenseEmailNotSentResult extends OpeningExpenseEmailFailureOutcomeFields {
  readonly success: false;
  readonly status: 'EMAIL_NOT_SENT';
  /** Aynı talep üzerinden yeniden denenebilir mi (kesin başarısızlık). Belirsiz sonuçta false. */
  readonly retryable: boolean;
}

interface OpeningExpenseEmailFailureOutcomeFields {
  readonly reasonCode: OpeningExpenseEmailReasonCode;
  readonly message: string;
  readonly requiredInfo: readonly string[];
}

/**
 * <remarks>
 * Çağrıldığı yerler:
 * - ExpenseRequestService.sendExpenseEmailWithOutcome() → POST /expense-requests/:id/send-email (başarı)
 * - ExpenseNotificationService.sendReminder() → POST /expense-requests/:id/send-reminder (yeni gönderim)
 * </remarks>
 */
export function buildExpenseEmailAcceptedOutcome(): ExpenseEmailAcceptedOutcome {
  return {
    status: 'EMAIL_ACCEPTED',
    deliveryConfirmed: false,
    message: 'E-posta gönderim sunucusu tarafından kabul edildi. Alıcıya teslim edildiği doğrulanmaz.',
  };
}

/**
 * <remarks>
 * Çağrıldığı yerler:
 * - ExpenseRequestService.sendExpenseEmailWithOutcome() → POST /expense-requests/:id/send-email (başarısızlık)
 * - ExpenseNotificationService.sendReminder() → POST /expense-requests/:id/send-reminder (gönderilemeyen hatırlatma)
 * </remarks>
 */
export function buildExpenseEmailNotSentResult(failure: OpeningExpenseEmailFailure): ExpenseEmailNotSentResult {
  return {
    success: false,
    status: 'EMAIL_NOT_SENT',
    reasonCode: failure.reasonCode,
    message: failure.message,
    requiredInfo: failure.requiredInfo,
    retryable: !(EXPENSE_EMAIL_NOT_RETRYABLE_REASON_CODES as readonly string[]).includes(failure.reasonCode),
  };
}
