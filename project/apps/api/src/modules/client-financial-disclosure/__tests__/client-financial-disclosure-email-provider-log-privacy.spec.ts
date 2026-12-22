/**
 * F09 R03 PR-2 — ORTAK E-POSTA SAĞLAYICISI GÜNLÜK MAHREMİYETİ (gerçek `EmailProviderService`, saf test).
 *
 * Kural: alıcı adresi ve ham hata nesnesi günlüğe YAZILMAZ. Hata için yalnız sınıf adı + kapalı biçimli güvenli
 * kod yazılır (ileti, sunucu yanıtı, komut ve yığın alıcı adresini taşıyabilir). Davranış, dönüş değerleri ve
 * sağlayıcı seçimi DEĞİŞMEZ — aşağıda her yol için ayrıca kilitlenir.
 *
 * Dış çağrılar (nodemailer / fetch / AWS SDK) test katmanında kontrollü biçimde taklit edilir; servis taklit
 * EDİLMEZ, gerçek e-posta gönderilmez. Adresler sentetiktir.
 */
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { EmailProviderService } from '../../notification/email-provider.service';

const sendMailMock = jest.fn();
jest.mock('nodemailer', () => ({
  createTransport: jest.fn(() => ({ sendMail: (...args: any[]) => sendMailMock(...args) })),
}));

const sesSendMock = jest.fn();
jest.mock(
  '@aws-sdk/client-ses',
  () => ({
    SESClient: jest.fn(() => ({ send: (...args: any[]) => sesSendMock(...args) })),
    SendEmailCommand: jest.fn((input: unknown) => ({ input })),
  }),
  { virtual: true },
);

const RECIPIENT = 'sentetik.alici@example.test';
const LOCAL_PART = 'sentetik.alici';
const OPTIONS = { to: RECIPIENT, subject: 'Sentetik konu', text: 'Sentetik gövde' };

function buildProvider(provider: string): EmailProviderService {
  const values: Record<string, string> = {
    EMAIL_PROVIDER: provider,
    EMAIL_FROM: 'noreply@test.invalid',
    EMAIL_FROM_NAME: 'Test Buro',
    SMTP_HOST: 'smtp.test.invalid',
    SMTP_PORT: '587',
    SMTP_USER: 'user',
    SMTP_PASS: 'pass',
    SENDGRID_API_KEY: 'sentetik-anahtar',
  };
  return new EmailProviderService({ get: (key: string) => values[key] } as unknown as ConfigService);
}

/** Alıcı adresini ileti, yanıt, komut, ret listesi ve yığında taşıyan taşıma hatası (nodemailer biçimi). */
function leakyError(fields: Record<string, unknown>): Error {
  const error = new Error(`550 5.1.1 <${RECIPIENT}>: Recipient address rejected`);
  error.stack = `Error: RCPT TO:<${RECIPIENT}>\n    at sentetik`;
  return Object.assign(error, {
    response: `550 5.1.1 <${RECIPIENT}> user unknown`,
    command: `RCPT TO:<${RECIPIENT}>`,
    rejected: [RECIPIENT],
    ...fields,
  });
}

