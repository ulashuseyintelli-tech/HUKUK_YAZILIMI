import { describe, expect, it } from 'vitest';
import { describeClientInfoRequestSendFailure } from '../address-discovery';

/** FINAL-R03 Z-23 / F08 K3 — bilgi talebi yalnız kartta kayıtlı adrese gider: kayıtlı adres yokken "adres yazarak gönderin" denmez. */
describe('Bilgi talebi gönderim hatası — kayıtlı adres kuralı', () => {
  it('kayıtlı adres yoksa neden ve çözüm söylenir; yeniden gönderim önerilmez', () => {
    expect(describeClientInfoRequestSendFailure({ status: 400, body: { reasonCode: 'CLIENT_INFO_REQUEST_NO_RECIPIENT', message: 'Müvekkilin e-posta adresi bulunamadı' } })).toEqual({
      kind: 'other',
      allowRetry: false,
      text: 'Müvekkil kartında kayıtlı e-posta adresi yok; hiçbir e-posta gönderilmedi. Önce müvekkil kartına e-posta adresi ekleyin.',
    });
  });

  it('yazılan adres kayıtlı değilse sunucunun çözüm söyleyen iletisi gösterilir; yeniden gönderim önerilmez', () => {
    const message = 'Bu e-posta adresi müvekkil kartında kayıtlı değil; bilgi talebi gönderilmedi. Önce adresi müvekkil kartına ekleyin ya da kayıtlı bir adres yazın.';
    expect(describeClientInfoRequestSendFailure({ status: 400, body: { reasonCode: 'CLIENT_INFO_REQUEST_RECIPIENT_NOT_REGISTERED', message } }))
      .toEqual({ kind: 'other', allowRetry: false, text: message });
  });
});
