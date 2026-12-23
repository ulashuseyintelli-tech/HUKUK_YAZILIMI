/**
 * K-EK-23 — dış gönderimin tek "kapalı" anahtarı ve canlı kipte sahte taşıyıcı yasağı.
 *
 * Gerçek nodemailer 127.0.0.1 üzerindeki sahte SMTP sunucusuna bağlanır; SMS sağlayıcısının HTTP çağrısı ikame edilir.
 * Kurulan her SMTP taşıyıcısı ve yapılan her HTTP çağrısı sayılır: reddedilen gönderimde ikisi de SIFIR olmalıdır.
 */
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { ClientNotificationService } from '../../client-notification/client-notification.service';
import { TenantNotifier } from '../../escalation/tenant-notifier.service';
import { EmailProviderService } from '../email-provider.service';
import { SmsProviderService } from '../sms-provider.service';
import { startScriptedSmtpServer, type ScriptedSmtpServer } from './scripted-smtp-server.fixture';

const nodemailer = require('nodemailer');

const RECIPIENT = 'alici@test.invalid';
const PHONE = '05001112233';
const MAIL = { to: RECIPIENT, subject: 'Konu', text: 'Gövde' };
const SWITCH = 'OUTBOUND_MESSAGING_DISABLED';

const configOf = (values: Record<string, string | undefined>) => ({ get: (key: string) => values[key] }) as unknown as ConfigService;