describe('F09 R03 PR-2 — e-posta sağlayıcısı alıcı adresini ve ham hata nesnesini günlüğe yazmaz', () => {
  const spies = (['log', 'error', 'warn', 'debug', 'verbose'] as const).map((level) =>
    jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined),
  );
  const originalFetch = global.fetch;

  /** Günlüğe giden BÜTÜN argümanlar; nesneler kendi alanları, ileti ve yığınla birlikte düzleştirilir. */
  const logged = (): { args: unknown[]; flat: string } => {
    const args = spies.flatMap((spy) => spy.mock.calls.flat());
    const flat = args
      .map((arg) => {
        if (typeof arg === 'string') return arg;
        if (arg instanceof Error) {
          return [arg.name, arg.message, arg.stack, JSON.stringify(arg, Object.getOwnPropertyNames(arg))].join(' ');
        }
        return JSON.stringify(arg);
      })
      .join('\n');
    return { args, flat };
  };

  const assertNoRecipientAndNoRawError = () => {
    const { args, flat } = logged();
    expect(args.length).toBeGreaterThan(0);
    expect(flat).not.toContain(RECIPIENT);
    expect(flat).not.toContain(LOCAL_PART);
    // Ham hata nesnesi (ya da herhangi bir nesne) günlük argümanı olamaz: yalnız düz metin.
    for (const arg of args) expect(typeof arg).toBe('string');
    return flat;
  };

  beforeEach(() => {
    for (const spy of spies) spy.mockClear();
    sendMailMock.mockReset();
    sesSendMock.mockReset();
  });

  afterAll(() => {
    for (const spy of spies) spy.mockRestore();
    global.fetch = originalFetch;
  });

  it('SMTP başarı: günlükte alıcı adresi yok; dönüş değeri değişmedi', async () => {
    sendMailMock.mockResolvedValue({ messageId: 'smtp-1' });
    const result = await buildProvider('smtp').send(OPTIONS);
    expect(result).toEqual({ success: true, messageId: 'smtp-1', provider: 'smtp', deliveryOutcome: 'ACCEPTED' });
    // Taşımaya giden adres aynen korunur (yalnız günlük değişti).
    expect(sendMailMock).toHaveBeenCalledWith(expect.objectContaining({ to: RECIPIENT }));
    const flat = assertNoRecipientAndNoRawError();
    expect(flat).toContain('smtp');
  });

  it('SMTP hata: ham hata yerine sınıf adı + güvenli kod; dönüş değerleri (errorCode, errorMessage, deliveryOutcome) değişmedi', async () => {
    const error = leakyError({ code: 'EENVELOPE', responseCode: 550 });
    sendMailMock.mockRejectedValue(error);
    const result = await buildProvider('smtp').send(OPTIONS);
    expect(result).toEqual({
      success: false, errorCode: 'EENVELOPE', errorMessage: error.message, provider: 'smtp', deliveryOutcome: 'REJECTED',
    });
    const flat = assertNoRecipientAndNoRawError();
    expect(flat).toContain('Error');
    expect(flat).toContain('EENVELOPE');
    expect(flat).not.toContain('Recipient address rejected');
    expect(flat).not.toContain('RCPT TO');
  });

  it('SMTP hata: kapalı biçime uymayan kod (adres taşıyan serbest metin) günlüğe yazılmaz', async () => {
    sendMailMock.mockRejectedValue(leakyError({ code: `REJECT <${RECIPIENT}>` }));
    const result = await buildProvider('smtp').send(OPTIONS);
    // Dönüş sözleşmesi korunur: çağıran ham kodu almaya devam eder.
    expect(result.errorCode).toBe(`REJECT <${RECIPIENT}>`);
    expect(result.deliveryOutcome).toBe('INDETERMINATE');
    const flat = assertNoRecipientAndNoRawError();
    expect(flat).toContain('UNKNOWN');
  });

  it('SMTP hata: Error olmayan değer fırlatılsa da günlük düz metin ve adressiz kalır', async () => {
    sendMailMock.mockRejectedValue({ code: 'ETIMEDOUT', message: `timeout for ${RECIPIENT}` });
    const result = await buildProvider('smtp').send(OPTIONS);
    expect(result.errorCode).toBe('ETIMEDOUT');
    expect(result.deliveryOutcome).toBe('INDETERMINATE');
    const flat = assertNoRecipientAndNoRawError();
    expect(flat).toContain('ETIMEDOUT');
  });

  it('SendGrid ağ hatası: ham hata yerine sınıf adı + güvenli kod; dönüş değeri değişmedi', async () => {
    const error = Object.assign(new TypeError(`fetch failed for ${RECIPIENT}`), { code: 'ECONNRESET' });
    global.fetch = jest.fn().mockRejectedValue(error) as unknown as typeof fetch;
    const result = await buildProvider('sendgrid').send(OPTIONS);
    expect(result).toEqual({
      success: false, errorCode: 'NETWORK_ERROR', errorMessage: error.message, provider: 'sendgrid', deliveryOutcome: 'INDETERMINATE',
    });
    const flat = assertNoRecipientAndNoRawError();
    expect(flat).toContain('TypeError');
    expect(flat).toContain('ECONNRESET');
  });

  it('AWS SES hata: ham hata yerine sınıf adı + güvenli kod; dönüş değeri değişmedi', async () => {
    const error = Object.assign(new Error(`Address ${RECIPIENT} is not verified`), { name: 'MessageRejected', code: 'MessageRejected' });
    sesSendMock.mockRejectedValue(error);
    const result = await buildProvider('ses').send(OPTIONS);
    expect(result).toEqual({
      success: false, errorCode: 'MessageRejected', errorMessage: error.message, provider: 'ses', deliveryOutcome: 'INDETERMINATE',
    });
    const flat = assertNoRecipientAndNoRawError();
    expect(flat).toContain('MessageRejected');
    expect(flat).not.toContain('is not verified');
  });

  it('sahte sağlayıcı: günlükte alıcı adresi yok; dönüş değeri değişmedi', async () => {
    const result = await buildProvider('mock').send(OPTIONS);
    expect(result).toMatchObject({ success: true, provider: 'mock', deliveryOutcome: 'ACCEPTED' });
    expect(result.messageId).toMatch(/^MOCK-/);
    assertNoRecipientAndNoRawError();
  });

  // FINAL-R01 B07 — sahte taşıyıcı (varsayılan ve tanınmayan sağlayıcı adının düştüğü yol) konu ve gövdeyi
  // günlüğe YAZMAZ. Davet / parola sıfırlama gövdesi tek kullanımlık bağlantıyla başlar; ilk 100 karakter
  // belirtecin bir bölümünü taşır. Günlüğe yalnız uzunluk ve biçim özeti girer; dönüş değeri değişmez.
  describe('FINAL-R01 B07 — sahte taşıyıcı günlüğünde konu ve gövde yok', () => {
    const SUBJECT = 'KONU-SENTETIK-7f3a Parola sıfırlama';
    const TOKEN = 'BELIRTEC-SENTETIK-0f9e8d7c6b5a';
    const TEXT = `Parolanızı sıfırlamak için: https://uygulama.example.test/sifre#token=${TOKEN} GOVDE-SENTETIK-METIN`;
    const HTML = `<p>GOVDE-SENTETIK-HTML <a href="https://uygulama.example.test/sifre#token=${TOKEN}">bağlantı</a></p>`;

    /** Konu, gövde ve gömülü belirteç günlükte alt dizgi olarak YOK (ön ekler dahil). */
    const assertNoContent = (flat: string, bodies: string[]) => {
      expect(flat).not.toContain(SUBJECT);
      expect(flat).not.toContain('KONU-SENTETIK');
      expect(flat).not.toContain(TOKEN);
      expect(flat).not.toContain('BELIRTEC');
      expect(flat).not.toContain('example.test');
      for (const body of bodies) {
        expect(flat).not.toContain(body);
        expect(flat).not.toContain(body.substring(0, 100));
        expect(flat).not.toContain(body.substring(0, 12));
      }
      expect(flat).not.toContain('GOVDE-SENTETIK');
    };

    const expectMockResult = (result: Awaited<ReturnType<EmailProviderService['send']>>) => {
      expect(Object.keys(result).sort()).toEqual(['deliveryOutcome', 'messageId', 'provider', 'success']);
      expect(result).toMatchObject({ success: true, provider: 'mock', deliveryOutcome: 'ACCEPTED' });
      expect(result.messageId).toMatch(/^MOCK-\d+$/);
    };

    it('olumlu: günlükte uzunluk ve biçim özeti var; dönüş değeri değişmedi', async () => {
      const result = await buildProvider('mock').send({ to: RECIPIENT, subject: SUBJECT, text: TEXT });
      expectMockResult(result);
      const flat = assertNoRecipientAndNoRawError();
      expect(flat).toContain('[MOCK EMAIL]');
      expect(flat).toContain(`subjectLength=${SUBJECT.length}`);
      expect(flat).toContain(`bodyLength=${TEXT.length}`);
      expect(flat).toContain('hasText=true');
      expect(flat).toContain('hasHtml=false');
    });

    it('olumsuz (düz metin): konu, gövde ve gömülü belirteç günlükte yok', async () => {
      const result = await buildProvider('mock').send({ to: RECIPIENT, subject: SUBJECT, text: TEXT });
      expectMockResult(result);
      assertNoContent(assertNoRecipientAndNoRawError(), [TEXT]);
    });

    it('olumsuz (yalnız HTML): konu, HTML gövde ve gömülü belirteç günlükte yok', async () => {
      const result = await buildProvider('mock').send({ to: RECIPIENT, subject: SUBJECT, html: HTML });
      expectMockResult(result);
      const flat = assertNoRecipientAndNoRawError();
      assertNoContent(flat, [HTML]);
      expect(flat).toContain(`bodyLength=${HTML.length}`);
      expect(flat).toContain('hasText=false');
      expect(flat).toContain('hasHtml=true');
    });

    it('olumsuz (metin + HTML birlikte): iki gövde de günlükte yok', async () => {
      const result = await buildProvider('mock').send({ to: RECIPIENT, subject: SUBJECT, text: TEXT, html: HTML });
      expectMockResult(result);
      const flat = assertNoRecipientAndNoRawError();
      assertNoContent(flat, [TEXT, HTML]);
      expect(flat).toContain('hasText=true');
      expect(flat).toContain('hasHtml=true');
    });

    it('karşı örnek: tanınmayan / boş sağlayıcı adı da sahte yola düşer ve içerik yine günlükte yok', async () => {
      for (const provider of ['SMTP ', 'bilinmeyen', '']) {
        for (const spy of spies) spy.mockClear();
        const result = await buildProvider(provider).send({ to: RECIPIENT, subject: SUBJECT, text: TEXT, html: HTML });
        expectMockResult(result);
        assertNoContent(assertNoRecipientAndNoRawError(), [TEXT, HTML]);
      }
      expect(sendMailMock).not.toHaveBeenCalled();
      expect(sesSendMock).not.toHaveBeenCalled();
    });

    it('karşı örnek: gövde hiç yoksa özet sıfır uzunluk yazar, hata atmaz', async () => {
      const result = await buildProvider('mock').send({ to: RECIPIENT, subject: SUBJECT });
      expectMockResult(result);
      const flat = assertNoRecipientAndNoRawError();
      expect(flat).toContain('bodyLength=0');
      expect(flat).toContain('hasText=false');
      expect(flat).toContain('hasHtml=false');
      expect(flat).not.toContain('KONU-SENTETIK');
    });
  });

  it('geçersiz adres: taşıma çağrısı yok, günlükte adres yok (olumsuz yol değişmedi)', async () => {
    const result = await buildProvider('smtp').send({ ...OPTIONS, to: `${LOCAL_PART} example.test` });
    expect(result).toMatchObject({ success: false, errorCode: 'INVALID_EMAIL', deliveryOutcome: 'REJECTED' });
    expect(sendMailMock).not.toHaveBeenCalled();
    expect(logged().flat).not.toContain(LOCAL_PART);
  });
});
