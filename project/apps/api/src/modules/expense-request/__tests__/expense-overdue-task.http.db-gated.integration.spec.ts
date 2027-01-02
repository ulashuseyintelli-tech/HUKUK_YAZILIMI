import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import * as http from 'supertest';
import { allowCaseTaskCreate } from '../../../../test/case-task-permission';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { turkeyTodayAsUtcMidnight } from '../../../common/turkey-calendar';
import { PrismaService } from '../../../prisma/prisma.service';
import { AccountingJournalWriterService } from '../../accounting-journal';
import { AuditService } from '../../audit/audit.service';
import { CaseBalanceService } from '../../case-balance/case-balance.service';
import { ClientOffsetService } from '../../client-settlement/client-offset.service';
import { ClientSettlementReadService } from '../../client-settlement/client-settlement-read.service';
import { CpeRequiredGuard } from '../../policy-engine';
import { WorkScopePermissionService } from '../../work-scope-permission/work-scope-permission.service';
import { ExpenseCalculatorService } from '../expense-calculator.service';
import { ExpenseGateService } from '../expense-gate.service';
import { ExpenseNotificationService } from '../expense-notification.service';
import { ExpenseRequestController } from '../expense-request.controller';
import { ExpenseRequestService } from '../expense-request.service';
import { ExpenseViewService } from '../expense-view.service';
import { cleanupRemainingWorld, createRemainingWorld, grantWorldFinance, createWorldUser, D, offsetDto, RemainingWorld } from './expense-remaining-world.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('F07 R03 PR-2 overdue task requires disposable TEST_DATABASE_URL');
const dbDescribe = url ? describe : describe.skip;

/**
 * F07 R03 PR-2 (§3.5, §3.12, kabul 06) — gecikme görevi: yalnız GERÇEKTEN gönderilmiş, vadesi geçmiş ve ortak kalanı
 * pozitif talep işaretlenir; talep başına en fazla bir açık gecikme görevi bulunur.
 *
 * Ölçülen katman: gerçek HTTP + controller + rol koruması + gerçek `ExpenseNotificationService.createOverdueTask` +
 * gerçek `ExpenseRequestService` (okuma kapsamı, kısmi ödeme) + tek kullanımlık PostgreSQL. Kimlik doğrulama (JWT) test
 * kimliğiyle, CPE kararı "izinli" ikamesiyle değiştirilir. E-posta sağlayıcısı ve dağıtıcı ikamedir: hiçbir gerçek
 * gönderim yapılmaz; "gönderilmiş" kanıtı çoğu testte gönderim yolunun bıraktığı izle (SENT bildirim satırı) doğrudan
 * kurulur, "gerçek gönderim yolunun izi" bölümünde ise GERÇEK `sendExpenseRequest` (dağıtıcı ikamesi SENT satırını
 * yazar) ile üretilir. Mahsup GERÇEK `ClientOffsetService` ile yazılır. Bütün kayıtlar sentetiktir.
 *
 * Yarış testinde sıra denetlenir: ayrı bağlantı talep satırını kilitli tutar, iki isteğin o kilidin ardında beklediği
 * `pg_blocking_pids` ile doğrulanır, kilit bırakılır ve son durum okunur.
 */