describe('K-EK-23 — gönderim anahtarı ve canlı kip denetimi', () => {
  const saved = { NODE_ENV: process.env.NODE_ENV, [SWITCH]: process.env[SWITCH] };
  const originalFetch = global.fetch;
  let server: ScriptedSmtpServer;
  let createTransport: jest.SpyInstance;
  let http: jest.Mock;
  let errorLog: jest.SpyInstance;
  let warnLog: jest.SpyInstance;

  beforeAll(async () => {
    server = await startScriptedSmtpServer();
  });
  afterAll(async () => {
    await server.close();
  });
  beforeEach(() => {
    delete process.env[SWITCH];
    server.received.length = 0;
    server.accepted.length = 0;
    createTransport = jest.spyOn(nodemailer, 'createTransport');
    http = jest.fn(async () => ({ ok: true, status: 200, headers: { get: () => 'http-1' }, text: async () => '00 123456', json: async () => ({ sid: 'sms-1' }) }));
    global.fetch = http as never;
    errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    warnLog = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const expectNoOutboundCall = () => {
    expect(createTransport).not.toHaveBeenCalled();
    expect(http).not.toHaveBeenCalled();
  };

  const smtpConfig = () => ({
    EMAIL_PROVIDER: 'smtp', EMAIL_FROM: 'buro@test.invalid', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(server.port), SMTP_USER: 'sentetik', SMTP_PASS: 'sentetik',
  });
  const smsConfig = { SMS_PROVIDER: 'netgsm', SMS_API_KEY: 'sentetik', SMS_API_SECRET: 'sentetik' };

  const officeSmtp = () => ({ smtpHost: '127.0.0.1', smtpPort: server.port, smtpSecure: false, smtpUser: 'sentetik', smtpPass: 'sentetik' });
  const officeSms = { smsProvider: 'NETGSM', smsApiKey: 'sentetik', smsApiSecret: 'sentetik', smsSender: 'BURO' };

  /** Büro ayarı verilmezse büronun ilgili kanalı yapılandırılmamış sayılır. */
  function office(over: { smtp?: Record<string, unknown> | null; sms?: Record<string, unknown> | null } = {}) {
    return {
      getFullSmtpSettings: async () => (over.smtp === undefined ? officeSmtp() : over.smtp ?? {}),
      getFullSmsSettings: async () => (over.sms === undefined ? officeSms : over.sms ?? {}),
    } as never;
  }

  function clientNotifications(settings = office()) {
    const rows: Array<Record<string, unknown>> = [
      { id: 'talep-eposta', tenantId: 'buro-1', status: 'PENDING', errorMessage: null },
      { id: 'talep-sms', tenantId: 'buro-1', status: 'PENDING', errorMessage: null },
    ];
    const change = async ({ where, data }: any) => {
      const row = rows.find((candidate) => candidate.id === where.id);
      return Object.assign(row!, data);
    };
    const client = { id: 'muvekkil-1', email: RECIPIENT, phone: PHONE, displayName: 'Sentetik Müvekkil', isActive: true, contacts: [] };
    const prisma: any = {
      client: { findFirst: async () => client, findMany: async () => [client] },
      clientNotification: {
        findFirst: async ({ where }: any) => rows.find((row) => row.id === where.id && row.status === 'PENDING') ?? null,
        create: async ({ data }: any) => {
          const row = { id: `yeni-${rows.length}`, ...data };
          rows.push(row);
          return row;
        },
        update: change,
        updateMany: change,
      },
    };
    const row = (id: string) => rows.find((candidate) => candidate.id === id);
    return { service: new ClientNotificationService(prisma, settings), rows, row };
  }

  const rejectionOf = (work: Promise<unknown>) => work.then(() => { throw new Error('gönderim reddedilmeliydi'); }, (error) => error);

  describe('canlı kipte e-posta ayarı eksikse gönderim reddedilir ve bildirilir', () => {
    const smtpWithout = (key: string) => ({ ...smtpConfig(), [key]: undefined });

    it.each<[string, () => Record<string, string | undefined>, string]>([
      ['hiç ayar yok', () => ({}), 'EMAIL_PROVIDER'],
      ['sahte sağlayıcı seçili', () => ({ ...smtpConfig(), EMAIL_PROVIDER: 'mock' }), 'EMAIL_PROVIDER'],
      ['tanınmayan yazım', () => ({ ...smtpConfig(), EMAIL_PROVIDER: 'SMTP' }), 'EMAIL_PROVIDER'],
      ['SMTP sunucusu yok', () => smtpWithout('SMTP_HOST'), 'SMTP_HOST'],
      ['SMTP kullanıcısı yok', () => smtpWithout('SMTP_USER'), 'SMTP_USER'],
      ['SMTP parolası yok', () => smtpWithout('SMTP_PASS'), 'SMTP_PASS'],
      ['SendGrid anahtarı yok', () => ({ EMAIL_PROVIDER: 'sendgrid' }), 'SENDGRID_API_KEY'],
      ['SES anahtarları yok', () => ({ EMAIL_PROVIDER: 'ses', AWS_ACCESS_KEY_ID: 'sentetik' }), 'AWS_SECRET_ACCESS_KEY'],
    ])('sistem e-postası — %s', async (_title, values, missing) => {
      process.env.NODE_ENV = 'production';
      const result = await new EmailProviderService(configOf(values())).send(MAIL);

      expect(result).toEqual({
        success: false, provider: values().EMAIL_PROVIDER ?? 'mock', deliveryOutcome: 'REJECTED',
        errorCode: 'EMAIL_PROVIDER_NOT_CONFIGURED', errorMessage: expect.stringMatching(/gönderilmedi/),
      });
      expectNoOutboundCall();
      const logged = JSON.stringify(errorLog.mock.calls);
      expect(logged).toContain(missing);
      expect(logged).not.toContain(RECIPIENT);
    });

    it('sistem SMS — sahte sağlayıcı başarı görünümü vermez', async () => {
      process.env.NODE_ENV = 'production';
      for (const values of [{}, { ...smsConfig, SMS_PROVIDER: 'NETGSM' }, { ...smsConfig, SMS_API_SECRET: undefined }]) {
        expect(await new SmsProviderService(configOf(values)).send(PHONE, 'Metin')).toMatchObject({ success: false, errorCode: 'SMS_PROVIDER_NOT_CONFIGURED' });
      }
      expectNoOutboundCall();
    });

    it('büro e-postası ve SMS — kullanıcı eksik ayarı görür; bildirim "gönderildi" olmaz', async () => {
      process.env.NODE_ENV = 'production';
      const { service, rows, row } = clientNotifications(office({ smtp: null, sms: null }));
      const email = await rejectionOf(service.sendEmail('buro-1', 'kullanici-1', { clientId: 'muvekkil-1', type: 'GENEL', subject: 'Konu', body: 'Gövde', reuseNotificationId: 'talep-eposta' }));
      expect(email.message).toMatch(/E-posta ayarları yapılandırılmamış/);
      const sms = await rejectionOf(service.sendSms('buro-1', 'kullanici-1', { clientId: 'muvekkil-1', type: 'GENEL', body: 'Metin' }));
      expect(sms.message).toMatch(/SMS ayarları yapılandırılmamış/);
      expect(row('talep-eposta')).toMatchObject({ status: 'FAILED', errorMessage: 'smtp-not-configured' });
      expect(rows.filter((candidate) => candidate.status === 'SENT')).toEqual([]);
      expect(await new TenantNotifier(office({ smtp: null, sms: null })).sendEmail('buro-1', RECIPIENT, 'Konu', '<p>Gövde</p>')).toBe('SKIPPED');
      expectNoOutboundCall();
    });

    it('sunucu açılırken eksik ayar günlüğe hata olarak düşer; ayar tamsa ya da canlı kip değilse düşmez', () => {
      process.env.NODE_ENV = 'production';
      (new EmailProviderService(configOf(smtpConfig())) as any).onModuleInit();
      expect(errorLog).not.toHaveBeenCalled();
      (new EmailProviderService(configOf({ EMAIL_PROVIDER: 'smtp' })) as any).onModuleInit();
      expect(JSON.stringify(errorLog.mock.calls)).toMatch(/SMTP_HOST, SMTP_USER, SMTP_PASS/);
      errorLog.mockClear();
      process.env.NODE_ENV = 'development';
      (new EmailProviderService(configOf({})) as any).onModuleInit();
      expect(errorLog).not.toHaveBeenCalled();
    });

    it('ayarı tam olan canlı kipte gönderim yapılır; geliştirme kipinde test sağlayıcısı çalışmayı sürdürür', async () => {
      process.env.NODE_ENV = 'production';
      expect(await new EmailProviderService(configOf(smtpConfig())).send(MAIL)).toMatchObject({ success: true, provider: 'smtp', deliveryOutcome: 'ACCEPTED' });
      expect(await new SmsProviderService(configOf(smsConfig)).send(PHONE, 'Metin')).toMatchObject({ success: true, provider: 'netgsm' });
      expect(server.accepted).toHaveLength(1);
      process.env.NODE_ENV = 'development';
      expect(await new EmailProviderService(configOf({})).send(MAIL)).toMatchObject({ success: true, provider: 'mock' });
      expect(server.accepted).toHaveLength(1);
    });
  });

  describe('tek "gönderim kapalı" anahtarı', () => {
    it('kapalıyken dört taşıyıcıdan hiçbiri dışarı çağrı yapmaz; hiçbiri başarı bildirmez', async () => {
      process.env[SWITCH] = 'true';
      const connections = server.connections();

      expect(await new EmailProviderService(configOf(smtpConfig())).send(MAIL)).toMatchObject({
        success: false, provider: 'smtp', deliveryOutcome: 'REJECTED', errorCode: 'OUTBOUND_MESSAGING_DISABLED', errorMessage: expect.stringMatching(/^Gönderim kapalı/),
      });
      expect(await new EmailProviderService(configOf({})).send(MAIL)).toMatchObject({ success: false, errorCode: 'OUTBOUND_MESSAGING_DISABLED' });
      expect(await new SmsProviderService(configOf(smsConfig)).send(PHONE, 'Metin')).toMatchObject({ success: false, errorCode: 'OUTBOUND_MESSAGING_DISABLED' });

      const notifier = new TenantNotifier(office());
      expect(await notifier.sendEmail('buro-1', RECIPIENT, 'Konu', '<p>Gövde</p>')).toBe('SKIPPED');
      expect(await notifier.sendSms('buro-1', PHONE, 'Metin')).toBe('SKIPPED');
      expect(warnLog).toHaveBeenCalledTimes(2);

      const { service, rows, row } = clientNotifications();
      const base = { clientId: 'muvekkil-1', type: 'GENEL' };
      const refusals = [
        service.sendEmail('buro-1', 'kullanici-1', { ...base, subject: 'Konu', body: 'Gövde' }),
        service.sendEmail('buro-1', 'kullanici-1', { ...base, subject: 'Konu', body: 'Gövde', reuseNotificationId: 'talep-eposta' }),
        service.sendSms('buro-1', 'kullanici-1', { ...base, body: 'Metin' }),
        service.sendSms('buro-1', 'kullanici-1', { ...base, body: 'Metin' }, { notificationId: 'talep-sms', dedupeKey: 'anahtar' }),
        service.sendBulkEmail('buro-1', 'kullanici-1', { recipients: ['muvekkil-1'], subject: 'Konu', message: 'Metin', type: 'clients' }),
      ];
      for (const refusal of refusals) {
        const error = await rejectionOf(refusal);
        expect([error.getStatus?.(), error.getResponse?.()]).toEqual([503, {
          code: 'OUTBOUND_MESSAGING_DISABLED', retryable: false, message: expect.stringMatching(/^Gönderim kapalı: .*İleti gönderilmedi/),
        }]);
      }
      // Önceden ayrılmış satırlar kesin sonuçla kapanır; ret için yeni satır açılmaz.
      expect(row('talep-eposta')).toMatchObject({ status: 'FAILED', errorMessage: 'outbound-disabled' });
      expect(row('talep-sms')).toMatchObject({ status: 'FAILED', errorMessage: 'outbound-disabled' });
      expect(rows).toHaveLength(2);

      expect(await service.testSend('buro-1', 'kullanici-1', { clientId: 'muvekkil-1', channel: 'EMAIL' })).toMatchObject({
        success: false, status: 'FAILED', errorMessage: expect.stringMatching(/^Gönderim kapalı/),
      });
      expectNoOutboundCall();
      expect(server.connections()).toBe(connections);
    });

    it('aynı düzenekte anahtar açıkken gönderim yapılır (denetimin boş geçmediğinin kanıtı)', async () => {
      const { service, rows } = clientNotifications();
      const base = { clientId: 'muvekkil-1', type: 'GENEL' };
      await service.sendEmail('buro-1', 'kullanici-1', { ...base, subject: 'Konu', body: 'Gövde' });
      await service.sendSms('buro-1', 'kullanici-1', { ...base, body: 'Metin' });
      await service.sendBulkEmail('buro-1', 'kullanici-1', { recipients: ['muvekkil-1'], subject: 'Konu', message: 'Metin', type: 'clients' });
      const notifier = new TenantNotifier(office());
      expect(await notifier.sendEmail('buro-1', RECIPIENT, 'Konu', '<p>Gövde</p>')).toBe('SENT');
      expect(await notifier.sendSms('buro-1', PHONE, 'Metin')).toBe('SENT');
      expect(server.accepted).toHaveLength(3);
      expect(http).toHaveBeenCalledTimes(2);
      expect(rows.filter((row) => row.status === 'SENT')).toHaveLength(3);
    });

    it.each([['', true], ['0', true], ['false', true], [' Off ', true], ['no', true], ['true', false], ['1', false], ['evet', false], ['kapali', false]])(
      'anahtar "%s" → gönderim açık mı: %s (tanınmayan değer kapalı sayılır)', async (value, open) => {
        process.env[SWITCH] = value;
        expect((await new EmailProviderService(configOf({})).send(MAIL)).success).toBe(open);
      });

    it('e-posta / SMS çıkışı yapan her dosya anahtara bağlıdır: yeni bir çıkış yolu anahtarı atlayamaz', () => {
      const root = join(__dirname, '..', '..', '..');
      const OUTBOUND = /createTransport\(|api\.sendgrid\.com|@aws-sdk\/client-ses|netgsm\.com\.tr\/sms|iletimerkezi\.com\/v1\/send-sms|api\.twilio\.com|graph\.facebook\.com/;
      const sources = (readdirSync(root, { recursive: true }) as string[])
        .filter((path) => path.endsWith('.ts') && !path.endsWith('.spec.ts') && !path.split(sep).includes('__tests__'))
        .map((path) => join(root, path));
      const senders = sources.filter((path) => OUTBOUND.test(readFileSync(path, 'utf8').replace(/^\s*\*.*$/gm, '')));
      expect(senders.map((path) => relative(root, path).split(sep).join('/')).sort()).toEqual([
        'modules/client-notification/client-notification.service.ts',
        'modules/escalation/tenant-notifier.service.ts',
        'modules/notification/email-provider.service.ts',
        'modules/notification/sms-provider.service.ts',
      ]);
      for (const path of senders) expect(readFileSync(path, 'utf8')).toMatch(/isOutboundMessagingDisabled\(\)|refusedBeforeProvider\(/);
    });
  });
});
