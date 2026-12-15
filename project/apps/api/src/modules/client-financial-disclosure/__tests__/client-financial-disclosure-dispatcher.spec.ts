import { Test } from '@nestjs/testing';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../../prisma/prisma.service';
import { EmailProviderService } from '../../notification/email-provider.service';
import {
  ClientFinancialDisclosureEmailDispatcher,
  classifyDispatchFailure,
  isDispatchableRecipient,
} from '../client-financial-disclosure-email-dispatcher';
import { ClientFinancialDisclosureModule } from '../client-financial-disclosure.module';
import { ClientFinancialDisclosurePublicationService } from '../client-financial-disclosure-publication.service';
import { DISCLOSURE_NOTIFICATION_DISPATCHER } from '../client-financial-disclosure.tokens';
import {
  CLIENT_FINANCIAL_DISCLOSURE_APPROVED_PROVIDERS,
  isClientFinancialDisclosureApprovedDispatchReceipt,
  isClientFinancialDisclosureApprovedProvider,
} from '../client-financial-disclosure-publication.contract';
import type { DisclosureNotificationDispatcher } from '../client-financial-disclosure-publication.contract';
import { UnconfiguredDisclosureNotificationDispatcher } from '../unconfigured-disclosure-dispatcher';
import { loadDisclosureDeliveryEvidence, type DisclosureDeliveryEvidenceVersion } from '../client-financial-disclosure-delivery-evidence';