dbDescribe('F07 R03 PR-2 — gecikme görevi uygunluğu, tek açık görev ve okuma kapsamı (HTTP + PostgreSQL)', () => {
  jest.setTimeout(120_000);
  const FLAG = 'OFFICE_EXPENSE_VIEW_SCOPE_ENABLED';
  const originalFlag = process.env[FLAG];
  let db: PrismaService;
  let app: INestApplication;
  let offsets: ClientOffsetService;
  let w: RemainingWorld;
  const dispatch = jest.fn().mockResolvedValue({ status: 'sent' });
  const NOT_FOUND = { statusCode: 404, message: 'Masraf talebi bulunamadı', error: 'Not Found' };
  const DAY = 86_400_000;
  const tr = (n: number) => n.toLocaleString('tr-TR', { minimumFractionDigits: 2 });

  const mark = (actor = w.adminId, requestId = w.expenseRequestId) => http(app.getHttpServer())
    .post(`/expense-requests/${requestId}/create-overdue-task`).set('x-test-user-id', actor).send({});
  const setRequest = (data: Record<string, unknown>) => db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: data as never });
  const applyOffset = (amount: number, key: string) => offsets.createOffset(w.tenantId, w.adminId, offsetDto(w, amount, key) as never);
  const prefix = () => `EXPENSE_OVERDUE:${w.expenseRequestId}:`;

  /** Gönderim yolunun bıraktığı iz: bildirim satırı (verilen durumda) + (`link: false` değilse) talepte bildirim kimliği. */
  async function recordSend(options: { status?: string; dedupeKey?: string; tenantId?: string; link?: boolean } = {}) {
    const notification = await db.clientNotification.create({ data: {
      tenantId: options.tenantId ?? w.tenantId, clientId: w.clientId, caseId: w.caseId, channel: 'EMAIL', type: 'MASRAF_ISTEK',
      subject: 'Synthetic', body: 'Synthetic', status: options.status ?? 'SENT', sentById: w.adminId,
      dedupeKey: options.dedupeKey ?? `EXPENSE_REQUEST:ExpenseRequest:${w.expenseRequestId}:1`,
    } });
    await setRequest({ ...(options.link === false ? {} : { notificationId: notification.id }), sentAt: new Date() });
    return notification.id;
  }
  const pay = (amount: number, key: string) => http(app.getHttpServer()).post(`/expense-requests/${w.expenseRequestId}/payment`)
    .set('x-test-user-id', w.adminId)
    .send({ idempotencyKey: `synthetic-${key}-${w.suffix}`, amount, paymentDate: '2026-01-05T10:00:00.000Z', method: 'BANK_TRANSFER', reference: 'SYNTHETIC-REF' });
  /**
   * GERÇEK gönderim yolu (`sendExpenseRequest`): kapılar, durum geçişi ve denetim kaydı üretim kodudur. Yalnız dağıtıcı
   * ikamedir; gerçek dağıtıcının kalıcı teslimde bıraktığı SENT bildirim satırını aynı anahtarla yazar (e-posta çıkmaz).
   */
  async function realSend() {
    await db.expenseRequestItem.create({ data: {
      expenseRequestId: w.expenseRequestId, itemCode: 'SYNTHETIC_ITEM', label: 'Sentetik kalem', suggestedAmount: D(1000), finalAmount: D(1000),
    } });
    // F07 K1: masraf e-postası yalnız büronun kendi varsayılan hesabıyla gider.
    await db.office.create({ data: { tenantId: w.tenantId, name: 'Synthetic Office',
      bankAccounts: { create: { bankName: 'Synthetic Bank', iban: 'TR000000000000000000000000', accountName: 'Synthetic Office', isDefault: true } } } });
    const dispatcher = { dispatch: async (tenantId: string, _userId: string, input: { clientId: string; caseId?: string; dedupeKey: string }) => {
      const row = await db.clientNotification.create({ data: {
        tenantId, clientId: input.clientId, caseId: input.caseId, channel: 'EMAIL', type: 'MASRAF_ISTEK', subject: 'Synthetic', body: 'Synthetic',
        status: 'SENT', sentById: w.adminId, dedupeKey: input.dedupeKey,
      } });
      return { status: 'sent' as const, notificationId: row.id, dedupeKey: input.dedupeKey };
    } };
    const sender = new ExpenseNotificationService(db, {} as never, { get: () => undefined } as never, dispatcher as never);
    return sender.sendExpenseRequest(w.tenantId, w.expenseRequestId, w.adminId);
  }
  /** Uygun talep: gerçekten gönderilmiş + vadesi dün geçmiş (durum fixture'dan SENT, kalan 1.000,00 TRY). */
  async function makeEligible() {
    await recordSend();
    await setRequest({ dueDate: new Date(Date.now() - DAY) });
  }
  async function footprint() {
    const [request, tasks, audits, payments] = await Promise.all([
      db.expenseRequest.findUniqueOrThrow({ where: { id: w.expenseRequestId } }),
      db.task.findMany({ where: { tenantId: w.tenantId }, orderBy: { createdAt: 'asc' } }),
      db.expenseAuditLog.findMany({ where: { expenseRequestId: w.expenseRequestId }, orderBy: { createdAt: 'asc' } }),
      db.expensePayment.findMany({ where: { expenseRequestId: w.expenseRequestId } }),
    ]);
    return {
      status: request.status, taskId: request.taskId, paidTotal: request.paidTotal.toFixed(2),
      tasks: tasks.map((t) => `${t.id}:${t.status}:${t.dedupeKey ?? ''}`),
      audits: audits.map((a) => a.action),
      payments: payments.map((p) => p.amount.toFixed(2)),
    };
  }
  const overdueAudits = async () => (await db.expenseAuditLog.findMany({
    where: { expenseRequestId: w.expenseRequestId, action: 'STATUS_CHANGED' }, orderBy: { createdAt: 'asc' },
  }));

  beforeAll(async () => {
    db = new PrismaService({ datasources: { db: { url } } });
    await db.$connect();
    class Identity implements CanActivate {
      async canActivate(context: ExecutionContext) {
        const req = context.switchToHttp().getRequest();
        const user = await db.user.findUnique({ where: { id: String(req.headers['x-test-user-id'] ?? '') } });
        if (!user?.isActive) throw new UnauthorizedException();
        req.user = user; return true;
      }
    }
    const writer = new AccountingJournalWriterService(db);
    const settlementRead = new ClientSettlementReadService(db);
    const requests = new ExpenseRequestService(db, new CaseBalanceService(db, writer), {} as never,
      { sendExpenseRequest: jest.fn() } as never, { dispatch } as never,
      { getOfficeIdentity: jest.fn().mockResolvedValue({ name: 'Synthetic Office' }) } as never, writer,
      undefined, new WorkScopePermissionService(db, new AuditService(db)));
    const module = await Test.createTestingModule({ controllers: [ExpenseRequestController], providers: [
      { provide: ExpenseRequestService, useValue: requests },
      { provide: ExpenseNotificationService, useValue: new ExpenseNotificationService(db, {} as never, {} as never, {} as never, undefined, new WorkScopePermissionService(db, new AuditService(db))) },
      { provide: ExpenseGateService, useValue: new ExpenseGateService(db, settlementRead) },
      ...[ExpenseViewService, ExpenseCalculatorService].map((provide) => ({ provide, useValue: {} })),
    ] }).overrideGuard(AuthGuard('jwt')).useValue(new Identity())
      .overrideGuard(CpeRequiredGuard).useValue({ canActivate: () => true }).compile();
    app = module.createNestApplication();
    await app.listen(0, '127.0.0.1');
    offsets = new ClientOffsetService(db, new AuditService(db), settlementRead);
  });
  beforeEach(async () => {
    delete process.env[FLAG];
    w = await createRemainingWorld(db);
    await grantWorldFinance(db, w, w.adminId);
    await allowCaseTaskCreate(db, w.tenantId, w.adminId); // soru 5: burada izin değil, sınanan öteki kural ölçülür
    dispatch.mockClear();
  });
  afterEach(async () => {
    await cleanupRemainingWorld(db, w);
  });
  afterAll(async () => {
    if (originalFlag === undefined) delete process.env[FLAG]; else process.env[FLAG] = originalFlag;
    await app?.close();
    await db?.$disconnect();
  });

  describe('ret: uygun olmayan talep işaretlenmez; görev, talep durumu ve denetim kaydı değişmez', () => {
    const rejected = async (status: number, code: string) => {
      const before = await footprint();
      const res = await mark();
      expect([res.status, res.body.code]).toEqual([status, code]);
      expect(typeof res.body.message).toBe('string');
      expect(await footprint()).toEqual(before);
    };

    it('hiç gönderilmemiş (PENDING) talep: vadesi geçmiş olsa da 409 EXPENSE_OVERDUE_NOT_SENT', async () => {
      await setRequest({ status: 'PENDING', dueDate: new Date(Date.now() - DAY) });
      await rejected(409, 'EXPENSE_OVERDUE_NOT_SENT');
    });

    it('durumu SENT ama gönderim izi olmayan talep (bildirim kimliği yok): 409 EXPENSE_OVERDUE_NOT_SENT', async () => {
      await setRequest({ dueDate: new Date(Date.now() - DAY) });
      await rejected(409, 'EXPENSE_OVERDUE_NOT_SENT');
    });

    it.each(['PENDING', 'FAILED'])('bildirim satırı %s (teslim kanıtı değil): 409 EXPENSE_OVERDUE_NOT_SENT', async (status) => {
      await recordSend({ status });
      await setRequest({ dueDate: new Date(Date.now() - DAY) });
      await rejected(409, 'EXPENSE_OVERDUE_NOT_SENT');
    });

    it('bildirim satırı SENT ama bu talebin gönderimi değil (başka anahtar) ya da başka büroda: 409 EXPENSE_OVERDUE_NOT_SENT', async () => {
      await setRequest({ dueDate: new Date(Date.now() - DAY) });
      await recordSend({ dedupeKey: 'EXPENSE_REQUEST:ExpenseRequest:synthetic-other-request:1' });
      await rejected(409, 'EXPENSE_OVERDUE_NOT_SENT');
      await recordSend({ dedupeKey: `EXPENSE_REMINDER:ExpenseRequest:${w.expenseRequestId}:1` });
      await rejected(409, 'EXPENSE_OVERDUE_NOT_SENT');
      const foreignClient = await db.client.create({ data: { tenantId: w.foreignTenantId, type: 'INDIVIDUAL', firstName: 'Synthetic', lastName: 'Foreign' } });
      const foreign = await db.clientNotification.create({ data: {
        tenantId: w.foreignTenantId, clientId: foreignClient.id, channel: 'EMAIL', type: 'MASRAF_ISTEK', body: 'Synthetic', status: 'SENT',
        sentById: w.foreignAdminId, dedupeKey: `EXPENSE_REQUEST:ExpenseRequest:${w.expenseRequestId}:1`,
      } });
      await setRequest({ notificationId: foreign.id });
      await rejected(409, 'EXPENSE_OVERDUE_NOT_SENT');
      await db.clientNotification.deleteMany({ where: { tenantId: w.foreignTenantId } });
      await db.client.deleteMany({ where: { tenantId: w.foreignTenantId } });
    });

    it('vadesiz talep: 409 EXPENSE_OVERDUE_NO_DUE_DATE', async () => {
      await recordSend();
      await rejected(409, 'EXPENSE_OVERDUE_NO_DUE_DATE');
    });

    it('vadesi gelmemiş talep (yarın): 409 EXPENSE_OVERDUE_NOT_DUE', async () => {
      await recordSend();
      await setRequest({ dueDate: new Date(Date.now() + DAY) });
      await rejected(409, 'EXPENSE_OVERDUE_NOT_DUE');
    });

    it('vade günü (Türkiye takvimine göre bugün) henüz dolmamıştır: 409 EXPENSE_OVERDUE_NOT_DUE', async () => {
      await recordSend();
      await setRequest({ dueDate: turkeyTodayAsUtcMidnight() }); // ekranın gönderdiği biçim: yalnız tarih = UTC gece yarısı
      await rejected(409, 'EXPENSE_OVERDUE_NOT_DUE');
    });

    it('ortak kalanı kalmamış talep (tam mahsup): 409 EXPENSE_OVERDUE_NO_REMAINING', async () => {
      await makeEligible();
      await applyOffset(1000, 'off-full');
      await rejected(409, 'EXPENSE_OVERDUE_NO_REMAINING');
    });

    it('avukatın karşıladığı talep: 409 EXPENSE_OVERDUE_LAWYER_PAID', async () => {
      await makeEligible();
      await setRequest({ status: 'LAWYER_PAID' });
      await rejected(409, 'EXPENSE_OVERDUE_LAWYER_PAID');
    });

    it('iptal edilmiş, tamamı ödenmiş ve eski alındı kaydı: mevcut 400 korunur (kod eklenir)', async () => {
      await makeEligible();
      await setRequest({ status: 'CANCELLED' });
      await rejected(400, 'EXPENSE_OVERDUE_CANCELLED');
      await setRequest({ status: 'PAID', paidTotal: D(1000) });
      await rejected(400, 'EXPENSE_OVERDUE_STATUS_NOT_ELIGIBLE');
      await setRequest({ status: 'RECEIVED', paidTotal: D(0) });
      await rejected(400, 'EXPENSE_OVERDUE_STATUS_NOT_ELIGIBLE');
    });

    it('başka büronun kullanıcısı var olmayan taleple aynı 404 alır', async () => {
      await makeEligible();
      const before = await footprint();
      const res = await mark(w.foreignAdminId);
      expect([res.status, res.body]).toEqual([404, NOT_FOUND]);
      expect(await footprint()).toEqual(before);
    });
  });

  describe('uygun talep', () => {
    it.each(['SENT', 'REMINDED'])('%s + gönderim kanıtı + vadesi geçmiş + kalan pozitif: tek görev (anahtarlı), durum OVERDUE, tek denetim kaydı', async (status) => {
      await makeEligible();
      await setRequest({ status });
      const dueDate = (await db.expenseRequest.findUniqueOrThrow({ where: { id: w.expenseRequestId } })).dueDate!;

      const res = await mark();

      expect(res.status).toBe(201);
      const tasks = await db.task.findMany({ where: { tenantId: w.tenantId } });
      expect(tasks).toHaveLength(1);
      expect(res.body.id).toBe(tasks[0].id);
      expect(tasks[0]).toMatchObject({
        caseId: w.caseId, status: 'PENDING', priority: 'HIGH', assigneeId: null, createdById: w.adminId,
        dedupeKey: `${prefix()}1`,
        description: `F07P1-${w.suffix} dosyası için ${tr(1000)} TRY kalan masraf talebinin (talep toplamı ${tr(1000)} TRY) vadesi geçti. Müvekkil ile iletişime geçilmeli.`,
      });
      expect(await footprint()).toMatchObject({ status: 'OVERDUE', taskId: tasks[0].id, paidTotal: '0.00', audits: ['STATUS_CHANGED'] });
      const [audit] = await overdueAudits();
      expect(audit.userId).toBe(w.adminId);
      expect(audit.details).toEqual({
        reason: 'OVERDUE_MARKED', statusBefore: status, statusAfter: 'OVERDUE', taskId: tasks[0].id, taskDedupeKey: `${prefix()}1`,
        dueDate: dueDate.toISOString(), remaining: '1000', currency: 'TRY',
      });
    });

    it('uygun kısmi ödenmiş talep geçer: ödeme geçmişi ve ödenen toplam değişmez; görev ve denetim kalan tutarı ve talebin para birimini taşır', async () => {
      const paid = await pay(400, 'partial');
      expect([paid.status, paid.body.status]).toEqual([201, 'PARTIAL']);
      await applyOffset(100, 'off-part');
      await makeEligible();
      const before = await footprint();
      expect([before.status, before.paidTotal, before.payments]).toEqual(['PARTIAL', '400.00', ['400.00']]);

      const res = await mark();

      expect(res.status).toBe(201);
      const after = await footprint();
      expect([after.status, after.paidTotal, after.payments]).toEqual(['OVERDUE', '400.00', ['400.00']]);
      const task = await db.task.findUniqueOrThrow({ where: { id: res.body.id } });
      expect(task.description).toBe(
        `F07P1-${w.suffix} dosyası için ${tr(500)} TRY kalan masraf talebinin (talep toplamı ${tr(1000)} TRY) vadesi geçti. Müvekkil ile iletişime geçilmeli.`,
      );
      const [audit] = await overdueAudits();
      expect(audit.details).toMatchObject({ statusBefore: 'PARTIAL', statusAfter: 'OVERDUE', remaining: '500', currency: 'TRY' });
    });

    it('döviz talebinde görev metni talebin para birimini taşır (sabit "TL" yazılmaz)', async () => {
      await makeEligible();
      await setRequest({ currency: 'USD' });

      const res = await mark();

      expect(res.status).toBe(201);
      const task = await db.task.findUniqueOrThrow({ where: { id: res.body.id } });
      expect(task.description).toContain(`${tr(1000)} USD kalan`);
      expect(task.description).not.toContain('TL');
    });
  });

  describe('gerçek gönderim yolunun izi (kanıt talepteki bildirim kimliği alanına bağlı değildir)', () => {
    const overdueTasks = () => db.task.findMany({ where: { tenantId: w.tenantId, dedupeKey: { startsWith: prefix() } } });
    const requestRow = () => db.expenseRequest.findUniqueOrThrow({ where: { id: w.expenseRequestId } });

    it('önce gönderilip sonra kısmi ödenen talep işaretlenir', async () => {
      await setRequest({ status: 'PENDING' });
      expect(await realSend()).toMatchObject({ success: true });
      const sent = await requestRow();
      expect([sent.status, typeof sent.notificationId]).toEqual(['SENT', 'string']);
      expect([(await pay(400, 'after-send')).body.status]).toEqual(['PARTIAL']);
      await setRequest({ dueDate: new Date(Date.now() - DAY) });

      const res = await mark();

      expect(res.status).toBe(201);
      expect((await overdueTasks()).map((t) => t.id)).toEqual([res.body.id]);
      expect([(await requestRow()).status, (await overdueAudits()).at(-1)?.details]).toMatchObject(['OVERDUE', { statusBefore: 'PARTIAL', remaining: '600' }]);
    });

    it('önce kısmi ödenip sonra gönderilen talep işaretlenir (gönderim yolu bu talebe bildirim kimliği YAZMAZ)', async () => {
      await setRequest({ status: 'PENDING' });
      expect([(await pay(400, 'before-send')).body.status]).toEqual(['PARTIAL']);
      expect(await realSend()).toMatchObject({ success: true });
      const sent = await requestRow();
      // Gönderim yolunun bıraktığı gerçek iz: durum PARTIAL kalır, talepte bildirim kimliği yoktur; SENT bildirim satırı ve EMAIL_SENT kaydı vardır.
      expect([sent.status, sent.notificationId]).toEqual(['PARTIAL', null]);
      expect((await footprint()).audits).toContain('EMAIL_SENT');
      await setRequest({ dueDate: new Date(Date.now() - DAY) });

      const res = await mark();

      expect(res.status).toBe(201);
      expect((await overdueTasks()).map((t) => t.id)).toEqual([res.body.id]);
      expect([(await requestRow()).status, (await overdueAudits()).at(-1)?.details]).toMatchObject(['OVERDUE', { statusBefore: 'PARTIAL', remaining: '600' }]);
    });

    it('bildirim kimliği alanı yazılmadan önce gönderilmiş talep (SENT bildirim satırı var, alan boş) işaretlenir', async () => {
      await recordSend({ link: false });
      await setRequest({ dueDate: new Date(Date.now() - DAY) });
      expect((await requestRow()).notificationId).toBeNull();

      const res = await mark();

      expect(res.status).toBe(201);
      expect((await requestRow()).status).toBe('OVERDUE');
    });

    it('talepteki bildirim kimliği teslim edilmemiş satırı gösterse de bu talebin SENT gönderim satırı kanıttır', async () => {
      await recordSend({ link: false });
      await recordSend({ status: 'FAILED', dedupeKey: `EXPENSE_REQUEST:ExpenseRequest:${w.expenseRequestId}:synthetic-later` });
      await setRequest({ dueDate: new Date(Date.now() - DAY) });

      expect((await mark()).status).toBe(201);
    });
  });

  describe('talep başına en fazla bir açık gecikme görevi', () => {
    it('tekrar: ikinci çağrı aynı görevi döndürür; ikinci görev, ikinci denetim kaydı ve durum yazımı oluşmaz', async () => {
      await makeEligible();
      const first = await mark();
      const afterFirst = await footprint();

      const second = await mark();

      expect([first.status, second.status]).toEqual([201, 201]);
      expect(second.body).toEqual({ id: first.body.id }); // tekrar yanıtı yalnız görev kimliğini taşır (dosya / müvekkil / tutar metni dönmez)
      expect(await footprint()).toEqual(afterFirst);
      expect(afterFirst.tasks).toHaveLength(1);
      expect(afterFirst.audits).toEqual(['STATUS_CHANGED']);
    });

    it('yarış: talep satırı kilidinde bekleyen iki eşzamanlı istek tek açık görev ve tek denetim kaydı üretir', async () => {
      await makeEligible();
      const holder = new PrismaClient({ datasources: { db: { url } } });
      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      let holderPid = 0;
      let locked!: () => void;
      const holding = new Promise<void>((resolve) => { locked = resolve; });
      const hold = holder.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "ExpenseRequest" WHERE "id" = ${w.expenseRequestId} FOR UPDATE`;
        holderPid = (await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid;
        locked();
        await released;
      }, { timeout: 60_000, maxWait: 20_000 });
      // İlk bekleyen kilidi tutanın işlemini, ikinci bekleyen ise ilk bekleyenin satır sırasını bekler: zincir özyinelemeyle sayılır.
      const waiters = async () => Number((await db.$queryRaw<Array<{ n: bigint }>>`
        WITH RECURSIVE blocked(pid) AS (
          SELECT pid FROM pg_stat_activity WHERE ${holderPid}::int = ANY(pg_blocking_pids(pid))
          UNION
          SELECT a.pid FROM pg_stat_activity a JOIN blocked b ON b.pid = ANY(pg_blocking_pids(a.pid))
        ) SELECT count(*) AS n FROM blocked`)[0].n);
      const waitFor = async (expected: number) => {
        for (let attempt = 0; attempt < 200; attempt += 1) {
          if (await waiters() === expected) return;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        throw new Error(`kilitte bekleyen istek sayısı ${expected} olmadı`);
      };
      try {
        await holding;
        // supertest isteği `then` çağrılınca gönderir: iki istek sırayla başlatılır, yanıtları kilit bırakılınca gelir.
        const first = mark().then((res) => res);
        await waitFor(1);
        const second = mark().then((res) => res);
        await waitFor(2);
        expect((await footprint()).tasks).toEqual([]); // kilit tutulurken hiçbir görev yazılmadı

        release();
        await hold;
        const [a, b] = await Promise.all([first, second]);

        expect([a.status, b.status]).toEqual([201, 201]);
        expect(a.body.id).toBe(b.body.id);
        const tasks = await db.task.findMany({ where: { tenantId: w.tenantId, dedupeKey: { startsWith: prefix() } } });
        expect(tasks.map((t) => [t.id, t.status, t.dedupeKey])).toEqual([[a.body.id, 'PENDING', `${prefix()}1`]]);
        expect(await footprint()).toMatchObject({ status: 'OVERDUE', taskId: a.body.id, audits: ['STATUS_CHANGED'] });
      } finally {
        release();
        await hold.catch(() => undefined);
        await holder.$disconnect();
      }
    });

    it('açık görev varken durumu OVERDUE olmayan talep (kısmi ödeme sonrası PARTIAL): yeni görev açılmadan OVERDUE yapılır ve denetime işlenir', async () => {
      await makeEligible();
      const first = await mark();
      expect([(await pay(400, 'after-mark')).body.status]).toEqual(['PARTIAL']);
      const before = await footprint();
      expect([before.status, before.taskId, before.tasks]).toEqual(['PARTIAL', first.body.id, [`${first.body.id}:PENDING:${prefix()}1`]]);
      const taskBefore = await db.task.findUniqueOrThrow({ where: { id: first.body.id } });

      const second = await mark();

      expect([second.status, second.body]).toEqual([201, { id: first.body.id }]);
      const after = await footprint();
      expect([after.status, after.taskId, after.paidTotal, after.payments, after.tasks]).toEqual(['OVERDUE', first.body.id, '400.00', ['400.00'], before.tasks]);
      expect(await db.task.findUniqueOrThrow({ where: { id: first.body.id } })).toEqual(taskBefore); // görev satırı değişmez
      const audits = await overdueAudits();
      expect(audits).toHaveLength(2);
      expect([audits[1].userId, audits[1].details]).toEqual([w.adminId, {
        reason: 'OVERDUE_MARKED', statusBefore: 'PARTIAL', statusAfter: 'OVERDUE', taskId: first.body.id, taskDedupeKey: `${prefix()}1`,
        existingTask: true, dueDate: expect.any(String), remaining: '600', currency: 'TRY',
      }]);

      const third = await mark(); // durum artık OVERDUE: yazımsız tekrar
      expect([third.status, third.body]).toEqual([201, { id: first.body.id }]);
      expect(await footprint()).toEqual(after);
    });

    it.each(['COMPLETED', 'CANCELLED'])('görev %s olduktan sonra hâlâ uygun talebe YENİ görev açılır; eski görev yeniden açılmaz', async (closed) => {
      await makeEligible();
      const first = await mark();
      const completedAt = new Date('2026-02-01T09:00:00.000Z');
      await db.task.update({ where: { id: first.body.id }, data: { status: closed as never, completedAt } });

      const second = await mark();

      expect(second.status).toBe(201);
      expect(second.body.id).not.toBe(first.body.id);
      const old = await db.task.findUniqueOrThrow({ where: { id: first.body.id } });
      expect([old.status, old.completedAt?.toISOString(), old.dedupeKey]).toEqual([closed, completedAt.toISOString(), `${prefix()}1`]);
      const fresh = await db.task.findUniqueOrThrow({ where: { id: second.body.id } });
      expect([fresh.status, fresh.dedupeKey]).toEqual(['PENDING', `${prefix()}2`]);
      expect(await footprint()).toMatchObject({ status: 'OVERDUE', taskId: fresh.id, audits: ['STATUS_CHANGED', 'STATUS_CHANGED'] });
      const audits = await overdueAudits();
      expect(audits[1].details).toMatchObject({ statusBefore: 'OVERDUE', statusAfter: 'OVERDUE', taskId: fresh.id, taskDedupeKey: `${prefix()}2` });
    });

    it('Kontrolde bekleyen (IN_PROGRESS + AWAITING) görev açıktır: yeni görev açılmaz, görev değişmez', async () => {
      await makeEligible();
      const first = await mark();
      await db.task.update({ where: { id: first.body.id }, data: { status: 'IN_PROGRESS', reviewStatus: 'AWAITING' } });
      const before = await footprint();

      const second = await mark();

      expect([second.status, second.body.id]).toEqual([201, first.body.id]);
      expect(await footprint()).toEqual(before);
      expect((await db.task.findUniqueOrThrow({ where: { id: first.body.id } })).reviewStatus).toBe('AWAITING');
    });

    it('eski düzen: talebe `taskId` ile bağlı, anahtarsız açık görev varken yeni görev açılmaz; o görev kapandıysa yeni anahtarlı görev açılır', async () => {
      await makeEligible();
      const legacy = await db.task.create({ data: { tenantId: w.tenantId, caseId: w.caseId, title: 'Sentetik eski gecikme görevi', status: 'PENDING' } as never });
      await setRequest({ status: 'OVERDUE', taskId: legacy.id });
      const before = await footprint();

      const replay = await mark();

      expect([replay.status, replay.body.id]).toEqual([201, legacy.id]);
      expect(await footprint()).toEqual(before);

      await db.task.update({ where: { id: legacy.id }, data: { status: 'COMPLETED' } });
      const fresh = await mark();
      expect(fresh.status).toBe(201);
      expect(fresh.body.id).not.toBe(legacy.id);
      expect((await db.task.findUniqueOrThrow({ where: { id: fresh.body.id } })).dedupeKey).toBe(`${prefix()}1`);
      expect((await db.task.findUniqueOrThrow({ where: { id: legacy.id } })).status).toBe('COMPLETED');
    });
  });

  describe('dosyaya bağlı görev açma izni (owner kararı 27.12.2026, soru 5)', () => {
    const revoke = () => db.permissionGrant.deleteMany({ where: { tenantId: w.tenantId, subjectUserId: w.adminId, permissionKey: 'office.case_tasks.create' } });

    it('izni olmayan yönetici işaretleyemez: 403; görev, talep durumu ve denetim yazılmaz', async () => {
      await makeEligible();
      await revoke();
      const before = await footprint();
      const res = await mark();
      expect([res.status, res.body.code]).toEqual([403, 'CASE_TASK_CREATE_NOT_ALLOWED']);
      expect(await footprint()).toEqual(before);
      expect(await db.task.count({ where: { tenantId: w.tenantId } })).toBe(0);
    });

    it('açık gecikme görevi varken izin aranmaz: yeni görev açılmaz, aynı görev döner', async () => {
      await makeEligible();
      const first = await mark();
      expect(first.status).toBe(201);
      await revoke();
      const again = await mark();
      expect([again.status, again.body.id]).toEqual([201, first.body.id]);
      expect(await db.task.count({ where: { tenantId: w.tenantId } })).toBe(1);
    });

    it('gönderimden sonra sistemin açtığı takip görevi gönderenin iznine bağlı değildir', async () => {
      await revoke();
      expect((await realSend()).success).toBe(true);
      expect(await db.task.count({ where: { tenantId: w.tenantId, caseId: w.caseId, dedupeKey: `EXPENSE_SENT_FOLLOWUP:${w.expenseRequestId}` } })).toBe(1);
    });
  });

  describe('§3.12 — gecikme işaretlemede okuma kapsamı (mevcut bayrak; roller değişmez)', () => {
    let linkedId: string;
    let outsiderId: string;
    beforeEach(async () => {
      await makeEligible();
      linkedId = await createWorldUser(db, w, 'linked');
      outsiderId = await createWorldUser(db, w, 'outsider');
      await grantWorldFinance(db, w, linkedId, outsiderId); // ret ya da kabul yalnız dosya kapsamından doğar
      await allowCaseTaskCreate(db, w.tenantId, linkedId, outsiderId); // soru 5: burada izin değil, sınanan öteki kural ölçülür
      const lawyer = await db.lawyer.create({ data: { tenantId: w.tenantId, userId: linkedId, name: 'Synthetic', surname: 'Linked', isActive: true } });
      await db.caseLawyer.create({ data: { caseId: w.caseId, lawyerId: lawyer.id } });
    });

    it('bayrak KAPALI: aynı bürodaki ilişkisiz hesap bugünkü gibi işaretler; başka büro 404', async () => {
      const foreign = await mark(w.foreignAdminId);
      expect([foreign.status, foreign.body]).toEqual([404, NOT_FOUND]);
      expect((await mark(outsiderId)).status).toBe(201);
      expect((await footprint()).status).toBe('OVERDUE');
    });

    it('bayrak AÇIK: kapsam dışı hesap var olmayan taleple AYNI 404 alır, görev / durum / denetim yazılmaz; başka büro 404; dosya bağı olan işaretler', async () => {
      process.env[FLAG] = 'true';
      const before = await footprint();

      const hidden = await mark(outsiderId);
      expect([hidden.status, hidden.body]).toEqual([404, NOT_FOUND]);
      const foreign = await mark(w.foreignAdminId);
      expect([foreign.status, foreign.body]).toEqual([404, NOT_FOUND]);
      expect(await footprint()).toEqual(before);

      const linked = await mark(linkedId);
      expect(linked.status).toBe(201);
      expect(await footprint()).toMatchObject({ status: 'OVERDUE', taskId: linked.body.id, audits: ['STATUS_CHANGED'] });
    });

    it('bayrak AÇIK: talebi oluşturan ve büro geneli masraf izni (office.expenses.view_all ALLOW) olan hesap işaretler', async () => {
      process.env[FLAG] = 'true';
      await db.permissionGrant.create({ data: { tenantId: w.tenantId, subjectUserId: outsiderId, permissionKey: 'office.expenses.view_all', effect: 'ALLOW', scope: 'GLOBAL' } as never });

      const granted = await mark(outsiderId);
      expect(granted.status).toBe(201);
      const creator = await mark(w.adminId); // talebi oluşturan kapsamdadır; açık görev olduğundan aynı görev döner
      expect([creator.status, creator.body.id]).toEqual([201, granted.body.id]);
    });

    it('bayrak AÇIK: VIEWER rolü yazamaz (mevcut rol kuralı değişmez)', async () => {
      process.env[FLAG] = 'true';
      const viewerId = await createWorldUser(db, w, 'viewer', 'VIEWER');
      await grantWorldFinance(db, w, viewerId);
      const before = await footprint();
      expect((await mark(viewerId)).status).toBe(403);
      expect(await footprint()).toEqual(before);
    });
  });
});
