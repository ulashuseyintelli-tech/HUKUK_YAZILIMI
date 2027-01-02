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
    office = await world.allowFinance(await world.createOffice({ bankAccounts: [DEFAULT_ACCOUNT] }));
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

  describe('SMTP ayarı okunurken ya da onay yürütmeye alındıktan sonra pasifleşme (owner kararı 3)', () => {
    const actions = async () => (await world.approvalAudits(id)).map(row => row.action);
    const expense = () => db.expenseRequest.findUniqueOrThrow({ where: { id } });
    const duringSettings = () => { world.route.whileReadingSettings = () => setActive(false); };
    const afterBegin = () => {
      const begin = world.gate.begin.bind(world.gate);
      jest.spyOn(world.gate, 'begin').mockImplementationOnce(async (...args) => {
        await begin(...args);
        await setActive(false);
      });
    };

    it.each([['ayar okunurken', duringSettings, false], ['onay yürütmeye alındıktan sonra', afterBegin, true]] as const)(
      'onaylı talep, %s: e-posta çıkmaz, talep SENT olmaz, onay RUNNING kalmaz; etkinleşince aynı onay ve aynı satırla TEK e-posta gider', async (_name, passivate, started) => {
        const approvalId = await world.requestAndApprove(office, id);
        const connections = world.smtp.connections();
        passivate();

        expect((await world.send(office, id)).body).toMatchObject({ success: false, status: 'EMAIL_NOT_SENT', reasonCode: 'CLIENT_INACTIVE', retryable: true });
        const closed = [expect.objectContaining({ status: 'FAILED', errorMessage: 'client-inactive' })];
        expect(await world.notifications(id)).toEqual(closed);
        expect(await world.approvals(id)).toEqual([{ id: approvalId, status: 'APPROVED', executionStatus: 'FAILED' }]);
        expect((await actions()).includes('OFFICE_APPROVAL_EXECUTION_STARTED')).toBe(started);
        expect(await expense()).toMatchObject({ status: 'PENDING', sentAt: null });
        expect((await world.audits(id)).map(row => row.action)).toEqual(['EMAIL_FAILED']);

        // Pasifken yeniden deneme yine reddedilir; kayıt ve onay değişmez.
        expect((await world.send(office, id)).body).toMatchObject({ success: false, reasonCode: 'CLIENT_INACTIVE' });
        expect(await world.notifications(id)).toEqual(closed);
        expect(world.smtp.connections()).toBe(connections);

        await setActive(true);
        expect((await world.send(office, id)).body).toMatchObject({ success: true, newlySent: true });
        expect(await world.notifications(id)).toEqual([expect.objectContaining({ status: 'SENT', errorMessage: null })]);
        expect(await world.approvals(id)).toEqual([{ id: approvalId, status: 'APPROVED', executionStatus: 'SUCCEEDED' }]);
        expect((await expense()).status).toBe('SENT');
        expect(world.smtp.accepted).toHaveLength(1);
      });

    it.each([['ayar okunurken', duringSettings], ['onay yürütmeye alındıktan sonra', afterBegin]] as const)(
      'onaylı hatırlatma, %s: gitmez, REMINDED yazılmaz, sayaç artmaz; etkinleşince aynı onayla bir kez gider', async (_name, passivate) => {
        await world.requestAndApprove(office, id);
        expect((await world.send(office, id)).body).toMatchObject({ success: true });
        const asked = await world.remind(office, id);
        await world.approve(office, asked.body.approvalRequestId);
        const reminder = async () => (await world.approvals(id)).find(row => row.id === asked.body.approvalRequestId);
        const connections = world.smtp.connections();
        passivate();

        expect((await world.remind(office, id)).body).toMatchObject({ success: false, status: 'EMAIL_NOT_SENT', reasonCode: 'CLIENT_INACTIVE' });
        expect((await world.notifications(id)).at(-1)).toMatchObject({ status: 'FAILED', errorMessage: 'client-inactive' });
        expect(await reminder()).toMatchObject({ status: 'APPROVED', executionStatus: 'FAILED' });
        expect(await expense()).toMatchObject({ status: 'SENT', reminderCount: 0, lastReminderAt: null });
        expect(world.smtp.connections()).toBe(connections);

        await setActive(true);
        expect((await world.remind(office, id)).body).toMatchObject({ success: true, newlySent: true });
        expect(await reminder()).toMatchObject({ executionStatus: 'SUCCEEDED' });
        expect(await expense()).toMatchObject({ status: 'REMINDED', reminderCount: 1 });
        expect(world.smtp.accepted).toHaveLength(2);
      });
  });

  describe('taşıyıcıdan hemen önceki denetimin okuması hata verirse: ileti kesin çıkmadı, sonuç "doğrulanamadı" değildir', () => {
    /** Onay yürütmeye alındıktan sonraki ilk müvekkil okuması (`assertBeforeCarrier`) bir kez hata verir. */
    const failFinalCheck = () => {
      const begin = world.gate.begin.bind(world.gate);
      jest.spyOn(world.gate, 'begin').mockImplementationOnce(async (...args) => {
        await begin(...args);
        jest.spyOn(db.client, 'findFirst').mockImplementationOnce((() => Promise.reject(new Error('sentetik okuma hatası'))) as never);
      });
    };
    const incomplete = expect.objectContaining({ status: 'FAILED', errorMessage: 'pre-send-check-incomplete' });

    it('onaylı talep: gönderilmedi + yeniden denenebilir; yeniden denemede ve eşzamanlı tekrarda TEK e-posta gider', async () => {
      const approvalId = await world.requestAndApprove(office, id);
      const connections = world.smtp.connections();
      failFinalCheck();

      expect((await world.send(office, id)).body).toMatchObject({
        success: false, status: 'EMAIL_NOT_SENT', reasonCode: 'PRE_SEND_CHECK_INCOMPLETE', retryable: true,
        message: expect.stringMatching(/son denetim tamamlanamadı; masraf e-postası gönderilmedi.*tekrar deneyin/),
      });
      expect(await world.notifications(id)).toEqual([incomplete]);
      expect(await world.approvals(id)).toEqual([{ id: approvalId, status: 'APPROVED', executionStatus: 'FAILED' }]);
      expect(await world.audits(id)).toEqual([{ action: 'EMAIL_FAILED', details: { via: 'dispatcher', outcome: 'delivery-not-confirmed', reason: 'PRE_SEND_CHECK_INCOMPLETE' } }]);
      expect((await db.expenseRequest.findUniqueOrThrow({ where: { id } })).status).toBe('PENDING');
      expect(world.smtp.connections()).toBe(connections);

      await Promise.all([world.send(office, id), world.send(office, id)]);
      expect((await world.send(office, id)).body).toMatchObject({ success: true, newlySent: false });
      expect(await world.notifications(id)).toEqual([expect.objectContaining({ status: 'SENT', errorMessage: null })]);
      expect(await world.approvals(id)).toEqual([{ id: approvalId, status: 'APPROVED', executionStatus: 'SUCCEEDED' }]);
      expect(world.smtp.accepted).toHaveLength(1);
    });

    it('onaylı hatırlatma: gönderilmedi der, sayaç artmaz; yeniden denemede bir kez gider', async () => {
      await world.requestAndApprove(office, id);
      expect((await world.send(office, id)).body).toMatchObject({ success: true });
      const asked = await world.remind(office, id);
      await world.approve(office, asked.body.approvalRequestId);
      const connections = world.smtp.connections();
      failFinalCheck();

      expect((await world.remind(office, id)).body).toMatchObject({
        success: false, status: 'EMAIL_NOT_SENT', reasonCode: 'PRE_SEND_CHECK_INCOMPLETE', retryable: true,
        message: expect.stringMatching(/^Hatırlatma gönderilmedi\. /),
      });
      expect((await world.notifications(id)).at(-1)).toEqual(incomplete);
      expect((await db.expenseRequest.findUniqueOrThrow({ where: { id } })).reminderCount).toBe(0);
      expect(world.smtp.connections()).toBe(connections);

      expect((await world.remind(office, id)).body).toMatchObject({ success: true, newlySent: true });
      expect((await world.remind(office, id)).body).toMatchObject({ success: true, newlySent: false });
      expect((await db.expenseRequest.findUniqueOrThrow({ where: { id } })).reminderCount).toBe(1);
      expect(world.smtp.accepted).toHaveLength(2);
    });
  });
});
