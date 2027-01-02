/**
 * F07 K11 — karara bağlanmış masraf gönderim onayı yeniden istenebilir; Onay Kutusu'nda aynı gönderim için tek açık onay
 * kalır, eskisi kapalı ve denetimlidir, onaylanmamış içerik gönderilmez. Gerçek HTTP hattı + PostgreSQL + yerel sahte SMTP.
 */
import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { AuditService } from '../../audit/audit.service';
import { startExpenseEmailWorld, type ExpenseEmailOffice, type ExpenseEmailWorld } from './expense-email-office.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('EXPENSE_APPROVAL_RESUBMISSION_TEST_DATABASE_REQUIRED');
const dbDescribe = url ? describe : describe.skip;

const DEFAULT_ACCOUNT = { bankName: 'Sentetik Banka', iban: 'TR000000000000000000000001', accountName: 'Sentetik Büro', isDefault: true };

dbDescribe('F07 K11 — masraf gönderim onayının yeniden istenmesi (PostgreSQL + yerel sahte SMTP)', () => {
  jest.setTimeout(90_000);
  let db: PrismaClient;
  let world: ExpenseEmailWorld;
  let office: ExpenseEmailOffice;
  let otherOffice: ExpenseEmailOffice;

  let connectionsBefore = 0;

  /** Bu testin sahte SMTP sunucusuna açtığı bağlantı sayısı. */
  const attempts = () => world.smtp.connections() - connectionsBefore;
  const statuses = async (id: string) => (await world.approvals(id)).map(row => row.status);
  const approvalRow = (id: string) => db.officeApprovalRequest.findUniqueOrThrow({ where: { id } });
  const superseded = async (id: string) => (await world.approvalAudits(id)).filter(row => row.action === 'OFFICE_APPROVAL_SUPERSEDED');
  /** Onay isteyen gönderim denemesi: e-posta çıkmaz, açık onayın kimliği döner. */
  const ask = async (id: string, action: 'send' | 'remind' = 'send'): Promise<string> => {
    const asked = await world[action](office, id);
    expect(asked.body).toMatchObject({ approvalRequired: true, approvalStatus: 'PENDING_APPROVAL' });
    return asked.body.approvalRequestId;
  };
  const changeDueDate = (id: string, day: string) => db.expenseRequest.update({ where: { id }, data: { dueDate: new Date(`${day}T00:00:00.000Z`) } });

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    world = await startExpenseEmailWorld(db);
    office = await world.allowFinance(await world.createOffice({ bankAccounts: [DEFAULT_ACCOUNT] }));
    otherOffice = await world.allowFinance(await world.createOffice({ bankAccounts: [DEFAULT_ACCOUNT] }));
  });
  beforeEach(() => {
    world.smtp.script({});
    world.smtp.received.length = 0;
    world.smtp.accepted.length = 0;
    connectionsBefore = world.smtp.connections();
  });
  afterAll(async () => {
    await world?.close();
    await db?.$disconnect();
    jest.restoreAllMocks();
  });

  it.each([
    ['reject', 'REJECTED', { note: 'Kalem açıklaması eksik' }, /reddedilmişti/],
    ['request-revision', 'REVISION_REQUESTED', { note: 'Vadeyi kontrol edin' }, /düzeltme istenmişti/],
    ['cancel', 'CANCELLED', {}, /kapatılmıştı/],
  ] as const)('%s sonrası aynı içerik yeniden onaya sunulur: tek açık onay, eski karar değişmez ve denetlenir, onaydan önce e-posta çıkmaz', async (action, status, body, wording) => {
    const id = await world.createExpense(office);
    const first = await ask(id);
    expect((await world.decide(office, first, action, body)).status).toBe(201);
    const decided = await approvalRow(first);
    const auditsBefore = await world.approvalAudits(id);

    const asked = await world.send(office, id);
    expect(asked.status).toBe(201);
    expect(asked.body).toMatchObject({ approvalRequired: true, approvalStatus: 'PENDING_APPROVAL', message: expect.stringMatching(wording) });
    const second = asked.body.approvalRequestId;
    expect(second).not.toBe(first);
    expect(await statuses(id)).toEqual([status, 'PENDING_APPROVAL']);

    // Eski kayıt kapalı kalır: karar, karar veren, not ve niyet aynı; yalnız benzersizlik anahtarı yeni talebe bırakılır.
    const { idempotencyKey: _oldKey, ...kept } = decided;
    expect(await approvalRow(first)).toMatchObject(kept);
    const auditsAfter = await world.approvalAudits(id);
    expect(auditsAfter.slice(0, auditsBefore.length)).toEqual(auditsBefore);
    expect(await superseded(id)).toEqual([expect.objectContaining({
      entityId: first, userId: office.requesterId,
      metadata: expect.objectContaining({ reason: 'RESUBMITTED', status, supersededByApprovalRequestId: second, targetRef: id }),
    })]);
    // Denetim ve onay yanıtı ham niyeti / içeriği taşımaz.
    expect(JSON.stringify(await superseded(id))).not.toMatch(/muvekkil@test\.invalid|TR0000|Tebligat/);

    // Onay verilmeden yinelenen istek yeni kayıt açmaz ve göndermez.
    expect(await ask(id)).toBe(second);
    expect(await statuses(id)).toEqual([status, 'PENDING_APPROVAL']);
    expect(await superseded(id)).toHaveLength(1);
    expect(attempts()).toBe(0);

    await world.approve(office, second);
    expect((await world.send(office, id)).body).toMatchObject({ success: true, newlySent: true });
    expect(world.smtp.accepted).toHaveLength(1);
    expect((await world.notifications(id)).map(row => row.dedupeKey)).toEqual([`EXPENSE_REQUEST:ExpenseRequest:${id}:${second}`]);
  });

  it('değiştirilerek verilen onay gönderimi açmaz; içerik yeniden onaya sunulur', async () => {
    const id = await world.createExpense(office);
    const first = await ask(id);
    await db.officeApprovalRequest.update({
      where: { id: first },
      data: { status: 'APPROVED_WITH_CHANGES', approverUserId: office.approverId, decidedAt: new Date(), replacementSavedIntent: { totalAmount: '1.00' }, replacementPayloadHash: 'sentetik' },
    });
    const second = await ask(id);
    expect(second).not.toBe(first);
    expect(await statuses(id)).toEqual(['APPROVED_WITH_CHANGES', 'PENDING_APPROVAL']);
    expect(attempts()).toBe(0);
  });

  it('içerik değişince eski açık onay kapanır ve denetlenir; kapanan onay artık karara bağlanamaz, yeni içerik onaysız gitmez', async () => {
    const id = await world.createExpense(office);
    const first = await ask(id);
    await changeDueDate(id, '2027-01-15');
    const second = await ask(id);

    expect(second).not.toBe(first);
    expect(await statuses(id)).toEqual(['CANCELLED', 'PENDING_APPROVAL']);
    expect((await approvalRow(first)).decidedAt).toBeInstanceOf(Date);
    expect((await approvalRow(first)).approverUserId).toBeNull();
    expect(await superseded(id)).toEqual([expect.objectContaining({
      entityId: first, userId: office.requesterId,
      metadata: expect.objectContaining({ reason: 'CONTENT_CHANGED', statusBefore: 'PENDING_APPROVAL', status: 'CANCELLED', supersededByApprovalRequestId: second }),
    })]);
    expect((await world.decide(office, first, 'approve')).status).toBe(409);
    expect(attempts()).toBe(0);

    await world.approve(office, second);
    expect((await world.send(office, id)).body).toMatchObject({ success: true, newlySent: true });
    expect(world.smtp.accepted).toHaveLength(1);
  });

  it('onaylı içeriğe geri dönülünce o onay geçerlidir; bekleyen öteki içerik onayı açık kalmaz', async () => {
    const id = await world.createExpense(office);
    const approvedId = await world.requestAndApprove(office, id);
    await changeDueDate(id, '2027-02-15');
    const waiting = await ask(id);
    await db.expenseRequest.update({ where: { id }, data: { dueDate: null } });

    expect((await world.send(office, id)).body).toMatchObject({ success: true, newlySent: true });
    expect(await world.approvals(id)).toEqual([
      { id: approvedId, status: 'APPROVED', executionStatus: 'SUCCEEDED' },
      { id: waiting, status: 'CANCELLED', executionStatus: 'NOT_RUN' },
    ]);
    expect(await superseded(id)).toEqual([expect.objectContaining({
      entityId: waiting, metadata: expect.objectContaining({ supersededByApprovalRequestId: approvedId }),
    })]);
  });

  it('eşzamanlı yeniden sunumda tek açık onay ve tek kapatma kaydı oluşur', async () => {
    const id = await world.createExpense(office);
    const first = await ask(id);
    expect((await world.decide(office, first, 'reject', { note: 'Yeniden bakın' })).status).toBe(201);

    const answers = await Promise.all([world.send(office, id), world.send(office, id), world.send(office, id)]);
    expect(new Set(answers.map(answer => answer.body.approvalRequestId)).size).toBe(1);
    expect(await statuses(id)).toEqual(['REJECTED', 'PENDING_APPROVAL']);
    expect(await superseded(id)).toHaveLength(1);
    expect(attempts()).toBe(0);
  });

  it('karar ile yeniden sunum yarışında ya eski onay karara bağlanır ya da kapanır; iki açık onay kalmaz', async () => {
    const id = await world.createExpense(office);
    const first = await ask(id);
    await changeDueDate(id, '2027-03-15');
    const [decision, asked] = await Promise.all([world.decide(office, first, 'approve'), world.send(office, id)]);

    expect(asked.body).toMatchObject({ approvalRequired: true, approvalStatus: 'PENDING_APPROVAL' });
    const rows = await world.approvals(id);
    expect(rows.filter(row => row.status === 'PENDING_APPROVAL').map(row => row.id)).toEqual([asked.body.approvalRequestId]);
    expect(rows.find(row => row.id === first)!.status).toBe(decision.status === 201 ? 'APPROVED' : 'CANCELLED');
    expect(attempts()).toBe(0);
  });

  it('ilk gönderim ile hatırlatma onayı ayrı türdür: biri ötekinin açık onayını kapatmaz', async () => {
    const id = await world.createExpense(office);
    await world.requestAndApprove(office, id);
    expect((await world.send(office, id)).body).toMatchObject({ success: true });
    const reminder = await ask(id, 'remind');
    await changeDueDate(id, '2027-04-15');
    const resend = await ask(id);

    expect((await approvalRow(reminder)).status).toBe('PENDING_APPROVAL');
    const newReminder = await ask(id, 'remind');
    expect((await approvalRow(resend)).status).toBe('PENDING_APPROVAL');
    // Vade değiştiği için eski hatırlatma onayı da geçersizdir: yalnız kendi türünün yeni talebi onu kapatır.
    expect([newReminder === reminder, (await approvalRow(reminder)).status]).toEqual([false, 'CANCELLED']);
    expect((await statuses(id)).filter(status => status === 'PENDING_APPROVAL')).toHaveLength(2);
  });

  it('kapanan talebin ilk gönderim ve hatırlatma onayları birlikte kapanır; verilmiş karar değişmez', async () => {
    const id = await world.createExpense(office);
    const sentWith = await world.requestAndApprove(office, id);
    expect((await world.send(office, id)).body).toMatchObject({ success: true });
    const reminder = await ask(id, 'remind');
    await changeDueDate(id, '2027-05-15');
    const resend = await ask(id);

    await db.$transaction(tx => world.gate.closeOpenApprovals(tx, office.tenantId, office.approverId, id));
    expect(await world.approvals(id)).toEqual([
      { id: sentWith, status: 'APPROVED', executionStatus: 'SUCCEEDED' },
      { id: reminder, status: 'CANCELLED', executionStatus: 'NOT_RUN' },
      { id: resend, status: 'CANCELLED', executionStatus: 'NOT_RUN' },
    ]);
    const closures = (await world.approvalAudits(id)).filter(row => row.action === 'OFFICE_APPROVAL_CANCELLED');
    expect(closures.map(row => row.entityId).sort()).toEqual([reminder, resend].sort());
    for (const row of closures) expect(row).toMatchObject({ userId: office.approverId, metadata: { reason: 'EXPENSE_CLOSED', status: 'CANCELLED', targetRef: id } });
    expect((await world.decide(office, reminder, 'approve')).status).toBe(409);
  });

  it.each([
    ['iptal', (id: string) => world.cancelExpense(office, id), 'CANCELLED'],
    ['kalanı bitiren ödeme', (id: string) => world.pay(office, id, 1000), 'PAID'],
  ] as const)('%s bekleyen ilk gönderim ve hatırlatma onaylarını aynı işlemde kapatır; sonradan karar verilemez', async (_label, close, status) => {
    const id = await world.createExpense(office);
    const sentWith = await world.requestAndApprove(office, id);
    expect((await world.send(office, id)).body).toMatchObject({ success: true });
    const reminder = await ask(id, 'remind');
    await changeDueDate(id, '2027-06-15');
    const resend = await ask(id);

    expect((await close(id)).status).toBe(201);
    expect((await db.expenseRequest.findUniqueOrThrow({ where: { id } })).status).toBe(status);
    expect(await world.approvals(id)).toEqual([
      { id: sentWith, status: 'APPROVED', executionStatus: 'SUCCEEDED' },
      { id: reminder, status: 'CANCELLED', executionStatus: 'NOT_RUN' },
      { id: resend, status: 'CANCELLED', executionStatus: 'NOT_RUN' },
    ]);
    const closures = (await world.approvalAudits(id)).filter(row => row.action === 'OFFICE_APPROVAL_CANCELLED');
    expect(closures.map(row => [row.entityId, row.userId, (row.metadata as { reason: string }).reason]).sort())
      .toEqual([reminder, resend].sort().map(entityId => [entityId, office.approverId, 'EXPENSE_CLOSED']));
    expect((await world.decide(office, reminder, 'approve')).status).toBe(409);
    expect(world.smtp.accepted).toHaveLength(1);
  });

  it('kalan bırakan ödeme ve reddedilen iptal bekleyen onayı kapatmaz', async () => {
    const id = await world.createExpense(office);
    const waiting = await ask(id);
    expect((await world.pay(office, id, 400)).status).toBe(201);
    expect((await world.cancelExpense(office, id)).status).toBe(400);
    expect(await world.approvals(id)).toEqual([{ id: waiting, status: 'PENDING_APPROVAL', executionStatus: 'NOT_RUN' }]);
  });

  it('denetim kaydı yazılamazsa eski onay kapanmaz ve yenisi açılmaz', async () => {
    const id = await world.createExpense(office);
    const first = await ask(id);
    expect((await world.decide(office, first, 'reject', { note: 'Yeniden bakın' })).status).toBe(201);
    const before = [await db.officeApprovalRequest.findMany({ where: { targetRef: id } }), await world.approvalAudits(id)];

    const original = AuditService.prototype.logInTransaction;
    const failing = jest.spyOn(AuditService.prototype, 'logInTransaction').mockImplementation(async function (this: AuditService, tx, input) {
      if (input.action === 'OFFICE_APPROVAL_SUPERSEDED') throw new Error('sentetik denetim hatası');
      return original.call(this, tx, input);
    });
    try {
      expect((await world.send(office, id)).status).toBe(500);
    } finally {
      failing.mockRestore();
    }
    expect([await db.officeApprovalRequest.findMany({ where: { targetRef: id } }), await world.approvalAudits(id)]).toEqual(before);
    expect(await ask(id)).not.toBe(first);
  });

  it('dosyayla ilgisi olmayan ve başka bürodan kişi onay kaydını kapatamaz ya da yenileyemez (404, iz yok)', async () => {
    const id = await world.createExpense(office);
    const first = await ask(id);
    expect((await world.decide(office, first, 'reject', { note: 'Yeniden bakın' })).status).toBe(201);
    const before = [await db.officeApprovalRequest.findMany({ where: { targetRef: id } }), await world.approvalAudits(id)];

    const missing = await world.send(office, 'yok');
    for (const actorId of [office.outsiderId, otherOffice.requesterId, otherOffice.approverId]) {
      const refused = await world.send(office, id, actorId);
      expect([refused.status, refused.body]).toEqual([404, missing.body]);
    }
    expect([await db.officeApprovalRequest.findMany({ where: { targetRef: id } }), await world.approvalAudits(id)]).toEqual(before);
  });
});
