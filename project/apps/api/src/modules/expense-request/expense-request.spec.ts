import { InterestEngineService } from '@/modules/interest-engine/interest-engine.service';
import { fakeFinanceGrants } from '../../../test/finance-access';
import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { ExpenseRequestService, PaymentInput } from './expense-request.service';
import { ExpenseGateService, GateCheckResult } from './expense-gate.service';
import { ExpenseCalculatorService } from './expense-calculator.service';
import { PrismaService } from '@/prisma/prisma.service';
import { CaseBalanceService } from '@/modules/case-balance/case-balance.service';
import { AccountingJournalWriterService } from '@/modules/accounting-journal';
import { ClientSettlementReadService } from '@/modules/client-settlement/client-settlement-read.service';
import { NotificationDispatcherService } from '@/modules/client-notification/notification-dispatcher.service';
import { OfficeService } from '@/modules/office/office.service';
import { TariffService } from '@/modules/tariff/tariff.service';
import { Decimal } from '@prisma/client/runtime/library';
import { Prisma } from '@prisma/client';
import { stageExpenseRequestFingerprint } from './stage-expense-idempotency';
import { closableExpenseFollowupTasksWhere } from './expense-task-link';
import { lockKeys, withFakeFinance } from '../../../test/finance-access-tx';

// Dosya sırası kilidi gerçek veritabanı testindedir (task-case-order-f03-restricted-role); burada $executeRaw yalnız masraf seti kilidini sayar.
jest.mock('../../common/case-task-order', () => ({ lockCaseOrderForChange: jest.fn() }));

const CREATED_AT = new Date('2026-07-01T10:00:00.000Z');
const PAYMENT_CREATED_AT = new Date('2026-07-01T11:00:00.000Z');
const PAYMENT_DATE = new Date('2026-07-01T09:30:00.000Z');

const defaultJournalWriteResult = {
  ok: true,
  output: {
    status: 'CREATED',
    journalEntryId: 'journal-entry-1',
    idempotencyKey: 'journal-created-key',
    sourceVersion: 'journal-created-version',
    lineCount: 2,
  },
} as const;

const replayedJournalWriteResult = {
  ok: true,
  output: {
    status: 'REPLAYED',
    journalEntryId: 'journal-entry-replay',
    idempotencyKey: 'journal-replay-key',
    sourceVersion: 'journal-replay-version',
    lineCount: 2,
  },
} as const;

function recordedSourceVersion(expenseRequestId: string): string {
  return `${CREATED_AT.toISOString()}:${expenseRequestId}:RECORDED`;
}

function recordedPaymentSourceVersion(expensePaymentId: string, createdAt = PAYMENT_CREATED_AT): string {
  return `${createdAt.toISOString()}:${expensePaymentId}:RECORDED`;
}

// Mock data
const mockExpenseRequest = {
  id: 'exp-1',
  tenantId: 'tenant-1',
  caseId: 'case-1',
  clientId: 'client-1',
  stageCode: 'OPENING',
  gateType: 'BLOCKING',
  totalAmount: new Decimal(1500),
  currency: 'TRY',
  createdAt: CREATED_AT,
  paidTotal: new Decimal(0),
  status: 'PENDING',
};

const mockCase = {
  id: 'case-1',
  tenantId: 'tenant-1',
  clientId: 'client-1',
  caseType: 'ILAMSIZ',
  claimItems: [{ itemType: 'PRINCIPAL', amount: new Decimal(100000) }],
  client: { id: 'client-1', name: 'Test Client' },
};

// Mock services
const mockPrismaService: any = {
  expenseRequest: {
    findFirst: jest.fn(),
    findMany: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    count: jest.fn(),
  },
  expenseRequestItem: {
    create: jest.fn(),
  },
  expensePayment: {
    create: jest.fn(),
    findFirst: jest.fn(),
  },
  expenseAuditLog: {
    create: jest.fn(),
    findFirst: jest.fn(),
  },
  balanceLedger: { findUnique: jest.fn().mockResolvedValue(null) },
  // B02-EK-1: dağıtıma ayrılan tutar okuması; burada açık dağıtım yok (gerçek değerler: expense-remaining-reserved, PostgreSQL).
  collectionDispositionLine: { groupBy: jest.fn().mockResolvedValue([]) },
  // Dosyanın avans hesabı VAR. Hesapsız dosyada ilk ödeme: expense-first-payment-advance-account (gerçek PostgreSQL, K-EK-02).
  caseBalance: { findUnique: jest.fn().mockResolvedValue({ id: 'case-balance-1' }) },
  // F07 K5: avukatın karşıladığı talep ortak / yönetici yetkisi ister. Yetkisiz aktörler: expense-lawyer-paid-authority (gerçek PostgreSQL).
  user: {
    findFirst: jest.fn().mockResolvedValue({
      id: 'user-1', tenantId: 'tenant-1', role: 'USER', isActive: true, staffMember: null,
      lawyer: { tenantId: 'tenant-1', isActive: true, lawyerRank: 'PARTNER' },
    }),
  },
  case: {
    findFirst: jest.fn(),
  },
  client: {
    findFirst: jest.fn(),
  },
  // Soru 17 (B): user-1 yalnız client-1'in mali bilgisini görür.
  permissionGrant: fakeFinanceGrants({ tenantId: 'tenant-1', views: { 'user-1': ['client-1'] } }),
  caseClient: { findMany: jest.fn() },
  // F07 R03 PR-4: tam ödeme, talebe anahtarla bağlı açık takip görevlerini koşullu kapatır (bağlı görev yoksa 0 satır).
  taskHistoryEvent: { create: jest.fn() },
  task: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
  // Asıl alacak ve borçlu sayısı: paket önerisinin sunucudaki karşılığı bunlarla hesaplanır (peşin harç 500)
  due: { findMany: jest.fn().mockResolvedValue([]) },
  claimItem: { findMany: jest.fn().mockResolvedValue([{ itemType: 'PRINCIPAL', amount: new Decimal(100000) }]) },
  caseDebtor: { count: jest.fn().mockResolvedValue(1) },
  // Paket modu talebi: paket tanımı okunur (bulunamazsa istekteki resmî kalemler yine denetlenir)
  costPackage: {
    findFirst: jest.fn(),
  },
  $transaction: jest.fn((fn: any) => fn(mockPrismaService)),
  $executeRaw: jest.fn().mockResolvedValue(1), // pg_advisory_xact_lock (açılış seti eşzamanlılık kilidi)
  $queryRaw: jest.fn().mockResolvedValue([{ id: 'exp-1' }]),
};

// İzin yalnız bu testlerin aktörünün, bu testlerin müvekkili içindir; para yazan işlemin içinde yeniden okunur.
withFakeFinance(mockPrismaService, { tenantId: 'tenant-1', views: { 'user-1': ['client-1'] } }, [{ id: 'case-1', tenantId: 'tenant-1', clientId: 'client-1' }]);
const financeLock = 'finance-authority:tenant-1';
const BROKEN_SHARE_SQL = 'share.\"caseClientId\"'; // bağı silinmiş alacaklı payı okuması; bu testlerde yok

const mockCaseBalanceService = {
  credit: jest.fn(),
};

const mockInterestEngine = { previewCalculation: jest.fn() };

const mockJournalWriter = {
  write: jest.fn(),
};

const mockClientSettlementReadService = {
  computeExpenseRemaining: jest.fn((_prisma, _tenantId, _expenseRequestId, totalAmount, paidTotal) =>
    Promise.resolve(totalAmount.minus(paidTotal)),
  ),
};

// Faz 3.5: ödeme maili tetiği — best-effort dispatcher + office (mail finansal state'i etkilemez).
const mockDispatcher = {
  dispatch: jest.fn().mockResolvedValue({ status: 'sent' }),
};
const mockOffice = {
  getOfficeIdentity: jest.fn().mockResolvedValue({ name: 'Test Büro' }),
};

// ExpenseCalculatorService artık getActiveSharedTariff() çağırıp camelCase okuyor (fixedFees/rateFees/minAmount).
// Eski snake_case getActiveTariff mock'u eşleşmiyordu → camelCase getActiveSharedTariff eklendi.
const sharedTariff = {
  fixedFees: {
    application_fee: { amount: 738.50 },
    poa_copy_fee: { amount: 105.00 },
    bar_stamp_fee: { amount: 165.60 },
    file_expense: { amount: 50.00 },
  },
  rateFees: {
    ilamsiz_pesin_harc: { rate: 0.005 },
    kambiyo_pesin_harc: { rate: 0.005 },
  },
  postage: {
    NORMAL: { amount: 252.00 },
  },
  seizureFees: { haciz_harci: { amount: 1718.80 }, haciz_yolluk: { amount: 350.00 } },
};
const mockTariffService = {
  getActiveSharedTariff: jest.fn().mockReturnValue(sharedTariff),
  getTariff: jest.fn().mockReturnValue(sharedTariff),
};

// ExpenseRequestService yeni bağımlılık kazandı: ExpenseNotificationService (forwardRef, index [3]).
// Property testleri e-posta göndermeyi test etmiyor → stub (yalnız servisin çağırdığı sendExpenseRequest).
const mockExpenseNotificationService = {
  sendExpenseRequest: jest.fn().mockResolvedValue(undefined),
};

/** Paket sınamalarının önerileri (615,40 / 15) bu tarifenin tutarlarıdır: öneri sunucunun tarifesiyle aynı olmalıdır. */
const usePackageTariff = () => {
  beforeEach(() => mockTariffService.getActiveSharedTariff.mockReturnValue({
    ...sharedTariff,
    fixedFees: { ...sharedTariff.fixedFees, application_fee: { amount: 615.4 } },
    postage: { NORMAL: { amount: 15 } },
  }));
  afterEach(() => mockTariffService.getActiveSharedTariff.mockReturnValue(sharedTariff));
};

