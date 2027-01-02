import { AddressTaskService } from '../address-task.service';

/**
 * Adres talebi ve hatırlatması: WhatsApp bağlantısı yokken "gönderildi" sayılıyor, görev "yanıt bekleniyor" oluyordu.
 * (Bu iki işlemin HTTP ucu yoktur; gerçek servis yöntemi çağrılır.)
 */
const EMAIL = { type: 'EMAIL', value: 'muvekkil@test.invalid', isPrimary: true };
const MOBILE = { type: 'MOBILE', value: '05550000000', isPrimary: true };

describe('Adres talebi — gönderilmeyen kanal gönderilmiş gösterilmez', () => {
  const build = (contacts: unknown[], sendEmail: jest.Mock = jest.fn().mockResolvedValue({ success: true, notificationId: 'ileti-1' })) => {
    const update = jest.fn().mockResolvedValue({});
    const service: AddressTaskService = Object.create(AddressTaskService.prototype);
    Object.assign(service, {
      prisma: { client: { findUnique: async () => ({ id: 'muvekkil', contacts }) }, addressTask: { update } },
      clientNotificationService: { sendEmail },
      logger: { log: () => undefined, warn: () => undefined, error: () => undefined },
    });
    return { update, sendEmail, calls: [
      () => service.sendAddressRequest('buro', 'gorev', 'muvekkil', ['Sentetik Borçlu'], 'D-1'),
      () => service.sendReminder('buro', 'gorev', 'muvekkil', ['Sentetik Borçlu'], 'D-1', 1),
    ] };
  };

  it('yalnız telefon varsa: başarısız, nedeni yazılı; görev değişmez', async () => {
    const { update, sendEmail, calls } = build([MOBILE]);
    for (const call of calls) {
      expect(await call()).toEqual({
        success: false, channelUsed: 'NONE', error: expect.stringContaining('WhatsApp iletisi gönderilmedi'),
        notSent: [{ channel: 'WHATSAPP', reason: expect.stringContaining('bağlantısı kurulu değil') }],
      });
    }
    expect(sendEmail).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('ikisi de varsa: e-posta gider, WhatsApp’ın gitmediği yanıtta görünür; göreve yalnız e-posta yazılır', async () => {
    const { update, calls } = build([EMAIL, MOBILE]);
    for (const call of calls) {
      expect(await call()).toEqual({
        success: true, channelUsed: 'EMAIL', notificationId: 'ileti-1',
        notSent: [{ channel: 'WHATSAPP', reason: expect.stringContaining('bağlantısı kurulu değil') }],
      });
    }
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ channelUsed: 'EMAIL', status: 'WAITING_EXTERNAL' }) }));
  });

  it('yalnız e-posta: davranış aynı, gönderilmeyen kanal yok', async () => {
    for (const call of build([EMAIL]).calls) expect(await call()).toEqual({ success: true, channelUsed: 'EMAIL', notificationId: 'ileti-1', notSent: [] });
  });

  it.each([[{ success: false }], [undefined], [{ success: true }]])('e-posta servisi makbuz vermezse (%j): gönderildi sayılmaz', async (answer) => {
    const { update, calls } = build([EMAIL, MOBILE], jest.fn().mockResolvedValue(answer));
    for (const call of calls) expect(await call()).toMatchObject({ success: false, channelUsed: 'NONE', error: expect.stringContaining('E-posta') });
    expect(update).not.toHaveBeenCalled();
  });

  it('e-posta hatası: neden korunur, görev değişmez', async () => {
    const { update, calls } = build([EMAIL, MOBILE], jest.fn().mockRejectedValue(new Error('sonuç belirsiz')));
    for (const call of calls) expect(await call()).toMatchObject({ success: false, channelUsed: 'NONE', error: 'sonuç belirsiz' });
    expect(update).not.toHaveBeenCalled();
  });

  it('e-posta gitti ama görev yazılamadıysa: iletinin gittiği ve görevin güncellenmediği birlikte söylenir', async () => {
    const { update, calls } = build([EMAIL]);
    update.mockRejectedValue(new Error('yazılamadı'));
    expect(await calls[0]()).toMatchObject({ success: false, channelUsed: 'EMAIL', notificationId: 'ileti-1', error: expect.stringContaining('E-posta gönderildi, görev güncellenemedi') });
  });
});
