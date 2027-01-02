// Modül grafiği pdf-poppler'a uzanır; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));
// Gerçek gönderim yolu açılamaz: taşıyıcı sahtedir, çağrı sayılır.
const sendMail = jest.fn();
jest.mock('nodemailer', () => ({ createTransport: jest.fn(() => ({ sendMail, close: jest.fn() })) }));

import { defaultMessageTemplateRows } from '../../message-template/message-template-defaults';
import { OfficeService } from '../../office/office.service';
import { clientFinanceKey } from '../../work-scope-permission/client-finance-scope';
import { amountTraces } from '../../expense-request/__tests__/expense-remaining-world.fixture';
import { describeAdvanceDb, Row, useAdvanceLimitWorld } from './client-advance-limit.fixture';

/**
 * Owner kararı 27.12.2026, soru 15 (A) — ortak dosyada hazırlanıp bekletilen mali iletiyi sorumlu avukat önizleyip açık onayla, tek tek,
 * masrafın müvekkiline gönderir. Metinde dosya numarası, tutar ve öteki müvekkil yazmaz; imza büronun kayıtlı adıdır.
 * Gerçek HTTP + tek kullanımlık PostgreSQL; mali izin kuralı AÇIK, kayıtlar sentetik, gönderici sahtedir.
 */
