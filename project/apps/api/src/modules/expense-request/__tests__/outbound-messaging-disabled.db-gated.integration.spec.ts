/**
 * K-EK-23 — tek "gönderim kapalı" anahtarı masraf hattında: hiçbir bağlantı kurulmaz, kullanıcı nedeni görür, iç onay
 * tüketilmez; anahtar açılınca aynı onayla TEK e-posta gider. Gerçek HTTP hattı + PostgreSQL + 127.0.0.1'deki sahte SMTP.
 */
import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { startExpenseEmailWorld, type ExpenseEmailWorld } from './expense-email-office.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('OUTBOUND_MESSAGING_DISABLED_TEST_DATABASE_REQUIRED');
const dbDescribe = url ? describe : describe.skip;

const DEFAULT_ACCOUNT = { bankName: 'Sentetik Banka', iban: 'TR000000000000000000000001', accountName: 'Sentetik Büro', isDefault: true };

dbDescribe('K-EK-23 — gönderim kapalıyken masraf e-postası (PostgreSQL + yerel sahte SMTP)', () => {
  jest.setTimeout(90_000);
  const savedSwitch = process.env.OUTBOUND_MESSAGING_DISABLED;
  let db: PrismaClient;
  let world: ExpenseEmailWorld;

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    world = await startExpenseEmailWorld(db);
  });
  beforeEach(() => {
    delete process.env.OUTBOUND_MESSAGING_DISABLED;
    world.smtp.received.length = 0;
    world.smtp.accepted.length = 0;
  });
  afterAll(async () => {
    if (savedSwitch === undefined) delete process.env.OUTBOUND_MESSAGING_DISABLED;
    else process.env.OUTBOUND_MESSAGING_DISABLED = savedSwitch;
    await world?.close();
    await db?.$disconnect();
    jest.restoreAllMocks();
  });

  it('gönderilmez, "gönderildi" sayılmaz, neden görünür; anahtar açılınca aynı onayla TEK e-posta gider', async () => {
    const office = await world.allowFinance(await world.createOffice({ bankAccounts: [DEFAULT_ACCOUNT] }));
    const id = await world.createExpense(office);
    await world.requestAndApprove(office, id);
    const connections = world.smtp.connections();

    process.env.OUTBOUND_MESSAGING_DISABLED = 'true';
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect((await world.send(office, id)).body).toMatchObject({
        success: false, status: 'EMAIL_NOT_SENT', reasonCode: 'OUTBOUND_DISABLED', retryable: true,
        message: expect.stringMatching(/^Gönderim kapalı: .*Masraf e-postası gönderilmedi\./),
      });
      expect(await world.notifications(id)).toEqual([expect.objectContaining({ status: 'FAILED', errorMessage: 'outbound-disabled' })]);
    }
    expect((await db.expenseRequest.findUniqueOrThrow({ where: { id } })).status).toBe('PENDING');
    expect(world.smtp.connections()).toBe(connections);

    delete process.env.OUTBOUND_MESSAGING_DISABLED;
    expect((await world.send(office, id)).body).toMatchObject({ success: true, newlySent: true, status: 'EMAIL_ACCEPTED' });
    expect(world.smtp.accepted).toHaveLength(1);
    expect(await world.notifications(id)).toEqual([expect.objectContaining({ status: 'SENT' })]);
    expect(await world.approvals(id)).toEqual([expect.objectContaining({ status: 'APPROVED', executionStatus: 'SUCCEEDED' })]);
  });
});
