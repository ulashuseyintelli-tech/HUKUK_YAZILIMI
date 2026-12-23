import type { clientEmailRecipient } from '../client-notification/client-email-recipient';

/** Ret nedeni: istenen ya da talepte saklı alıcı adresi müvekkil kartında kayıtlı değil (F08 K3). */
export const RECIPIENT_NOT_REGISTERED = 'CLIENT_INFO_REQUEST_RECIPIENT_NOT_REGISTERED';

/**
 * F08 K3 (B): bilgi talebi yalnız müvekkilin KAYITLI adresine gider. Kayıtlı adres = müvekkil kartının e-posta satırları ve
 * müvekkilin kendi e-posta alanı (varsayılan alıcıyı seçen `clientEmailRecipient` ile aynı kaynak). Karşılaştırma baştaki /
 * sondaki boşluğa ve harf büyüklüğüne duyarsızdır; eşleşirse adresin KARTTAKİ yazımı döner, eşleşmezse `null`.
 *
 * @remarks Çağrıldığı yerler (ikisi de sağlayıcı çağrısından önce, müvekkil satırı aynı işlemde okunduktan sonra):
 * ClientInfoRequestService.createRequestInTransaction(), ClientInfoRequestService.sendReminderUnchecked().
 */
export function registeredInfoRequestRecipient(
  client: Parameters<typeof clientEmailRecipient>[0],
  requested: string,
): string | null {
  const wanted = requested.trim().toLowerCase();
  if (!wanted) return null;
  const registered = [...(client.contacts ?? []).filter(row => row.type === 'EMAIL').map(row => row.value), client.email ?? ''];
  return registered.map(value => value.trim()).find(value => value.toLowerCase() === wanted) ?? null;
}
