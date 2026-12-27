/**
 * K-EK-21 — e-posta sağlayıcısı 5 sn'yi aşınca masraf işlemi DÜŞMEZ ve kullanıcı "tekrar deneyin" görür.
 *
 * Gerçek PostgreSQL + gerçek nodemailer + 127.0.0.1 üzerinde yanıtını geciktiren sahte SMTP sunucusu; ileti hiçbir yere
 * iletilmez. Ölçülen kusur: form bağlantılı bilgi talebi dosya satırını kilitli tutarken e-posta gönderir; sağlayıcı
 * yavaşsa aynı dosyada masraf yazan işlem (Prisma varsayılanı 5 sn) kilidi beklerken P2028 ile düşüyordu.
 */
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { grantClientFinance } from '../../../../test/finance-access';
import type { PrismaService } from '../../../prisma/prisma.service';
import { ClientInfoRequestService } from '../../address-discovery/client-info-request.service';
import { AuditService } from '../../audit/audit.service';
import { ClientIntakeLinkService } from '../../client-intake-link/client-intake-link.service';
import { EmailProviderService } from '../../notification/email-provider.service';
import type { SmtpScript } from '../../notification/__tests__/scripted-smtp-server.fixture';
import { startExpenseEmailWorld, type ExpenseEmailWorld } from './expense-email-office.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('SLOW_EMAIL_PROVIDER_TEST_DATABASE_REQUIRED');
const dbDescribe = url ? describe : describe.skip;

const PROVIDER_DELAY_MS = 6_000;
const DEFAULT_ACCOUNT = { bankName: 'Sentetik Banka', iban: 'TR000000000000000000000001', accountName: 'Sentetik Büro', isDefault: true };

