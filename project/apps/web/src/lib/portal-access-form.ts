/**
 * Büronun müvekkil portal hesabı AÇMA / YENİDEN AÇMA formlarının ortak kuralları (saf; ağ / DOM yok).
 *
 * FINAL-R01 B06-a2: büro okuma yanıtları e-postayı MASKELİ verir (liste satırı `email`, müvekkil detayı
 * `portalUser.email`; ör. "sy****@alan"). Maskeli gösterim bir okuma projeksiyonudur; portal hesabının giriş adresi
 * olamaz. Form o değerle önden dolmaz ve maske kalıbı taşıyan değeri göndermez. Sunucu aynı kuralı ayrıca uygular
 * (`PortalService.createPortalUser` → `CLIENT_MASKED_VALUE_REJECTED`); buradaki denetim ilk savunmadır.
 *
 * @remarks Çağıranlar: `settings/clients/page.tsx` › `PortalAccessModal`, `components/client/client-portal-tab.tsx`.
 */
import { hasClientMaskPattern } from '@/lib/client-wizard-edit';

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
