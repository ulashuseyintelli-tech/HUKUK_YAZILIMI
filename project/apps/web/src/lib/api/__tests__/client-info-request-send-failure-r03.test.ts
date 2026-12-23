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

/** FINAL-R03 Y-62 — gönderilemeyen talepte sunucunun iletisi ekrana çıkar (metinler Z1 sunucusunun ürettikleridir). */
describe('Bilgi talebi gönderilemedi — sunucunun iletisi', () => {
  const failed = (body: Record<string, unknown> = {}) =>
    describeClientInfoRequestSendFailure({ status: 503, body: { reasonCode: 'CLIENT_INFO_REQUEST_EMAIL_FAILED', ...body } });
  const BASE = 'Bilgi talebi e-postası gönderilemedi; talep kaydı oluşturulmadı.';
  const FIX = 'Alıcı adresini kontrol edip yeniden gönderebilirsiniz.';
  const LINK = 'Bu girişim için üretilen form bağlantısı iptal edildi.';

  it('geçici arıza: "birkaç dakika sonra tekrar deneyin" görünür, adres suçlanmaz, bağlantı cümlesi yinelenmez', () => {
    const message = `${BASE} Lütfen birkaç dakika sonra tekrar deneyin. ${LINK}`;
    expect(failed({ message, intakeLinkRevoked: true })).toEqual({ kind: 'failed', allowRetry: true, text: message });
  });

  it('kalıcı ret ya da eski sunucu (ne yapılacağını söylemeyen ileti): adres denetimi önerisi kalır', () => {
    expect(failed({ message: BASE })).toEqual({ kind: 'failed', allowRetry: true, text: `${BASE} ${FIX}` });
    expect(failed({ message: `${BASE} ${LINK}`, intakeLinkRevoked: true }).text).toBe(`${BASE} ${LINK} ${FIX}`);
  });

  it('gönderim kapalı ya da ayar eksik: sunucunun nedeni yazılır, yeniden gönderim önerilmez', () => {
    const message = `${BASE} Gönderim kapalı: bu kurulumda e-posta ve SMS gönderimi sistem yöneticisi tarafından kapatılmış.`;
    expect(failed({ message, emailProviderUnavailable: true })).toEqual({ kind: 'failed', allowRetry: false, text: message });
    const old = 'Bilgi talebi e-postası gönderilemedi: e-posta sağlayıcısı yapılandırılmamış. Talep kaydı oluşturulmadı.';
    expect(failed({ message: old, emailProviderUnavailable: true }).text).toBe(`${old} Sistem yöneticisine bildirin.`);
  });

  it.each([undefined, '   ', ['a'], { x: 1 }])('sunucu iletisi %s ise bugünkü metin yazılır', (message) => {
    expect(failed({ message, intakeLinkRevoked: true }).text).toBe(`E-posta gönderilemedi; talep kaydı oluşturulmadı. ${FIX} ${LINK}`);
    expect(failed({ message, emailProviderUnavailable: true }).text).toContain('bu ortamda yapılandırılmamış');
  });

  it('sonucu belirsiz gönderimde sunucu metni ne derse desin yeniden gönderme uyarısı korunur', () => {
    const result = describeClientInfoRequestSendFailure({ status: 503, body: { reasonCode: 'CLIENT_INFO_REQUEST_EMAIL_INDETERMINATE', message: 'tekrar deneyin' } });
    expect(result).toMatchObject({ kind: 'indeterminate', allowRetry: false });
    expect(result.text).toContain('alıcıyla teyit edin');
  });
});
