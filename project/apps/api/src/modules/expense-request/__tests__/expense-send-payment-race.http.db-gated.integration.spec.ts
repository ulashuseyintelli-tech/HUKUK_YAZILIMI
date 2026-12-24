/**
 * Masraf e-postasının GÖNDERİLMESİ / HATIRLATILMASI ile aynı anda ÖDEME (ya da iptal) yazılması.
 *
 * Gerçek HTTP + gerçek PostgreSQL satır kilidi + gerçek nodemailer; e-posta yalnız 127.0.0.1 üzerindeki sahte SMTP
 * sunucusuna gider. Eski yarış testi (`expense-payment-atomic`), kaldırılan markAsSent / markAsReminded yöntemlerini
 * ölçüyordu; burada bugünkü gönderim yolu ölçülür. Sıra rastgele bekleme ile değil, bariyerle kurulur: birinci komut talep
 * satırının kilidini tutarken ikincinin o kilitte GERÇEKTEN beklediği `pg_blocking_pids` ile doğrulanır.
 * Bütün kayıtlar sentetiktir.
 */
import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import * as requestLock from '../expense-request-lock';
import { startExpenseEmailWorld, type ExpenseEmailOffice, type ExpenseEmailWorld } from './expense-email-office.fixture';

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
    return hold;
  }

  /** E-posta sunucusu iletiyi kabul ettikten sonra, sonuç talebe yazılmadan önce durur. */
  function holdAfterDelivery() {
    const point = barrier();
    const original = world.dispatcher.dispatch.bind(world.dispatcher);
    jest.spyOn(world.dispatcher, 'dispatch').mockImplementationOnce(async (...args) => {
      const result = await original(...args);
      point.reach();
      await point.gate;
      return result;
    });
    return point;
  }

  /** İç onay hazırlığı geçtikten sonra, taşıyıcıdan hemen önceki son denetimden önce durur. */
  function holdBeforeTransport() {
    const point = barrier();
    const original = world.gate.begin.bind(world.gate);
    jest.spyOn(world.gate, 'begin').mockImplementationOnce(async (...args) => {
      point.reach();
      await point.gate;
      return original(...args);
    });
    return point;
  }

  /** supertest isteği `then` çağrılınca başlatır; burada hemen başlatılır. */
  const start = (call: PromiseLike<Reply>): Promise<Reply> => Promise.resolve(call.then((reply) => reply));

  async function reachedBy(point: { reached: Promise<void> }, work: Promise<Reply>): Promise<void> {
    await Promise.race([point.reached, work.then(async (reply) => {
      const rows = (await world.notifications(id)).map((row) => `${row.status}:${row.errorMessage ?? ''}`);
      throw new Error(`Bariyere ulaşmadan sonuçlandı: ${reply.status} ${JSON.stringify(reply.body)} bildirim=${rows.join('|')}`);
    })]);
  }

  async function waitBlockedBy(pid: number): Promise<void> {
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      const [{ n }] = await db.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND ${pid}::int = ANY(pg_blocking_pids(pid))`;
      if (n > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('İkinci komut birincinin satır kilidinde BEKLEMEDİ');
  }

  /** Aynı satırda bekleyenler birbirinin ardına dizilir; doğrudan değil, kilit bekleyen işlem sayısı okunur. */
  async function waitWaiters(atLeast: number): Promise<void> {
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      const [{ n }] = await db.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
      if (n >= atLeast) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`${atLeast} komut kilitte BEKLEMEDİ`);
  }

  /** Onayı verilmiş, gönderilmeye hazır ilk e-posta ya da hatırlatma; sahte sunucunun sayaçları sıfırlanır. */
  async function ready(mail: Mail): Promise<void> {
    office = await world.createOffice({ bankAccounts: [ACCOUNT] });
    id = await world.createExpense(office);
    await world.requestAndApprove(office, id);
    if (mail === 'remind') {
      expect((await world.send(office, id)).body).toMatchObject({ success: true, newlySent: true });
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
      const delivered = holdAfterDelivery();
      const mailing = deliver(mail);
      await reachedBy(delivered, mailing);
      const row = holdRowLock();
      const paying = start(world.pay(office, id, amount));
      await reachedBy(row, paying);
      delivered.release();
      await waitBlockedBy(row.pid);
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
      const delivered = holdAfterDelivery();
      const mailing = deliver(mail);
      await reachedBy(delivered, mailing);
      const row = holdRowLock();
      const cancelling = start(world.cancelExpense(office, id));
      await reachedBy(row, cancelling);
      delivered.release();
      await waitBlockedBy(row.pid);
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
      const prepared = holdBeforeTransport();
      const mailing = deliver(mail);
      await reachedBy(prepared, mailing);
      const row = holdRowLock();
      const paying = start(world.pay(office, id, 1000));
      await reachedBy(row, paying);
      prepared.release();
      await waitBlockedBy(row.pid);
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
      const delivered = holdAfterDelivery();
      const mailing = deliver(mail);
      await reachedBy(delivered, mailing);
      const row = holdRowLock();
      delivered.release();
      await reachedBy(row, mailing);
      const paying = start(world.pay(office, id, amount));
      await waitBlockedBy(row.pid);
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
      const row = holdRowLock(2); // 1: iç onay hazırlığı, 2: taşıyıcıdan hemen önceki son denetim
      const mailing = deliver(mail);
      await reachedBy(row, mailing);
      expect(world.smtp.received).toHaveLength(0);
      const paying = start(world.pay(office, id, 400));
      await waitBlockedBy(row.pid);
      const second = deliver(mail);
      await waitWaiters(2);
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
});
