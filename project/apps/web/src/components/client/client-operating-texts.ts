import type { ClientActionCatalogItem, ClientActionKey, ClientOperatingSnapshot } from '@/lib/api';

/**
 * F09 Y-36 — operasyon panelinin okunur Türkçe metinleri. Sunucu, sinyali ve işlemi anahtarla bildirir; metnini teknik ya da
 * İngilizce yazar. Burada yalnız metin karşılığı vardır: hangi sinyalin / işlemin geleceğine ve açık olup olmadığına sunucu
 * karar verir. Tanınmayan anahtarda sunucunun metni gösterilir (client-right-panel-turkish-y36.spec.tsx listeyi kilitler).
 */
type Signal = ClientOperatingSnapshot['signals'][number];
interface SignalText { label: string; description?: string }

const FIELD_LABELS: Record<string, string> = { phone: 'telefon', email: 'e-posta' };

const missingContactText = (missingFields: readonly string[]): SignalText => {
  const fields = missingFields.map((field) => FIELD_LABELS[field] ?? 'diğer iletişim bilgisi');
  return {
    label: 'İletişim bilgileri eksik',
    description: fields.length > 0 ? `Eksik bilgi: ${[...new Set(fields)].join(', ')}.` : 'Müvekkil kartındaki iletişim bilgilerini tamamlayın.',
  };
};

const SIGNAL_TEXTS: Record<string, SignalText> = {
  'contact.follow_up_overdue': { label: 'İletişim takibi gecikti', description: 'Eksik bilgiyi tamamlamak için açılan en az bir görevin süresi geçti.' },
  'poa.missing_or_inactive': { label: 'Geçerli vekâlet yok', description: 'Bu müvekkil için geçerli bir vekâletname kayıtlı değil.' },
  'poa.expiring': { label: 'Vekâletin süresi dolmak üzere', description: 'Süresi en yakın vekâletname 30 gün içinde sona eriyor.' },
  'poa.reminder_sent': { label: 'Vekâlet hatırlatması gönderildi', description: 'Bu bitiş tarihi için hatırlatma gönderildi; vekâletin yenilenmesi hâlâ gerekiyor.' },
  'poa.reminder_delivery_pending': { label: 'Vekâlet hatırlatması gönderiliyor', description: 'Bu bitiş tarihi için gönderimi süren bir hatırlatma var.' },
  // Açıklama sunucudandır: yeniden deneme bekleniyor / deneme sınırına ulaşıldı ayrımını o bilir.
  'poa.reminder_delivery_failed': { label: 'Vekâlet hatırlatması gönderilemedi' },
  'intake.pending_review': { label: 'Bilgi formu inceleme bekliyor', description: 'Müvekkilin gönderdiği son bilgi formunun (Intake) incelemesi tamamlanmadı.' },
  'intake.delivery_failed': { label: 'Bilgi formu bağlantısı gönderilemedi', description: 'Son bilgi formu (Intake) bağlantısı müvekkile gönderilemedi; kontrol edin.' },
  'intake.delivery_stuck': { label: 'Bilgi formu bağlantısının gönderimi tamamlanmadı', description: 'Son bilgi formu (Intake) bağlantısının gönderimi beklenen sürede sonuçlanmadı; kontrol edin.' },
  'notification.failed': { label: 'Son bildirim gönderilemedi', description: 'Müvekkile gönderilen son bildirim başarısız oldu.' },
  'notification.template_sent': { label: 'Şablon bildirimi gönderildi', description: 'Son şablon bildirimi gönderildi. Yeniden göndermek için yeni bir gönderim başlatın.' },
  'notification.template_failed': { label: 'Şablon bildirimi gönderilemedi', description: 'Son şablon bildirimi gönderilemedi. Yeni bir gönderim başlatarak yeniden deneyebilirsiniz.' },
  'document.request_sent': { label: 'Belge talebi gönderildi', description: 'Belge talebi gönderildi; belgeler henüz gelmemiş olabilir.' },
  'document.request_pending': { label: 'Belge talebi gönderiliyor', description: 'Bu dosya için gönderimi süren bir belge talebi var.' },
  'document.request_stuck': { label: 'Belge talebinin gönderimi tamamlanmadı', description: 'Son belge talebinin gönderimi beklenen sürede sonuçlanmadı; kontrol edin.' },
  'document.request_failed': { label: 'Belge talebi gönderilemedi', description: 'Son belge talebi gönderilemedi. Yeni bir talep göndererek yeniden deneyebilirsiniz.' },
};

/** Sunucu iki durumu aynı anahtarla, önem derecesiyle ayırır: `info` = sürüyor, `warning` = beklenen süre geçti. */
const templatePendingText = (severity: Signal['severity']): SignalText => severity === 'info'
  ? { label: 'Şablon bildirimi gönderiliyor', description: 'Bu müvekkil için gönderimi süren bir şablon bildirimi var.' }
  : { label: 'Şablon bildiriminin gönderimi tamamlanmadı', description: 'Son şablon bildiriminin gönderimi beklenen sürede sonuçlanmadı; kontrol edin.' };

