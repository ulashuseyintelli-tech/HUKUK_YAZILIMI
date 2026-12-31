/**
 * K-EK-21 — e-posta sağlayıcısı yavaşsa süre sınırı ve dürüst sonuç.
 *
 * Gerçek nodemailer, 127.0.0.1 üzerindeki sahte SMTP sunucusuyla konuşur; ileti hiçbir yere iletilmez. Üç taşıyıcı da
 * (EmailProviderService, ClientNotificationService, TenantNotifier) aynı kuralla ölçülür:
 *   - ileti sunucuya VERİLMEDEN takılan gönderim ~4 sn'de biter; "gönderilmedi, tekrar deneyin" kesindir;
 *   - ileti VERİLDİKTEN sonra yanıt gelmezse sonuç BELİRSİZDİR; başarı da kesin ret de denmez, yeniden gönderilmez.
 */
import { ConfigService } from '@nestjs/config';
import { ClientNotificationService } from '../../client-notification/client-notification.service';
import { TenantNotifier } from '../../escalation/tenant-notifier.service';
import { EmailProviderService, type EmailResult } from '../email-provider.service';
import { closedLocalPort, startScriptedSmtpServer, type ScriptedSmtpServer, type SmtpScript } from './scripted-smtp-server.fixture';

/** Prisma etkileşimli işleminin varsayılan süresi 5 sn'dir: taşıyıcı bunun altında bitmelidir. */
const BELOW_TRANSACTION_TIMEOUT_MS = 4_900;
const LATE_MS = 5_000;

type Settled<T> = { elapsedMs: number; value?: T; error?: any };

async function timed<T>(work: () => Promise<T>): Promise<Settled<T>> {
  const startedAt = Date.now();
  try {
    return { value: await work(), elapsedMs: Date.now() - startedAt };
  } catch (error) {
    return { error, elapsedMs: Date.now() - startedAt };
  }
}

function providerOn(port: number): EmailProviderService {
  const values: Record<string, string> = {
    EMAIL_PROVIDER: 'smtp', EMAIL_FROM: 'buro@test.invalid', EMAIL_FROM_NAME: 'Sentetik Buro',
    SMTP_HOST: '127.0.0.1', SMTP_PORT: String(port), SMTP_USER: 'sentetik', SMTP_PASS: 'sentetik',
  };
  return new EmailProviderService({ get: (key: string) => values[key] } as unknown as ConfigService);
}

const smtpSettings = (port: number) => ({ smtpHost: '127.0.0.1', smtpPort: port, smtpSecure: false, smtpUser: 'sentetik', smtpPass: 'sentetik' });

function notificationsOn(port: number) {
  const row = { id: 'bildirim-1', status: 'YOK', errorMessage: null as string | null };
  const prisma: any = {
    client: { findFirst: async () => ({ id: 'muvekkil-1', email: 'alici@test.invalid', isActive: true, contacts: [] }) },
    clientNotification: {
      create: async ({ data }: any) => Object.assign(row, { status: data.status }),
      update: async ({ data }: any) => Object.assign(row, data),
    },
  };
  const service = new ClientNotificationService(prisma, { getFullSmtpSettings: async () => smtpSettings(port) } as any);
  const send = () => service.sendEmail('buro-1', 'kullanici-1', { clientId: 'muvekkil-1', type: 'GENEL', subject: 'Konu', body: 'Gövde' } as any);
  return { row, service, send };
}

const notifierOn = (port: number) =>
  new TenantNotifier({ getFullSmtpSettings: async () => smtpSettings(port), getFullSmsSettings: async () => null } as any);

