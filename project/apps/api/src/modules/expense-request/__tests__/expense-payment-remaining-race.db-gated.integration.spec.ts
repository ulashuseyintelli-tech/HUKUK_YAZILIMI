import { PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { PrismaService } from '../../../prisma/prisma.service';
import { AccountingJournalWriterService } from '../../accounting-journal';
import { AuditService } from '../../audit/audit.service';
import { CaseBalanceService } from '../../case-balance/case-balance.service';
import { ClientOffsetService } from '../../client-settlement/client-offset.service';
import { ClientSettlementReadService } from '../../client-settlement/client-settlement-read.service';
import { DispositionPostingService } from '../../client-settlement/disposition-posting.service';
import { clientOffsetLockKey } from '../../client-settlement/expense-remaining-lock';
import { OfficeApprovalService } from '../../office-approval/office-approval.service';
import { ExpenseRequestService } from '../expense-request.service';
import {
  cleanupRemainingWorld, createRemainingWorld, offsetDto, RemainingWorld, remainingFootprint, seedApprovedReimbursement,
} from './expense-remaining-world.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('F07 R03 PR-1 remaining race requires disposable TEST_DATABASE_URL');
const dbDescribe = url ? describe : describe.skip;

/**
 * F07 R03 PR-1 — ödeme / iptal ile mahsup / masraf iadesi arasındaki yarışlar, GERÇEK PostgreSQL.
 *
 * Yöntem: AYRI bağlantı havuzları (ödeme / iptal `a`, mahsup / iade `b`, gözlem `observer`). Sıra, gerçek servis
 * adımına bağlanan bariyerle kurulur (bekleme süresine dayanmaz): bariyerin döndürdüğü değer gerçek yöntemin kendi
 * sonucudur. İkinci komutun birincinin kilidinde GERÇEKTEN beklediği `pg_blocking_pids` ile doğrulanır; ardından bariyer
 * bırakılır ve son durum okunur. Mahsup GERÇEK `ClientOffsetService.createOffset`, iade GERÇEK
 * `DispositionPostingService.post`, ödeme / iptal GERÇEK `ExpenseRequestService` komutlarıdır. E-posta dağıtıcısı ikamedir.
 *
 * Bilinen açık (Client fazı, bu teslimde kapatılamaz): mahsup komutu masraf ayağını (tutarlar ve durum) ortak kilidi
 * almadan ÖNCE okur ve kilit altında o bayat değeri kullanır. "Önce ödeme / önce iptal, sonra mahsup" sırasında mahsup
 * artık ödemenin / iptalin kilidinde bekler (aşağıda ölçülür), ama uyandığında bayat değerle yazar. Beklenen nihai
 * sonuç `it.failing` ile kayıtlıdır: Client tarafı masraf ayağını kilit altında yeniden okuduğunda o testler
 * "geçti" diye KIRILIR ve `it`e çevrilmelidir.
 */
dbDescribe('F07 R03 PR-1 — ödeme / iptal ↔ mahsup / iade yarışı: ortak kilit ve tek kalan (PostgreSQL, ayrı bağlantılar)', () => {
  jest.setTimeout(120_000);
  let a: PrismaService;
  let b: PrismaService;
  let observer: PrismaClient;
  let w: RemainingWorld;
  let offsets: ClientOffsetService;
  let posting: DispositionPostingService;
  let postingRead: ClientSettlementReadService;
  const dispatch = jest.fn().mockResolvedValue({ status: 'sent' });

  function expenseService(prisma: PrismaService) {
    const writer = new AccountingJournalWriterService(prisma);
    return new ExpenseRequestService(prisma, new CaseBalanceService(prisma, writer), {} as never,
      { sendExpenseRequest: jest.fn() } as never, { dispatch } as never,
      { getOfficeIdentity: jest.fn().mockResolvedValue({ name: 'Synthetic Office' }) } as never, writer);
  }
  let keySeq = 0;
  const payInput = (amount: number) => ({
    idempotencyKey: `synthetic-race-${++keySeq}`, amount, paymentDate: new Date('2026-01-05T10:00:00Z'), method: 'BANK_TRANSFER',
  });
  const settle = <T>(work: Promise<T>) => work.then((value) => ({ ok: true as const, value }), (error) => ({ ok: false as const, error }));
  const pay = (service: ExpenseRequestService, amount: number) => settle(service.recordPayment(w.tenantId, w.expenseRequestId, payInput(amount) as never, w.adminId));
  const cancel = (service: ExpenseRequestService) => settle(service.cancel(w.tenantId, w.expenseRequestId, 'Sentetik iptal gerekçesi', w.adminId));
  const offset = (amount: number, key: string) => settle(offsets.createOffset(w.tenantId, w.adminId, offsetDto(w, amount, key) as never));
  const post = (dispositionId: string) => settle(posting.post(w.tenantId, dispositionId, { userId: w.adminId }));
  const footprint = () => remainingFootprint(observer, w);
  const remaining = async () => {
    const row = await observer.expenseRequest.findUniqueOrThrow({ where: { id: w.expenseRequestId } });
    return (await new ClientSettlementReadService(observer as never).computeExpenseRemaining(observer as never, w.tenantId, row.id, row.totalAmount, row.paidTotal)).toFixed(2);
  };
  const pidOf = async (tx: { $queryRaw: PrismaClient['$queryRaw'] }) =>
    Number((await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`)[0].pid);

  /** Kilit tasarımı kusurunun izi: bunlar hiçbir testte "iş kuralı reddi" sayılmaz. */
  function lockFailure(result: { ok: boolean; error?: unknown }): string | null {
    if (result.ok) return null;
    const error = result.error as { code?: string; message?: string };
    const text = `${error?.code ?? ''} ${error?.message ?? ''}`;
    if (/40P01|deadlock detected/i.test(text)) return 'DEADLOCK';
    if (/Transaction API error|transaction .*(timeout|timed out)|P2028/i.test(text)) return 'TX_TIMEOUT';
    return null;
  }
  const status = (result: { ok: boolean; error?: unknown }) => (result.ok ? 'OK' : (result.error as { status?: number; getStatus?: () => number })?.status ?? String(result.error));
  const code = (result: { ok: boolean; error?: unknown }) => (result.ok ? null : (result.error as { response?: { code?: string } })?.response?.code ?? null);

  /** Gerçek yöntemi çalıştırır, sonucunu aldıktan SONRA işlemi açık tutar (kilitler elde) ve `release` bekler. */
  function holdAfter(target: object, method: string, txArgIndex = 0) {
    let reached!: () => void;
    let release!: () => void;
    const state = { pid: 0, reached: new Promise<void>((resolve) => { reached = resolve; }), release: () => release(), fired: false };
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const real = (target as Record<string, (...args: unknown[]) => Promise<unknown>>)[method].bind(target);
    jest.spyOn(target as never, method as never).mockImplementation((async (...args: unknown[]) => {
      const out = await real(...args);
      if (!state.fired) {
        state.fired = true;
        state.pid = await pidOf(args[txArgIndex] as never);
        reached();
        await gate;
      }
      return out;
    }) as never);
    return state;
  }
  /** `holder` bağlantısının bir başka bağlantıyı GERÇEKTEN beklettiğini doğrular (bekleme yoksa hata). */
  async function waitBlockedBy(holderPid: number): Promise<void> {
    const deadline = Date.now() + 2_500;
    while (Date.now() < deadline) {
      const rows = await observer.$queryRaw<Array<{ blocked: boolean }>>`SELECT EXISTS (
        SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND ${holderPid} = ANY(pg_blocking_pids(pid))
      ) AS blocked`;
      if (rows[0]?.blocked) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('İkinci komut birincinin kilidinde BEKLEMEDİ (ortak kilit paylaşılmıyor)');
  }
  async function reachedOrSettled(state: { reached: Promise<void> }, work: Promise<{ ok: boolean; error?: unknown }>) {
    await Promise.race([state.reached, work.then((r) => { throw new Error(`Bariyere ulaşmadan sonuçlandı: ${status(r)} ${code(r) ?? ''} ${(r.error as Error)?.message ?? ''}`); })]);
  }
  /** Birinci komut bariyerde kilitleri tutarken ikinciyi başlatır, beklediğini doğrular, bırakır ve iki sonucu döner. */
  async function race<A extends { ok: boolean; error?: unknown }, B extends { ok: boolean; error?: unknown }>(
    state: ReturnType<typeof holdAfter>, first: Promise<A>, startSecond: () => Promise<B>,
  ): Promise<[A, B]> {
    let second: Promise<B> | undefined;
    try {
      await reachedOrSettled(state, first);
      second = startSecond();
      await waitBlockedBy(state.pid);
    } finally {
      state.release();
    }
    const results = await Promise.all([first, second!]);
    for (const result of results) expect(lockFailure(result)).toBeNull();
    return results;
  }

  beforeAll(async () => {
    a = new PrismaService({ datasources: { db: { url } } });
    b = new PrismaService({ datasources: { db: { url } } });
    observer = new PrismaClient({ datasources: { db: { url } } });
    await Promise.all([a.$connect(), b.$connect(), observer.$connect()]);
  });
  beforeEach(async () => {
    w = await createRemainingWorld(observer);
    const audit = new AuditService(b);
    postingRead = new ClientSettlementReadService(b);
    offsets = new ClientOffsetService(b, audit, new ClientSettlementReadService(b));
    posting = new DispositionPostingService(b, new OfficeApprovalService(b, audit), postingRead);
    dispatch.mockClear();
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await cleanupRemainingWorld(observer, w);
  });
  afterAll(async () => { await Promise.all([a?.$disconnect(), b?.$disconnect(), observer?.$disconnect()]); });

  describe('ortak kilit birebir aynıdır: mahsup ve iadenin aldığı kilit tutulurken ödeme ve iptal bekler', () => {
    it.each([
      ['ödeme', (service: ExpenseRequestService) => pay(service, 1000)],
      ['iptal', (service: ExpenseRequestService) => cancel(service)],
    ])('%s: `hashtext(clientOffsetLockKey(büro, müvekkil, para birimi))` başka bağlantıda tutulurken bekler, bırakılınca tamamlanır', async (_label, run) => {
      const key = clientOffsetLockKey(w.tenantId, w.clientId, 'TRY');
      let held!: () => void;
      let release!: () => void;
      let holderPid = 0;
      const reached = new Promise<void>((resolve) => { held = resolve; });
      const gate = new Promise<void>((resolve) => { release = resolve; });
      // Mahsup ve iadenin kullandığı çağrının aynısı (client-offset.service / disposition-posting.service).
      const holder = b.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
        holderPid = await pidOf(tx as never);
        held();
        await gate;
      }, { timeout: 30_000 });
      await reached;
      const command = run(expenseService(a));
      let settledWhileHeld = false;
      void command.then(() => { settledWhileHeld = true; });
      try {
        await waitBlockedBy(holderPid);
        expect(settledWhileHeld).toBe(false);
      } finally {
        release();
      }
      await holder;
      const result = await command;
      expect([lockFailure(result), status(result)]).toEqual([null, 'OK']);
    });
  });

  describe('kabul 02 — tam ödeme ↔ tam masraf iadesi: iki sırada da yalnız biri geçer', () => {
    it('önce iade (kilit altında, kayda geçmek üzere), sonra tam ödeme: ödeme bekler ve reddedilir; ödeme, avans kredisi ve yevmiye oluşmaz', async () => {
      const dispositionId = await seedApprovedReimbursement(observer, w, 1000);
      const state = holdAfter(postingRead, 'computeExpenseRemaining');
      const [posted, paid] = await race(state, post(dispositionId), () => pay(expenseService(a), 1000));
      expect([status(posted), status(paid)]).toEqual(['OK', 400]);
      const after = await footprint();
      expect([after.applications, after.payments, after.ledger, after.paymentJournals, after.paidTotal, after.status])
        .toEqual([['APPLY:1000.00'], [], [], 0, '0.00', 'SENT']);
      expect(await remaining()).toBe('0.00');
      expect(dispatch).not.toHaveBeenCalled();
    });

    it('önce tam ödeme (kilit altında), sonra iade: iade bekler ve reddedilir; iade uygulaması oluşmaz, dağıtım kayda geçmez', async () => {
      const dispositionId = await seedApprovedReimbursement(observer, w, 1000);
      const paying = expenseService(a);
      const state = holdAfter(paying, 'findLockedRequest');
      const [paid, posted] = await race(state, pay(paying, 1000), () => post(dispositionId));
      expect([status(paid), status(posted)]).toEqual(['OK', 400]);
      const after = await footprint();
      expect([after.applications, after.payments, after.ledger, after.paymentJournals, after.status])
        .toEqual([[], ['1000.00'], ['CREDIT:1000.00'], 1, 'PAID']);
      expect((await observer.collectionDisposition.findUniqueOrThrow({ where: { id: dispositionId } })).status).toBe('DISTRIBUTION_APPROVED');
      expect(await remaining()).toBe('0.00');
    });
  });

  describe('kabul 02 — tam ödeme ↔ tam mahsup', () => {
    it('önce mahsup (kilit altında, yazmak üzere), sonra tam ödeme: ödeme bekler ve reddedilir; ödeme, avans kredisi ve yevmiye oluşmaz', async () => {
      const state = holdAfter(offsets, 'computeAvailability');
      const [applied, paid] = await race(state, offset(1000, 'race-off-first'), () => pay(expenseService(a), 1000));
      expect([status(applied), status(paid)]).toEqual(['OK', 400]);
      const after = await footprint();
      expect([after.offsets, after.payments, after.ledger, after.paymentJournals, after.paidTotal, after.status])
        .toEqual([['APPLY:1000.00'], [], [], 0, '0.00', 'SENT']);
      expect(await remaining()).toBe('0.00');
      expect(dispatch).not.toHaveBeenCalled();
    });

    it('önce tam ödeme (kilit altında), sonra mahsup: mahsup komutu ödemenin tuttuğu ortak kilitte bekler (F07 tarafı)', async () => {
      const paying = expenseService(a);
      const state = holdAfter(paying, 'findLockedRequest');
      const [paid] = await race(state, pay(paying, 1000), () => offset(1000, 'race-pay-first'));
      expect(status(paid)).toBe('OK');
      const after = await footprint();
      expect([after.payments, after.ledger, after.status]).toEqual([['1000.00'], ['CREDIT:1000.00'], 'PAID']);
    });

    // BİLİNEN AÇIK — Client fazı: createOffset masraf ayağını kilitten ÖNCE okuyup kilit altında o değeri kullanıyor.
    // Bu test bugün BAŞARISIZ olmak zorundadır (mahsup bayat "ödenen 0" ile yazar, kalan −1.000 olur). Client düzeltmesi
    // geldiğinde `it.failing` "beklenmedik biçimde geçti" diye kırılır; o zaman `it`e çevrilir.
    it.failing('önce tam ödeme, sonra mahsup: mahsup reddedilir ve kalan sıfırın altına inmez [Client: kilit altında yeniden okuma bekleniyor]', async () => {
      const paying = expenseService(a);
      const state = holdAfter(paying, 'findLockedRequest');
      const [paid, applied] = await race(state, pay(paying, 1000), () => offset(1000, 'race-pay-first-full'));
      expect([status(paid), status(applied), code(applied)]).toEqual(['OK', 400, 'OFFSET_EXCEEDS_AVAILABLE']);
      expect((await footprint()).offsets).toEqual([]);
      expect(await remaining()).toBe('0.00');
    });
  });

  describe('kabul 03 — iptal ↔ mahsup / iade', () => {
    it('önce mahsup (kilit altında, yazmak üzere), sonra iptal: iptal bekler ve etkin mahsup nedeniyle 409 alır; talep iptal edilmez', async () => {
      const state = holdAfter(offsets, 'computeAvailability');
      const [applied, cancelled] = await race(state, offset(300, 'race-cancel-off'), () => cancel(expenseService(a)));
      expect([status(applied), status(cancelled), code(cancelled)]).toEqual(['OK', 409, 'EXPENSE_CANCEL_ACTIVE_OFFSET']);
      const after = await footprint();
      expect([after.status, after.audits, after.offsets]).toEqual(['SENT', [], ['APPLY:300.00']]);
    });

    it('önce iade (kilit altında, kayda geçmek üzere), sonra iptal: iptal bekler ve etkin iade nedeniyle 409 alır', async () => {
      const dispositionId = await seedApprovedReimbursement(observer, w, 400);
      const state = holdAfter(postingRead, 'computeExpenseRemaining');
      const [posted, cancelled] = await race(state, post(dispositionId), () => cancel(expenseService(a)));
      expect([status(posted), status(cancelled), code(cancelled)]).toEqual(['OK', 409, 'EXPENSE_CANCEL_ACTIVE_REIMBURSEMENT']);
      const after = await footprint();
      expect([after.status, after.audits, after.applications]).toEqual(['SENT', [], ['APPLY:400.00']]);
    });

    it('önce iptal (kilit altında), sonra iade: iade bekler ve iptal edilmiş talebe uygulanmaz', async () => {
      const dispositionId = await seedApprovedReimbursement(observer, w, 400);
      const cancelling = expenseService(a);
      const state = holdAfter(cancelling, 'findLockedRequest');
      const [cancelled, posted] = await race(state, cancel(cancelling), () => post(dispositionId));
      expect([status(cancelled), status(posted)]).toEqual(['OK', 400]);
      const after = await footprint();
      expect([after.status, after.applications]).toEqual(['CANCELLED', []]);
    });

    it('önce iptal (kilit altında), sonra mahsup: mahsup komutu iptalin tuttuğu ortak kilitte bekler (F07 tarafı)', async () => {
      const cancelling = expenseService(a);
      const state = holdAfter(cancelling, 'findLockedRequest');
      const [cancelled] = await race(state, cancel(cancelling), () => offset(300, 'race-cancel-first'));
      expect(status(cancelled)).toBe('OK');
      expect((await footprint()).status).toBe('CANCELLED');
    });

    // BİLİNEN AÇIK — Client fazı (yukarıdaki ödeme sırasıyla aynı kök): mahsup, talebin durumunu kilitten önce okur.
    it.failing('önce iptal, sonra mahsup: iptal edilmiş talebe mahsup yazılmaz [Client: kilit altında yeniden okuma bekleniyor]', async () => {
      const cancelling = expenseService(a);
      const state = holdAfter(cancelling, 'findLockedRequest');
      const [cancelled, applied] = await race(state, cancel(cancelling), () => offset(300, 'race-cancel-first-full'));
      expect([status(cancelled), status(applied)]).toEqual(['OK', 400]);
      expect((await footprint()).offsets).toEqual([]);
    });
  });

  it('ödeme + mahsup + iade aynı anda (toplamı kalana eşit): karşılıklı kilitlenme ve zaman aşımı yok, üçü de geçer, kalan tam sıfır', async () => {
    for (let round = 0; round < 3; round += 1) {
      if (round > 0) { await cleanupRemainingWorld(observer, w); w = await createRemainingWorld(observer); }
      const dispositionId = await seedApprovedReimbursement(observer, w, 300);
      const results = await Promise.all([pay(expenseService(a), 400), offset(300, `race-three-${round}`), post(dispositionId)]);
      expect(results.map(lockFailure)).toEqual([null, null, null]);
      expect(results.map(status)).toEqual(['OK', 'OK', 'OK']);
      const after = await footprint();
      expect([after.payments, after.offsets, after.applications, after.paidTotal]).toEqual([['400.00'], ['APPLY:300.00'], ['APPLY:300.00'], '400.00']);
      expect(await remaining()).toBe('0.00');
    }
  });
});
