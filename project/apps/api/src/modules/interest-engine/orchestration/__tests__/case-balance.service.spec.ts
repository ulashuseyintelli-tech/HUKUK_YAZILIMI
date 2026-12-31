/**
 * G4c-1 CaseBalanceService testleri — compute-on-demand orkestrasyon (gerçek engine + mock prisma/RateProvider).
 * ADDITIVE/READ-ONLY: prisma write çağrılmaz; trigger/persist yok.
 */

import { ClaimItemStatus } from '@prisma/client';
import { CaseBalanceService } from '../case-balance.service';
import { InterestEngineService } from '../../interest-engine.service';
import { PolicyGateV2Service } from '../../policy-gate/policy-gate-v2.service';
import { SegmentBuilderService } from '../../segments/segment-builder.service';
import { AllocationEngineService } from '../../allocation/allocation-engine.service';
import { TBK100AllocatorService } from '../../allocation/tbk100-allocator.service';
import { ClaimPriorityService } from '../../allocation/claim-priority.service';
import { LegalReportRendererService } from '../../reporter/legal-report-renderer.service';
import { SegmentReporterService } from '../../reporter/segment-reporter.service';
import { AuditWriterService } from '../../audit/audit-writer.service';
import { VersionPinningService } from '../../version/version-pinning.service';
import { InterestTypeCode } from '../../types/domain.types';
import { toCaseBalanceDisplay } from '../case-balance-display';
import { RateSourceType } from '../../rates/rate-entry.entity';

function realEngine(): InterestEngineService {
  const policyGate = new PolicyGateV2Service();
  const segmentBuilder = new SegmentBuilderService();
  const allocationEngine = new AllocationEngineService(new TBK100AllocatorService(), new ClaimPriorityService());
  const reportRenderer = new LegalReportRendererService(new SegmentReporterService());
  const auditWriter = new AuditWriterService();
  auditWriter.clearAll();
  return new InterestEngineService(policyGate, segmentBuilder, allocationEngine, reportRenderer, auditWriter, new VersionPinningService());
}

function legalRate() {
  return [{ id: 'r1', interestType: InterestTypeCode.LEGAL_3095, validFrom: '2025-01-01', validTo: null, annualRate: 0.24, source: RateSourceType.TCMB, versionHash: 'h1', createdAt: '2025-01-01T00:00:00Z' }];
}

interface MockPrisma {
  case: { findFirst: jest.Mock };
  claimItem: { findMany: jest.Mock };
  ledgerEntry: { findMany: jest.Mock };
  collection: { findMany: jest.Mock };
  collectionOverpayment: { findMany: jest.Mock };
  icrabotTimelineEntry: { findMany: jest.Mock };
  due: { findMany: jest.Mock };
  claimFormationSnapshot: { findMany: jest.Mock };
}

function setup(opts: {
  caseRow?: {
    interestType: string | null;
    interestStartDate: Date | null;
    caseDate?: Date | null;
  } | null;
  claimItems?: unknown[];
  ledger?: unknown[];
  collections?: unknown[];
  overpayments?: unknown[];
  blockedOverpaymentEvents?: unknown[];
  dues?: unknown[];
  rates?: unknown[];
  /** K3-L TK-10: güncel politika bekletmeli oluşum kayıtları ({claimItemId}) */
  policyHoldSnapshots?: unknown[];
}) {
  const claimItems = opts.claimItems ?? [];
  const prisma: MockPrisma = {
    case: {
      findFirst: jest.fn().mockResolvedValue(
        opts.caseRow === undefined
          ? { interestType: null, interestStartDate: null, caseDate: null }
          : opts.caseRow,
      ),
    },
    claimItem: {
      findMany: jest.fn().mockImplementation(async (args?: any) => {
        const excludedStatus = args?.where?.status?.not ?? args?.where?.OR?.[0]?.status?.not;
        return excludedStatus
          ? claimItems.filter((item: any) => item.status !== excludedStatus)
          : claimItems;
      }),
    },
    ledgerEntry: { findMany: jest.fn().mockResolvedValue(opts.ledger ?? mahsubu(opts.collections ?? [])) },
    collection: { findMany: jest.fn().mockResolvedValue(opts.collections ?? []) },
    collectionOverpayment: { findMany: jest.fn().mockResolvedValue(opts.overpayments ?? []) },
    icrabotTimelineEntry: { findMany: jest.fn().mockResolvedValue(opts.blockedOverpaymentEvents ?? []) },
    due: { findMany: jest.fn().mockResolvedValue(opts.dues ?? []) },
    claimFormationSnapshot: { findMany: jest.fn().mockResolvedValue(opts.policyHoldSnapshots ?? []) },
  };
  const rateProvider = { getRatesForPeriod: jest.fn().mockResolvedValue(opts.rates ?? []) };
  const engine = realEngine();
  const computeBalanceSpy = jest.spyOn(engine, 'computeBalance');
  const service = new CaseBalanceService(prisma as never, rateProvider as never, engine);
  return { service, prisma, rateProvider, computeBalanceSpy };
}

const principal = (p: Record<string, unknown> = {}) => ({
  id: 'p1', itemType: 'PRINCIPAL', demandedAmount: 10000, amount: 10000, currency: 'TRY',
  interestType: 'YASAL', interestRate: null, interestStartDate: new Date('2025-01-01'),
  status: 'ACTIVE', metadata: null, ...p,
});
const collection = (p: Record<string, unknown> = {}) => ({
  id: 'c1', status: 'CONFIRMED', cancelledAt: null, amount: 2000, currency: 'TRY',
  date: new Date('2025-03-01'), sourceType: 'BANKA', channel: null, ...p,
});

/** Soru 50-A: tahsilatın mahsup (defter) kaydı; kaydı olmayan onaylı tahsilat hesabı durdurur. */
const mahsubu = (rows: readonly unknown[]) => (rows as { id: string; amount: number; currency: string; date: Date }[]).map((row) => ({
  id: `defter-${row.id}`, entryType: 'PAYMENT', status: 'CONFIRMED', amount: row.amount, currency: row.currency,
  entryDate: row.date, effectiveDate: null, sourceType: 'BANKA', reversesLedgerEntryId: null, collectionId: row.id,
}));

