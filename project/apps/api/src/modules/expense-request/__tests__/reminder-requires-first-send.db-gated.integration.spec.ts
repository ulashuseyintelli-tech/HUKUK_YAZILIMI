/**
 * F07 EK-8 — müvekkile gönderildiği kayıtlı olmayan masraf talebinde "hatırlat" her durumda reddedilir ve ilk gönderime
 * yönlendirir: iç onay açılmaz, gönderim denenmez. Gerçek HTTP hattı + PostgreSQL + yerel sahte SMTP.
 */
import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { startExpenseEmailWorld, type ExpenseEmailOffice, type ExpenseEmailWorld } from './expense-email-office.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('REMINDER_REQUIRES_FIRST_SEND_TEST_DATABASE_REQUIRED');
const dbDescribe = url ? describe : describe.skip;

const DEFAULT_ACCOUNT = { bankName: 'Sentetik Banka', iban: 'TR000000000000000000000001', accountName: 'Sentetik Büro', isDefault: true };

dbDescribe('F07 EK-8 — hiç gönderilmemiş talepte hatırlatma reddi (PostgreSQL + yerel sahte SMTP)', () => {
  jest.setTimeout(90_000);
  let db: PrismaClient;
  let world: ExpenseEmailWorld;
  let office: ExpenseEmailOffice;
  let otherOffice: ExpenseEmailOffice;
  let dispatch: jest.SpyInstance;

  /** Hatırlatma isteğinin değiştirebileceği her şey. */
  const traces = async (id: string) => ({
    approvals: await world.approvals(id),
    notifications: await world.notifications(id),
    audits: await world.audits(id),
    request: await db.expenseRequest.findUniqueOrThrow({ where: { id }, select: { status: true, reminderCount: true, lastReminderAt: true, updatedAt: true } }),
    connections: world.smtp.connections(),
    dispatches: dispatch.mock.calls.length,
  });

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    world = await startExpenseEmailWorld(db);
    dispatch = jest.spyOn(world.dispatcher, 'dispatch');
    office = await world.allowFinance(await world.createOffice({ bankAccounts: [DEFAULT_ACCOUNT] }));
    otherOffice = await world.allowFinance(await world.createOffice({ bankAccounts: [DEFAULT_ACCOUNT] }));
  });
  beforeEach(() => {
    world.smtp.script({});
    world.smtp.received.length = 0;
    world.smtp.accepted.length = 0;
  });
  afterAll(async () => {
    await world?.close();
    await db?.$disconnect();
    jest.restoreAllMocks();
  });

  const expectRefused = async (id: string) => {
    const before = await traces(id);
    const refused = await world.remind(office, id);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: 'EXPENSE_REMINDER_FIRST_SEND_REQUIRED',
      message: expect.stringMatching(/^Hatırlatma gönderilmedi\..*önce masraf e-postası/),
    });
    expect(await traces(id)).toEqual(before);
  };

  // Talebin durum alanı kanıt değildir: "gönderildi" işaretli olup teslim kaydı bulunmayan talep de reddedilir.
  it.each(['PENDING', 'SENT', 'REMINDED', 'PARTIAL', 'LAWYER_PAID', 'OVERDUE'])(
    'gönderim kanıtı ve onay kaydı olmayan %s talep: açık ret ve yönlendirme; yeni onay, gönderim çağrısı ve kayıt sıfır',
    async (status) => {
      const id = await world.createExpense(office, { status });
      await expectRefused(id);
      expect(await world.approvals(id)).toEqual([]);
    },
  );

  it.each([
    ['iç onay bekliyor', async (id: string) => { await world.send(office, id); }],
    ['onaylandı ama yapılmadı', async (id: string) => { await world.requestAndApprove(office, id); }],
    ['kesin başarısız oldu', async (id: string) => {
      await world.requestAndApprove(office, id);
      world.smtp.script({ replies: { rcpt: '550 5.1.1 sentetik ret' } });
      expect((await world.send(office, id)).body).toMatchObject({ success: false, reasonCode: 'DELIVERY_REJECTED' });
    }],
    ['belirsiz kaldı', async (id: string) => {
      await world.requestAndApprove(office, id);
      world.smtp.script({ delays: { message: 'silent' } });
      expect((await world.send(office, id)).body).toMatchObject({ success: false, reasonCode: 'DELIVERY_UNCERTAIN' });
    }],
  ])('ilk gönderimi %s: hatırlatma reddedilir; var olan kayıtlar değişmez, yenisi açılmaz', async (_case, arrange) => {
    const id = await world.createExpense(office);
    await arrange(id);
    world.smtp.script({});
    await expectRefused(id);
  });

  it('gönderilmiş talepte davranış değişmez: hatırlatma kendi iç onayıyla gider ve sayılır', async () => {
    const id = await world.createExpense(office);
    await world.requestAndApprove(office, id);
    expect((await world.send(office, id)).body).toMatchObject({ success: true, newlySent: true });

    const asked = await world.remind(office, id);
    expect(asked.body).toMatchObject({ approvalRequired: true, approvalStatus: 'PENDING_APPROVAL' });
    await world.approve(office, asked.body.approvalRequestId);
    expect((await world.remind(office, id)).body).toMatchObject({ success: true, newlySent: true });

    expect(world.smtp.accepted).toHaveLength(2);
    expect(await db.expenseRequest.findUniqueOrThrow({ where: { id }, select: { status: true, reminderCount: true } }))
      .toEqual({ status: 'REMINDED', reminderCount: 1 });
  });

  it('yetkisiz istek var olmayan taleple aynı yanıtı alır ve iz bırakmaz (gönderilmiş ve gönderilmemiş talepte)', async () => {
    const neverSent = await world.createExpense(office);
    const sent = await world.createExpense(office);
    await world.requestAndApprove(office, sent);
    expect((await world.send(office, sent)).body).toMatchObject({ success: true });
    const missing = await world.remind(office, 'yok');

    for (const id of [neverSent, sent]) {
      for (const actorId of [office.outsiderId, otherOffice.requesterId]) {
        const before = await traces(id);
        const refused = await world.remind(office, id, actorId);
        expect([refused.status, refused.body]).toEqual([404, missing.body]);
        expect(await traces(id)).toEqual(before);
      }
    }
  });
});