describe('ExpenseRequestService - Property Tests', () => {
  let service: ExpenseRequestService;
  let gateService: ExpenseGateService;

  beforeEach(async () => {
    jest.clearAllMocks();
    // Explicit canonical relationship fixture; legacy Case.clientId is not authority.
    mockPrismaService.caseClient.findMany.mockReset().mockResolvedValue([{ clientId: 'client-1', role: 'ALACAKLI', client: { tenantId: 'tenant-1', name: 'Test Client', displayName: null } }]);
    mockPrismaService.$queryRaw.mockReset().mockImplementation((strings: TemplateStringsArray) => {
      const sql = strings.join('?');
      if (sql.includes(BROKEN_SHARE_SQL)) return Promise.resolve([]);
      if (sql.includes('FROM "CaseClient"')) return Promise.resolve([{ clientId: 'client-1', role: 'ALACAKLI', tenantId: 'tenant-1', name: 'Test Client', displayName: null }]);
      return Promise.resolve([{ id: sql.includes('FROM "Case"') ? 'case-1' : 'exp-1' }]);
    });
    mockPrismaService.expenseRequest.findFirst.mockReset();
    mockJournalWriter.write.mockReset();
    mockJournalWriter.write.mockResolvedValue(defaultJournalWriteResult);
    mockPrismaService.expensePayment.create.mockResolvedValue({ id: 'pay-default', createdAt: PAYMENT_CREATED_AT });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ExpenseRequestService,
        ExpenseGateService,
        ExpenseCalculatorService,
        { provide: PrismaService, useValue: mockPrismaService },
        { provide: ClientSettlementReadService, useValue: mockClientSettlementReadService },
        { provide: CaseBalanceService, useValue: mockCaseBalanceService },
        { provide: InterestEngineService, useValue: mockInterestEngine },
        { provide: AccountingJournalWriterService, useValue: mockJournalWriter },
        { provide: TariffService, useValue: mockTariffService },
        { provide: ExpenseNotificationService, useValue: mockExpenseNotificationService },
        { provide: NotificationDispatcherService, useValue: mockDispatcher },
        { provide: OfficeService, useValue: mockOffice },
      ],
    }).compile();

    service = module.get<ExpenseRequestService>(ExpenseRequestService);
    gateService = module.get<ExpenseGateService>(ExpenseGateService);
  });

  function expectLastRecordedJournalDraft(sourceId: string, amount: string): void {
    const calls = mockJournalWriter.write.mock.calls;
    expect(calls.length).toBeGreaterThan(0);

    const [input, tx] = calls[calls.length - 1];
    const draft = input.draft;
    const sourceVersion = recordedSourceVersion(sourceId);

    expect(tx).toBe(mockPrismaService);
    expect(draft).toEqual(expect.objectContaining({
      tenantId: 'tenant-1',
      caseId: 'case-1',
      currency: 'TRY',
      entryType: 'EXPENSE_REQUEST_RECORDED',
      sourceType: 'EXPENSE_REQUEST',
      sourceAction: 'recorded',
      sourceId,
      sourceVersion,
      sourceOccurredAt: CREATED_AT.toISOString(),
      effectiveDate: '2026-07-01',
      postedById: 'user-1',
    }));
    expect(draft.idempotencyKey).toBe(
      `acct-journal:v1:tenant-1:EXPENSE_REQUEST:${sourceId}:recorded:${sourceVersion}`,
    );
    expect(draft.lines).toHaveLength(2);
    expect(draft.lines).toEqual(expect.arrayContaining([
      expect.objectContaining({
        accountCode: 'CLIENT_EXPENSE_RECEIVABLE',
        direction: 'DEBIT',
        amount,
        caseId: 'case-1',
        clientId: 'client-1',
        caseClientId: null,
        expenseRequestId: sourceId,
      }),
      expect.objectContaining({
        accountCode: 'FIRM_EXPENSE_REIMBURSEMENT',
        direction: 'CREDIT',
        amount,
        caseId: 'case-1',
        clientId: 'client-1',
        caseClientId: null,
        expenseRequestId: sourceId,
      }),
    ]));
  }

  function expectLastRecordedPaymentJournalDraft(expensePaymentId: string, amount: string, paymentDate = PAYMENT_DATE, createdAt = PAYMENT_CREATED_AT): void {
    const calls = mockJournalWriter.write.mock.calls;
    expect(calls.length).toBeGreaterThan(0);

    const [input, tx] = calls[calls.length - 1];
    const draft = input.draft;
    const sourceVersion = recordedPaymentSourceVersion(expensePaymentId, createdAt);

    expect(tx).toBe(mockPrismaService);
    expect(draft).toEqual(expect.objectContaining({
      tenantId: 'tenant-1',
      caseId: 'case-1',
      currency: 'TRY',
      entryType: 'EXPENSE_PAYMENT_RECORDED',
      sourceType: 'EXPENSE_PAYMENT',
      sourceAction: 'recorded',
      sourceId: expensePaymentId,
      sourceVersion,
      sourceOccurredAt: paymentDate.toISOString(),
      effectiveDate: paymentDate.toISOString().slice(0, 10),
      postedById: 'user-1',
    }));
    expect(draft.idempotencyKey).toBe(
      `acct-journal:v1:tenant-1:EXPENSE_PAYMENT:${expensePaymentId}:recorded:${sourceVersion}`,
    );
    expect(draft.lines).toHaveLength(2);
    expect(draft.lines).toEqual(expect.arrayContaining([
      expect.objectContaining({
        accountCode: 'CASH_CLEARING',
        direction: 'DEBIT',
        amount,
        caseId: 'case-1',
        clientId: 'client-1',
        caseClientId: null,
        expenseRequestId: 'exp-1',
        expensePaymentId,
      }),
      expect.objectContaining({
        accountCode: 'CLIENT_EXPENSE_RECEIVABLE',
        direction: 'CREDIT',
        amount,
        caseId: 'case-1',
        clientId: 'client-1',
        caseClientId: null,
        expenseRequestId: 'exp-1',
        expensePaymentId,
      }),
    ]));
  }

  describe('ExpenseRequest recorded journal wiring', () => {
    it('writes recorded journal inside manual create transaction', async () => {
      mockPrismaService.case.findFirst.mockResolvedValue(mockCase);
      mockPrismaService.client.findFirst.mockResolvedValue({ id: 'client-1' });
      mockPrismaService.expenseRequest.create.mockResolvedValue({
        ...mockExpenseRequest,
        id: 'manual-exp-1',
        totalAmount: new Decimal(250),
      });

      const result = await service.create('tenant-1', 'user-1', {
        caseId: 'case-1',
        clientId: 'client-1',
        items: [{ type: 'HARC', description: 'Filing harci', amount: 250 }],
      });

      expect(result.id).toBe('manual-exp-1');
      expect(mockPrismaService.$transaction).toHaveBeenCalledTimes(1);
      expectLastRecordedJournalDraft('manual-exp-1', '250');
    });

    it('writes recorded journal inside package create transaction', async () => {
      mockPrismaService.case.findFirst.mockResolvedValue(mockCase);
      mockPrismaService.client.findFirst.mockResolvedValue({ id: 'client-1' });
      mockPrismaService.expenseRequest.create.mockResolvedValue({
        ...mockExpenseRequest,
        id: 'package-exp-1',
        totalAmount: new Decimal(275),
      });

      // Büro paketinin kendi kalemi: öneri denetimi kalemi pakette arar
      mockPrismaService.costPackage.findFirst.mockResolvedValueOnce({ name: 'OPENING', items: [{ itemCode: 'FILING', label: 'Filing' }] });
      const result = await service.createFromPackage('tenant-1', 'user-1', {
        caseId: 'case-1',
        clientId: 'client-1',
        packageCode: 'OPENING',
        items: [
          { itemCode: 'FILING', label: 'Filing', suggestedAmount: 300, finalAmount: 275 },
        ],
      });

      expect(result.id).toBe('package-exp-1');
      expect(mockPrismaService.$transaction).toHaveBeenCalledTimes(1);
      expectLastRecordedJournalDraft('package-exp-1', '275');
    });

    describe('createFromPackage — kalem satırları ve gönderim ("Oluştur ve Gönder")', () => {
      usePackageTariff();
      beforeEach(() => {
        mockPrismaService.case.findFirst.mockResolvedValue(mockCase);
        mockPrismaService.client.findFirst.mockResolvedValue({ id: 'client-1' });
        mockPrismaService.costPackage.findFirst.mockResolvedValue(null);
        mockPrismaService.expenseRequest.create.mockResolvedValue({ ...mockExpenseRequest, id: 'package-exp-2', totalAmount: new Decimal(630.4) });
      });

      const packageItems = [
        { itemCode: 'BASVURMA_HARCI', label: 'Başvurma Harcı', suggestedAmount: 615.4, finalAmount: 615.4 },
        { itemCode: 'TEBLIGAT_GIDERI', label: 'Tebligat Gideri', suggestedAmount: 15, finalAmount: 12, wasOverridden: true },
      ];

      it('FINAL R03 F06R03-S9-169: paket talebi paket kodunu, önerilen toplamı ve kalem satırlarını yazar; toplam kalemlerinkidir', async () => {
        await service.createFromPackage('tenant-1', 'user-1', { caseId: 'case-1', clientId: 'client-1', packageCode: 'UYAP_PRE', items: packageItems } as never);

        const { data } = mockPrismaService.expenseRequest.create.mock.calls[0][0];
        expect({ code: data.packageCode, total: String(data.totalAmount), suggested: String(data.totalSuggested) }).toEqual({ code: 'UYAP_PRE', total: '627.4', suggested: '630.4' });
        expect(mockPrismaService.expenseRequestItem.create.mock.calls.slice(-2).map(([{ data: i }]: any) => [i.expenseRequestId, i.itemCode, String(i.suggestedAmount), String(i.finalAmount), i.wasOverridden])).toEqual([
          ['package-exp-2', 'BASVURMA_HARCI', '615.4', '615.4', false],
          ['package-exp-2', 'TEBLIGAT_GIDERI', '15', '12', true],
        ]);
      });

      it('sendEmail:true talebi "gönderildi" YAPMAZ ve e-posta göndermez (eski sahte işaretleme kaldırıldı)', async () => {
        // Eski kod (F06 R03 PR-3 ile kaldırılan) markAsSent → findOne ile talebi okuyup update çağırırdı: okunabilir PENDING talep hazırlanır ki geri dönüş testi DÜŞÜRSÜN
        mockPrismaService.expenseRequest.findFirst.mockResolvedValue({ ...mockExpenseRequest, id: 'package-exp-2', status: 'PENDING' });
        mockPrismaService.expenseRequest.update.mockResolvedValue({ ...mockExpenseRequest, id: 'package-exp-2', status: 'SENT', sentVia: 'EMAIL' });
        const result = await service.createFromPackage('tenant-1', 'user-1', {
          caseId: 'case-1',
          clientId: 'client-1',
          packageCode: 'UYAP_PRE',
          items: packageItems,
          sendEmail: true,
        } as never);

        expect(mockPrismaService.expenseRequest.update).not.toHaveBeenCalled();
        expect(mockExpenseNotificationService.sendExpenseRequest).not.toHaveBeenCalled();
        expect(result.status).toBe('PENDING');
        expect((result as any).sentVia).toBeUndefined();
      });
    });

    describe('sendExpenseEmailWithOutcome — pencerenin gönderim sonucu', () => {
      const lastAudit = (action: string, details: unknown) =>
        mockPrismaService.expenseRequest.findFirst.mockResolvedValue({ auditLogs: [{ action, details }] });

      it('başarı: sağlayıcı kabulü bildirilir, alıcıya teslim doğrulanmaz', async () => {
        mockExpenseNotificationService.sendExpenseRequest.mockResolvedValue({ success: true, notificationId: 'bildirim-1' });

        const result: any = await service.sendExpenseEmailWithOutcome('tenant-1', 'exp-1', 'user-1');

        expect(result).toMatchObject({ success: true, notificationId: 'bildirim-1', status: 'EMAIL_ACCEPTED', deliveryConfirmed: false });
        expect(result.message).toContain('Alıcıya teslim edildiği doğrulanmaz');
        expect(mockPrismaService.expenseRequest.findFirst).not.toHaveBeenCalled();
      });

      it.each([
        ['kapalı kapı: varsayılan hesap yok', { via: 'dispatcher', outcome: 'default-account-missing' }, 'PAYMENT_ACCOUNT_MISSING', true],
        ['kapalı kapı: IBAN yok', { via: 'dispatcher', outcome: 'iban-missing-fail-closed' }, 'PAYMENT_IBAN_MISSING', true],
        ['kalem satırı yok (eski paket talebi)', { via: 'dispatcher', outcome: 'items-missing' }, 'REQUEST_ITEMS_INVALID', false],
        ['kalem tutarı <= 0', { via: 'dispatcher', outcome: 'non-positive-amount' }, 'REQUEST_ITEMS_INVALID', false],
        ['müvekkil e-postası yok', { via: 'dispatcher', outcome: 'delivery-not-confirmed', reason: 'RECIPIENT_MISSING' }, 'RECIPIENT_MISSING', true],
        ['büro SMTP ayarı yok', { via: 'dispatcher', outcome: 'delivery-not-confirmed', reason: 'SMTP_NOT_CONFIGURED' }, 'SMTP_NOT_CONFIGURED', true],
        ['şablon yok', { via: 'dispatcher', outcome: 'delivery-not-confirmed', reason: 'TEMPLATE_MISSING' }, 'TEMPLATE_MISSING', true],
        ['sağlayıcı reddi', { via: 'dispatcher', outcome: 'delivery-not-confirmed', reason: 'DELIVERY_REJECTED' }, 'DELIVERY_REJECTED', true],
        ['zaman aşımı / belirsiz', { via: 'dispatcher', outcome: 'delivery-not-confirmed', reason: 'DELIVERY_UNCERTAIN' }, 'DELIVERY_UNCERTAIN', false],
        ['nedensiz eski kayıt', { via: 'dispatcher', outcome: 'delivery-not-confirmed' }, 'DELIVERY_NOT_CONFIRMED', false],
      ])('başarısızlık — %s → neden kodu + yeniden denenebilirlik', async (_title, details, reasonCode, retryable) => {
        mockExpenseNotificationService.sendExpenseRequest.mockResolvedValue({ success: false, reason: 'ham-kod' });
        lastAudit('EMAIL_FAILED', details);

        const result: any = await service.sendExpenseEmailWithOutcome('tenant-1', 'exp-1', 'user-1');

        expect(result).toMatchObject({ success: false, status: 'EMAIL_NOT_SENT', reasonCode, retryable, reason: 'ham-kod' });
        expect(typeof result.message).toBe('string');
        expect(result.message.length).toBeGreaterThan(10);
        expect(Array.isArray(result.requiredInfo)).toBe(true);
      });

      it('başarısızlık ama denetim kaydı okunamadı: tahmin edilmez, belirsiz (yeniden gönderilmez)', async () => {
        mockExpenseNotificationService.sendExpenseRequest.mockResolvedValue({ success: false });
        mockPrismaService.expenseRequest.findFirst.mockResolvedValue(null);

        const result: any = await service.sendExpenseEmailWithOutcome('tenant-1', 'exp-1', 'user-1');

        expect(result).toMatchObject({ success: false, reasonCode: 'DELIVERY_NOT_CONFIRMED', retryable: false });
      });

      it('talep bulunamazsa istisna aynen yayılır (başarı gibi sunulmaz)', async () => {
        mockExpenseNotificationService.sendExpenseRequest.mockRejectedValue(new NotFoundException('Masraf talebi bulunamadı'));

        await expect(service.sendExpenseEmailWithOutcome('tenant-1', 'yok', 'user-1')).rejects.toThrow('Masraf talebi bulunamadı');
      });
    });

    describe('createFromPackage — boş / eksik tutar reddi (eksik tutar 0 sayılmaz)', () => {
      usePackageTariff();
      const send = (items: unknown) =>
        service.createFromPackage('tenant-1', 'user-1', { caseId: 'case-1', clientId: 'client-1', packageCode: 'OPENING', items } as never);

      beforeEach(() => {
        mockPrismaService.case.findFirst.mockResolvedValue(mockCase);
        mockPrismaService.client.findFirst.mockResolvedValue({ id: 'client-1' });
        mockPrismaService.costPackage.findFirst.mockResolvedValue(null);
      });

      it.each([
        ['finalAmount null', [{ itemCode: 'PESIN_HARC', label: 'Peşin Harç', suggestedAmount: 100, finalAmount: null }]],
        ['finalAmount yok', [{ itemCode: 'PESIN_HARC', label: 'Peşin Harç' }]],
        ['finalAmount metin', [{ itemCode: 'PESIN_HARC', label: 'Peşin Harç', suggestedAmount: 100, finalAmount: '100' }]],
        ['finalAmount NaN', [{ itemCode: 'PESIN_HARC', label: 'Peşin Harç', suggestedAmount: 100, finalAmount: Number.NaN }]],
        ['kalemlerden biri tutarsız', [{ itemCode: 'A', label: 'A', suggestedAmount: 5, finalAmount: 5 }, { itemCode: 'B', label: 'B' }]],
      ])('%s → 400, hiçbir kayıt yazılmaz', async (_title, items) => {
        await expect(send(items)).rejects.toThrow('eksik tutar 0 sayılmaz');
        expect(mockPrismaService.$transaction).not.toHaveBeenCalled();
        expect(mockPrismaService.expenseRequest.create).not.toHaveBeenCalled();
      });

      it.each([[undefined], [null], [[]]])('kalem listesi boş ya da yok (%p) → 400, hiçbir kayıt yazılmaz', async (items) => {
        await expect(send(items)).rejects.toThrow('En az bir masraf kalemi zorunludur');
        expect(mockPrismaService.$transaction).not.toHaveBeenCalled();
      });

      it('AÇIKÇA girilmiş 0 bugünkü kuralla işlenir: kalem 0 yazılır, toplam diğer kalemlerinkidir (reddedilmez)', async () => {
        mockPrismaService.expenseRequest.create.mockResolvedValue({ ...mockExpenseRequest, id: 'package-exp-0', totalAmount: new Decimal(615.4) });

        const result = await send([
          { itemCode: 'BASVURMA_HARCI', label: 'Başvurma Harcı', suggestedAmount: 615.4, finalAmount: 615.4 },
          { itemCode: 'PESIN_HARC', label: 'Peşin Harç', suggestedAmount: 500, finalAmount: 0 },
        ]);

        expect(result.id).toBe('package-exp-0');
        expect(mockPrismaService.$transaction).toHaveBeenCalledTimes(1);
        expect(mockPrismaService.expenseRequest.create.mock.calls[0][0].data.totalAmount).toBe(615.4);
      });

      it('toplamı 0 olan talep bugün de (günlük doğrulaması) reddedilir — bu işte DEĞİŞMEDİ', async () => {
        mockPrismaService.expenseRequest.create.mockResolvedValue({ ...mockExpenseRequest, id: 'package-exp-z', totalAmount: new Decimal(0) });

        await expect(send([{ itemCode: 'PESIN_HARC', label: 'Peşin Harç', suggestedAmount: 500, finalAmount: 0 }])).rejects.toThrow('journal validation failed');
      });
    });

    it('writes recorded journal inside stage expense set transaction', async () => {
      mockPrismaService.case.findFirst.mockResolvedValue(mockCase);
      mockPrismaService.expenseRequest.create.mockResolvedValue({
        ...mockExpenseRequest,
        id: 'stage-exp-1',
        stageCode: 'SEIZURE',
        totalAmount: new Decimal(300),
      });

      const result = await service.createStageExpenseSet('case-1', 'SEIZURE', 'tenant-1', 'user-1');

      expect(result.id).toBe('stage-exp-1');
      expect(mockPrismaService.expenseRequestItem.create).toHaveBeenCalled();
      expectLastRecordedJournalDraft('stage-exp-1', '300');
    });

    it('fails closed and prevents post-create side effects when journal writer fails', async () => {
      mockPrismaService.case.findFirst.mockResolvedValue(mockCase);
      mockPrismaService.client.findFirst.mockResolvedValue({ id: 'client-1' });
      mockPrismaService.expenseRequest.create.mockResolvedValue({
        ...mockExpenseRequest,
        id: 'manual-exp-fail',
        totalAmount: new Decimal(250),
      });
      mockJournalWriter.write.mockResolvedValueOnce({
        ok: false,
        errors: [{ code: 'DB_WRITE_FAILED', message: 'journal write failed', path: null, details: {} }],
      });

      await expect(service.create('tenant-1', 'user-1', {
        caseId: 'case-1',
        clientId: 'client-1',
        items: [{ type: 'HARC', description: 'Filing harci', amount: 250 }],
        paidByLawyer: true,
      })).rejects.toThrow('ExpenseRequest journal write failed: DB_WRITE_FAILED');

      expect(mockCaseBalanceService.credit).not.toHaveBeenCalled();
    });

    it('accepts writer replay with deterministic idempotency key', async () => {
      mockPrismaService.case.findFirst.mockResolvedValue(mockCase);
      mockPrismaService.client.findFirst.mockResolvedValue({ id: 'client-1' });
      mockPrismaService.expenseRequest.create.mockResolvedValue({
        ...mockExpenseRequest,
        id: 'manual-exp-replay',
        totalAmount: new Decimal(250),
      });
      mockJournalWriter.write.mockResolvedValueOnce(replayedJournalWriteResult);

      const result = await service.create('tenant-1', 'user-1', {
        caseId: 'case-1',
        clientId: 'client-1',
        items: [{ type: 'HARC', description: 'Filing harci', amount: 250 }],
      });

      expect(result.id).toBe('manual-exp-replay');
      expectLastRecordedJournalDraft('manual-exp-replay', '250');
    });
  });
  describe('Property 1: Case Creation Triggers Expense Set', () => {
    /**
     * Property: For any Case that transitions from DRAFT to CREATED status,
     * the system should automatically create an ExpenseRequest with 6 items.
     */
    it('should create expense set with 6 items when case is created', async () => {
      mockPrismaService.case.findFirst.mockResolvedValue(mockCase);
      mockPrismaService.expenseRequest.findFirst.mockResolvedValue(null);
      mockPrismaService.expenseRequest.create.mockResolvedValue({
        ...mockExpenseRequest,
        id: 'new-exp-1',
      });

      const result = await service.createOpeningExpenseSet('case-1', 'tenant-1', 'user-1');

      expect(result).toBeDefined();
      expect(mockPrismaService.expenseRequest.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            stageCode: 'OPENING',
            gateType: 'BLOCKING',
          }),
        })
      );
      // 6 items should be created
      expect(mockPrismaService.expenseRequestItem.create).toHaveBeenCalledTimes(6);
      expectLastRecordedJournalDraft('new-exp-1', '1500');
    });

    // S42: harç ve gider yalnız tarifeden; tutar koddan tamamlanmaz
    describe('tarife', () => {
      const principalCase = (extra: object) => ({
        ...mockCase, currency: 'TRY', dues: [], debtors: [{ id: 'd1' }, { id: 'd2' }], claimItems: [{ itemType: 'PRINCIPAL', amount: new Decimal(777.43), currency: 'TRY' }], ...extra,
      });
      const written = () => mockPrismaService.expenseRequestItem.create.mock.calls.map(([args]: any) => [args.data.itemCode, args.data.suggestedAmount]);
      beforeEach(() => {
        mockPrismaService.expenseRequest.findFirst.mockResolvedValue(null);
        mockPrismaService.expenseRequest.create.mockResolvedValue({ ...mockExpenseRequest, id: 'tarife-1' });
      });

      it('altı kalem tarifeden; asgari peşin harç yok, tebligat borçlu başına', async () => {
        mockPrismaService.case.findFirst.mockResolvedValue(principalCase({}));
        await service.createOpeningExpenseSet('case-1', 'tenant-1', 'user-1');
        expect(written()).toEqual([['BASVURMA_HARCI', 738.5], ['PESIN_HARC', 3.89], ['VEKALET_HARCI', 105], ['TEBLIGAT_GIDERI', 504], ['DOSYA_GIDERI', 50], ['VEKALET_PULU', 165.6]]);
        expect(mockPrismaService.expenseRequest.create.mock.calls[0][0].data.totalAmount).toBe(1566.99);
      });

      it('ilama dayanan takipte peşin harç kalemi yazılmaz', async () => {
        mockPrismaService.case.findFirst.mockResolvedValue(principalCase({ proceedingType: 'JUDGMENT_ENFORCEMENT' }));
        await service.createOpeningExpenseSet('case-1', 'tenant-1', 'user-1');
        expect(written().map(([code]: string[]) => code)).toEqual(['BASVURMA_HARCI', 'VEKALET_HARCI', 'TEBLIGAT_GIDERI', 'DOSYA_GIDERI', 'VEKALET_PULU']);
      });

      it('takip yılının tarifesi kayıtlı değilse 409 TARIFF_ITEM_MISSING; hiçbir kayıt yazılmaz', async () => {
        mockTariffService.getTariff.mockReturnValueOnce(null);
        mockPrismaService.case.findFirst.mockResolvedValue(principalCase({ caseDate: new Date('2019-03-04T00:00:00.000Z') }));
        const error = await service.createOpeningExpenseSet('case-1', 'tenant-1', 'user-1').catch((caught) => caught);
        expect([error.getStatus(), error.getResponse().code]).toEqual([409, 'TARIFF_ITEM_MISSING']);
        expect(error.message).toContain('2019 yılı');
        expect(mockTariffService.getTariff).toHaveBeenCalledWith(2019);
        expect(mockPrismaService.expenseRequest.create).not.toHaveBeenCalled();
      });
    });

    // Owner 25.12.2026: sabit %40 / %24 kaldırıldı; oran hesap motorunun kaynağından, oran yoksa talep oluşmaz.
    describe('takip öncesi faiz', () => {
      const overdue = (type: string) => ({
        ...mockCase, type, currency: 'TRY', claimItems: [], caseDate: new Date('2026-08-10T00:00:00.000Z'),
        dues: [{ type: 'PRINCIPAL', amount: new Decimal(100000), currency: 'TRY', dueDate: new Date('2026-07-01T00:00:00.000Z') }],
      });

      // S25: çek tazminatı ve komisyon matraha yalnız kayıtlı kalemden girer
      const kayitli = [{ itemType: 'CHECK_PENALTY', demandedAmount: 10000, currency: 'TRY' }, { itemType: 'EXPENSE', demandedAmount: 300, currency: 'TRY', commissionBasis: 'KAMBIYO_SENEDI' }];
      it.each([['GENERAL_EXECUTION', 'LEGAL_3095', 0, []], ['CHECK', 'COMMERCIAL_AVANS_3095_2_2', 0, []], ['CHECK', 'COMMERCIAL_AVANS_3095_2_2', 10300, kayitli], ['BOND', 'COMMERCIAL_AVANS_3095_2_2', 0, []]] as Array<[string, string, number, object[]]>)(
        '%s dosyasında %s oranı kiracının tablosundan istenir; peşin harç o faizle ve kayıtlı %d TL tazminat / komisyonla hesaplanır',
        async (type, interestType, ek, kayitlar) => {
          // Kambiyo dosyasında tür açıkça seçilmiştir; seçilmemişse aşağıdaki sınamadaki gibi durulur (K-09)
          mockPrismaService.case.findFirst.mockResolvedValue({ ...overdue(type), ...(type === 'GENERAL_EXECUTION' ? {} : { interestType: 'TICARI' }) });
          mockPrismaService.claimItem = { findMany: jest.fn(async ({ where }: any) => (where.itemType?.in?.includes('CHECK_PENALTY') ? kayitlar : [])) };
          mockPrismaService.expenseRequest.findFirst.mockResolvedValue(null);
          mockPrismaService.expenseRequest.create.mockResolvedValue({ ...mockExpenseRequest, id: 'faiz-1' });
          mockInterestEngine.previewCalculation.mockResolvedValue({ success: true, data: { estimatedInterest: 2822 } });

          await service.createOpeningExpenseSet('case-1', 'tenant-1', 'user-1');

          expect(mockInterestEngine.previewCalculation).toHaveBeenCalledWith({
            tenantId: 'tenant-1', principalAmount: 100000, interestType,
            startDate: '2026-07-01T00:00:00.000Z', endDate: '2026-08-10T00:00:00.000Z',
          });
          const base = 100000 + ek;
          const pesin = mockPrismaService.expenseRequestItem.create.mock.calls.map(([args]: any) => args.data).find((item: any) => /Peşin/.test(item.label));
          expect(Number(pesin.suggestedAmount)).toBeCloseTo((base + 2822) * 0.005, 2);
        },
      );

      it.each(['CHECK', 'BOND'])('%s dosyasında faiz türü seçilmemişse oran tahmin edilmez; hiçbir kayıt yazılmaz', async (type) => {
        mockPrismaService.case.findFirst.mockResolvedValue(overdue(type));
        mockPrismaService.claimItem = { findMany: jest.fn().mockResolvedValue([]) };
        mockPrismaService.expenseRequest.findFirst.mockResolvedValue(null);

        const error = await service.createOpeningExpenseSet('case-1', 'tenant-1', 'user-1').catch((caught) => caught);

        expect(error.getStatus()).toBe(409);
        expect(error.getResponse()).toMatchObject({ code: 'INTEREST_RATE_UNAVAILABLE', reason: 'INTEREST_UNRESOLVED' });
        expect(mockPrismaService.$transaction).not.toHaveBeenCalled();
      });

      describe('kalemin faiz ayarı takip belgesiyle aynı çözülür', () => {
        const period = { startDate: '2026-07-01T00:00:00.000Z', endDate: '2026-08-10T00:00:00.000Z' };
        /** Due satırları ve her birine bağlı (onaylı) asıl alacak kalemi. */
        const linked = (rows: Array<{ amount: number } & Record<string, unknown>>, extra: Record<string, unknown> = {}) => {
          const claimItems = rows.map(({ amount, ...interest }, i) => ({
            id: `kalem-${i}`, itemType: 'PRINCIPAL', status: 'ACTIVE', currency: 'TRY', amount: new Decimal(amount), demandedAmount: new Decimal(amount),
            metadata: { dueSync: { sourceDueId: `due-${i}` } }, ...interest,
          }));
          const dues = rows.map(({ amount }, i) => ({ id: `due-${i}`, type: 'PRINCIPAL', amount: new Decimal(amount), currency: 'TRY', dueDate: new Date(period.startDate) }));
          return { ...overdue('GENERAL_EXECUTION'), claimItems, dues, ...extra };
        };
        const open = async (caseRow: any) => {
          mockPrismaService.case.findFirst.mockResolvedValue(caseRow);
          mockPrismaService.claimItem = { findMany: jest.fn().mockResolvedValue(caseRow.claimItems) };
          mockPrismaService.expenseRequest.findFirst.mockResolvedValue(null);
          mockPrismaService.expenseRequest.create.mockResolvedValue({ ...mockExpenseRequest, id: 'faiz-2' });
          mockInterestEngine.previewCalculation.mockResolvedValue({ success: true, data: { estimatedInterest: 1000 } });
          await service.createOpeningExpenseSet('case-1', 'tenant-1', 'user-1');
          const pesin = mockPrismaService.expenseRequestItem.create.mock.calls.map(([args]: any) => args.data).find((item: any) => /Peşin/.test(item.label));
          return { calls: mockInterestEngine.previewCalculation.mock.calls.map(([args]: any) => args), pesin: Number(pesin.suggestedAmount) };
        };

        it('faiz istenmeyen alacakta oran aranmaz; matraha faiz eklenmez', async () => {
          const { calls, pesin } = await open(linked([{ amount: 100000, interestAccrualStatus: 'NO_INTEREST' }]));
          expect(calls).toEqual([]);
          expect(pesin).toBeCloseTo(500, 2);
        });

        it('sözleşme faizinde kalemde yazılı oran kullanılır', async () => {
          const { calls, pesin } = await open(linked([{ amount: 100000, interestTypeCode: 'CONTRACTUAL', interestRate: new Decimal(36.5) }]));
          expect(calls).toEqual([{ tenantId: 'tenant-1', principalAmount: 100000, interestType: 'CONTRACTUAL', fixedRate: 36.5, ...period }]);
          expect(pesin).toBeCloseTo(505, 2);
        });

        it('türleri farklı iki asıl alacak kendi oranıyla hesaplanır; aynı türdekiler tek istekte toplanır', async () => {
          const { calls, pesin } = await open(linked([
            { amount: 60000, interestTypeCode: 'CONTRACTUAL', interestRate: new Decimal(36.5) },
            { amount: 30000, interestType: 'YASAL', interestTypeCode: 'LEGAL_3095' },
            { amount: 10000, interestType: 'YASAL', interestTypeCode: 'LEGAL_3095' },
          ]));
          expect(calls).toEqual([
            { tenantId: 'tenant-1', principalAmount: 60000, interestType: 'CONTRACTUAL', fixedRate: 36.5, ...period },
            { tenantId: 'tenant-1', principalAmount: 40000, interestType: 'LEGAL_3095', ...period },
          ]);
          expect(pesin).toBeCloseTo(510, 2);
        });

        it('kalem tür taşımıyorsa dosyada seçilmiş tür geçerlidir', async () => {
          const { calls } = await open(linked([{ amount: 100000 }], { interestType: 'TICARI' }));
          expect(calls.map((c: any) => c.interestType)).toEqual(['COMMERCIAL_AVANS_3095_2_2']);
        });

        // 36.500 TL, 15.01 → 15.08.2026: belge ve motor işlemiş faiz kalemindeki %60'ı uygular (12.720 TL), yasal orana düşmez
        const interestRow = { interestType: null, interestTypeCode: 'CONTRACTUAL', interestRate: new Decimal(60), currency: 'TRY' };
        const contractual = [{ tenantId: 'tenant-1', principalAmount: 36500, interestType: 'CONTRACTUAL', fixedRate: 60, ...period }];

        it('faiz ayarı işlemiş faiz kaleminde yazılıysa o oran kullanılır; faiz kalemi matraha asıl alacak gibi girmez', async () => {
          const row = linked([{ amount: 36500 }]);
          const interest = { id: 'faiz-kalemi', itemType: 'INTEREST', status: 'ACTIVE', amount: new Decimal(500), demandedAmount: new Decimal(500), metadata: null, ...interestRow };
          const { calls, pesin } = await open({ ...row, claimItems: [...row.claimItems, interest] });
          expect(calls).toEqual(contractual);
          expect(pesin).toBeCloseTo((36500 + 1000) * 0.005, 2);
        });

        it('kalem kaydı olmayan eski dosyada işlemiş faiz Due satırının ayarı kullanılır', async () => {
          const row = linked([{ amount: 36500 }]);
          const interest = { id: 'faiz-due', type: 'INTEREST', amount: new Decimal(500), dueDate: new Date(period.startDate), ...interestRow };
          const { calls, pesin } = await open({ ...row, claimItems: [], dues: [...row.dues, interest] });
          expect(calls).toEqual(contractual);
          expect(pesin).toBeCloseTo((36500 + 1000) * 0.005, 2);
        });

        it('kalem kaydı olmayan eski dosyada Due satırındaki sözleşme oranı kullanılır', async () => {
          const row = linked([{ amount: 100000 }]);
          const { calls } = await open({ ...row, claimItems: [], dues: [{ ...row.dues[0], interestType: 'OZEL', interestRate: new Decimal(36.5) }] });
          expect(calls).toEqual([{ tenantId: 'tenant-1', principalAmount: 100000, interestType: 'CONTRACTUAL', fixedRate: 36.5, ...period }]);
        });

        it('desteklenmeyen türde hiçbir kayıt yazılmaz; ileti nedeni söyler', async () => {
          const error = await open(linked([{ amount: 100000, interestType: 'YOKSUN' }])).catch((caught) => caught);
          expect(error.getStatus()).toBe(409);
          expect(error.getResponse()).toMatchObject({ code: 'INTEREST_RATE_UNAVAILABLE', reason: 'UNSUPPORTED_INTEREST_TYPE', message: expect.stringContaining('YOKSUN') });
          expect(mockPrismaService.$transaction).not.toHaveBeenCalled();
        });
      });

      it('oran yoksa hiçbir kayıt yazılmaz; ileti nedeni söyler', async () => {
        mockPrismaService.case.findFirst.mockResolvedValue(overdue('GENERAL_EXECUTION'));
        mockPrismaService.claimItem = { findMany: jest.fn().mockResolvedValue([]) };
        mockPrismaService.expenseRequest.findFirst.mockResolvedValue(null);
        mockInterestEngine.previewCalculation.mockResolvedValue({ success: false, error: { code: 'RATE_NOT_FOUND', message: 'oran yok' } });

        const error = await service.createOpeningExpenseSet('case-1', 'tenant-1', 'user-1').catch((caught) => caught);

        expect(error.getStatus()).toBe(409);
        expect(error.getResponse()).toEqual({ code: 'INTEREST_RATE_UNAVAILABLE', reason: 'RATE_NOT_FOUND', message: 'Açılış masraf talebi oluşturulmadı: oran yok' });
        expect(mockPrismaService.$transaction).not.toHaveBeenCalled();
      });
    });

    it('should throw error if expense set already exists for OPENING stage', async () => {
      mockPrismaService.case.findFirst.mockResolvedValue(mockCase);
      mockPrismaService.expenseRequest.findFirst.mockResolvedValue(mockExpenseRequest);

      await expect(
        service.createOpeningExpenseSet('case-1', 'tenant-1', 'user-1')
      ).rejects.toThrow('Bu takip için açılış masrafları zaten oluşturulmuş');
    });

    it('should reject when no canonical creditor exists', async () => {
      mockPrismaService.case.findFirst.mockResolvedValue({ ...mockCase, clientId: null });
      mockPrismaService.expenseRequest.findFirst.mockResolvedValue(null);
      mockPrismaService.$queryRaw.mockImplementation((strings: TemplateStringsArray) => Promise.resolve(/FROM "CaseClient"/.test(strings.join('?')) ? [] : [{ id: 'case-1' }]));

      await expect(
        service.createOpeningExpenseSet('case-1', 'tenant-1', 'user-1')
      ).rejects.toThrow('Dosyaya bağlı uygun alacaklı bulunamadı');
    });

    it.each([
      ['dosya USD', { currency: 'USD', claimItems: [{ itemType: 'PRINCIPAL', amount: new Decimal(100000), currency: 'USD' }] }, ['USD']],
      ['dosya TRY, anapara kalemi USD', { currency: 'TRY', dues: [{ type: 'PRINCIPAL', amount: new Decimal(100000), currency: 'USD' }] }, ['TRY', 'USD']],
      ['dosya USD, anapara kalemi TRY damgalı', { currency: 'USD', dues: [{ type: 'PRINCIPAL', amount: new Decimal(100000), currency: 'TRY' }] }, ['TRY', 'USD']],
    ])('peşin harç matrahı TL değilse (%s) hiçbir kayıt yazmadan gerekçesiyle reddeder', async (_title, caseOverride, basisCurrencies) => {
      mockPrismaService.case.findFirst.mockResolvedValue({ ...mockCase, ...caseOverride });
      mockPrismaService.expenseRequest.findFirst.mockResolvedValue(null);

      const error = await service.createOpeningExpenseSet('case-1', 'tenant-1', 'user-1').catch((caught) => caught);

      expect(error?.getStatus?.()).toBe(409);
      expect(error.getResponse()).toEqual({
        code: 'OPENING_EXPENSE_FX_BASIS_POLICY_MISSING',
        message: expect.stringContaining('Açılış masraf talebi otomatik oluşturulmadı'),
        requiredInfo: ['Peşin harç tutarı (TL)'],
        notCalculableItems: [{ itemCode: 'PESIN_HARC', label: 'Peşin Harç' }],
        caseCurrency: caseOverride.currency,
        basisCurrencies,
        tariffCurrency: 'TRY',
      });
      expect(mockPrismaService.$transaction).not.toHaveBeenCalled();
      expect(mockPrismaService.expenseRequest.create).not.toHaveBeenCalled();
      expect(mockPrismaService.expenseRequestItem.create).not.toHaveBeenCalled();
      expect(mockPrismaService.expenseAuditLog.create).not.toHaveBeenCalled();
      expect(mockJournalWriter.write).not.toHaveBeenCalled();
    });

    it('dövizli dosyada ÖNCEDEN oluşmuş açılış talebi varsa eski kural geçerlidir ("zaten oluşturulmuş"); kayıt değiştirilmez', async () => {
      mockPrismaService.case.findFirst.mockResolvedValue({ ...mockCase, currency: 'USD' });
      mockPrismaService.expenseRequest.findFirst.mockResolvedValue(mockExpenseRequest);

      await expect(
        service.createOpeningExpenseSet('case-1', 'tenant-1', 'user-1')
      ).rejects.toThrow('Bu takip için açılış masrafları zaten oluşturulmuş');
      expect(mockPrismaService.expenseRequest.update).not.toHaveBeenCalled();
      expect(mockPrismaService.$transaction).not.toHaveBeenCalled();
    });
  });

  describe('Açılış masraf seti — eşzamanlılık kilidi', () => {
    it('yazma dosya bazında kilitlenir; "zaten oluşturulmuş" kuralı kilit altında yeniden denetlenir, sonra yazılır', async () => {
      mockPrismaService.case.findFirst.mockResolvedValue(mockCase);
      mockPrismaService.expenseRequest.findFirst.mockResolvedValue(null);
      mockPrismaService.expenseRequest.create.mockResolvedValue({ ...mockExpenseRequest, id: 'locked-exp-1' });

      await service.createOpeningExpenseSet('case-1', 'tenant-1', 'user-1');

      // Kilit: işlem (transaction) istemcisi üzerinde, önce mali izin, sonra dosyaya özgü anahtar; ikisi de tam bir kez
      expect(lockKeys(mockPrismaService)).toEqual([financeLock, 'expense-request-opening-set:tenant-1:case-1']);
      const [strings, lockKey] = mockPrismaService.$executeRaw.mock.calls[1];
      expect(strings.join('?')).toBe('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))');
      expect(lockKey).toBe('expense-request-opening-set:tenant-1:case-1');
      // Sıra: işlem dışı ön denetim → kilit → kilit altında yeniden denetim → yazma
      const where = { caseId: 'case-1', tenantId: 'tenant-1', stageCode: 'OPENING', status: { not: 'CANCELLED' } };
      expect(mockPrismaService.expenseRequest.findFirst.mock.calls.map(([args]: [any]) => args.where)).toEqual([where, where]);
      const [preCheckOrder, reCheckOrder] = mockPrismaService.expenseRequest.findFirst.mock.invocationCallOrder;
      const lockOrder = mockPrismaService.$executeRaw.mock.invocationCallOrder[1];
      const createOrder = mockPrismaService.expenseRequest.create.mock.invocationCallOrder[0];
      expect(preCheckOrder).toBeLessThan(lockOrder);
      expect(lockOrder).toBeLessThan(reCheckOrder);
      expect(reCheckOrder).toBeLessThan(createOrder);
    });

    it('kilit beklenirken başka istek talebi yazmışsa: "zaten oluşturulmuş" — ikinci talep, kalem ve günlük kaydı yazılmaz', async () => {
      mockPrismaService.case.findFirst.mockResolvedValue(mockCase);
      mockPrismaService.expenseRequest.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'exp-concurrent' });

      await expect(service.createOpeningExpenseSet('case-1', 'tenant-1', 'user-1')).rejects.toThrow(
        'Bu takip için açılış masrafları zaten oluşturulmuş',
      );

      expect(lockKeys(mockPrismaService)).toEqual([financeLock, 'expense-request-opening-set:tenant-1:case-1']);
      expect(mockPrismaService.expenseRequest.findFirst).toHaveBeenCalledTimes(2);
      expect(mockPrismaService.expenseRequest.create).not.toHaveBeenCalled();
      expect(mockPrismaService.expenseRequestItem.create).not.toHaveBeenCalled();
      expect(mockPrismaService.expenseAuditLog.create).not.toHaveBeenCalled();
      expect(mockJournalWriter.write).not.toHaveBeenCalled();
    });
  });

  describe('Aşama masraf seti — oranlı kalem matrahı ve açılış yönlendirmesi', () => {
    const usdCase = { ...mockCase, currency: 'USD', claimItems: [{ itemType: 'PRINCIPAL', amount: new Decimal(100000), currency: 'USD' }] };
    const mixedCase = {
      ...mockCase,
      currency: 'USD',
      claimItems: [
        { itemType: 'PRINCIPAL', amount: new Decimal(100000), currency: 'USD' },
        { itemType: 'PRINCIPAL', amount: new Decimal(25000), currency: 'TRY' },
      ],
    };
    const legacyCase = { ...mockCase, currency: 'USD', claimItems: [{ itemType: 'PRINCIPAL', amount: new Decimal(100000), currency: 'TRY' }] };

    const expectNothingWritten = () => {
      expect(mockPrismaService.expenseRequest.create).not.toHaveBeenCalled();
      expect(mockPrismaService.expenseRequestItem.create).not.toHaveBeenCalled();
      expect(mockPrismaService.expenseAuditLog.create).not.toHaveBeenCalled();
      expect(mockJournalWriter.write).not.toHaveBeenCalled();
    };

    it.each([
      ['SEIZURE', 'dosya USD', usdCase, ['USD'], { itemCode: 'HACIZ_HARCI', label: 'Haciz Harcı' }],
      ['SALE', 'dosya USD', usdCase, ['USD'], { itemCode: 'SATIS_HARCI', label: 'Satış Harcı' }],
      ['SEIZURE', 'dosya USD + TRY anapara kalemi', mixedCase, ['TRY', 'USD'], { itemCode: 'HACIZ_HARCI', label: 'Haciz Harcı' }],
      ['SALE', 'dosya USD, anapara kalemi TRY damgalı', legacyCase, ['TRY', 'USD'], { itemCode: 'SATIS_HARCI', label: 'Satış Harcı' }],
    ])('%s seti, %s: oranlı kalemin matrahı TL değil → hiçbir kayıt yazmadan gerekçesiyle reddeder', async (stageCode, _title, caseRow, basisCurrencies, item) => {
      mockPrismaService.case.findFirst.mockResolvedValue(caseRow);

      const error = await service.createStageExpenseSet('case-1', stageCode, 'tenant-1', 'user-1').catch((caught) => caught);

      expect(error?.getStatus?.()).toBe(409);
      expect(error.getResponse()).toEqual({
        code: 'STAGE_EXPENSE_FX_BASIS_POLICY_MISSING',
        message: expect.stringContaining('talebi otomatik oluşturulmadı'),
        stageCode,
        requiredInfo: [`${item.label} tutarı (TL)`],
        notCalculableItems: [item],
        caseCurrency: 'USD',
        basisCurrencies,
        tariffCurrency: 'TRY',
      });
      expectNothingWritten();
    });

    it('TL dosya: haciz harcı maktudur, alacak tutarına bağlı değildir (S42)', async () => {
      mockPrismaService.case.findFirst.mockResolvedValue({ ...mockCase, currency: 'TRY', claimItems: [{ itemType: 'PRINCIPAL', amount: new Decimal(100000), currency: 'TRY' }] });
      mockPrismaService.expenseRequest.create.mockResolvedValue({ ...mockExpenseRequest, id: 'stage-try-1', stageCode: 'SEIZURE', totalAmount: new Decimal(2068.80) });

      const result = await service.createStageExpenseSet('case-1', 'SEIZURE', 'tenant-1', 'user-1');

      expect(result.id).toBe('stage-try-1');
      expect(mockPrismaService.expenseRequest.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ stageCode: 'SEIZURE', packageCode: 'SEIZURE', gateType: 'BLOCKING', status: 'PENDING', totalSuggested: 2068.8, totalAmount: 2068.8 }),
        }),
      );
      expect(mockPrismaService.expenseRequestItem.create.mock.calls.map(([args]: [any]) => [args.data.itemCode, args.data.finalAmount])).toEqual([
        ['HACIZ_HARCI', 1718.8],
        ['HACIZ_YOLLUK', 350],
      ]);
      expectLastRecordedJournalDraft('stage-try-1', '2068.8');
    });

    it('yeniden tebligat seti dövizli dosyada da yazılır: oranlı kalemi yoktur (sabit TL gider)', async () => {
      mockPrismaService.case.findFirst.mockResolvedValue(usdCase);
      mockPrismaService.expenseRequest.create.mockResolvedValue({ ...mockExpenseRequest, id: 'stage-usd-renotif', stageCode: 'RE_NOTIFICATION', totalAmount: new Decimal(252) });

      const result = await service.createStageExpenseSet('case-1', 'RE_NOTIFICATION', 'tenant-1', 'user-1');

      expect(result.id).toBe('stage-usd-renotif');
      expect(mockPrismaService.expenseRequestItem.create.mock.calls.map(([args]: [any]) => [args.data.itemCode, args.data.finalAmount])).toEqual([
        ['YENIDEN_TEBLIGAT', 252],
      ]);
      expectLastRecordedJournalDraft('stage-usd-renotif', '252');
    });

    it('OPENING aşama kodu açılış işlevine devredilir: aşama hesaplayıcısıyla (kalemleri 0) yazılmaz', async () => {
      const opening = jest.spyOn(service, 'createOpeningExpenseSet').mockResolvedValue({ id: 'opening-via-stage' } as never);

      const result = await service.createStageExpenseSet('case-1', 'OPENING', 'tenant-1', 'user-1');

      expect(result).toEqual({ id: 'opening-via-stage' });
      expect(opening).toHaveBeenCalledTimes(1);
      expect(opening).toHaveBeenCalledWith('case-1', 'tenant-1', 'user-1', undefined, undefined);
      // FINAL R03 K-EK-07: hedef ve kapalı dosya gerekçesi açılış işlevine aynen geçer
      await service.createStageExpenseSet('case-1', 'OPENING', 'tenant-1', 'user-1', { clientId: 'client-1', closedCaseReason: 'Kapanış sonrası masraf' });
      expect(opening).toHaveBeenLastCalledWith('case-1', 'tenant-1', 'user-1', 'client-1', 'Kapanış sonrası masraf');
      // Aşama yolunun kendi okuma / yazma adımları hiç çalışmaz
      expect(mockPrismaService.case.findFirst).not.toHaveBeenCalled();
      expectNothingWritten();
    });

    it('OPENING aşama kodu açılış kurallarını devralır: talep varsa "zaten oluşturulmuş", dövizli dosyada peşin harç gerekçesi', async () => {
      mockPrismaService.case.findFirst.mockResolvedValue(mockCase);
      mockPrismaService.expenseRequest.findFirst.mockResolvedValue(mockExpenseRequest);
      await expect(service.createStageExpenseSet('case-1', 'OPENING', 'tenant-1', 'user-1')).rejects.toThrow(
        'Bu takip için açılış masrafları zaten oluşturulmuş',
      );

      mockPrismaService.case.findFirst.mockResolvedValue(usdCase);
      mockPrismaService.expenseRequest.findFirst.mockResolvedValue(null);
      const error = await service.createStageExpenseSet('case-1', 'OPENING', 'tenant-1', 'user-1').catch((caught) => caught);
      expect(error?.getStatus?.()).toBe(409);
      expect(error.getResponse()).toMatchObject({ code: 'OPENING_EXPENSE_FX_BASIS_POLICY_MISSING', notCalculableItems: [{ itemCode: 'PESIN_HARC', label: 'Peşin Harç' }] });

      expectNothingWritten();
    });
  });

  describe('Aşama masraf seti — istek anahtarı (idempotency)', () => {
    const tryCase = { ...mockCase, currency: 'TRY', claimItems: [{ itemType: 'PRINCIPAL', amount: new Decimal(100000), currency: 'TRY' }] };
    const fingerprintOf = (caseId: string, stageCode: string) => stageExpenseRequestFingerprint({ caseId, stageCode, clientId: 'client-1' });
    const existingRow = (overrides: Record<string, unknown> = {}) => ({
      ...mockExpenseRequest,
      id: 'keyed-1',
      stageCode: 'SEIZURE',
      status: 'PENDING',
      idempotencyKey: 'key-1',
      requestFingerprint: fingerprintOf('case-1', 'SEIZURE'),
      ...overrides,
    });
    const expectNothingWritten = () => {
      expect(mockPrismaService.expenseRequest.create).not.toHaveBeenCalled();
      expect(mockPrismaService.expenseRequestItem.create).not.toHaveBeenCalled();
      expect(mockPrismaService.expenseAuditLog.create).not.toHaveBeenCalled();
      expect(mockJournalWriter.write).not.toHaveBeenCalled();
    };

    it('aynı büro + anahtar + aynı içerik: mevcut talep kilit altında döner; talep, kalem, denetim ve günlük yazımı YOK', async () => {
      mockPrismaService.case.findFirst.mockResolvedValue(tryCase);
      mockPrismaService.expenseRequest.findFirst.mockResolvedValue(existingRow());

      const result = await service.createStageExpenseSet('case-1', 'SEIZURE', 'tenant-1', 'user-1', { idempotencyKey: 'key-1' });

      expect(result).toEqual(expect.objectContaining({ id: 'keyed-1', idempotentReplay: true }));
      expect(mockPrismaService.expenseRequest.findFirst).toHaveBeenCalledWith({ where: { tenantId: 'tenant-1', idempotencyKey: 'key-1' } });
      expect(lockKeys(mockPrismaService)).toEqual([financeLock, 'expense-request-stage-key:tenant-1:key-1']);
      expectNothingWritten();
    });

    it('dosya denetimi tekrarda da çalışır: başka büronun / var olmayan dosya anahtar aranmadan 404', async () => {
      mockPrismaService.case.findFirst.mockResolvedValue(null);

      await expect(service.createStageExpenseSet('case-x', 'SEIZURE', 'tenant-1', 'user-1', { idempotencyKey: 'key-1' })).rejects.toThrow('Takip bulunamadı');

      expect(mockPrismaService.case.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'case-x', tenantId: 'tenant-1' } }));
      expect(mockPrismaService.expenseRequest.findFirst).not.toHaveBeenCalled();
      expectNothingWritten();
    });

    it('aynı anahtar farklı içerik (başka aşama): 409 IDEMPOTENCY_KEY_CONFLICT, yazım yok', async () => {
      mockPrismaService.case.findFirst.mockResolvedValue(tryCase);
      mockPrismaService.expenseRequest.findFirst.mockResolvedValue(existingRow());

      const error = await service.createStageExpenseSet('case-1', 'SALE', 'tenant-1', 'user-1', { idempotencyKey: 'key-1' }).catch((caught) => caught);

      expect(error?.getStatus?.()).toBe(409);
      expect(error.getResponse()).toEqual({ code: 'IDEMPOTENCY_KEY_CONFLICT', message: expect.stringContaining('farklı içerikle') });
      expectNothingWritten();
    });

    it('iptal edilmiş talebin anahtarı: 409 IDEMPOTENCY_KEY_CANCELLED, yazım yok', async () => {
      mockPrismaService.case.findFirst.mockResolvedValue(tryCase);
      mockPrismaService.expenseRequest.findFirst.mockResolvedValue(existingRow({ status: 'CANCELLED' }));

      const error = await service.createStageExpenseSet('case-1', 'SEIZURE', 'tenant-1', 'user-1', { idempotencyKey: 'key-1' }).catch((caught) => caught);

      expect(error?.getStatus?.()).toBe(409);
      expect(error.getResponse()).toMatchObject({ code: 'IDEMPOTENCY_KEY_CANCELLED' });
      expectNothingWritten();
    });

    it('yeni anahtar: büro+anahtar kilidi alınır, kilit altında yeniden okunur, sonra anahtar ve parmak iziyle yazılır; yanıt idempotentReplay false', async () => {
      mockPrismaService.case.findFirst.mockResolvedValue(tryCase);
      mockPrismaService.expenseRequest.findFirst.mockResolvedValue(null);
      mockPrismaService.expenseRequest.create.mockResolvedValue({ ...mockExpenseRequest, id: 'keyed-new', stageCode: 'SEIZURE', totalAmount: new Decimal(790) });

      const result = await service.createStageExpenseSet('case-1', 'SEIZURE', 'tenant-1', 'user-1', { idempotencyKey: '  key-new  ' });

      expect(result).toEqual(expect.objectContaining({ id: 'keyed-new', idempotentReplay: false }));
      expect(lockKeys(mockPrismaService)[0]).toBe(financeLock);
      const [strings, lockKey] = mockPrismaService.$executeRaw.mock.calls[1];
      expect(strings.join('?')).toBe('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))');
      expect(lockKey).toBe('expense-request-stage-key:tenant-1:key-new');
      const where = { tenantId: 'tenant-1', idempotencyKey: 'key-new' };
      expect(mockPrismaService.expenseRequest.findFirst.mock.calls.map(([args]: [any]) => args.where)).toEqual([where]);
      const [reCheckOrder] = mockPrismaService.expenseRequest.findFirst.mock.invocationCallOrder;
      const lockOrder = mockPrismaService.$executeRaw.mock.invocationCallOrder[1];
      const createOrder = mockPrismaService.expenseRequest.create.mock.invocationCallOrder[0];
      expect(lockOrder).toBeLessThan(reCheckOrder);
      expect(reCheckOrder).toBeLessThan(createOrder);
      expect(mockPrismaService.expenseRequest.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ idempotencyKey: 'key-new', requestFingerprint: fingerprintOf('case-1', 'SEIZURE'), stageCode: 'SEIZURE', totalAmount: 2068.8 }),
        }),
      );
    });

    it('kilit beklenirken başka istek aynı anahtarı yazmışsa: tekrar olarak döner; ikinci talep, kalem, denetim ve günlük yazılmaz', async () => {
      mockPrismaService.case.findFirst.mockResolvedValue(tryCase);
      mockPrismaService.expenseRequest.findFirst.mockResolvedValue(existingRow({ id: 'keyed-race' }));

      const result = await service.createStageExpenseSet('case-1', 'SEIZURE', 'tenant-1', 'user-1', { idempotencyKey: 'key-1' });

      expect(result).toEqual(expect.objectContaining({ id: 'keyed-race', idempotentReplay: true }));
      expect(lockKeys(mockPrismaService)).toEqual([financeLock, 'expense-request-stage-key:tenant-1:key-1']);
      expect(mockPrismaService.expenseRequest.create).not.toHaveBeenCalled();
      expect(mockPrismaService.expenseRequestItem.create).not.toHaveBeenCalled();
      expect(mockPrismaService.expenseAuditLog.create).not.toHaveBeenCalled();
      expect(mockJournalWriter.write).not.toHaveBeenCalled();
    });

    it('benzersiz indeks son savunma: yazım P2002 verirse kazanan satır yeniden okunur ve tekrar olarak döner', async () => {
      mockPrismaService.case.findFirst.mockResolvedValue(tryCase);
      mockPrismaService.expenseRequest.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(existingRow({ id: 'keyed-winner' }));
      mockPrismaService.expenseRequest.create.mockRejectedValue(new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' }));

      const result = await service.createStageExpenseSet('case-1', 'SEIZURE', 'tenant-1', 'user-1', { idempotencyKey: 'key-1' });

      expect(result).toEqual(expect.objectContaining({ id: 'keyed-winner', idempotentReplay: true }));
    });

    it('anahtarsız çağrı (iş akışı yolu dahil): kilit YOK, anahtar alanları yazılmaz, yanıtta idempotentReplay alanı yok (koruma DIŞI, bugünkü davranış)', async () => {
      mockPrismaService.case.findFirst.mockResolvedValue(tryCase);
      mockPrismaService.expenseRequest.create.mockResolvedValue({ ...mockExpenseRequest, id: 'keyless-1', stageCode: 'SEIZURE', totalAmount: new Decimal(790) });

      const result = await service.createStageExpenseSet('case-1', 'SEIZURE', 'tenant-1', 'user-1');

      expect(result).not.toHaveProperty('idempotentReplay');
      expect(lockKeys(mockPrismaService)).toEqual([financeLock]);
      expect(mockPrismaService.expenseRequest.findFirst).not.toHaveBeenCalled();
      const data = mockPrismaService.expenseRequest.create.mock.calls[0][0].data;
      expect(data).not.toHaveProperty('idempotencyKey');
      expect(data).not.toHaveProperty('requestFingerprint');
    });

    it.each([['boş', ''], ['uzun', 'x'.repeat(129)], ['izinsiz karakter', 'a b'], ['metin değil', 42]])(
      'geçersiz anahtar (%s): 400 IDEMPOTENCY_KEY_INVALID; dosya bile okunmaz',
      async (_title, value) => {
        const error = await service.createStageExpenseSet('case-1', 'SEIZURE', 'tenant-1', 'user-1', { idempotencyKey: value }).catch((caught) => caught);

        expect(error?.getStatus?.()).toBe(400);
        expect(error.getResponse()).toMatchObject({ code: 'IDEMPOTENCY_KEY_INVALID' });
        expect(mockPrismaService.case.findFirst).not.toHaveBeenCalled();
        expectNothingWritten();
      },
    );

    it('OPENING + anahtar: açılış işlevine devredilmez, 400 IDEMPOTENCY_KEY_UNSUPPORTED_FOR_OPENING', async () => {
      const opening = jest.spyOn(service, 'createOpeningExpenseSet').mockResolvedValue({ id: 'must-not-run' } as never);

      const error = await service.createStageExpenseSet('case-1', 'OPENING', 'tenant-1', 'user-1', { idempotencyKey: 'key-1' }).catch((caught) => caught);

      expect(error?.getStatus?.()).toBe(400);
      expect(error.getResponse()).toMatchObject({ code: 'IDEMPOTENCY_KEY_UNSUPPORTED_FOR_OPENING' });
      expect(opening).not.toHaveBeenCalled();
      expectNothingWritten();
    });

    it('dövizli dosyada anahtarlı çağrı: oranlı kalem gerekçesiyle 409 (anahtar kaydı bırakmaz); mevcut anahtarlı satır varsa matrah denetimi tekrarlanmadan özgün sonuç döner', async () => {
      const usdCase = { ...mockCase, currency: 'USD', claimItems: [{ itemType: 'PRINCIPAL', amount: new Decimal(100000), currency: 'USD' }] };
      mockPrismaService.case.findFirst.mockResolvedValue(usdCase);
      mockPrismaService.expenseRequest.findFirst.mockResolvedValue(null);

      const rejected = await service.createStageExpenseSet('case-1', 'SEIZURE', 'tenant-1', 'user-1', { idempotencyKey: 'key-usd' }).catch((caught) => caught);
      expect(rejected?.getStatus?.()).toBe(409);
      expect(rejected.getResponse()).toMatchObject({ code: 'STAGE_EXPENSE_FX_BASIS_POLICY_MISSING' });
      expectNothingWritten();

      mockPrismaService.expenseRequest.findFirst.mockResolvedValue(existingRow({ id: 'keyed-usd' }));
      const replayed = await service.createStageExpenseSet('case-1', 'SEIZURE', 'tenant-1', 'user-1', { idempotencyKey: 'key-usd' });
      expect(replayed).toEqual(expect.objectContaining({ id: 'keyed-usd', idempotentReplay: true }));
    });
  });

  describe('Açılış masraf setinin otomatik hesap durumu (salt okuma)', () => {
    it('evaluateOpeningExpenseBasisForCase: dosya tenant altında aranır; bulunamazsa NotFound', async () => {
      mockPrismaService.case.findFirst.mockResolvedValue(null);

      await expect(service.evaluateOpeningExpenseBasisForCase('case-x', 'tenant-1')).rejects.toThrow('Takip bulunamadı');
      expect(mockPrismaService.case.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'case-x', tenantId: 'tenant-1' } }),
      );
    });

    it('getOpeningExpenseAutomationStatus: dövizli dosyada talep yoksa nedeni bildirir; hiçbir kayıt yazmaz', async () => {
      mockPrismaService.case.findFirst.mockResolvedValue({
        clientId: 'client-1',
        currency: 'EUR',
        dues: [{ currency: 'EUR' }],
        claimItems: [],
      });
      mockPrismaService.expenseRequest.findFirst.mockResolvedValue(null);
      mockPrismaService.expenseRequest.count.mockResolvedValue(0);

      const status = await service.getOpeningExpenseAutomationStatus('case-1', 'tenant-1');

      expect(status).toMatchObject({
        caseId: 'case-1',
        clientAssigned: true,
        openingRequestExists: false,
        activeExpenseRequestCount: 0,
        automaticCalculation: { calculable: false, reasonCode: 'OPENING_EXPENSE_FX_BASIS_POLICY_MISSING', caseCurrency: 'EUR' },
      });
      expect(mockPrismaService.expenseRequest.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { caseId: 'case-1', tenantId: 'tenant-1', stageCode: 'OPENING', status: { not: 'CANCELLED' } } }),
      );
      expect(mockPrismaService.expenseRequest.count).toHaveBeenCalledWith({
        where: { caseId: 'case-1', tenantId: 'tenant-1', status: { not: 'CANCELLED' } },
      });
      expect(mockPrismaService.$transaction).not.toHaveBeenCalled();
      expect(mockPrismaService.expenseRequest.create).not.toHaveBeenCalled();
    });

    it('getOpeningExpenseAutomationStatus: TL dosyada açılış talebi varsa hesaplanabilir + talep var', async () => {
      mockPrismaService.case.findFirst.mockResolvedValue({ clientId: 'client-1', currency: 'TRY', dues: [{ currency: 'TRY', amount: 77743 }], claimItems: [] });
      mockPrismaService.expenseRequest.findFirst.mockResolvedValue({ id: 'exp-1' });
      mockPrismaService.expenseRequest.count.mockResolvedValue(2);
      mockPrismaService.claimItem.findMany.mockResolvedValue([{ amount: 77743 }]); // kayıtlı asıl alacak

      expect(await service.getOpeningExpenseAutomationStatus('case-1', 'tenant-1')).toEqual({
        caseId: 'case-1',
        clientAssigned: true,
        openingRequestExists: true,
        activeExpenseRequestCount: 2,
        automaticCalculation: { calculable: true },
      });
    });

    it('takip yılının tarifesi yoksa "hesaplanabilir" denmez: neden ve gereken bilgi döner, kayıt yazılmaz (S42)', async () => {
      mockPrismaService.case.findFirst.mockResolvedValue({ clientId: 'client-1', currency: 'TRY', dues: [{ currency: 'TRY', amount: 77743 }], claimItems: [], caseDate: new Date('2019-03-04T00:00:00.000Z') });
      mockPrismaService.expenseRequest.findFirst.mockResolvedValue(null);
      mockPrismaService.expenseRequest.count.mockResolvedValue(0);
      mockPrismaService.expenseRequest.create.mockClear();
      mockTariffService.getTariff.mockReturnValueOnce(null);

      const status = await service.getOpeningExpenseAutomationStatus('case-1', 'tenant-1');

      expect(status.automaticCalculation).toMatchObject({ calculable: false, reasonCode: 'TARIFF_ITEM_MISSING', requiredInfo: ['Takip gününün harç ve masraf tarifesi'] });
      expect(status.automaticCalculation).toHaveProperty('message', expect.stringContaining('2019 yılı'));
      expect(mockPrismaService.expenseRequest.create).not.toHaveBeenCalled();
    });
  });

  describe('Property 3: Payment Status Correctness', () => {
    /**
     * Property: For any ExpenseRequest with payments,
     * if paidTotal < totalAmount then status should be PARTIAL,
     * if paidTotal >= totalAmount then status should be PAID.
     */
    it('should set status to PARTIAL when payment is less than total', async () => {
      const partialRequest = {
        ...mockExpenseRequest,
        totalAmount: new Decimal(1000),
        paidTotal: new Decimal(0),
      };
      mockPrismaService.expenseRequest.findFirst.mockResolvedValue(partialRequest);
      mockPrismaService.expensePayment.create.mockResolvedValue({
        id: 'pay-partial',
        amount: new Decimal(500),
        paymentDate: PAYMENT_DATE,
        method: 'BANK_TRANSFER',
        reference: 'DEKONT-PARTIAL',
        createdAt: PAYMENT_CREATED_AT,
      });
      mockPrismaService.expenseRequest.update.mockResolvedValue({
        ...partialRequest,
        paidTotal: new Decimal(500),
        status: 'PARTIAL',
      });

      const payment: PaymentInput = {
        idempotencyKey: 'stable-payment-key',
        amount: 500,
        paymentDate: PAYMENT_DATE,
        method: 'BANK_TRANSFER',
        reference: 'DEKONT-PARTIAL',
      };

      const result = await service.recordPayment('tenant-1', 'exp-1', payment, 'user-1');

      expect(result).toBeDefined();
      expect(mockPrismaService.expenseRequest.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'PARTIAL',
            paidTotal: 500,
          }),
        })
      );
      expectLastRecordedPaymentJournalDraft('pay-partial', '500');
      expect(mockCaseBalanceService.credit).toHaveBeenCalledWith(
        'tenant-1',
        'case-1',
        expect.objectContaining({
          amount: 500,
          source: 'expense_payment:pay-partial',
          sourceId: 'pay-partial',
        }),
        'user-1',
        { tx: mockPrismaService, currency: 'TRY', postingKey: 'expense-payment:stable-payment-key' },
      );
    });

    it('should set status to PAID when payment equals total', async () => {
      const request = {
        ...mockExpenseRequest,
        totalAmount: new Decimal(1000),
        paidTotal: new Decimal(500),
      };
      mockPrismaService.expenseRequest.findFirst.mockResolvedValue(request);
      mockPrismaService.expensePayment.create.mockResolvedValue({
        id: 'pay-full',
        amount: new Decimal(500),
        paymentDate: PAYMENT_DATE,
        method: 'BANK_TRANSFER',
        reference: 'DEKONT-FULL',
        createdAt: PAYMENT_CREATED_AT,
      });
      mockPrismaService.expenseRequest.update.mockResolvedValue({
        ...request,
        paidTotal: new Decimal(1000),
        status: 'PAID',
      });

      const payment: PaymentInput = {
        idempotencyKey: 'stable-payment-key',
        amount: 500,
        paymentDate: PAYMENT_DATE,
        method: 'BANK_TRANSFER',
        reference: 'DEKONT-FULL',
      };

      await service.recordPayment('tenant-1', 'exp-1', payment, 'user-1');

      expect(mockPrismaService.expenseRequest.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'PAID',
            paidTotal: 1000,
          }),
        })
      );
      expectLastRecordedPaymentJournalDraft('pay-full', '500');
    });

    it('fails closed before status update when ExpensePayment journal writer fails', async () => {
      const req = { ...mockExpenseRequest, totalAmount: new Decimal(1000), paidTotal: new Decimal(0), clientId: 'client-1', caseId: 'case-1' };
      mockPrismaService.expenseRequest.findFirst.mockResolvedValue(req);
      mockPrismaService.expensePayment.create.mockResolvedValue({
        id: 'pay-fail',
        amount: new Decimal(400),
        paymentDate: PAYMENT_DATE,
        method: 'BANK_TRANSFER',
        reference: 'DEKONT-FAIL',
        createdAt: PAYMENT_CREATED_AT,
      });
      mockJournalWriter.write.mockResolvedValueOnce({
        ok: false,
        errors: [{ code: 'DB_WRITE_FAILED', message: 'journal write failed', path: null, details: {} }],
      });

      await expect(
        service.recordPayment('tenant-1', 'exp-1', { idempotencyKey: 'stable-payment-key', amount: 400, paymentDate: PAYMENT_DATE, method: 'BANK_TRANSFER' }, 'user-1'),
      ).rejects.toThrow('ExpensePayment journal write failed: DB_WRITE_FAILED');

      expect(mockPrismaService.expenseRequest.update).not.toHaveBeenCalled();
      expect(mockPrismaService.expenseAuditLog.create).not.toHaveBeenCalled();
      expect(mockCaseBalanceService.credit).not.toHaveBeenCalled();
      expect(mockDispatcher.dispatch).not.toHaveBeenCalled();
    });

    it('accepts ExpensePayment writer replay with deterministic idempotency key', async () => {
      const req = { ...mockExpenseRequest, totalAmount: new Decimal(1000), paidTotal: new Decimal(0), clientId: 'client-1', caseId: 'case-1' };
      mockPrismaService.expenseRequest.findFirst.mockResolvedValue(req);
      mockPrismaService.expensePayment.create.mockResolvedValue({
        id: 'pay-replay',
        amount: new Decimal(400),
        paymentDate: PAYMENT_DATE,
        method: 'BANK_TRANSFER',
        reference: 'DEKONT-REPLAY',
        createdAt: PAYMENT_CREATED_AT,
      });
      mockPrismaService.expenseRequest.update.mockResolvedValue({ ...req, paidTotal: new Decimal(400), status: 'PARTIAL' });
      mockJournalWriter.write.mockResolvedValueOnce(replayedJournalWriteResult);

      const result = await service.recordPayment('tenant-1', 'exp-1', { idempotencyKey: 'stable-payment-key', amount: 400, paymentDate: PAYMENT_DATE, method: 'BANK_TRANSFER' }, 'user-1');

      expect(result).toBeDefined();
      expectLastRecordedPaymentJournalDraft('pay-replay', '400');
    });

    // ===== Faz 3.5: ödeme maili tetiği (best-effort; ödeme state'ini etkilemez) =====
    it('PARTIAL → dispatcher PARTIAL_PAYMENT_BALANCE (paidAmount=bu ödeme, remaining doğru)', async () => {
      const req = { ...mockExpenseRequest, totalAmount: new Decimal(1000), paidTotal: new Decimal(0), clientId: 'client-1', caseId: 'case-1' };
      mockPrismaService.expenseRequest.findFirst.mockResolvedValue(req);
      mockPrismaService.expensePayment.create.mockResolvedValue({ id: 'pay-1' });
      mockPrismaService.expenseRequest.update.mockResolvedValue({ ...req, paidTotal: new Decimal(400), status: 'PARTIAL' });
      mockPrismaService.client.findFirst.mockResolvedValue({ name: 'Test Müvekkil' });
      mockPrismaService.case.findFirst.mockResolvedValue({ fileNumber: '2024/1', executionFileNumber: '2024/99' });

      await service.recordPayment('tenant-1', 'exp-1', { idempotencyKey: 'stable-payment-key', amount: 400, paymentDate: new Date(), method: 'BANK_TRANSFER' }, 'user-1');

      expect(mockDispatcher.dispatch).toHaveBeenCalledWith('tenant-1', 'user-1',
        expect.objectContaining({
          templateCode: 'PARTIAL_PAYMENT_BALANCE', type: 'PAYMENT_INFO', refType: 'ExpensePayment', refId: 'pay-1',
          tokens: expect.objectContaining({ paidAmount: '400.00', remainingAmount: '600.00' }),
        }),
      );
    });

    // Nihai kapanış B02: kısmi ödeme e-postasının "kalan" tutarı yalnız kilit altında hesaplanan ortak kalandır. Verilmezse
    // eski `toplam − ödenen` hesabına düşülmez (mahsup / iadeyi görmeyen tutar müvekkile yazılmaz): e-posta gönderilmez.
    it('kısmi ödeme e-postası: ortak kalan verilmezse eski hesapla tutar YAZILMAZ, e-posta gönderilmez; verilirse o tutar yazılır', async () => {
      mockPrismaService.client.findFirst.mockResolvedValue({ name: 'Test Müvekkil' });
      mockPrismaService.case.findFirst.mockResolvedValue({ fileNumber: '2024/1', executionFileNumber: '2024/99' });
      const notify = (remaining?: Decimal | null) => (service as any).notifyPayment(
        'tenant-1', 'user-1', 'client-1', 'case-1', 'PARTIAL', 400, 400, 1000, 'pay-x', 'TRY', remaining,
      );

      await notify(undefined);
      await notify(null);
      expect(mockDispatcher.dispatch).not.toHaveBeenCalled();

      // Mahsup / iade düşülmüş ortak kalan (250,00), eski hesabın vereceği 600,00 DEĞİL.
      await notify(new Decimal(250));
      expect(mockDispatcher.dispatch).toHaveBeenCalledTimes(1);
      expect(mockDispatcher.dispatch).toHaveBeenCalledWith('tenant-1', 'user-1', expect.objectContaining({
        templateCode: 'PARTIAL_PAYMENT_BALANCE', refId: 'pay-x',
        tokens: expect.objectContaining({ paidAmount: '400.00', remainingAmount: '250.00' }),
      }));
    });

    it('PAID → dispatcher PAYMENT_RECEIVED', async () => {
      const req = { ...mockExpenseRequest, totalAmount: new Decimal(1000), paidTotal: new Decimal(500), clientId: 'client-1', caseId: 'case-1' };
      mockPrismaService.expenseRequest.findFirst.mockResolvedValue(req);
      mockPrismaService.expensePayment.create.mockResolvedValue({ id: 'pay-2' });
      mockPrismaService.expenseRequest.update.mockResolvedValue({ ...req, paidTotal: new Decimal(1000), status: 'PAID' });
      mockPrismaService.client.findFirst.mockResolvedValue({ name: 'Test' });
      mockPrismaService.case.findFirst.mockResolvedValue({ fileNumber: '2024/1' });

      await service.recordPayment('tenant-1', 'exp-1', { idempotencyKey: 'stable-payment-key', amount: 500, paymentDate: new Date(), method: 'BANK_TRANSFER' }, 'user-1');

      expect(mockDispatcher.dispatch).toHaveBeenCalledWith('tenant-1', 'user-1',
        expect.objectContaining({ templateCode: 'PAYMENT_RECEIVED', refType: 'ExpensePayment', refId: 'pay-2' }),
      );
    });

    it('mail dispatch reddedilse de ödeme sonucu SAĞLAM döner (throw yok)', async () => {
      const req = { ...mockExpenseRequest, totalAmount: new Decimal(1000), paidTotal: new Decimal(0), clientId: 'client-1', caseId: 'case-1' };
      mockPrismaService.expenseRequest.findFirst.mockResolvedValue(req);
      mockPrismaService.expensePayment.create.mockResolvedValue({ id: 'pay-3' });
      mockPrismaService.expenseRequest.update.mockResolvedValue({ ...req, paidTotal: new Decimal(400), status: 'PARTIAL' });
      mockPrismaService.client.findFirst.mockResolvedValue({ name: 'Test' });
      mockPrismaService.case.findFirst.mockResolvedValue({ fileNumber: '2024/1' });
      mockDispatcher.dispatch.mockRejectedValueOnce(new Error('mail patladı'));

      const result = await service.recordPayment('tenant-1', 'exp-1', { idempotencyKey: 'stable-payment-key', amount: 400, paymentDate: new Date(), method: 'BANK_TRANSFER' }, 'user-1');
      expect(result).toBeDefined(); // throw yok — ödeme state'i sağlam döndü
    });
  });

  describe('Property 4: Payment Sum Invariant', () => {
    /**
     * Property: For any ExpenseRequest, paidTotal should never exceed totalAmount.
     */
    it('should reject payment that exceeds remaining amount', async () => {
      const request = {
        ...mockExpenseRequest,
        totalAmount: new Decimal(1000),
        paidTotal: new Decimal(800),
      };
      mockPrismaService.expenseRequest.findFirst.mockResolvedValue(request);

      const payment: PaymentInput = {
        idempotencyKey: 'stable-payment-key',
        amount: 300, // Would make total 1100 > 1000
        paymentDate: new Date(),
        method: 'BANK_TRANSFER',
      };

      await expect(
        service.recordPayment('tenant-1', 'exp-1', payment, 'user-1')
      ).rejects.toThrow('Ödeme tutarı kalan tutarı aşıyor');
    });

    it('should accept payment that equals remaining amount', async () => {
      const request = {
        ...mockExpenseRequest,
        totalAmount: new Decimal(1000),
        paidTotal: new Decimal(800),
      };
      mockPrismaService.expenseRequest.findFirst.mockResolvedValue(request);
      mockPrismaService.expenseRequest.update.mockResolvedValue({
        ...request,
        paidTotal: new Decimal(1000),
        status: 'PAID',
      });

      const payment: PaymentInput = {
        idempotencyKey: 'stable-payment-key',
        amount: 200, // Exactly remaining
        paymentDate: new Date(),
        method: 'BANK_TRANSFER',
      };

      const result = await service.recordPayment('tenant-1', 'exp-1', payment, 'user-1');
      expect(result).toBeDefined();
    });
  });
});

