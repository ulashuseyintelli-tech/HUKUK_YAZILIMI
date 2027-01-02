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
import { scopeFlag } from '../../../../test/p3-scope-world';
import { CASE_EXPENSE_TOTALS_HIDDEN_NOTICE } from '../../client-settlement/expense-visibility';
import { ClientNotificationHistoryAccessService } from '../../client-notification/client-notification-history-access.service';
import { NotificationDispatcherService } from '../../client-notification/notification-dispatcher.service';
import { defaultMessageTemplateRows } from '../../message-template/message-template-defaults';
import { OfficeService } from '../../office/office.service';
import { EXPENSE_VIEW_SCOPE_FLAG } from '../../expense-request/expense-view-scope';
import { describeAdvanceDb, useAdvanceLimitWorld } from './client-advance-limit.fixture';

/**
 * R06b S12 — gerçekleşen masraf bildiriminin alıcısı, masrafın deftere yazılan (seçilen ve dosyaya bağlı) müvekkilidir. Ortak dosyada
 * da tek müvekkilli dosyada da (S34-A) bildirim hazırlanır ama kendiliğinden gönderilmez. Pasif ya da e-posta adresi olmayan müvekkile bildirim hazırlanmaz, nedeni döner;
 * masraf her durumda yazılır. Gerçek HTTP + tek kullanımlık PostgreSQL; kayıtlar sentetiktir, e-posta gönderilmez.
 */