describe('CL-R10 attempt-bound delivery evidence', () => {
  const when = new Date('2026-11-13T00:00:00Z');
  const v: DisclosureDeliveryEvidenceVersion = {
    id: 'version', tenantId: 'tenant', disclosureId: 'root', version: 1, status: 'SEND_FAILED',
    sendRequestedAt: when, sendFailureCode: 'SMTP_550', providerMessageId: null, providerAcceptedAt: null, publishedAt: null,
  };
  const attempt = { disclosureId: 'root', version: 1, provider: 'smtp', sendRequestedAt: when.toISOString() };
  const metadata = { ...attempt, deliveryOutcome: 'REJECTED', failureCode: 'SMTP_550' };
  const failure = { tenantId: 'tenant', entityId: 'version', action: 'CLIENT_FINANCIAL_DISCLOSURE_SEND_FAILED', metadata };
  const accepted = { ...v, status: 'SEND_PENDING', sendFailureCode: null, providerMessageId: 'message', providerAcceptedAt: when };
  const sent = {
    ...failure, action: 'CLIENT_FINANCIAL_DISCLOSURE_SENT',
    metadata: { ...attempt, providerMessageId: 'message', providerAcceptedAt: when.toISOString() },
  };
  const evidence = async (version: DisclosureDeliveryEvidenceVersion, audits: unknown[], provider: string | null = 'smtp') => {
    const findMany = jest.fn().mockResolvedValue(audits);
    const result = await loadDisclosureDeliveryEvidence({ auditLog: { findMany } } as any, [version], provider ?? undefined);
    if (version.sendRequestedAt) expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ actorType: 'SYSTEM', decisionResult: 'ALLOWED', entityType: 'ClientFinancialDisclosureVersion' }) }));
    return result.get(version.id);
  };
  it('only explicit, same-attempt definite rejection authorizes resend', async () => {
    expect(await evidence(v, [failure])).toBe('REJECTED');
    expect(await evidence(v, [])).toBe('UNKNOWN');
    expect(await evidence(v, [{ ...failure, metadata: { ...metadata, deliveryOutcome: undefined } }])).toBe('UNKNOWN');
  });
  it.each([
    { tenantId: 'other' }, { entityId: 'other' },
    { metadata: { ...metadata, provider: 'mock' } }, { metadata: { ...metadata, provider: 'ses' } },
    { metadata: { ...metadata, version: 2 } }, { metadata: { ...metadata, disclosureId: 'other' } },
    { metadata: { ...metadata, sendRequestedAt: '2026-11-12T00:00:00Z' } },
    { metadata: { ...metadata, failureCode: 'ETIMEDOUT' } },
  ])('rejects mismatched proof %j', async change => {
    expect(await evidence(v, [{ ...failure, ...change }])).toBe('UNKNOWN');
  });
  it('conflicting same-time outcomes cannot reuse an older rejection', async () => {
    expect(await evidence(v, [failure, { ...failure, metadata: { ...metadata, deliveryOutcome: 'INDETERMINATE' } }])).toBe('UNKNOWN');
  });
  it('accepted fields alone are not proof; exact atomic SENT evidence is required', async () => {
    expect(await evidence(accepted, [])).toBe('UNKNOWN');
    expect(await evidence(accepted, [sent])).toBe('ACCEPTED');
    expect(await evidence(accepted, [{ ...sent, metadata: { ...sent.metadata, providerMessageId: 'wrong' } }])).toBe('UNKNOWN');
    expect(await evidence({ ...accepted, providerAcceptedAt: new Date(when.getTime() + 1) }, [sent])).toBe('UNKNOWN');
  });
  it('a same-attempt failure contradicts an exact SENT receipt in either order', async () => {
    expect(await evidence(accepted, [sent, failure])).toBe('UNKNOWN');
    expect(await evidence(accepted, [failure, sent], null)).toBe('UNKNOWN');
  });
  it('a configured SMTP rejection cannot hide a same-attempt SES acceptance', async () => {
    const ses = { ...sent, metadata: { ...sent.metadata, provider: 'ses' } };
    expect(await evidence(v, [failure, ses])).toBe('UNKNOWN');
    expect(await evidence(v, [ses, failure], null)).toBe('UNKNOWN');
  });
  it.each([
    { provider: 'ses' }, { provider: 'mock' }, { provider: undefined },
    { providerMessageId: 'different' }, { providerAcceptedAt: new Date(when.getTime() + 1).toISOString() },
    { deliveryOutcome: 'REJECTED' },
  ])('a conflicting SENT record invalidates the attempt in command and office reads %j', async change => {
    const conflict = { ...sent, metadata: { ...sent.metadata, ...change } };
    expect(await evidence(accepted, [sent, conflict])).toBe('UNKNOWN');
    expect(await evidence(accepted, [conflict, sent], null)).toBe('UNKNOWN');
  });
  it('rejects conflicting providers even when both report the same failure', async () => {
    const ses = { ...failure, metadata: { ...metadata, provider: 'ses' } };
    expect(await evidence(v, [ses, failure], null)).toBe('UNKNOWN');
    expect(await evidence(v, [failure, ses])).toBe('UNKNOWN');
    expect(await evidence(v, [ses], null)).toBe('REJECTED');
  });
  it('isolates unrelated records and preserves consistent evidence', async () => {
    const unrelated = [
      { ...sent, tenantId: 'other' }, { ...sent, entityId: 'other' },
      { ...sent, metadata: { ...sent.metadata, disclosureId: 'other' } },
      { ...sent, metadata: { ...sent.metadata, version: 2 } },
      { ...sent, metadata: { ...sent.metadata, sendRequestedAt: new Date(when.getTime() - 1).toISOString() } },
    ];
    expect(await evidence(v, [...unrelated, failure, failure])).toBe('REJECTED');
    expect(await evidence(accepted, [sent, sent], null)).toBe('ACCEPTED');
  });
});

/**
 * CLIENT-FD-ACT-R01-I04 — dispatcher adapter suite.
 *
 * GERÇEK infrastructure sınıfı (`EmailProviderService`) ile çalışır; yalnız `ConfigService`
 * ve provider'ın ağ çağrısı yapan private dallarına GİRİLMEZ — `send` seviyesinde
 * deterministik sahte ile kesilir. GERÇEK E-POSTA GÖNDERİLMEZ.
 */