describe('ExpenseGateService - Property Tests', () => {
  let gateService: ExpenseGateService;
  // ROLL-002: Prisma @prisma/client import aninda .env'i process.env'e yukler (bkz test/test-db-env.ts) -
  // gercek .env'de EXPENSE_REMAINING_GATE_ENABLED=true olabilir (owner activation rollout). beforeEach her
  // testi deterministik/temiz baslatir (flag-off, mevcut count-bazli testlerin varsaydigi durum); flag-ON
  // gereken testler kendi ihtiyaclarini beforeEach'ten SONRA set eder.
  const ORIGINAL_GATE_FLAG = process.env.EXPENSE_REMAINING_GATE_ENABLED;

  beforeEach(async () => {
    jest.clearAllMocks();
    delete process.env.EXPENSE_REMAINING_GATE_ENABLED;
    // Kapı büro kapsamlıdır: dosya çağıranın bürosunda bulunur (büro sınırı testleri: __tests__/expense-gate-tenant-scope.spec.ts)
    mockPrismaService.case.findFirst.mockResolvedValue({ id: 'case-1' });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ExpenseGateService,
        { provide: PrismaService, useValue: mockPrismaService },
        { provide: ClientSettlementReadService, useValue: mockClientSettlementReadService },
      ],
    }).compile();

    gateService = module.get<ExpenseGateService>(ExpenseGateService);
  });

  afterEach(() => {
    if (ORIGINAL_GATE_FLAG === undefined) delete process.env.EXPENSE_REMAINING_GATE_ENABLED;
    else process.env.EXPENSE_REMAINING_GATE_ENABLED = ORIGINAL_GATE_FLAG;
  });

  describe('Property 5: Gate Mechanism Consistency', () => {
    /**
     * Property: For any Case, if there exists at least one ExpenseRequest
     * with gateType=BLOCKING and status in (PENDING, PARTIAL),
     * then isUyapBlocked should return true.
     */
    it('should return blocked=true when BLOCKING expense is PENDING', async () => {
      mockPrismaService.expenseRequest.findMany.mockResolvedValue([
        {
          id: 'exp-1',
          stageCode: 'OPENING',
          gateType: 'BLOCKING',
          totalAmount: new Decimal(1000),
          paidTotal: new Decimal(0),
          status: 'PENDING',
        },
      ]);

      const result = await gateService.checkGate('case-1', 'tenant-1');

      expect(result.isBlocked).toBe(true);
      expect(result.blockingExpenses).toHaveLength(1);
      expect(result.totalPending).toBe(1000);
    });

    it('should return blocked=true when BLOCKING expense is PARTIAL', async () => {
      mockPrismaService.expenseRequest.findMany.mockResolvedValue([
        {
          id: 'exp-1',
          stageCode: 'OPENING',
          gateType: 'BLOCKING',
          totalAmount: new Decimal(1000),
          paidTotal: new Decimal(500),
          status: 'PARTIAL',
        },
      ]);

      const result = await gateService.checkGate('case-1', 'tenant-1');

      expect(result.isBlocked).toBe(true);
      expect(result.totalPending).toBe(500);
    });

    /**
     * Property: If all BLOCKING expenses are PAID, isUyapBlocked should return false.
     */
    it('should return blocked=false when all BLOCKING expenses are PAID', async () => {
      mockPrismaService.expenseRequest.findMany.mockResolvedValue([]);

      const result = await gateService.checkGate('case-1', 'tenant-1');

      expect(result.isBlocked).toBe(false);
      expect(result.blockingExpenses).toHaveLength(0);
      expect(result.totalPending).toBe(0);
    });

    it('should return blocked=false when no BLOCKING expenses exist', async () => {
      mockPrismaService.expenseRequest.findMany.mockResolvedValue([]);

      const result = await gateService.checkGate('case-1', 'tenant-1');

      expect(result.isBlocked).toBe(false);
    });
  });

  describe('isUyapBlocked', () => {
    it('should return true when blocking expenses exist', async () => {
      mockPrismaService.expenseRequest.count.mockResolvedValue(1);

      const result = await gateService.isUyapBlocked('case-1', 'tenant-1');

      expect(result).toBe(true);
    });

    it('should return false when no blocking expenses exist', async () => {
      mockPrismaService.expenseRequest.count.mockResolvedValue(0);

      const result = await gateService.isUyapBlocked('case-1', 'tenant-1');

      expect(result).toBe(false);
    });
  });

  describe('canPerformUyapAction', () => {
    it('should allow VIEW actions regardless of gate status', async () => {
      mockPrismaService.expenseRequest.count.mockResolvedValue(1);

      const result = await gateService.canPerformUyapAction('case-1', 'VIEW', 'tenant-1');

      expect(result).toBe(true);
    });

    it('should block SUBMIT actions when gate is blocked', async () => {
      mockPrismaService.expenseRequest.count.mockResolvedValue(1);

      const result = await gateService.canPerformUyapAction('case-1', 'SUBMIT', 'tenant-1');

      expect(result).toBe(false);
    });

    it('should allow SUBMIT actions when gate is clear', async () => {
      mockPrismaService.expenseRequest.count.mockResolvedValue(0);

      const result = await gateService.canPerformUyapAction('case-1', 'SUBMIT', 'tenant-1');

      expect(result).toBe(true);
    });
  });

  describe('ROLL-002: isUyapBlockedLegacy flag reconcile (canPerformUyapAction/isUyapBlocked <-> checkGate)', () => {
    it('flag OFF (default): count-bazli path korunur, computeExpenseRemaining HIC cagrilmaz', async () => {
      mockPrismaService.expenseRequest.count.mockResolvedValue(1);

      const blocked = await gateService.isUyapBlocked('case-1', 'tenant-1');
      const canPerform = await gateService.canPerformUyapAction('case-1', 'SUBMIT', 'tenant-1');

      expect(blocked).toBe(true);
      expect(canPerform).toBe(false);
      expect(mockPrismaService.expenseRequest.findMany).not.toHaveBeenCalled();
      expect(mockClientSettlementReadService.computeExpenseRemaining).not.toHaveBeenCalled();
    });

    it('flag ON: status PENDING ama computeExpenseRemaining=0 (offset/reimbursement ile kapanmis) -> isUyapBlocked=false (ONCEDEN her zaman true olurdu)', async () => {
      process.env.EXPENSE_REMAINING_GATE_ENABLED = 'true';
      mockPrismaService.expenseRequest.findMany.mockResolvedValue([
        { id: 'exp-1', tenantId: 't1', stageCode: 'OPENING', totalAmount: new Decimal(1000), paidTotal: new Decimal(0), status: 'PENDING' },
      ]);
      mockClientSettlementReadService.computeExpenseRemaining.mockResolvedValue(new Decimal(0));

      const blocked = await gateService.isUyapBlocked('case-1', 'tenant-1');
      const canPerform = await gateService.canPerformUyapAction('case-1', 'SUBMIT', 'tenant-1');

      expect(blocked).toBe(false);
      expect(canPerform).toBe(true);
      expect(mockPrismaService.expenseRequest.count).not.toHaveBeenCalled();
    });

    it('flag ON: computeExpenseRemaining>0 (gercek borc) -> isUyapBlocked=true (regresyon yok)', async () => {
      process.env.EXPENSE_REMAINING_GATE_ENABLED = 'true';
      mockPrismaService.expenseRequest.findMany.mockResolvedValue([
        { id: 'exp-1', tenantId: 't1', stageCode: 'OPENING', totalAmount: new Decimal(1000), paidTotal: new Decimal(0), status: 'PENDING' },
      ]);
      mockClientSettlementReadService.computeExpenseRemaining.mockResolvedValue(new Decimal(1000));

      const blocked = await gateService.isUyapBlocked('case-1', 'tenant-1');
      const canPerform = await gateService.canPerformUyapAction('case-1', 'SUBMIT', 'tenant-1');

      expect(blocked).toBe(true);
      expect(canPerform).toBe(false);
    });

    it('flag ON: canPerformUyapAction SUBMIT ile checkGate/getGateSummary AYNI karari verir (tutarlilik)', async () => {
      process.env.EXPENSE_REMAINING_GATE_ENABLED = 'true';
      mockPrismaService.expenseRequest.findMany.mockResolvedValue([
        { id: 'exp-1', tenantId: 't1', stageCode: 'OPENING', totalAmount: new Decimal(500), paidTotal: new Decimal(0), status: 'PENDING' },
      ]);
      mockClientSettlementReadService.computeExpenseRemaining.mockResolvedValue(new Decimal(0));

      const summary = await gateService.getGateSummary('case-1', 'tenant-1');
      const canPerform = await gateService.canPerformUyapAction('case-1', 'SUBMIT', 'tenant-1');

      expect(summary.canSubmitToUyap).toBe(true);
      expect(canPerform).toBe(true);
      expect(canPerform).toBe(summary.canSubmitToUyap);
    });
  });
});


