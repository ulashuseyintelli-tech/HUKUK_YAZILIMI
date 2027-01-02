/**
 * F07 K2 — sonucu belirsiz masraf gönderimi büro ortağı / yöneticisi tarafından gerekçeyle kapatılır: hiçbir şey yeniden
 * gönderilmez, eski izler değişmez, yeni gönderim yeni onay ister. Gerçek HTTP hattı + PostgreSQL + yerel sahte SMTP.
 */
import { Logger } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { PrismaClient, type LawyerRank, type StaffType, type UserRole } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { F03ReadGuard } from '../../../common/f03-read.guard';
import { ViewerWriteDenyGuard } from '../../auth/guards/viewer-write-deny.guard';
import type { ExpenseSendContext } from '../../client-notification/expense-send-approval.service';
import { ExpenseSendClosureController } from '../../client-notification/expense-send-closure.controller';
import { startExpenseEmailWorld, type ExpenseEmailOffice, type ExpenseEmailWorld } from './expense-email-office.fixture';
import { grantClientFinance } from '../../../../test/finance-access';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('EXPENSE_SEND_CLOSURE_TEST_DATABASE_REQUIRED');
const dbDescribe = url ? describe : describe.skip;

const ACCOUNT = { bankName: 'Sentetik Banka', iban: 'TR000000000000000000000001', accountName: 'Sentetik Büro', isDefault: true };
const REASON = 'Sunucu kayıtlarında ileti görünmüyor; müvekkille telefonla konuşuldu.';
const MINUTE = 60_000;

