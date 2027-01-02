/**
 * F07 K1 — müvekkile giden masraf e-postasında yalnız ilgili büronun varsayılan banka hesabı yazar. Genel banka ayarı
 * kullanılmaz; hesabı olmayan büroda gönderim nedeniyle durur; hesabı değişen bekleyen onay eski içerikle gönderilmez.
 * Gerçek HTTP hattı + PostgreSQL + yerel sahte SMTP. Bütün hesap bilgileri sentetiktir (geçersiz IBAN).
 */
import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { stableJsonHash } from '../../permission-diagnostics/guided-edge/canonical-json';
import { startExpenseEmailWorld, type ExpenseEmailOffice, type ExpenseEmailWorld } from './expense-email-office.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('OFFICE_PAYMENT_ACCOUNT_TEST_DATABASE_REQUIRED');
const dbDescribe = url ? describe : describe.skip;

const account = (digit: number, accountName: string, isDefault = true) =>
  ({ bankName: 'Sentetik Banka', iban: `TR${'0'.repeat(23)}${digit}`, accountName, isDefault });
const GENERAL = account(9, 'Genel Hesap Sahibi');
const ACCOUNT_A = account(1, 'Buro A Hesabi');
const ACCOUNT_A_OTHER = account(2, 'Buro A Oteki Hesap', false);
const ACCOUNT_A_NEW = account(3, 'Buro A Yeni Hesap');
const ACCOUNT_B = account(4, 'Buro B Hesabi');