describeAdvanceDb('S12 — gerçekleşen masraf bildiriminin alıcısı', () => {
  jest.setTimeout(300_000);
  const t = useAdvanceLimitWorld('approval');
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

  it('kuyruk kurtarma ucu ortak dosyanın hazırlanmış bildirimini göndermez; gönderilmeden kalmış, kuraldan önceki işaretsiz bildirimi de (S34-A) göndermez', async () => {
    sendMail.mockResolvedValue({ messageId: 'sentetik', accepted: ['a@local.test'] });
    const smtp = jest.spyOn(t.app.get(OfficeService, { strict: false }), 'getFullSmtpSettings').mockResolvedValue({
      smtpHost: 'smtp.local.test', smtpPort: 587, smtpSecure: false, smtpUser: 's', smtpPass: 'p', smtpFromName: 'S', smtpFromEmail: 's@local.test',
    } as never);
    try {
      await t.db.messageTemplate.createMany({ data: defaultMessageTemplateRows(t.w.tenantId) });
      await t.db.office.updateMany({ where: { tenantId: t.w.tenantId }, data: { phone: '0000' } });
      await t.credit(undefined, 1000);
      await email(t.a, 'a@local.test');
      const drain = (limit?: number) => t.http.post(t.w.adminId, '/client-notifications/process-queued', limit ? { limit } : {});

      await t.addB();
      await t.credit(t.b, 200);
      await email(t.b, 'b@local.test');
      const prepared = await t.write('expense-actual', t.b, 50);
      expect(prepared.body.notification.outcome).toBe('PREPARED_NOT_SENT');
      const drained = await drain();
      expect([drained.status, drained.body]).toEqual([201, { processed: 0, sent: 0, failed: 0, skipped: 0 }]);
      expect(sendMail).not.toHaveBeenCalled();
      expect((await notifications()).map((row) => row.status)).toEqual(['QUEUED']);

      // Kuraldan önce yazılmış işaretsiz bildirim kuyrukta kalmış: o da sorumlu avukatın onayını bekler.
      const [{ metadata }] = await notifications();
      const { manualSendOnly: _held, ...usual } = metadata as Record<string, never>;
      const orphan = await t.db.clientNotification.create({
        data: { tenantId: t.w.tenantId, clientId: t.a, caseId: t.w.caseId, channel: 'EMAIL', type: 'MASRAF_GERCEKLESEN', subject: 'S', body: 'S', status: 'QUEUED', sentById: t.w.adminId, metadata: usual, dedupeKey: `EXPENSE_ACTUAL_POSTED:BalanceLedger:${randomUUID()}:1` },
      });
      expect((await drain(1)).body).toEqual({ processed: 0, sent: 0, failed: 0, skipped: 0 });
      expect(sendMail).not.toHaveBeenCalled();
      expect(Object.fromEntries((await notifications()).map((row) => [row.id, row.status]))).toEqual({ [prepared.body.notification.notificationId]: 'QUEUED', [orphan.id]: 'QUEUED' });
    } finally {
      smtp.mockRestore();
      await t.db.messageTemplate.deleteMany({ where: { tenantId: t.w.tenantId } });
    }
  });

  it('bildirim geçmişi: dosyanın masraflarını göremeyen yönetici durumu ve tarihi görür, tutar ile açıklama yerine nedeni alır; görebilen kişi aynen görür', async () => {
    const flag = scopeFlag(EXPENSE_VIEW_SCOPE_FLAG);
    flag.off();
    try {
      await t.opening(1000, 200);
      await email(t.b, 'b@local.test');
      const blind = await t.restrictedPartner();
      expect((await t.write('expense-actual', t.b, 137.43, { body: { description: 'Sentetik 137,43 TL harç' } })).status).toBe(201);
      const [{ id }] = await notifications();
      // Gönderilmiş bildirimin gövdesi ve konusu şablondan doldurulmuştur.
      await t.db.clientNotification.update({ where: { id }, data: { status: 'SENT', sentAt: new Date(), subject: 'Masraf 137,43 TL', body: 'Tutar: 137,43 TL' } });
      const history = (actor: string, target = `case/${t.w.caseId}`) => t.http.get(actor, `/client-notifications/${target}`);
      const before = await history(blind);
      expect(JSON.stringify(before.body)).toMatch(/137[.,]43/); // olumlu kontrol: kural kapalıyken arama tutarı bulur

      flag.on();
      expect((await t.http.get(blind, `/cases/${t.w.caseId}/balance/expense-actual-summary`)).status).toBe(403);
      for (const target of [`case/${t.w.caseId}`, `client/${t.b}`]) {
        const res = await history(blind, target);
        expect([res.status, res.body.length]).toEqual([200, 1]);
        expect(JSON.stringify(res.body)).not.toMatch(/137[.,]43/);
        expect(res.body[0]).toMatchObject({ id, status: 'SENT', type: 'MASRAF_GERCEKLESEN', createdAt: before.body[0].createdAt, sentAt: before.body[0].sentAt, body: CASE_EXPENSE_TOTALS_HIDDEN_NOTICE });
      }
      // Müvekkil zaman çizelgesi (konu satırı): yönetici, müvekkilin başka bir dosyasının avukatıdır.
      const lawyer = await t.db.lawyer.findFirstOrThrow({ where: { userId: blind } });
      await t.db.case.create({
        data: { tenantId: t.w.tenantId, type: 'GENERAL_EXECUTION', fileNumber: `OTEKI-${t.w.suffix}`, caseClients: { create: { clientId: t.b, role: 'ALACAKLI' } }, lawyers: { create: { lawyerId: lawyer.id } } },
      });
      const timeline = await t.app.get(ClientNotificationHistoryAccessService, { strict: false }).readForTimeline(t.w.tenantId, blind, t.b, { limit: 5 });
      expect([timeline.length, /137[.,]43/.test(JSON.stringify(timeline))]).toEqual([1, false]);
      // Dosyanın avukatı masrafları görür: yanıt bayrak kapalıyken alınanla aynıdır.
      const seen = await history(t.w.adminId);
      expect([seen.status, seen.body]).toEqual([200, before.body]);
      expect(seen.body[0].metadata.tokens.amount).toBe('137,43');
    } finally {
      flag.restore();
    }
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

  it('S34 (A): tek müvekkilli dosyada da bildirim hazırlanır, gönderim denenmez', async () => {
    await t.credit(undefined, 500);
    await email(t.a, 'a@local.test');
    const res = await t.write('expense-actual', undefined, 50);
    expect([res.status, res.body.notification.outcome]).toEqual([201, 'PREPARED_NOT_SENT']);
    expect((await notifications()).map((row) => row.clientId)).toEqual([t.a]);
    expect(dispatch).not.toHaveBeenCalled();
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('dosyaya bağlı olmayan müvekkil alıcı olamaz: kayıt da bildirim de yok', async () => {
    await t.opening(1000, 200);
    const stranger = (await t.db.client.create({ data: { tenantId: t.w.tenantId, type: 'INDIVIDUAL', firstName: 'Synthetic', lastName: 'Bagsiz', email: 'c@local.test' } })).id;
    const res = await t.write('expense-actual', stranger, 50);
    expect([res.status, res.body.code]).toEqual([400, 'ADVANCE_CLIENT_INVALID']);
    expect(await notifications()).toEqual([]);
  });
});
