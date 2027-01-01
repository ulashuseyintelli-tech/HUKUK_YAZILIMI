// Modül grafiği pdf-poppler'a uzanır; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));
// Gerçek gönderim yolu açılamaz: taşıyıcı sahtedir, çağrı sayılır.
const sendMail = jest.fn();
jest.mock('nodemailer', () => ({ createTransport: jest.fn(() => ({ sendMail, close: jest.fn() })) }));

import { describeAdvanceDb, Row, useAdvanceLimitWorld } from '../../case-balance/__tests__/client-advance-limit.fixture';
import { createWorldUser } from '../../expense-request/__tests__/expense-remaining-world.fixture';
import { defaultMessageTemplateRows } from '../../message-template/message-template-defaults';
import { OfficeService } from '../../office/office.service';

/**
 * S34 (A) + soru 15 (A) — müvekkil onayı iletisi (talep ve sonuç) mali iletidir: avukat olmayan kişi gönderince yalnız hazırlanır, dosyanın
 * sorumlu avukatının onayını bekler; kimin gönderdiğinden bağımsız dosya numarası, işlem adı ve tutar yazmaz.
 * Gerçek HTTP + tek kullanımlık PostgreSQL; kayıtlar sentetik, gönderici sahtedir.
 */
describeAdvanceDb('S34 (A) — müvekkil onayı iletisi avukat onayı ister', () => {
  jest.setTimeout(300_000);
  const t = useAdvanceLimitWorld('admin');
  const savedOutbound = process.env.OUTBOUND_MESSAGING_DISABLED;
  let smtp: jest.SpyInstance;
  let clerk: string;
  let fileNumber: string;

  beforeEach(async () => {
    delete process.env.OUTBOUND_MESSAGING_DISABLED;
    sendMail.mockReset();
    sendMail.mockResolvedValue({ messageId: 'sentetik' });
    smtp = jest.spyOn(t.app.get(OfficeService, { strict: false }), 'getFullSmtpSettings').mockResolvedValue({
      smtpHost: 'smtp.local.test', smtpPort: 587, smtpSecure: false, smtpUser: 's', smtpPass: 'p', smtpFromName: 'S', smtpFromEmail: 's@local.test',
    } as never);
    const { tenantId, caseId } = t.w;
    await t.db.office.deleteMany({ where: { tenantId } });
    const { id: officeId } = await t.db.office.create({ data: { tenantId, name: 'Sentetik Kayıtlı Büro', phone: '0000' } });
    await t.db.messageTemplate.createMany({ data: defaultMessageTemplateRows(tenantId) });
    // Büroda bugün kayıtlı olan eski metin: dosya numarası ve (etikette) tutar taşır.
    for (const code of ['APPROVAL_REQUEST', 'APPROVAL_RESULT']) {
      await t.db.messageTemplate.updateMany({ where: { tenantId, code }, data: { subject: '{{caseFileNumber}} - Onay', body: 'Sayın {{clientName}}, {{executionFileNumber}} sayılı dosyada: {{subjectLabel}} {{officeName}}' } });
    }
    await t.db.client.update({ where: { id: t.a }, data: { email: 'birinci@local.test', displayName: 'Birinci Alacakli' } });
    await t.db.caseLawyer.updateMany({ where: { caseId }, data: { isResponsible: true } });
    fileNumber = (await t.db.case.update({ where: { id: caseId }, data: { executionFileNumber: '2026/98765' } })).fileNumber;
    clerk = await createWorldUser(t.db, t.w, 'sekreter', 'USER');
    await t.grantFinance(clerk);
    const { id: staffMemberId } = await t.db.staffMember.create({ data: { tenantId, officeId, userId: clerk, firstName: 'Sentetik', lastName: 'Personel', staffType: 'OFIS_KATIBI' } });
    await t.db.caseStaff.create({ data: { caseId, staffMemberId, roleOnCase: 'SEKRETER', canView: true } });
  });
  afterEach(() => smtp.mockRestore());
  afterAll(() => {
    if (savedOutbound === undefined) delete process.env.OUTBOUND_MESSAGING_DISABLED;
    else process.env.OUTBOUND_MESSAGING_DISABLED = savedOutbound;
  });

  const held = async (actor = t.w.adminId): Promise<Row[]> => (await t.http.get(actor, `/cases/${t.w.caseId}/held-client-messages`)).body.messages;
  const approve = (message: Row, actor = t.w.adminId) =>
    t.http.post(actor, `/cases/${t.w.caseId}/held-client-messages/${message.id}/send`, { confirmed: true, contentHash: message.contentHash });
  const request = async (actor: string) => {
    const made = await t.http.post(actor, `/client-approvals/case/${t.w.caseId}`, { clientId: t.a, subjectType: 'EXPENSE_REQUEST', subjectId: t.w.expenseRequestId });
    expect([made.status, made.body.subjectLabel]).toEqual([201, expect.stringMatching(/^Masraf talebi #.*\(\d/)]);
    return made.body as Row;
  };
  /** Dosya numarası, icra dosya numarası, işlem etiketi ve tutar hiçbir iletide yazmaz. */
  const clean = (text: string, approval: Row) => {
    for (const trace of [fileNumber, '2026/98765', approval.subjectLabel, 'Masraf talebi', '{{']) expect(text).not.toContain(trace);
    expect(text).not.toMatch(/\d/);
  };

  it('avukat olmayan personelin gönderdiği onay talebi gitmez; sorumlu avukatın onayıyla bir kez, tutarsız metinle gider', async () => {
    const approval = await request(clerk);
    const sent = await t.http.post(clerk, `/client-approvals/${approval.id}/send`, {});
    expect([sent.status, sent.body.status]).toEqual([201, 'SENT']);
    expect(sendMail).not.toHaveBeenCalled();
    expect((await t.http.post(t.w.adminId, '/client-notifications/process-queued', { limit: 50 })).body).toMatchObject({ sent: 0 });
    const row = await t.db.clientNotification.findFirstOrThrow({ where: { tenantId: t.w.tenantId, type: 'CLIENT_APPROVAL' } });
    expect([row.status, row.sentById]).toEqual(['QUEUED', clerk]);
    clean(`${row.subject} ${row.body} ${JSON.stringify((row.metadata as Row).tokens)}`, approval);

    const [message, ...others] = await held();
    expect([others, message]).toEqual([[], expect.objectContaining({ id: row.id, clientId: t.a, state: 'READY', subject: 'Onayınız Gerekiyor' })]);
    clean(message.body, approval);
    expect((await approve((await held(clerk))[0], clerk)).status).toBe(403);
    expect(sendMail).not.toHaveBeenCalled();
    expect((await approve(message)).status).toBe(201);
    expect((await approve(message)).body.code).toBe('HELD_MESSAGE_ALREADY_SENT');
    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(sendMail.mock.calls[0][0]).toMatchObject({ to: 'birinci@local.test', subject: 'Onayınız Gerekiyor' });
    clean(String(sendMail.mock.calls[0][0].html ?? sendMail.mock.calls[0][0].text), approval);
    expect(await held()).toEqual([]);
  });

  it.each([['rütbesi stajyer', { lawyerRank: 'INTERN' }], ['türü stajyer', { role: 'INTERN' }]])('avukat kartlı stajyerin (%s) gönderdiği onay talebi de bekler; dosyada sorumlu yazılsa da kendisi onaylayamaz, avukat onaylar', async (_ad, kind) => {
    const { tenantId, caseId } = t.w;
    const intern = await createWorldUser(t.db, t.w, 'stajyer', 'ADMIN');
    await t.grantFinance(intern);
    const { id: lawyerId } = await t.db.lawyer.create({ data: { tenantId, userId: intern, name: 'Sentetik', surname: 'Stajyer', canApproveOfficeActions: true, ...kind } as never });
    await t.db.caseLawyer.updateMany({ where: { caseId }, data: { isResponsible: false } });
    await t.db.caseLawyer.create({ data: { caseId, lawyerId, isResponsible: true } });
    const approval = await request(intern);
    expect((await t.http.post(intern, `/client-approvals/${approval.id}/send`, {})).status).toBe(201);
    expect(sendMail).not.toHaveBeenCalled();
    const [message] = await held();
    expect(message).toMatchObject({ clientId: t.a, state: 'READY', subject: 'Onayınız Gerekiyor' });
    expect((await t.http.get(intern, `/cases/${caseId}/held-client-messages`)).body.canSend).toBe(false);
    const refused = await approve(message, intern);
    expect([refused.status, refused.body.code, sendMail.mock.calls.length]).toEqual([403, 'HELD_MESSAGE_NOT_RESPONSIBLE', 0]);
    await t.db.caseLawyer.deleteMany({ where: { caseId, lawyerId } });
    await t.db.caseLawyer.updateMany({ where: { caseId }, data: { isResponsible: true } });
    expect((await approve(message)).status).toBe(201);
    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  it('avukat olmayan personelin yazdığı onay sonucu da bekler; kararın kendisi ve tutar iletide yazmaz', async () => {
    const approval = await request(clerk);
    await t.http.post(t.w.adminId, `/client-approvals/${approval.id}/send`, {});
    sendMail.mockClear();
    const decided = await t.http.post(clerk, `/client-approvals/${approval.id}/decision`, { decision: 'APPROVE' });
    expect([decided.status, decided.body.status]).toEqual([201, 'APPROVED']);
    expect(sendMail).not.toHaveBeenCalled();
    const [message] = await held();
    expect(message.subject).toBe('Onay Kararınız Kaydedildi');
    clean(message.body, approval);
  });

  it.each([
    ['iptal', 'cancel', {}, 'CANCELLED', []],
    ['süre dolumu', 'expire', {}, 'EXPIRED', []],
    ['ret kararı', 'decision', { decision: 'REJECT' }, 'REJECTED', ['Onay Kararınız Kaydedildi']],
    ['onay kararı', 'decision', { decision: 'APPROVE' }, 'APPROVED', ['Onay Kararınız Kaydedildi']],
  ])('%s sonrası bekleyen "Onayınız Gerekiyor" iletisi düşer ve gönderilemez', async (_name, path, body, status, left) => {
    const approval = await request(clerk);
    await t.http.post(clerk, `/client-approvals/${approval.id}/send`, {});
    const [message] = await held();
    expect(message.subject).toBe('Onayınız Gerekiyor');
    const closed = await t.http.post(clerk, `/client-approvals/${approval.id}/${path}`, body);
    expect([closed.status, closed.body.status]).toEqual([201, status]);
    const refused = await approve(message); // önceden açılmış ekrandaki düğme
    expect([refused.status, refused.body.code, sendMail.mock.calls.length]).toEqual([409, 'HELD_MESSAGE_REQUEST_CLOSED', 0]);
    expect((await held()).map((row) => row.subject)).toEqual(left);
    expect((await t.db.clientNotification.findUniqueOrThrow({ where: { id: message.id } })).status).toBe('CANCELLED');
    // Genel yeniden gönderim de geri çekilmiş satırı canlandırmaz.
    await t.http.post(t.w.adminId, '/client-notifications/resend', {
      clientId: t.a, caseId: t.w.caseId, templateCode: 'APPROVAL_REQUEST', type: 'CLIENT_APPROVAL', refType: 'ClientApprovalRequest', refId: approval.id, force: true, tokens: { clientName: 'B', officeName: 'B' },
    });
    expect(sendMail).not.toHaveBeenCalled();
    if (!left.length) return;
    expect((await approve((await held())[0])).status).toBe(201);
    expect(sendMail.mock.calls.map(([mail]) => mail.subject)).toEqual(left);
  });

  it('kuraldan önce iptal edilmiş talebin kuyrukta kalmış iletisi de listelenmez ve gönderilmez', async () => {
    const approval = await request(clerk);
    await t.http.post(clerk, `/client-approvals/${approval.id}/send`, {});
    const [message] = await held();
    await t.db.clientApprovalRequest.update({ where: { id: approval.id }, data: { status: 'CANCELLED' } });
    expect(await held()).toEqual([]);
    const refused = await approve(message);
    expect([refused.status, refused.body.code, sendMail.mock.calls.length]).toEqual([409, 'HELD_MESSAGE_REQUEST_CLOSED', 0]);
  });

  it('iptal ile gönderim aynı anda gelirse sonuç tutarlıdır: ya ileti gitmiştir ya geri çekilmiştir', async () => {
    const approval = await request(clerk);
    await t.http.post(clerk, `/client-approvals/${approval.id}/send`, {});
    const [message] = await held();
    const [sent, cancelled] = await Promise.all([approve(message), t.http.post(clerk, `/client-approvals/${approval.id}/cancel`, {})]);
    expect(cancelled.status).toBe(201);
    const row = await t.db.clientNotification.findUniqueOrThrow({ where: { id: message.id } });
    expect([[201, 1, 'SENT'], [409, 0, 'CANCELLED']]).toContainEqual([sent.status, sendMail.mock.calls.length, row.status]);
  });

  it('avukatın kendi gönderdiği onay talebi hemen gider; büroda kayıtlı eski metin yerine tutarsız metin kullanılır', async () => {
    const approval = await request(t.w.adminId);
    expect((await t.http.post(t.w.adminId, `/client-approvals/${approval.id}/send`, {})).status).toBe(201);
    expect(sendMail).toHaveBeenCalledTimes(1);
    const mail = sendMail.mock.calls[0][0];
    expect(mail.subject).toBe('Onayınız Gerekiyor');
    clean(`${mail.subject} ${String(mail.html ?? mail.text).replace(/<[^>]*>/g, ' ').replace(/&#?\w+;/g, '')}`, approval);
    expect(await held()).toEqual([]);
  });
});
