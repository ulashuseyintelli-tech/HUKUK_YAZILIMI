/**
 * Büronun müvekkil portal hesabı AÇMA / YENİDEN AÇMA formlarının ortak kuralları (saf; ağ / DOM yok).
 *
 * FINAL-R01 B06-a2: büro LİSTE okuması (`GET /clients`) e-postayı MASKELİ verir (satırın `email` ve
 * `portalUser.email` alanları; ör. "sy****@alan"). Müvekkil AYRINTI okuması (`GET /clients/:id`) portal hesabı
 * e-postasını maskelemez; ayrıntıdan beslenen sekmedeki denetim ikinci savunmadır. Maskeli gösterim bir okuma
 * projeksiyonudur; portal hesabının giriş adresi olamaz. Form maskeli değerle önden dolmaz ve maske kalıbı taşıyan
 * değeri göndermez. Sunucu aynı kuralı ayrıca uygular
 * (`PortalService.createPortalUser` → `CLIENT_MASKED_VALUE_REJECTED`); buradaki denetim ilk savunmadır.
 *
 * FINAL-R01 B06-c (KI-101): ilk portal şifresi (ve yeniden açmada verilen şifre) için asgari uzunluk sunucudaki tek
 * tanımla AYNIDIR (`apps/api/src/modules/portal/dto/portal-password.dto.ts` › `PORTAL_PASSWORD_MIN_LENGTH` = 8).
 * Personel (büro kullanıcısı) parolası ayrı kuraldır (`lib/password-policy.ts`, en az 6) ve bundan ETKİLENMEZ.
 *
 * @remarks Çağıranlar: `settings/clients/page.tsx` › `PortalAccessModal`, `components/client/client-portal-tab.tsx`.
 */
import { hasClientMaskPattern } from '@/lib/client-wizard-edit';

/** Büronun belirlediği portal şifresi için asgari uzunluk — sunucudaki portal kuralıyla aynı. */
export const PORTAL_ACCESS_PASSWORD_MIN_LENGTH = 8;

/** Kısa şifre iletisi (sunucunun iletisiyle aynı metin; sonda nokta yok). */
export const PORTAL_ACCESS_PASSWORD_MIN_LENGTH_MESSAGE = `Şifre en az ${PORTAL_ACCESS_PASSWORD_MIN_LENGTH} karakter olmalıdır`;

/** Şifre alanı ipucu. */
export const PORTAL_ACCESS_PASSWORD_PLACEHOLDER = `En az ${PORTAL_ACCESS_PASSWORD_MIN_LENGTH} karakter`;

/** Maskeli e-posta gönderilmek istendiğinde gösterilen ileti (değer taşımaz). */
export const PORTAL_MASKED_EMAIL_MESSAGE =
  'E-posta maskeli (yıldızlı) görünüyor; portal hesabına yazılamaz. E-posta adresinin tamamını yazın.';

/** Sunucunun maske kuralıyla aynı: üç ya da daha çok ardışık yıldız. */
export function isMaskedPortalEmail(value: unknown): boolean {
  return hasClientMaskPattern(value);
}

/** Formun e-posta alanı için başlangıç değeri: maskeli (ya da metin olmayan) değer alanı doldurmaz. */
export function portalAccessEmailSeed(value: unknown): string {
  return typeof value === 'string' && !isMaskedPortalEmail(value) ? value : '';
}
