import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import * as http from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { PrismaService } from '../../../prisma/prisma.service';
import { AccountingJournalWriterService } from '../../accounting-journal';
import { AuditService } from '../../audit/audit.service';
import { CaseBalanceService } from '../../case-balance/case-balance.service';
import { ClientOffsetService } from '../../client-settlement/client-offset.service';
import { ClientSettlementReadService } from '../../client-settlement/client-settlement-read.service';
import { DispositionPostingService } from '../../client-settlement/disposition-posting.service';
import { OfficeApprovalDomainSyncService } from '../../office-approval/office-approval-domain-sync.service';
import { OfficeApprovalService } from '../../office-approval/office-approval.service';
import { CpeRequiredGuard } from '../../policy-engine';
import { WorkScopePermissionService } from '../../work-scope-permission/work-scope-permission.service';
import { ExpenseCalculatorService } from '../expense-calculator.service';
import { ExpenseGateService } from '../expense-gate.service';
import { ExpenseNotificationService } from '../expense-notification.service';
import { ExpenseRequestController } from '../expense-request.controller';
import { ExpenseRequestService } from '../expense-request.service';
import { ExpenseViewService } from '../expense-view.service';
import {
  cleanupRemainingWorld, createRemainingWorld, appointWorldFinanceAuthority, grantWorldFinance, createWorldPartner, D, offsetDto, remainingFootprint, RemainingWorld, seedApprovedReimbursement, seedHeldReimbursement,
} from './expense-remaining-world.fixture';
import { correctExpensePayment } from './expense-correction.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('FINAL R03 B02-EK-1 remaining and reserved require disposable TEST_DATABASE_URL');
const dbDescribe = url ? describe : describe.skip;

/**
 * FINAL R03 B02-EK-1 — masraf talebinin iki sayısı: KALAN ve DAĞITIMA AYRILAN. Sondaki blok K-EK-06: dosya özetinin toplamları.
 *
 * Kural değişmedi: ödeme, mahsup ve iade kesinleştirmesi yalnız ortak kalanla (`computeExpenseRemaining`) sınırlıdır; kesinleşmemiş
 * dağıtımın ayırdığı tutar ödemeyi engellemez. Değişen görünürlüktür: ayrılan tutar (`sumOpenReimbursementReservations`) kalanın
 * yanında her yerde aynı değerle okunur ve ayrılan kalanı aşınca "dağıtım kesinleştirilemez" bilgisi (`distributionBlocked`) doğar.
 *
 * Ölçülen katman: gerçek HTTP (masraf denetleyicisi) + gerçek ödeme / ters kayıt / görünüm + gerçek `ClientOffsetService` +
 * gerçek `DispositionPostingService` (öneri ve kesinleştirme) + tek kullanımlık PostgreSQL. Kimlik doğrulama test kimliğiyle, CPE
 * kararı "izinli" ikamesiyle değiştirilir; e-posta dağıtıcısı ikamedir. Bütün kayıtlar sentetiktir.
 */
