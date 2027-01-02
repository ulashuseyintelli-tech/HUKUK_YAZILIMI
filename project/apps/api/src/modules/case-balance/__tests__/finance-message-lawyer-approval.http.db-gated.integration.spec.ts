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
import { amountTraces, createWorldUser } from '../../expense-request/__tests__/expense-remaining-world.fixture';
import { defaultMessageTemplateRows } from '../../message-template/message-template-defaults';
import { OfficeService } from '../../office/office.service';
import { describeAdvanceDb, Row, useAdvanceLimitWorld } from './client-advance-limit.fixture';

/**
 * S34 (A) — mali ileti TEK müvekkilli dosyada da avukat onayı olmadan çıkmaz: gerçekleşen masraf ve ödeme bildirimi hazırlanır, dosyanın
 * sorumlu avukatı önizleyip onaylayınca gider. Kuyruk işleme, genel yeniden gönderim ve elle gönderim bu kapıyı dolaşamaz.
 * Gerçek HTTP + tek kullanımlık PostgreSQL; mali izin kuralı AÇIK, kayıtlar sentetik, gönderici sahtedir.
 */
describeAdvanceDb('S34 (A) — tek müvekkilli dosyada mali ileti avukat onayı bekler', () => {
  jest.setTimeout(300_000);
  const t = useAdvanceLimitWorld('admin');
  const savedOutbound = process.env.OUTBOUND_MESSAGING_DISABLED;
  let smtp: jest.SpyInstance;

  beforeEach(async () => {
    delete process.env.OUTBOUND_MESSAGING_DISABLED;
    sendMail.mockReset();
    sendMail.mockResolvedValue({ messageId: 'sentetik' });
    smtp = jest.spyOn(t.app.get(OfficeService, { strict: false }), 'getFullSmtpSettings').mockResolvedValue({
      smtpHost: 'smtp.local.test', smtpPort: 587, smtpSecure: false, smtpUser: 's', smtpPass: 'p', smtpFromName: 'S', smtpFromEmail: 's@local.test',
    } as never);
    await t.db.office.deleteMany({ where: { tenantId: t.w.tenantId } });
    await t.db.office.create({ data: { tenantId: t.w.tenantId, name: 'Sentetik Kayıtlı Büro', phone: '0000' } });
    await t.db.messageTemplate.createMany({ data: defaultMessageTemplateRows(t.w.tenantId) });
    await t.db.client.update({ where: { id: t.a }, data: { email: 'birinci@local.test', displayName: 'Birinci Alacakli' } });
    await t.db.caseLawyer.updateMany({ where: { caseId: t.w.caseId }, data: { isResponsible: true } });
  });
  afterEach(() => smtp.mockRestore());
  afterAll(() => {
    if (savedOutbound === undefined) delete process.env.OUTBOUND_MESSAGING_DISABLED;
    else process.env.OUTBOUND_MESSAGING_DISABLED = savedOutbound;
  });

  const list = async (): Promise<Row[]> => (await t.http.get(t.w.adminId, `/cases/${t.w.caseId}/held-client-messages`)).body.messages;
  const approve = (message: Row, actor = t.w.adminId) =>
    t.http.post(actor, `/cases/${t.w.caseId}/held-client-messages/${message.id}/send`, { confirmed: true, contentHash: message.contentHash });
  const drain = () => t.http.post(t.w.adminId, '/client-notifications/process-queued', { limit: 50 });

  it('gerçekleşen masraf: ileti hazırlanır, kendiliğinden ve kuyruk işlemeyle gitmez; sorumlu avukatın onayıyla bir kez gider', async () => {
    await t.credit(t.a, 1777.43);
    const written = await t.write('expense-actual', undefined, 777.43);
    expect([written.status, written.body.notification]).toEqual([201, { outcome: 'PREPARED_NOT_SENT', notificationId: expect.any(String) }]);
    expect((await drain()).body).toMatchObject({ sent: 0 });
    expect(sendMail).not.toHaveBeenCalled();
    const [message] = await list();
    expect(message).toMatchObject({ clientId: t.a, state: 'READY', subject: 'Masraf Bilgilendirmesi' });
    expect((await approve(message)).status).toBe(201);
    expect((await approve(message)).body.code).toBe('HELD_MESSAGE_ALREADY_SENT');
    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  it('kuraldan önce kuyrukta kalmış işaretsiz masraf bildirimi de kuyruk işlemeyle gitmez, onay listesinde görünür', async () => {
    const row = await t.db.clientNotification.create({ data: {
      tenantId: t.w.tenantId, clientId: t.a, caseId: t.w.caseId, channel: 'EMAIL', type: 'MASRAF_GERCEKLESEN', subject: 'kuyrukta', body: 'kuyrukta',
      status: 'QUEUED', sentById: t.w.adminId, dedupeKey: `EXPENSE_ACTUAL_POSTED:BalanceLedger:${randomUUID()}:1`,
      metadata: { intent: 'EMAIL_TEMPLATE', templateCode: 'EXPENSE_ACTUAL_POSTED', tokens: { clientName: 'Birinci', officeName: 'B' } },
    } });
    expect((await drain()).body).toEqual({ processed: 0, sent: 0, failed: 0, skipped: 0 });
    expect([sendMail.mock.calls.length, (await t.db.clientNotification.findUniqueOrThrow({ where: { id: row.id } })).status]).toEqual([0, 'QUEUED']);
    expect((await list()).map((message) => message.id)).toEqual([row.id]);
  });

  it('ödeme bildirimi: her ödeme için bir ileti hazırlanır, onaysız gitmez; metinde tutar ve dosya numarası yoktur', async () => {
    await t.payA(333.31);
    await t.payA(222.17);
    expect(sendMail).not.toHaveBeenCalled();
    expect((await drain()).body).toMatchObject({ sent: 0 });
    const messages = await list();
    expect(messages.map((message) => [message.clientId, message.state, message.subject])).toEqual([
      [t.a, 'READY', 'Ödeme Bilgilendirmesi'], [t.a, 'READY', 'Ödeme Bilgilendirmesi'],
    ]);
    for (const amount of ['333.31', '222.17']) expect(amountTraces(messages, amount)).toEqual([]);
    expect(sendMail).not.toHaveBeenCalled();
    expect((await approve(messages[0])).status).toBe(201);
    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(sendMail.mock.calls[0][0]).toMatchObject({ to: 'birinci@local.test', subject: 'Ödeme Bilgilendirmesi' });
    expect((await list()).map((message) => message.id)).toEqual([messages[1].id]);
  });

  it('genel yeniden gönderim masraf ve ödeme bildirimini açamaz; ileti yalnız onay listesinden gider', async () => {
    for (const [templateCode, type] of [['EXPENSE_ACTUAL_POSTED', 'MASRAF_GERCEKLESEN'], ['PAYMENT_RECEIVED', 'PAYMENT_INFO'], ['PAYMENT_RECEIVED', 'GENEL_BILGILENDIRME']]) {
      const res = await t.http.post(t.w.adminId, '/client-notifications/resend', {
        clientId: t.a, caseId: t.w.caseId, templateCode, type, refType: 'ExpensePayment', refId: randomUUID(), tokens: { clientName: 'B', officeName: 'B' },
      });
      expect([templateCode, type, res.status, res.body.code]).toEqual([templateCode, type, 403, 'FINANCE_MESSAGE_APPROVAL_REQUIRED']);
    }
    expect([sendMail.mock.calls.length, await t.db.clientNotification.count({ where: { tenantId: t.w.tenantId } })]).toEqual([0, 0]);
  });

  it('elle gönderim: mali türdeki ileti yalnız avukatça gönderilir; avukat olmayan yönetici mali olmayan iletiyi göndermeyi sürdürür', async () => {
    const clerk = await createWorldUser(t.db, t.w, 'yonetici', 'ADMIN');
    await t.grantFinance(clerk);
    const { id: officeId } = await t.db.office.findFirstOrThrow({ where: { tenantId: t.w.tenantId } });
    const { id: staffMemberId } = await t.db.staffMember.create({ data: { tenantId: t.w.tenantId, officeId, userId: clerk, firstName: 'Sentetik', lastName: 'Personel', staffType: 'OFIS_KATIBI' } });
    await t.db.caseStaff.create({ data: { caseId: t.w.caseId, staffMemberId, roleOnCase: 'YAZI_ISLERI', canView: true } });
    const body = (type: string) => ({ clientId: t.a, type, subject: 'Sentetik konu', body: 'Sentetik metin' });
    const refused = await t.http.post(clerk, '/client-notifications/send-email', body('HATIRLATMA'));
    expect([refused.status, refused.body.code]).toEqual([403, 'FINANCE_MESSAGE_LAWYER_REQUIRED']);
    const template = await t.db.messageTemplate.findFirstOrThrow({ where: { tenantId: t.w.tenantId, code: 'PAYMENT_RECEIVED' } });
    const disguised = await t.http.post(clerk, '/client-notifications/send-email', { ...body('GENEL_BILGILENDIRME'), templateId: template.id });
    expect([disguised.status, disguised.body.code]).toEqual([403, 'FINANCE_MESSAGE_LAWYER_REQUIRED']);
    expect(sendMail).not.toHaveBeenCalled();
    expect((await t.http.post(clerk, '/client-notifications/send-email', body('GENEL_BILGILENDIRME'))).status).toBe(201);
    expect((await t.http.post(t.w.adminId, '/client-notifications/send-email', body('HATIRLATMA'))).status).toBe(201);
    expect(sendMail).toHaveBeenCalledTimes(2);
  });
});