describe('CaseBalanceService (G4c-1)', () => {
  it('happy: principal(YASAL) + collection + variable rate → result, source LEDGER', async () => {
    const { service, rateProvider } = setup({ claimItems: [principal()], collections: [collection()], rates: legalRate() });
    const res = await service.computeCaseBalance('t1', 'case1', '2025-06-01');
    expect(res.source).toBe('LEDGER');
    expect(res.currencyResults).toHaveLength(1);
    expect(res.currencyResults[0].currency).toBe('TRY');
    expect(res.currencyResults[0].result).not.toBeNull();
    expect(res.currencyResults[0].result!.totalInterest).toBeGreaterThanOrEqual(0);
    expect(rateProvider.getRatesForPeriod).toHaveBeenCalledTimes(1);
  });

  it('soru 50-A: mahsup kaydı olmayan onaylı tahsilat aynı para biriminde de hesabı durdurur; hesap gününden sonraki durdurmaz', async () => {
    const run = (asOf: string) => setup({ claimItems: [principal()], ledger: [], collections: [collection()], rates: legalRate() }).service.computeCaseBalance('t1', 'case1', asOf);
    const stopped = await run('2025-06-01');
    expect(stopped.currencyResults).toEqual([expect.objectContaining({ currency: 'TRY', result: null, skippedReason: 'INTEREST_UNRESOLVED' })]);
    expect(stopped.unsimulatedPrincipals).toMatchObject([{ reasonCode: 'COLLECTION_ALLOCATION_MISSING', accruedInterest: null }]);
    expect(stopped.diagnostics.perCurrency).toContainEqual(expect.objectContaining({ code: 'COLLECTION_ALLOCATION_MISSING', message: expect.stringMatching(/mahsup kaydı olmayan eski tahsilat/) }));
    expect((await run('2025-02-28')).currencyResults[0].result).not.toBeNull();
  });

  it('ADR-014 PR-7: persisted fee projection source is carried separately without formula or zero fallback', async () => {
    const feeItem = {
      ...principal({
        id: 'fee-try',
        itemType: 'FEE',
        demandedAmount: 75.25,
        amount: 75.25,
        interestType: null,
        interestStartDate: null,
      }),
    };
    const { service } = setup({
      claimItems: [principal(), feeItem],
      rates: legalRate(),
    });

    const res = await service.computeCaseBalance('t1', 'case1', '2025-06-01');

    expect(res.projections.costs).toEqual({ HARC: 75.25 });
    expect(res.feeProjection).toMatchObject({
      status: 'AVAILABLE',
      authority: 'SOURCE_PROJECTION_ONLY',
      policyStatus: 'OWNER_GATED',
      currency: 'TRY',
      totalProjectedAmount: 75.25,
    });
    expect(res.feeProjection.groups[0].lines).toEqual([
      expect.objectContaining({
        sourceItemId: 'fee-try',
        amount: 75.25,
        currency: 'TRY',
        source: 'PERSISTED_CLAIM_ITEM',
      }),
    ]);
    expect(res.currencyResults[0].result).not.toBeNull();
  });

  it('ADR-014 PR-5: tenant-scoped Case.caseDate enforcement boundary olarak computeBalance requestine taşınır', async () => {
    const { service, prisma, computeBalanceSpy } = setup({
      caseRow: {
        interestType: null,
        interestStartDate: null,
        caseDate: new Date('2025-03-01T00:00:00.000Z'),
      },
      claimItems: [principal({ interestStartDateProvenance: 'CONTRACTUAL_DUE_DATE' })],
      rates: legalRate(),
    });

    const result = await service.computeCaseBalance('t1', 'case1', '2025-06-01');

    expect(prisma.case.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'case1', tenantId: 't1' },
      select: expect.objectContaining({ caseDate: true }),
    }));
    expect(computeBalanceSpy.mock.calls[0][0].enforcementDate).toBe('2025-03-01');
    expect(result.currencyResults[0].result).toMatchObject({
      preEnforcementInterest: expect.any(Number),
      postEnforcementInterest: expect.any(Number),
    });
  });

  it('ALC-AUTH-3B: grossPrincipal = ClaimBucket amount toplamı (demandedAmount??amount), ödemeden/allocation-den bağımsız', async () => {
    const { service } = setup({
      claimItems: [principal({ demandedAmount: 200000, amount: 200000 })],
      ledger: [
        { id: 'L1', entryType: 'PAYMENT', status: 'CONFIRMED', amount: 220000, currency: 'TRY', entryDate: new Date('2025-06-01'), effectiveDate: null, sourceType: 'BANKA' },
      ],
      collections: [],
      rates: legalRate(),
    });
    const res = await service.computeCaseBalance('t1', 'case1', '2025-06-01');
    expect(res.currencyResults).toHaveLength(1);
    // Ödeme (220.000) anaparayı (200.000) aşsa/tam kapatsa bile grossPrincipal HİÇ değişmez —
    // bu, allocation-sonrası kalan anaparadan (finalDebtStates.principal) tamamen bağımsızdır.
    expect(res.currencyResults[0].grossPrincipal).toBe(200000);
  });

  it('ledger-first: confirmed PAYMENT ledger varsa source LEDGER', async () => {
    const { service } = setup({
      claimItems: [principal()],
      ledger: [{ id: 'L1', entryType: 'PAYMENT', status: 'CONFIRMED', amount: 500, currency: 'TRY', entryDate: new Date('2025-03-10'), effectiveDate: null, sourceType: 'BANKA' }],
      collections: [collection()],
      rates: legalRate(),
    });
    const res = await service.computeCaseBalance('t1', 'case1', '2025-06-01');
    expect(res.source).toBe('LEDGER');
  });

  it('ADR-014 PR-1B regression: matching REVERSAL restores the pre-payment balance', async () => {
    const tenantId = 'tenant-pr1a';
    const caseId = 'case-pr1a';
    const asOfDate = '2025-06-01';
    const confirmedPayment = {
      id: 'ledger-payment-pr1a',
      tenantId,
      caseId,
      entryType: 'PAYMENT',
      status: 'CONFIRMED',
      amount: 2000,
      currency: 'TRY',
      entryDate: new Date('2025-03-01T00:00:00.000Z'),
      effectiveDate: null,
      sourceType: 'BANKA',
      collectionId: 'collection-pr1a',
    };
    const matchingReversal = {
      id: 'ledger-reversal-pr1a',
      tenantId,
      caseId,
      entryType: 'REVERSAL',
      status: 'CONFIRMED',
      amount: -2000,
      currency: 'TRY',
      entryDate: new Date('2025-03-02T00:00:00.000Z'),
      effectiveDate: null,
      sourceType: 'COLLECTION_CANCEL',
      reversesLedgerEntryId: confirmedPayment.id,
    };

    const { service: prePaymentService } = setup({
      claimItems: [principal()],
      ledger: [],
      collections: [],
      rates: legalRate(),
    });
    const prePayment = await prePaymentService.computeCaseBalance(tenantId, caseId, asOfDate);

    const { service: paidService } = setup({
      claimItems: [principal()],
      ledger: [confirmedPayment],
      collections: [collection({ id: 'collection-pr1a', amount: 2000 })],
      rates: legalRate(),
    });
    const paid = await paidService.computeCaseBalance(tenantId, caseId, asOfDate);

    const { service: cancelledService, prisma, computeBalanceSpy } = setup({
      claimItems: [principal()],
      ledger: [confirmedPayment, matchingReversal],
      collections: [
        collection({
          id: 'collection-pr1a',
          amount: 2000,
          status: 'CANCELLED',
          cancelledAt: new Date('2025-03-02T00:00:00.000Z'),
        }),
      ],
      rates: legalRate(),
    });
    const cancelled = await cancelledService.computeCaseBalance(tenantId, caseId, asOfDate);

    const prePaymentDue = prePayment.currencyResults[0].result!.totalDue;
    const paidDue = paid.currencyResults[0].result!.totalDue;
    const cancelledDue = cancelled.currencyResults[0].result!.totalDue;

    expect(paidDue).toBeLessThan(prePaymentDue);
    expect(cancelledDue).toBeCloseTo(prePaymentDue, 2);
    expect(cancelledDue).not.toBeCloseTo(paidDue, 2);
    expect(cancelled.source).toBe('LEDGER');
    expect(cancelled.diagnostics.fatal).toEqual([]);
    expect(prisma.ledgerEntry.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        caseId,
        tenantId,
        entryType: { in: ['PAYMENT', 'REVERSAL'] },
        status: 'CONFIRMED',
      },
      select: expect.objectContaining({ reversesLedgerEntryId: true }),
    }));
    expect(computeBalanceSpy.mock.calls[0][0].payments).toEqual([]);
  });

  it('malformed CONFIRMED REVERSAL mevcut fatal formda unavailable olur ve Collection fallback yapmaz', async () => {
    const tenantId = 'tenant-malformed';
    const caseId = 'case-malformed';
    const { service, computeBalanceSpy } = setup({
      claimItems: [principal()],
      ledger: [
        {
          id: 'P1', tenantId, caseId, entryType: 'PAYMENT', status: 'CONFIRMED', amount: 2000,
          currency: 'TRY', entryDate: new Date('2025-03-01'), effectiveDate: null, sourceType: 'BANKA',
        },
        {
          id: 'R1', tenantId, caseId, entryType: 'REVERSAL', status: 'CONFIRMED', amount: -1000,
          currency: 'TRY', entryDate: new Date('2025-03-02'), effectiveDate: null,
          sourceType: 'COLLECTION_CANCEL', reversesLedgerEntryId: 'P1',
        },
      ],
      collections: [collection({ id: 'fallback-must-not-run', amount: 2000 })],
      rates: legalRate(),
    });

    const result = await service.computeCaseBalance(tenantId, caseId, '2025-06-01');

    expect(result.source).toBe('LEDGER');
    expect(result.currencyResults).toEqual([]);
    expect(result.diagnostics.fatal).toEqual([{ code: 'REVERSAL_INTEGRITY_INVALID', caseId }]);
    expect(result.diagnostics.payments).toEqual([
      expect.objectContaining({ code: 'REVERSAL_AMOUNT_MISMATCH', paymentId: 'R1' }),
    ]);
    expect(computeBalanceSpy).not.toHaveBeenCalled();
  });

  it('fixed-rate: SABIT bucket → sentetik rate, RateProvider yalnız üst sınır için kanuni oranı okur, result null DEĞİL', async () => {
    const { service, rateProvider } = setup({
      claimItems: [principal({ interestType: 'SABIT', interestRate: 48 })],
      collections: [collection()],
    });
    const res = await service.computeCaseBalance('t1', 'case1', '2025-06-01');
    expect(rateProvider.getRatesForPeriod.mock.calls.map(([options]) => options.interestType)).toEqual([InterestTypeCode.LEGAL_3095]);
    expect(res.currencyResults[0].result).not.toBeNull();
  });

  describe('PR-A3 rich-first CaseBalance projection', () => {
    const variableCodes = [
      InterestTypeCode.LEGAL_3095,
      InterestTypeCode.COMMERCIAL_AVANS_3095_2_2,
      InterestTypeCode.TTK_1530,
    ];
    const unsupportedCodes = [
      InterestTypeCode.MEVDUAT_TL_BANKALARCA,
      InterestTypeCode.MEVDUAT_USD_BANKALARCA,
      InterestTypeCode.MEVDUAT_EUR_BANKALARCA,
      InterestTypeCode.MEVDUAT_TL_KAMU,
      InterestTypeCode.MEVDUAT_USD_KAMU,
      InterestTypeCode.MEVDUAT_EUR_KAMU,
    ];

    it.each(variableCodes)('%s RateProvider exact rich code alır; Case.YASAL devreye girmez', async (code) => {
      const rates = [{
        id: `rate-${code}`, interestType: code, validFrom: '2025-01-01', validTo: null,
        annualRate: 0.24, sourceId: 'source-1', sourceName: 'TCMB',
        publishedAt: '2025-01-01T00:00:00.000Z', currency: 'TRY',
      }];
      const { service, rateProvider, computeBalanceSpy } = setup({
        caseRow: { interestType: 'YASAL', interestStartDate: new Date('2024-01-01') },
        claimItems: [principal({ interestTypeCode: code, interestType: null, ttk1530Terms: { commercialEnterprises: true, creditorPerformed: true, subject: 'MAL', basis: 'ODEME_SURESI', basisDate: '2024-12-31', sourceReference: 'Sentetik sözleşme m.3' } })],
        rates,
      });

      await service.computeCaseBalance('t1', 'case1', '2025-06-01');

      expect(rateProvider.getRatesForPeriod).toHaveBeenCalledWith(expect.objectContaining({ interestType: code }));
      expect(computeBalanceSpy.mock.calls[0][0].claimBuckets[0].interestType).toBe(code);
    });

    it.each(unsupportedCodes)('%s desteklenmeyen türdür: oran sorulmaz, motor çalışmaz, dosya türüne de düşülmez', async (code) => {
      const { service, rateProvider, computeBalanceSpy } = setup({
        caseRow: { interestType: 'YASAL', interestStartDate: new Date('2024-01-01') },
        claimItems: [principal({ interestTypeCode: code, interestType: null })],
      });

      const res = await service.computeCaseBalance('t1', 'case1', '2025-06-01');

      expect(rateProvider.getRatesForPeriod).not.toHaveBeenCalled();
      expect(computeBalanceSpy).not.toHaveBeenCalled();
      expect(res.unsimulatedPrincipals).toEqual([expect.objectContaining({ kind: 'UNRESOLVED', reasonCode: 'UNSUPPORTED_INTEREST_TYPE', accruedInterest: null })]);
      expect(res.diagnostics.fatal).toEqual([{ code: 'INTEREST_UNRESOLVED', caseId: 'case1' }]);
    });

    it.each([
      InterestTypeCode.COMMERCIAL_FIXED,
      InterestTypeCode.CONTRACTUAL,
    ])('%s persisted yüzdeyi decimal fixedRate yapar; oran sözleşmedendir, RateProvider yalnız üst sınır karşılaştırması için okunur', async (code) => {
      const { service, rateProvider, computeBalanceSpy } = setup({
        caseRow: { interestType: 'YASAL', interestStartDate: new Date('2024-01-01') },
        claimItems: [principal({ interestTypeCode: code, interestType: null, interestRate: 18.5 })],
      });

      await service.computeCaseBalance('t1', 'case1', '2025-06-01');

      // Tek okuma: borcun doğduğu günden hesap gününe kanuni oran (TBK m.88 / m.120 ve kanuni oranın altı uyarıları); motora verilen oranlara girmez
      expect(rateProvider.getRatesForPeriod.mock.calls).toEqual([[{
        interestType: InterestTypeCode.LEGAL_3095, startDate: '2025-01-01', endDate: '2025-06-01', currency: 'TRY', tenantId: 't1',
      }]]);
      expect(computeBalanceSpy.mock.calls[0][1].map((rate) => rate.interestType)).not.toContain(InterestTypeCode.LEGAL_3095);
      expect(computeBalanceSpy.mock.calls[0][0].claimBuckets[0]).toMatchObject({
        interestType: code,
        fixedRate: 0.185,
      });
    });
  });

  it('principal faiz configli + explicit INTEREST amount → kayıtlı faiz ayrı kovadır, anaparanın faizi takip gününden başlar (K-22)', async () => {
    const explicitInterest = {
      id: 'i1',
      itemType: 'INTEREST',
      demandedAmount: 500,
      amount: 500,
      currency: 'TRY',
      interestType: 'YASAL',
      interestRate: null,
      interestStartDate: new Date('2024-01-01'),
      status: 'ACTIVE',
      metadata: null,
    };
    const { service, computeBalanceSpy } = setup({
      caseRow: { interestType: null, interestStartDate: null, caseDate: new Date('2025-01-01T00:00:00.000Z') },
      claimItems: [principal(), explicitInterest],
      collections: [],
      rates: legalRate(),
    });

    const res = await service.computeCaseBalance('t1', 'case1', '2025-06-01');

    expect(computeBalanceSpy).toHaveBeenCalledTimes(1);
    const request = computeBalanceSpy.mock.calls[0][0];
    expect(request.claimBuckets).toHaveLength(2);
    expect(request.claimBuckets[0]).toMatchObject({ id: 'p1', amount: 10000, startDate: '2025-01-01' });
    expect(request.claimBuckets[1]).toMatchObject({ id: 'i1', amount: 500, component: 'RECORDED_INTEREST', nonAccruing: 'RECORDED_INTEREST' });
    expect(res.currencyResults[0].result).not.toBeNull();
    expect(res.currencyResults[0].result!.totalDue).toBeCloseTo(
      10000 + res.currencyResults[0].result!.totalInterest,
      5,
    );
  });

  it('çok-currency: kuru kayıtlı olmayan USD ödeme → NO_BUCKETS + CURRENCY_MISMATCH ve TL bakiye de durur (K-21)', async () => {
    const { service } = setup({
      claimItems: [principal()],
      collections: [collection(), collection({ id: 'c2', currency: 'USD', amount: 100 })],
      rates: legalRate(),
    });
    const res = await service.computeCaseBalance('t1', 'case1', '2025-06-01');
    const usd = res.currencyResults.find((r) => r.currency === 'USD')!;
    expect(usd.result).toBeNull();
    expect(usd.skippedReason).toBe('NO_BUCKETS');
    expect(res.diagnostics.fatal).toEqual([{ code: 'NO_BUCKETS', caseId: 'case1' }, { code: 'INTEREST_UNRESOLVED', caseId: 'case1' }]);
    expect(res.diagnostics.currency).toEqual([{ code: 'CURRENCY_MISMATCH', currency: 'USD', detail: '1 payment(s), 0 bucket' }]);
    expect(res.currencyResults.find((r) => r.currency === 'TRY')).toMatchObject({ result: null, skippedReason: 'INTEREST_UNRESOLVED' });
    expect(res.unsimulatedPrincipals).toMatchObject([{ reasonCode: 'PAYMENT_CONVERSION_REQUIRED', accruedInterest: null }]);
  });

  it('ADR-014 PR-6: TRY ve USD grupları bağımsız hesaplanır; PRE+POST her currency için cent-exact mutabıktır', async () => {
    const { service, computeBalanceSpy, rateProvider } = setup({
      caseRow: {
        interestType: null,
        interestStartDate: null,
        caseDate: new Date('2025-03-01T00:00:00.000Z'),
      },
      claimItems: [
        principal({ interestType: 'SABIT', interestRate: 12, interestStartDateProvenance: 'CONTRACTUAL_DUE_DATE' }),
        principal({
          id: 'p-usd',
          interestStartDateProvenance: 'CONTRACTUAL_DUE_DATE',
          demandedAmount: 2000,
          amount: 2000,
          currency: 'USD',
          interestType: 'SABIT',
          interestRate: 9,
          interestRateSchedule: [{ kind: 'AKDI', currency: 'USD', validFrom: '2025-01-01', validTo: null, annualRatePercent: 9, sourceReference: 'Sentetik sözleşme m.4' }],
        }),
      ],
      collections: [
        collection({ id: 'pay-try', amount: 100, currency: 'TRY' }),
        collection({ id: 'pay-usd', amount: 25, currency: 'USD' }),
      ],
    });

    const res = await service.computeCaseBalance('t1', 'case1', '2025-06-01');

    expect(res.diagnostics.fatal).toEqual([]);
    expect(res.diagnostics.currency).toEqual([]);
    expect(res.currencyResults.map((row) => row.currency)).toEqual(['TRY', 'USD']);
    expect(computeBalanceSpy).toHaveBeenCalledTimes(2);
    expect(computeBalanceSpy.mock.calls.map(([request]) => ({
      bucketCurrencies: [...new Set(request.claimBuckets.map((bucket) => bucket.currency))],
      paymentCurrencies: [...new Set((request.payments ?? []).map((payment) => payment.currency))],
    }))).toEqual([
      { bucketCurrencies: ['TRY'], paymentCurrencies: ['TRY'] },
      { bucketCurrencies: ['USD'], paymentCurrencies: ['USD'] },
    ]);
    for (const row of res.currencyResults) {
      expect(row.result).not.toBeNull();
      const phaseTotalCents = Math.round(
        ((row.result!.preEnforcementInterest ?? 0) + (row.result!.postEnforcementInterest ?? 0)) * 100,
      );
      expect(phaseTotalCents).toBe(Math.round(row.result!.totalInterest * 100));
    }
    expect(rateProvider.getRatesForPeriod.mock.calls.map(([options]) => [options.interestType, options.currency])).toEqual([[InterestTypeCode.LEGAL_3095, 'TRY']]);
  });

  it('ADR-014 PR-6: eksik claim currency hesaplanmaz ve CURRENCY_MISSING fail-closed taşınır', async () => {
    const { service, computeBalanceSpy, rateProvider } = setup({
      claimItems: [principal({ currency: '', interestType: 'SABIT', interestRate: 12 })],
    });

    const res = await service.computeCaseBalance('t1', 'case1', '2025-06-01');

    expect(res.currencyResults).toEqual([
      expect.objectContaining({
        currency: 'UNKNOWN',
        result: null,
        skippedReason: 'INVALID_CURRENCY',
      }),
    ]);
    expect(res.diagnostics.fatal).toEqual([{ code: 'CURRENCY_MISSING', caseId: 'case1' }]);
    expect(res.diagnostics.currency).toEqual([expect.objectContaining({
      code: 'CURRENCY_MISSING',
      currency: 'UNKNOWN',
      source: 'CLAIM_BUCKET',
      sourceId: 'p1',
    })]);
    expect(computeBalanceSpy).not.toHaveBeenCalled();
    expect(rateProvider.getRatesForPeriod).not.toHaveBeenCalled();
  });

  it('ADR-014 PR-6: desteklenmeyen payment currency normalize/conversion olmadan fail-closed kalır', async () => {
    const { service, computeBalanceSpy } = setup({
      claimItems: [principal({ interestType: 'SABIT', interestRate: 12 })],
      collections: [collection({ id: 'pay-jpy', currency: 'JPY', amount: 100 })],
    });

    const res = await service.computeCaseBalance('t1', 'case1', '2025-06-01');

    expect(res.currencyResults.find((row) => row.currency === 'TRY')?.result).not.toBeNull();
    expect(res.currencyResults.find((row) => row.currency === 'JPY')).toMatchObject({
      result: null,
      skippedReason: 'INVALID_CURRENCY',
    });
    expect(res.diagnostics.fatal).toEqual([{ code: 'CURRENCY_UNSUPPORTED', caseId: 'case1' }]);
    expect(res.diagnostics.currency).toEqual([expect.objectContaining({
      code: 'CURRENCY_UNSUPPORTED',
      currency: 'JPY',
      source: 'PAYMENT',
      sourceId: 'defter-pay-jpy',
    })]);
    expect(computeBalanceSpy).toHaveBeenCalledTimes(1);
    expect(computeBalanceSpy.mock.calls[0][0].payments).toEqual([]);
  });

  it('ADR-014 PR-6 / PR-1B: reversal currency mismatch nettingi fatal durdurur', async () => {
    const tenantId = 'tenant-currency-reversal';
    const caseId = 'case-currency-reversal';
    const payment = {
      id: 'payment-try', tenantId, caseId, entryType: 'PAYMENT', status: 'CONFIRMED', amount: 500,
      currency: 'TRY', entryDate: new Date('2025-03-01'), effectiveDate: null, sourceType: 'BANKA',
    };
    const { service, computeBalanceSpy } = setup({
      claimItems: [principal()],
      ledger: [
        payment,
        {
          id: 'reversal-usd', tenantId, caseId, entryType: 'REVERSAL', status: 'CONFIRMED', amount: -500,
          currency: 'USD', entryDate: new Date('2025-03-02'), effectiveDate: null,
          sourceType: 'COLLECTION_CANCEL', reversesLedgerEntryId: payment.id,
        },
      ],
      rates: legalRate(),
    });

    const res = await service.computeCaseBalance(tenantId, caseId, '2025-06-01');

    expect(res.currencyResults).toEqual([]);
    expect(res.diagnostics.fatal).toEqual([{ code: 'REVERSAL_INTEGRITY_INVALID', caseId }]);
    expect(res.diagnostics.payments).toEqual([
      expect.objectContaining({ code: 'REVERSAL_CURRENCY_MISMATCH', paymentId: 'reversal-usd' }),
    ]);
    expect(computeBalanceSpy).not.toHaveBeenCalled();
  });

  it('assembler diagnostic: faiz konfigsiz principal → MISSING_INTEREST_CONFIG, bucket yok; anapara GÖRÜNÜR taşınır (K3-L D2-b1)', async () => {
    const { service, computeBalanceSpy } = setup({
      caseRow: { interestType: null, interestStartDate: null },
      claimItems: [principal({ interestType: null, interestStartDate: null })],
      collections: [],
    });
    const res = await service.computeCaseBalance('t1', 'case1', '2025-06-01');
    expect(res.diagnostics.assembler.map((d) => d.code)).toContain('MISSING_INTEREST_CONFIG');
    // Eski davranış: currencyResults [] (anapara sessizce kayboluyordu). Yeni: satır + fatal + kalem kaydı.
    expect(res.currencyResults).toEqual([
      { currency: 'TRY', result: null, skippedReason: 'INTEREST_UNRESOLVED', grossPrincipal: 0, unsimulatedPrincipal: 10000 },
    ]);
    expect(res.diagnostics.fatal).toEqual([{ code: 'INTEREST_UNRESOLVED', caseId: 'case1' }]);
    expect(res.unsimulatedPrincipals).toEqual([
      { claimItemId: 'p1', currency: 'TRY', amount: 10000, kind: 'UNRESOLVED', reasonCode: 'MISSING_INTEREST_CONFIG', accruedInterest: null },
    ]);
    expect(computeBalanceSpy).not.toHaveBeenCalled();
  });

  describe('K3-L D2-b1 / R06f K-03: faizi çözülemeyen anapara sessizce düşmez; faizsiz anapara bakiyeye faiz işletmeden girer', () => {
    // K3-L TK-9: geçerli açık faizsizlik beyanı PR-A0 A2 denetimini (gerekçe/onaylayan/zaman) taşır
    const noInterest = (p: Record<string, unknown> = {}) =>
      principal({
        id: 'p-ni', demandedAmount: 5000, amount: 5000, interestType: null, interestStartDate: null, interestAccrualStatus: 'NO_INTEREST',
        noInterestReason: 'Sözleşmede faiz kararlaştırılmadı', noInterestConfirmedById: 'user-1',
        noInterestConfirmedAt: new Date('2025-01-05T09:00:00.000Z'), ...p,
      });
    const display = (res: Awaited<ReturnType<CaseBalanceService['computeCaseBalance']>>) =>
      toCaseBalanceDisplay({ tenantId: 't1', caseId: 'case1', balance: res, generatedAt: '2025-06-01T00:00:00.000Z' });

    it('yalnız faizsiz anapara, ödeme yok: bakiye hesaplanır; faiz bilinen sıfırdır, oran aranmaz', async () => {
      const { service, rateProvider } = setup({ claimItems: [noInterest()], rates: legalRate() });
      const res = await service.computeCaseBalance('t1', 'case1', '2025-06-01');

      expect(res.diagnostics.fatal).toEqual([]);
      expect(res).not.toHaveProperty('unsimulatedPrincipals');
      expect(res.currencyResults).toHaveLength(1);
      expect(res.currencyResults[0]).toMatchObject({
        currency: 'TRY', grossPrincipal: 5000, result: { totalInterest: 0, totalDue: 5000, interestType: 'NO_INTEREST', segments: [] },
      });
      expect(rateProvider.getRatesForPeriod).not.toHaveBeenCalled();

      const view = display(res);
      expect(view.status).toBe('OK');
      expect(view.readiness.blockers).toEqual([]);
      expect(view.currencies).toEqual([
        expect.objectContaining({ currency: 'TRY', skipped: false, interest: 0, claimRemaining: 5000, remainingPrincipal: 5000 }),
      ]);
      expect(view.totals.outstandingAmount).toBe(5000);
      expect(view.buckets.find((b) => b.code === 'ACCRUED_INTEREST')).toMatchObject({ amount: 0, displayable: true });
    });

    it('faizsiz anapara + ödeme: ödeme anaparaya mahsup edilir; sahte para birimi uyuşmazlığı yok', async () => {
      const { service } = setup({ claimItems: [noInterest()], collections: [collection({ amount: 1000 })] });
      const res = await service.computeCaseBalance('t1', 'case1', '2025-06-01');

      expect(res.diagnostics.fatal).toEqual([]);
      expect(res.diagnostics.currency).toEqual([]);
      expect(res.currencyResults[0]).toMatchObject({ grossPrincipal: 5000, result: { totalInterest: 0, totalDue: 4000 } });
      const view = display(res);
      expect(view.readiness.blockers).toEqual([]);
      expect(view.receipts).toMatchObject({ receivedAmount: 1000, appliedToDebtAmount: 1000, notAppliedAmount: 0 });
      expect(view.diagnostics.map((d) => d.code)).not.toContain('NO_BUCKETS');
      expect(view.diagnostics.map((d) => d.code)).not.toContain('CURRENCY_MISMATCH');
    });

    it('karma (faiz işleyen + faizsiz anapara): iki tutar da bakiyede; faiz yalnız faiz işleyen kalemden', async () => {
      const alone = await setup({ claimItems: [principal()], rates: legalRate() }).service.computeCaseBalance('t1', 'case1', '2025-06-01');
      const { service } = setup({ claimItems: [principal(), noInterest()], rates: legalRate() });
      const res = await service.computeCaseBalance('t1', 'case1', '2025-06-01');

      const interest = alone.currencyResults[0].result!.totalInterest;
      expect(interest).toBeGreaterThan(0);
      expect(res.currencyResults[0]).toMatchObject({
        grossPrincipal: 15000, result: { totalInterest: interest, totalDue: alone.currencyResults[0].result!.totalDue + 5000 },
      });
      expect(display(res)).toMatchObject({ status: 'OK', currencies: [expect.objectContaining({ interest, grossPrincipal: 15000 })] });
    });

    it('çok para birimi: yalnız etkilenen para birimi durur; diğeri normal hesaplanır', async () => {
      const { service, computeBalanceSpy } = setup({
        claimItems: [
          principal({ id: 'p-usd', currency: 'USD', interestRateSchedule: [{ kind: 'DOVIZ_BANKA', currency: 'USD', validFrom: '2025-01-01', validTo: '2025-12-31', annualRatePercent: 4, sourceReference: 'Sentetik banka yazısı' }] }),
          noInterest({ noInterestReason: null }),
        ],
        rates: legalRate(),
      });
      const res = await service.computeCaseBalance('t1', 'case1', '2025-06-01');

      const usd = res.currencyResults.find((r) => r.currency === 'USD');
      const tryRow = res.currencyResults.find((r) => r.currency === 'TRY');
      expect(usd?.result).not.toBeNull();
      expect(usd?.unsimulatedPrincipal).toBeUndefined();
      expect(tryRow).toEqual({ currency: 'TRY', result: null, skippedReason: 'INTEREST_UNRESOLVED', grossPrincipal: 0, unsimulatedPrincipal: 5000 });
      expect(computeBalanceSpy).toHaveBeenCalledTimes(1);
    });

    it('aynı para biriminde çözülemeyen + faizsiz: çözülemeyen kalem para birimini durdurur; kısmi bakiye yok', async () => {
      const { service, computeBalanceSpy } = setup({
        caseRow: { interestType: null, interestStartDate: null },
        claimItems: [principal({ id: 'p-un', interestType: null, interestStartDate: null }), noInterest()],
      });
      const res = await service.computeCaseBalance('t1', 'case1', '2025-06-01');

      expect(res.currencyResults).toEqual([
        { currency: 'TRY', result: null, skippedReason: 'INTEREST_UNRESOLVED', grossPrincipal: 5000, unsimulatedPrincipal: 10000 },
      ]);
      expect(res.diagnostics.fatal.map((f) => f.code)).toEqual(['INTEREST_UNRESOLVED']);
      expect(computeBalanceSpy).not.toHaveBeenCalled();
      expect(display(res).status).toBe('UNAVAILABLE');
    });

    it('çelişkili faizsizlik beyanı (NO_INTEREST + faiz türü) bilinen sıfır SAYILMAZ → çözülemeyen', async () => {
      const { service } = setup({ claimItems: [noInterest({ interestType: 'YASAL' })] });
      const res = await service.computeCaseBalance('t1', 'case1', '2025-06-01');

      expect(res.unsimulatedPrincipals).toEqual([
        expect.objectContaining({ claimItemId: 'p-ni', kind: 'UNRESOLVED', reasonCode: 'NO_INTEREST_AUTHORITY_CONFLICT', accruedInterest: null }),
      ]);
      expect(res.currencyResults[0].skippedReason).toBe('INTEREST_UNRESOLVED');
    });

    it('desteklenmeyen para biriminde taşınan anapara: para birimi engeli + anapara engeli birlikte', async () => {
      const { service } = setup({ claimItems: [noInterest({ currency: 'XYZ', noInterestReason: null })] });
      const res = await service.computeCaseBalance('t1', 'case1', '2025-06-01');

      expect(res.currencyResults).toEqual([
        { currency: 'XYZ', result: null, skippedReason: 'INVALID_CURRENCY', grossPrincipal: 0, unsimulatedPrincipal: 5000 },
      ]);
      expect(res.diagnostics.fatal.map((f) => f.code)).toEqual(['CURRENCY_UNSUPPORTED', 'INTEREST_UNRESOLVED']);
      expect(res.diagnostics.currency).toEqual([
        expect.objectContaining({ code: 'CURRENCY_UNSUPPORTED', currency: 'XYZ', sourceId: 'p-ni' }),
      ]);
      expect(display(res).readiness.blockers.map((b) => b.code)).toEqual(['INTEREST_BASE', 'CURRENCY_INTEGRITY']);
    });

    it('ters kayıt engelinde de taşınan anaparanın engeli eksiksiz (fatal + INTEREST_BASE)', async () => {
      const tenantId = 't1';
      const caseId = 'case1';
      const { service } = setup({
        claimItems: [noInterest({ noInterestReason: null })],
        ledger: [
          {
            id: 'P1', tenantId, caseId, entryType: 'PAYMENT', status: 'CONFIRMED', amount: 1000,
            currency: 'TRY', entryDate: new Date('2025-03-01'), effectiveDate: null, sourceType: 'COLLECTION', reversesLedgerEntryId: null,
          },
          {
            id: 'R1', tenantId, caseId, entryType: 'REVERSAL', status: 'CONFIRMED', amount: -999,
            currency: 'TRY', entryDate: new Date('2025-03-02'), effectiveDate: null, sourceType: 'COLLECTION_CANCEL', reversesLedgerEntryId: 'P1',
          },
        ],
      });
      const res = await service.computeCaseBalance(tenantId, caseId, '2025-06-01');

      expect(res.diagnostics.fatal.map((f) => f.code)).toEqual(['REVERSAL_INTEGRITY_INVALID', 'INTEREST_UNRESOLVED']);
      expect(res.unsimulatedPrincipals).toHaveLength(1);
      expect(display(res).readiness.blockers.map((b) => b.code)).toEqual(['REVERSAL_INTEGRITY', 'INTEREST_BASE']);
    });

    it('taşınan anapara yoksa sonuç şekli değişmez (alan eklenmez)', async () => {
      const { service } = setup({ claimItems: [principal()], collections: [collection()], rates: legalRate() });
      const res = await service.computeCaseBalance('t1', 'case1', '2025-06-01');

      expect(res).not.toHaveProperty('unsimulatedPrincipals');
      expect(res.currencyResults[0]).not.toHaveProperty('unsimulatedPrincipal');
      expect(res.diagnostics.fatal).toEqual([]);
    });

    it('iptal / feragat edilen faizsiz anapara taşınmaz', async () => {
      const { service } = setup({ claimItems: [noInterest({ status: 'WAIVED' })] });
      const res = await service.computeCaseBalance('t1', 'case1', '2025-06-01');

      expect(res.currencyResults).toEqual([]);
      expect(res).not.toHaveProperty('unsimulatedPrincipals');
    });

    it('K3-L TK-9: denetimi eksik faizsizlik beyanı NON_ACCRUING değil INTEREST_UNRESOLVED olur (PR-A0 A2)', async () => {
      const { service } = setup({ claimItems: [noInterest({ noInterestConfirmedAt: null })], rates: legalRate() });
      const res = await service.computeCaseBalance('t1', 'case1', '2025-06-01');

      expect(res.currencyResults).toEqual([
        { currency: 'TRY', result: null, skippedReason: 'INTEREST_UNRESOLVED', grossPrincipal: 0, unsimulatedPrincipal: 5000 },
      ]);
      expect(res.diagnostics.fatal).toEqual([{ code: 'INTEREST_UNRESOLVED', caseId: 'case1' }]);
      expect(res.unsimulatedPrincipals).toEqual([
        { claimItemId: 'p-ni', currency: 'TRY', amount: 5000, kind: 'UNRESOLVED', reasonCode: 'NO_INTEREST_AUDIT_INCOMPLETE', accruedInterest: null },
      ]);
      const view = display(res);
      expect(view.status).toBe('UNAVAILABLE');
      expect(view.readiness.blockers).toEqual([
        expect.objectContaining({ code: 'INTEREST_BASE', sourceCodes: expect.arrayContaining(['NO_INTEREST_AUDIT_INCOMPLETE']) }),
      ]);
    });

    it('K3-L TK-10: güncel oluşum kaydı politika bekletmeli kalem dosya düzeyi faiz ALMAZ → INTEREST_UNRESOLVED', async () => {
      const held = principal({ id: 'p-hold', interestType: null, interestStartDate: null, interestAccrualStatus: 'UNKNOWN' });
      const caseRow = { interestType: 'YASAL', interestStartDate: new Date('2025-01-01'), caseDate: null };

      const before = setup({ caseRow, claimItems: [held], rates: legalRate() });
      const free = await before.service.computeCaseBalance('t1', 'case1', '2025-06-01');
      // Bekletmesiz: dosya düzeyi YASAL ile kova (bugünkü davranış)
      expect(free.currencyResults[0].result).not.toBeNull();

      const { service, prisma } = setup({
        caseRow, claimItems: [held], rates: legalRate(), policyHoldSnapshots: [{ claimItemId: 'p-hold' }],
      });
      const res = await service.computeCaseBalance('t1', 'case1', '2025-06-01');
      expect(prisma.claimFormationSnapshot.findMany).toHaveBeenCalledWith({
        where: { tenantId: 't1', caseId: 'case1', admissionResult: 'ALLOWED_WITH_POLICY_HOLD', supersededBySnapshot: { is: null } },
        select: { claimItemId: true },
      });
      expect(res.currencyResults).toEqual([
        { currency: 'TRY', result: null, skippedReason: 'INTEREST_UNRESOLVED', grossPrincipal: 0, unsimulatedPrincipal: 10000 },
      ]);
      expect(res.unsimulatedPrincipals).toEqual([
        { claimItemId: 'p-hold', currency: 'TRY', amount: 10000, kind: 'UNRESOLVED', reasonCode: 'INTEREST_POLICY_HOLD', accruedInterest: null },
      ]);
      expect(display(res).status).toBe('UNAVAILABLE');
    });
  });

  it('CANCELLED ClaimItem computeCaseBalance hesabına dahil edilmez', async () => {
    const { service, prisma, rateProvider } = setup({
      claimItems: [principal({ status: ClaimItemStatus.CANCELLED })],
      collections: [],
      rates: legalRate(),
    });

    const res = await service.computeCaseBalance('t1', 'case1', '2025-06-01');

    expect(prisma.claimItem.findMany).toHaveBeenCalledWith({
      where: { caseId: 'case1', tenantId: 't1', OR: [{ status: { not: ClaimItemStatus.CANCELLED } }, { itemType: { in: ['INTEREST', 'PRE_INTEREST'] } }] },
    });
    expect(res.currencyResults).toHaveLength(0);
    expect(rateProvider.getRatesForPeriod).not.toHaveBeenCalled();
  });

  it('case yok → CASE_NOT_FOUND, erken dön (claimItem okunmaz)', async () => {
    const { service, prisma } = setup({ caseRow: null });
    const res = await service.computeCaseBalance('t1', 'missing', '2025-06-01');
    expect(res.diagnostics.fatal).toEqual([{ code: 'CASE_NOT_FOUND', caseId: 'missing' }]);
    expect(res.currencyResults).toHaveLength(0);
    expect(prisma.claimItem.findMany).not.toHaveBeenCalled();
  });

  it('tenant-scoped okuma (where tenantId)', async () => {
    const { service, prisma } = setup({ claimItems: [principal()], collections: [collection()], rates: legalRate() });
    await service.computeCaseBalance('tenantX', 'caseY', '2025-06-01');
    expect(prisma.case.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'caseY', tenantId: 'tenantX' } }));
    expect(prisma.claimItem.findMany).toHaveBeenCalledWith({
      where: { caseId: 'caseY', tenantId: 'tenantX', OR: [{ status: { not: ClaimItemStatus.CANCELLED } }, { itemType: { in: ['INTEREST', 'PRE_INTEREST'] } }] },
    });
    expect(prisma.ledgerEntry.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        caseId: 'caseY',
        tenantId: 'tenantX',
        entryType: { in: ['PAYMENT', 'REVERSAL'] },
        status: 'CONFIRMED',
      },
      select: expect.objectContaining({ reversesLedgerEntryId: true }),
    }));
  });

  it('NAFAKA Due satırlarını display balance için kör PRINCIPAL bucket kaynağı olarak okumaz', async () => {
    const { service, prisma, rateProvider } = setup({
      claimItems: [],
      dues: [{ id: 'due-nafaka', type: 'NAFAKA', amount: 1500, currency: 'TRY' }],
      collections: [],
    });

    const res = await service.computeCaseBalance('tenantX', 'caseY', '2025-06-01');

    expect(prisma.due.findMany).not.toHaveBeenCalled();
    expect(res.currencyResults).toEqual([]);
    expect(rateProvider.getRatesForPeriod).not.toHaveBeenCalled();
  });

  it('overpayment display metadata tenant/case scoped okunur; HELD ve BLOCKED borca gomulmeden tasinir', async () => {
    const { service, prisma } = setup({
      overpayments: [
        {
          id: 'op1',
          collectionId: 'col1',
          sourceLedgerEntryId: 'le1',
          amount: 250,
          remainingAmount: 200,
          currency: 'TRY',
          status: 'HELD',
        },
        {
          id: 'op-zero',
          collectionId: 'col2',
          sourceLedgerEntryId: null,
          amount: 50,
          remainingAmount: 0,
          currency: 'TRY',
          status: 'HELD',
        },
      ],
      blockedOverpaymentEvents: [
        {
          id: 'evt1',
          createdAt: new Date('2026-06-20T10:00:00.000Z'),
          body: {
            payload: {
              collectionId: 'col3',
              sourceLedgerEntryId: 'le3',
              attemptedOverpaymentAmount: 75,
              currency: 'TRY',
              blockedReasons: [{ reason: 'RESTRICTED_PAYMENT_UNSUPPORTED', message: 'restricted' }],
            },
          },
        },
      ],
    });

    const res = await service.computeCaseBalance('tenantX', 'caseY', '2025-06-01');

    expect(prisma.collectionOverpayment.findMany).toHaveBeenCalledWith({
      where: { tenantId: 'tenantX', caseId: 'caseY', status: 'HELD' },
      select: {
        id: true,
        collectionId: true,
        sourceLedgerEntryId: true,
        amount: true,
        remainingAmount: true,
        currency: true,
        status: true,
      },
    });
    expect(prisma.icrabotTimelineEntry.findMany).toHaveBeenCalledWith({
      where: { tenantId: 'tenantX', caseId: 'caseY', type: 'OVERPAYMENT_BLOCKED' },
      select: { id: true, body: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    expect(res.overpayments.held).toEqual([
      {
        id: 'op1',
        collectionId: 'col1',
        sourceLedgerEntryId: 'le1',
        amount: 250,
        remainingAmount: 200,
        currency: 'TRY',
        status: 'HELD',
      },
    ]);
    expect(res.overpayments.blocked).toEqual([
      {
        id: 'evt1',
        collectionId: 'col3',
        sourceLedgerEntryId: 'le3',
        attemptedOverpaymentAmount: 75,
        currency: 'TRY',
        blockedReasons: [{ reason: 'RESTRICTED_PAYMENT_UNSUPPORTED', message: 'restricted' }],
        createdAt: '2026-06-20T10:00:00.000Z',
      },
    ]);
  });
});