dbDescribe('FINAL R03 B02-EK-1 — kalan ile dağıtıma ayrılan her yerde aynı iki sayıdır (HTTP + PostgreSQL)', () => {
  jest.setTimeout(180_000);
  const FLAG = 'OFFICE_EXPENSE_VIEW_SCOPE_ENABLED';
  const originalFlag = process.env[FLAG];
  let db: PrismaService;
  let app: INestApplication;
  let offsets: ClientOffsetService;
  let posting: DispositionPostingService;
  let approvals: OfficeApprovalService;
  let settlementRead: ClientSettlementReadService;
  let w: RemainingWorld;
  let requests: ExpenseRequestService;

  const call = (method: 'post' | 'get', path: string, body?: object) => {
    const req = http(app.getHttpServer())[method](`/expense-requests${path}`).set('x-test-user-id', w.adminId);
    return method === 'post' ? req.send(body ?? {}) : req;
  };
  let keySeq = 0;
  const pay = (amount: number | string) => call('post', `/${w.expenseRequestId}/payment`, {
    idempotencyKey: `synthetic-reserved-${++keySeq}-${w.suffix}`, amount: Number(amount), paymentDate: '2026-01-05T10:00:00.000Z', method: 'BANK_TRANSFER',
  });
  const reverseLastPayment = async () => {
    const payment = await db.expensePayment.findFirstOrThrow({ where: { expenseRequestId: w.expenseRequestId }, orderBy: { createdAt: 'desc' } });
    return correctExpensePayment(db, requests, { tenantId: w.tenantId, requestId: w.expenseRequestId, paymentId: payment.id, actorId: w.adminId });
  };
  const applyOffset = (amount: number) => offsets.createOffset(w.tenantId, w.adminId, offsetDto(w, amount, `reserved-${++keySeq}`) as never);
  const post = (dispositionId: string) => posting.post(w.tenantId, dispositionId, { userId: w.adminId });
  /** Gerçek öneri komutu: dağıtım onay bekler (DISTRIBUTION_RECOMMENDED), tutarı ayırır. */
  const recommend = async (amount: number) => {
    const { dispositionId, lines } = await seedHeldReimbursement(db, w, amount);
    const { approvalRequestId } = await posting.recommend(w.tenantId, dispositionId, { lines } as never, { userId: w.adminId });
    return { dispositionId, approvalRequestId };
  };

  interface Pair { remaining: string; reserved: string; blocked?: boolean }
  const ok = async (path: string) => { const res = await call('get', path); expect([path, res.status]).toEqual([path, 200]); return res.body; };
  const financePair = (finance: any): Pair => ({ remaining: finance.remaining, reserved: finance.reservedForDistribution, blocked: finance.distributionBlocked });
  /** Dosya satırı (finans kalemleri ve dosya üç görünümü) ile ödeme ekranı (tek talep üç görünümü). */
  const screens = async (): Promise<Pair[]> => {
    const items = await ok(`/case/${w.caseId}/finance-items`) as any[];
    const views = await ok(`/case/${w.caseId}/three-view`) as any[];
    const single = await ok(`/${w.expenseRequestId}/three-view`);
    expect([items.length, views.length]).toEqual([1, 1]);
    return [financePair(items[0]), financePair(views[0].finance), financePair(single.finance)];
  };
  const candidate = async () => (await ok(`/case/${w.caseId}/reimbursable?currency=TRY`) as any[]).find((row) => row.expenseRequestId === w.expenseRequestId) ?? null;
  const offsetRow = async () => (await offsets.getEligibility(w.tenantId, w.adminId, w.clientId, 'TRY')).eligibleExpenseRequests
    .find((row) => row.expenseRequestId === w.expenseRequestId) ?? null;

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
    const audit = new AuditService(db);
    settlementRead = new ClientSettlementReadService(db);
    requests = new ExpenseRequestService(db, new CaseBalanceService(db, writer), {} as never,
      { sendExpenseRequest: jest.fn() } as never, { dispatch: jest.fn().mockResolvedValue({ status: 'sent' }) } as never,
      { getOfficeIdentity: jest.fn().mockResolvedValue({ name: 'Synthetic Office' }) } as never, writer,
      undefined, new WorkScopePermissionService(db, audit), undefined, undefined, settlementRead);
    const module = await Test.createTestingModule({ controllers: [ExpenseRequestController], providers: [
      { provide: ExpenseRequestService, useValue: requests },
      { provide: ExpenseViewService, useValue: new ExpenseViewService(db, settlementRead) },
      { provide: ExpenseNotificationService, useValue: new ExpenseNotificationService(db, {} as never, {} as never, {} as never) },
      ...[ExpenseGateService, ExpenseCalculatorService].map((provide) => ({ provide, useValue: {} })),
    ] }).overrideGuard(AuthGuard('jwt')).useValue(new Identity())
      .overrideGuard(CpeRequiredGuard).useValue({ canActivate: () => true }).compile();
    app = module.createNestApplication();
    await app.listen(0, '127.0.0.1');
    offsets = new ClientOffsetService(db, audit, settlementRead);
    approvals = new OfficeApprovalService(db, audit, new OfficeApprovalDomainSyncService(undefined, undefined, audit));
    posting = new DispositionPostingService(db, approvals, settlementRead);
  });
  beforeEach(async () => {
    delete process.env[FLAG];
    w = await createRemainingWorld(db);
    await grantWorldFinance(db, w, w.adminId); await appointWorldFinanceAuthority(db, w);
    // Ödeme ters kaydı dosyaya bağlı avukat ister (K16 nesne kapsamı).
    const lawyer = await db.lawyer.findFirstOrThrow({ where: { tenantId: w.tenantId, userId: w.adminId } });
    await db.caseLawyer.create({ data: { caseId: w.caseId, lawyerId: lawyer.id } });
  });
  afterEach(async () => {
    await db.caseLawyer.deleteMany({ where: { caseId: w.caseId } });
    await cleanupRemainingWorld(db, w);
  });
  afterAll(async () => {
    if (originalFlag === undefined) delete process.env[FLAG]; else process.env[FLAG] = originalFlag;
    await app?.close();
    await db?.$disconnect();
  });

  /** [durum, kurulum, kalan, ayrılan, dağıtım takıldı mı] — toplam 1.000 */
  const STATES: Array<[string, () => Promise<unknown>, string, string, boolean]> = [
    ['dağıtım yok', async () => pay(200), '800.00', '0.00', false],
    ['onay bekleyen ve onaylanmış iki dağıtım birlikte ayırır', async () => { await pay(200); await recommend(100); await seedApprovedReimbursement(db, w, 300); }, '800.00', '400.00', false],
    ['kalanın tamamı ayrılmış', async () => seedApprovedReimbursement(db, w, 1000), '1000.00', '1000.00', false],
    ['ödeme kalanı ayrılanın altına düşürdü', async () => { await seedApprovedReimbursement(db, w, 300); await pay(800); }, '200.00', '300.00', true],
    ['talep tamamen ödendi', async () => { await seedApprovedReimbursement(db, w, 300); await pay(1000); }, '0.00', '300.00', true],
    ['mahsup kalanı ayrılanın altına düşürdü', async () => { await seedApprovedReimbursement(db, w, 300); await applyOffset(900); }, '100.00', '300.00', true],
    ['kesinleşen dağıtım artık ayrılan değildir', async () => post(await seedApprovedReimbursement(db, w, 300)), '700.00', '0.00', false],
  ];

  describe('aynı iki sayı: dosya satırı, ödeme ekranı, iade seçicisi, mahsup ve ödeme', () => {
    it.each(STATES)('%s', async (_label, arrange, remaining, reserved, blocked) => {
      await arrange();
      const before = await remainingFootprint(db, w);

      // Dosya satırı ve ödeme ekranı: üç okuma ucu birebir aynı ikiliyi ve aynı uyarıyı verir.
      expect(await screens()).toEqual(Array(3).fill({ remaining, reserved, blocked }));

      // İade seçicisi: aynı ikili + bağlanabilir tavan (kalan − ayrılan). Tavan bitmişse talep listede yoktur.
      const free = D(remaining).minus(reserved);
      const picked = await candidate();
      if (free.gt(0)) {
        expect([picked.commonRemaining, picked.reservedForDistribution, D(picked.remaining).toFixed(2)]).toEqual([remaining, reserved, free.toFixed(2)]);
      } else {
        expect(picked).toBeNull();
      }

      // Mahsup: üst sınır aynı kalandır (ayrılan düşülmez). Kalan bitmişse talep listede yoktur.
      const offset = await offsetRow();
      expect(offset && D(offset.unpaidAmount).toFixed(2)).toBe(D(remaining).gt(0) ? remaining : null);

      // Ödeme: kalanı aşan tutar reddedilir; ret aynı iki sayıyı söyler ve hiçbir satır yazmaz.
      const refused = await pay(D(remaining).plus('0.01').toFixed(2));
      expect([refused.status, refused.body.message]).toEqual([400,
        `Ödeme tutarı kalan tutarı aşıyor. Kalan: ${remaining} TRY${D(reserved).gt(0) ? ` (kesinleşmemiş dağıtıma ayrılan: ${reserved} TRY)` : ''}`]);
      expect(await remainingFootprint(db, w)).toEqual(before);
    });

    it('mahsup uygunluğu ayrılan tutarı da verir', async () => {
      await seedApprovedReimbursement(db, w, 300);
      expect(await offsetRow()).toMatchObject({ unpaidAmount: '1000', reservedForDistribution: '300.00' });
    });

    it('onay talebi geri çevrilen dağıtımın payı ayrılan olmaktan çıkar; dağıtım yeniden önerilebilir hâle döner', async () => {
      const { dispositionId, approvalRequestId } = await recommend(300);
      expect((await screens())[0]).toEqual({ remaining: '1000.00', reserved: '300.00', blocked: false });
      const reviewerId = await createWorldPartner(db, w, 'reviewer');
      await grantWorldFinance(db, w, reviewerId);
      await approvals.reject(approvalRequestId, reviewerId, 'Sentetik ret gerekçesi');
      expect((await db.collectionDisposition.findUniqueOrThrow({ where: { id: dispositionId } })).status).toBe('HELD_PENDING_DISTRIBUTION');
      expect((await screens())[0]).toEqual({ remaining: '1000.00', reserved: '0.00', blocked: false });
    });

    it('başka büronun dağıtımı bu talebin ayrılanına katılmaz', async () => {
      const approvedId = await seedApprovedReimbursement(db, w, 300);
      await db.collectionDisposition.update({ where: { id: approvedId }, data: { tenantId: w.foreignTenantId } });
      try {
        expect(await screens()).toEqual(Array(3).fill({ remaining: '1000.00', reserved: '0.00', blocked: false }));
        expect((await candidate()).reservedForDistribution).toBe('0.00');
      } finally {
        await db.collectionDisposition.update({ where: { id: approvedId }, data: { tenantId: w.tenantId } });
      }
    });

    it('iptal edilmiş talebe ayrılmış tutar (eski kayıt): dağıtım kesinleştirilemez diye işaretlenir', async () => {
      const dispositionId = await seedApprovedReimbursement(db, w, 300);
      await db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: { status: 'CANCELLED' } });
      expect(await screens()).toEqual(Array(3).fill({ remaining: '1000.00', reserved: '300.00', blocked: true }));
      await expect(post(dispositionId)).rejects.toMatchObject({ response: { code: 'EXPENSE_REIMBURSEMENT_CANCELLED' } });
    });
  });

  describe('ödeme serbest kalır; takılan dağıtım görünür olur', () => {
    it('ayrılan tutar ödemeyi engellemez; dağıtım takılır, ödeme ters çevrilince uyarı kalkar ve dağıtım kesinleşir', async () => {
      const dispositionId = await seedApprovedReimbursement(db, w, 300);
      expect((await pay(1000)).status).toBe(201);
      expect((await db.expenseRequest.findUniqueOrThrow({ where: { id: w.expenseRequestId } })).status).toBe('PAID');
      expect((await screens())[0]).toEqual({ remaining: '0.00', reserved: '300.00', blocked: true });

      const stuck = await remainingFootprint(db, w);
      await expect(post(dispositionId)).rejects.toMatchObject({ response: { code: 'EXPENSE_REIMBURSEMENT_EXCEEDS_REMAINING' } });
      expect(await remainingFootprint(db, w)).toEqual(stuck);

      expect((await reverseLastPayment()).status).toBe('COMPLETED');
      expect((await screens())[0]).toEqual({ remaining: '1000.00', reserved: '300.00', blocked: false });
      await post(dispositionId);
      expect((await screens())[0]).toEqual({ remaining: '700.00', reserved: '0.00', blocked: false });
    });
  });

  describe('fazla kapatma hiçbir sırada oluşmaz: 1.000 toplam üzerinde ödeme 600, mahsup 600, iade 600', () => {
    type Step = 'ödeme' | 'mahsup' | 'iade';
    const ORDERS: Array<[Step, Step, Step]> = [
      ['ödeme', 'mahsup', 'iade'], ['ödeme', 'iade', 'mahsup'], ['mahsup', 'ödeme', 'iade'],
      ['mahsup', 'iade', 'ödeme'], ['iade', 'ödeme', 'mahsup'], ['iade', 'mahsup', 'ödeme'],
    ];
    it.each(ORDERS)('%s → %s → %s: yalnız ilki yazılır, sonraki ikisi reddedilir', async (...order) => {
      const dispositionId = await seedApprovedReimbursement(db, w, 600);
      const accepted = async (step: Step) => {
        if (step === 'ödeme') return (await pay(600)).status === 201;
        return (step === 'mahsup' ? applyOffset(600) : post(dispositionId)).then(() => true, () => false);
      };
      const results: boolean[] = [];
      for (const step of order) results.push(await accepted(step));
      expect(results).toEqual([true, false, false]);
      const after = await remainingFootprint(db, w);
      const written = (step: Step, row: string) => (order[0] === step ? [row] : []);
      expect([after.payments, after.offsets, after.applications]).toEqual([written('ödeme', '600.00'), written('mahsup', 'APPLY:600.00'), written('iade', 'APPLY:600.00')]);
      // Kalan her sırada aynıdır; iade ilk değilse dağıtım kesinleşmemiş ve takılmıştır.
      const stuck = order[0] !== 'iade';
      expect((await screens())[0]).toEqual({ remaining: '400.00', reserved: stuck ? '600.00' : '0.00', blocked: stuck });
    });
  });

  describe('K-EK-06 — mahsuplu ve kısmi ödemeli dosyada bütün toplamlar aynı kalanı verir', () => {
    const summary = () => ok(`/case/${w.caseId}/summary?clientId=${w.clientId}&remainingCurrency=TRY`);
    /** Aynı dosyanın kalanını veren her yer: iki özet toplamı, açık para birimli kalan, satırlar, iade seçicisi, mahsup, müvekkil özeti. */
    const totals = async () => {
      const { totalPending, blockingUnpaid, expenseUnpaid } = await summary();
      const sum = (values: Array<string | number>) => values.reduce<ReturnType<typeof D>>((acc, value) => acc.plus(value), D(0)).toFixed(2);
      const rows = await ok(`/case/${w.caseId}/finance-items`) as any[];
      const reimbursable = await ok(`/case/${w.caseId}/reimbursable?currency=TRY`) as any[];
      const offsettable = (await offsets.getEligibility(w.tenantId, w.adminId, w.clientId, 'TRY')).eligibleExpenseRequests;
      const client = await settlementRead.getClientAccountingSummary(w.tenantId, w.clientId, 'TRY');
      return {
        totalPending: sum([totalPending]), blockingUnpaid: sum([blockingUnpaid]), expenseUnpaid: sum([expenseUnpaid]),
        rows: sum(rows.filter((row) => row.status !== 'CANCELLED').map((row) => row.remaining)), reimbursable: sum(reimbursable.map((row) => row.commonRemaining)),
        offsettable: sum(offsettable.map((row) => row.unpaidAmount)), client: sum([client.clientScoped.expenseUnpaid]),
      };
    };
    const same = (value: string) => ({ totalPending: value, blockingUnpaid: value, expenseUnpaid: value, rows: value, reimbursable: value, offsettable: value, client: value });
    const extra = (total: number, data: object = {}) => db.expenseRequest.create({ data: {
      tenantId: w.tenantId, caseId: w.caseId, clientId: w.clientId, createdById: w.adminId, totalAmount: D(total), currency: 'TRY',
      status: 'SENT', gateType: 'BLOCKING', expenseApprovalStatus: 'APPROVED', ...data,
    } as never });
    const makeNonBlocking = () => db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: { gateType: 'NON_BLOCKING' } });

    it('kısmi ödeme, mahsup ve iadeden sonra her toplam aynı adımda aynı kalana iner; ters kayıtla birlikte geri çıkar', async () => {
      await extra(300, { paidTotal: D(100), status: 'PARTIAL' }); // ikinci talep: kalan 200
      expect(await totals()).toEqual(same('1200.00'));
      expect((await pay(200)).status).toBe(201);
      expect(await totals()).toEqual(same('1000.00'));
      const { offsetId } = await applyOffset(250);
      expect(await totals()).toEqual(same('750.00'));
      await post(await seedApprovedReimbursement(db, w, 80));
      expect(await totals()).toEqual(same('670.00'));
      await offsets.reverseOffset(w.tenantId, w.adminId, offsetId, { idempotencyKey: `reserved-rev-${w.suffix}`, reason: 'Sentetik düzeltme gerekçesi' });
      expect(await totals()).toEqual(same('920.00'));
    });

    it('zorunlu olmayan talep yalnız bekleyen toplama girer; ödenmiş talep katkı vermez, iptal edilmiş talep sayılmaz; diğer alanlar değişmez', async () => {
      await makeNonBlocking();
      await extra(300);
      await extra(400, { status: 'PAID', paidTotal: D(400) });
      await extra(500, { status: 'CANCELLED' });
      await applyOffset(250);
      const { expenseUnpaid: _unpaid, expenseUnpaidCurrency: _currency, ...rest } = await summary();
      expect(rest).toEqual({ totalRequested: 1700, totalPaid: 400, totalPending: 1050, requestCount: 3, paidCount: 1, pendingCount: 2, blockingUnpaid: 300 });
    });

    it('kuruşlu tutarlar ondalık artığı taşımaz; talebin tamamı mahsupla kapanınca bekleyen 0 olur', async () => {
      await makeNonBlocking();
      const first = await extra(0.1); const second = await extra(0.2);
      expect(await summary()).toMatchObject({ totalPending: 1000.3, blockingUnpaid: 0.3 });
      await db.expenseRequest.deleteMany({ where: { id: { in: [first.id, second.id] } } });
      await applyOffset(1000);
      expect(await summary()).toMatchObject({ totalPending: 0, blockingUnpaid: 0, expenseUnpaid: '0', pendingCount: 1 });
    });
  });
});
