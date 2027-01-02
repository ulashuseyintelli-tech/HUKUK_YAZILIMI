/**
 * S34 (A) — mali ileti kural kanal ayırmaz: portal iletisi, portal belge ret gerekçesi, özel gün tebriği ve borçlu bilgi talebi de para ya
 * da mali işlem anlatıyorsa avukat ister. Kendiliğinden giden tebrikte mali metin hiç gönderilmez. Gerçek AppModule + HTTP + PostgreSQL;
 * veri sentetik, posta taşıyıcısı sahtedir.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));
const sendMail = jest.fn();
jest.mock('nodemailer', () => ({ createTransport: jest.fn(() => ({ sendMail, close: jest.fn() })) }));

import { randomUUID } from 'node:crypto';
import * as bcrypt from 'bcrypt';
import * as request from 'supertest';
import { PrismaClient } from '@prisma/client';
import { turkeyToday } from '../../../common/turkey-calendar';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { GreetingService } from '../../greeting/greeting.service';
import { EmailProviderService } from '../../notification/email-provider.service';
import { OfficeService } from '../../office/office.service';
import { CaseRecoveryWorld } from '../../work-scope-permission/__tests__/case-recovery-world.fixture';
import { Person } from '../../work-scope-permission/__tests__/client-finance-world.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Müvekkil iletisi kanalları testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');
const dbDescribe = url ? describe : describe.skip;
const MONEY = 'Tahsil edilen 5.000,00 TL hesabınıza aktarılacaktır.';
const PLAIN = 'Duruşma günü belli oldu; belgeleri büromuza getirebilirsiniz.';
const REFUSED = [403, 'FINANCE_MESSAGE_LAWYER_REQUIRED'];

dbDescribe('S34 (A) — müvekkile giden her kanalda mali metin avukat ister', () => {
  jest.setTimeout(600_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new CaseRecoveryWorld(db, url!, false);
  const savedOutbound = process.env.OUTBOUND_MESSAGING_DISABLED;
  let clerk: Person;
  let manager: Person;

  const staff = async (name: string, role: 'ADMIN' | 'USER'): Promise<Person> => {
    const email = `${name}-${w.suffix}@example.test`; const password = randomUUID();
    const { id: userId } = await db.user.create({ data: { tenantId: w.tenantId, email, name: 'Sentetik', surname: name, role, passwordHash: await bcrypt.hash(password, 4) } });
    const login = await request(w.server).post('/api/auth/login').send({ email, password, tenantSlug: w.tenantId });
    const who = { userId, lawyerId: '', token: login.body.token } as Person;
    await w.allow(who, w.a);
    const card = await db.staffMember.create({ data: { tenantId: w.tenantId, userId, firstName: 'Sentetik', lastName: name, staffType: 'SEKRETER' } as never });
    await db.caseStaff.create({ data: { caseId: w.own.id, staffMemberId: card.id, roleOnCase: 'SEKRETER', canView: true, canEdit: true } as never });
    return who;
  };

  beforeAll(async () => {
    delete process.env.OUTBOUND_MESSAGING_DISABLED;
    await w.start();
    await w.allow(w.second, w.a);
    jest.spyOn(w.app.get(OfficeService, { strict: false }), 'getFullSmtpSettings').mockResolvedValue({
      smtpHost: 'smtp.local.test', smtpPort: 587, smtpSecure: false, smtpUser: 's', smtpPass: 'p', smtpFromName: 'S', smtpFromEmail: 's@local.test',
    } as never);
    if (!(await db.office.findFirst({ where: { tenantId: w.tenantId } }))) await db.office.create({ data: { tenantId: w.tenantId, name: 'Sentetik Büro' } });
    await db.client.update({ where: { id: w.a }, data: { email: 'muvekkil-a@example.test', hasPortalAccess: true } });
    const account = await db.clientPortalUser.create({ data: { clientId: w.a, email: `portal-${w.suffix}@example.test`, passwordHash: 'sentetik-giris-yok', isActive: true } });
    await db.client.update({ where: { id: w.a }, data: { portalUserId: account.id } });
    clerk = await staff('ileti-personel', 'USER');
    manager = await staff('ileti-yonetici', 'ADMIN');
  });
  beforeEach(() => sendMail.mockReset().mockResolvedValue({ messageId: 'sentetik' }));
  afterAll(async () => {
    if (savedOutbound === undefined) delete process.env.OUTBOUND_MESSAGING_DISABLED; else process.env.OUTBOUND_MESSAGING_DISABLED = savedOutbound;
    await w.stop(); await db.$disconnect();
  });

  it('portal iletisi: mali metni avukat olmayan yazamaz, ileti ve bildirim oluşmaz; avukat yazar', async () => {
    const send = (who: Person, content: string) => w.post(who, `/portal/admin/messages/${w.a}`, { content });
    const rows = async () => [await db.portalMessage.count({ where: { clientId: w.a, senderType: 'OFFICE' } }), await db.portalNotification.count({ where: { clientId: w.a, type: 'MESAJ' } })];
    const before = await rows();
    for (const [who, text] of [[clerk, MONEY], [manager, '5.000 liranız hesabınıza yatırıldı.']] as const) {
      const res = await send(who, text);
      expect([res.status, res.body.code]).toEqual(REFUSED);
    }
    expect(await rows()).toEqual(before);
    expect((await send(clerk, PLAIN)).status).toBe(201);
    expect((await send(w.second, MONEY)).status).toBe(201);
    expect(await rows()).toEqual(before.map((n) => n + 2));
  });

  it('portal belgesinin müvekkile görünen ret gerekçesi de aynı kurala bağlıdır; iç not değildir', async () => {
    const make = async () => (await db.portalDocument.create({ data: {
      tenantId: w.tenantId, clientId: w.a, caseId: w.own.id, type: 'DIGER', title: 'Sentetik', fileName: 's.pdf', filePath: `yok-${randomUUID()}`, fileSize: 1, mimeType: 'application/pdf',
    } as never })).id;
    const id = await make();
    const reject = (who: Person, doc: string, body: object) => w.post(who, `/portal/admin/documents/${doc}/reject`, body);
    const refused = await reject(clerk, id, { clientRejectionReason: MONEY });
    expect([refused.status, refused.body.code]).toEqual(REFUSED);
    expect((await db.portalDocument.findUniqueOrThrow({ where: { id } })).status).toBe('PENDING');
    expect((await reject(clerk, id, { note: MONEY, clientRejectionReason: 'Belge okunmuyor' })).status).toBe(201);
    expect((await reject(w.second, await make(), { clientRejectionReason: MONEY })).status).toBe(201);
  });

  it('özel gün metni ve elle tebrik: avukat olmayan mali metni kaydedemez, kayıtlı mali metni de gönderemez', async () => {
    // Tebrik Türkiye takvimine bakar; sunucunun saat dilimi UTC ise gece yarısından sonra gün farklıdır
    const [, month, dayOfMonth] = turkeyToday().split('-').map(Number);
    const day = (who: Person, extra: object) => w.post(who, '/greetings/special-days', { name: 'Sentetik Gün', type: 'NATIONAL', month, day: dayOfMonth, ...extra });
    for (const extra of [{ greetingMessage: MONEY }, { smsMessage: MONEY }, { name: '5.000 liranız yatırıldı' }]) {
      const res = await day(clerk, extra);
      expect([extra, res.status, res.body.code]).toEqual([extra, ...REFUSED]);
    }
    const plain = await day(clerk, { greetingMessage: 'Yeni yılınız kutlu olsun.' });
    expect(plain.status).toBe(201);
    const changed = await day(clerk, { id: plain.body.id, greetingMessage: MONEY });
    expect([changed.status, changed.body.code]).toEqual(REFUSED);
    const saved = await day(w.second, { greetingMessage: MONEY });
    expect(saved.status).toBe(201);
    const send = (who: Person, specialDayId: string) => w.post(who, '/greetings/send', { clientId: w.a, type: 'HOLIDAY', channel: 'EMAIL', specialDayId });
    const refused = await send(clerk, saved.body.id);
    expect([refused.status, refused.body.code, sendMail.mock.calls.length]).toEqual([...REFUSED, 0]);
    expect((await send(clerk, plain.body.id)).body[0]).toMatchObject({ sent: true });
    expect((await send(w.second, saved.body.id)).body[0]).toMatchObject({ sent: true });
    expect(sendMail).toHaveBeenCalledTimes(2);
  });

  it('kendiliğinden giden tebrikte mali metin gönderilmez (ilk yönetici avukat olsa da); öteki tebrikler gider ve gün damgalanır', async () => {
    const { tenantId } = w;
    await db.specialDay.deleteMany({ where: { tenantId } });
    await db.clientNotification.deleteMany({ where: { tenantId, type: 'TEBRIK' } });
    await db.client.updateMany({ where: { tenantId }, data: { sendHolidayGreeting: false } });
    await db.client.update({ where: { id: w.a }, data: { sendHolidayGreeting: true, greetingChannel: 'EMAIL' } });
    // Tebrik Türkiye takvimine bakar; sunucunun saat dilimi UTC ise gece yarısından sonra gün farklıdır
    const [, month, dayOfMonth] = turkeyToday().split('-').map(Number);
    const base = { tenantId, type: 'NATIONAL', month, day: dayOfMonth, isActive: true, sendGreeting: true };
    await db.specialDay.create({ data: { ...base, name: 'Mali Gün', greetingMessage: MONEY } as never });
    await db.specialDay.create({ data: { ...base, name: 'Sentetik Bayram', greetingMessage: 'Bayramınız kutlu olsun.' } as never });
    for (const admin of await db.user.findMany({ where: { tenantId, role: 'ADMIN', lawyer: null } })) await db.lawyer.create({ data: { tenantId, userId: admin.id, name: 'Sentetik', surname: 'Avukat' } as never });
    await db.office.updateMany({ where: { tenantId }, data: { autoGreetingEnabled: true, autoGreetingTime: '00:00', lastGreetingRunAt: null } });
    const greeting = w.app.get(GreetingService, { strict: false });
    const only = jest.spyOn(greeting as any, 'findTenantsForGreetingTick').mockImplementation(async () => db.tenant.findMany({ where: { id: tenantId }, include: { office: true } }));
    try { await greeting.greetingSchedulerTick(); } finally { only.mockRestore(); }
    expect(sendMail.mock.calls.map(([mail]) => mail.subject)).toEqual(['Sentetik Bayram']);
    expect((await db.office.findFirstOrThrow({ where: { tenantId } })).lastGreetingRunAt).not.toBeNull();
    await db.lawyer.deleteMany({ where: { tenantId, userId: manager.userId } });
  });

  it('borçlu bilgi talebinin elle yazılan konusu ve metni de aynı kurala bağlıdır; borçlunun adı ölçüye girmez', async () => {
    const provider = jest.spyOn(EmailProviderService.prototype, 'send').mockResolvedValue({ success: true, messageId: 'sentetik', provider: 'mock' } as never);
    try {
      const { debtorId } = w.own;
      await db.debtor.update({ where: { id: debtorId }, data: { name: 'Sentetik Fatura Ödeme A.Ş.' } });
      const ask = (who: Person, emailSubject: string, emailBody: string) => w.post(who, '/address-discovery/client-info-request', { caseId: w.own.id, clientId: w.a, debtorId, emailSubject, emailBody });
      for (const [subject, body] of [['Bilgi', MONEY], ['5.000 liranız yatırıldı', PLAIN]]) {
        const res = await ask(manager, subject, body);
        expect([res.status, res.body.code]).toEqual(REFUSED);
      }
      expect([provider.mock.calls.length, await db.clientInfoRequest.count({ where: { tenantId: w.tenantId } })]).toEqual([0, 0]);
      expect((await ask(manager, 'Sentetik Fatura Ödeme A.Ş. - Borçlu Adres Bilgisi Talebi', 'Borçlu (Sentetik Fatura Ödeme A.Ş.) için güncel adres bilgisini paylaşır mısınız?')).status).toBe(201);
      expect(provider).toHaveBeenCalledTimes(1);
    } finally { provider.mockRestore(); }
  });

  // S34 (A): stajyer, avukat kartı olsa da avukat sayılmaz (görevli avukat ve vekâlet onayıyla aynı kural); kartın rütbesi de türü de ölçülür.
  it.each([['rütbesi stajyer', { lawyerRank: 'INTERN' }], ['türü stajyer', { role: 'INTERN' }]])('avukat kartlı stajyer (%s) hiçbir kanalda mali metin gönderemez; olağan iletisi gider', async (_ad, kind) => {
    const intern = await staff(`stajyer-${randomUUID().slice(0, 6)}`, 'ADMIN');
    await db.staffMember.deleteMany({ where: { tenantId: w.tenantId, userId: intern.userId } });
    const { id: lawyerId } = await db.lawyer.create({ data: { tenantId: w.tenantId, userId: intern.userId, name: 'Sentetik', surname: 'Stajyer', canApproveOfficeActions: true, ...kind } as never });
    await db.caseLawyer.create({ data: { caseId: w.own.id, lawyerId } });
    const provider = jest.spyOn(EmailProviderService.prototype, 'send').mockResolvedValue({ success: true, messageId: 'sentetik', provider: 'mock' } as never);
    try {
      // Tebrik Türkiye takvimine bakar; sunucunun saat dilimi UTC ise gece yarısından sonra gün farklıdır
    const [, month, dayOfMonth] = turkeyToday().split('-').map(Number);
      const day = (greetingMessage: string) => ({ name: 'Sentetik Gün', type: 'NATIONAL', month, day: dayOfMonth, greetingMessage });
      const saved = await w.post(w.second, '/greetings/special-days', day(MONEY));
      const document = async () => (await db.portalDocument.create({ data: {
        tenantId: w.tenantId, clientId: w.a, caseId: w.own.id, type: 'DIGER', title: 'Sentetik', fileName: 's.pdf', filePath: `yok-${randomUUID()}`, fileSize: 1, mimeType: 'application/pdf',
      } as never })).id;
      const channels: [string, (text: string) => Promise<[string, object]>][] = [
        ['portal iletisi', async (content) => [`/portal/admin/messages/${w.a}`, { content }]],
        ['belge ret gerekçesi', async (clientRejectionReason) => [`/portal/admin/documents/${await document()}/reject`, { clientRejectionReason }]],
        ['özel gün metni', async (text) => ['/greetings/special-days', day(text)]],
        ['borçlu bilgi talebi', async (emailBody) => ['/address-discovery/client-info-request', { caseId: w.own.id, clientId: w.a, debtorId: w.own.debtorId, emailSubject: 'Bilgi', emailBody }]],
        ['e-posta', async (body) => ['/client-notifications/send-email', { clientId: w.a, type: 'DIGER', subject: 'Bilgi', body }]],
        ['toplu e-posta', async (message) => ['/client-notifications/bulk-email', { recipients: [w.a], type: 'clients', subject: 'Bilgi', message }]],
      ];
      const ask = async (text: string, extra: [string, string, object][] = []) => {
        const seen: unknown[] = [];
        for (const [name, build] of channels) { const res = await w.post(intern, ...(await build(text))); seen.push([name, res.status, res.body.code]); }
        for (const [name, path, body] of extra) { const res = await w.post(intern, path, body); seen.push([name, res.status, res.body.code]); }
        return seen;
      };
      const rows = async () => [await db.portalMessage.count({ where: { clientId: w.a, senderType: 'OFFICE' } }), await db.clientNotification.count({ where: { tenantId: w.tenantId } }), await db.clientInfoRequest.count({ where: { tenantId: w.tenantId } })];
      const before = await rows();
      const only: [string, string, object][] = [
        ['SMS', '/client-notifications/send-sms', { clientId: w.a, type: 'DIGER', body: MONEY }],
        ['kayıtlı mali tebrik', '/greetings/send', { clientId: w.a, type: 'HOLIDAY', channel: 'EMAIL', specialDayId: saved.body.id }],
        ['mali türde e-posta', '/client-notifications/send-email', { clientId: w.a, type: 'HATIRLATMA', subject: 'Bilgi', body: PLAIN }],
        ['yeniden gönderim', '/client-notifications/resend', { clientId: w.a, caseId: w.own.id, templateCode: 'CASE_OPENED', type: 'CLIENT_INFO', refType: 'Case', refId: randomUUID(), tokens: { clientName: 'B', debtorName: MONEY } }],
      ];
      expect(await ask(MONEY, only)).toEqual([...channels, ...only].map(([name]) => [name, ...REFUSED]));
      expect([await rows(), sendMail.mock.calls.length, provider.mock.calls.length]).toEqual([before, 0, 0]);
      expect(await ask(PLAIN)).toEqual(channels.map(([name]) => [name, 201, undefined]));
    } finally { provider.mockRestore(); }
  });
});
