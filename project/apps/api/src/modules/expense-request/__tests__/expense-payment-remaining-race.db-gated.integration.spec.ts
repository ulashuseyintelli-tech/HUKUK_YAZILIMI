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
 * Kapanan açık (nihai kapanış B01): mahsup komutu masraf ayağını (tutarlar ve durum) ortak kilidi almadan ÖNCE okuyup
 * kilit altında o bayat değeri kullanıyordu; "önce ödeme / önce iptal, sonra mahsup" sırasında mahsup kilitte bekliyor
 * ama uyandığında bayat değerle yazıyordu (ödenmiş talepte kalan −1.000, iptal edilmiş talebe mahsup). Mahsup artık
 * masraf ayağını ortak kilit ALTINDA yeniden okur (`ClientOffsetService.createOffset` → `validateLegs(tx, …)`); o iki
 * sıra aşağıda beklenen-başarısız değil, olağan test olarak koşar.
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

    // Nihai kapanış B01: createOffset masraf ayağını ortak kilit altında yeniden okur. Düzeltmeden önce bu sıra, bayat
    // "ödenen 0" ile mahsup yazıp kalanı −1.000 yapıyordu (o dönemde `it.failing` olarak kayıtlıydı).
    it('önce tam ödeme, sonra mahsup: mahsup reddedilir ve kalan sıfırın altına inmez', async () => {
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

    // Nihai kapanış B01 (yukarıdaki ödeme sırasıyla aynı kök): mahsup, talebin durumunu ortak kilit altında yeniden okur.
    it('önce iptal, sonra mahsup: iptal edilmiş talebe mahsup yazılmaz', async () => {
      const cancelling = expenseService(a);
      const state = holdAfter(cancelling, 'findLockedRequest');
      const [cancelled, applied] = await race(state, cancel(cancelling), () => offset(300, 'race-cancel-first-full'));
      expect([status(cancelled), status(applied)]).toEqual(['OK', 400]);
      expect((await footprint()).offsets).toEqual([]);
    });
  });

  describe('nihai kapanış B01 — mahsup, masraf ayağını ortak kilit altında yeniden okur', () => {
    const offsetAudits = () => observer.auditLog.findMany({
      where: { tenantId: w.tenantId, action: 'CLIENT_OFFSET_CREATED' }, select: { entityId: true, metadata: true }, orderBy: { id: 'asc' },
    });
    const reverse = (offsetId: string, key: string) => settle(offsets.reverseOffset(
      w.tenantId, w.adminId, offsetId, { reason: 'Sentetik mahsup ters kaydı', idempotencyKey: `${key}-${w.suffix}` } as never,
    ));
    const offsetIdOf = (result: Awaited<ReturnType<typeof offset>>): string => {
      if (!result.ok) throw new Error(`Mahsup beklenmedik biçimde reddedildi: ${status(result)} ${code(result) ?? ''}`);
      return result.value.offsetId;
    };

    it('önce kısmi ödeme (600), sonra eski kalana sığan ama yeni kalanı aşan mahsup (500): yeni kalana (400) göre reddedilir ve iz bırakmaz; tam kalan (400) kabul edilir', async () => {
      const paying = expenseService(a);
      const state = holdAfter(paying, 'findLockedRequest');
      const [paid, applied] = await race(state, pay(paying, 600), () => offset(500, 'b01-partial-over'));
      expect([status(paid), status(applied), code(applied)]).toEqual(['OK', 400, 'OFFSET_EXCEEDS_AVAILABLE']);
      const rejected = await footprint();
      // Yevmiyede yalnız ödemenin fişi vardır; reddedilen mahsup satır, fiş ya da denetim kaydı üretmez.
      expect([rejected.offsets, rejected.paidTotal, rejected.status, rejected.paymentJournals, rejected.journals])
        .toEqual([[], '600.00', 'PARTIAL', 1, 1]);
      expect(await offsetAudits()).toEqual([]);
      expect(await remaining()).toBe('400.00');
      // Sınır: kalanın en küçük birim (0,01) üstü de reddedilir; kalanın tamamı kabul edilir.
      const oneCentOver = await offset(400.01, 'b01-partial-cent-over');
      expect([status(oneCentOver), code(oneCentOver), (await footprint()).offsets]).toEqual([400, 'OFFSET_EXCEEDS_AVAILABLE', []]);

      const exact = await offset(400, 'b01-partial-exact');
      const offsetId = offsetIdOf(exact);
      const after = await footprint();
      expect([after.offsets, after.paidTotal, after.journals]).toEqual([['APPLY:400.00'], '600.00', 2]);
      expect(await remaining()).toBe('0.00');
      const audits = await offsetAudits();
      expect(audits.map((row) => row.entityId)).toEqual([offsetId]);
      expect(audits[0].metadata).toMatchObject({
        authorizationMode: 'DIRECT_CAPABILITY', amount: '400', currency: 'TRY', clientId: w.clientId, expenseRequestId: w.expenseRequestId,
      });
    });

    it('reddedilen mahsubun aynı anahtarla tekrarı yine reddedilir (anahtar tüketilmez); kabul edilen mahsubun tekrarı ikinci satır, fiş ya da denetim kaydı üretmez', async () => {
      const paying = expenseService(a);
      const state = holdAfter(paying, 'findLockedRequest');
      const [paid, applied] = await race(state, pay(paying, 700), () => offset(400, 'b01-replay-rejected'));
      expect([status(paid), status(applied), code(applied)]).toEqual(['OK', 400, 'OFFSET_EXCEEDS_AVAILABLE']);
      const again = await offset(400, 'b01-replay-rejected');
      expect([status(again), code(again)]).toEqual([400, 'OFFSET_EXCEEDS_AVAILABLE']);
      expect((await footprint()).offsets).toEqual([]);

      const first = await offset(300, 'b01-replay-accepted');
      const firstId = offsetIdOf(first);
      const journalsAfterFirst = (await footprint()).journals;
      const second = await offset(300, 'b01-replay-accepted');
      expect(second.ok && [second.value.created, second.value.offsetId]).toEqual([false, firstId]);
      const after = await footprint();
      expect([after.offsets, after.journals]).toEqual([['APPLY:300.00'], journalsAfterFirst]);
      expect(await offsetAudits()).toHaveLength(1);
      expect(await remaining()).toBe('0.00');
      // Aynı anahtar farklı tutarla: sessiz üzerine yazma yok.
      const conflict = await offset(200, 'b01-replay-accepted');
      expect([status(conflict), code(conflict)]).toEqual([409, 'IDEMPOTENCY_KEY_CONFLICT']);
      expect((await footprint()).offsets).toEqual(['APPLY:300.00']);
    });

    it('ters çevrilmiş mahsuptan sonra: önce tam ödeme, sonra yeniden mahsup → yeniden mahsup reddedilir; uygula / ters kayıt çifti bozulmaz', async () => {
      const offsetId = offsetIdOf(await offset(1000, 'b01-reversed-apply'));
      expect(await remaining()).toBe('0.00');
      expect(status(await reverse(offsetId, 'b01-reversed-reversal'))).toBe('OK');
      expect(await remaining()).toBe('1000.00');

      const paying = expenseService(a);
      const state = holdAfter(paying, 'findLockedRequest');
      const [paid, again] = await race(state, pay(paying, 1000), () => offset(1000, 'b01-reversed-again'));
      expect([status(paid), status(again), code(again)]).toEqual(['OK', 400, 'OFFSET_EXCEEDS_AVAILABLE']);
      const after = await footprint();
      expect([[...after.offsets].sort(), after.status, after.paidTotal]).toEqual([['APPLY:1000.00', 'REVERSAL:1000.00'], 'PAID', '1000.00']);
      expect(await remaining()).toBe('0.00');
    });

    it('önce mahsup ters kaydı (kilit altında, yazmak üzere), sonra tam ödeme: ödeme bekler ve ters kayıtla açılan kalana göre kabul edilir', async () => {
      const offsetId = offsetIdOf(await offset(1000, 'b01-reversal-first-apply'));
      const state = holdAfter(offsets, 'writeClientOffsetJournal');
      const [reversed, paid] = await race(state, reverse(offsetId, 'b01-reversal-first'), () => pay(expenseService(a), 1000));
      expect([status(reversed), status(paid)]).toEqual(['OK', 'OK']);
      const after = await footprint();
      expect([[...after.offsets].sort(), after.payments, after.status]).toEqual([['APPLY:1000.00', 'REVERSAL:1000.00'], ['1000.00'], 'PAID']);
      expect(await remaining()).toBe('0.00');
    });

    it('dövizli talep (USD): mahsup USD kilidinde bekler; önce iptal edilen talebe yazılmaz, önce tam ödenen talepte reddedilir', async () => {
      for (const first of ['iptal', 'ödeme'] as const) {
        await cleanupRemainingWorld(observer, w);
        w = await createRemainingWorld(observer, { currency: 'USD' });
        const acting = expenseService(a);
        const state = holdAfter(acting, 'findLockedRequest');
        const [done, applied] = await race(
          state, first === 'iptal' ? cancel(acting) : pay(acting, 1000), () => offset(1000, `b01-usd-${first === 'iptal' ? 'cancel' : 'pay'}`),
        );
        expect([first, status(done), status(applied)]).toEqual([first, 'OK', 400]);
        const after = await footprint();
        expect([first, after.offsets, after.status]).toEqual([first, [], first === 'iptal' ? 'CANCELLED' : 'PAID']);
        expect(await offsetAudits()).toEqual([]);
        if (first === 'ödeme') {
          expect(code(applied)).toBe('OFFSET_EXCEEDS_AVAILABLE');
          expect(await remaining()).toBe('0.00');
          // Para birimi karışmaz: USD talebe TRY mahsup isteği reddedilir, satır oluşmaz.
          const cross = await settle(offsets.createOffset(w.tenantId, w.adminId, { ...offsetDto(w, 1, 'b01-usd-cross'), currency: 'TRY' } as never));
          expect([status(cross), String((cross as { error?: Error }).error?.message ?? ''), (await footprint()).offsets])
            .toEqual([400, expect.stringContaining('Cross-currency'), []]);
        }
      }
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

  // Nihai kapanış B01 — üç komut birlikte kalanı AŞARSA: hangisi önce kilidi alırsa alsın kalan sıfırın altına inmez,
  // kabul edilenlerin toplamı kalanı aşmaz, en az biri iş kuralıyla reddedilir (kilit hatasıyla değil).
  it('ödeme + mahsup + iade aynı anda (toplamı kalanı AŞAR): kalan sıfırın altına inmez, kabul edilenlerin toplamı 1.000,00 TRY\'yi aşmaz', async () => {
    for (let round = 0; round < 4; round += 1) {
      if (round > 0) { await cleanupRemainingWorld(observer, w); w = await createRemainingWorld(observer); }
      const dispositionId = await seedApprovedReimbursement(observer, w, 400);
      const results = await Promise.all([pay(expenseService(a), 500), offset(400, `b01-over-three-${round}`), post(dispositionId)]);
      expect(results.map(lockFailure)).toEqual([null, null, null]);
      const after = await footprint();
      const applied = (rows: string[]) => rows.filter((row) => row.startsWith('APPLY:')).reduce((sum, row) => sum + Number(row.slice(6)), 0);
      const accepted = Number(after.paidTotal) + applied(after.offsets) + applied(after.applications);
      expect(accepted).toBeLessThanOrEqual(1000);
      expect(Number(await remaining())).toBeGreaterThanOrEqual(0);
      expect(Number(await remaining())).toBe(1000 - accepted);
      // 500 + 400 + 400 = 1.300 > 1.000: üçü birden kabul edilemez; reddedilen her komut 4xx iş kuralı reddidir.
      const rejected = results.filter((result) => !result.ok);
      expect(rejected.length).toBeGreaterThanOrEqual(1);
      for (const result of rejected) expect([400, 409]).toContain(status(result));
      // Kabul edilen her komutun izi vardır, reddedilenin yoktur (yarım yazım yok).
      expect([after.payments.length, after.offsets.length, after.applications.length])
        .toEqual([results[0].ok ? 1 : 0, results[1].ok ? 1 : 0, results[2].ok ? 1 : 0]);
    }
  });
});