dbDescribe('F07 K1 — masraf e-postasında büronun kendi ödeme hesabı (PostgreSQL + yerel sahte SMTP)', () => {
  jest.setTimeout(90_000);
  let db: PrismaClient;
  let world: ExpenseEmailWorld;

  /** Sahte sunucunun aldığı ham e-posta; satır sonu bölmeleri birleştirilmiş. */
  const mails = () => world.smtp.accepted.map((mail) => mail.raw.replace(/=\r?\n/g, ''));
  const changeDefaultAccount = (office: ExpenseEmailOffice, next = ACCOUNT_A_NEW) =>
    db.officeBankAccount.updateMany({ where: { officeId: office.officeId, isDefault: true }, data: { iban: next.iban, accountName: next.accountName } });

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    world = await startExpenseEmailWorld(db);
    // Uygulama genelindeki ayar her testte tanımlıdır: hiçbir büronun e-postasında yer almamalıdır.
    Object.assign(world.config, {
      BANK_IBAN: GENERAL.iban, BANK_ACCOUNT_HOLDER: GENERAL.accountName, BANK_NAME: GENERAL.bankName, BANK_BRANCH: 'Genel Sube',
    });
  });
  beforeEach(() => {
    world.smtp.received.length = 0;
    world.smtp.accepted.length = 0;
  });
  afterAll(async () => {
    await world?.close();
    await db?.$disconnect();
    jest.restoreAllMocks();
  });

  it('iki büro: her e-postada yalnız o büronun varsayılan hesabı yazar; genel ayar ve öteki hesaplar yazmaz', async () => {
    const offices = [
      { office: await world.allowFinance(await world.createOffice({ bankAccounts: [ACCOUNT_A_OTHER, ACCOUNT_A] })), own: ACCOUNT_A },
      { office: await world.allowFinance(await world.createOffice({ bankAccounts: [ACCOUNT_B] })), own: ACCOUNT_B },
    ];
    for (const { office } of offices) {
      const id = await world.createExpense(office);
      await world.requestAndApprove(office, id);
      expect((await world.send(office, id)).body).toMatchObject({ success: true, newlySent: true });
    }

    expect(mails()).toHaveLength(2);
    offices.forEach(({ own }, index) => {
      expect(mails()[index]).toContain(`IBAN: ${own.iban}`);
      expect(mails()[index]).toContain(`Hesap sahibi: ${own.accountName}`);
      for (const other of [GENERAL, ACCOUNT_A, ACCOUNT_A_OTHER, ACCOUNT_B].filter((item) => item !== own)) {
        expect(mails()[index]).not.toContain(other.iban);
        expect(mails()[index]).not.toContain(other.accountName);
      }
    });
  });

  it.each([
    ['hiç hesabı yok', [], 'PAYMENT_ACCOUNT_MISSING', 'default-account-missing', /varsayılan banka hesabı/i],
    ['varsayılan işaretli hesabı yok', [ACCOUNT_A_OTHER], 'PAYMENT_ACCOUNT_MISSING', 'default-account-missing', /varsayılan banka hesabı/i],
    ['iki varsayılan hesabı var', [ACCOUNT_A, ACCOUNT_A_NEW], 'PAYMENT_ACCOUNT_AMBIGUOUS', 'default-account-ambiguous', /varsayılan/i],
  ])('büronun %s: genel ayar tanımlı olsa da gönderim nedeniyle durur; iç onay açılmaz, e-posta çıkmaz', async (_case, bankAccounts, reasonCode, outcome, text) => {
    const office = await world.allowFinance(await world.createOffice({ bankAccounts }));
    const id = await world.createExpense(office);
    const connections = world.smtp.connections();

    expect((await world.send(office, id)).body).toMatchObject({
      success: false, status: 'EMAIL_NOT_SENT', reasonCode, message: expect.stringMatching(text),
    });
    expect(await world.approvals(id)).toEqual([]);
    expect(await world.audits(id)).toEqual([{ action: 'EMAIL_FAILED', details: { via: 'dispatcher', outcome } }]);
    expect((await db.expenseRequest.findUniqueOrThrow({ where: { id } })).status).toBe('PENDING');
    expect(world.smtp.connections()).toBe(connections);
  });

  it('hatırlatma: büronun varsayılan hesabı kaldırılmışsa genel ayar yerine geçmez; gönderim nedeniyle durur', async () => {
    const office = await world.allowFinance(await world.createOffice({ bankAccounts: [ACCOUNT_A] }));
    const id = await world.createExpense(office);
    await world.requestAndApprove(office, id);
    expect((await world.send(office, id)).body).toMatchObject({ success: true });
    await db.officeBankAccount.deleteMany({ where: { officeId: office.officeId } });
    const connections = world.smtp.connections();

    expect((await world.remind(office, id)).body).toMatchObject({ success: false, reasonCode: 'PAYMENT_ACCOUNT_MISSING' });
    expect(await world.approvals(id)).toHaveLength(1);
    expect(world.smtp.connections()).toBe(connections);
  });

  it.each([
    ['IBAN yazan şablon', undefined],
    ['IBAN yazmayan şablon', '{{items}}\n{{totalAmount}}\n{{dueDate}}'],
  ])('bekleyen onaydan sonra hesap değişirse (%s): eski onay onaylansa da gönderilmez; güncel hesapla yeni onay gerekir', async (_case, templateBody) => {
    const office = await world.allowFinance(await world.createOffice({ bankAccounts: [ACCOUNT_A], templateBody }));
    const id = await world.createExpense(office);
    const oldApproval = (await world.send(office, id)).body.approvalRequestId;
    await changeDefaultAccount(office);
    await world.approve(office, oldApproval);
    const connections = world.smtp.connections();

    const next = await world.send(office, id);
    expect(next.body).toMatchObject({ success: false, approvalRequired: true, approvalStatus: 'PENDING_APPROVAL' });
    expect(next.body.approvalRequestId).not.toBe(oldApproval);
    expect(world.smtp.connections()).toBe(connections);

    await world.approve(office, next.body.approvalRequestId);
    expect((await world.send(office, id)).body).toMatchObject({ success: true, newlySent: true });
    expect(mails()).toHaveLength(1);
    expect(mails()[0]).not.toContain(ACCOUNT_A.iban);
    if (!templateBody) expect(mails()[0]).toContain(`IBAN: ${ACCOUNT_A_NEW.iban}`);
    expect(await world.approvals(id)).toEqual([
      { id: oldApproval, status: 'APPROVED', executionStatus: 'NOT_RUN' },
      { id: next.body.approvalRequestId, status: 'APPROVED', executionStatus: 'SUCCEEDED' },
    ]);
  });

  it('onay denetimi ile gönderim arasında hesap değişirse: eski hesabı yazan e-posta çıkmaz; neden yazar, yeni onay gerekir', async () => {
    const office = await world.allowFinance(await world.createOffice({ bankAccounts: [ACCOUNT_A] }));
    const id = await world.createExpense(office);
    const approvalId = await world.requestAndApprove(office, id);
    const connections = world.smtp.connections();
    const claim = world.transport.claimNotificationSlot.bind(world.transport);
    jest.spyOn(world.transport, 'claimNotificationSlot').mockImplementationOnce(async (...args) => {
      await changeDefaultAccount(office);
      return claim(...args);
    });

    const refused = await world.send(office, id);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: 'EXPENSE_SEND_APPROVAL_STALE', message: expect.stringMatching(/gönderilmedi.*hesab.*değişti.*onay/i) });
    expect(world.smtp.connections()).toBe(connections);
    expect(await world.approvals(id)).toEqual([{ id: approvalId, status: 'APPROVED', executionStatus: 'FAILED' }]);

    expect((await world.send(office, id)).body).toMatchObject({ approvalRequired: true, approvalStatus: 'PENDING_APPROVAL' });
    expect(world.smtp.connections()).toBe(connections);
  });

  it('hesap özeti taşımayan eski onay: hesap ve içerik aynıysa geçerlidir; gönderilmiş talep yeniden onaya düşmez', async () => {
    const office = await world.allowFinance(await world.createOffice({ bankAccounts: [ACCOUNT_A] }));
    const id = await world.createExpense(office);
    const approvalId = (await world.send(office, id)).body.approvalRequestId;
    // Kayıt, bu değişiklikten önce açılmış gibi yazılır: hesap özeti yok, anahtar yalnız içerik özetini taşır.
    const row = await db.officeApprovalRequest.findUniqueOrThrow({ where: { id: approvalId } });
    const { paymentAccountHash: _dropped, ...savedIntent } = row.savedIntent as Record<string, string>;
    await db.officeApprovalRequest.update({ where: { id: approvalId }, data: {
      savedIntent, payloadHash: stableJsonHash(savedIntent), idempotencyKey: `expense-send:${id}:${savedIntent.contentHash}`,
    } });
    await world.approve(office, approvalId);

    expect((await world.send(office, id)).body).toMatchObject({ success: true, newlySent: true });
    expect((await world.send(office, id)).body).toMatchObject({ success: true, newlySent: false });
    expect(await world.approvals(id)).toHaveLength(1);
    expect(mails()).toHaveLength(1);
  });

  it('onay kaydı ham banka bilgisi taşımaz', async () => {
    const office = await world.allowFinance(await world.createOffice({ bankAccounts: [ACCOUNT_A] }));
    const id = await world.createExpense(office);
    const approvalId = (await world.send(office, id)).body.approvalRequestId;

    const stored = JSON.stringify(await db.officeApprovalRequest.findUniqueOrThrow({ where: { id: approvalId } }));
    expect(stored).not.toContain(ACCOUNT_A.iban);
  });
});
