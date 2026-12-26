// Modül grafiği pdf-poppler'a uzanır; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));
// Gerçek gönderim yolu açılamaz: taşıyıcı sahtedir, çağrı sayılır.
const sendMail = jest.fn();
jest.mock('nodemailer', () => ({ createTransport: jest.fn(() => ({ sendMail, close: jest.fn() })) }));

import { randomUUID } from 'node:crypto';
import { NotificationDispatcherService } from '../../client-notification/notification-dispatcher.service';
import { describeAdvanceDb, useAdvanceLimitWorld } from './client-advance-limit.fixture';

/**
 * R06b S12 — gerçekleşen masraf bildiriminin alıcısı, masrafın deftere yazılan (seçilen ve dosyaya bağlı) müvekkilidir. Ortak dosyada
 * bildirim hazırlanır ama kendiliğinden gönderilmez. Pasif ya da e-posta adresi olmayan müvekkile bildirim hazırlanmaz, nedeni döner;
 * masraf her durumda yazılır. Gerçek HTTP + tek kullanımlık PostgreSQL; kayıtlar sentetiktir, e-posta gönderilmez.
 */
describeAdvanceDb('S12 — gerçekleşen masraf bildiriminin alıcısı', () => {
  jest.setTimeout(300_000);
  const t = useAdvanceLimitWorld();
  let dispatch: jest.SpyInstance;

  beforeEach(() => {
    sendMail.mockReset();
    dispatch = jest.spyOn(t.app.get(NotificationDispatcherService, { strict: false }), 'dispatchQueuedIntent');
  });
  afterEach(() => dispatch.mockRestore());

  const email = (id: string, value: string) => t.db.client.update({ where: { id }, data: { email: value, displayName: value.split('@')[0] } });
  const notifications = () => t.db.clientNotification.findMany({ where: { tenantId: t.w.tenantId }, select: { id: true, clientId: true, caseId: true, status: true, metadata: true } });

  it('ortak dosya: yalnız seçilen müvekkile hazırlanır, kendiliğinden gönderilmez; yeniden gönderim ikinci bildirim açmaz', async () => {
    await t.opening(1000, 200);
    await email(t.a, 'a@local.test');
    await email(t.b, 'b@local.test');
    const key = randomUUID();
    const res = await t.write('expense-actual', t.b, 50, { key });
    expect([res.status, res.body.notification]).toEqual([201, { outcome: 'PREPARED_NOT_SENT', notificationId: expect.any(String) }]);
    const again = await t.write('expense-actual', t.b, 50, { key });
    expect(again.body.notification).toEqual({ outcome: 'ALREADY_POSTED_NO_NEW_INTENT' });
    const rows = await notifications();
    expect(rows.map(({ clientId, caseId, status }) => [clientId, caseId, status])).toEqual([[t.b, t.w.caseId, 'QUEUED']]);
    expect(JSON.stringify(rows[0].metadata)).toContain('"clientName":"b"');
    expect(dispatch).not.toHaveBeenCalled();
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('dosyadan ayrılmış müvekkilin izi kalan dosyada da kendiliğinden gönderilmez', async () => {
    await t.opening(1000, 200);
    await email(t.a, 'a@local.test');
    await t.db.caseClient.delete({ where: { id: t.linkB } });
    const res = await t.write('expense-actual', t.a, 50);
    expect([res.status, res.body.notification.outcome]).toEqual([201, 'PREPARED_NOT_SENT']);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('pasif ya da adressiz müvekkil: masraf yazılır, bildirim hazırlanmaz, nedeni döner', async () => {
    await t.opening(1000, 200);
    const none = await t.write('expense-actual', t.b, 10);
    expect([none.status, none.body.notification]).toEqual([201, { outcome: 'NOT_PREPARED', reason: 'RECIPIENT_MISSING' }]);
    await t.db.client.update({ where: { id: t.b }, data: { email: 'b@local.test', isActive: false } });
    const passive = await t.write('expense-actual', t.b, 10);
    expect([passive.status, passive.body.notification]).toEqual([201, { outcome: 'NOT_PREPARED', reason: 'CLIENT_INACTIVE' }]);
    expect(await notifications()).toEqual([]);
    expect(await t.fileBalance()).toBe(1180);
  });

  it('tek müvekkilli dosyada bugünkü gibi gönderim denenir', async () => {
    await t.credit(undefined, 500);
    await email(t.a, 'a@local.test');
    const res = await t.write('expense-actual', undefined, 50);
    expect([res.status, res.body.notification.outcome]).toEqual([201, 'QUEUED_AND_DISPATCHED']);
    expect((await notifications()).map((row) => row.clientId)).toEqual([t.a]);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('dosyaya bağlı olmayan müvekkil alıcı olamaz: kayıt da bildirim de yok', async () => {
    await t.opening(1000, 200);
    const stranger = (await t.db.client.create({ data: { tenantId: t.w.tenantId, type: 'INDIVIDUAL', firstName: 'Synthetic', lastName: 'Bagsiz', email: 'c@local.test' } })).id;
    const res = await t.write('expense-actual', stranger, 50);
    expect([res.status, res.body.code]).toEqual([400, 'ADVANCE_CLIENT_INVALID']);
    expect(await notifications()).toEqual([]);
  });
});
