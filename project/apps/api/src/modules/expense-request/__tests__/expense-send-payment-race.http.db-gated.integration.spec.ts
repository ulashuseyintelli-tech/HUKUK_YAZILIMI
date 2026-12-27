/**
 * Masraf e-postasının GÖNDERİLMESİ / HATIRLATILMASI ile aynı anda ÖDEME (ya da iptal) yazılması.
 *
 * Gerçek HTTP + gerçek PostgreSQL satır kilidi + gerçek nodemailer; e-posta yalnız 127.0.0.1 üzerindeki sahte SMTP
 * sunucusuna gider. Eski yarış testi (`expense-payment-atomic`), kaldırılan markAsSent / markAsReminded yöntemlerini
 * ölçüyordu; burada bugünkü gönderim yolu ölçülür. Sıra rastgele bekleme ile değil, bariyerle kurulur: birinci komut talep
 * satırının kilidini tutarken ikincinin o kilitte GERÇEKTEN beklediği `pg_blocking_pids` ile doğrulanır.
 * Beklemeler süreyle değil olayla biter: ya beklenen an gelir ya da komut sonuçlanır. Makine duraklayıp ön denetim işlem süresini
 * aşarsa ürün "gönderilmedi, tekrar deneyin" (EXPENSE_SEND_CHECK_INCOMPLETE) der; düzenek kullanıcının yapacağı gibi yeniden tıklar.
 * Bütün kayıtlar sentetiktir.
 */
import { Logger } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import type { PrismaService } from '../../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { ClientOffsetService } from '../../client-settlement/client-offset.service';
import { ClientSettlementReadService } from '../../client-settlement/client-settlement-read.service';
import { clientOffsetLockKey } from '../../client-settlement/expense-remaining-lock';
import { stableJsonHash } from '../../permission-diagnostics/guided-edge/canonical-json';
import * as requestLock from '../expense-request-lock';
import { startExpenseEmailWorld, type ExpenseEmailOffice, type ExpenseEmailWorld } from './expense-email-office.fixture';
import { offsetDto, seedPostedDisposition, seedPostedReimbursement, type RemainingWorld } from './expense-remaining-world.fixture';
import { prepareApprovedCorrection } from './expense-correction.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('EXPENSE_SEND_PAYMENT_RACE_TEST_DATABASE_REQUIRED');
const dbDescribe = url ? describe : describe.skip;

const ACCOUNT = { bankName: 'Sentetik Banka', iban: 'TR000000000000000000000001', accountName: 'Sentetik Büro', isDefault: true };
type Mail = 'send' | 'remind';
type Reply = { status: number; body: any };
const MAILS: Mail[] = ['send', 'remind'];

