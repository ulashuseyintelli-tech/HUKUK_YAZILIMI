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
import { ExpenseViewService } from '../expense-view.service';
import {
  cleanupRemainingWorld, createRemainingWorld, appointWorldFinanceAuthority, grantWorldFinance, offsetDto, RemainingWorld, remainingFootprint, seedApprovedReimbursement, seedHeldReimbursement,
} from './expense-remaining-world.fixture';
import { prepareApprovedCorrection } from './expense-correction.fixture';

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
  const offsetAudits = () => observer.auditLog.findMany({
    where: { tenantId: w.tenantId, action: 'CLIENT_OFFSET_CREATED' }, select: { entityId: true, metadata: true }, orderBy: { id: 'asc' },
  });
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
  /** `holder` bağlantısının en az `atLeast` başka bağlantıyı GERÇEKTEN beklettiğini doğrular (bekleme yoksa hata). */
  async function waitBlockedBy(holderPid: number, atLeast = 1): Promise<void> {
    const deadline = Date.now() + 2_500;
    while (Date.now() < deadline) {
      const rows = await observer.$queryRaw<Array<{ blocked: number }>>`SELECT count(*)::int AS blocked
        FROM pg_stat_activity WHERE datname = current_database() AND ${holderPid} = ANY(pg_blocking_pids(pid))`;
      if (Number(rows[0]?.blocked ?? 0) >= atLeast) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(atLeast === 1
      ? 'İkinci komut birincinin kilidinde BEKLEMEDİ (ortak kilit paylaşılmıyor)'
      : `Beklenen ${atLeast} komut birincinin kilidinde BEKLEMEDİ (ortak kilit paylaşılmıyor)`);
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
    await grantWorldFinance(observer, w, w.adminId); await appointWorldFinanceAuthority(observer, w);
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

  // FINAL R03 B02-EK-1: dağıtımın ayırdığı tutar ödemeyi engellemez. İkisi birlikte kalanı aşıyorsa kilidi önce alan yazar, öteki
  // reddedilir; ekrandaki iki sayı (kalan, ayrılan) ve takılma bilgisi hangi komutun kazandığını gösterir.
  describe('FINAL R03 B02-EK-1 — ödeme (500) ↔ tutarı ayrılmış dağıtım (600), toplam 1.000: iki sırada da fazla kapatma oluşmaz', () => {
    const shown = async () => {
      const { finance } = await new ExpenseViewService(observer as never).getThreeViewData(w.tenantId, w.expenseRequestId);
      return [finance.remaining, finance.reservedForDistribution, finance.distributionBlocked, finance.remainingNeedsReview];
    };

    it('önce dağıtım (kilit altında, kayda geçmek üzere): ödeme bekler ve yeni kalanla reddedilir; ayrılan tutar biter', async () => {
      const dispositionId = await seedApprovedReimbursement(observer, w, 600);
      expect(await shown()).toEqual(['1000.00', '600.00', false, false]);
      const state = holdAfter(postingRead, 'computeExpenseRemaining');
      const [posted, paid] = await race(state, post(dispositionId), () => pay(expenseService(a), 500));
      expect([status(posted), status(paid)]).toEqual(['OK', 400]);
      expect(!paid.ok && (paid.error as Error).message).toBe('Ödeme tutarı kalan tutarı aşıyor. Kalan: 400.00 TRY');
      const after = await footprint();
      expect([after.applications, after.payments, after.ledger, after.paymentJournals]).toEqual([['APPLY:600.00'], [], [], 0]);
      expect(await shown()).toEqual(['400.00', '0.00', false, false]);
    });

    it('önce ödeme (kilit altında): dağıtım bekler ve reddedilir; takılan dağıtım ekranda görünür', async () => {
      const dispositionId = await seedApprovedReimbursement(observer, w, 600);
      const paying = expenseService(a);
      const state = holdAfter(paying, 'findLockedRequest');
      const [paid, posted] = await race(state, pay(paying, 500), () => post(dispositionId));
      expect([status(paid), status(posted), code(posted)]).toEqual(['OK', 400, 'EXPENSE_REIMBURSEMENT_EXCEEDS_REMAINING']);
      const after = await footprint();
      expect([after.applications, after.payments, after.ledger, after.paymentJournals]).toEqual([[], ['500.00'], ['CREDIT:500.00'], 1]);
      expect(await shown()).toEqual(['500.00', '600.00', true, false]);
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

    // FINAL R03 B02-EK-2: açık dağıtım satırı varken iptal reddedilir → kilidi önce alan iptal de iadeyi engellemez.
    it('önce iptal (kilit altında), sonra iade: iptal açık dağıtım nedeniyle 409 alır ve iz bırakmaz; bekleyen iade kayda geçer', async () => {
      const dispositionId = await seedApprovedReimbursement(observer, w, 400);
      const cancelling = expenseService(a);
      const state = holdAfter(cancelling, 'findLockedRequest');
      const [cancelled, posted] = await race(state, cancel(cancelling), () => post(dispositionId));
      expect([status(cancelled), code(cancelled), status(posted)]).toEqual([409, 'EXPENSE_CANCEL_OPEN_DISTRIBUTION', 'OK']);
      const after = await footprint();
      expect([after.status, after.responseNotes, after.audits, after.applications]).toEqual(['SENT', null, [], ['APPLY:400.00']]);
      expect(await remaining()).toBe('600.00');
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

  // FINAL R03 Y-56: öneri de hedef talepleri ortak kilitle kilitler ve kilit altında yeniden doğrular. Kilitsiz sırada iptal
  // "açık dağıtım yok" görüp geçer, öneri de iptalden önce okuduğu taleple iptal edilmiş masrafa tutar ayırırdı.
  describe('FINAL R03 Y-56 — iade önerisi (recommend) ortak kilidi alır ve kilit altında yeniden doğrular', () => {
    let approvals: OfficeApprovalService;
    beforeEach(() => {
      approvals = new OfficeApprovalService(b, new AuditService(b));
      posting = new DispositionPostingService(b, approvals, postingRead);
    });
    const recommend = async (held: Awaited<ReturnType<typeof seedHeldReimbursement>>) =>
      settle(posting.recommend(w.tenantId, held.dispositionId, { lines: held.lines } as never, { userId: w.adminId }));
    const trace = async (dispositionId: string) => ({
      status: (await observer.collectionDisposition.findUniqueOrThrow({ where: { id: dispositionId } })).status,
      lines: await observer.collectionDispositionLine.count({ where: { dispositionId } }),
      approvals: await observer.officeApprovalRequest.count({ where: { tenantId: w.tenantId, targetRef: dispositionId } }),
      audits: await observer.auditLog.count({ where: { tenantId: w.tenantId, action: 'OFFICE_APPROVAL_REQUESTED' } }),
    });
    const UNTOUCHED = { status: 'HELD_PENDING_DISTRIBUTION', lines: 0, approvals: 0, audits: 0 };

    it('önce iptal (kilit altında), sonra öneri: öneri bekler ve iptal edilmiş talep nedeniyle reddedilir; satır, onay talebi ve denetim oluşmaz', async () => {
      const held = await seedHeldReimbursement(observer, w, 400);
      const cancelling = expenseService(a);
      const state = holdAfter(cancelling, 'findLockedRequest');
      const [cancelled, recommended] = await race(state, cancel(cancelling), () => recommend(held));
      expect([status(cancelled), status(recommended), code(recommended)]).toEqual(['OK', 400, 'EXPENSE_REIMBURSEMENT_CANCELLED']);
      expect(await trace(held.dispositionId)).toEqual(UNTOUCHED);
    });

    it('önce öneri (kilit altında, yazmak üzere), sonra iptal: iptal bekler ve açık dağıtım nedeniyle 409 alır; talep iptal edilmez', async () => {
      const held = await seedHeldReimbursement(observer, w, 400);
      const state = holdAfter(approvals, 'createPendingRequestInTransaction', 1);
      const [recommended, cancelled] = await race(state, recommend(held), () => cancel(expenseService(a)));
      expect([status(recommended), status(cancelled), code(cancelled)]).toEqual(['OK', 409, 'EXPENSE_CANCEL_OPEN_DISTRIBUTION']);
      expect([(await footprint()).status, await trace(held.dispositionId)])
        .toEqual(['SENT', { status: 'DISTRIBUTION_RECOMMENDED', lines: 1, approvals: 1, audits: 1 }]);
    });

    it('önce tam ödeme, sonra öneri: öneri bekler ve kalan bittiği için reddedilir; iz bırakmaz', async () => {
      const held = await seedHeldReimbursement(observer, w, 400);
      const paying = expenseService(a);
      const state = holdAfter(paying, 'findLockedRequest');
      const [paid, recommended] = await race(state, pay(paying, 1000), () => recommend(held));
      expect([status(paid), status(recommended), code(recommended)]).toEqual(['OK', 400, 'EXPENSE_REIMBURSEMENT_EXCEEDS_REMAINING']);
      expect(await trace(held.dispositionId)).toEqual(UNTOUCHED);
    });

    it('iki dağıtım aynı kalanı aynı anda ayıramaz: birinci 700 ayırır, bekleyen ikinci 700 reddedilir', async () => {
      const [one, two] = [await seedHeldReimbursement(observer, w, 700), await seedHeldReimbursement(observer, w, 700)];
      const state = holdAfter(approvals, 'createPendingRequestInTransaction', 1);
      const [first, second] = await race(state, recommend(one), () => recommend(two));
      expect([status(first), status(second), code(second)]).toEqual(['OK', 400, 'EXPENSE_REIMBURSEMENT_EXCEEDS_REMAINING']);
      expect((await trace(two.dispositionId))).toMatchObject({ status: 'HELD_PENDING_DISTRIBUTION', lines: 0, approvals: 0 });
    });

    it('aynı dağıtım iki kez aynı anda önerilirse yalnız biri yazılır: tek onay talebi, tek satır kümesi', async () => {
      const held = await seedHeldReimbursement(observer, w, 400);
      const state = holdAfter(approvals, 'createPendingRequestInTransaction', 1);
      const [first, second] = await race(state, recommend(held), () => recommend(held));
      expect([status(first), status(second)]).toEqual(['OK', 409]);
      expect(await trace(held.dispositionId)).toEqual({ status: 'DISTRIBUTION_RECOMMENDED', lines: 1, approvals: 1, audits: 1 });
    });
  });

  // FINAL R03 K-EK-05: ters kayıt kalanı büyütür ve (kalan yeniden açıldıysa) görevi açar; kararı mahsup / iade ile aynı kilit
  // altında verir. Kilitsiz sırada mahsup "kalan bitti", ters kayıt "kalan zaten vardı" görür ve görev kalan varken kapalı kalırdı.
  describe('FINAL R03 K-EK-05 — ödeme ters kaydı da ortak kilidi alır', () => {
    // Ters kayıt yalnız onaylanan düzeltmeyle yazılır (owner kararı 27.12.2026, soru 80); yarışan komut onay anıdır, talep önceden açılır.
    type Correction = Awaited<ReturnType<typeof prepareApprovedCorrection>>;
    const ENTRIES: Array<[string, (service: ExpenseRequestService, correction: Correction) => Promise<unknown>]> = [
      ['onaylanan düzeltme', (service, correction) => correction(service)],
    ];
    const paidWorld = async (amount: number) => {
      // Ters kayıt yetkisi dosyaya bağlı avukat ister (K16 nesne kapsamı).
      const lawyer = await observer.lawyer.findFirstOrThrow({ where: { tenantId: w.tenantId, userId: w.adminId } });
      await observer.caseLawyer.create({ data: { caseId: w.caseId, lawyerId: lawyer.id } });
      expect(status(await pay(expenseService(a), amount))).toBe('OK');
      const { id: paymentId } = await observer.expensePayment.findFirstOrThrow({ where: { expenseRequestId: w.expenseRequestId } });
      return prepareApprovedCorrection(observer, expenseService(a), { tenantId: w.tenantId, requestId: w.expenseRequestId, paymentId, actorId: w.adminId });
    };
    afterEach(async () => { await observer.caseLawyer.deleteMany({ where: { caseId: w.caseId } }); });

    it.each(ENTRIES)('%s — önce mahsup (kilit altında, yazmak üzere), sonra ters kayıt: ters kayıt bekler; kalan ikisini de yansıtır', async (_label, reverse) => {
      const correction = await paidWorld(600);
      const state = holdAfter(offsets, 'computeAvailability');
      const [applied, reversed] = await race(state, offset(400, 'kek05-off-first'), () => settle(reverse(expenseService(a), correction)));
      expect([status(applied), status(reversed)]).toEqual(['OK', 'OK']);
      const after = await footprint();
      expect([after.offsets, after.paidTotal, after.status, await remaining()]).toEqual([['APPLY:400.00'], '0.00', 'PENDING', '600.00']);
    });

    it.each(ENTRIES)('%s — Karar 19: önce ters kayıt (kilit altında), sonra iptal: iptal bekler ve ödenen sıfıra inse de reddedilir', async (_label, reverse) => {
      const correction = await paidWorld(600);
      const reversing = expenseService(b);
      const state = holdAfter(reversing as object, 'reversePaymentInTransaction');
      const [reversed, cancelled] = await race(state, settle(reverse(reversing, correction)), () => cancel(expenseService(a)));
      expect([status(reversed), status(cancelled), code(cancelled)]).toEqual(['OK', 400, 'EXPENSE_CANCEL_PAYMENT_HISTORY']);
      const after = await footprint();
      expect([after.status, after.paidTotal, after.balance, after.audits.filter((x) => x === 'CANCELLED')]).toEqual(['PENDING', '0.00', '0.00', []]);
    });

    it.each(ENTRIES)('%s — Karar 19: önce iptal (kilit altında), sonra ters kayıt: iptal reddedilir, bekleyen ters kayıt tamamlanır', async (_label, reverse) => {
      const correction = await paidWorld(600);
      const cancelling = expenseService(b);
      const state = holdAfter(cancelling, 'findLockedRequest');
      const [cancelled, reversed] = await race(state, cancel(cancelling), () => settle(reverse(expenseService(a), correction)));
      expect([status(cancelled), code(cancelled), status(reversed)]).toEqual([400, 'EXPENSE_CANCEL_PAYMENT_HISTORY', 'OK']);
      const after = await footprint();
      expect([after.status, after.paidTotal, after.audits.filter((x) => x === 'CANCELLED')]).toEqual(['PENDING', '0.00', []]);
    });

    it.each(ENTRIES)('%s — önce iade (kilit altında, kayda geçmek üzere), sonra ters kayıt: ters kayıt bekler; kalan ikisini de yansıtır', async (_label, reverse) => {
      const correction = await paidWorld(600);
      const dispositionId = await seedApprovedReimbursement(observer, w, 400);
      const state = holdAfter(postingRead, 'computeExpenseRemaining');
      const [posted, reversed] = await race(state, post(dispositionId), () => settle(reverse(expenseService(a), correction)));
      expect([status(posted), status(reversed)]).toEqual(['OK', 'OK']);
      expect([(await footprint()).applications, (await footprint()).paidTotal, await remaining()]).toEqual([['APPLY:400.00'], '0.00', '600.00']);
    });

    it('mahsup kalanı bitirip görevi kapatırken ters kayıt bekler; sonra kalan yeniden açıldığı için görevi açar', async () => {
      const correction = await paidWorld(600);
      const task = await observer.task.create({ data: {
        tenantId: w.tenantId, caseId: w.caseId, title: 'Sentetik görev', status: 'PENDING', createdById: w.adminId, dedupeKey: `EXPENSE_SENT_FOLLOWUP:${w.expenseRequestId}`,
      } as never });
      const state = holdAfter(offsets, 'computeAvailability');
      const [applied, reversed] = await race(state, offset(400, 'kek05-task'), () => settle(ENTRIES[0][1](expenseService(a), correction)));
      expect([status(applied), status(reversed), await remaining()]).toEqual(['OK', 'OK', '600.00']);
      expect((await footprint()).tasks).toEqual(['PENDING:']);
      const history = await observer.taskHistoryEvent.findMany({ where: { tenantId: w.tenantId, taskId: task.id }, orderBy: { createdAt: 'asc' } });
      expect(history.map((row) => [row.eventType, (row.details as { producer?: string }).producer]))
        .toEqual([['STATUS_CHANGED', 'EXPENSE_OFFSET'], ['REOPENED', 'EXPENSE_PAYMENT_REVERSAL']]);
    });

    it('önce ters kayıt (kilit altında), sonra mahsup: mahsup bekler ve ters kayıtla açılan kalana göre kabul edilir', async () => {
      const correction = await paidWorld(600);
      const reversing = expenseService(a);
      const state = holdAfter(reversing, 'lockReversalTarget');
      const [reversed, applied] = await race(state,
        settle(ENTRIES[0][1](reversing, correction)),
        () => offset(1000, 'kek05-reversal-first'));
      expect([status(reversed), status(applied)]).toEqual(['OK', 'OK']);
      expect([(await footprint()).paidTotal, await remaining()]).toEqual(['0.00', '0.00']);
    });

    // Dağıtım, avans satırını (dosya avans hesabına bağlı hareket) ortak kilitten ÖNCE yazar; ters kayıt ortak kilitten SONRA
    // avans hesabını kilitler. Hesap kilidi o bağla çakışırsa iki komut birbirini bekler ve biri 40P01 ile düşer.
    it.each(ENTRIES)('%s — avans satırı da taşıyan dağıtımla aynı anda: karşılıklı kilitlenme yok, ikisi de tamamlanır', async (_label, reverse) => {
      const correction = await paidWorld(600);
      const dispositionId = await seedApprovedReimbursement(observer, w, 300, 100);
      let held!: () => void;
      let release!: () => void;
      let holderPid = 0;
      const reached = new Promise<void>((resolve) => { held = resolve; });
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const holder = observer.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${clientOffsetLockKey(w.tenantId, w.clientId, 'TRY')}))`;
        holderPid = await pidOf(tx as never);
        held();
        await gate;
      }, { timeout: 30_000 });
      await reached;
      // Kuyruk: önce ters kayıt, sonra avans satırını yazmış dağıtım.
      const reversing = settle(reverse(expenseService(a), correction));
      let posted: ReturnType<typeof post> | undefined;
      try {
        await waitBlockedBy(holderPid);
        posted = post(dispositionId);
        await waitBlockedBy(holderPid, 2);
      } finally {
        release();
      }
      await holder;
      const results = [await reversing, await posted!];
      expect(results.map((result) => [lockFailure(result), status(result)])).toEqual([[null, 'OK'], [null, 'OK']]);
      const after = await footprint();
      expect([after.applications, after.paidTotal, await remaining()]).toEqual([['APPLY:300.00'], '0.00', '700.00']);
      expect(after.ledger.sort()).toEqual(['CREDIT:100.00', 'CREDIT:600.00', 'DEBIT:-600.00']);
    });
  });

  describe('nihai kapanış B01 — mahsup, masraf ayağını ortak kilit altında yeniden okur', () => {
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

    // Sıra bekçisi (düzeltmeden bağımsız geçer): bu sırada kararı ÖDEME tarafı verir, mahsup oluşturma yarışa girmez.
    // Mahsup ters kaydının da aynı ortak kilidi tuttuğunu ve ödemenin onun commit'ini beklediğini sabitler.
    it('önce mahsup ters kaydı (kilit altında, yazmak üzere), sonra tam ödeme: ödeme bekler ve ters kayıtla açılan kalana göre kabul edilir', async () => {
      const offsetId = offsetIdOf(await offset(1000, 'b01-reversal-first-apply'));
      const state = holdAfter((offsets as unknown as { journalWriter: object }).journalWriter, 'write', 1);
      const [reversed, paid] = await race(state, reverse(offsetId, 'b01-reversal-first'), () => pay(expenseService(a), 1000));
      expect([status(reversed), status(paid)]).toEqual(['OK', 'OK']);
      const after = await footprint();
      expect([[...after.offsets].sort(), after.payments, after.status]).toEqual([['APPLY:1000.00', 'REVERSAL:1000.00'], ['1000.00'], 'PAID']);
      expect(await remaining()).toBe('0.00');
    });

    // Dövizli talep: iki sıra AYRI test olarak koşar (biri kırılırsa öbürü yine ölçülür).
    it.each(['iptal', 'ödeme'] as const)('dövizli talep (USD) — önce %s: mahsup USD kilidinde bekler ve talebe yazılmaz', async (first) => {
      await cleanupRemainingWorld(observer, w);
      w = await createRemainingWorld(observer, { currency: 'USD' });
      await grantWorldFinance(observer, w, w.adminId); await appointWorldFinanceAuthority(observer, w);
      const acting = expenseService(a);
      const state = holdAfter(acting, 'findLockedRequest');
      const [done, applied] = await race(
        state, first === 'iptal' ? cancel(acting) : pay(acting, 1000), () => offset(1000, `b01-usd-${first === 'iptal' ? 'cancel' : 'pay'}`),
      );
      expect([status(done), status(applied)]).toEqual(['OK', 400]);
      const after = await footprint();
      expect([after.offsets, after.status]).toEqual([[], first === 'iptal' ? 'CANCELLED' : 'PAID']);
      expect(await offsetAudits()).toEqual([]);
      if (first === 'ödeme') {
        expect(code(applied)).toBe('OFFSET_EXCEEDS_AVAILABLE');
        expect(await remaining()).toBe('0.00');
      }
    });

    it('dövizli talep (USD) — rakipsiz mahsup USD olarak yazılır (satır, yevmiye, denetim kaydı); TRY mahsup isteği reddedilir', async () => {
      await cleanupRemainingWorld(observer, w);
      w = await createRemainingWorld(observer, { currency: 'USD' });
      await grantWorldFinance(observer, w, w.adminId); await appointWorldFinanceAuthority(observer, w);
      // Para birimi karışmaz: USD talebe TRY mahsup isteği reddedilir, satır oluşmaz.
      const cross = await settle(offsets.createOffset(w.tenantId, w.adminId, { ...offsetDto(w, 1, 'b01-usd-cross'), currency: 'TRY' } as never));
      expect([status(cross), String((cross as { error?: Error }).error?.message ?? ''), (await footprint()).offsets])
        .toEqual([400, expect.stringContaining('Cross-currency'), []]);

      const journalsBefore = (await footprint()).journals;
      const offsetId = offsetIdOf(await offset(400, 'b01-usd-positive'));
      const row = await observer.clientOffset.findUniqueOrThrow({ where: { id: offsetId } });
      expect([row.kind, row.currency, row.amount.toFixed(2)]).toEqual(['APPLY', 'USD', '400.00']);
      const after = await footprint();
      expect([after.offsets, after.journals - journalsBefore, after.paidTotal]).toEqual([['APPLY:400.00'], 1, '0.00']);
      const journalCurrencies = await observer.accountingJournalEntry.findMany({ where: { tenantId: w.tenantId }, select: { currency: true } });
      expect([...new Set(journalCurrencies.map((entry) => entry.currency))]).toEqual(['USD']);
      const audits = await offsetAudits();
      expect(audits.map((entry) => entry.entityId)).toEqual([offsetId]);
      expect(audits[0].metadata).toMatchObject({ amount: '400', currency: 'USD', expenseRequestId: w.expenseRequestId });
      expect(await remaining()).toBe('600.00');
    });

    it('ödeme (700) kilit altındayken mahsup (400) ve iade (400) birlikte bekler: hangisi önce uyanırsa uyansın ikisi de ödemeden sonraki kalana (300) göre reddedilir', async () => {
      const dispositionId = await seedApprovedReimbursement(observer, w, 400);
      const journalsBefore = (await footprint()).journals;
      const paying = expenseService(a);
      const state = holdAfter(paying, 'findLockedRequest');
      const first = pay(paying, 700);
      let second: ReturnType<typeof offset> | undefined;
      let third: ReturnType<typeof post> | undefined;
      try {
        await reachedOrSettled(state, first);
        second = offset(400, 'b01-ordered-three');
        third = post(dispositionId);
        await waitBlockedBy(state.pid, 2);
      } finally {
        state.release();
      }
      const [paid, applied, posted] = await Promise.all([first, second!, third!]);
      expect([paid, applied, posted].map(lockFailure)).toEqual([null, null, null]);
      expect([status(paid), status(applied), code(applied), status(posted), code(posted)])
        .toEqual(['OK', 400, 'OFFSET_EXCEEDS_AVAILABLE', 400, 'EXPENSE_REIMBURSEMENT_EXCEEDS_REMAINING']);
      const after = await footprint();
      // Yalnız ödemenin izi vardır: reddedilen mahsup ve iade satır, fiş ya da denetim kaydı üretmez.
      expect([after.payments, after.offsets, after.applications, after.paidTotal, after.status, after.paymentJournals, after.journals - journalsBefore])
        .toEqual([['700.00'], [], [], '700.00', 'PARTIAL', 1, 1]);
      expect(await offsetAudits()).toEqual([]);
      expect((await observer.collectionDisposition.findUniqueOrThrow({ where: { id: dispositionId } })).status).toBe('DISTRIBUTION_APPROVED');
      expect(await remaining()).toBe('300.00');
    });

    // Ortak kilit altındaki okuma, kilidi bırakan işlemin commit'ini görmek zorundadır; bu READ COMMITTED'a bağlıdır.
    // Mahsup işlemleri yalıtım düzeyini açıkça sabitler: bağlantının varsayılanı REPEATABLE READ olsa da davranış aynıdır.
    // Varsayılan yalnız BU testin bağlantısında, bağlantı parametresiyle değişir (veritabanı / rol ayarına dokunulmaz).
    describe('bağlantının varsayılan yalıtımından bağımsızdır (varsayılanı REPEATABLE READ olan bağlantı)', () => {
      let rr: PrismaService;
      let rrOffsets: ClientOffsetService;
      beforeAll(async () => {
        const options = `options=-c%20default_transaction_isolation%3Drepeatable%5C%20read`;
        rr = new PrismaService({ datasources: { db: { url: `${url}${String(url).includes('?') ? '&' : '?'}${options}` } } });
        await rr.$connect();
      });
      beforeEach(() => { rrOffsets = new ClientOffsetService(rr, new AuditService(rr), new ClientSettlementReadService(rr)); });
      afterAll(async () => { await rr?.$disconnect(); });
      const defaultIsolation = async () =>
        (await rr.$queryRaw<Array<{ level: string }>>`SELECT current_setting('default_transaction_isolation') AS level`)[0].level;

      it('önce tam ödeme (kilit altında), sonra mahsup: mahsup yine güncel kalanı okur ve reddedilir', async () => {
        expect(await defaultIsolation()).toBe('repeatable read'); // ön koşul: sınama boş değil
        const paying = expenseService(a);
        const state = holdAfter(paying, 'findLockedRequest');
        const [paid, applied] = await race(state, pay(paying, 1000),
          () => settle(rrOffsets.createOffset(w.tenantId, w.adminId, offsetDto(w, 1000, 'b01-rr-pay-first') as never)));
        expect([status(paid), status(applied), code(applied)]).toEqual(['OK', 400, 'OFFSET_EXCEEDS_AVAILABLE']);
        const after = await footprint();
        expect([after.offsets, after.payments, after.status, after.paidTotal]).toEqual([[], ['1000.00'], 'PAID', '1000.00']);
        expect(await offsetAudits()).toEqual([]);
        expect(await remaining()).toBe('0.00');
      });

      it('önce mahsup ters kaydı (kilit altında, yazmak üzere), sonra aynı mahsubun ikinci ters kaydı: ikincisi birincinin commit\'ini görür ve iş kuralıyla reddedilir (409)', async () => {
        expect(await defaultIsolation()).toBe('repeatable read');
        const offsetId = offsetIdOf(await offset(1000, 'b01-rr-reversal-apply'));
        const state = holdAfter((offsets as unknown as { journalWriter: object }).journalWriter, 'write', 1);
        const [first, second] = await race(state, reverse(offsetId, 'b01-rr-reversal-first'), () => settle(rrOffsets.reverseOffset(
          w.tenantId, w.adminId, offsetId, { reason: 'Sentetik ikinci mahsup ters kaydı', idempotencyKey: `b01-rr-reversal-second-${w.suffix}` } as never,
        )));
        expect([status(first), status(second), code(second)]).toEqual(['OK', 409, 'OFFSET_ALREADY_REVERSED']);
        expect([...(await footprint()).offsets].sort()).toEqual(['APPLY:1000.00', 'REVERSAL:1000.00']);
        expect(await remaining()).toBe('1000.00');
      });
    });
  });

  it('ödeme + mahsup + iade aynı anda (toplamı kalana eşit): karşılıklı kilitlenme ve zaman aşımı yok, üçü de geçer, kalan tam sıfır', async () => {
    for (let round = 0; round < 3; round += 1) {
      if (round > 0) { await cleanupRemainingWorld(observer, w); w = await createRemainingWorld(observer); await grantWorldFinance(observer, w, w.adminId); await appointWorldFinanceAuthority(observer, w); }
      const dispositionId = await seedApprovedReimbursement(observer, w, 300);
      const results = await Promise.all([pay(expenseService(a), 400), offset(300, `race-three-${round}`), post(dispositionId)]);
      expect(results.map(lockFailure)).toEqual([null, null, null]);
      expect(results.map(status)).toEqual(['OK', 'OK', 'OK']);
      const after = await footprint();
      expect([after.payments, after.offsets, after.applications, after.paidTotal]).toEqual([['400.00'], ['APPLY:300.00'], ['APPLY:300.00'], '400.00']);
      expect(await remaining()).toBe('0.00');
    }
  });

  // Genel değişmez (sıra KURULMAZ; tek başına B01 kanıtı DEĞİLDİR — sıralı kanıtlar yukarıdaki bariyerli testlerdir):
  // üç komut birlikte kalanı aşarsa, hangisi önce kilidi alırsa alsın tam olarak biri kendi iş kuralı koduyla reddedilir
  // (kilit hatasıyla değil), kabul edilenlerin toplamı kalanı aşmaz ve reddedilen komut iz bırakmaz.
  it('ödeme + mahsup + iade aynı anda (toplamı kalanı AŞAR): tam olarak biri kendi iş kuralıyla reddedilir, kalan sıfırın altına inmez', async () => {
    for (let round = 0; round < 4; round += 1) {
      if (round > 0) { await cleanupRemainingWorld(observer, w); w = await createRemainingWorld(observer); await grantWorldFinance(observer, w, w.adminId); await appointWorldFinanceAuthority(observer, w); }
      const dispositionId = await seedApprovedReimbursement(observer, w, 400);
      const results = await Promise.all([pay(expenseService(a), 500), offset(400, `b01-over-three-${round}`), post(dispositionId)]);
      expect(results.map(lockFailure)).toEqual([null, null, null]);
      // 500 + 400 + 400 = 1.300 > 1.000 ve her ikili toplam ≤ 1.000: üç sıranın hepsinde TAM OLARAK bir komut reddedilir.
      expect(results.filter((result) => !result.ok)).toHaveLength(1);
      const [paid, applied, posted] = results;
      // Reddedilen komut KENDİ iş kuralı reddini verir (başka bir 4xx "ret" sayılmaz).
      if (!paid.ok) expect([status(paid), String((paid.error as Error).message)]).toEqual([400, expect.stringContaining('Ödeme tutarı kalan tutarı aşıyor')]);
      if (!applied.ok) expect([status(applied), code(applied)]).toEqual([400, 'OFFSET_EXCEEDS_AVAILABLE']);
      if (!posted.ok) expect([status(posted), code(posted)]).toEqual([400, 'EXPENSE_REIMBURSEMENT_EXCEEDS_REMAINING']);
      const after = await footprint();
      // Kabul edilen her komutun izi vardır, reddedilenin yoktur (yarım yazım yok): satır, ödeme fişi, mahsup denetim kaydı.
      expect([after.payments, after.offsets, after.applications]).toEqual([
        paid.ok ? ['500.00'] : [], applied.ok ? ['APPLY:400.00'] : [], posted.ok ? ['APPLY:400.00'] : [],
      ]);
      expect([after.paymentJournals, (await offsetAudits()).length]).toEqual([paid.ok ? 1 : 0, applied.ok ? 1 : 0]);
      // Kalan, veritabanındaki satırlardan (ortak hesap) okunur: reddedilen komuta göre 100,00 ya da 200,00.
      expect(await remaining()).toBe(paid.ok ? '100.00' : '200.00');
    }
  });
});