dbDescribe('K-EK-21 — yavaş e-posta sağlayıcısı (PostgreSQL + yerel sahte SMTP)', () => {
  jest.setTimeout(90_000);
  const savedIntakeUrl = process.env.PUBLIC_INTAKE_BASE_URL;
  let db: PrismaClient;
  let world: ExpenseEmailWorld;

  beforeAll(async () => {
    process.env.PUBLIC_INTAKE_BASE_URL = 'https://form.example.test';
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    world = await startExpenseEmailWorld(db);
  });
  beforeEach(() => {
    world.smtp.script({});
    world.smtp.received.length = 0;
    world.smtp.accepted.length = 0;
  });
  afterAll(async () => {
    if (savedIntakeUrl === undefined) delete process.env.PUBLIC_INTAKE_BASE_URL;
    else process.env.PUBLIC_INTAKE_BASE_URL = savedIntakeUrl;
    await world?.close();
    await db?.$disconnect();
    jest.restoreAllMocks();
  });

  function infoRequests() {
    const values: Record<string, string> = {
      EMAIL_PROVIDER: 'smtp', EMAIL_FROM: 'buro@test.invalid', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(world.smtp.port), SMTP_USER: 'sentetik', SMTP_PASS: 'sentetik',
    };
    const prisma = db as unknown as PrismaService;
    const audit = new AuditService(prisma);
    const provider = new EmailProviderService({ get: (key: string) => values[key] } as unknown as ConfigService);
    const links = new ClientIntakeLinkService(prisma, {} as never, { getOfficeIdentity: async () => ({ name: 'Sentetik Büro' }) } as never, audit);
    return new ClientInfoRequestService(prisma, provider, audit, { isApproverEligible: async () => true } as never, links);
  }

  it.each<[string, SmtpScript, number, string]>([
    ['karşılama gecikiyor (ileti verilmedi)', { delays: { greeting: PROVIDER_DELAY_MS } }, 0, 'CLIENT_INFO_REQUEST_EMAIL_FAILED'],
    ['ileti alındı, yanıt gecikiyor (sonuç belirsiz)', { delays: { message: PROVIDER_DELAY_MS } }, 1, 'CLIENT_INFO_REQUEST_EMAIL_INDETERMINATE'],
  ])('bilgi talebi gönderilirken aynı dosyada masraf talebi oluşturulur — %s', async (_name, script, receivedCount, reasonCode) => {
    const office = await world.createOffice();
    await grantClientFinance(db, office.tenantId, office.requesterId, office.clientId);
    const debtorId = (await db.debtor.create({ data: { tenantId: office.tenantId, name: 'Sentetik Borçlu', type: 'INDIVIDUAL' } })).id;
    await db.caseDebtor.create({ data: { caseId: office.caseId, debtorId } });
    world.smtp.script(script);
    const connectionsBefore = world.smtp.connections();

    const infoRequest = infoRequests()
      .createRequest(office.tenantId, { caseId: office.caseId, clientId: office.clientId, debtorId, attachIntakeLink: true } as never,
        { userId: office.requesterId, tenantId: office.tenantId, role: 'USER' } as never)
      .then(() => { throw new Error('gönderim başarısız olmalıydı'); }, (error) => error);
    // Sağlayıcı bağlantısı kurulduğunda bilgi talebi işlemi açık ve dosya satırı kilitlidir.
    while (world.smtp.connections() === connectionsBefore) await new Promise((resolve) => setTimeout(resolve, 10));

    const expense = await world.expenses.create(office.tenantId, office.requesterId, {
      caseId: office.caseId, clientId: office.clientId, items: [{ type: 'POSTA', amount: 100, description: 'Sentetik gider' }],
    } as never);
    expect(await db.expenseRequest.count({ where: { id: expense.id } })).toBe(1);

    const failure = await infoRequest;
    expect([failure.getStatus?.(), failure.getResponse?.().reasonCode]).toEqual([503, reasonCode]);
    expect(await db.clientInfoRequest.count({ where: { tenantId: office.tenantId } })).toBe(0);
    expect(await db.clientIntakeLink.findMany({ where: { tenantId: office.tenantId }, select: { status: true } })).toEqual([{ status: 'REVOKED' }]);
    // Sınır dolduktan sonra sunucu yanıtlasa bile ileti sonradan verilmez, kendiliğinden ikinci deneme yapılmaz.
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(world.smtp.received).toHaveLength(receivedCount);
    expect(world.smtp.connections()).toBe(connectionsBefore + 1);
  });

  it('masraf e-postası: kullanıcı "tekrar deneyin" görür; sunucu düzelince aynı onayla TEK e-posta gider', async () => {
    const office = await world.createOffice({ bankAccounts: [DEFAULT_ACCOUNT] });
    const id = await world.createExpense(office);
    await world.requestAndApprove(office, id);

    world.smtp.script({ delays: { greeting: PROVIDER_DELAY_MS } });
    const startedAt = Date.now();
    const first = await world.send(office, id);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(first.body).toMatchObject({
      success: false, status: 'EMAIL_NOT_SENT', reasonCode: 'DELIVERY_TEMPORARILY_UNAVAILABLE', retryable: true,
      message: expect.stringMatching(/masraf e-postası gönderilmedi\. Lütfen birkaç dakika sonra tekrar deneyin\./),
    });
    expect(await world.notifications(id)).toEqual([expect.objectContaining({ status: 'FAILED', errorMessage: 'smtp-temporarily-unavailable' })]);
    expect((await db.expenseRequest.findUniqueOrThrow({ where: { id } })).status).toBe('PENDING');
    expect(world.smtp.received).toHaveLength(0);

    world.smtp.script({});
    expect((await world.send(office, id)).body).toMatchObject({ success: true, newlySent: true, status: 'EMAIL_ACCEPTED' });
    expect((await world.send(office, id)).body).toMatchObject({ success: true, newlySent: false });
    expect(world.smtp.accepted).toHaveLength(1);
    expect(await world.notifications(id)).toEqual([expect.objectContaining({ status: 'SENT' })]);
    expect(await world.approvals(id)).toEqual([expect.objectContaining({ status: 'APPROVED', executionStatus: 'SUCCEEDED' })]);
  });

  it('masraf e-postası: ileti alınıp yanıt gelmezse sonuç belirsizdir; yeniden tıklamak ikinci e-posta GÖNDERMEZ', async () => {
    const office = await world.createOffice({ bankAccounts: [DEFAULT_ACCOUNT] });
    const id = await world.createExpense(office);
    await world.requestAndApprove(office, id);

    world.smtp.script({ delays: { message: 'silent' } });
    const uncertain = { success: false, reasonCode: 'DELIVERY_UNCERTAIN', retryable: false, message: expect.not.stringMatching(/tekrar deneyin/) };
    expect((await world.send(office, id)).body).toMatchObject(uncertain);
    const connections = world.smtp.connections();
    world.smtp.script({});
    expect((await world.send(office, id)).body).toMatchObject(uncertain);
    expect(world.smtp.connections()).toBe(connections);
    expect(world.smtp.received).toHaveLength(1);
    expect(await world.notifications(id)).toEqual([expect.objectContaining({ status: 'PENDING', errorMessage: null })]);
  });
});
