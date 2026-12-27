/**
 * F07 K10 — masraf hatırlatması büronun şablonundan üretilir, her hatırlatma ayrı iç onay ister, tekrar sınırı vardır.
 * Gerçek HTTP hattı + PostgreSQL + yerel sahte SMTP. Bütün kayıtlar sentetiktir.
 */
import { Logger } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { mailBody } from '../../notification/__tests__/scripted-smtp-server.fixture';
import { startExpenseEmailWorld, type ExpenseEmailOffice, type ExpenseEmailWorld } from './expense-email-office.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('EXPENSE_REMINDER_POLICY_TEST_DATABASE_REQUIRED');
const dbDescribe = url ? describe : describe.skip;

const IBAN = 'TR000000000000000000000001';
const ACCOUNT = { bankName: 'Sentetik Banka', iban: IBAN, accountName: 'Sentetik Büro', isDefault: true };

dbDescribe('F07 K10 — masraf hatırlatması: büro şablonu, ayrı onay, tekrar sınırı (PostgreSQL + yerel sahte SMTP)', () => {
  jest.setTimeout(120_000);
  let db: PrismaClient;
  let world: ExpenseEmailWorld;
  let office: ExpenseEmailOffice;
  let connectionsBefore = 0;

  /** Bu testin sahte SMTP sunucusuna açtığı bağlantı sayısı. */
  const attempts = () => world.smtp.connections() - connectionsBefore;
  const row = (id: string) => db.expenseRequest.findUniqueOrThrow({ where: { id } });
  const setPaid = (id: string, paidTotal: number) => db.expenseRequest.update({ where: { id }, data: { paidTotal, status: paidTotal ? 'PARTIAL' : 'SENT' } });

  /** Hatırlatmanın metnini değiştirir: soru 15 (A) — kalan tutar metinde yazmaz, son ödeme günü yazar. */
  const changeText = (id: string, day: string) => db.expenseRequest.update({ where: { id }, data: { dueDate: new Date(`${day}T09:00:00.000Z`) } });
  /** Soru 15 (A) — dosya numarası ve tutar taşıyan büro şablonu yerine giden metin. */
  const SAFE_REMINDER = 'daha önce talep edilen masraf avansının henüz karşılanmadığını hatırlatmak isteriz. Tutar ve ayrıntılar için büromuzla iletişime geçebilirsiniz.';

  /** İlk gönderimi yapılmış talep; sayaç ilk gönderimden sonra başlar. */
  const sentExpense = async (of = office, over: Record<string, unknown> = {}): Promise<string> => {
    const id = await world.createExpense(of, over);
    await world.requestAndApprove(of, id);
    expect((await world.send(of, id)).body).toMatchObject({ success: true });
    world.smtp.accepted.length = 0;
    connectionsBefore = world.smtp.connections();
    return id;
  };
  /** Hatırlatma için iç onay ister; e-posta çıkmaz, açık onayın kimliği döner. */
  const ask = async (id: string, of = office): Promise<string> => {
    const asked = await world.remind(of, id);
    expect([asked.status, asked.body.approvalStatus]).toEqual([201, 'PENDING_APPROVAL']);
    return asked.body.approvalRequestId;
  };
  /** Bir hatırlatmayı baştan sona yürütür: onay istenir, bağımsız onaycı onaylar, gönderilir. */
  const remindOnce = async (id: string, of = office): Promise<string> => {
    const approvalId = await ask(id, of);
    await world.approve(of, approvalId);
    expect((await world.remind(of, id)).body).toMatchObject({ success: true, newlySent: true });
    return approvalId;
  };
  /** Talebin bütün hatırlatma izlerini `hours` saat geriye alır (gerçek zaman beklenmez). */
  const age = async (id: string, hours: number) => {
    const back = (at: Date | null) => at && new Date(at.getTime() - hours * 3_600_000);
    await db.expenseRequest.update({ where: { id }, data: { lastReminderAt: back((await row(id)).lastReminderAt) } });
    for (const approval of await db.officeApprovalRequest.findMany({ where: { targetRef: id } })) {
      await db.officeApprovalRequest.update({ where: { id: approval.id }, data: { runningStartedAt: back(approval.runningStartedAt), executedAt: back(approval.executedAt) } });
    }
  };

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    world = await startExpenseEmailWorld(db);
    office = await world.allowFinance(await world.createOffice({ bankAccounts: [ACCOUNT] }));
  });
  beforeEach(() => {
    world.smtp.script({});
    world.smtp.accepted.length = 0;
    connectionsBefore = world.smtp.connections();
  });
  afterAll(async () => {
    await world?.close();
    await db?.$disconnect();
    jest.restoreAllMocks();
  });

  describe('Y-57 — ilk masraf e-postası talebin para birimini yazar', () => {
    it.each([
      ['TRY', 'TL'],
      ['USD', 'USD'],
    ])('%s talep: iletide kalem, tutar ve para birimi yazmaz (soru 15-A); takip görevi %s yazar', async (currency, label) => {
      const own = await world.allowFinance(await world.createOffice({ bankAccounts: [ACCOUNT], templateBody: '{{items}}\nGenel Toplam: {{totalAmount}} TL\nBirim: {{currency}}\n{{dueDate}}\nIBAN: {{officeIban}}' }));
      await db.messageTemplate.updateMany({ where: { tenantId: own.tenantId, code: 'EXPENSE_REQUEST' }, data: { subject: 'Masraf ({{totalAmount}} TL)' } });
      const id = await world.createExpense(own, { currency });
      await world.requestAndApprove(own, id);
      expect((await world.send(own, id)).body).toMatchObject({ success: true });

      expect(world.smtp.accepted).toHaveLength(1);
      const body = mailBody(world.smtp.accepted[0].raw);
      expect(body).toContain('büromuzda yürütülen işlemler için masraf avansı gerekmektedir. Tutar ve ayrıntılar için büromuzla iletişime geçebilirsiniz.');
      expect(body).toContain(`IBAN: ${IBAN}`);
      expect(body).not.toMatch(/1[.]?000|Tebligat|\bTL\b|\bUSD\b/);
      const sent = await db.clientNotification.findFirstOrThrow({ where: { dedupeKey: { startsWith: `EXPENSE_REQUEST:ExpenseRequest:${id}:` } } });
      expect(sent.subject).toBe('Masraf Avansı Talebi');
      const followup = await db.task.findFirstOrThrow({ where: { tenantId: own.tenantId, dedupeKey: `EXPENSE_SENT_FOLLOWUP:${id}` } });
      expect(followup.description).toContain(`1.000,00 ${label} masraf talebi müvekkile gönderildi.`);
    });
  });

  describe('metin büronun şablonundan gelir', () => {
    it('numara ve tutar taşımayan büro metni aynen gider; büronun varsayılan hesabı yazar', async () => {
      const own = await world.allowFinance(await world.createOffice({
        bankAccounts: [ACCOUNT],
        reminderTemplateBody: 'Büromuzun kendi metni\nHesap: {{accountHolder}} {{officeIban}}',
      }));
      await db.messageTemplate.updateMany({ where: { tenantId: own.tenantId, code: 'EXPENSE_REMINDER' }, data: { subject: 'Büro hatırlatması' } });
      const id = await sentExpense(own);
      await setPaid(id, 400);
      await remindOnce(id, own);

      const { fileNumber } = await db.case.findUniqueOrThrow({ where: { id: own.caseId } });
      const [message] = world.smtp.accepted;
      expect(world.smtp.accepted).toHaveLength(1);
      expect(mailBody(message.raw)).toContain('Büromuzun kendi metni');
      expect(mailBody(message.raw)).not.toContain(fileNumber);
      expect(mailBody(message.raw)).not.toMatch(/600,00|1\.000,00/);
      expect(mailBody(message.raw)).toContain(`Hesap: Sentetik Büro ${IBAN}`);
      const sent = await db.clientNotification.findFirstOrThrow({ where: { dedupeKey: { startsWith: `EXPENSE_REMINDER:ExpenseRequest:${id}:` } } });
      expect(sent).toMatchObject({ subject: 'Büro hatırlatması', status: 'SENT' });
    });

    it.each([
      ['TRY'],
      ['USD'],
    ])('dosya numarası ve tutar yazan kurulu şablon değişmez, yerine numarasız ve tutarsız metin gider (%s)', async (currency) => {
      const id = await sentExpense(office, { currency });
      await setPaid(id, 400);
      await remindOnce(id);
      const body = mailBody(world.smtp.accepted[0].raw);
      expect(body).toContain(SAFE_REMINDER);
      expect(body).not.toMatch(/600,00|1\.000,00|\bTL\b|\bUSD\b/);
      expect((await db.messageTemplate.findFirstOrThrow({ where: { tenantId: office.tenantId, code: 'EXPENSE_REMINDER' } })).body).toContain('{{');
    });

    it('dosya numarası iletinin ne konusunda ne metninde yazar', async () => {
      const id = await sentExpense();
      await remindOnce(id);
      const { fileNumber } = await db.case.findUniqueOrThrow({ where: { id: office.caseId } });
      expect(mailBody(world.smtp.accepted[0].raw)).toContain(SAFE_REMINDER);
      expect(world.smtp.accepted[0].raw).not.toContain(fileNumber);
      const sent = await db.clientNotification.findFirstOrThrow({ where: { dedupeKey: { startsWith: `EXPENSE_REMINDER:ExpenseRequest:${id}:` } } });
      expect(sent.subject).toBe('Masraf Avansı Hatırlatması');
    });

    it.each([
      ['hiç yok', null, false],
      ['kapalı', undefined, true],
    ] as const)('hatırlatma şablonu %s: ayrı kodla durur; onay açılmaz, e-posta çıkmaz, sayaç artmaz, neden denetlenir', async (_title, reminderTemplateBody, deactivate) => {
      const bare = await world.allowFinance(await world.createOffice({ bankAccounts: [ACCOUNT], reminderTemplateBody }));
      if (deactivate) await db.messageTemplate.updateMany({ where: { tenantId: bare.tenantId, code: 'EXPENSE_REMINDER' }, data: { isActive: false } });
      const id = await sentExpense(bare);
      const approvalsBefore = await world.approvals(id);

      const refused = await world.remind(bare, id);
      expect(refused.status).toBe(201);
      expect(refused.body).toMatchObject({ success: false, status: 'EMAIL_NOT_SENT', reasonCode: 'REMINDER_TEMPLATE_MISSING' });
      expect(refused.body.message).toMatch(/^Hatırlatma gönderilmedi\. .*hatırlatma şablonu yok.*Büro Ayarları/);
      expect(refused.body.requiredInfo.join(' ')).toContain('EXPENSE_REMINDER');
      expect(attempts()).toBe(0);
      expect(await world.approvals(id)).toEqual(approvalsBefore);
      expect((await row(id)).reminderCount).toBe(0);
      expect((await world.audits(id)).filter(audit => audit.action === 'REMINDER_FAILED').map(audit => audit.details))
        .toEqual([expect.objectContaining({ outcome: 'delivery-not-confirmed', reason: 'REMINDER_TEMPLATE_MISSING' })]);
    });

    it('şablonda karşılığı olmayan alan: eksik şablondan ayrı kodla durur; alan adı denetime yazılır, onay açılmaz', async () => {
      const broken = await world.allowFinance(await world.createOffice({ bankAccounts: [ACCOUNT], reminderTemplateBody: 'Kalan {{remainingAmount}} {{bilinmeyenAlan}}' }));
      const id = await sentExpense(broken);
      const approvalsBefore = await world.approvals(id);
      const refused = await world.remind(broken, id);
      expect(refused.body).toMatchObject({ success: false, reasonCode: 'REMINDER_TEMPLATE_FIELD_UNRESOLVED' });
      expect(refused.body.message).toMatch(/hatırlatma şablonunda/);
      expect((await world.audits(id)).at(-1)).toMatchObject({ action: 'REMINDER_FAILED', details: { reason: 'REMINDER_TEMPLATE_FIELD_UNRESOLVED', unresolvedTokens: ['bilinmeyenAlan'] } });
      expect([attempts(), await world.approvals(id)]).toEqual([0, approvalsBefore]);
    });

    it('dosyaya bağlı olmayan kullanıcı eksik şablonu öğrenemez: 404, denetim ve onay izi yok', async () => {
      const bare = await world.allowFinance(await world.createOffice({ bankAccounts: [ACCOUNT], reminderTemplateBody: null }));
      const id = await sentExpense(bare);
      const before = [await world.audits(id), await world.approvals(id)];
      expect((await world.remind(bare, id, bare.outsiderId)).status).toBe(404);
      expect([await world.audits(id), await world.approvals(id)]).toEqual(before);
      expect(attempts()).toBe(0);
    });
  });

  describe('her hatırlatma ayrı onay ister', () => {
    it('onaylanmadan hatırlatma çıkmaz; bekleyen istek yinelenince aynı onay döner', async () => {
      const id = await sentExpense();
      const approvalId = await ask(id);
      const repeated = await world.remind(office, id);
      expect(repeated.body).toMatchObject({ approvalRequestId: approvalId, message: 'Hatırlatma gönderilmedi. Her hatırlatma ayrı iç onay ister; bağımsız iç onay bekleniyor.' });
      expect([attempts(), (await row(id)).reminderCount]).toEqual([0, 0]);
      await world.approve(office, approvalId);
      expect((await world.remind(office, id)).body).toMatchObject({ success: true, newlySent: true });
      expect([attempts(), (await row(id)).reminderCount]).toEqual([1, 1]);
    });

    it('24 saat sonra aynı metinle ikinci hatırlatma ilk onayla gitmez: yeni onay açılır, onaylanınca bir kez gönderilir', async () => {
      const id = await sentExpense();
      const first = await remindOnce(id);
      await age(id, 25);

      const second = await ask(id);
      expect(second).not.toBe(first);
      expect([attempts(), (await row(id)).reminderCount]).toEqual([1, 1]);
      await world.approve(office, second);
      expect((await world.remind(office, id)).body).toMatchObject({ success: true, newlySent: true });
      expect((await world.remind(office, id)).body).toMatchObject({ success: true, newlySent: false, status: 'EMAIL_ALREADY_SENT' });
      expect([attempts(), (await row(id)).reminderCount]).toEqual([2, 2]);
      expect((await world.approvals(id)).slice(1).map(approval => [approval.id, approval.executionStatus])).toEqual([[first, 'SUCCEEDED'], [second, 'SUCCEEDED']]);
    });
  });

  describe('tekrar sınırı', () => {
    it('24 saat dolmadan: aynı içerik yeniden gönderilmez; değişen içerik 409 alır, onay açılmaz, yeniden deneme zamanı yazar', async () => {
      const id = await sentExpense();
      await remindOnce(id);
      expect((await world.remind(office, id)).body).toMatchObject({ success: true, newlySent: false, status: 'EMAIL_ALREADY_SENT', resent: false });

      const approvalsBefore = await world.approvals(id);
      await changeText(id, '2031-03-04');
      const refused = await world.remind(office, id);
      expect([refused.status, refused.body.code]).toEqual([409, 'EXPENSE_REMINDER_TOO_SOON']);
      expect(refused.body.message).toMatch(/^Hatırlatma gönderilmedi\. .*24 saat/);
      const lastReminderAt = (await row(id)).lastReminderAt!;
      expect(new Date(refused.body.nextAllowedAt).getTime() - lastReminderAt.getTime()).toBeGreaterThanOrEqual(24 * 3_600_000 - 5_000);
      expect([attempts(), (await row(id)).reminderCount]).toEqual([1, 1]);
      expect(await world.approvals(id)).toEqual(approvalsBefore);
    });

    it('önceden onaylanmış başka içerik de süre dolmadan gönderilemez', async () => {
      const id = await sentExpense();
      const unused = await ask(id);
      await world.approve(office, unused);
      await changeText(id, '2031-03-04');
      await remindOnce(id);
      await db.expenseRequest.update({ where: { id }, data: { dueDate: null } });
      const refused = await world.remind(office, id);
      expect([refused.status, refused.body.code]).toEqual([409, 'EXPENSE_REMINDER_TOO_SOON']);
      expect([attempts(), (await row(id)).reminderCount]).toEqual([1, 1]);
      expect((await world.approvals(id)).find(approval => approval.id === unused)).toMatchObject({ status: 'APPROVED', executionStatus: 'NOT_RUN' });
    });

    it('aynı talebe en çok üç hatırlatma: dördüncüsü 409 alır ve onay açılmaz; üçüncünün yinelenmesi yeni gönderim değildir', async () => {
      const id = await sentExpense();
      for (const sent of [1, 2, 3]) {
        await remindOnce(id);
        expect((await row(id)).reminderCount).toBe(sent);
        if (sent < 3) await age(id, 25);
      }
      expect((await world.remind(office, id)).body).toMatchObject({ success: true, newlySent: false, status: 'EMAIL_ALREADY_SENT' });
      await age(id, 25);
      const approvalsBefore = await world.approvals(id);
      const refused = await world.remind(office, id);
      expect([refused.status, refused.body.code]).toEqual([409, 'EXPENSE_REMINDER_LIMIT_REACHED']);
      expect(refused.body.message).toMatch(/en çok 3 hatırlatma/);
      expect([attempts(), (await row(id)).reminderCount]).toEqual([3, 3]);
      expect(await world.approvals(id)).toEqual(approvalsBefore);
    });

    it('karardan önce gönderilmiş hatırlatmalar da sayılır', async () => {
      const id = await sentExpense();
      await db.expenseRequest.update({ where: { id }, data: { reminderCount: 3, lastReminderAt: new Date(Date.now() - 48 * 3_600_000) } });
      expect((await world.remind(office, id)).body.code).toBe('EXPENSE_REMINDER_LIMIT_REACHED');
      await db.expenseRequest.update({ where: { id }, data: { reminderCount: 1, lastReminderAt: new Date(Date.now() - 3_600_000) } });
      expect((await world.remind(office, id)).body.code).toBe('EXPENSE_REMINDER_TOO_SOON');
      expect(attempts()).toBe(0);
    });

    it('kesin reddedilen hatırlatma sayılmaz: aynı onayla hemen yeniden denenir', async () => {
      const id = await sentExpense();
      const approvalId = await ask(id);
      await world.approve(office, approvalId);
      world.smtp.script({ replies: { rcpt: '550 5.1.1 red' } });
      expect((await world.remind(office, id)).body).toMatchObject({ success: false, reasonCode: 'DELIVERY_REJECTED', retryable: true });
      world.smtp.script({});
      expect((await world.remind(office, id)).body).toMatchObject({ success: true, newlySent: true });
      expect((await row(id)).reminderCount).toBe(1);
      expect((await world.approvals(id)).slice(1)).toEqual([{ id: approvalId, status: 'APPROVED', executionStatus: 'SUCCEEDED' }]);
    });

    it('sonucu belirsiz hatırlatma: 24 saat geçse de ne aynı ne değişen içerikle yenisi gönderilir', async () => {
      const id = await sentExpense();
      const approvalId = await ask(id);
      await world.approve(office, approvalId);
      world.smtp.script({ delays: { message: 'silent' } });
      expect((await world.remind(office, id)).body).toMatchObject({ success: false, reasonCode: 'DELIVERY_UNCERTAIN', retryable: false });
      world.smtp.script({});
      await age(id, 25);
      const approvalsBefore = await world.approvals(id);

      expect((await world.remind(office, id)).body).toMatchObject({ success: false, reasonCode: 'DELIVERY_UNCERTAIN', retryable: false });
      await changeText(id, '2031-03-04');
      const refused = await world.remind(office, id);
      expect([refused.status, refused.body.code]).toEqual([409, 'EXPENSE_REMINDER_PREVIOUS_UNCERTAIN']);
      expect(refused.body.message).toMatch(/ulaşmış olabilir/);
      expect([attempts(), (await row(id)).reminderCount]).toEqual([1, 0]);
      expect(await world.approvals(id)).toEqual(approvalsBefore);
    });

    it.each([
      ['SENT', 409, 'EXPENSE_REMINDER_TOO_SOON'],
      ['FAILED', 201, undefined],
    ] as const)('yürütme kaydı açık kalmış hatırlatmanın sonucu bildirim satırından okunur (%s)', async (status, httpStatus, code) => {
      const id = await sentExpense();
      const approvalId = await remindOnce(id);
      // Süreç, taşıyıcı sonucu bildirim satırına yazıldıktan hemen sonra durmuş: onay ve talep sayacı güncellenmemiş.
      await db.officeApprovalRequest.update({ where: { id: approvalId }, data: { executionStatus: 'RUNNING', executedAt: null } });
      await db.clientNotification.updateMany({ where: { dedupeKey: `EXPENSE_REMINDER:ExpenseRequest:${id}:${approvalId}` }, data: { status } });
      await db.expenseRequest.update({ where: { id }, data: { reminderCount: 0, lastReminderAt: null } });
      await changeText(id, '2031-03-04');
      const next = await world.remind(office, id);
      expect([next.status, next.body.code]).toEqual([httpStatus, code]);
      expect(attempts()).toBe(1);
    });

    it('yarış: onaylı iki farklı hatırlatma aynı anda yürütmeye alınırsa yalnız biri geçer', async () => {
      const id = await sentExpense();
      const content = (body: string) => ({ clientId: office.clientId, caseId: office.caseId, subject: 'Sentetik hatırlatma', body });
      const contexts = [];
      for (const body of ['Birinci metin', 'İkinci metin']) {
        const asked = await world.gate.prepare(office.tenantId, office.requesterId, id, content(body), 'REMINDER', new Prisma.Decimal(1000));
        await world.approve(office, (asked as { outcome: { approvalRequestId: string } }).outcome.approvalRequestId);
        const allowed = await world.gate.prepare(office.tenantId, office.requesterId, id, content(body), 'REMINDER', new Prisma.Decimal(1000));
        contexts.push({ body, context: (allowed as { context: { expenseRequestId: string; approvalRequestId: string } }).context });
      }
      const outcomes = await Promise.allSettled(contexts.map(({ body, context }) =>
        world.gate.begin(office.tenantId, office.requesterId, context, content(body), 'muvekkil@test.invalid')));
      expect(outcomes.map(outcome => outcome.status).sort()).toEqual(['fulfilled', 'rejected']);
      const rejected = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected')!;
      expect(rejected.reason.getResponse()).toMatchObject({ code: 'EXPENSE_REMINDER_PREVIOUS_UNCERTAIN' });
      expect((await world.approvals(id)).slice(1).map(approval => approval.executionStatus).sort()).toEqual(['NOT_RUN', 'RUNNING']);
    });
  });
});
