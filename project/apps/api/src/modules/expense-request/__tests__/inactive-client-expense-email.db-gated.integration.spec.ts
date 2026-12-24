/**
 * F09 K20 — pasif müvekkile masraf e-postası ve hatırlatması gitmez: onay istenmez ya da var olan onay tüketilmez, neden
 * görünür; müvekkil yeniden etkinleştirilince olağan akış sürer. Gerçek HTTP hattı + PostgreSQL + yerel sahte SMTP.
 */
import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { startExpenseEmailWorld, type ExpenseEmailOffice, type ExpenseEmailWorld } from './expense-email-office.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('INACTIVE_CLIENT_EXPENSE_EMAIL_TEST_DATABASE_REQUIRED');
const dbDescribe = url ? describe : describe.skip;

const DEFAULT_ACCOUNT = { bankName: 'Sentetik Banka', iban: 'TR000000000000000000000001', accountName: 'Sentetik Büro', isDefault: true };

dbDescribe('F09 K20 — pasif müvekkil ve masraf e-postası (PostgreSQL + yerel sahte SMTP)', () => {
  jest.setTimeout(90_000);
  let db: PrismaClient;
  let world: ExpenseEmailWorld;
  let office: ExpenseEmailOffice;
  let id: string;

  const setActive = (isActive: boolean) => db.client.update({ where: { id: office.clientId }, data: { isActive } });

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    world = await startExpenseEmailWorld(db);
  });
  beforeEach(async () => {
    world.smtp.received.length = 0;
    world.smtp.accepted.length = 0;
    office = await world.createOffice({ bankAccounts: [DEFAULT_ACCOUNT] });
    id = await world.createExpense(office);
  });
  afterAll(async () => {
    await world?.close();
    await db?.$disconnect();
    jest.restoreAllMocks();
  });

  it('gönderim: nedeni yazan ret; iç onay açılmaz, bağlantı kurulmaz; etkinleşince olağan akışla TEK e-posta gider', async () => {
    await setActive(false);
    const connections = world.smtp.connections();

    expect((await world.send(office, id)).body).toMatchObject({
      success: false, status: 'EMAIL_NOT_SENT', reasonCode: 'CLIENT_INACTIVE', retryable: true,
      message: expect.stringMatching(/^Müvekkil pasif.*masraf e-postası gönderilmedi.*Etkinleştirme şu anda uygulama ekranlarından yapılamıyor\./),
    });
    expect(await world.approvals(id)).toEqual([]);
    expect(await world.notifications(id)).toEqual([]);
    expect(await world.audits(id)).toEqual([{ action: 'EMAIL_FAILED', details: { via: 'dispatcher', outcome: 'client-inactive' } }]);
    expect((await db.expenseRequest.findUniqueOrThrow({ where: { id } })).status).toBe('PENDING');
    expect(world.smtp.connections()).toBe(connections);

    await setActive(true);
    await world.requestAndApprove(office, id);
    expect((await world.send(office, id)).body).toMatchObject({ success: true, newlySent: true });
    expect(world.smtp.accepted).toHaveLength(1);
  });

  it('onaydan sonra pasifleşen müvekkil: e-posta çıkmaz, onay tüketilmez; etkinleşince aynı onayla gider', async () => {
    await world.requestAndApprove(office, id);
    await setActive(false);
    const connections = world.smtp.connections();

    expect((await world.send(office, id)).body).toMatchObject({ success: false, reasonCode: 'CLIENT_INACTIVE' });
    expect(await world.approvals(id)).toEqual([expect.objectContaining({ status: 'APPROVED', executionStatus: 'NOT_RUN' })]);
    expect(world.smtp.connections()).toBe(connections);

    await setActive(true);
    expect((await world.send(office, id)).body).toMatchObject({ success: true, newlySent: true });
    expect(await world.approvals(id)).toEqual([expect.objectContaining({ status: 'APPROVED', executionStatus: 'SUCCEEDED' })]);
  });

  it('denetim ile gönderim arasında pasifleşme: taşıyıcıdan hemen önceki denetim durdurur; sonuç "belirsiz" değil, nedenlidir', async () => {
    await world.requestAndApprove(office, id);
    const connections = world.smtp.connections();
    const dispatch = world.dispatcher.dispatch.bind(world.dispatcher);
    jest.spyOn(world.dispatcher, 'dispatch').mockImplementationOnce(async (...args) => {
      await setActive(false);
      return dispatch(...args);
    });

    expect((await world.send(office, id)).body).toMatchObject({ success: false, status: 'EMAIL_NOT_SENT', reasonCode: 'CLIENT_INACTIVE', retryable: true });
    expect(await world.notifications(id)).toEqual([expect.objectContaining({ status: 'FAILED', errorMessage: 'client-inactive' })]);
    expect(world.smtp.connections()).toBe(connections);

    await setActive(true);
    expect((await world.send(office, id)).body).toMatchObject({ success: true, newlySent: true });
    expect(world.smtp.accepted).toHaveLength(1);
  });

  it('hatırlatma: pasif müvekkile gitmez; nedeni yazar, yeni onay açılmaz, sayaç artmaz', async () => {
    await world.requestAndApprove(office, id);
    expect((await world.send(office, id)).body).toMatchObject({ success: true });
    await setActive(false);
    const approvals = await world.approvals(id);
    const connections = world.smtp.connections();

    expect((await world.remind(office, id)).body).toMatchObject({
      success: false, status: 'EMAIL_NOT_SENT', reasonCode: 'CLIENT_INACTIVE',
      message: expect.stringMatching(/^Hatırlatma gönderilmedi\. Müvekkil pasif.*Etkinleştirme şu anda uygulama ekranlarından yapılamıyor\./),
    });
    expect(await world.approvals(id)).toEqual(approvals);
    expect((await world.audits(id)).at(-1)).toEqual({ action: 'REMINDER_FAILED', details: { via: 'dispatcher', outcome: 'client-inactive' } });
    expect((await db.expenseRequest.findUniqueOrThrow({ where: { id } })).reminderCount).toBe(0);
    expect(world.smtp.connections()).toBe(connections);
  });
});