export function clientSignalText(signal: Signal, missingFields: readonly string[]): { label: string; description: string } {
  const text = signal.key === 'contact.missing_info' ? missingContactText(missingFields)
    : signal.key === 'notification.template_pending' ? templatePendingText(signal.severity)
    : Object.prototype.hasOwnProperty.call(SIGNAL_TEXTS, signal.key) ? SIGNAL_TEXTS[signal.key] : null;
  return { label: text?.label ?? signal.label, description: text?.description ?? signal.description };
}

const ACTION_TEXTS: Record<ClientActionKey, { name: string; description: string }> = {
  'contact.update_missing_info': { name: 'İletişim bilgilerini güncelle', description: 'Müvekkilin kimlik ve iletişim bilgileri ekranını açar.' },
  'case.open_related': { name: 'Bağlı dosyaları aç', description: 'Bu müvekkilin dosyalarını açar.' },
  'activity.view_timeline': { name: 'Aktivite zaman çizelgesini görüntüle', description: 'Müvekkille ilgili işlemlerin tarih sırasını açar.' },
  'intake.link.create': { name: 'Bilgi formu (Intake) bağlantısı oluştur', description: 'Bağlı dosya için müvekkilin dolduracağı bilgi formunun bağlantısını oluşturur.' },
  'intake.link.send': { name: 'Bilgi formu (Intake) bağlantısı gönder', description: 'Var olan bilgi formu bağlantısını müvekkile gönderir.' },
  'poa.reminder.send': { name: 'Vekâlet hatırlatması gönder', description: 'Süresi yaklaşan vekâlet için büro içine hatırlatma gönderir.' },
  'notification.template.send': { name: 'Şablon bildirimi gönder', description: 'Müvekkile hazır bir şablonla e-posta bildirimi gönderir.' },
  'document.request.send': { name: 'Belge talebi gönder', description: 'Müvekkile hazır bir şablonla belge talebi e-postası gönderir.' },
};
const actionText = (key: string) => Object.prototype.hasOwnProperty.call(ACTION_TEXTS, key) ? ACTION_TEXTS[key as ClientActionKey] : null;

/** Sinyalin önerdiği işlemin adı; tanınmayan anahtar ekrana ham yazılmaz. */
export const clientSignalActionName = (key: string): string | null => actionText(key)?.name ?? null;
/** Sunucunun Türkçe adı korunur; yalnız "Intake" geçen iki işlemin adı açılır. */
export const clientActionLabel = (item: ClientActionCatalogItem): string => item.key.startsWith('intake.') ? actionText(item.key)?.name ?? item.label : item.label;
export const clientActionDescription = (item: ClientActionCatalogItem): string => actionText(item.key)?.description ?? item.description;

const DISPATCH_UNAVAILABLE = 'Bildirim gönderimi bu kurulumda hazır değil. Sistem yöneticinize başvurun.';
const EMAIL_MISSING = 'Müvekkilin kayıtlı e-posta adresi yok. Önce iletişim bilgilerine e-posta ekleyin.';
/** Sunucunun teknik yazdığı kapalı nedenleri (durum kodu → metin); diğer nedenler sunucudan gelir. */
const DISABLED_TEXTS: Record<string, string> = {
  DOCUMENT_REQUEST_DISPATCH_CONTRACT_READY: DISPATCH_UNAVAILABLE,
  NOTIFICATION_DISPATCH_CONTRACT_READY: DISPATCH_UNAVAILABLE,
  CLIENT_EMAIL_MISSING: EMAIL_MISSING,
  DOCUMENT_REQUEST_TEMPLATE_MISSING: 'Belge talebi e-posta şablonu etkin değil. Önce şablon tanımlanıp etkinleştirilmeli.',
  TEMPLATE_NOTIFICATION_TEMPLATE_MISSING: 'Bildirim e-posta şablonlarının hepsi etkin değil. Önce eksik şablonlar tanımlanıp etkinleştirilmeli.',
  INTAKE_DISPATCH_CONTRACT_READY: 'Var olan bağlantı buradan gönderilemez. Gerekirse İşlemler sekmesinden yeni bağlantı oluşturun.',
  INTAKE_CASE_SELECTION_REQUIRED: 'Müvekkilin birden çok dosyası var. Bağlantı oluşturmadan önce dosyayı seçin.',
};
const SERVER_DEFAULT_REASON = 'Action is disabled by current client workspace policy.';

export function clientActionDisabledText(item: ClientActionCatalogItem): string {
  const known = item.requiredState && Object.prototype.hasOwnProperty.call(DISABLED_TEXTS, item.requiredState) ? DISABLED_TEXTS[item.requiredState] : null;
  const reason = item.disabledReason === SERVER_DEFAULT_REASON ? null : item.disabledReason;
  return known ?? (reason || 'Bu işlem şu anda kapalı.');
}
