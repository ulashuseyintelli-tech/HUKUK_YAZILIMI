/**
 * K-EK-23 — dış gönderimin TEK anahtarı.
 *
 * `OUTBOUND_MESSAGING_DISABLED` ortam değişkeni bütün e-posta ve SMS çıkışını kapatır. Boş, `0`, `false`, `no` ve `off`
 * dışındaki HER değer "kapalı" sayılır: yanlış yazılmış bir değer gönderimi açık bırakmaz. Değer önbelleğe alınmaz.
 *
 * Bağlantı testleri (SMTP `verify`, SMS bakiye sorgusu) ileti göndermez ve bu anahtardan etkilenmez.
 *
 * <remarks>
 * Çağrıldığı yerler (dışarı çıkış yapan dört dosyanın tamamı; `outbound-messaging-switch.spec.ts` yenisini yakalar):
 * - EmailProviderService.send(), SmsProviderService.send()
 * - ClientNotificationService.sendEmail() / sendSms() / sendBulkEmail(); getNotificationOverview() (durum bilgisi)
 * - TenantNotifier.sendEmail() / sendSms()
 * </remarks>
 */
export function isOutboundMessagingDisabled(): boolean {
  const value = (process.env.OUTBOUND_MESSAGING_DISABLED ?? '').trim().toLowerCase();
  return !['', '0', 'false', 'no', 'off'].includes(value);
}

/** Canlı kip: bu kipte test (mock) taşıyıcısının "kabul edildi" yanıtı hiçbir zaman üretilmez. */
export function isLiveMode(): boolean {
  return process.env.NODE_ENV === 'production';
}

/** Kapalı anahtarın kullanıcıya dönen yüzü: ileti kesin gönderilmedi; gönderim açılmadan yeniden denemek sonuç vermez. */
export const OUTBOUND_MESSAGING_DISABLED = {
  code: 'OUTBOUND_MESSAGING_DISABLED',
  message: 'Gönderim kapalı: bu kurulumda e-posta ve SMS gönderimi sistem yöneticisi tarafından kapatılmış. İleti gönderilmedi; gönderim açıldıktan sonra yeniden deneyin.',
  retryable: false,
} as const;

/** Kapalı anahtar yüzünden FAILED kapanan bildirim satırına yazılan neden kodu. */
export const OUTBOUND_DISABLED_REASON = 'outbound-disabled';

export const EMAIL_PROVIDER_NOT_CONFIGURED = {
  code: 'EMAIL_PROVIDER_NOT_CONFIGURED',
  message: 'E-posta gönderilmedi: bu kurulumda sistem e-postası ayarlı değil. Sistem yöneticisi e-posta sağlayıcısı ayarlarını tamamlamalıdır.',
} as const;

export const SMS_PROVIDER_NOT_CONFIGURED = {
  code: 'SMS_PROVIDER_NOT_CONFIGURED',
  message: 'SMS gönderilmedi: bu kurulumda sistem SMS sağlayıcısı ayarlı değil. Sistem yöneticisi SMS sağlayıcısı ayarlarını tamamlamalıdır.',
} as const;

/**
 * Kurulum düzeyindeki sağlayıcıların (EmailProviderService, SmsProviderService) sağlayıcıya dokunmadan verdiği ret; yoksa null.
 * Anahtar her kipte geçerlidir; eksik ayar yalnız canlı kipte ret sebebidir (geliştirme ve testte test taşıyıcısı sürer).
 */
export function refusedBeforeProvider<T extends { code: string; message: string }>(
  missingSettings: readonly string[],
  notConfigured: T,
): T | typeof OUTBOUND_MESSAGING_DISABLED | null {
  if (isOutboundMessagingDisabled()) return OUTBOUND_MESSAGING_DISABLED;
  return isLiveMode() && missingSettings.length > 0 ? notConfigured : null;
}

type SettingReader = (key: string) => string | undefined;

const EMAIL_PROVIDER_SETTINGS: ReadonlyMap<string, readonly string[]> = new Map([
  ['smtp', ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS']],
  ['sendgrid', ['SENDGRID_API_KEY']],
  ['ses', ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY']],
]);

/**
 * Sistem e-postası (davet, parola sıfırlama, bilgi talebi, mali bildirim) için eksik ayarların ADLARI; boşsa yapılandırılmıştır.
 * Gerçek sağlayıcı adlarından biri değilse (boş, `mock`, yanlış yazım) eksik olan `EMAIL_PROVIDER`'ın kendisidir. Ayar
 * DEĞERLERİ hiçbir yerde döndürülmez ve günlüğe yazılmaz.
 */
export function missingEmailProviderSettings(read: SettingReader): string[] {
  const required = EMAIL_PROVIDER_SETTINGS.get(read('EMAIL_PROVIDER') ?? '');
  return required ? required.filter((key) => !read(key)) : ['EMAIL_PROVIDER'];
}

const SMS_PROVIDERS: ReadonlySet<string> = new Set(['netgsm', 'iletimerkezi', 'twilio']);

/** Sistem SMS sağlayıcısı için eksik ayarların ADLARI; boşsa yapılandırılmıştır. */
export function missingSmsProviderSettings(read: SettingReader): string[] {
  return SMS_PROVIDERS.has(read('SMS_PROVIDER') ?? '')
    ? ['SMS_API_KEY', 'SMS_API_SECRET'].filter((key) => !read(key))
    : ['SMS_PROVIDER'];
}