dbDescribe('masraf gönderimi / hatırlatması ile ödeme yarışı (HTTP + PostgreSQL + yerel sahte SMTP)', () => {
  jest.setTimeout(60_000);
  let db: PrismaClient;
  let world: ExpenseEmailWorld;
  let office: ExpenseEmailOffice;
  let id: string;
  const releases: Array<() => void> = [];
  const settledTenants: string[] = [];

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    world = await startExpenseEmailWorld(db);
  });
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    for (const release of releases.splice(0)) release();
    jest.restoreAllMocks();
    world.smtp.script({});
  });
  afterAll(async () => {
    // Mali satırlar büro silinmesini engeller; yalnız bu testin büroları.
    const mine = { tenantId: { in: settledTenants } };
    await db.collectionDispositionExpenseApplication.deleteMany({ where: { ...mine, kind: 'REVERSAL' } });
    await db.collectionDispositionExpenseApplication.deleteMany({ where: mine });
    await db.clientOffset.deleteMany({ where: { ...mine, kind: 'REVERSAL' } });
    await db.clientOffset.deleteMany({ where: mine });
    await db.expensePaymentReversal.deleteMany({ where: mine });
    await db.accountingJournalLine.deleteMany({ where: mine });
    await db.accountingJournalEntry.deleteMany({ where: mine });
    await db.collectionDispositionLine.deleteMany({ where: { disposition: mine } });
    await db.collectionDisposition.deleteMany({ where: mine });
    await db.collection.deleteMany({ where: mine });
    await world?.close();
    await db?.$disconnect();
  });

  function barrier() {
    let reach!: () => void;
    let release!: () => void;
    const reached = new Promise<void>((resolve) => { reach = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    releases.push(release);
    return { reached, reach, gate, release };
  }

  /** Bundan sonraki `nth`. talep satırı kilidini alan işlemi, kilit elindeyken durdurur. */
  function holdRowLock(nth = 1) {
    const point = barrier();
    const hold = { ...point, pid: 0 };
    const original = requestLock.lockExpenseRequest;
    let seen = 0;
    const spy = jest.spyOn(requestLock, 'lockExpenseRequest').mockImplementation(async (tx, tenantId, requestId) => {
      await original(tx, tenantId, requestId);
      if (requestId !== id || ++seen !== nth) return;
      hold.pid = (await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid;
      spy.mockRestore();
      point.reach();
      await point.gate;
    });
    return Object.assign(hold, { disarm: () => spy.mockRestore() });
  }

  /** E-posta sunucusu iletiyi kabul ettikten sonra, sonuç talebe yazılmadan önce durur. */
  function holdAfterDelivery() {
    const point = barrier();
    const original = world.dispatcher.dispatch.bind(world.dispatcher);
    const spy = jest.spyOn(world.dispatcher, 'dispatch').mockImplementation(async (...args) => {
      const result = await original(...args);
      if (result.status !== 'sent') return result;
      spy.mockRestore();
      point.reach();
      await point.gate;
      return result;
    });
    return { ...point, disarm: () => spy.mockRestore() };
  }

  /** Metin üretildikten sonra, iç onay hazırlığından önce durur. */
  function holdBeforePrepare() {
    const point = barrier();
    const original = world.gate.prepare.bind(world.gate);
    const spy = jest.spyOn(world.gate, 'prepare').mockImplementation(async (...args) => {
      spy.mockRestore();
      point.reach();
      await point.gate;
      return original(...args);
    });
    return point;
  }

  /** İç onay hazırlığı geçtikten sonra, taşıyıcıdan hemen önceki son denetimden önce durur. */
  function holdBeforeTransport() {
    const point = barrier();
    const original = world.gate.begin.bind(world.gate);
    const spy = jest.spyOn(world.gate, 'begin').mockImplementation(async (...args) => {
      spy.mockRestore();
      point.reach();
      await point.gate;
      return original(...args);
    });
    return { ...point, disarm: () => spy.mockRestore() };
  }

  /** supertest isteği `then` çağrılınca başlatır; burada hemen başlatılır. */
  const start = (call: PromiseLike<Reply>): Promise<Reply> => Promise.resolve(call.then((reply) => reply));

  async function reachedBy(point: { reached: Promise<void> }, work: Promise<Reply>): Promise<void> {
    await Promise.race([point.reached, work.then(async (reply) => {
      const rows = (await world.notifications(id)).map((row) => `${row.status}:${row.errorMessage ?? ''}`);
      throw new Error(`Bariyere ulaşmadan sonuçlandı: ${reply.status} ${JSON.stringify(reply.body)} bildirim=${rows.join('|')}`);
    })]);
  }

  /** Gönderim kesin olarak yapılmadı ve ürün yeniden denemeyi istiyor (yalnız makine duraklamasında görülür). */
  const mustClickAgain = (reply: Reply) => reply.status === 409 && reply.body.code === 'EXPENSE_SEND_CHECK_INCOMPLETE';
  async function click(mail: Mail): Promise<Reply> {
    for (;;) {
      const reply = await deliver(mail);
      if (!mustClickAgain(reply)) return reply;
    }
  }
  /** Gönderimi başlatır ve bariyere GERÇEKTEN ulaşmasını bekler. */
  async function clickUntil<P extends { reached: Promise<void>; disarm: () => void }>(mail: Mail, arm: () => P): Promise<{ point: P; mailing: Promise<Reply> }> {
    for (;;) {
      const point = arm();
      const mailing = deliver(mail);
      const early = await Promise.race([point.reached.then(() => null), mailing]);
      if (!early) return { point, mailing };
      point.disarm();
      if (!mustClickAgain(early)) await reachedBy({ reached: new Promise(() => undefined) }, mailing);
    }
  }

  /** Koşul gerçekleşene kadar bekler; beklemesi gereken komut önce sonuçlanırsa beklememiş demektir. */
  async function waitLocked(isLocked: () => Promise<boolean>, waiting: Promise<unknown>): Promise<void> {
    let settled = false;
    const mark = () => { settled = true; };
    waiting.then(mark, mark);
    while (!(await isLocked())) {
      if (settled) throw new Error('İkinci komut birincinin kilidinde BEKLEMEDİ');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  const waitBlockedBy = (pid: number, waiting: Promise<unknown>) => waitLocked(async () => {
    const [{ n }] = await db.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND ${pid}::int = ANY(pg_blocking_pids(pid))`;
    return n > 0;
  }, waiting);
  /** Aynı satırda bekleyenler birbirinin ardına dizilir; doğrudan değil, kilit bekleyen işlem sayısı okunur. */
  const waitWaiters = (atLeast: number, waiting: Promise<unknown>) => waitLocked(async () => {
    const [{ n }] = await db.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
    return n >= atLeast;
  }, waiting);

  /** Onayı verilmiş, gönderilmeye hazır ilk e-posta ya da hatırlatma; sahte sunucunun sayaçları sıfırlanır. */
  async function ready(mail: Mail, beforeReminder: () => Promise<unknown> = async () => undefined,
    { template, expense = {} }: { template?: string; expense?: Record<string, unknown> } = {}): Promise<void> {
    office = await world.allowFinance(await world.createOffice({ bankAccounts: [ACCOUNT], ...(template ? { reminderTemplateBody: template } : {}) }));
    settledTenants.push(office.tenantId);
    id = await world.createExpense(office, { expenseApprovalStatus: 'APPROVED', ...expense });
    await world.requestAndApprove(office, id);
    if (mail === 'remind') {
      expect((await click('send')).body).toMatchObject({ success: true, newlySent: true });
      await beforeReminder();
      const asked = await world.remind(office, id);
      expect(asked.body).toMatchObject({ approvalRequired: true, approvalStatus: 'PENDING_APPROVAL' });
      await world.approve(office, asked.body.approvalRequestId);
    }
    world.smtp.received.length = 0;
    world.smtp.accepted.length = 0;
  }
  const deliver = (mail: Mail) => start(mail === 'send' ? world.send(office, id) : world.remind(office, id));
  const sentAction = (mail: Mail) => (mail === 'send' ? 'EMAIL_SENT' : 'REMINDER_SENT');
  const auditCount = async (action: string) => (await world.audits(id)).filter((row) => row.action === action).length;

  /** Ödeme dört yerde de tam bir kez durur: talep toplamı, ödeme satırı, avans hareketi / bakiyesi ve denetim izi. */
  async function expectPaidOnce(amount: number, status: 'PARTIAL' | 'PAID'): Promise<void> {
    const request = await db.expenseRequest.findUniqueOrThrow({ where: { id }, include: { payments: true } });
    expect([request.status, Number(request.paidTotal)]).toEqual([status, amount]);
    expect(request.payments.map((row) => Number(row.amount))).toEqual([amount]);
    const balance = await db.caseBalance.findUniqueOrThrow({ where: { caseId: office.caseId }, include: { ledger: true } });
    expect(Number(balance.balance)).toBe(amount);
    expect(balance.ledger.map((row) => [row.type, Number(row.amount), row.sourceId])).toEqual([['CREDIT', amount, request.payments[0].id]]);
    expect(await auditCount('PAYMENT_RECORDED')).toBe(1);
  }
  /** Yeniden tıklama da ikinci e-posta çıkarmaz ve talebin durumunu değiştirmez. */
  async function expectNoSecondMail(mail: Mail): Promise<void> {
    const before = (await db.expenseRequest.findUniqueOrThrow({ where: { id } })).status;
    const connections = world.smtp.connections();
    const again = await deliver(mail);
    expect(again.body).not.toMatchObject({ newlySent: true });
    expect(world.smtp.connections()).toBe(connections);
    expect((await db.expenseRequest.findUniqueOrThrow({ where: { id } })).status).toBe(before);
  }

  describe.each(MAILS)('ödeme önce kazanır — %s', (mail) => {
    it.each([[400, 'PARTIAL'], [1000, 'PAID']] as const)('e-posta kabul edildi, sonucu yazılmadan %d ödendi: durum %s kalır', async (amount, status) => {
      await ready(mail);
      const { point: delivered, mailing } = await clickUntil(mail, holdAfterDelivery);
      const row = holdRowLock();
      const paying = start(world.pay(office, id, amount));
      await reachedBy(row, paying);
      delivered.release();
      await waitBlockedBy(row.pid, mailing);
      row.release();

      expect((await paying).status).toBe(201);
      expect((await mailing).body).toMatchObject({ success: true, newlySent: true });
      await expectPaidOnce(amount, status);
      expect(await auditCount(sentAction(mail))).toBe(1);
      expect(world.smtp.received).toHaveLength(1);
      await expectNoSecondMail(mail);
    });

    it('e-posta kabul edildi, sonucu yazılmadan talep iptal edildi: durum CANCELLED kalır', async () => {
      await ready(mail);
      const { point: delivered, mailing } = await clickUntil(mail, holdAfterDelivery);
      const row = holdRowLock();
      const cancelling = start(world.cancelExpense(office, id));
      await reachedBy(row, cancelling);
      delivered.release();
      await waitBlockedBy(row.pid, mailing);
      row.release();

      expect((await cancelling).status).toBe(201);
      expect((await mailing).body).toMatchObject({ success: true, newlySent: true });
      expect((await db.expenseRequest.findUniqueOrThrow({ where: { id } })).status).toBe('CANCELLED');
      expect(await auditCount(sentAction(mail))).toBe(1);
      expect(world.smtp.received).toHaveLength(1);
      await expectNoSecondMail(mail);
    });

    it('taşıyıcıdan hemen önce tamamı ödendi: e-posta HİÇ çıkmaz, durum PAID kalır', async () => {
      await ready(mail);
      const connections = world.smtp.connections();
      const { point: prepared, mailing } = await clickUntil(mail, holdBeforeTransport);
      const row = holdRowLock();
      const paying = start(world.pay(office, id, 1000));
      await reachedBy(row, paying);
      prepared.release();
      await waitBlockedBy(row.pid, mailing);
      row.release();

      expect((await paying).status).toBe(201);
      const refused = await mailing;
      expect([refused.status, refused.body.code]).toEqual([409, 'EXPENSE_SEND_LIFECYCLE_DENIED']);
      await expectPaidOnce(1000, 'PAID');
      expect(await auditCount(sentAction(mail))).toBe(0);
      expect(world.smtp.connections()).toBe(connections);
      await expectNoSecondMail(mail);
    });
  });

  describe.each(MAILS)('gönderim önce kazanır — %s', (mail) => {
    it.each([[400, 'PARTIAL'], [1000, 'PAID']] as const)('sonuç yazılırken %d ödeme bekler, sonra tam bir kez işlenir (%s)', async (amount, status) => {
      await ready(mail);
      const { point: delivered, mailing } = await clickUntil(mail, holdAfterDelivery);
      const row = holdRowLock();
      delivered.release();
      await reachedBy(row, mailing);
      const paying = start(world.pay(office, id, amount));
      await waitBlockedBy(row.pid, paying);
      row.release();

      expect((await mailing).body).toMatchObject({ success: true, newlySent: true });
      expect((await paying).status).toBe(201);
      await expectPaidOnce(amount, status);
      const request = await db.expenseRequest.findUniqueOrThrow({ where: { id } });
      expect(request.sentAt).not.toBeNull();
      expect(request.reminderCount).toBe(mail === 'remind' ? 1 : 0);
      expect(await auditCount(sentAction(mail))).toBe(1);
      expect(world.smtp.received).toHaveLength(1);
      await expectNoSecondMail(mail);
    });

    it('son denetim kilidi tutarken ödeme ve ikinci tıklama bekler: tek e-posta çıkar, ödeme kaybolmaz', async () => {
      await ready(mail);
      // Sunucu kabulü geciktirir: ikinci tıklama, ilk e-posta HÂLÂ yoldayken sonuçlanır.
      world.smtp.script({ delays: { message: 2_000 } });
      // 1. kilit: iç onay hazırlığı, 2. kilit: taşıyıcıdan hemen önceki son denetim
      const { point: row, mailing } = await clickUntil(mail, () => holdRowLock(2));
      expect(world.smtp.received).toHaveLength(0);
      const paying = start(world.pay(office, id, 400));
      await waitBlockedBy(row.pid, paying);
      const second = deliver(mail);
      await waitWaiters(2, second);
      row.release();

      expect((await second).body).not.toMatchObject({ newlySent: true });
      expect(world.smtp.accepted).toHaveLength(0);
      expect((await paying).status).toBe(201);
      expect((await mailing).body).toMatchObject({ success: true, newlySent: true });
      await expectPaidOnce(400, 'PARTIAL');
      expect(await auditCount(sentAction(mail))).toBe(1);
      expect(world.smtp.received).toHaveLength(1);
      await expectNoSecondMail(mail);
    });
  });

  describe('hatırlatma, işlem arasında değişen kalanı eski tutarla GÖNDERMEZ', () => {
    const settlement = () => ({ tenantId: office.tenantId, adminId: office.approverId, clientId: office.clientId, caseId: office.caseId,
      caseClientId, expenseRequestId: id, suffix: id, currency: 'TRY' }) as RemainingWorld;
    let caseClientId: string;
    const offsets = () => {
      const prisma = db as unknown as PrismaService;
      return new ClientOffsetService(prisma, new AuditService(prisma), new ClientSettlementReadService(prisma), undefined, undefined, world.gate);
    };
    const asReply = (work: Promise<unknown>): Promise<Reply> => work.then((body) => ({ status: 201, body }));
    const applyOffset = () => asReply(offsets().createOffset(office.tenantId, office.approverId, offsetDto(settlement(), 400, 'yaris') as never));
    const reverseOffset = async () => {
      const applied = await db.clientOffset.findFirstOrThrow({ where: { expenseRequestId: id, kind: 'APPLY' } });
      return asReply(offsets().reverseOffset(office.tenantId, office.approverId, applied.id, { reason: 'Sentetik mahsup iptali', idempotencyKey: `geri-${id}` } as never));
    };
    const pay = () => start(world.pay(office, id, 400));
    /** Düzeltmenin talebi önceden açılır; yarışan komut ikinci kişinin onayıdır (owner kararı 27.12.2026, soru 80). */
    let correction: Awaited<ReturnType<typeof prepareApprovedCorrection>>;
    const payAndRequestCorrection = async () => {
      expect((await pay()).status).toBe(201);
      const payment = await db.expensePayment.findFirstOrThrow({ where: { expenseRequestId: id } });
      correction = await prepareApprovedCorrection(db, world.expenses, { tenantId: office.tenantId, requestId: id, paymentId: payment.id, actorId: office.approverId });
    };
    const reversePayment = () => asReply(correction());
    const seedPayable = async () => {
      caseClientId = (await db.caseClient.findFirstOrThrow({ where: { caseId: office.caseId } })).id;
      await seedPostedDisposition(db, settlement(), [{ type: 'CLIENT_PAYABLE', amount: 5000 }]);
    };
    const NOTHING = async () => undefined;

    /** Sahte sunucuya ulaşan iletilerin çözülmüş gövdesi. */
    const mailTexts = () => world.smtp.received.map(({ raw }) => {
      const [head, ...rest] = raw.split('\r\n\r\n');
      const text = rest.join('\r\n\r\n');
      return /base64/i.test(head) ? Buffer.from(text, 'base64').toString('utf8')
        : text.replace(/=\r\n/g, '').replace(/(?:=[0-9A-F]{2})+/g, (hex) => Buffer.from(hex.replace(/=/g, ''), 'hex').toString('utf8'));
    });

    /** Soru 15 (A): iletide tutar yazmaz; güncel kalan onay kaydındadır. */
    const REMINDER_TEXT = 'daha önce talep edilen masraf avansının henüz karşılanmadığını hatırlatmak isteriz.';
    const approvedRemaining = async () => ((await db.officeApprovalRequest.findFirstOrThrow({
      where: { targetRef: id, executionStatus: 'SUCCEEDED', savedIntent: { path: ['reminderRemaining'], not: Prisma.AnyNull } }, orderBy: { createdAt: 'desc' },
    })).savedIntent as Record<string, unknown>).reminderRemaining;

    /** Ret anlaşılırdır, sunucuya bağlanılmaz; TEK ileti yalnız güncel kalana verilen yeni onayla gider. */
    async function expectRefusedThenCurrent(refused: Reply, connections: number, oldAmount: string, newAmount: string): Promise<void> {
      expect([refused.status, refused.body.code]).toEqual([409, 'EXPENSE_REMINDER_REMAINING_CHANGED']);
      expect(refused.body.message).toMatch(/^Hatırlatma gönderilmedi\. Talebin kalan tutarı bu arada değişti;.*yeni iç onay istenir\.$/);
      expect(world.smtp.connections()).toBe(connections);
      expect(await auditCount('REMINDER_SENT')).toBe(0);

      const asked = await world.remind(office, id);
      expect(asked.body).toMatchObject({ approvalRequired: true, approvalStatus: 'PENDING_APPROVAL' });
      await world.approve(office, asked.body.approvalRequestId);
      expect((await click('remind')).body).toMatchObject({ success: true, newlySent: true });
      expect(mailTexts()).toEqual([expect.stringContaining(REMINDER_TEXT)]);
      for (const amount of [oldAmount, newAmount]) expect(mailTexts()[0]).not.toContain(amount);
      expect(await approvedRemaining()).toBe(newAmount.replace('.', '').replace(',', '.'));
      await expectNoSecondMail('remind');
    }

    it.each([
      ['ödeme (kalan azalır)', NOTHING, pay, '1.000,00', '600,00'],
      ['ödeme iadesi / ters kaydı (kalan artar)', payAndRequestCorrection, reversePayment, '600,00', '1.000,00'],
    ] as const)('%s talep satırının kilidini tutarken son denetim bekler ve yeni kalanı görür', async (_name, before, move, oldAmount, newAmount) => {
      await ready('remind', before);
      const connections = world.smtp.connections();
      const { point: prepared, mailing } = await clickUntil('remind', holdBeforeTransport);
      const row = holdRowLock();
      const moving = move().then((reply) => reply);
      await reachedBy(row, moving);
      prepared.release();
      await waitBlockedBy(row.pid, mailing);
      row.release();
      expect((await moving).status).toBe(201);
      await expectRefusedThenCurrent(await mailing, connections, oldAmount, newAmount);
    });

    it.each([
      ['mahsup (kalan azalır)', seedPayable, applyOffset, '1.000,00', '600,00'],
      ['mahsup ters kaydı (kalan artar)', async () => { await seedPayable(); await applyOffset(); }, reverseOffset, '600,00', '1.000,00'],
    ] as const)('%s ortak kalan kilidi altında işlenince son denetim yeni kalanı görür', async (_name, before, move, oldAmount, newAmount) => {
      await ready('remind', before);
      const connections = world.smtp.connections();
      const { point: prepared, mailing } = await clickUntil('remind', holdBeforeTransport);
      // Ortak kalan kilidi (mahsup / iade / ödeme) testin elindeyken mahsup GERÇEKTEN bekler.
      const held = barrier();
      let pid = 0;
      const holding = db.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${clientOffsetLockKey(office.tenantId, office.clientId, 'TRY')}))`;
        pid = (await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid;
        held.reach();
        await held.gate;
      });
      await Promise.race([held.reached, holding]);
      const moving = move().then((reply) => reply);
      await waitBlockedBy(pid, moving);
      held.release();
      await holding;
      expect((await moving).status).toBe(201);
      prepared.release();
      await expectRefusedThenCurrent(await mailing, connections, oldAmount, newAmount);
    });

    it.each(['iade (kalan azalır)', 'iadenin ters kaydı (kalan artar)'])('dağıtımdaki masraf %s son denetimden önce işlenirse eski tutar gitmez', async (move) => {
      const undoing = move.includes('ters');
      let applied: Awaited<ReturnType<typeof seedPostedReimbursement>> | undefined;
      const apply = async () => { await seedPayable(); applied = await seedPostedReimbursement(db, settlement(), 400); };
      await ready('remind', undoing ? apply : NOTHING);
      const connections = world.smtp.connections();
      const { point: prepared, mailing } = await clickUntil('remind', holdBeforeTransport);
      await (undoing ? applied!.reverse() : apply());
      prepared.release();
      await expectRefusedThenCurrent(await mailing, connections, undoing ? '600,00' : '1.000,00', undoing ? '1.000,00' : '600,00');
    });

    it('iptal son denetimden önce işlenirse hatırlatma çıkmaz ve nedeni söylenir', async () => {
      await ready('remind');
      const connections = world.smtp.connections();
      const { point: prepared, mailing } = await clickUntil('remind', holdBeforeTransport);
      const row = holdRowLock();
      const cancelling = start(world.cancelExpense(office, id));
      await reachedBy(row, cancelling);
      prepared.release();
      await waitBlockedBy(row.pid, mailing);
      row.release();
      expect((await cancelling).status).toBe(201);
      const refused = await mailing;
      expect([refused.status, refused.body.code, refused.body.message])
        .toEqual([409, 'EXPENSE_SEND_LIFECYCLE_DENIED', 'E-posta gönderilmedi. Masraf talebi iptal edilmiş.']);
      expect(world.smtp.connections()).toBe(connections);
    });

    it.each([
      ['azalırsa', NOTHING, pay, '1.000,00', '600,00'],
      ['artarsa', payAndRequestCorrection, reversePayment, '600,00', '1.000,00'],
    ] as const)('metin üretildikten sonra, onay hazırlığından ÖNCE kalan %s eski metin yeni kalana bağlanıp onaya sunulmaz', async (_name, before, move, oldAmount, newAmount) => {
      await ready('remind', before);
      const connections = world.smtp.connections();
      const approvals = (await world.approvals(id)).length;
      const point = holdBeforePrepare();
      const mailing = deliver('remind');
      await reachedBy(point, mailing);
      expect((await move()).status).toBe(201);
      point.release();
      const refused = await mailing;
      expect(await world.approvals(id)).toHaveLength(approvals);
      await expectRefusedThenCurrent(refused, connections, oldAmount, newAmount);
    });

    it('kalem satırında yeni kalanla aynı tutar yazsa da eski kalanı yazan metin onaya sunulmaz', async () => {
      const item = (label: string, amount: number, sortOrder: number) => ({ itemCode: 'TEBLIGAT', label, suggestedAmount: amount, finalAmount: amount, sortOrder });
      await ready('remind', NOTHING, {
        template: '{{items}}\n{{remainingAmount}} TL',
        expense: { requestItems: { create: [item('Birinci gider', 400, 0), item('İkinci gider', 600, 1)] } },
      });
      const approvals = (await world.approvals(id)).length;
      const point = holdBeforePrepare();
      const mailing = deliver('remind');
      await reachedBy(point, mailing);
      expect((await pay()).status).toBe(201);
      point.release();
      const refused = await mailing;
      expect([refused.status, refused.body.code]).toEqual([409, 'EXPENSE_REMINDER_REMAINING_CHANGED']);
      expect(await world.approvals(id)).toHaveLength(approvals);
      expect(world.smtp.received).toHaveLength(0);
    });

    it.each([
      ['TRY, tek satırda iki alan', 'Toplam: {{totalAmount}} TL, kalan: {{remainingAmount}} TL', 'TRY'],
      ['EUR, tek satırda iki alan', 'Toplam: {{totalAmount}} TL, kalan: {{remainingAmount}} TL', 'EUR'],
      ['USD, simge önde', 'Kalan ₺{{totalAmount}} (₺{{remainingAmount}})', 'USD'],
      ['EUR, para birimi alanı önde', 'Kalan {{currency}} {{remainingAmount}}', 'EUR'],
      ['TRY, virgül bitişik', 'Kalan,{{remainingAmount}} TL', 'TRY'],
      ['EUR, virgül bitişik', 'Kalan,{{remainingAmount}} TL', 'EUR'],
      ['TRY, nokta bitişik', 'Kalan...{{remainingAmount}} TL', 'TRY'],
      ['TRY, tutar alanı yok', 'Masraf ödemeniz bekleniyor.', 'TRY'],
    ])('kalan değişmediyse şablonun yazımı engel olmaz (%s): onaya düşer ve TEK ileti çıkar', async (_name, template, currency) => {
      await ready('remind', NOTHING, { template, expense: { currency } });
      expect((await click('remind')).body).toMatchObject({ success: true, newlySent: true });
      expect(mailTexts()).toEqual([expect.stringContaining(REMINDER_TEXT)]);
      expect(mailTexts()[0]).not.toContain('1.000,00');
      await expectNoSecondMail('remind');
      expect(world.smtp.received).toHaveLength(1);
    });

    it('kalan istemciden alınmaz: istek gövdesindeki değer yok sayılır, onay sunucunun hesabını taşır; kalansız çağrı reddedilir', async () => {
      await ready('remind');
      const forged = { renderedRemaining: '1.00', reminderRemaining: '1.00', remainingAmount: '1.00' };
      expect((await world.post(office.requesterId, `/expense-requests/${id}/send-reminder`, forged)).body).toMatchObject({ success: true, newlySent: true });
      const intents = (await db.officeApprovalRequest.findMany({ where: { targetRef: id }, select: { savedIntent: true } }))
        .map((row) => (row.savedIntent as Record<string, unknown>).reminderRemaining).filter((value) => value !== undefined);
      expect(intents).toEqual(['1000.00']);
      expect(mailTexts()).toEqual([expect.stringContaining(REMINDER_TEXT)]);

      const approvals = (await world.approvals(id)).length;
      const content = { clientId: office.clientId, caseId: office.caseId, subject: 'Sentetik', body: 'Sentetik' };
      await expect(world.gate.prepare(office.tenantId, office.requesterId, id, content, 'REMINDER'))
        .rejects.toMatchObject({ status: 403, response: { code: 'EXPENSE_SEND_DOMAIN_REQUIRED' } });
      expect(await world.approvals(id)).toHaveLength(approvals);
    });

    it('ilk gönderim: araya kısmi ödeme girse de onaylanan toplam değişmediği için gider; iletide tutar yazmaz', async () => {
      await ready('send');
      const { point: prepared, mailing } = await clickUntil('send', holdBeforeTransport);
      expect((await pay()).status).toBe(201);
      prepared.release();
      expect((await mailing).body).toMatchObject({ success: true, newlySent: true });
      expect(mailTexts()).toEqual([expect.stringContaining('masraf avansı gerekmektedir.')]);
      expect(mailTexts()[0]).not.toContain('1.000,00');
      expect((await db.expenseRequest.findUniqueOrThrow({ where: { id } })).totalAmount.toFixed(2)).toBe('1000.00');
      await expectPaidOnce(400, 'PARTIAL');
    });

    it.each(['APPROVED', 'PENDING_APPROVAL'] as const)('kalanı taşımayan eski onay (%s): aynı metin yeniden onaya sunulur, tutar değişti denmez, kilitlenip kalmaz', async (status) => {
      if (status === 'APPROVED') await ready('remind');
      else {
        await ready('send');
        expect((await click('send')).body).toMatchObject({ success: true, newlySent: true });
        expect((await world.remind(office, id)).body).toMatchObject({ approvalStatus: status });
        world.smtp.received.length = 0;
      }
      const row = await db.officeApprovalRequest.findFirstOrThrow({ where: { targetRef: id, executionStatus: 'NOT_RUN', status } });
      const { reminderRemaining, ...older } = row.savedIntent as Record<string, unknown>;
      expect(reminderRemaining).toBe('1000.00');
      const payloadHash = stableJsonHash(older);
      await db.officeApprovalRequest.update({ where: { id: row.id }, data: { savedIntent: older as never, payloadHash } });
      const connections = world.smtp.connections();
      const asked = await world.remind(office, id);
      expect(asked.body).toMatchObject({ approvalRequired: true, approvalStatus: 'PENDING_APPROVAL', message: expect.stringContaining('hangi kalan tutara ait olduğunu taşımıyor') });
      expect(asked.body.message).not.toContain('değişti');
      expect(asked.body.approvalRequestId).not.toBe(row.id);
      expect(world.smtp.connections()).toBe(connections);
      const old = await db.officeApprovalRequest.findUniqueOrThrow({ where: { id: row.id } });
      expect(old.status).toBe(status === 'APPROVED' ? 'APPROVED' : 'CANCELLED');
      expect((await db.auditLog.findMany({ where: { entityId: row.id, action: 'OFFICE_APPROVAL_SUPERSEDED' } })).map((a) => a.metadata))
        .toEqual([expect.objectContaining({ reason: 'RESUBMITTED', statusBefore: status, status: old.status, supersededByApprovalRequestId: asked.body.approvalRequestId })]);
      // Yeni kayıt kalanı taşır: yinelenen tıklama onu yeniden açmaz.
      expect((await world.remind(office, id)).body.approvalRequestId).toBe(asked.body.approvalRequestId);
      await world.approve(office, asked.body.approvalRequestId);
      expect((await click('remind')).body).toMatchObject({ success: true, newlySent: true });
      expect(mailTexts()).toEqual([expect.stringContaining(REMINDER_TEXT)]);
    });

    it('bekleyen onaydan sonra kalan değişti, metin tutar yazmıyor: eski kalana ait kayıt onaylanmadan yenilenir', async () => {
      await ready('send', NOTHING, { template: 'Masraf ödemeniz bekleniyor.' });
      expect((await click('send')).body).toMatchObject({ success: true, newlySent: true });
      const first = (await world.remind(office, id)).body;
      expect((await pay()).status).toBe(201);
      const asked = (await world.remind(office, id)).body;
      expect(asked).toMatchObject({ approvalStatus: 'PENDING_APPROVAL', message: expect.stringContaining('kalan tutarı değişti') });
      expect(asked.approvalRequestId).not.toBe(first.approvalRequestId);
      const rows = await db.officeApprovalRequest.findMany({ where: { id: { in: [first.approvalRequestId, asked.approvalRequestId] } } });
      expect(Object.fromEntries(rows.map((r) => [r.id, [r.status, (r.savedIntent as any).reminderRemaining]])))
        .toEqual({ [first.approvalRequestId]: ['CANCELLED', '1000.00'], [asked.approvalRequestId]: ['PENDING_APPROVAL', '600.00'] });
    });
  });

  it.each(MAILS)('ön denetim işlem süresini aşarsa (%s) "sunucu reddetti" denmez: gönderilmediği söylenir, kendiliğinden denenmez, yeniden tıklama TEK e-posta çıkarır', async (mail) => {
    await ready(mail);
    const connections = world.smtp.connections();
    const { point: prepared, mailing } = await clickUntil(mail, holdBeforeTransport);
    const held = barrier();
    let pid = 0;
    // Talep satırı, son denetimin kendi süre sınırı (5 sn) dolana kadar başka işlemdedir. Süre dolsa da kilitte bekleyen sorgu
    // kilit bırakılmadan dönmez; bu yüzden bekleyen işlemin yaşı veritabanından okunur ve sınır GERÇEKTEN aşılınca bırakılır.
    const holding = db.$transaction(async (tx) => {
      pid = (await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid;
      await requestLock.lockExpenseRequest(tx, office.tenantId, id);
      held.reach();
      await held.gate;
    }, { timeout: 50_000 });
    await Promise.race([held.reached, holding]);
    prepared.release();
    await waitLocked(async () => {
      const [{ n }] = await db.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND ${pid}::int = ANY(pg_blocking_pids(pid)) AND clock_timestamp() - xact_start > interval '5500 milliseconds'`;
      return n > 0;
    }, mailing);
    held.release();
    await holding;
    const reply = await mailing;

    expect([reply.status, reply.body.code]).toEqual([409, 'EXPENSE_SEND_CHECK_INCOMPLETE']);
    expect(reply.body.message).toMatch(/^E-posta gönderilmedi\..*sunucusuna hiç bağlanılmadı\. Lütfen tekrar deneyin\.$/);
    expect(world.smtp.connections()).toBe(connections);
    expect(await auditCount(sentAction(mail))).toBe(0);
    expect((await click(mail)).body).toMatchObject({ success: true, newlySent: true });
    expect(world.smtp.received).toHaveLength(1);
    await expectNoSecondMail(mail);
  });

  describe('gönderim öncesi ret nedeni kullanıcıya anlaşılır yazılır', () => {
    /** İkinci işlem, son denetimin beklediği kilidi tutarken son denetimin elindeki kilidi ister: PostgreSQL birini düşürür. */
    const untilSomeoneWaits = async () => {
      for (;;) {
        const [{ n }] = await db.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
        if (n > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };
    async function expectIncompleteThenSingleMail(mail: Mail, reply: Reply, connections: number): Promise<void> {
      expect([reply.status, reply.body.code]).toEqual([409, 'EXPENSE_SEND_CHECK_INCOMPLETE']);
      expect(reply.body.message).toMatch(/^E-posta gönderilmedi\..*sunucusuna hiç bağlanılmadı\. Lütfen tekrar deneyin\.$/);
      expect(world.smtp.connections()).toBe(connections);
      expect((await click(mail)).body).toMatchObject({ success: true, newlySent: true });
      expect(world.smtp.received).toHaveLength(1);
      await expectNoSecondMail(mail);
    }

    it.each(MAILS)('ham sorguda kilitlenme (P2010 / 40P01, %s): "sunucu reddetti" denmez, yeniden tıklama TEK e-posta çıkarır', async (mail) => {
      await ready(mail);
      const connections = world.smtp.connections();
      const { point: prepared, mailing } = await clickUntil(mail, holdBeforeTransport);
      const original = requestLock.lockExpenseRequest;
      const LOCK = 777_001;
      let holding: Promise<unknown> = Promise.resolve();
      let raw: any;
      const spy = jest.spyOn(requestLock, 'lockExpenseRequest').mockImplementation(async (tx, tenantId, requestId) => {
        await original(tx, tenantId, requestId);
        spy.mockRestore();
        const held = barrier();
        holding = db.$transaction(async (other) => {
          await other.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK})`;
          held.reach();
          await untilSomeoneWaits();
          await original(other, tenantId, requestId);
        }, { timeout: 30_000 });
        await Promise.race([held.reached, holding]);
        try {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK})`;
        } catch (error) {
          raw = error;
          throw error;
        }
      });
      prepared.release();
      const reply = await mailing;
      await holding;
      expect([raw?.code, raw?.meta?.code]).toEqual(['P2010', '40P01']);
      await expectIncompleteThenSingleMail(mail, reply, connections);
    });

    it('onaycının hesabı o an değiştiriliyorsa da gönderilmediği söylenir ve yeniden denenebilir', async () => {
      await ready('remind');
      const connections = world.smtp.connections();
      const { point: prepared, mailing } = await clickUntil('remind', holdBeforeTransport);
      const held = barrier();
      const holding = db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${office.approverId} FOR UPDATE`;
        held.reach();
        await held.gate;
      }, { timeout: 30_000 });
      await Promise.race([held.reached, holding]);
      prepared.release();
      const reply = await mailing;
      held.release();
      await holding;
      await expectIncompleteThenSingleMail('remind', reply, connections);
    });

    it.each(MAILS)('müvekkilin e-posta adresi yoksa (%s) eksik bilgi söylenir', async (mail) => {
      await ready(mail);
      const connections = world.smtp.connections();
      await db.client.update({ where: { id: office.clientId }, data: { email: null } });
      const reply = await deliver(mail);
      expect([reply.status, reply.body.code]).toEqual([409, 'EXPENSE_SEND_RECIPIENT_MISSING']);
      expect(reply.body.message).toBe('E-posta gönderilmedi. Müvekkilin e-posta adresi kayıtlı değil; adresi ekleyip yeniden deneyin.');
      expect(world.smtp.connections()).toBe(connections);
    });

    it.each([
      ['EXPENSE_SEND_APPROVER_NOT_ELIGIBLE', 403, /onaylayan.*yetki.*yeniden onay/i, async () => {
        await db.lawyer.update({ where: { userId: office.approverId }, data: { lawyerRank: 'LAWYER' } });
      }],
      ['SELF_APPROVAL_FORBIDDEN', 403, /talebi oluşturan.*onaylayan aynı kişi/i, async () => {
        await db.expenseRequest.update({ where: { id }, data: { createdById: office.approverId } });
      }],
      ['EXPENSE_SEND_APPROVAL_STALE', 409, /yeniden başlatın/i, async () => {
        await db.officeApprovalRequest.updateMany({ where: { targetRef: id, executionStatus: 'NOT_RUN' }, data: { payloadHash: 'sentetik-uyusmaz' } });
      }],
    ] as const)('%s iletisiz dönmez', async (code, status, message, spoil) => {
      await ready('send');
      const connections = world.smtp.connections();
      await spoil();
      const reply = await deliver('send');
      expect([reply.status, reply.body.code]).toEqual([status, code]);
      expect(reply.body.message).toMatch(/^E-posta gönderilmedi\. /);
      expect(reply.body.message).toMatch(message);
      expect(world.smtp.connections()).toBe(connections);
    });

    it('EXPENSE_SEND_PARENT_MISMATCH iletisiz dönmez', async () => {
      await ready('send');
      const content = { clientId: 'baska-muvekkil', caseId: office.caseId, subject: 'Sentetik', body: 'Sentetik' };
      await expect(world.gate.prepare(office.tenantId, office.requesterId, id, content)).rejects.toMatchObject({
        status: 403, response: { code: 'EXPENSE_SEND_PARENT_MISMATCH', message: expect.stringMatching(/^E-posta gönderilmedi\. .*yeniden başlatın/) },
      });
    });
  });
});