// ==================== ExpenseNotificationService Tests ====================
import { ExpenseNotificationService, ExpenseEmailData, EmailContent } from './expense-notification.service';
import { EmailProviderService } from '@/modules/notification/email-provider.service';
import { ConfigService } from '@nestjs/config';

const mockEmailProviderService = {
  send: jest.fn().mockResolvedValue({
    success: true,
    messageId: 'msg-123',
    provider: 'smtp',
  }),
};

// ExpenseNotificationService ConfigService'ten banka bilgisi okuyor (BANK_*); test sağlamıyordu.
// get→undefined: servis e-posta verisindeki değerlere düşer (content testleri veriyi kullanır).
const mockConfigService = {
  get: jest.fn().mockReturnValue(undefined),
};

describe('ExpenseNotificationService - Property Tests', () => {
  let notificationService: ExpenseNotificationService;

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ExpenseNotificationService,
        { provide: PrismaService, useValue: mockPrismaService },
        { provide: ClientSettlementReadService, useValue: mockClientSettlementReadService },
        { provide: EmailProviderService, useValue: mockEmailProviderService },
        { provide: ConfigService, useValue: mockConfigService },
        // C1-B05-A: sendExpenseRequest artık kanonik NotificationDispatcherService kullanıyor;
        // render testleri saf renderExpenseEmail'i sınar ama servisin instantiate olması için gerekli.
        { provide: NotificationDispatcherService, useValue: mockDispatcher },
      ],
    }).compile();

    notificationService = module.get<ExpenseNotificationService>(ExpenseNotificationService);
  });

  describe('Property 7: Email Content Completeness', () => {
    /**
     * Property: For any ExpenseRequest email, the rendered content must include:
     * - Client name
     * - Case file number
     * - All expense items with amounts
     * - Total amount
     * - Due date (if set)
     * - IBAN (if available)
     * - Payment description
     */
    const baseEmailData: ExpenseEmailData = {
      clientName: 'Ahmet Yılmaz',
      clientEmail: 'ahmet@example.com',
      caseFileNumber: '2024/12345',
      executionFileNumber: '2024/67890',
      executionOfficeName: 'İstanbul 5. İcra Dairesi',
      items: [
        { label: 'Başvurma Harcı', amount: 738.50 },
        { label: 'Peşin Harç', amount: 500.00 },
        { label: 'Vekalet Pulu', amount: 105.00 },
        { label: 'Tebligat Gideri', amount: 252.00 },
        { label: 'Dosya Gideri', amount: 50.00 },
        { label: 'Baro Pulu', amount: 165.60 },
      ],
      totalAmount: 1811.10,
      dueDate: new Date('2024-12-31'),
      iban: 'TR12 3456 7890 1234 5678 9012 34',
      paymentDescription: '2024/12345 - Masraf',
      lawyerName: 'Av. Mehmet Demir',
      officePhone: '0212 555 1234',
      officeEmail: 'info@hukukburosu.com',
    };

    it('should include client name in email content', () => {
      const result = notificationService.renderExpenseEmail(baseEmailData);

      expect(result.text).toContain('Ahmet Yılmaz');
      expect(result.html).toContain('Ahmet Yılmaz');
    });

    it('should include case file number in subject and body', () => {
      const result = notificationService.renderExpenseEmail(baseEmailData);

      expect(result.subject).toContain('2024/12345');
      expect(result.text).toContain('2024/12345');
      expect(result.html).toContain('2024/12345');
    });

    it('should include execution file number when available', () => {
      const result = notificationService.renderExpenseEmail(baseEmailData);

      expect(result.subject).toContain('2024/67890');
      expect(result.html).toContain('2024/67890');
    });

    it('should include all expense items with amounts', () => {
      const result = notificationService.renderExpenseEmail(baseEmailData);

      // Check all items are present
      expect(result.text).toContain('Başvurma Harcı');
      expect(result.text).toContain('Peşin Harç');
      expect(result.text).toContain('Vekalet Pulu');
      expect(result.text).toContain('Tebligat Gideri');
      expect(result.text).toContain('Dosya Gideri');
      expect(result.text).toContain('Baro Pulu');

      // Check amounts are formatted
      expect(result.text).toContain('738,50');
      expect(result.text).toContain('500,00');
    });

    it('should include total amount formatted in Turkish locale', () => {
      const result = notificationService.renderExpenseEmail(baseEmailData);

      expect(result.text).toContain('1.811,10');
      expect(result.html).toContain('1.811,10');
    });

    it('should include due date when set', () => {
      const result = notificationService.renderExpenseEmail(baseEmailData);

      // Turkish date format: 31 Aralık 2024
      expect(result.text).toContain('Son Ödeme Tarihi');
      expect(result.html).toContain('Son Ödeme Tarihi');
    });

    it('should include IBAN when available', () => {
      const result = notificationService.renderExpenseEmail(baseEmailData);

      expect(result.text).toContain('TR12 3456 7890 1234 5678 9012 34');
      expect(result.html).toContain('TR12 3456 7890 1234 5678 9012 34');
    });

    it('should include payment description', () => {
      const result = notificationService.renderExpenseEmail(baseEmailData);

      expect(result.text).toContain('2024/12345 - Masraf');
    });

    it('should include lawyer name and contact info', () => {
      const result = notificationService.renderExpenseEmail(baseEmailData);

      expect(result.text).toContain('Av. Mehmet Demir');
      expect(result.text).toContain('0212 555 1234');
    });

    it('should handle missing optional fields gracefully', () => {
      const minimalData: ExpenseEmailData = {
        clientName: 'Test Client',
        clientEmail: 'test@example.com',
        caseFileNumber: '2024/99999',
        items: [{ label: 'Test Item', amount: 100 }],
        totalAmount: 100,
      };

      const result = notificationService.renderExpenseEmail(minimalData);

      expect(result.subject).toBeDefined();
      expect(result.text).toContain('Test Client');
      expect(result.text).toContain('2024/99999');
      expect(result.text).toContain('100,00');
      // Should not throw for missing optional fields
      expect(result.text).not.toContain('undefined');
      expect(result.html).not.toContain('undefined');
    });

    it('should not include execution file number in subject when not available', () => {
      const dataWithoutExecution: ExpenseEmailData = {
        ...baseEmailData,
        executionFileNumber: undefined,
      };

      const result = notificationService.renderExpenseEmail(dataWithoutExecution);

      expect(result.subject).toBe('Masraf Talebi - 2024/12345');
      expect(result.subject).not.toContain('()');
    });
  });

  describe('Email Structure Validation', () => {
    it('should return valid EmailContent structure', () => {
      const result = notificationService.renderExpenseEmail({
        clientName: 'Test',
        clientEmail: 'test@test.com',
        caseFileNumber: '2024/1',
        items: [{ label: 'Item', amount: 100 }],
        totalAmount: 100,
      });

      expect(result).toHaveProperty('subject');
      expect(result).toHaveProperty('text');
      expect(result).toHaveProperty('html');
      expect(typeof result.subject).toBe('string');
      expect(typeof result.text).toBe('string');
      expect(typeof result.html).toBe('string');
    });

    it('should generate valid HTML structure', () => {
      const result = notificationService.renderExpenseEmail({
        clientName: 'Test',
        clientEmail: 'test@test.com',
        caseFileNumber: '2024/1',
        items: [{ label: 'Item', amount: 100 }],
        totalAmount: 100,
      });

      expect(result.html).toContain('<!DOCTYPE html>');
      expect(result.html).toContain('<html>');
      expect(result.html).toContain('</html>');
      expect(result.html).toContain('<body>');
      expect(result.html).toContain('</body>');
    });

    it('should include proper table structure for items', () => {
      const result = notificationService.renderExpenseEmail({
        clientName: 'Test',
        clientEmail: 'test@test.com',
        caseFileNumber: '2024/1',
        items: [
          { label: 'Item 1', amount: 100 },
          { label: 'Item 2', amount: 200 },
        ],
        totalAmount: 300,
      });

      expect(result.html).toContain('<table');
      expect(result.html).toContain('<thead>');
      expect(result.html).toContain('<tbody>');
      expect(result.html).toContain('<tfoot>');
    });
  });

  describe('Amount Formatting', () => {
    it('should format amounts with Turkish locale (comma as decimal separator)', () => {
      const result = notificationService.renderExpenseEmail({
        clientName: 'Test',
        clientEmail: 'test@test.com',
        caseFileNumber: '2024/1',
        items: [{ label: 'Item', amount: 1234.56 }],
        totalAmount: 1234.56,
      });

      // Turkish format: 1.234,56
      expect(result.text).toContain('1.234,56');
    });

    it('should handle zero amounts', () => {
      const result = notificationService.renderExpenseEmail({
        clientName: 'Test',
        clientEmail: 'test@test.com',
        caseFileNumber: '2024/1',
        items: [{ label: 'Free Item', amount: 0 }],
        totalAmount: 0,
      });

      expect(result.text).toContain('0,00');
    });

    it('should handle large amounts', () => {
      const result = notificationService.renderExpenseEmail({
        clientName: 'Test',
        clientEmail: 'test@test.com',
        caseFileNumber: '2024/1',
        items: [{ label: 'Large Item', amount: 1000000.99 }],
        totalAmount: 1000000.99,
      });

      // Turkish format: 1.000.000,99
      expect(result.text).toContain('1.000.000,99');
    });
  });
});