const makeProvider = (name: string) =>
  new EmailProviderService({
    get: (key: string) => (key === 'EMAIL_PROVIDER' ? name : undefined),
  } as unknown as ConfigService);

const prismaStub = { $transaction: jest.fn(), $executeRaw: jest.fn() } as unknown as PrismaService;

const compileWith = (providerName: string) =>
  Test.createTestingModule({ imports: [ClientFinancialDisclosureModule] })
    .overrideProvider(PrismaService)
    .useValue(prismaStub)
    .overrideProvider(EmailProviderService)
    .useValue(makeProvider(providerName))
    .compile();

describe('CLIENT-FD-ACT-R01-I04 — dispatcher adapter', () => {
  it.each(['REJECTED', 'INDETERMINATE'] as const)('CL-R10 transports existing %s certainty independently of retryable', async deliveryOutcome => {
    const email = makeProvider('smtp');
    jest.spyOn(email, 'send').mockResolvedValue({ success: false, provider: 'smtp', errorCode: 'ETIMEDOUT', deliveryOutcome });
    const result = await new ClientFinancialDisclosureEmailDispatcher(email).send({ to: 'client@example.test', subject: 'subject', text: 'text' });
    expect(result.deliveryOutcome).toBe(deliveryOutcome);
    expect(result.retryable).toBe(true);
  });
  // ── provider adi ────────────────────────────────────────────────────────────
  it('[1] provider adı UYDURULMAZ — EmailProviderService’in kendi değeridir', () => {
    for (const name of ['smtp', 'sendgrid', 'ses', 'mock']) {
      const d = new ClientFinancialDisclosureEmailDispatcher(makeProvider(name));
      expect(d.providerName).toBe(name);
    }
    // EMAIL_PROVIDER tanimsizsa canonical varsayilan 'mock'tur (onayli DEGIL).
    expect(new ClientFinancialDisclosureEmailDispatcher(makeProvider(undefined as never)).providerName).toBe('mock');
  });

  // ── composition secimi ──────────────────────────────────────────────────────
  it('[2] onaylı provider + yayınlama AÇIK iken GERÇEK adapter bağlanır', async () => {
    // I05: dispatcher secimi artik yayinlama bayragina da tabidir; bu test adapter'in
    // KENDISINI izole eder, bayrak kapisi ayri activation suite'inde ([5]-[8]) kanitlanir.
    process.env.CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_ENABLED = 'true';
    for (const name of CLIENT_FINANCIAL_DISCLOSURE_APPROVED_PROVIDERS) {
      const moduleRef = await compileWith(name);
      const d = moduleRef.get<DisclosureNotificationDispatcher>(DISCLOSURE_NOTIFICATION_DISPATCHER);
      expect(d).toBeInstanceOf(ClientFinancialDisclosureEmailDispatcher);
      expect(d.providerName).toBe(name);
      await moduleRef.close();
    }
    delete process.env.CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_ENABLED;
  });

  it('[3] onaysız/mock provider’da FAIL-CLOSED varsayılan KORUNUR', async () => {
    process.env.CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_ENABLED = 'true';
    for (const name of ['mock', '', 'console', 'fake-smtp', 'SMTP', ' smtp ', 'SendGrid', 'SES']) {
      const moduleRef = await compileWith(name);
      const d = moduleRef.get<DisclosureNotificationDispatcher>(DISCLOSURE_NOTIFICATION_DISPATCHER);
      expect(d).toBeInstanceOf(UnconfiguredDisclosureNotificationDispatcher);
      expect([...CLIENT_FINANCIAL_DISCLOSURE_APPROVED_PROVIDERS]).not.toContain(d.providerName);
      await moduleRef.close();
    }
    delete process.env.CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_ENABLED;
  });

  it('[4] allowlist EXACT smtp/sendgrid/ses; yaklaşık adlar ve mock kabul kanıtı reddedilir', () => {
    expect([...CLIENT_FINANCIAL_DISCLOSURE_APPROVED_PROVIDERS]).toEqual(['smtp', 'sendgrid', 'ses']);
    for (const name of CLIENT_FINANCIAL_DISCLOSURE_APPROVED_PROVIDERS) {
      expect(isClientFinancialDisclosureApprovedProvider(name)).toBe(true);
      expect(isClientFinancialDisclosureApprovedDispatchReceipt(name, name)).toBe(true);
      expect(isClientFinancialDisclosureApprovedDispatchReceipt(name, 'mock')).toBe(false);
    }
    for (const name of ['mock', '', 'SMTP', ' smtp ', 'SendGrid', 'SES', undefined]) {
      expect(isClientFinancialDisclosureApprovedProvider(name)).toBe(false);
    }
  });

  it('[4b] domain guard onaysız/normalize edilebilir provider’ı DB ve dispatcher’dan önce reddeder', async () => {
    for (const providerName of ['mock', 'SMTP', ' smtp ', 'SendGrid', 'SES']) {
      const transaction = jest.fn();
      const send = jest.fn();
      const service = new ClientFinancialDisclosurePublicationService(
        { $transaction: transaction } as unknown as PrismaService,
        { providerName, send },
      );
      await expect(service.dispatchAndPublish({
        tenantId: 'tenant-opaque',
        disclosureVersionId: 'version-opaque',
        actorUserId: 'actor-opaque',
      })).rejects.toMatchObject({ code: 'DISCLOSURE_PUBLICATION_PROVIDER_NOT_PRODUCTION' });
      expect(transaction).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    }
  });

  it('[5] provider yapılandırılmamış olsa bile BOOT ÇÖKMEZ', async () => {
    await expect(compileWith('mock')).resolves.toBeDefined();
  });

  // ── gonderim semantigi ──────────────────────────────────────────────────────
  const dispatcherWith = (reply: unknown, spy = jest.fn()) => {
    const provider = makeProvider('smtp');
    jest.spyOn(provider, 'send').mockImplementation(async (o) => {
      spy(o);
      return reply as never;
    });
    return { dispatcher: new ClientFinancialDisclosureEmailDispatcher(provider), spy };
  };

  it('[6] başarılı gönderim provider message ID’sini taşır ve provider TAM BİR KEZ çağrılır', async () => {
    const { dispatcher, spy } = dispatcherWith({ success: true, messageId: '<abc@smtp>', provider: 'smtp' });
    const r = await dispatcher.send({ to: 'client@example.test', subject: 'Bildirim', text: 'icerik' });
    expect(r.success).toBe(true);
    expect(r.messageId).toBe('<abc@smtp>');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0]).toEqual({ to: 'client@example.test', subject: 'Bildirim', text: 'icerik' });
  });

  it('[7] message ID’siz "başarı" REDDEDİLİR — adapter başarı TAKLİT ETMEZ', async () => {
    for (const reply of [
      { success: true, provider: 'smtp' },
      { success: true, messageId: '', provider: 'smtp' },
      { success: true, messageId: '   ', provider: 'smtp' },
    ]) {
      const { dispatcher } = dispatcherWith(reply);
      const r = await dispatcher.send({ to: 'client@example.test', subject: 's', text: 't' });
      expect(r.success).toBe(false);
      expect(r.messageId).toBeUndefined();
      expect(r.errorCode).toBe('PROVIDER_MESSAGE_ID_MISSING');
    }
  });

  it('[8] geçici hata RETRYABLE, kalıcı hata TERMINAL olarak sınıflanır', async () => {
    const cases: Array<[string, boolean]> = [
      ['NETWORK_ERROR', true], ['ETIMEDOUT', true], ['ECONNRESET', true], ['429', true], ['500', true], ['503', true],
      // Sayisal kodlar pratikte SendGrid'in HTTP status'undan gelir (`response.status.toString()`);
      // SMTP/SES hatalari string kod dondurur ('EAUTH', 'ETIMEDOUT'...). Bu yuzden sayisal 4xx
      // HTTP semantigiyle KALICI sayilir (429 haric), 5xx geciciDIR.
      ['421', false], ['550', true],
      ['INVALID_EMAIL', false], ['SDK_NOT_INSTALLED', false], ['EAUTH', false], ['EENVELOPE', false],
      ['400', false], ['401', false], ['403', false], ['', false],
    ];
    for (const [code, retryable] of cases) {
      expect(classifyDispatchFailure(code)).toBe(retryable);
      const { dispatcher } = dispatcherWith({ success: false, errorCode: code, provider: 'smtp' });
      const r = await dispatcher.send({ to: 'client@example.test', subject: 's', text: 't' });
      expect(r.success).toBe(false);
      expect(r.retryable).toBe(retryable);
      expect(r.errorCode).toBe(code === '' ? 'PROVIDER_ERROR' : code);
    }
  });

  it('[9] geçersiz alıcı provider ÇAĞRILMADAN reddedilir', async () => {
    for (const bad of ['', '   ', 'not-an-email', 'a@b', '@example.test', 'a b@example.test', 'x@@y.test']) {
      const { dispatcher, spy } = dispatcherWith({ success: true, messageId: 'X', provider: 'smtp' });
      const r = await dispatcher.send({ to: bad, subject: 's', text: 't' });
      expect(r.success).toBe(false);
      expect(r.errorCode).toBe('DISCLOSURE_RECIPIENT_INVALID');
      expect(r.retryable).toBe(false);
      expect(spy).not.toHaveBeenCalled();
      expect(isDispatchableRecipient(bad)).toBe(false);
    }
    expect(isDispatchableRecipient('client@example.test')).toBe(true);
  });

  it('[10] mock provider sonucu message ID taşısa bile production kabulü ÜRETEMEZ', async () => {
    const { dispatcher } = dispatcherWith({
      success: true,
      messageId: 'MOCK-123',
      provider: 'mock',
    });
    const result = await dispatcher.send({ to: 'client@example.test', subject: 's', text: 't' });
    expect(result).toEqual({
      success: false,
      errorCode: 'DISCLOSURE_PROVIDER_IDENTITY_MISMATCH',
      provider: 'smtp',
      retryable: false,
      deliveryOutcome: 'INDETERMINATE',
    });
    expect(result.messageId).toBeUndefined();
  });

  it('[11] dönüş değeri alıcı, konu, gövde veya provider hata METNİ SIZDIRMAZ', async () => {
    const { dispatcher } = dispatcherWith({
      success: false, errorCode: 'SMTP_550',
      errorMessage: 'mailbox unavailable for gizli-alici@example.test',
      provider: 'smtp',
    });
    const r = await dispatcher.send({
      to: 'gizli-alici@example.test', subject: 'GIZLI KONU', text: 'GIZLI GOVDE 1750.50 TRY',
    });
    const body = JSON.stringify(r);
    for (const secret of ['gizli-alici@example.test', 'GIZLI KONU', 'GIZLI GOVDE', '1750.50', 'mailbox unavailable']) {
      expect(body).not.toContain(secret);
    }
    expect(Object.keys(r).sort()).toEqual(['deliveryOutcome', 'errorCode', 'provider', 'retryable', 'success']);
  });

  it('[12] adapter publication state machine sorumluluklarını TEKRARLAMAZ', () => {
    const source = readFileSync(
      join(__dirname, '..', 'client-financial-disclosure-email-dispatcher.ts'),
      'utf8',
    );
    for (const forbidden of [
      'prisma', '$transaction', 'PUBLISHED', 'SEND_PENDING', 'advisory', 'updateMany',
      'snapshotHash', 'tenantId', 'setTimeout', 'setInterval',
    ]) {
      expect(source).not.toContain(forbidden);
    }
  });
});