dbDescribe('F07 K2 — sonucu belirsiz masraf gönderiminin gerekçeli kapatılması (PostgreSQL + yerel sahte SMTP)', () => {
  jest.setTimeout(120_000);
  let db: PrismaClient;
  let world: ExpenseEmailWorld;
  let office: ExpenseEmailOffice;
  let otherOffice: ExpenseEmailOffice;
  let connectionsBefore = 0;

  /** Bu testin sahte SMTP sunucusuna açtığı bağlantı sayısı (sağlayıcı çağrısı). */
  const attempts = () => world.smtp.connections() - connectionsBefore;
  /** Kapatmanın dokunabileceği ya da dokunmaması gereken bütün kalıcı izler (ham satırlar). */
  const traces = async (id: string) => ({
    request: await db.expenseRequest.findUniqueOrThrow({ where: { id } }),
    notifications: await db.clientNotification.findMany({ where: { dedupeKey: { contains: `:ExpenseRequest:${id}:` } }, orderBy: { createdAt: 'asc' } }),
    approvals: await db.officeApprovalRequest.findMany({ where: { targetRef: id }, orderBy: { createdAt: 'asc' } }),
    approvalAudits: await world.approvalAudits(id),
    audits: await db.expenseAuditLog.findMany({ where: { expenseRequestId: id }, orderBy: { createdAt: 'asc' } }),
  });
  const notificationOf = async (id: string) => (await traces(id)).notifications.at(-1)!;
  /** Gönderimin bütün izlerini geriye alır (gerçek zaman beklenmez). */
  const age = async (id: string, minutes: number) => {
    const back = (at: Date | null) => at && new Date(at.getTime() - minutes * MINUTE);
    const { notifications, approvals, request } = await traces(id);
    await db.expenseRequest.update({ where: { id }, data: { lastReminderAt: back(request.lastReminderAt) } });
    for (const row of notifications) await db.clientNotification.update({ where: { id: row.id }, data: { updatedAt: back(row.updatedAt)! } });
    for (const row of approvals) await db.officeApprovalRequest.update({ where: { id: row.id }, data: { runningStartedAt: back(row.runningStartedAt), executedAt: back(row.executedAt) } });
  };
  /** Onaylı ilk gönderimi (ya da hatırlatmayı) sunucu iletiyi alıp yanıt vermeden bırakır: sonuç belirsizdir. */
  const uncertain = async (id: string, action: 'send' | 'remind' = 'send', of = office): Promise<string> => {
    const asked = await world[action](of, id);
    expect(asked.body).toMatchObject({ approvalStatus: 'PENDING_APPROVAL' });
    await world.approve(of, asked.body.approvalRequestId);
    // İleti sunucuya ulaştıktan sonra bağlantı kopar: süre sınırıyla aynı belirsiz sonuç, 4 sn beklemeden. Süre sınırının kendisi
    // slow-email-provider testinde ölçülür.
    world.smtp.script({ delays: { message: 'drop' } });
    expect((await world[action](of, id)).body).toMatchObject({ success: false, reasonCode: 'DELIVERY_UNCERTAIN', retryable: false });
    world.smtp.script({});
    return asked.body.approvalRequestId;
  };
  /** Sonucu belirsiz ve artık sürmediği kesin (16 dakikalık) ilk gönderim. */
  const closable = async (over: Record<string, unknown> = {}): Promise<{ id: string; approvalId: string; notificationId: string }> => {
    const id = await world.createExpense(office, over);
    const approvalId = await uncertain(id);
    await age(id, 16);
    return { id, approvalId, notificationId: (await notificationOf(id)).id };
  };
  const close = (id: string, notificationId: string, actorId = office.approverId, reason: unknown = REASON) =>
    world.closeSend(id, { notificationId, reason }, actorId);
  /** Aynı büroda verilen unvanla, istenirse dosyaya bağlı kişi. */
  const person = async (over: { role?: UserRole; lawyerRank?: LawyerRank; staffType?: StaffType; onCase?: boolean }): Promise<string> => {
    const mark = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const user = await db.user.create({ data: { tenantId: office.tenantId, email: `k2-${mark}@test.invalid`, name: 'K2', surname: 'Sentetik', role: over.role ?? 'USER' } });
    const base = { tenantId: office.tenantId, officeId: office.officeId, userId: user.id };
    if (over.staffType) {
      const card = await db.staffMember.create({ data: { ...base, firstName: 'K2', lastName: 'Sentetik', staffType: over.staffType, canApproveFinance: true, canSendNotifications: true } });
      if (over.onCase !== false) await db.caseStaff.create({ data: { caseId: office.caseId, staffMemberId: card.id, roleOnCase: 'MUHASEBE', canView: true, canEdit: true, canApprove: true } });
    } else {
      const card = await db.lawyer.create({ data: { ...base, name: 'K2', surname: 'Sentetik', lawyerRank: over.lawyerRank ?? 'LAWYER' } });
      if (over.onCase !== false) await db.caseLawyer.create({ data: { caseId: office.caseId, lawyerId: card.id } });
    }
    await grantClientFinance(db, office.tenantId, user.id, office.clientId); // Soru 17 (B): ret yalnız kapatma yetkisi ya da dosya bağındandır
    return user.id;
  };

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    world = await startExpenseEmailWorld(db);
    office = await world.allowFinance(await world.createOffice({ bankAccounts: [ACCOUNT] }));
    otherOffice = await world.allowFinance(await world.createOffice({ bankAccounts: [ACCOUNT] }));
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

  it('kapatma: sağlayıcı çağrılmaz, gönderim izleri ve eski denetim kayıtları değişmez, tek yeni denetim kaydı yazılır', async () => {
    const { id, approvalId, notificationId } = await closable();
    // Bugünkü kilit: aynı içerik ne yeniden gider ne yeni onaya sunulur.
    expect((await world.send(office, id)).body).toMatchObject({ success: false, reasonCode: 'DELIVERY_UNCERTAIN', retryable: false });
    const before = await traces(id);
    expect(attempts()).toBe(1);

    expect((await world.sendClosure(id, office.approverId)).body).toEqual({
      canClose: true,
      sends: [{ notificationId, purpose: 'REQUEST', state: 'AVAILABLE', attemptedAt: expect.any(String) }],
    });
    const closed = await close(id, notificationId);
    expect(closed.status).toBe(201);
    expect(closed.body).toEqual({
      canClose: true,
      sends: [{ notificationId, purpose: 'REQUEST', state: 'CLOSED', attemptedAt: expect.any(String), closedAt: expect.any(String), reason: REASON }],
    });

    const after = await traces(id);
    expect(attempts()).toBe(1);
    expect(after.request).toEqual(before.request);
    expect(after.notifications).toEqual(before.notifications);
    expect(after.notifications).toEqual([expect.objectContaining({ id: notificationId, status: 'PENDING', errorMessage: null, sentAt: null })]);
    // Onayın kararı değişmez; yalnız yürütmesi "sürüyor" olmaktan çıkar.
    expect(after.approvals).toEqual([{ ...before.approvals[0], executionStatus: 'STALE' }]);
    expect(after.approvals[0]).toMatchObject({ id: approvalId, status: 'APPROVED', approverUserId: office.approverId });
    expect(after.approvalAudits).toEqual(before.approvalAudits);
    expect(after.audits.slice(0, -1)).toEqual(before.audits);
    expect(after.audits.at(-1)).toMatchObject({
      action: 'SEND_CLOSED', userId: office.approverId,
      details: { notificationId, approvalRequestId: approvalId, purpose: 'REQUEST', reason: REASON, mayHaveReachedClient: true },
    });
    // "Gönderilmedi" beyanı hiçbir kayıtta yok.
    expect(JSON.stringify([after.notifications, after.audits.at(-1)])).not.toMatch(/NOT_SENT|gönderilmedi|FAILED/i);
  });

  it('kapatılan gönderim kendiliğinden yinelenmez: yeni gönderim yeni onay ister, eski onay ve bildirim satırı kullanılmaz', async () => {
    const { id, approvalId, notificationId } = await closable();
    expect((await close(id, notificationId)).status).toBe(201);

    const asked = await world.send(office, id);
    expect(asked.status).toBe(201);
    expect(asked.body).toMatchObject({ approvalRequired: true, approvalStatus: 'PENDING_APPROVAL', message: expect.stringMatching(/kapatılmıştı/) });
    const second = asked.body.approvalRequestId;
    expect(second).not.toBe(approvalId);
    // Onay gelmeden yinelenen istek ne gönderir ne ikinci onay açar.
    expect((await world.send(office, id)).body.approvalRequestId).toBe(second);
    expect(attempts()).toBe(1);

    await world.approve(office, second);
    expect((await world.send(office, id)).body).toMatchObject({ success: true, newlySent: true });
    expect((await world.send(office, id)).body).toMatchObject({ success: true, newlySent: false });
    expect([attempts(), world.smtp.accepted.length]).toEqual([2, 1]);
    const { notifications, approvals } = await traces(id);
    // Onaycı, önceki e-postanın ulaşmış olabileceğini talebin gerekçesinde görür.
    expect(approvals.map(row => row.reason)).toEqual([null, expect.stringMatching(/belirsizken kapatılmıştı .*ulaşmış olabilir/)]);
    expect(notifications.map(row => [row.dedupeKey, row.status])).toEqual([
      [`EXPENSE_REQUEST:ExpenseRequest:${id}:${approvalId}`, 'PENDING'],
      [`EXPENSE_REQUEST:ExpenseRequest:${id}:${second}`, 'SENT'],
    ]);
    expect(approvals.map(row => [row.id, row.status, row.executionStatus])).toEqual([[approvalId, 'APPROVED', 'STALE'], [second, 'APPROVED', 'SUCCEEDED']]);
  });

  it.each(['PARTNER', 'MANAGER'] as const)('dosyaya bağlı %s kapatabilir', async (lawyerRank) => {
    const { id, notificationId } = await closable();
    const actorId = await person({ lawyerRank });
    expect((await close(id, notificationId, actorId)).status).toBe(201);
    expect((await traces(id)).audits.at(-1)).toMatchObject({ action: 'SEND_CLOSED', userId: actorId });
  });

  describe('ret: hiçbir satır yazılmaz', () => {
    let target: Awaited<ReturnType<typeof closable>>;
    let before: Awaited<ReturnType<typeof traces>>;
    beforeAll(async () => {
      target = await closable();
      before = await traces(target.id);
    });
    afterEach(async () => expect(await traces(target.id)).toEqual(before));

    it.each([
      ['avukat', { lawyerRank: 'LAWYER' }],
      ['yetkili avukat', { lawyerRank: 'AUTHORIZED' }],
      ['yalnız sistem yöneticisi (ADMIN)', { role: 'ADMIN', lawyerRank: 'LAWYER' }],
      ['onay yetkisi işaretli personel', { staffType: 'MUHASEBE' }],
    ] as const)('%s dosyaya bağlı olsa da kapatamaz (403); ekran bilgisi de yetki göstermez', async (_title, over) => {
      const actorId = await person(over);
      const refused = await close(target.id, target.notificationId, actorId);
      expect([refused.status, refused.body.code]).toEqual([403, 'EXPENSE_SEND_CLOSE_DENIED']);
      expect(refused.body.message).toMatch(/büro ortağı ya da yöneticisi/);
      expect((await world.sendClosure(target.id, actorId)).body).toMatchObject({ canClose: false, sends: [{ state: 'AVAILABLE' }] });
    });

    it('görüntüleyici (VIEWER) hesabı ortak kartı taşısa da kapatamaz (403)', async () => {
      expect((await close(target.id, target.notificationId, await person({ role: 'VIEWER', lawyerRank: 'PARTNER' }))).status).toBe(403);
    });

    it('dosyaya bağlı olmayan ortak ve başka büronun ortağı var olmayan taleple aynı yanıtı alır (404)', async () => {
      const missing = { close: await close('yok', target.notificationId), read: await world.sendClosure('yok', office.approverId) };
      expect([missing.close.status, missing.read.status]).toEqual([404, 404]);
      for (const actorId of [await person({ lawyerRank: 'PARTNER', onCase: false }), otherOffice.approverId]) {
        const [refused, read] = [await close(target.id, target.notificationId, actorId), await world.sendClosure(target.id, actorId)];
        expect([refused.status, refused.body]).toEqual([404, missing.close.body]);
        expect([read.status, read.body]).toEqual([404, missing.read.body]);
      }
    });

    it('görüntüleyici var olan talebin gönderimini okurken olmayan taleple aynı yanıtı alır (404)', async () => {
      const viewerId = await person({ role: 'VIEWER', onCase: false });
      const [missing, read] = [await world.sendClosure('yok', viewerId), await world.sendClosure(target.id, viewerId)];
      expect([read.status, read.body]).toEqual([404, missing.body]);
    });

    it('başka talebin gönderim kaydı bu talep üzerinden kapatılamaz (404)', async () => {
      const other = await closable();
      const untouched = await traces(other.id);
      expect((await close(target.id, other.notificationId)).status).toBe(404);
      expect(await traces(other.id)).toEqual(untouched);
    });

    it.each([
      ['yok', undefined],
      ['boş', ''],
      ['yalnız boşluk', '   \n '],
      ['501 karakter', 'a'.repeat(501)],
      ['metin değil', 5],
    ])('gerekçe zorunlu (%s): 400, nedeni söyler', async (_title, reason) => {
      const refused = await world.closeSend(target.id, { notificationId: target.notificationId, ...(reason === undefined ? {} : { reason }) }, office.approverId);
      expect([refused.status, refused.body.message.join(' ')]).toEqual([400, expect.stringMatching(/Kapatma gerekçesi/)]);
    });
  });

  describe('gönderim belirsizken içerik ya da ödeme hesabı değişirse', () => {
    const useAccount = (digit: number, of: ExpenseEmailOffice) =>
      db.officeBankAccount.updateMany({ where: { officeId: of.officeId, isDefault: true }, data: { iban: `TR${'0'.repeat(23)}${digit}` } });
    let own: ExpenseEmailOffice;
    beforeEach(async () => { own = await world.allowFinance(await world.createOffice({ bankAccounts: [ACCOUNT] })); });

    it.each([
      ['banka hesabı', () => useAccount(5, own)],
      ['masraf tutarı', (id: string) => db.expenseRequest.update({ where: { id }, data: { totalAmount: 1200, requestItems: { updateMany: { where: {}, data: { finalAmount: 1200 } } } } })],
    ] as const)('%s değişse de kapatılmadan yeni onay açılmaz (409, kapatma yolu yazar); kapatılınca onaycı uyarıyı görür', async (_title, change) => {
      const id = await world.createExpense(own);
      const approvalId = await uncertain(id, 'send', own);
      await change(id);
      const before = await traces(id);

      const refused = await world.send(own, id);
      expect([refused.status, refused.body.code]).toEqual([409, 'EXPENSE_SEND_PREVIOUS_UNCERTAIN']);
      expect(refused.body.message).toMatch(/gönderilmedi.*ulaşmış olabilir.*büro ortağı ya da yöneticisi.*kapat/i);
      expect(await traces(id)).toEqual(before);
      expect(attempts()).toBe(1);

      await age(id, 16);
      expect((await close(id, before.notifications[0].id, own.approverId)).status).toBe(201);
      const asked = await world.send(own, id);
      expect(asked.body).toMatchObject({ approvalRequired: true, approvalStatus: 'PENDING_APPROVAL' });
      expect((await traces(id)).approvals.map(row => [row.id, row.reason])).toEqual([
        [approvalId, null], [asked.body.approvalRequestId, expect.stringMatching(/belirsizken kapatılmıştı .*ulaşmış olabilir/)],
      ]);
      expect(attempts()).toBe(1);
      await world.approve(own, asked.body.approvalRequestId);
      expect((await world.send(own, id)).body).toMatchObject({ success: true, newlySent: true });
    });

    it('belirsiz gönderimden önce verilmiş öteki onay da kullanılmaz: önce kapatma, sonra yeni onay gerekir', async () => {
      const id = await world.createExpense(own);
      await useAccount(5, own);
      const early = await world.requestAndApprove(own, id);
      await useAccount(1, own);
      await uncertain(id, 'send', own);
      await useAccount(5, own);
      expect((await world.send(own, id)).body.code).toBe('EXPENSE_SEND_PREVIOUS_UNCERTAIN');

      const uncertainSend = await notificationOf(id);
      await db.clientNotification.update({ where: { id: uncertainSend.id }, data: { updatedAt: new Date(Date.now() - 16 * MINUTE) } });
      // Yalnız kapatma bekleme süresi geriye alınır; erken onayın kararı gönderimden önce kalır.
      await db.officeApprovalRequest.update({ where: { id: early }, data: { decidedAt: new Date(Date.now() - 30 * MINUTE) } });
      await db.officeApprovalRequest.updateMany({ where: { targetRef: id, executionStatus: 'RUNNING' }, data: { runningStartedAt: new Date(Date.now() - 16 * MINUTE) } });
      expect((await close(id, uncertainSend.id, own.approverId)).status).toBe(201);
      const asked = await world.send(own, id);
      expect(asked.body).toMatchObject({ approvalRequired: true, approvalStatus: 'PENDING_APPROVAL', message: expect.stringMatching(/ulaşmış olabilir/) });
      expect(asked.body.approvalRequestId).not.toBe(early);
      expect(attempts()).toBe(1);
    });

    it('iki farklı içeriğin onaylı gönderimi yarışırsa ikincisi taşıyıcıdan hemen önce durur', async () => {
      const id = await world.createExpense(own);
      const content = (body: string) => ({ clientId: own.clientId, caseId: own.caseId, subject: 'Sentetik', body });
      const prepared = async (body: string) => {
        const asked = await world.gate.prepare(own.tenantId, own.requesterId, id, content(body)) as { outcome: { approvalRequestId: string } };
        await world.approve(own, asked.outcome.approvalRequestId);
        return (await world.gate.prepare(own.tenantId, own.requesterId, id, content(body)) as { context: ExpenseSendContext }).context;
      };
      const [first, second] = [await prepared('birinci metin'), await prepared('ikinci metin')];
      await world.gate.begin(own.tenantId, own.requesterId, first, content('birinci metin'), 'muvekkil@test.invalid');
      await expect(world.gate.begin(own.tenantId, own.requesterId, second, content('ikinci metin'), 'muvekkil@test.invalid'))
        .rejects.toMatchObject({ status: 409, response: { code: 'EXPENSE_SEND_PREVIOUS_UNCERTAIN' } });
      expect((await world.approvals(id)).map(row => row.executionStatus)).toEqual(['RUNNING', 'NOT_RUN']);
    });
  });

  it('salt okunur kurulumda ve görüntüleyici hesapta yazma ucu kapıdadır', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, ExpenseSendClosureController)).toEqual(expect.arrayContaining([F03ReadGuard, ViewerWriteDenyGuard]));
  });

  describe('kapatılabilecek gönderim', () => {
    it('sürüyor olabilecek gönderim kapatılamaz: 409, ne zaman kapatılabileceği yazar', async () => {
      const id = await world.createExpense(office);
      await uncertain(id);
      const before = await traces(id);
      const { id: notificationId } = before.notifications[0];
      const [view] = (await world.sendClosure(id, office.approverId)).body.sends;
      expect(view).toMatchObject({ notificationId, state: 'SEND_IN_PROGRESS' });
      expect(new Date(view.availableAt).getTime() - new Date(view.attemptedAt).getTime()).toBe(15 * MINUTE);

      const refused = await close(id, notificationId);
      expect([refused.status, refused.body.code, refused.body.availableAt]).toEqual([409, 'EXPENSE_SEND_IN_PROGRESS', view.availableAt]);
      expect(await traces(id)).toEqual(before);
    });

    it('sağlayıcının kabul ettiği gönderim kapatılamaz: 409, iz değişmez', async () => {
      const id = await world.createExpense(office);
      await world.requestAndApprove(office, id);
      expect((await world.send(office, id)).body).toMatchObject({ success: true });
      await age(id, 16);
      const before = await traces(id);
      const refused = await close(id, before.notifications[0].id);
      expect([refused.status, refused.body.code]).toEqual([409, 'EXPENSE_SEND_PROVIDER_ACCEPTED']);
      expect((await world.sendClosure(id, office.approverId)).body.sends).toEqual([]);
      expect(await traces(id)).toEqual(before);
    });

    it('kabul yalnız denetim kaydında kalmış olsa da kapatılamaz', async () => {
      const { id, notificationId } = await closable();
      await db.expenseAuditLog.create({ data: { expenseRequestId: id, action: 'EMAIL_SENT', details: { via: 'dispatcher', notificationId } } });
      expect((await close(id, notificationId)).body.code).toBe('EXPENSE_SEND_PROVIDER_ACCEPTED');
    });

    it('kabul kapatmayla yarışırsa: önce yazılan kabul görülür ve gönderim kapatılmaz', async () => {
      const { id, notificationId } = await closable();
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      let stamped!: () => void;
      const written = new Promise<void>(resolve => { stamped = resolve; });
      const acceptance = db.$transaction(async tx => {
        await tx.clientNotification.update({ where: { id: notificationId }, data: { status: 'SENT', sentAt: new Date() } });
        stamped();
        await held;
      }, { timeout: 20_000 });
      await written;
      const closing = close(id, notificationId).then(response => response);
      await new Promise(resolve => setTimeout(resolve, 500));
      release();
      await acceptance;
      expect((await closing).body.code).toBe('EXPENSE_SEND_PROVIDER_ACCEPTED');
      expect((await world.approvals(id))[0].executionStatus).toBe('RUNNING');
    });

    it('kesin reddedilen gönderim kapatılmaz: kapatmadan yeniden denenebilir', async () => {
      const id = await world.createExpense(office);
      await world.requestAndApprove(office, id);
      world.smtp.script({ replies: { rcpt: '550 5.1.1 red' } });
      expect((await world.send(office, id)).body).toMatchObject({ success: false, reasonCode: 'DELIVERY_REJECTED' });
      world.smtp.script({});
      await age(id, 16);
      const refused = await close(id, (await notificationOf(id)).id);
      expect([refused.status, refused.body.code]).toEqual([409, 'EXPENSE_SEND_NOT_UNCERTAIN']);
      expect((await world.send(office, id)).body).toMatchObject({ success: true, newlySent: true });
    });

    it('eşzamanlı iki kapatmadan yalnız biri yazar; kapalı gönderim yeniden kapatılamaz', async () => {
      const { id, notificationId } = await closable();
      const answers = await Promise.all([close(id, notificationId), close(id, notificationId)]);
      expect(answers.map(answer => answer.status).sort()).toEqual([201, 409]);
      expect(answers.find(answer => answer.status === 409)!.body.code).toBe('EXPENSE_SEND_ALREADY_CLOSED');
      expect((await close(id, notificationId)).body.code).toBe('EXPENSE_SEND_ALREADY_CLOSED');
      expect((await traces(id)).audits.filter(row => row.action === 'SEND_CLOSED')).toHaveLength(1);
    });

    it('denetim kaydı yazılamazsa gönderim kapanmaz', async () => {
      const { id, notificationId } = await closable();
      const before = await traces(id);
      const original = db.$transaction.bind(db) as (run: (tx: object) => Promise<unknown>, options?: object) => Promise<unknown>;
      const broken = jest.spyOn(db, '$transaction').mockImplementationOnce(((run: (tx: object) => Promise<unknown>, options?: object) =>
        original(tx => run(new Proxy(tx, { get: (target, key) => {
          const value = Reflect.get(target, key);
          return key === 'expenseAuditLog' ? Object.assign(Object.create(value), { create: async () => { throw new Error('sentetik denetim hatası'); } }) : value;
        } })), options)) as never);
      try {
        expect((await close(id, notificationId)).status).toBe(500);
      } finally {
        broken.mockRestore();
      }
      expect(await traces(id)).toEqual(before);
      expect((await close(id, notificationId)).status).toBe(201);
    });

    it('süreç, taşıyıcı çağrılmadan durmuşsa (onay hiç yürütülmemiş) kalan kilit de kapatılır', async () => {
      const id = await world.createExpense(office);
      const approvalId = await world.requestAndApprove(office, id);
      const row = await db.clientNotification.create({ data: {
        tenantId: office.tenantId, clientId: office.clientId, caseId: office.caseId, channel: 'EMAIL', type: 'MASRAF_ISTEK', body: 'sentetik',
        status: 'PENDING', sentById: office.requesterId, dedupeKey: `EXPENSE_REQUEST:ExpenseRequest:${id}:${approvalId}`,
      } });
      expect((await world.send(office, id)).body).toMatchObject({ success: false, reasonCode: 'DELIVERY_UNCERTAIN' });
      await age(id, 16);
      expect((await close(id, row.id)).status).toBe(201);
      expect((await world.approvals(id))[0]).toEqual({ id: approvalId, status: 'APPROVED', executionStatus: 'STALE' });
      expect((await world.send(office, id)).body).toMatchObject({ approvalRequired: true, approvalStatus: 'PENDING_APPROVAL' });
      expect(attempts()).toBe(0);
    });

    it('hazırlanmış ama taşıyıcıya geç ulaşan eski gönderim, kapatmadan sonra başlatılamaz', async () => {
      const id = await world.createExpense(office);
      const content = { clientId: office.clientId, caseId: office.caseId, subject: 'Sentetik', body: 'Sentetik metin' };
      const asked = await world.gate.prepare(office.tenantId, office.requesterId, id, content);
      await world.approve(office, (asked as { outcome: { approvalRequestId: string } }).outcome.approvalRequestId);
      const { context } = await world.gate.prepare(office.tenantId, office.requesterId, id, content) as { context: ExpenseSendContext };
      const claimed = await db.clientNotification.create({ data: {
        tenantId: office.tenantId, clientId: office.clientId, caseId: office.caseId, channel: 'EMAIL', type: 'MASRAF_ISTEK', body: 'sentetik',
        status: 'PENDING', sentById: office.requesterId, dedupeKey: `EXPENSE_REQUEST:ExpenseRequest:${id}:${context.approvalRequestId}`,
      } });
      await age(id, 16);
      expect((await close(id, claimed.id)).status).toBe(201);
      await expect(world.gate.begin(office.tenantId, office.requesterId, context, content, 'muvekkil@test.invalid')).rejects.toMatchObject({ status: 409 });
      expect((await world.approvals(id)).map(row => row.executionStatus)).toEqual(['STALE']);
    });

    it.each([
      ['PENDING', 201, undefined],
      ['SENT', 409, 'EXPENSE_SEND_PROVIDER_ACCEPTED'],
    ] as const)('onay sisteminden önceki gönderim (%s): belirsiz olan kapatılınca yeni onaya sunulabilir, gönderilmiş olan kapatılamaz', async (status, httpStatus, code) => {
      const id = await world.createExpense(office);
      const legacy = await db.clientNotification.create({ data: {
        tenantId: office.tenantId, clientId: office.clientId, caseId: office.caseId, channel: 'EMAIL', type: 'MASRAF_ISTEK', body: 'sentetik',
        status, sentById: office.requesterId, dedupeKey: `EXPENSE_REQUEST:ExpenseRequest:${id}:1`,
      } });
      expect((await world.send(office, id)).body.code).toBe('EXPENSE_SEND_LEGACY_UNBOUND');
      await age(id, 16);
      const closed = await close(id, legacy.id);
      expect([closed.status, closed.body.code]).toEqual([httpStatus, code]);
      const next = await world.send(office, id);
      if (status === 'SENT') expect(next.body.code).toBe('EXPENSE_SEND_LEGACY_UNBOUND');
      else {
        expect(next.body).toMatchObject({ approvalRequired: true, approvalStatus: 'PENDING_APPROVAL' });
        expect((await traces(id)).audits.at(-1)).toMatchObject({ action: 'SEND_CLOSED', details: { notificationId: legacy.id, approvalRequestId: null } });
      }
      expect(attempts()).toBe(0);
    });
  });

  describe('kapatmadan sonra gelen sağlayıcı kabulü', () => {
    /** Kapatılan gönderimin kabulünü geç yazan sürecin bıraktığı satır. */
    const acceptLate = (notificationId: string) => db.clientNotification.update({ where: { id: notificationId }, data: { status: 'SENT', sentAt: new Date() } });

    it('yeni onay istenmemişse: aynı içerik ikinci kez gönderilmez, önceden gönderilmiş sayılır', async () => {
      const { id, notificationId } = await closable();
      expect((await close(id, notificationId)).status).toBe(201);
      await acceptLate(notificationId);
      expect((await world.send(office, id)).body).toMatchObject({ success: true, newlySent: false, status: 'EMAIL_ALREADY_SENT' });
      expect(attempts()).toBe(1);
      expect((await world.approvals(id)).map(row => row.executionStatus)).toEqual(['SUCCEEDED']);
      expect((await close(id, notificationId)).body.code).toBe('EXPENSE_SEND_PROVIDER_ACCEPTED');
    });

    it('yeni onay bekliyorsa: aynı içerik gönderilmez, gereksizleşen onay Onay Kutusu\'ndan kalkar', async () => {
      const { id, notificationId } = await closable();
      expect((await close(id, notificationId)).status).toBe(201);
      const second = (await world.send(office, id)).body.approvalRequestId;
      await acceptLate(notificationId);
      expect((await world.send(office, id)).body).toMatchObject({ success: true, newlySent: false, status: 'EMAIL_ALREADY_SENT' });
      expect(attempts()).toBe(1);
      expect((await world.approvals(id)).find(row => row.id === second)).toMatchObject({ status: 'CANCELLED', executionStatus: 'NOT_RUN' });
      expect((await world.approvalAudits(id)).filter(row => row.entityId === second).at(-1)).toMatchObject({ metadata: { reason: 'ALREADY_DELIVERED' } });
    });

    it('yeni onay verilmiş olsa da: aynı içerik ikinci kez gönderilmez', async () => {
      const { id, notificationId } = await closable();
      expect((await close(id, notificationId)).status).toBe(201);
      const second = (await world.send(office, id)).body.approvalRequestId;
      await world.approve(office, second);
      await acceptLate(notificationId);
      expect((await world.send(office, id)).body).toMatchObject({ success: true, newlySent: false, status: 'EMAIL_ALREADY_SENT' });
      expect((await world.send(office, id)).body).toMatchObject({ success: true, newlySent: false });
      expect(attempts()).toBe(1);
      expect((await world.approvals(id)).find(row => row.id === second)).toMatchObject({ executionStatus: 'NOT_RUN' });
    });

    it('kabul, yeni gönderim hazırlandıktan sonra yazılırsa taşıyıcıdan hemen önce durur', async () => {
      const { id, notificationId } = await closable();
      expect((await close(id, notificationId)).status).toBe(201);
      const content = { clientId: office.clientId, caseId: office.caseId, subject: 'Sentetik', body: 'Sentetik metin' };
      const asked = await world.gate.prepare(office.tenantId, office.requesterId, id, content);
      const approvalId = (asked as { outcome: { approvalRequestId: string } }).outcome.approvalRequestId;
      const key = (await db.officeApprovalRequest.findUniqueOrThrow({ where: { id: approvalId } })).idempotencyKey!;
      await world.approve(office, approvalId);
      const { context } = await world.gate.prepare(office.tenantId, office.requesterId, id, content) as { context: ExpenseSendContext };
      // Aynı içeriğin kapatılmış önceki gönderimi: onay anahtarı yeni onaya bırakılmış.
      await db.officeApprovalRequest.updateMany({ where: { targetRef: id, executionStatus: 'STALE' }, data: { idempotencyKey: `${key}::superseded:sentetik` } });
      await acceptLate(notificationId);
      await expect(world.gate.begin(office.tenantId, office.requesterId, context, content, 'muvekkil@test.invalid'))
        .rejects.toMatchObject({ response: { code: 'EXPENSE_SEND_ALREADY_ACCEPTED' } });
    });
  });

  it('belirsiz hatırlatma kapatılınca sınırda sayılır: 24 saat dolmadan yenisi gönderilmez, sonra yeni onayla gönderilir', async () => {
    const id = await world.createExpense(office);
    await world.requestAndApprove(office, id);
    expect((await world.send(office, id)).body).toMatchObject({ success: true });
    const approvalId = await uncertain(id, 'remind');
    await age(id, 16);
    const { id: notificationId } = await notificationOf(id);
    expect((await world.sendClosure(id, office.approverId)).body.sends).toMatchObject([{ notificationId, purpose: 'REMINDER', state: 'AVAILABLE' }]);
    expect((await close(id, notificationId)).status).toBe(201);
    expect((await traces(id)).audits.at(-1)).toMatchObject({ action: 'SEND_CLOSED', details: { purpose: 'REMINDER', approvalRequestId: approvalId } });

    const early = await world.remind(office, id);
    expect([early.status, early.body.code]).toEqual([409, 'EXPENSE_REMINDER_TOO_SOON']);
    await age(id, 25 * 60);
    const asked = await world.remind(office, id);
    expect(asked.body).toMatchObject({ approvalRequired: true, approvalStatus: 'PENDING_APPROVAL' });
    await world.approve(office, asked.body.approvalRequestId);
    expect((await world.remind(office, id)).body).toMatchObject({ success: true, newlySent: true });
    // Kapatılan (ulaşmış olabilecek) hatırlatma üçlük sınırda yer tutar: bir hatırlatma hakkı kalır.
    await age(id, 25 * 60);
    const third = await world.remind(office, id);
    await world.approve(office, third.body.approvalRequestId);
    expect((await world.remind(office, id)).body).toMatchObject({ success: true, newlySent: true });
    await age(id, 25 * 60);
    expect((await world.remind(office, id)).body.code).toBe('EXPENSE_REMINDER_LIMIT_REACHED');
  });

  it('kapatılmamış belirsiz hatırlatmanın reddi kapatma yolunu söyler', async () => {
    const id = await world.createExpense(office);
    await world.requestAndApprove(office, id);
    await world.send(office, id);
    await uncertain(id, 'remind');
    // Metin değişir (soru 15-A: kalan tutar iletide yazmaz, son ödeme günü yazar).
    await db.expenseRequest.update({ where: { id }, data: { dueDate: new Date('2031-03-04T09:00:00.000Z') } });
    const refused = await world.remind(office, id);
    expect(refused.body.code).toBe('EXPENSE_REMINDER_PREVIOUS_UNCERTAIN');
    expect(refused.body.message).toMatch(/büro ortağı ya da yöneticisi.*kapat/i);
  });
});