// ==================== ExpenseViewService Tests ====================
import { ExpenseViewService, ExpenseTaskView, ExpenseFinanceView, ExpenseClientRequestView } from './expense-view.service';

describe('ExpenseViewService - Property Tests', () => {
  let viewService: ExpenseViewService;

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ExpenseViewService,
        { provide: PrismaService, useValue: mockPrismaService },
        { provide: ClientSettlementReadService, useValue: mockClientSettlementReadService },
      ],
    }).compile();

    viewService = module.get<ExpenseViewService>(ExpenseViewService);
  });

  // Mock expense data
  const mockExpenseData = {
    id: 'exp-1',
    status: 'PENDING',
    gateType: 'BLOCKING',
    stageCode: 'OPENING',
    totalAmount: new Decimal(1500),
    paidTotal: new Decimal(500),
    dueDate: new Date('2024-12-31'),
    paidAt: null,
    createdAt: new Date('2024-12-01'),
    requestItems: [
      { itemCode: 'BASVURMA_HARCI', label: 'Başvurma Harcı', suggestedAmount: new Decimal(738.50), finalAmount: new Decimal(738.50), wasOverridden: false },
      { itemCode: 'PESIN_HARC', label: 'Peşin Harç', suggestedAmount: new Decimal(500), finalAmount: new Decimal(500), wasOverridden: false },
      { itemCode: 'TEBLIGAT_GIDERI', label: 'Tebligat Gideri', suggestedAmount: new Decimal(261.50), finalAmount: new Decimal(261.50), wasOverridden: false },
    ],
    payments: [
      { id: 'pay-1', amount: new Decimal(500), paymentDate: new Date('2024-12-15'), method: 'BANK_TRANSFER', reference: 'REF-001' },
    ],
    case: { fileNumber: '2024/12345', executionFileNumber: '2024/67890' },
    client: { displayName: 'Ahmet Yılmaz', name: 'Ahmet Yılmaz' },
  };

  describe('Property 2: Three-View Consistency', () => {
    /**
     * Property: For any ExpenseRequest, it should appear simultaneously in
     * Tasks panel, Finance panel, and Client Requests panel with consistent data.
     */
    it('should have consistent ID across all three views', () => {
      const task = viewService.expenseToTask(mockExpenseData);
      const finance = viewService.expenseToFinanceItem(mockExpenseData);
      const clientRequest = viewService.expenseToClientRequest(mockExpenseData);

      expect(task.id).toBe(mockExpenseData.id);
      expect(finance.id).toBe(mockExpenseData.id);
      expect(clientRequest.id).toBe(mockExpenseData.id);
    });

    it('should have consistent total amount across all three views', () => {
      const task = viewService.expenseToTask(mockExpenseData);
      const finance = viewService.expenseToFinanceItem(mockExpenseData);
      const clientRequest = viewService.expenseToClientRequest(mockExpenseData);

      expect(task.metadata.totalAmount).toBe(1500);
      expect(finance.totalAmount).toBe(1500);
      expect(clientRequest.amount).toBe(1500);
    });

    it('should have consistent paid amount across task and finance views', () => {
      const task = viewService.expenseToTask(mockExpenseData);
      const finance = viewService.expenseToFinanceItem(mockExpenseData);

      expect(task.metadata.paidAmount).toBe(500);
      expect(finance.paidAmount).toBe(500);
    });

    it('should have consistent remaining amount across task and finance views', () => {
      const task = viewService.expenseToTask(mockExpenseData);
      const finance = viewService.expenseToFinanceItem(mockExpenseData);

      expect(task.metadata.remainingAmount).toBe(1000);
      expect(finance.remainingAmount).toBe(1000);
    });

    it('should have consistent item count in finance and client request views', () => {
      const finance = viewService.expenseToFinanceItem(mockExpenseData);
      const clientRequest = viewService.expenseToClientRequest(mockExpenseData);

      expect(finance.items.length).toBe(3);
      expect(clientRequest.items.length).toBe(3);
    });
  });

  describe('Task View Transformation', () => {
    it('should map PENDING status to BEKLIYOR', () => {
      const task = viewService.expenseToTask({ ...mockExpenseData, status: 'PENDING' });
      expect(task.status).toBe('BEKLIYOR');
    });

    it('should map PAID status to YAPILDI', () => {
      const task = viewService.expenseToTask({ ...mockExpenseData, status: 'PAID' });
      expect(task.status).toBe('YAPILDI');
    });

    it('should map CANCELLED status to IPTAL', () => {
      const task = viewService.expenseToTask({ ...mockExpenseData, status: 'CANCELLED' });
      expect(task.status).toBe('IPTAL');
    });

    it('should set HIGH priority for BLOCKING expenses', () => {
      const task = viewService.expenseToTask({ ...mockExpenseData, gateType: 'BLOCKING', status: 'PENDING' });
      expect(task.priority).toBe('HIGH');
    });

    it('should set URGENT priority for OVERDUE expenses', () => {
      const task = viewService.expenseToTask({ ...mockExpenseData, status: 'OVERDUE' });
      expect(task.priority).toBe('URGENT');
    });

    it('should include stage code in metadata', () => {
      const task = viewService.expenseToTask(mockExpenseData);
      expect(task.metadata.stageCode).toBe('OPENING');
    });

    it('should format title based on stage code', () => {
      const task = viewService.expenseToTask(mockExpenseData);
      expect(task.title).toContain('Takip açılış masrafları');
    });
  });

  describe('Finance View Transformation', () => {
    it('should include all expense items with amounts', () => {
      const finance = viewService.expenseToFinanceItem(mockExpenseData);

      expect(finance.items).toHaveLength(3);
      expect(finance.items[0].code).toBe('BASVURMA_HARCI');
      expect(finance.items[0].finalAmount).toBe(738.50);
    });

    it('should include all payments', () => {
      const finance = viewService.expenseToFinanceItem(mockExpenseData);

      expect(finance.payments).toHaveLength(1);
      expect(finance.payments[0].amount).toBe(500);
      expect(finance.payments[0].method).toBe('BANK_TRANSFER');
    });

    it('should calculate remaining amount correctly', () => {
      const finance = viewService.expenseToFinanceItem(mockExpenseData);
      expect(finance.remainingAmount).toBe(finance.totalAmount - finance.paidAmount);
    });
  });

  describe('Client Request View Transformation', () => {
    it('should map PAID status to TAMAMLANDI', () => {
      const clientRequest = viewService.expenseToClientRequest({ ...mockExpenseData, status: 'PAID' });
      expect(clientRequest.status).toBe('TAMAMLANDI');
    });

    it('should map PARTIAL status to KISMI', () => {
      const clientRequest = viewService.expenseToClientRequest({ ...mockExpenseData, status: 'PARTIAL' });
      expect(clientRequest.status).toBe('KISMI');
    });

    // Bilinçli güncelleme (güvenlik paketi 01 / P2; önceki ad: "should include payment info with IBAN"): büro IBAN'ı
    // müvekkil talebi görünümünde YOK — ödeme bilgisi yalnız açıklamadır. Masraf e-postası IBAN'ı kendi yolundan alır.
    it('should not include office IBAN in payment info (description only)', () => {
      const clientRequest = viewService.expenseToClientRequest(mockExpenseData);
      expect(clientRequest.paymentInfo).toEqual({ description: '2024/12345 - Masraf' });
      expect(Object.keys(clientRequest.paymentInfo)).not.toContain('iban');
    });

    describe('three-view / client requests: office default bank account is not read or returned', () => {
      const OFFICE_IBAN = 'TR00 0000 0000 0000 0000 0000 01';
      let officeFindFirst: jest.Mock;

      beforeEach(() => {
        // Büroda varsayılan hesap VAR: eski kod bu satırı okuyup yanıta koyuyordu
        officeFindFirst = jest.fn().mockResolvedValue({ bankAccounts: [{ iban: OFFICE_IBAN }] });
        mockPrismaService.office = { findFirst: officeFindFirst };
        mockPrismaService.expensePayment.findMany = jest.fn().mockResolvedValue(mockExpenseData.payments);
        // F07 R03 PR-5: üç görünüm okuması talebin gönderim kanıtını, ters kayıtlarını ve ödeme denetim kayıtlarını da okur (burada iz yok).
        mockPrismaService.clientNotification = { findFirst: jest.fn().mockResolvedValue(null) };
        mockPrismaService.expensePaymentReversal = { findMany: jest.fn().mockResolvedValue([]) };
        mockPrismaService.expenseAuditLog.findMany = jest.fn().mockResolvedValue([]);
      });

      afterEach(() => {
        delete mockPrismaService.office;
        delete mockPrismaService.expensePayment.findMany;
        delete mockPrismaService.clientNotification;
        delete mockPrismaService.expensePaymentReversal;
        delete mockPrismaService.expenseAuditLog.findMany;
      });

      const expectNoOfficeIban = (clientRequests: ExpenseClientRequestView[]) => {
        expect(clientRequests).toHaveLength(1);
        for (const clientRequest of clientRequests) {
          expect(clientRequest.paymentInfo).toEqual({ description: '2024/12345 - Masraf' });
          expect(JSON.stringify(clientRequest)).not.toContain(OFFICE_IBAN);
        }
        expect(officeFindFirst).not.toHaveBeenCalled();
      };

      it('getThreeViewData (GET /expense-requests/:id/three-view)', async () => {
        mockPrismaService.expenseRequest.findFirst.mockResolvedValueOnce(mockExpenseData);
        const data = await viewService.getThreeViewData('tenant-1', 'exp-1');
        expectNoOfficeIban([data.clientRequest]);
      });

      it('getThreeViewDataForCase (GET /expense-requests/case/:caseId/three-view)', async () => {
        mockPrismaService.expenseRequest.findMany.mockResolvedValueOnce([mockExpenseData]);
        const data = await viewService.getThreeViewDataForCase('tenant-1', 'case-1');
        expectNoOfficeIban(data.map((entry) => entry.clientRequest));
      });

      it('getExpenseClientRequests (GET /expense-requests/client/:clientId/requests)', async () => {
        mockPrismaService.expenseRequest.findMany.mockResolvedValueOnce([mockExpenseData]);
        expectNoOfficeIban(await viewService.getExpenseClientRequests('tenant-1', 'client-1'));
      });
    });

    it('should include case file number in payment description', () => {
      const clientRequest = viewService.expenseToClientRequest(mockExpenseData);
      expect(clientRequest.paymentInfo.description).toContain('2024/12345');
    });

    it('should show remaining amount in content when partially paid', () => {
      const clientRequest = viewService.expenseToClientRequest(mockExpenseData);
      expect(clientRequest.content).toContain('Kalan');
    });

    // İnceleme F-2 (nihai kapanış B02): ortak kalan BİLİNİYOR ve toplamdan küçükse (0 dahil) müvekkil talebi metni bunu
    // yazar; tam mahsupla kapanmış talep, hiç ödenmemiş taleple aynı metni vermez. Durum alanı DEĞİŞMEZ.
    describe('müvekkil talebi metni — ortak kalan 0 iken de ayırt edilir (inceleme F-2; FINAL R03 B02-EK-3 / K-EK-05)', () => {
      const unpaid = { ...mockExpenseData, status: 'SENT', paidTotal: new Decimal(0), payments: [] };
      const withRemaining = (expense: any, remaining: number) => viewService.expenseToClientRequest(expense, { remaining: new Decimal(remaining) });

      it('tam mahsup (ödeme yok, ortak kalan 0): kalan 0,00 ve kapanış yazılır; talep tamamlanmış görünür, dokunulmamış talepten farklıdır', () => {
        const untouched = withRemaining(unpaid, 1500);
        const offsetClosed = withRemaining(unpaid, 0);
        expect(untouched.content).toBe('Takip Açılış Masrafları - 1.500,00 TL');
        expect(offsetClosed.content).toBe('Takip Açılış Masrafları - 1.500,00 TL (Kalan: 0,00 TL; mahsup / iade ile kapandı)');
        expect([untouched.status, offsetClosed.status]).toEqual(['BEKLIYOR', 'TAMAMLANDI']);
        expect(offsetClosed.amount).toBe(1500);
      });

      it('fazla uygulama (ortak kalan eksi): kırpılmış 0,00 yazılır, eksi tutar yazılmaz', () => {
        expect(withRemaining(unpaid, -200).content).toBe('Takip Açılış Masrafları - 1.500,00 TL (Kalan: 0,00 TL; mahsup / iade ile kapandı)');
      });

      it('karma kapanış (kısmi ödeme + mahsup, ortak kalan 0): kalan 0,00 ve kapanış yazılır; talep tamamlanmış görünür; kalan varken KISMI kalır', () => {
        const mixed = withRemaining({ ...mockExpenseData, status: 'PARTIAL' }, 0);
        expect(mixed.content).toBe('Takip Açılış Masrafları - 1.500,00 TL (Kalan: 0,00 TL; mahsup / iade ile kapandı)');
        expect(mixed.status).toBe('TAMAMLANDI');
        const open = withRemaining({ ...mockExpenseData, status: 'PARTIAL' }, 300);
        expect([open.content, open.status]).toEqual(['Takip Açılış Masrafları - 1.500,00 TL (Kalan: 300,00 TL)', 'KISMI']);
      });

      it('dövizli talepte kalan talebin para birimiyle yazılır', () => {
        expect(withRemaining({ ...unpaid, currency: 'USD' }, 0).content).toBe('Takip Açılış Masrafları - 1.500,00 USD (Kalan: 0,00 USD; mahsup / iade ile kapandı)');
      });

      it('karşı örnekler: tam ÖDENMİŞ talep (TAMAMLANDI) ve ek bilgi verilmeyen çağrı eskisiyle aynıdır', () => {
        const paid = { ...mockExpenseData, status: 'PAID', paidTotal: new Decimal(1500) };
        const paidView = withRemaining(paid, 0);
        expect([paidView.content, paidView.status]).toEqual(['Takip Açılış Masrafları - 1.500,00 TL', 'TAMAMLANDI']);
        // Ek bilgi yok: eski kural (yalnız kısmi ödemede kalan yazılır).
        expect(viewService.expenseToClientRequest(unpaid).content).toBe('Takip Açılış Masrafları - 1.500,00 TL');
        expect(viewService.expenseToClientRequest(paid).content).toBe('Takip Açılış Masrafları - 1.500,00 TL');
        expect(viewService.expenseToClientRequest(mockExpenseData).content).toBe('Takip Açılış Masrafları - 1.500,00 TL (Kalan: 1.000,00 TL)');
        // Ortak kalan pozitif ve toplamdan küçük: eskisi gibi yazılır.
        expect(withRemaining(unpaid, 500).content).toBe('Takip Açılış Masrafları - 1.500,00 TL (Kalan: 500,00 TL)');
      });
    });
  });

  describe('Edge Cases', () => {
    it('should handle expense with no items', () => {
      const expenseNoItems = { ...mockExpenseData, requestItems: [], payments: [] };
      
      const task = viewService.expenseToTask(expenseNoItems);
      const finance = viewService.expenseToFinanceItem(expenseNoItems);
      const clientRequest = viewService.expenseToClientRequest(expenseNoItems);

      expect(task).toBeDefined();
      expect(finance.items).toHaveLength(0);
      expect(clientRequest.items).toHaveLength(0);
    });

    it('should handle expense with no stage code', () => {
      const expenseNoStage = { ...mockExpenseData, stageCode: null };
      
      const task = viewService.expenseToTask(expenseNoStage);
      expect(task.title).toContain('Masraf talebi');
    });

    it('should handle fully paid expense', () => {
      const fullyPaid = { 
        ...mockExpenseData, 
        status: 'PAID', 
        paidTotal: new Decimal(1500),
        paidAt: new Date(),
      };
      
      const task = viewService.expenseToTask(fullyPaid);
      const clientRequest = viewService.expenseToClientRequest(fullyPaid);

      expect(task.status).toBe('YAPILDI');
      expect(task.metadata.remainingAmount).toBe(0);
      expect(clientRequest.status).toBe('TAMAMLANDI');
    });
  });
});