describeAdvanceDb('Soru 15 (A) — ortak dosyada mali iletinin tek tek gönderilmesi', () => {
  jest.setTimeout(300_000);
  const t = useAdvanceLimitWorld();
  const savedOutbound = process.env.OUTBOUND_MESSAGING_DISABLED;
  const OFFICE = 'Sentetik Kayıtlı Büro';
  let smtp: jest.SpyInstance;

  beforeEach(async () => {
    delete process.env.OUTBOUND_MESSAGING_DISABLED;
    sendMail.mockReset();
    sendMail.mockResolvedValue({ messageId: 'sentetik' });
    smtp = jest.spyOn(t.app.get(OfficeService, { strict: false }), 'getFullSmtpSettings').mockResolvedValue({
      smtpHost: 'smtp.local.test', smtpPort: 587, smtpSecure: false, smtpUser: 's', smtpPass: 'p', smtpFromName: 'S', smtpFromEmail: 's@local.test',
    } as never);
    await t.db.office.deleteMany({ where: { tenantId: t.w.tenantId } });
    await t.db.office.create({ data: { tenantId: t.w.tenantId, name: OFFICE, phone: '0000' } });
    await t.db.messageTemplate.createMany({ data: defaultMessageTemplateRows(t.w.tenantId) });
    await t.addB();
    await grant(t.w.adminId, t.a, t.b);
    await responsible(t.w.adminId);
    await t.credit(t.a, 1777.43);
    await t.credit(t.b, 1888.54);
    await t.db.client.update({ where: { id: t.a }, data: { email: 'birinci@local.test', displayName: 'Birinci Alacakli' } });
    await t.db.client.update({ where: { id: t.b }, data: { email: 'ikinci@local.test', displayName: 'Ikinci Alacakli' } });
  });
  afterEach(() => smtp.mockRestore());
  afterAll(() => {
    if (savedOutbound === undefined) delete process.env.OUTBOUND_MESSAGING_DISABLED;
    else process.env.OUTBOUND_MESSAGING_DISABLED = savedOutbound;
  });

  async function grant(userId: string, ...clientIds: string[]) {
    for (const clientId of clientIds) await t.grantView(userId, clientFinanceKey(clientId));
  }
  const revoke = (userId: string, clientId: string) =>
    t.db.permissionGrant.deleteMany({ where: { tenantId: t.w.tenantId, subjectUserId: userId, permissionKey: clientFinanceKey(clientId) } });
  const responsible = (userId: string | null) => t.db.$transaction([
    t.db.caseLawyer.updateMany({ where: { caseId: t.w.caseId }, data: { isResponsible: false } }),
    ...(userId ? [t.db.caseLawyer.updateMany({ where: { caseId: t.w.caseId, lawyer: { userId } }, data: { isResponsible: true } })] : []),
  ]);
  const prepare = async (clientId: string, amount: number): Promise<string> => {
    const res = await t.write('expense-actual', clientId, amount, { body: { description: 'Sentetik bilirkişi gideri' } });
    expect([res.status, res.body.notification?.outcome]).toEqual([201, 'PREPARED_NOT_SENT']);
    return res.body.notification.notificationId;
  };
  const list = (actor = t.w.adminId) => t.http.get(actor, `/cases/${t.w.caseId}/held-client-messages`);
  const preview = async (id: string): Promise<Row> => (await list()).body.messages.find((message: Row) => message.id === id);
  const send = (id: string, body: Row, actor = t.w.adminId) => t.http.post(actor, `/cases/${t.w.caseId}/held-client-messages/${id}/send`, body);
  const approve = async (id: string, actor?: string) => send(id, { confirmed: true, contentHash: (await preview(id)).contentHash }, actor);
  const status = async (id: string) => (await t.db.clientNotification.findUniqueOrThrow({ where: { id } })).status;
  /** Dosyanın avukatı olan, sorumlu olmayan ortak; mali izni verilen müvekkillerle sınırlıdır. */
  const partner = async (...clientIds: string[]) => {
    const userId = await t.secondPartner();
    const lawyer = await t.db.lawyer.findFirstOrThrow({ where: { userId } });
    await t.db.caseLawyer.create({ data: { caseId: t.w.caseId, lawyerId: lawyer.id } });
    await grant(userId, ...clientIds);
    return userId;
  };

  it('gizli tutar araması: sayıyı içeren daha büyük sayıyı da bulur; rastgele kimlik, özet ve saatteki rakama takılmaz', () => {
    for (const leak of ['777', 'Tutar 777,43 TL', { amount: '777.43' }, { total: 1777 }, 'Toplam 1777.43 TL', '1.777,43', 'fark-1777', '77743'])
      expect([leak, amountTraces(leak, '777.43').length > 0]).toEqual([leak, true]);
    // Kuruşlu tutar kimliğin, anahtarın ya da saatin içine yazılmışsa da bulunur: bütün metin aranır
    for (const hidden of [{ at: '2026-12-28T10:17:05.777.43Z' }, { key: 'c29d777e-777.43' }, { id: 'cm77777777777777777777777:777,43' }])
      expect([hidden, amountTraces(hidden, '777.43').length > 0]).toEqual([hidden, true]);
    expect(amountTraces({ note: 'pay 5.000,00' }, '5000.00')).toEqual(['5.000,00', '5.000']);
    const noise = {
      uuid: 'c29d777e-8927-4777-a777-777777777777', suffix: 'f07p1-c29d777e-777', file: 'F07P1-7779d77e-892', email: 'admin-c29d777e-777@example.test',
      contentHash: '777a'.repeat(16), id: `c${'m777'.repeat(6)}`, key: 'office.client_finance.view:cm77777777777777777777777', at: '2026-12-28T10:17:05.777Z',
    };
    expect(amountTraces(noise, '777.43')).toEqual([]);
  });

  it('önizleme ve gönderim: yalnız seçilen müvekkile tek ileti; numara, tutar, açıklama ve öteki müvekkil yazmaz, imza kayıtlı ad', async () => {
    const forA = await prepare(t.a, 777.43);
    const forB = await prepare(t.b, 666.31);
    const listed = await list();
    expect([listed.status, listed.body.canSend, listed.body.blockedReason]).toEqual([200, true, null]);
    expect(listed.body.messages.map((message: Row) => [message.id, message.clientId, message.clientName, message.state, message.blockedReason]))
      .toEqual([[forA, t.a, 'Birinci Alacakli', 'READY', null], [forB, t.b, 'Ikinci Alacakli', 'READY', null]]);
    const { fileNumber } = await t.db.case.findUniqueOrThrow({ where: { id: t.w.caseId } });
    for (const amount of ['777.43', '666.31']) expect(amountTraces(listed.body, amount)).toEqual([]);
    for (const trace of [fileNumber, 'bilirkişi', 'metadata', 'birinci@local.test', 'ikinci@local.test']) expect(JSON.stringify(listed.body)).not.toContain(trace);
    expect(sendMail).not.toHaveBeenCalled();

    const shown = await preview(forB);
    const sent = await approve(forB);
    expect([sent.status, sent.body]).toEqual([201, { status: 'SENT', clientId: t.b }]);
    expect(sendMail).toHaveBeenCalledTimes(1);
    const [mail] = sendMail.mock.calls[0];
    expect([mail.to, mail.subject, mail.html]).toEqual(['ikinci@local.test', shown.subject, shown.body]);
    expect(mail.html).toMatch(new RegExp(`Saygılarımızla, ${OFFICE}$`));
    for (const trace of ['777', '666', fileNumber, 'bilirkişi', 'Birinci']) expect(`${mail.subject}\n${mail.html}`).not.toContain(trace);
    expect([await status(forA), await status(forB)]).toEqual(['QUEUED', 'SENT']);
    expect((await list()).body.messages.map((message: Row) => message.id)).toEqual([forA]);
  });

  it('açık onay ve önizleme özeti şarttır; gövdedeki alıcı ya da metin kabul edilmez', async () => {
    const id = await prepare(t.a, 777.43);
    const { contentHash } = await preview(id);
    for (const body of [{ contentHash }, { contentHash, confirmed: false }, { confirmed: true }, { confirmed: true, contentHash, clientId: t.b }, { confirmed: true, contentHash, body: 'Tutar 777,43' }]) {
      expect((await send(id, body)).status).toBe(400);
    }
    expect((await send(id, { confirmed: true, contentHash: '0'.repeat(64) })).body.code).toBe('HELD_MESSAGE_CHANGED');
    expect([await status(id), sendMail.mock.calls.length]).toEqual(['QUEUED', 0]);
  });

  it('önizlemeden sonra alıcı adresi ya da büro adı değiştiyse eski onayla gönderilmez', async () => {
    const id = await prepare(t.a, 777.43);
    const { contentHash } = await preview(id);
    await t.db.client.update({ where: { id: t.a }, data: { email: 'yeni@local.test' } });
    const refused = await send(id, { confirmed: true, contentHash });
    expect([refused.status, refused.body.code]).toEqual([409, 'HELD_MESSAGE_CHANGED']);
    await t.db.office.updateMany({ where: { tenantId: t.w.tenantId }, data: { name: '  ' } });
    const nameless = await approve(id);
    expect([nameless.status, nameless.body.code]).toEqual([409, 'HELD_MESSAGE_OFFICE_NAME_MISSING']);
    expect([await status(id), sendMail.mock.calls.length]).toEqual(['QUEUED', 0]);
  });

  it('sorumlu avukat olmayan ortak ve sorumlusu olmayan dosya: gönderim 403, neden ekranda', async () => {
    const id = await prepare(t.a, 777.43);
    const { contentHash } = await preview(id);
    const other = await partner(t.a, t.b);
    const seen = await list(other);
    expect([seen.body.canSend, seen.body.blockedReason]).toEqual([false, 'Mali iletiyi yalnız dosyanın sorumlu avukatı gönderebilir.']);
    expect((await send(id, { confirmed: true, contentHash }, other)).body.code).toBe('HELD_MESSAGE_NOT_RESPONSIBLE');
    await responsible(null);
    expect((await send(id, { confirmed: true, contentHash })).status).toBe(403);
    expect([await status(id), sendMail.mock.calls.length]).toEqual(['QUEUED', 0]);
  });

  it('onay kapısı korunur: sorumlu ama ileti yetkisi olmayan avukat gönderemez, nedenini görür', async () => {
    const id = await prepare(t.a, 777.43);
    const { contentHash } = await preview(id);
    const userId = await partner(t.a, t.b);
    await t.db.lawyer.updateMany({ where: { userId }, data: { lawyerRank: 'LAWYER' } });
    await responsible(userId);
    const seen = await list(userId);
    expect([seen.body.canSend, seen.body.blockedReason]).toEqual([false, expect.stringContaining('ayrıca müvekkile ileti gönderme yetkiniz olmalıdır')]);
    expect((await send(id, { confirmed: true, contentHash }, userId)).status).toBe(403);
    expect([await status(id), sendMail.mock.calls.length]).toEqual(['QUEUED', 0]);
  });

  it('mali izni eksik sorumlu avukat öteki müvekkilin bekleyen iletisini göremez: yanıt ileti hiç yokmuş gibidir', async () => {
    const forA = await prepare(t.a, 777.43);
    const { contentHash } = await preview(forA);
    await revoke(t.w.adminId, t.b);
    const without = await list();
    await grant(t.w.adminId, t.b);
    const forB = await prepare(t.b, 666.31);
    await revoke(t.w.adminId, t.b);
    expect((await list()).body).toEqual(without.body);
    const [hidden, missing] = [await send(forB, { confirmed: true, contentHash }), await send('yok', { confirmed: true, contentHash })];
    expect([hidden.status, hidden.body]).toEqual([missing.status, missing.body]);
    expect(hidden.status).toBe(404);
    // Sorumlu olmayan kişide de yanıt aynıdır: 403 iletinin varlığını ele verirdi.
    const other = await partner(t.a);
    const [seen, absent] = [await send(forB, { confirmed: true, contentHash }, other), await send('yok', { confirmed: true, contentHash }, other)];
    expect([seen.status, seen.body]).toEqual([absent.status, absent.body]);
    expect(await status(forB)).toBe('QUEUED');
    expect((await approve(forA)).status).toBe(201);
    expect(sendMail.mock.calls.map(([mail]) => mail.to)).toEqual(['birinci@local.test']);
  });

  it('dosyayı göremeyen kişi ve başka büro: 404', async () => {
    const id = await prepare(t.a, 777.43);
    const { contentHash } = await preview(id);
    expect((await list(t.w.foreignAdminId)).status).toBe(404);
    expect((await send(id, { confirmed: true, contentHash }, t.w.foreignAdminId)).status).toBe(404);
    expect(await status(id)).toBe('QUEUED');
  });

  it('Ü-5: görevli olmayan yönetici doğru nedeni okur; yanıt iletisi olan, olmayan, var olmayan ve başka büronun dosyasında aynıdır', async () => {
    const id = await prepare(t.a, 777.43);
    const { contentHash } = await preview(id);
    // Bütün mali izinleri olan yönetici dosyada görevli değildir: kapı yine kapalıdır.
    const outsider = await t.secondPartner();
    await t.db.user.update({ where: { id: outsider }, data: { role: 'ADMIN' } });
    await grant(outsider, t.a, t.b);
    const { type } = await t.db.case.findUniqueOrThrow({ where: { id: t.w.caseId } });
    const empty = await t.db.case.create({ data: { tenantId: t.w.tenantId, fileNumber: `BOS-${outsider.slice(-8)}`, type } });
    const read = async (actor: string, caseId: string) => {
      const res = await t.http.get(actor, `/cases/${caseId}/held-client-messages`);
      return { status: res.status, body: res.body };
    };
    const refused = await read(outsider, t.w.caseId);
    expect(refused).toEqual({
      status: 404,
      body: {
        code: 'HELD_MESSAGE_CASE_NOT_ASSIGNED',
        message:
          'Bekleyen müvekkil iletilerini yalnız dosyanın avukatı ve dosyayı görme izni olan dosya personeli görebilir. Sizde bu koşul sağlanmıyor ya da dosya kayıtlı değil. ' +
          'Bu uyarı, dosyada bekleyen ileti bulunduğu anlamına gelmez.',
      },
    });
    expect(await read(outsider, empty.id)).toEqual(refused);
    expect(await read(outsider, 'yok')).toEqual(refused);
    expect(await read(t.w.foreignAdminId, t.w.caseId)).toEqual(refused);
    // Dosyada görevli ama görünümü kapatılmış personel de aynı yanıtı alır; "görevli değilsiniz" onun için yanlış olurdu.
    const clerk = await t.db.user.create({ data: { tenantId: t.w.tenantId, email: `kapali-${outsider}@local.test`, name: 'Sentetik', surname: 'Personel', role: 'USER', passwordHash: 'x' } });
    const { id: officeId } = await t.db.office.findFirstOrThrow({ where: { tenantId: t.w.tenantId } });
    const { id: staffMemberId } = await t.db.staffMember.create({ data: { tenantId: t.w.tenantId, officeId, userId: clerk.id, firstName: 'Sentetik', lastName: 'Personel', staffType: 'OFIS_KATIBI' } });
    const link = await t.db.caseStaff.create({ data: { caseId: t.w.caseId, staffMemberId, roleOnCase: 'YAZI_ISLERI', canView: true } });
    expect((await read(clerk.id, t.w.caseId)).status).toBe(200);
    await t.db.caseStaff.update({ where: { id: link.id }, data: { canView: false } });
    expect(await read(clerk.id, t.w.caseId)).toEqual(refused);
    expect(refused.body.message).not.toMatch(/görevli değilsiniz/);
    const sent = await send(id, { confirmed: true, contentHash }, outsider);
    expect([sent.status, sent.body]).toEqual([404, refused.body]);
    expect([await status(id), sendMail.mock.calls.length]).toEqual(['QUEUED', 0]);
  });

  it('gönderimi kapalı kurulum: 503, ileti beklemede kalır; açılınca aynı ileti gönderilir', async () => {
    const id = await prepare(t.a, 777.43);
    process.env.OUTBOUND_MESSAGING_DISABLED = 'true';
    const seen = await list();
    expect([seen.body.canSend, seen.body.blockedReason]).toEqual([false, expect.any(String)]);
    const refused = await approve(id);
    expect([refused.status, refused.body.code, await status(id)]).toEqual([503, 'OUTBOUND_MESSAGING_DISABLED', 'QUEUED']);
    expect(sendMail).not.toHaveBeenCalled();
    delete process.env.OUTBOUND_MESSAGING_DISABLED;
    expect((await approve(id)).status).toBe(201);
    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  it('eşzamanlı ve yinelenen istek tek ileti çıkarır', async () => {
    const id = await prepare(t.a, 777.43);
    const body = { confirmed: true, contentHash: (await preview(id)).contentHash };
    const results = await Promise.all([1, 2, 3, 4].map(() => send(id, body)));
    expect(results.map((res) => res.status).sort()).toEqual([201, 409, 409, 409]);
    expect((await send(id, body)).body.code).toBe('HELD_MESSAGE_ALREADY_SENT');
    expect([sendMail.mock.calls.length, await status(id)]).toEqual([1, 'SENT']);
  });

  it('kesin reddedilen ileti yeniden denenebilir; sonucu belirsiz ileti yeniden gönderilmez', async () => {
    const rejected = await prepare(t.a, 777.43);
    sendMail.mockRejectedValueOnce(Object.assign(new Error('red'), { code: 'EENVELOPE', responseCode: 550 }));
    expect((await approve(rejected)).status).toBe(400);
    expect(await preview(rejected)).toMatchObject({ state: 'RETRY', blockedReason: null });
    expect((await approve(rejected)).status).toBe(201);

    const uncertain = await prepare(t.b, 666.31);
    sendMail.mockRejectedValueOnce(new Error('kesildi'));
    expect((await approve(uncertain)).status).toBe(400);
    expect(await preview(uncertain)).toMatchObject({ state: 'UNCERTAIN', blockedReason: expect.stringContaining('ulaşmış olabilir') });
    const refused = await approve(uncertain);
    expect([refused.status, refused.body.code]).toEqual([409, 'HELD_MESSAGE_UNCERTAIN']);
    expect(sendMail).toHaveBeenCalledTimes(3);
  });

  it('dosyadan ayrılan ve pasif müvekkile gönderilmez; öteki müvekkilin iletisi etkilenmez', async () => {
    const forA = await prepare(t.a, 777.43);
    const forB = await prepare(t.b, 666.31);
    await t.db.caseClient.delete({ where: { id: t.linkB } });
    const detached = await approve(forB);
    expect([detached.status, detached.body.code, await status(forB)]).toEqual([409, 'HELD_MESSAGE_CLIENT_DETACHED', 'QUEUED']);
    await t.db.client.update({ where: { id: t.a }, data: { isActive: false } });
    expect([(await approve(forA)).status, await status(forA)]).toEqual([409, 'QUEUED']);
    await t.db.client.update({ where: { id: t.a }, data: { isActive: true } });
    expect((await approve(forA)).status).toBe(201);
    expect(sendMail.mock.calls.map(([mail]) => mail.to)).toEqual(['birinci@local.test']);
  });

  describe('ileti hazırlandıktan sonra düzeltilen kayıt (ikinci tur denetimi, Z-1 ve Z-2)', () => {
    beforeEach(async () => {
      const second = await t.secondPartner();
      await grant(second, t.a, t.b);
      await t.appointFinanceApprovers();
    });
    const messageOf = async (refId: string): Promise<string> =>
      (await t.db.clientNotification.findFirstOrThrow({ where: { tenantId: t.w.tenantId, dedupeKey: { contains: `:${refId}:` } } })).id;
    const listed = async (id: string) => (await list()).body.messages.some((message: Row) => message.id === id);
    /** Düzeltmeden önceki önizlemeyle gönderilir: ekranı açık kalmış avukatın isteği. */
    const refusedAfter = async (id: string, contentHash: string) => {
      expect(await listed(id)).toBe(false);
      const refused = await send(id, { confirmed: true, contentHash });
      expect([refused.status, refused.body.code, sendMail.mock.calls.length]).toEqual([409, 'HELD_MESSAGE_RECORD_CORRECTED', 0]);
    };
    const expense = async (clientId: string) => {
      const res = await t.write('expense-actual', clientId, 777.43);
      expect(res.status).toBe(201);
      const { id: supersedesId } = await t.db.balanceLedgerOwner.findFirstOrThrow({ where: { balanceLedgerId: res.body.ledgerId } });
      return { ledgerId: res.body.ledgerId as string, id: res.body.notification.notificationId as string, supersedesId };
    };

    it.each([['tam', 5000], ['kısmi', 200.43]])('onayla geri alınan %s ödemenin "ödemeniz alınmıştır" iletisi geri çekilir; öteki ödemeninki kalır', async (kind, amount) => {
      const { totalAmount } = await t.db.expenseRequest.findUniqueOrThrow({ where: { id: t.w.expenseRequestId } });
      const kept = kind === 'kısmi' ? await messageOf(await t.payA(100.17)) : null;
      const paymentId = await t.payA(kind === 'tam' ? Number(totalAmount) : amount);
      const id = await messageOf(paymentId);
      const { contentHash } = await preview(id);
      const pending = await t.pendingCorrection(paymentId);
      expect([await listed(id), await status(id)]).toEqual([true, 'QUEUED']); // talep tek başına bir şey değiştirmez
      expect((await t.approve(pending)).status).toBe(201);
      await refusedAfter(id, contentHash);
      expect(await status(id)).toBe('CANCELLED');
      if (kept) expect((await approve(kept)).status).toBe(201);
    });

    it('sahibi düzeltilen masrafın iletisi eski müvekkile gönderilemez; öteki masrafınki kalır', async () => {
      const { ledgerId, id, supersedesId } = await expense(t.a);
      const other = await prepare(t.a, 111.29);
      const { contentHash } = await preview(id);
      expect((await t.assign(ledgerId, t.b, supersedesId)).status).toBe(201);
      await refusedAfter(id, contentHash);
      expect(await status(id)).toBe('CANCELLED');
      expect((await approve(other)).status).toBe(201);
    });

    it('bu kuraldan önce düzeltilmiş kaydın beklemede kalmış iletisi de gönderilemez', async () => {
      const { ledgerId, id, supersedesId } = await expense(t.a);
      const paymentId = await t.payA(200.43);
      const paid = await messageOf(paymentId);
      const hashes = [(await preview(id)).contentHash, (await preview(paid)).contentHash];
      expect((await t.assign(ledgerId, t.b, supersedesId)).status).toBe(201);
      await t.correctPayment(paymentId);
      await t.db.clientNotification.updateMany({ where: { id: { in: [id, paid] } }, data: { status: 'QUEUED' } });
      await refusedAfter(id, hashes[0]);
      await refusedAfter(paid, hashes[1]);
    });

    it('düzeltme ile gönderim aynı anda: ya ileti gider ve kayıt gönderildi yazar ya da hiç gitmez', async () => {
      for (let round = 0; round < 4; round += 1) {
        const paymentId = await t.payA(100.17 + round);
        const id = await messageOf(paymentId);
        const { contentHash } = await preview(id);
        const pending = await t.pendingCorrection(paymentId);
        sendMail.mockClear();
        const [approved, sent] = await Promise.all([t.approve(pending), send(id, { confirmed: true, contentHash })]);
        expect(approved.status).toBe(201);
        expect([sent.status, sendMail.mock.calls.length, await status(id)]).toEqual(sent.status === 201 ? [201, 1, 'SENT'] : [409, 0, 'CANCELLED']);
      }
    });
  });

  it('eski hazırlanmış satır da yeni metinle gider: kayıtlı tutarlar iletiye geçmez', async () => {
    const id = await prepare(t.b, 666.31);
    await t.db.clientNotification.update({ where: { id }, data: { subject: 'Eski 666,31 TL', body: 'Tutar: 666,31 TL' } });
    await t.db.messageTemplate.updateMany({ where: { tenantId: t.w.tenantId, code: 'EXPENSE_ACTUAL_POSTED' }, data: { subject: '{{caseFileNumber}}', body: 'Tutar {{amount}}' } });
    expect((await approve(id)).status).toBe(201);
    const [mail] = sendMail.mock.calls[0];
    expect(`${mail.subject}\n${mail.html}`).not.toMatch(/666|Tutar:/);
    expect((await t.db.clientNotification.findUniqueOrThrow({ where: { id } })).subject).toBe(mail.subject);
  });
});
