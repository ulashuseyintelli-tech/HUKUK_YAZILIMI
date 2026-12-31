// Modül grafiği pdf-poppler'a uzanır; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));
// Gerçek gönderim yolu açılamaz: taşıyıcı sahtedir, çağrı sayılır.
const sendMail = jest.fn();
jest.mock('nodemailer', () => ({ createTransport: jest.fn(() => ({ sendMail, close: jest.fn() })) }));

import { describeAdvanceDb, useAdvanceLimitWorld } from '../../case-balance/__tests__/client-advance-limit.fixture';
import { createWorldUser } from '../../expense-request/__tests__/expense-remaining-world.fixture';
import { OfficeService } from '../../office/office.service';

/**
 * S34 (A) — türü mali olmayan (serbest) ileti ve toplu e-posta, metni para ya da mali işlem anlatıyorsa yine avukat ister. Ret alıcı,
 * gönderici ayarı ve kayıt okunmadan gelir; hiçbir alıcıya kısmî gönderim olmaz. Mali olmayan metin eskisi gibi gider.
 */
describeAdvanceDb('S34 (A) — mali metinli serbest ileti avukat ister', () => {
  jest.setTimeout(300_000);
  const t = useAdvanceLimitWorld('admin');
  const savedOutbound = process.env.OUTBOUND_MESSAGING_DISABLED;
  let smtp: jest.SpyInstance;
  let clerk: string;

  beforeEach(async () => {
    delete process.env.OUTBOUND_MESSAGING_DISABLED;
    sendMail.mockReset();
    sendMail.mockResolvedValue({ messageId: 'sentetik' });
    smtp = jest.spyOn(t.app.get(OfficeService, { strict: false }), 'getFullSmtpSettings').mockResolvedValue({
      smtpHost: 'smtp.local.test', smtpPort: 587, smtpSecure: false, smtpUser: 's', smtpPass: 'p', smtpFromName: 'S', smtpFromEmail: 's@local.test',
    } as never);
    await t.db.client.update({ where: { id: t.a }, data: { email: 'birinci@local.test', phone: '05550000000', displayName: 'Birinci Alacakli' } });
    clerk = await createWorldUser(t.db, t.w, 'yonetici', 'ADMIN');
    await t.grantFinance(clerk);
    const office = await t.db.office.findFirst({ where: { tenantId: t.w.tenantId } }) ?? await t.db.office.create({ data: { tenantId: t.w.tenantId, name: 'Sentetik Büro' } });
    const { id: staffMemberId } = await t.db.staffMember.create({ data: { tenantId: t.w.tenantId, officeId: office.id, userId: clerk, firstName: 'Sentetik', lastName: 'Personel', staffType: 'OFIS_KATIBI' } });
    await t.db.caseStaff.create({ data: { caseId: t.w.caseId, staffMemberId, roleOnCase: 'YAZI_ISLERI', canView: true } });
  });
  afterEach(() => smtp.mockRestore());
  afterAll(() => {
    if (savedOutbound === undefined) delete process.env.OUTBOUND_MESSAGING_DISABLED;
    else process.env.OUTBOUND_MESSAGING_DISABLED = savedOutbound;
  });

  const MONEY = 'Tahsil edilen 5.000,00 TL hesabınıza aktarılacaktır.';
  const PLAIN = 'Duruşma günü belli oldu; belgeleri büromuza getirebilirsiniz.';
  const single = (actor: string, type: string, body: string, subject = 'Bilgi') => t.http.post(actor, '/client-notifications/send-email', { clientId: t.a, type, subject, body });
  const bulk = (actor: string, message: string, subject = 'Bilgi') => t.http.post(actor, '/client-notifications/bulk-email', { recipients: [t.a], type: 'clients', subject, message });
  const REFUSED = [403, 'FINANCE_MESSAGE_LAWYER_REQUIRED'];
  const written = () => t.db.clientNotification.count({ where: { tenantId: t.w.tenantId } });

  it('avukat olmayan yönetici: tekli e-posta, SMS ve toplu e-posta mali metinle gitmez, kayıt da yazılmaz', async () => {
    for (const type of ['DIGER', 'GENEL_BILGILENDIRME', 'RAPOR']) {
      const res = await single(clerk, type, MONEY);
      expect([type, res.status, res.body.code]).toEqual([type, ...REFUSED]);
    }
    const subjectOnly = await single(clerk, 'DIGER', PLAIN, 'Masraf bakiyeniz');
    expect([subjectOnly.status, subjectOnly.body.code]).toEqual(REFUSED);
    const sms = await t.http.post(clerk, '/client-notifications/send-sms', { clientId: t.a, type: 'DIGER', body: MONEY });
    expect([sms.status, sms.body.code]).toEqual(REFUSED);
    for (const res of [await bulk(clerk, MONEY), await bulk(clerk, PLAIN, 'Avans hatırlatması')]) expect([res.status, res.body.code]).toEqual(REFUSED);
    const resend = await t.http.post(clerk, '/client-notifications/resend', {
      clientId: t.a, caseId: t.w.caseId, templateCode: 'CASE_OPENED', type: 'CLIENT_INFO', refType: 'Case', refId: t.w.caseId, tokens: { clientName: 'B', debtorName: MONEY },
    });
    expect([resend.status, resend.body.code]).toEqual(REFUSED);
    expect([sendMail.mock.calls.length, await written()]).toEqual([0, 0]);
  });

  it('mali olmayan metin avukat olmayan yöneticiden, mali metin avukattan gitmeyi sürdürür', async () => {
    expect((await single(clerk, 'DIGER', PLAIN)).status).toBe(201);
    expect((await bulk(clerk, PLAIN)).status).toBe(201);
    expect((await single(t.w.adminId, 'DIGER', MONEY)).status).toBe(201);
    expect((await bulk(t.w.adminId, MONEY)).status).toBe(201);
    expect(sendMail).toHaveBeenCalledTimes(4);
  });
});