describe('Property 6: Task Completion on Payment', () => {
  let service: ExpenseRequestService;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockJournalWriter.write.mockReset();
    mockJournalWriter.write.mockResolvedValue(defaultJournalWriteResult);
    // F07 R03 PR-1: ödeme tavanı artık ortak kalan hesabını çağırır. Önceki describe'ların bu ortak taklitte bıraktığı sabit
    // dönüş (0) burada temizlenir; varsayılan davranış dosya başındakiyle aynıdır (toplam − ödenen).
    mockClientSettlementReadService.computeExpenseRemaining.mockReset();
    mockClientSettlementReadService.computeExpenseRemaining.mockImplementation((_prisma, _tenantId, _expenseRequestId, totalAmount, paidTotal) =>
      Promise.resolve(totalAmount.minus(paidTotal)));
    mockPrismaService.expensePayment.create.mockResolvedValue({ id: 'pay-default', createdAt: PAYMENT_CREATED_AT });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ExpenseRequestService,
        ExpenseGateService,
        ExpenseCalculatorService,
        { provide: PrismaService, useValue: mockPrismaService },
        { provide: ClientSettlementReadService, useValue: mockClientSettlementReadService },
        { provide: CaseBalanceService, useValue: mockCaseBalanceService },
        { provide: AccountingJournalWriterService, useValue: mockJournalWriter },
        { provide: TariffService, useValue: mockTariffService },
        { provide: ExpenseNotificationService, useValue: mockExpenseNotificationService },
        { provide: NotificationDispatcherService, useValue: mockDispatcher },
        { provide: OfficeService, useValue: mockOffice },
      ],
    }).compile();

    service = module.get<ExpenseRequestService>(ExpenseRequestService);
  });

  /**
   * Property: For any ExpenseRequest that transitions to PAID status,
   * the associated task should automatically be marked as completed.
   */
  it('should complete associated task when expense is fully paid', async () => {
    const requestWithTask = {
      ...mockExpenseRequest,
      totalAmount: new Decimal(1000),
      paidTotal: new Decimal(500),
      taskId: 'task-123',
    };
    
    mockPrismaService.expenseRequest.findFirst.mockResolvedValue(requestWithTask);
    mockPrismaService.expenseRequest.update.mockResolvedValue({
      ...requestWithTask,
      paidTotal: new Decimal(1000),
      status: 'PAID',
    });
    mockPrismaService.$queryRaw.mockImplementation((strings: TemplateStringsArray) => Promise.resolve(
      strings.join('?').includes(BROKEN_SHARE_SQL) ? [] : strings.join('?').includes('FROM "Task"') ? [{ id: 'task-123', status: 'IN_PROGRESS' }] : [{ id: 'exp-1' }],
    ));
    mockPrismaService.task = {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([{ id: 'task-123' }]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    };

    const payment: PaymentInput = {
        idempotencyKey: 'stable-payment-key',
      amount: 500,
      paymentDate: new Date(),
      method: 'BANK_TRANSFER',
    };

    await service.recordPayment('tenant-1', 'exp-1', payment, 'user-1');

    expect(mockPrismaService.taskHistoryEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ taskId: 'task-123', tenantId: 'tenant-1', eventType: 'STATUS_CHANGED',
        actorType: 'SYSTEM', actorUserId: null, authoritySource: 'SYSTEM_PRODUCER',
        fromValue: 'IN_PROGRESS', toValue: 'COMPLETED', details: { producer: 'EXPENSE_PAYMENT' } }),
    });
    // Task should be updated to COMPLETED
    expect(mockPrismaService.task.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        // F07 R03 PR-4: kapanış koşulludur — yalnız bu talebe bağlı, açık (tamamlanmamış / iptal edilmemiş / Kontrolde olmayan) görev.
        where: { ...closableExpenseFollowupTasksWhere('tenant-1', { id: 'exp-1', caseId: 'case-1', taskId: 'task-123' }), id: 'task-123' },
        data: expect.objectContaining({
          status: 'COMPLETED',
        }),
      })
    );
  });

  it('should not complete task when expense is partially paid', async () => {
    const requestWithTask = {
      ...mockExpenseRequest,
      totalAmount: new Decimal(1000),
      paidTotal: new Decimal(0),
      taskId: 'task-123',
    };
    
    mockPrismaService.expenseRequest.findFirst.mockResolvedValue(requestWithTask);
    mockPrismaService.expenseRequest.update.mockResolvedValue({
      ...requestWithTask,
      paidTotal: new Decimal(300),
      status: 'PARTIAL',
    });
    mockPrismaService.task = {
      updateMany: jest.fn(),
    };

    const payment: PaymentInput = {
        idempotencyKey: 'stable-payment-key',
      amount: 300,
      paymentDate: new Date(),
      method: 'BANK_TRANSFER',
    };

    await service.recordPayment('tenant-1', 'exp-1', payment, 'user-1');

    // Task should NOT be updated
    expect(mockPrismaService.task.updateMany).not.toHaveBeenCalled();
  });

  it('should handle expense without associated task gracefully', async () => {
    const requestWithoutTask = {
      ...mockExpenseRequest,
      totalAmount: new Decimal(1000),
      paidTotal: new Decimal(500),
      taskId: null, // No associated task
    };
    
    mockPrismaService.expenseRequest.findFirst.mockResolvedValue(requestWithoutTask);
    mockPrismaService.expenseRequest.update.mockResolvedValue({
      ...requestWithoutTask,
      paidTotal: new Decimal(1000),
      status: 'PAID',
    });
    mockPrismaService.task = {
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn(),
    };

    const payment: PaymentInput = {
        idempotencyKey: 'stable-payment-key',
      amount: 500,
      paymentDate: new Date(),
      method: 'BANK_TRANSFER',
    };

    // Should not throw
    await expect(
      service.recordPayment('tenant-1', 'exp-1', payment, 'user-1')
    ).resolves.toBeDefined();

    // F07 R03 PR-4 (§3.8): `taskId` bağı olmasa da tam ödeme, talebe ANAHTARLA bağlı açık takip / gecikme görevlerini
    // koşullu kapatır; kimlik dalı yoktur (bağlı görev yoksa 0 satır etkilenir, hata değildir).
    expect(mockPrismaService.task.updateMany).not.toHaveBeenCalled();
    expect(mockPrismaService.task.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: closableExpenseFollowupTasksWhere('tenant-1', { id: 'exp-1', caseId: 'case-1', taskId: null }) }),
    );
  });
});