describe('K-EK-21 — e-posta sağlayıcısı süre sınırı (gerçek nodemailer, yerel sahte SMTP)', () => {
  const servers: ScriptedSmtpServer[] = [];
  const serve = async (script: SmtpScript) => {
    const server = await startScriptedSmtpServer(script);
    servers.push(server);
    return server;
  };

  let late: Record<'provider' | 'client' | 'tenant', ScriptedSmtpServer>;
  let silentAfterMessage: Record<'provider' | 'client' | 'tenant', ScriptedSmtpServer>;
  let slowSteps: ScriptedSmtpServer;

  let providerLate: Settled<EmailResult>;
  let clientLate: Settled<unknown>;
  let tenantLate: Settled<string>;
  let providerUnanswered: Settled<EmailResult>;
  let clientUnanswered: Settled<unknown>;
  let tenantUnanswered: Settled<string>;
  let providerSlowSteps: Settled<EmailResult>;
  let clientLateDouble: ReturnType<typeof notificationsOn>;
  let clientUnansweredDouble: ReturnType<typeof notificationsOn>;

  // Bütün yavaş senaryolar AYNI ANDA ölçülür; her biri kendi sunucusunu kullanır.
  beforeAll(async () => {
    const greetingLate: SmtpScript = { delays: { greeting: LATE_MS } };
    const messageLate: SmtpScript = { delays: { message: LATE_MS } };
    late = { provider: await serve(greetingLate), client: await serve(greetingLate), tenant: await serve(greetingLate) };
    silentAfterMessage = { provider: await serve(messageLate), client: await serve(messageLate), tenant: await serve(messageLate) };
    slowSteps = await serve({ delays: { greeting: 1_400, ehlo: 1_400, auth: 1_400, mail: 1_400, rcpt: 1_400 } });
    clientLateDouble = notificationsOn(late.client.port);
    clientUnansweredDouble = notificationsOn(silentAfterMessage.client.port);
    const mail = { to: 'alici@test.invalid', subject: 'Konu', text: 'Gövde' };

    [providerLate, clientLate, tenantLate, providerUnanswered, clientUnanswered, tenantUnanswered, providerSlowSteps] = await Promise.all([
      timed(() => providerOn(late.provider.port).send(mail)),
      timed(() => clientLateDouble.send()),
      timed(() => notifierOn(late.tenant.port).sendEmail('buro-1', 'alici@test.invalid', 'Konu', '<p>Gövde</p>')),
      timed(() => providerOn(silentAfterMessage.provider.port).send(mail)),
      timed(() => clientUnansweredDouble.send()),
      timed(() => notifierOn(silentAfterMessage.tenant.port).sendEmail('buro-1', 'alici@test.invalid', 'Konu', '<p>Gövde</p>')),
      timed(() => providerOn(slowSteps.port).send(mail)),
    ]);
    // Süresi dolan denemenin arka planda iletiyi sonradan vermediği de ölçülsün.
    await new Promise((resolve) => setTimeout(resolve, 4_500));
  }, 40_000);

  afterAll(async () => {
    await Promise.all(servers.map((server) => server.close()));
  });

  describe('sağlayıcı 5 sn gecikiyor, ileti henüz verilmedi', () => {
    it('sistem e-postası: 5 sn dolmadan biter; ileti kesin gönderilmedi', () => {
      expect(providerLate.elapsedMs).toBeLessThan(BELOW_TRANSACTION_TIMEOUT_MS);
      expect(providerLate.value).toMatchObject({ success: false, provider: 'smtp', deliveryOutcome: 'REJECTED' });
      expect(late.provider.received).toHaveLength(0);
    });

    it('müvekkil e-postası: 5 sn dolmadan 503 + "tekrar deneyin"; satır FAILED (yeniden denenebilir)', () => {
      expect(clientLate.elapsedMs).toBeLessThan(BELOW_TRANSACTION_TIMEOUT_MS);
      expect(clientLate.error?.getStatus?.()).toBe(503);
      expect(clientLate.error?.getResponse?.()).toMatchObject({
        code: 'EMAIL_TEMPORARILY_UNAVAILABLE',
        message: expect.stringMatching(/gönderilmedi.*tekrar deneyin/i),
      });
      expect(clientLateDouble.row).toMatchObject({ status: 'FAILED', errorMessage: 'smtp-temporarily-unavailable' });
      expect(late.client.received).toHaveLength(0);
    });

    it('büro içi bildirim: 5 sn dolmadan FAILED (sonraki tur yeniden dener)', () => {
      expect(tenantLate.elapsedMs).toBeLessThan(BELOW_TRANSACTION_TIMEOUT_MS);
      expect(tenantLate.value).toBe('FAILED');
      expect(late.tenant.received).toHaveLength(0);
    });
  });

  describe('ileti verildi, sunucu 5 sn içinde yanıtlamadı', () => {
    it('sistem e-postası: sonuç BELİRSİZ; tek deneme yapılır', () => {
      expect(providerUnanswered.elapsedMs).toBeLessThan(BELOW_TRANSACTION_TIMEOUT_MS);
      expect(providerUnanswered.value).toMatchObject({ success: false, provider: 'smtp', deliveryOutcome: 'INDETERMINATE' });
      expect(silentAfterMessage.provider.received).toHaveLength(1);
      expect(silentAfterMessage.provider.connections()).toBe(1);
    });

    it('müvekkil e-postası: satır PENDING kalır, "belirsiz" denir, "tekrar deneyin" denmez; tek deneme', () => {
      expect(clientUnanswered.elapsedMs).toBeLessThan(BELOW_TRANSACTION_TIMEOUT_MS);
      expect(clientUnanswered.error?.getStatus?.()).toBe(400);
      expect(clientUnanswered.error?.message).toMatch(/belirsiz/i);
      expect(clientUnanswered.error?.message).not.toMatch(/tekrar deneyin/i);
      expect(clientUnansweredDouble.row).toMatchObject({ status: 'PENDING', errorMessage: null });
      expect(silentAfterMessage.client.received).toHaveLength(1);
      expect(silentAfterMessage.client.connections()).toBe(1);
    });

    it('büro içi bildirim: UNCERTAIN — "yeniden dene" anlamına gelen FAILED dönmez; tek deneme', () => {
      expect(tenantUnanswered.elapsedMs).toBeLessThan(BELOW_TRANSACTION_TIMEOUT_MS);
      expect(tenantUnanswered.value).toBe('UNCERTAIN');
      expect(silentAfterMessage.tenant.received).toHaveLength(1);
      expect(silentAfterMessage.tenant.connections()).toBe(1);
    });
  });

  it('her adımı ayrı ayrı sınırın altında ama toplamı uzun sunucu: sistem e-postası toplamda 5 sn dolmadan biter ve ileti SONRADAN da verilmez', () => {
    expect(providerSlowSteps.elapsedMs).toBeLessThan(BELOW_TRANSACTION_TIMEOUT_MS);
    expect(providerSlowSteps.value).toMatchObject({ success: false, provider: 'smtp', deliveryOutcome: 'REJECTED' });
    expect(slowSteps.received).toHaveLength(0);
    expect(slowSteps.connections()).toBe(1);
  });

  it('bağlantı reddi (gerçek nodemailer kodu ESOCKET ile ezer): üç taşıyıcı da kesin "gönderilmedi" der', async () => {
    const port = await closedLocalPort();
    const provider = await timed(() => providerOn(port).send({ to: 'alici@test.invalid', subject: 'Konu', text: 'Gövde' }));
    expect(provider.value).toMatchObject({ success: false, deliveryOutcome: 'REJECTED' });

    const client = notificationsOn(port);
    const sent = await timed(() => client.send());
    expect(sent.error?.getStatus?.()).toBe(503);
    expect(client.row).toMatchObject({ status: 'FAILED', errorMessage: 'smtp-temporarily-unavailable' });

    expect((await timed(() => notifierOn(port).sendEmail('buro-1', 'alici@test.invalid', 'Konu', 'Gövde'))).value).toBe('FAILED');
  });

  // R06i S18 (satır 19): "gönderilmedi" yalnız ileti sunucuya hiç verilmediyse söylenir. DATA yazıldığı andan sonra kopan
  // bağlantıda ileti ulaşmış olabilir; sonuç belirsizdir ve kendiliğinden ikinci deneme yapılmaz.
  it.each([
    ['greeting', 'FAILED'], ['ehlo', 'FAILED'], ['auth', 'FAILED'], ['mail', 'FAILED'], ['rcpt', 'FAILED'], ['data', 'UNCERTAIN'], ['message', 'UNCERTAIN'],
  ] as const)('bağlantı "%s" aşamasında koparsa sonuç %s; tek deneme, müvekkil satırı aynı kesinliği taşır', async (stage, expected) => {
    const server = await serve({ delays: { [stage]: 'drop' } });
    expect((await timed(() => notifierOn(server.port).sendEmail('buro-1', 'alici@test.invalid', 'Konu', 'Gövde'))).value).toBe(expected);
    expect(server.connections()).toBe(1);
    const client = notificationsOn(server.port);
    await timed(() => client.send());
    expect(client.row.status).toBe(expected === 'FAILED' ? 'FAILED' : 'PENDING');
    expect([server.connections(), server.accepted.length]).toEqual([2, 0]);
    // Sunucunun iletiyi bütünüyle aldığı tek aşama belirsiz sayılır: "gönderilmedi" denen hiçbir ileti sunucuya ulaşmamıştır
    if (expected === 'FAILED') expect(server.received).toEqual([]);
  }, 15_000);

  it('sunucunun geçici reddi (451): 503 + "tekrar deneyin"; kalıcı reddi (550): mevcut kesin ret davranışı', async () => {
    const temporary = await serve({ replies: { rcpt: '451 4.3.0 gecici olarak kabul edilmiyor' } });
    const first = notificationsOn(temporary.port);
    const temporaryResult = await timed(() => first.send());
    expect(temporaryResult.error?.getStatus?.()).toBe(503);
    expect(first.row).toMatchObject({ status: 'FAILED', errorMessage: 'smtp-temporarily-unavailable' });

    const permanent = await serve({ replies: { rcpt: '550 5.1.1 alici yok' } });
    const second = notificationsOn(permanent.port);
    const permanentResult = await timed(() => second.send());
    expect(permanentResult.error?.getStatus?.()).toBe(400);
    expect(permanentResult.error?.message).toMatch(/kesin red/i);
    expect(second.row.status).toBe('FAILED');
    expect(second.row.errorMessage).toContain('550');
  });

  it('sunucu olağan hızdayken üç taşıyıcı da gönderir', async () => {
    const server = await serve({});
    expect(await providerOn(server.port).send({ to: 'alici@test.invalid', subject: 'Konu', text: 'Gövde' }))
      .toMatchObject({ success: true, deliveryOutcome: 'ACCEPTED' });
    const client = notificationsOn(server.port);
    await expect(client.send()).resolves.toMatchObject({ success: true });
    expect(client.row.status).toBe('SENT');
    expect(await notifierOn(server.port).sendEmail('buro-1', 'alici@test.invalid', 'Konu', 'Gövde')).toBe('SENT');
    expect(server.accepted).toHaveLength(3);
  });

  it('SMTP sınaması yanıtsız sunucuda dakikalarca beklemez', async () => {
    const server = await serve({ delays: { greeting: LATE_MS } });
    const result = await timed(() => notificationsOn(server.port).service.testSmtpConnection('buro-1'));
    expect(result.error).toBeDefined();
    expect(result.elapsedMs).toBeLessThan(BELOW_TRANSACTION_TIMEOUT_MS);
  });

  it('toplu gönderim: ulaşılamayan sunucuda her alıcı sayılır; ileti "gönderilmedi, tekrar deneyin" der, belirsiz sonuç ayrı söylenir', async () => {
    const recipients = { client: { findMany: async () => [{ id: 'm-1', email: 'bir@test.invalid', displayName: 'Bir' }] }, clientNotification: { create: jest.fn() } };
    const bulk = async (port: number) =>
      (await new ClientNotificationService(recipients as any, { getFullSmtpSettings: async () => smtpSettings(port) } as any)
        .sendBulkEmail('buro-1', 'kullanici-1', { recipients: ['m-1'], subject: 'Konu', message: 'Metin', type: 'clients' })).details;

    const unreachable = await bulk(await closedLocalPort());
    expect(unreachable).toMatchObject({ sent: 0, failed: 1 });
    expect(unreachable.errors).toEqual([expect.stringMatching(/^bir@test\.invalid: .*gönderilmedi.*tekrar deneyin/i)]);

    const unanswered = await serve({ delays: { message: LATE_MS } });
    const uncertain = await bulk(unanswered.port);
    expect(uncertain).toMatchObject({ sent: 0, failed: 1 });
    expect(uncertain.errors).toEqual([expect.stringMatching(/^bir@test\.invalid: .*doğrulanamadı/i)]);
    expect(uncertain.errors[0]).not.toMatch(/tekrar deneyin/i);
    expect(unanswered.connections()).toBe(1);
  });
});