describe('getExpenseSummaryForCase - clientId filtresi (TM3 Faz7-V)', () => {
  let service: ExpenseRequestService;

  beforeEach(async () => {
    jest.clearAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ExpenseRequestService,
        ExpenseGateService,
        ExpenseCalculatorService,
        { provide: PrismaService, useValue: mockPrismaService },
        { provide: ClientSettlementReadService, useValue: mockClientSettlementReadService },
        { provide: CaseBalanceService, useValue: mockCaseBalanceService },
        { provide: AccountingJournalWriterService, useValue: mockJournalWriter },
        { provide: TariffService, useValue: mockTariffService },
        { provide: ExpenseNotificationService, useValue: mockExpenseNotificationService },
        { provide: NotificationDispatcherService, useValue: mockDispatcher },
        { provide: OfficeService, useValue: mockOffice },
      ],
    }).compile();
    service = module.get<ExpenseRequestService>(ExpenseRequestService);
  });

  it('clientId verilince where.clientId ile filtreler (seçili müvekkil masrafı)', async () => {
    mockPrismaService.expenseRequest.findMany.mockResolvedValue([
      { totalAmount: new Decimal(1431.1), paidTotal: new Decimal(0), status: 'PENDING', gateType: 'BLOCKING' },
    ]);

    const res = await service.getExpenseSummaryForCase('t1', 'case-1', 'client-1');

    expect(mockPrismaService.expenseRequest.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ tenantId: 't1', caseId: 'case-1', clientId: 'client-1', status: { not: 'CANCELLED' } }),
      }),
    );
    expect(res.totalRequested).toBeCloseTo(1431.1, 2);
    expect(res.totalPaid).toBe(0);
    expect(res.totalPending).toBeCloseTo(1431.1, 2);
  });

  it('clientId verilmeyince where.clientId YOK (dosya-geneli, geri uyumlu)', async () => {
    mockPrismaService.expenseRequest.findMany.mockResolvedValue([]);

    await service.getExpenseSummaryForCase('t1', 'case-1');

    const where = mockPrismaService.expenseRequest.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({ tenantId: 't1', caseId: 'case-1' });
    expect(where.clientId).toBeUndefined();
  });

  // K-EK-06: alan listesi aynı kalır; bekleyen iki toplam artık ortak kalandandır (önceden toplam − ödenen: 800).
  it('CL-R12 / K-EK-06: legacy field list remains exact; pending totals come from the canonical remaining', async () => {
    mockPrismaService.expenseRequest.findMany.mockResolvedValue([
      { id: 'er', currency: 'TRY', totalAmount: new Decimal(1000), paidTotal: new Decimal(200), status: 'PARTIAL', gateType: 'BLOCKING' },
    ]);
    mockClientSettlementReadService.computeExpenseRemaining.mockResolvedValueOnce(new Decimal(470));
    expect(await service.getExpenseSummaryForCase('t1', 'case-1', 'client-1')).toEqual({
      totalRequested: 1000, totalPaid: 200, totalPending: 470, requestCount: 1, paidCount: 0, pendingCount: 1, blockingUnpaid: 470,
    });
    expect(mockClientSettlementReadService.computeExpenseRemaining).toHaveBeenCalledTimes(1);
  });

  it('CL-R12: real Nest DI resolves the canonical reader; opt-in adds only the explicit-currency remaining', async () => {
    const a = { id: 'er-a', currency: 'TRY', totalAmount: new Decimal(1000), paidTotal: new Decimal(200), status: 'PARTIAL', gateType: 'BLOCKING' };
    mockPrismaService.expenseRequest.findMany.mockResolvedValue([
      a, { ...a, id: 'er-usd', currency: 'USD', totalAmount: new Decimal(500), paidTotal: new Decimal(0) },
    ]);
    mockClientSettlementReadService.computeExpenseRemaining.mockResolvedValueOnce(new Decimal(470));
    const res = await service.getExpenseSummaryForCase('t1', 'case-1', 'client-1', 'TRY');
    expect(res).toEqual({ totalRequested: 1500, totalPaid: 200, totalPending: 970, requestCount: 2, paidCount: 0, pendingCount: 2, blockingUnpaid: 970, expenseUnpaid: '470', expenseUnpaidCurrency: 'TRY' });
    expect(mockClientSettlementReadService.computeExpenseRemaining).toHaveBeenCalledTimes(2); // her talep bir kez okunur
    expect(mockClientSettlementReadService.computeExpenseRemaining).toHaveBeenCalledWith(mockPrismaService, 't1', 'er-a', a.totalAmount, a.paidTotal);
    expect(Reflect.getMetadata('self:paramtypes', ExpenseRequestService)).toContainEqual(expect.objectContaining({ param: ClientSettlementReadService }));
  });

  it.each(['0', '-10', '66.66'])('CL-R12: preserves raw canonical remaining %s', async (amount) => {
    mockPrismaService.expenseRequest.findMany.mockResolvedValue([
      { id: 'er', currency: 'TRY', totalAmount: new Decimal(100), paidTotal: new Decimal(0), status: 'SENT', gateType: 'BLOCKING' },
    ]);
    mockClientSettlementReadService.computeExpenseRemaining.mockResolvedValueOnce(new Decimal(amount));
    expect((await service.getExpenseSummaryForCase('t1', 'case-1', 'client-1', 'TRY')).expenseUnpaid).toBe(amount);
  });

  it.each(['', 'try', 'TRY,USD', undefined])('CL-R12: invalid opt-in currency/client fails before reads (%s)', async (currency) => {
    await expect(service.getExpenseSummaryForCase('t1', 'case-1', currency === undefined ? undefined : 'client-1', currency ?? 'TRY')).rejects.toMatchObject({ status: 400 });
    expect(mockPrismaService.expenseRequest.findMany).not.toHaveBeenCalled();
    expect(mockClientSettlementReadService.computeExpenseRemaining).not.toHaveBeenCalled();
  });

  it('CL-R12: missing canonical reader fails closed only for opt-in, not the legacy call', async () => {
    (service as any).settlementRead = undefined;
    mockPrismaService.expenseRequest.findMany.mockResolvedValue([]);
    await expect(service.getExpenseSummaryForCase('t1', 'case-1', 'client-1', 'TRY')).rejects.toMatchObject({ status: 503 });
    expect(mockPrismaService.expenseRequest.findMany).not.toHaveBeenCalled();
    expect((await service.getExpenseSummaryForCase('t1', 'case-1', 'client-1')).totalPending).toBe(0);
  });
});
