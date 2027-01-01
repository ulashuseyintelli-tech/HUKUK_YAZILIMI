import { BalanceDisplayShadowDiffService, cutoverReadiness } from '../balance-display-shadow-diff.service';
import { BalanceDisplayShadowDiffMetrics } from '../balance-display-shadow-diff.metrics';
import { BalanceDisplayShadowDiffEventLogger } from '../balance-display-shadow-diff-event-logger';
import {
  SHADOW_FINANCIAL_DIFF_FIELDS,
  type BalanceDisplayShadowDiffReport,
  type ShadowRequiredComparisonEvidence,
} from '../balance-display-shadow-diff.types';
import type { CaseService } from '../../case/case.service';
import type { CaseBalanceService, CaseBalanceResult } from '../../interest-engine/orchestration/case-balance.service';
import {
  CANONICAL_SUMMARY_ROWS_CONTRACT_VERSION,
  CANONICAL_SUMMARY_TARGET_ROW_IDS,
} from '../../interest-engine/orchestration/canonical-summary-rows';
import { buildCaseBalanceFeeProjection } from '../../interest-engine/orchestration/case-balance-fee-projection';
import { AncillaryType } from '../../interest-engine/types/domain.types';

const GENERATED_AT = '2026-06-24T10:00:00.000Z';
const TARGET_LEGACY_FINANCIAL_ROWS = ['tazminat', 'komisyon', 'takipOncesiFaiz'] as const;
const ALL_REQUIRED_COMPARISON_EVIDENCE: ShadowRequiredComparisonEvidence = {
  paymentAllocationTotals: true,
  interestBase: true,
  feeProjection: true,
};

function exactFinancialDiffs(): any[] {
  return Object.keys(SHADOW_FINANCIAL_DIFF_FIELDS).map((code) => ({
    code,
    status: 'MATCH',
    severity: 'GREEN',
  }));
}

function legacySummary(overrides: Record<string, unknown> = {}) {
  return {
    caseId: 'case-1',
    hesapTarihi: '2026-06-24',
    takipTarihi: '2026-01-01',
    kalemTuru: 'PRINCIPAL',
    asilAlacak: 1000,
    takipOncesiFaiz: 0,
    takipSonrasiFaiz: 0,
    faizSegmentleri: { takipOncesi: [], takipSonrasi: [] },
    toplamBorc: 1300,
    sonBorc: 1350,
    toplamTahsilat: 100,
    kalanBorc: 1250,
    icraMasraflari: 50,
    vekaletUcreti: 150,
    pesinHarcHaricTahsilHarci: 25,
    canonicalShadow: {
      status: 'OK',
      source: 'computeCaseBalance',
      legacyCurrency: 'TRY',
    },
    ...overrides,
  };
}

function canonicalBalance(overrides: Partial<CaseBalanceResult> = {}): CaseBalanceResult {
  return {
    asOfDate: '2026-06-24',
    source: 'LEDGER',
    currencyResults: [
      {
        currency: 'TRY',
        result: {
          engineVersion: 'engine-v1',
          totalDue: 900,
          totalInterest: 25,
          // K3-L TK-5: borca uygulanan = Σ amountAllocated → adım kategori tahsisini taşır (motor çıktısı şekli)
          allocations: [{
            paymentId: 'pay-1',
            paymentDate: '2026-06-01',
            paymentAmount: 100,
            allocations: [{ category: 'PRINCIPAL', label: 'Anapara', amountBefore: 1000, amountAllocated: 100, amountAfter: 900 }],
            remainingPayment: 0,
            newPrincipal: 900,
            claimBucketId: 'claim-1',
          }],
          segments: [{ id: 'seg-1' }],
        } as any,
      },
    ],
    // K3-L KP-7: servis motora giren ödeme kümesini her zaman taşır
    paymentsInScope: [{ id: 'pay-1', date: '2026-06-01', amount: 100, currency: 'TRY' }],
    projections: {
      costs: { [AncillaryType.HARC]: 50 },
      ancillaries: { [AncillaryType.VEKALET_UCRETI]: 150 },
    },
    feeProjection: buildCaseBalanceFeeProjection({
      sourceItems: [],
      currencyResults: [{ currency: 'TRY', resultAvailable: true }],
    }),
    diagnostics: { fatal: [], assembler: [], payments: [], currency: [], perCurrency: [] },
    overpayments: {
      held: [
        {
          id: 'op-held',
          collectionId: 'col-1',
          sourceLedgerEntryId: 'le-1',
          amount: 80,
          remainingAmount: 80,
          currency: 'TRY',
          status: 'HELD',
        },
      ],
      blocked: [
        {
          id: 'timeline-1',
          collectionId: 'col-2',
          sourceLedgerEntryId: 'le-2',
          attemptedOverpaymentAmount: 40,
          currency: 'TRY',
          blockedReasons: [{ reason: 'RESTRICTED_PAYMENT_UNSUPPORTED' }],
          createdAt: '2026-06-24T09:00:00.000Z',
        },
      ],
    },
    ...overrides,
  };
}

function makeService(
  legacy: unknown = legacySummary(),
  canonical: CaseBalanceResult | Error = canonicalBalance(),
  metrics?: BalanceDisplayShadowDiffMetrics,
  eventLogger?: BalanceDisplayShadowDiffEventLogger,
) {
  const mutators = {
    createLedgerEntry: jest.fn(),
    createLedgerAllocation: jest.fn(),
    createCollection: jest.fn(),
    createCollectionAllocation: jest.fn(),
    createCollectionOverpayment: jest.fn(),
    createDue: jest.fn(),
    createClaimItem: jest.fn(),
    persistCalculationSummary: jest.fn(),
    persistBalanceDisplay: jest.fn(),
  };
  const caseService = {
    getLegacyCalculationSummary: jest.fn().mockImplementation(async () => {
      if (legacy instanceof Error) throw legacy;
      return legacy;
    }),
    ...mutators,
  } as unknown as CaseService;
  const caseBalance = {
    computeCaseBalance: jest.fn().mockImplementation(async () => {
      if (canonical instanceof Error) throw canonical;
      return canonical;
    }),
    ...mutators,
  } as unknown as CaseBalanceService;

  return {
    service: new BalanceDisplayShadowDiffService(caseService, caseBalance, metrics, eventLogger),
    caseService,
    caseBalance,
    mutators,
  };
}

function expectShadowClassificationToRemainShadowOnly(report: BalanceDisplayShadowDiffReport) {
  expect(report.mode).toBe('SHADOW_ONLY');
  expect(report.sources.canonicalBalanceDisplay.authority).toBe('SHADOW_ONLY');
  expect(report.provenance.canonicalBalanceDisplayUsed).toBe(true);
}

function expectPrimaryDisplayToRemainUnchanged(report: BalanceDisplayShadowDiffReport) {
  expect(report.primaryDisplayUnchanged).toBe(true);
  expect(report.cutoverReadiness.safeForPrimaryDisplay).toBe(false);
  expect(report.sources.legacyCalculationSummary.authority).toBe('LEGACY_DISPLAY');
  expect(report.provenance.legacyCalculationSummaryUsed).toBe(true);
}

function collectStringTerms(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (!value || typeof value !== 'object') return [];
  if (Array.isArray(value)) return value.flatMap(collectStringTerms);

  return Object.entries(value as Record<string, unknown>).flatMap(([key, nested]) => [key, ...collectStringTerms(nested)]);
}

function collectCanonicalAuthorityTerms(report: BalanceDisplayShadowDiffReport): string[] {
  const topLevelCanonicalSurfaces = Object.entries(report as unknown as Record<string, unknown>)
    .filter(([key]) => key.toLowerCase().includes('canonical') && key !== 'canonicalSummaryRows')
    .flatMap(([key, value]) => [key, ...collectStringTerms(value)]);

  return [
    ...topLevelCanonicalSurfaces,
    ...collectStringTerms(report.sources.canonicalBalanceDisplay),
    ...Object.keys(report.totals.canonical?.raw ?? {}),
    ...report.totals.diffs.map((diff) => diff.canonicalField),
    ...report.bucketDiffs.flatMap((diff) => [diff.bucket, diff.canonicalField]),
  ];
}

function expectCanonicalAuthorityNotToContainTargetRows(report: BalanceDisplayShadowDiffReport) {
  const canonicalAuthorityTerms = collectCanonicalAuthorityTerms(report);

  for (const rowId of TARGET_LEGACY_FINANCIAL_ROWS) {
    expect(canonicalAuthorityTerms.some((term) => term.includes(rowId))).toBe(false);
  }
}

function expectCanonicalSummaryRowsToRemainUnsupportedShadowStatus(report: BalanceDisplayShadowDiffReport) {
  expect(report.canonicalSummaryRows).toHaveLength(CANONICAL_SUMMARY_TARGET_ROW_IDS.length);
  expect(new Set(report.canonicalSummaryRows.map((row) => row.rowId))).toEqual(
    new Set(CANONICAL_SUMMARY_TARGET_ROW_IDS),
  );

  for (const row of report.canonicalSummaryRows) {
    expect(row.status).toBe('UNSUPPORTED');
    expect(row.amount).toBeNull();
    expect(row.amount).not.toBe(0);
    expect(row.currency).toBeNull();
    expect(row.sourceAuthority).toBe('UNKNOWN');
    expect(row.affectsPaymentAllocation).toBe(false);
    expect(row.allocationCategory).toBe('UNSUPPORTED');
    expect(row.primaryEligible).toBe(false);
    expect(row.contractVersion).toBe(CANONICAL_SUMMARY_ROWS_CONTRACT_VERSION);
  }
}

function expectLegacyRawNotPromotedToCanonicalRows(report: BalanceDisplayShadowDiffReport) {
  expect(Object.keys(report.totals.legacy?.raw ?? {})).toContain('takipOncesiFaiz');

  const legacyInterestDiff = report.totals.diffs.find((diff) => diff.code === 'INTEREST_DELTA');
  expect(legacyInterestDiff?.legacyField).toContain('takipOncesiFaiz');
  expect(legacyInterestDiff?.canonicalField).toBe('canonical.bucket.ACCRUED_INTEREST');

  for (const rowId of TARGET_LEGACY_FINANCIAL_ROWS) {
    expect(report.bucketDiffs.find((diff) => diff.bucket === rowId)).toBeUndefined();
  }
}

describe('BalanceDisplayShadowDiffService', () => {
  it('start, component ve tek terminal event emission zincirini üretir', async () => {
    const eventLogger = {
      recordComparisonStarted: jest.fn(),
      recordComponent: jest.fn(),
      recordReport: jest.fn(),
    } as unknown as BalanceDisplayShadowDiffEventLogger;
    const { service } = makeService(legacySummary(), canonicalBalance(), undefined, eventLogger);

    const report = await service.compare('tenant-1', 'case-1', '2026-06-24', GENERATED_AT);

    expect(eventLogger.recordComparisonStarted).toHaveBeenCalledTimes(1);
    expect(eventLogger.recordComponent).toHaveBeenNthCalledWith(1, 'LEGACY', true);
    expect(eventLogger.recordComponent).toHaveBeenNthCalledWith(2, 'CANONICAL', true);
    expect(eventLogger.recordComponent).toHaveBeenCalledTimes(2);
    expect(eventLogger.recordReport).toHaveBeenCalledTimes(1);
    expect(eventLogger.recordReport).toHaveBeenCalledWith(report);
  });

  it('legacy/canonical source failure bilgisini raw exception tasimadan component eventine aktarir', async () => {
    const eventLogger = {
      recordComparisonStarted: jest.fn(),
      recordComponent: jest.fn(),
      recordReport: jest.fn(),
    } as unknown as BalanceDisplayShadowDiffEventLogger;
    const { service } = makeService(
      new Error('tenant-1 case-1 raw legacy failure'),
      new Error('tenant-1 case-1 raw canonical failure'),
      undefined,
      eventLogger,
    );

    const report = await service.compare('tenant-1', 'case-1', '2026-06-24', GENERATED_AT);

    expect(eventLogger.recordComponent).toHaveBeenNthCalledWith(1, 'LEGACY', false);
    expect(eventLogger.recordComponent).toHaveBeenNthCalledWith(2, 'CANONICAL', false);
    expect(eventLogger.recordReport).toHaveBeenCalledWith(report);
    expect(eventLogger.recordComponent).not.toHaveBeenCalledWith(expect.anything(), expect.any(String));
  });

  it('event emitter failure durumunda financial/readiness/API reportunu degistirmez', async () => {
    const baseline = await makeService().service.compare('tenant-1', 'case-1', '2026-06-24', GENERATED_AT);
    const throwingEventLogger = {
      recordComparisonStarted: jest.fn(() => { throw new Error('sink down'); }),
      recordComponent: jest.fn(() => { throw new Error('sink down'); }),
      recordReport: jest.fn(() => { throw new Error('sink down'); }),
    } as unknown as BalanceDisplayShadowDiffEventLogger;
    const { service } = makeService(legacySummary(), canonicalBalance(), undefined, throwingEventLogger);

    const actual = await service.compare('tenant-1', 'case-1', '2026-06-24', GENERATED_AT);

    expect(actual).toEqual(baseline);
    expect(actual.cutoverReadiness).toEqual(baseline.cutoverReadiness);
    expect(actual.totals).toEqual(baseline.totals);
  });

  it('legacy, canonical ve shadow comparison component surelerini bounded outcome ile kaydeder', async () => {
    const metrics = {
      recordCalculationDuration: jest.fn(),
      recordReport: jest.fn(),
    } as unknown as BalanceDisplayShadowDiffMetrics;
    const { service } = makeService(legacySummary(), canonicalBalance(), metrics);

    const report = await service.compare('tenant-1', 'case-1', '2026-06-24', GENERATED_AT);

    expect(metrics.recordCalculationDuration).toHaveBeenCalledWith('LEGACY', 'SUCCESS', expect.any(Number));
    expect(metrics.recordCalculationDuration).toHaveBeenCalledWith('CANONICAL', 'SUCCESS', expect.any(Number));
    expect(metrics.recordCalculationDuration).toHaveBeenCalledWith('SHADOW_COMPARE', 'SUCCESS', expect.any(Number));
    expect(metrics.recordCalculationDuration).toHaveBeenCalledTimes(3);
    expect(metrics.recordReport).toHaveBeenCalledWith(report, expect.any(Number));
  });

  it('source failure outcomeunu component metricinde ERROR olarak korur', async () => {
    const metrics = {
      recordCalculationDuration: jest.fn(),
      recordReport: jest.fn(),
    } as unknown as BalanceDisplayShadowDiffMetrics;
    const { service } = makeService(new Error('Dosya bulunamadı'), canonicalBalance(), metrics);

    await service.compare('tenant-1', 'missing', '2026-06-24', GENERATED_AT);

    expect(metrics.recordCalculationDuration).toHaveBeenCalledWith('LEGACY', 'ERROR', expect.any(Number));
    expect(metrics.recordCalculationDuration).toHaveBeenCalledWith('CANONICAL', 'SUCCESS', expect.any(Number));
    expect(metrics.recordCalculationDuration).toHaveBeenCalledWith('SHADOW_COMPARE', 'SUCCESS', expect.any(Number));
  });

  it('metric failure durumunda financial/readiness/API reportunu degistirmez', async () => {
    const baseline = await makeService().service.compare('tenant-1', 'case-1', '2026-06-24', GENERATED_AT);
    const throwingMetrics = {
      recordCalculationDuration: jest.fn(() => { throw new Error('metric sink down'); }),
      recordReport: jest.fn(() => { throw new Error('metric sink down'); }),
    } as unknown as BalanceDisplayShadowDiffMetrics;
    const { service } = makeService(legacySummary(), canonicalBalance(), throwingMetrics);

    const actual = await service.compare('tenant-1', 'case-1', '2026-06-24', GENERATED_AT);

    expect(actual).toEqual(baseline);
    expect(throwingMetrics.recordCalculationDuration).toHaveBeenCalledTimes(3);
    expect(throwingMetrics.recordReport).toHaveBeenCalledTimes(1);
  });

  it('legacy calculation-summary ile hardened balance/display DTOsunu shadow-only raporda yan yana üretir', async () => {
    const { service, caseService, caseBalance } = makeService();

    const report = await service.compare('tenant-1', 'case-1', '2026-06-24', GENERATED_AT);

    expect(caseService.getLegacyCalculationSummary).toHaveBeenCalledWith('tenant-1', 'case-1', '2026-06-24');
    expect(caseBalance.computeCaseBalance).toHaveBeenCalledWith('tenant-1', 'case-1', '2026-06-24');
    expect(report).toMatchObject({
      tenantId: 'tenant-1',
      caseId: 'case-1',
      currency: 'TRY',
      generatedAt: GENERATED_AT,
      sourceVersion: 'computeBalance:engine-v1',
      mode: 'SHADOW_ONLY',
      primaryDisplayUnchanged: true,
      comparability: {
        comparable: true,
        classification: 'EXPECTED_CANONICAL_DIVERGENCE',
        severity: 'YELLOW',
      },
      sources: {
        legacyCalculationSummary: {
          available: true,
          endpoint: '/cases/:id/calculation-summary',
          authority: 'LEGACY_DISPLAY',
        },
        canonicalBalanceDisplay: {
          available: true,
          endpoint: '/interest-engine/case/:caseId/balance/display',
          authority: 'SHADOW_ONLY',
        },
      },
      provenance: {
        legacyCalculationSummaryUsed: true,
        canonicalBalanceDisplayUsed: true,
        computeBalanceUsed: true,
        finalDebtStatesAvailable: false,
        claimItemCollectedAmountUsedAsAuthority: false,
        overpaymentHeldAvailable: true,
        blockedOverpaymentDiagnosticsAvailable: true,
      },
    });
    expect(report.sources.legacyCalculationSummary.diagnostics).toEqual(expect.arrayContaining([
      'LEGACY_CALCULATION_SUMMARY_LIVE',
      'CANONICAL_SHADOW_PRESENT_NOT_USED_AS_SOURCE',
      'LEGACY_INTEREST_STUB_OR_EMPTY',
    ]));
    expect(report.sources.canonicalBalanceDisplay.diagnostics).toEqual(expect.arrayContaining([
      'FINAL_DEBT_STATES_MISSING',
      'OVERPAYMENT_BLOCKED',
      'RESTRICTED_PAYMENT_DISPLAY_UNSAFE',
    ]));
    expect(report.sources.canonicalBalanceDisplay.unsafeSources).toEqual(expect.arrayContaining([
      'LEGACY_CALCULATION_SUMMARY_LIVE',
      'FINAL_DEBT_STATES_MISSING',
      'RESTRICTED_PAYMENT_DISPLAY_UNSAFE',
    ]));
    expect(report.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'LEGACY_INTEREST_STUB_OR_EMPTY',
        classification: 'LEGACY_STUB',
        severity: 'YELLOW',
      }),
      expect.objectContaining({
        code: 'CLAIM_ITEM_COLLECTED_AMOUNT_NOT_AUTHORITY',
        classification: 'LEGACY_AUTHORITY_RISK',
      }),
    ]));
  });

  it('exposes canonicalSummaryRows as unsupported shadow-only status rows without changing primary display', async () => {
    const legacy = legacySummary({
      tazminat: 321,
      komisyon: 654,
      takipOncesiFaiz: 987,
    });
    const { service } = makeService(legacy);

    const report = await service.compare('tenant-1', 'case-1', '2026-06-24', GENERATED_AT);

    expectShadowClassificationToRemainShadowOnly(report);
    expectPrimaryDisplayToRemainUnchanged(report);
    expectCanonicalSummaryRowsToRemainUnsupportedShadowStatus(report);
    expectLegacyRawNotPromotedToCanonicalRows(report);
  });

  it('balance-display-shadow-diff keeps target legacy financial rows outside canonical row authority while shadow remains shadow-only and primary display is unchanged', async () => {
    const legacy = legacySummary({
      tazminat: 321,
      komisyon: 654,
      takipOncesiFaiz: 987,
    });
    const { service } = makeService(legacy);

    const report = await service.compare('tenant-1', 'case-1', '2026-06-24', GENERATED_AT);

    expectShadowClassificationToRemainShadowOnly(report);
    expectPrimaryDisplayToRemainUnchanged(report);
    expectCanonicalSummaryRowsToRemainUnsupportedShadowStatus(report);
    expectCanonicalAuthorityNotToContainTargetRows(report);
    expectLegacyRawNotPromotedToCanonicalRows(report);
  });

  it('HELD overpaymenti outstanding borçtan düşmeden ayrı evidence olarak taşır', async () => {
    const { service } = makeService();

    const report = await service.compare('tenant-1', 'case-1', '2026-06-24', GENERATED_AT);

    expect(report.totals.canonical).toMatchObject({
      outstandingAmount: 1100,
      totalPaidAmount: 100,
      heldOverpaymentAmount: 80,
    });
    expect(report.totals.canonical).not.toHaveProperty('blockedOverpaymentAmount');
    expect(report.bucketDiffs.find((diff) => diff.bucket === 'HELD_OVERPAYMENT')).toMatchObject({
      canonicalAmount: 80,
      canonicalDisplayable: true,
      status: 'CANONICAL_ONLY',
      classification: 'EXPECTED_CANONICAL_DIVERGENCE',
      severity: 'YELLOW',
    });
  });

  it('finalDebtStates yokken PRINCIPAL uydurmadığını ve primary cutover blocker ürettiğini raporlar', async () => {
    const { service } = makeService();

    const report = await service.compare('tenant-1', 'case-1', '2026-06-24', GENERATED_AT);

    expect(report.bucketDiffs.find((diff) => diff.bucket === 'PRINCIPAL')).toMatchObject({
      legacyAmount: 1000,
      canonicalAmount: null,
      canonicalDisplayable: false,
      status: 'LEGACY_ONLY',
      classification: 'MISSING_CANONICAL_FIELD',
      severity: 'YELLOW',
    });
    expect(report.cutoverReadiness.safeForPrimaryDisplay).toBe(false);
    expect(report.cutoverReadiness.safeForOptInShadow).toBe(true);
    expect(report.cutoverReadiness.blockers).toContain('FINAL_DEBT_STATES_MISSING');
    expect(report.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'FINAL_DEBT_STATES_MISSING',
        classification: 'MISSING_CANONICAL_FIELD',
        severity: 'RED',
      }),
    ]));
  });

  it('CB-01: finalDebtStates varsa PRINCIPAL canonical diff final debt state authority ile karsilastirilir', async () => {
    const { service } = makeService(
      legacySummary({ asilAlacak: 750 }),
      canonicalBalance({
        currencyResults: [
          {
            currency: 'TRY',
            result: {
              engineVersion: 'engine-v1',
              totalDue: 775,
              totalInterest: 25,
              allocations: [{ paymentId: 'pay-1', paymentAmount: 100 }],
              segments: [{ id: 'seg-1' }],
              finalDebtStates: [
                {
                  claimId: 'p1',
                  currency: 'TRY',
                  principal: 750,
                  accruedInterest: 25,
                  costs: {},
                  ancillaries: {},
                },
              ],
            } as any,
          },
        ],
        overpayments: { held: [], blocked: [] },
      }),
    );

    const report = await service.compare('tenant-1', 'case-1', '2026-06-24', GENERATED_AT);

    expect(report.provenance.finalDebtStatesAvailable).toBe(true);
    expect(report.sources.canonicalBalanceDisplay.diagnostics).not.toContain('FINAL_DEBT_STATES_MISSING');
    expect(report.cutoverReadiness.blockers).not.toContain('FINAL_DEBT_STATES_MISSING');
    expect(report.cutoverReadiness.blockers).not.toContain('CLAIM_ITEM_COLLECTED_AMOUNT_NOT_AUTHORITY');
    expect(report.cutoverReadiness.safeForPrimaryDisplay).toBe(false);
    expect(report.cutoverReadiness.safeForOptInShadow).toBe(true);
    expect(report.bucketDiffs.find((diff) => diff.bucket === 'PRINCIPAL')).toMatchObject({
      legacyAmount: 750,
      canonicalAmount: 750,
      canonicalDisplayable: true,
      status: 'MATCH',
      classification: 'EXACT_MATCH',
      severity: 'GREEN',
    });
  });

  it('keeps ClaimItem informational diagnostic out of primary readiness blockers', async () => {
    const { service } = makeService(
      legacySummary({
        asilAlacak: 750,
        takipOncesiFaiz: 0,
        takipSonrasiFaiz: 25,
        faizSegmentleri: { takipOncesi: [], takipSonrasi: [{ id: 'legacy-post' }] },
        toplamTahsilat: 100,
        kalanBorc: 1100,
        sonBorc: 225,
        icraMasraflari: 50,
        vekaletUcreti: 150,
      }),
      canonicalBalance({
        currencyResults: [
          {
            currency: 'TRY',
            result: {
              engineVersion: 'engine-v1',
              totalDue: 900,
              totalInterest: 25,
              allocations: [{ paymentId: 'pay-1', paymentAmount: 100 }],
              segments: [{ id: 'seg-1' }],
              finalDebtStates: [
                {
                  claimId: 'p1',
                  currency: 'TRY',
                  principal: 750,
                  accruedInterest: 25,
                  costs: {},
                  ancillaries: {},
                },
              ],
            } as any,
          },
        ],
        overpayments: { held: [], blocked: [] },
      }),
    );

    const report = await service.compare('tenant-1', 'case-1', '2026-06-24', GENERATED_AT);

    expect(report.comparability.comparable).toBe(true);
    expect(report.provenance.finalDebtStatesAvailable).toBe(true);
    expect(report.provenance.claimItemCollectedAmountUsedAsAuthority).toBe(false);
    expect(report.sources.canonicalBalanceDisplay.diagnostics).toContain('CLAIM_ITEM_COLLECTED_AMOUNT_NOT_AUTHORITY');
    expect(report.sources.canonicalBalanceDisplay.diagnostics).not.toContain('FINAL_DEBT_STATES_MISSING');
    expect(report.cutoverReadiness.blockers).toEqual(expect.arrayContaining([
      'PAID_DELTA',
      'COSTS_DELTA',
      'ATTORNEY_FEE_DELTA',
      'EXPENSE_BUCKET_DELTA',
      'ATTORNEY_FEE_BUCKET_DELTA',
      'MISSING_PAYMENT_ALLOCATION_COMPARISON_EVIDENCE',
      'MISSING_INTEREST_BASE_COMPARISON_EVIDENCE',
      'MISSING_FEE_PROJECTION_COMPARISON_EVIDENCE',
    ]));
    expect(report.cutoverReadiness.safeForPrimaryDisplay).toBe(false);
    expect(report.cutoverReadiness.safeForOptInShadow).toBe(true);
    expect(report.totals.diffs.find((diff) => diff.code === 'TOTAL_DEBT_DELTA')).toBeDefined();
  });

  it('blocks primary readiness when actual ClaimItem authority contamination is proven', () => {
    const readiness = cutoverReadiness({
      display: {
        diagnostics: [],
        provenance: {
          claimItemCollectedAmountUsedAsAuthority: true,
        },
      } as any,
      blockers: [],
      totalDiffs: exactFinancialDiffs(),
      bucketDiffs: [],
      requiredEvidence: ALL_REQUIRED_COMPARISON_EVIDENCE,
    });

    expect(readiness.blockers).toEqual(['CLAIM_ITEM_AUTHORITY_CONTAMINATION']);
    expect(readiness.safeForPrimaryDisplay).toBe(false);
  });

  it('ADR014-PE-01A: B1 cost/fee/expense alanlari NOT_COMPARABLE ise readiness fail-closed kalir', () => {
    const b1Codes = new Set([
      'COSTS_DELTA',
      'ATTORNEY_FEE_DELTA',
      'EXPENSE_BUCKET_DELTA',
      'ATTORNEY_FEE_BUCKET_DELTA',
    ]);
    const diffs = exactFinancialDiffs().map((diff) => b1Codes.has(diff.code)
      ? { ...diff, status: 'NOT_COMPARABLE', severity: 'UNKNOWN_NEEDS_FOLLOWUP' }
      : diff);
    const readiness = cutoverReadiness({
      display: { diagnostics: [], provenance: {} } as any,
      blockers: [],
      totalDiffs: diffs,
      bucketDiffs: [],
      requiredEvidence: ALL_REQUIRED_COMPARISON_EVIDENCE,
    });

    expect(readiness.blockers).toEqual(expect.arrayContaining([...b1Codes]));
    expect(readiness.safeForPrimaryDisplay).toBe(false);
  });

  it('ADR014-PE-01A: tum evidence exact match ise case-level readiness true olabilir', () => {
    const readiness = cutoverReadiness({
      display: { diagnostics: [], provenance: {} } as any,
      blockers: [],
      totalDiffs: exactFinancialDiffs(),
      bucketDiffs: [{
        code: 'HELD_OVERPAYMENT_BUCKET_DELTA',
        status: 'CANONICAL_ONLY',
        severity: 'YELLOW',
      } as any],
      requiredEvidence: ALL_REQUIRED_COMPARISON_EVIDENCE,
    });

    expect(readiness.blockers).toEqual([]);
    expect(readiness.safeForPrimaryDisplay).toBe(true);
  });

  it.each(
    Object.keys(SHADOW_FINANCIAL_DIFF_FIELDS).flatMap((code) => [
      { code, minorUnitDelta: 1, delta: 0.01 },
      { code, minorUnitDelta: -1, delta: -0.01 },
    ]),
  )('ADR014-PE-01A: $code $minorUnitDelta minor-unit farki primary readiness bloklar', ({ code, delta }) => {
    const diffs = exactFinancialDiffs().map((diff) => diff.code === code
      ? {
          ...diff,
          classification: 'EXPECTED_CANONICAL_DIVERGENCE',
          status: 'MAJOR_DELTA',
          severity: 'RED',
          delta,
        }
      : diff);
    const readiness = cutoverReadiness({
      display: { diagnostics: [], provenance: {} } as any,
      blockers: [],
      totalDiffs: diffs,
      bucketDiffs: [],
      requiredEvidence: ALL_REQUIRED_COMPARISON_EVIDENCE,
    });

    expect(readiness.blockers).toContain(code);
    expect(readiness.safeForPrimaryDisplay).toBe(false);
  });

  it('ADR014-PE-01A: backward-compatible MINOR_DELTA girdisi dahi fail-closed bloklanir', () => {
    const diffs = exactFinancialDiffs().map((diff) => diff.code === 'OUTSTANDING_DELTA'
      ? { ...diff, status: 'MINOR_DELTA', severity: 'YELLOW', delta: 0.01 }
      : diff);
    const readiness = cutoverReadiness({
      display: { diagnostics: [], provenance: {} } as any,
      blockers: [],
      totalDiffs: diffs,
      bucketDiffs: [],
      requiredEvidence: ALL_REQUIRED_COMPARISON_EVIDENCE,
    });

    expect(readiness.blockers).toEqual(['OUTSTANDING_DELTA']);
    expect(readiness.safeForPrimaryDisplay).toBe(false);
  });

  it('ADR014-PE-01A: scope-exempt olmayan non-zero financial diff readiness bloklar', () => {
    const diffs = exactFinancialDiffs().map((diff) => diff.code === 'OUTSTANDING_DELTA'
      ? { ...diff, status: 'MAJOR_DELTA', severity: 'RED' }
      : diff);
    const readiness = cutoverReadiness({
      display: { diagnostics: [], provenance: {} } as any,
      blockers: [],
      totalDiffs: diffs,
      bucketDiffs: [],
      requiredEvidence: ALL_REQUIRED_COMPARISON_EVIDENCE,
    });

    expect(readiness.blockers).toEqual(['OUTSTANDING_DELTA']);
    expect(readiness.safeForPrimaryDisplay).toBe(false);
  });

  it('ADR014-PE-01A: UNKNOWN/NOT_COMPARABLE financial evidence readiness bloklar', () => {
    const diffs = exactFinancialDiffs().map((diff) => diff.code === 'INTEREST_DELTA'
      ? { ...diff, status: 'NOT_COMPARABLE', severity: 'UNKNOWN_NEEDS_FOLLOWUP' }
      : diff);
    const readiness = cutoverReadiness({
      display: { diagnostics: [], provenance: {} } as any,
      blockers: [],
      totalDiffs: diffs,
      bucketDiffs: [],
      requiredEvidence: ALL_REQUIRED_COMPARISON_EVIDENCE,
    });

    expect(readiness.blockers).toContain('INTEREST_DELTA');
    expect(readiness.safeForPrimaryDisplay).toBe(false);
  });

  it('ADR014-PE-01A: direct comparison evidence eksikse sahte MATCH yerine typed blocker uretir', () => {
    const readiness = cutoverReadiness({
      display: { diagnostics: [], provenance: {} } as any,
      blockers: [],
      totalDiffs: exactFinancialDiffs(),
      bucketDiffs: [],
      requiredEvidence: {
        paymentAllocationTotals: false,
        interestBase: false,
        feeProjection: false,
      },
    });

    expect(readiness.blockers).toEqual(expect.arrayContaining([
      'MISSING_PAYMENT_ALLOCATION_COMPARISON_EVIDENCE',
      'MISSING_INTEREST_BASE_COMPARISON_EVIDENCE',
      'MISSING_FEE_PROJECTION_COMPARISON_EVIDENCE',
    ]));
    expect(readiness.safeForPrimaryDisplay).toBe(false);
  });

  it('CB-04: ClaimItem informational diagnostic temiz amount match varken primary-ready engellemez', async () => {
    const canonical = canonicalBalance({
      currencyResults: [
        {
          currency: 'TRY',
          result: {
            engineVersion: 'engine-v1',
            totalDue: 900,
            totalInterest: 25,
            allocations: [{ paymentId: 'pay-1', paymentAmount: 100 }],
            segments: [{ id: 'seg-1' }],
            finalDebtStates: [
              {
                claimId: 'p1',
                currency: 'TRY',
                principal: 750,
                accruedInterest: 25,
                costs: {},
                ancillaries: {},
              },
            ],
          } as any,
        },
      ],
      overpayments: { held: [], blocked: [] },
    }) as CaseBalanceResult & {
      claimItems?: Array<{ demandedAmount: number; collectedAmount: number; remainingAmount: number }>;
    };
    canonical.claimItems = [{ demandedAmount: 1000, collectedAmount: 999, remainingAmount: 1 }];
    const { service } = makeService(
      legacySummary({
        asilAlacak: 750,
        takipOncesiFaiz: 0,
        takipSonrasiFaiz: 25,
        faizSegmentleri: { takipOncesi: [], takipSonrasi: [{ id: 'legacy-post' }] },
        toplamTahsilat: 100,
        kalanBorc: 1100,
        sonBorc: 225,
        icraMasraflari: 50,
        vekaletUcreti: 150,
      }),
      canonical,
    );

    const report = await service.compare('tenant-1', 'case-1', '2026-06-24', GENERATED_AT);

    expect(report.provenance.claimItemCollectedAmountUsedAsAuthority).toBe(false);
    expect(report.bucketDiffs.find((diff) => diff.bucket === 'PRINCIPAL')).toMatchObject({
      legacyAmount: 750,
      canonicalAmount: 750,
      canonicalDisplayable: true,
      status: 'MATCH',
      classification: 'EXACT_MATCH',
      severity: 'GREEN',
    });
    expect(report.totals.diffs.filter((diff) => diff.severity === 'RED')).toEqual([]);
    expect(report.bucketDiffs.filter((diff) => diff.severity === 'RED')).toEqual([]);
    expect(report.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'CLAIM_ITEM_COLLECTED_AMOUNT_NOT_AUTHORITY',
        classification: 'LEGACY_AUTHORITY_RISK',
      }),
    ]));
    expect(report.cutoverReadiness.blockers).not.toContain('CLAIM_ITEM_COLLECTED_AMOUNT_NOT_AUTHORITY');
    expect(report.cutoverReadiness.safeForPrimaryDisplay).toBe(false);
    expect(report.cutoverReadiness.blockers).toEqual(expect.arrayContaining([
      'PAID_DELTA',
      'COSTS_DELTA',
      'ATTORNEY_FEE_DELTA',
      'MISSING_PAYMENT_ALLOCATION_COMPARISON_EVIDENCE',
    ]));
    expect(report.cutoverReadiness.safeForOptInShadow).toBe(true);
  });

  it('CB-04: finalDebtStates yokken ClaimItem derived remaining principal yerine kullanilmaz', async () => {
    const canonical = canonicalBalance({
      currencyResults: [
        {
          currency: 'TRY',
          result: {
            engineVersion: 'engine-v1',
            totalDue: 1,
            totalInterest: 0,
            allocations: [],
            segments: [],
          } as any,
        },
      ],
      projections: { costs: {}, ancillaries: {} },
      overpayments: { held: [], blocked: [] },
    }) as CaseBalanceResult & {
      claimItems?: Array<{ demandedAmount: number; collectedAmount: number; remainingAmount: number }>;
    };
    canonical.claimItems = [{ demandedAmount: 1000, collectedAmount: 999, remainingAmount: 1 }];
    const { service } = makeService(
      legacySummary({
        asilAlacak: 1,
        takipOncesiFaiz: 0,
        takipSonrasiFaiz: 0,
        toplamTahsilat: 0,
        kalanBorc: 1,
        icraMasraflari: 0,
        vekaletUcreti: 0,
      }),
      canonical,
    );

    const report = await service.compare('tenant-1', 'case-1', '2026-06-24', GENERATED_AT);

    expect(report.provenance.claimItemCollectedAmountUsedAsAuthority).toBe(false);
    expect(report.provenance.finalDebtStatesAvailable).toBe(false);
    expect(report.bucketDiffs.find((diff) => diff.bucket === 'PRINCIPAL')).toMatchObject({
      legacyAmount: 1,
      canonicalAmount: null,
      canonicalDisplayable: false,
      status: 'LEGACY_ONLY',
      classification: 'MISSING_CANONICAL_FIELD',
    });
    expect(report.cutoverReadiness.blockers).toEqual(expect.arrayContaining([
      'FINAL_DEBT_STATES_MISSING',
      'PAID_DELTA',
      'COSTS_DELTA',
      'ATTORNEY_FEE_DELTA',
      'PRINCIPAL_BUCKET_DELTA',
      'EXPENSE_BUCKET_DELTA',
      'ATTORNEY_FEE_BUCKET_DELTA',
      'MISSING_PAYMENT_ALLOCATION_COMPARISON_EVIDENCE',
      'MISSING_INTEREST_BASE_COMPARISON_EVIDENCE',
      'MISSING_FEE_PROJECTION_COMPARISON_EVIDENCE',
    ]));
    expect(report.diagnostics.map((diagnostic) => diagnostic.code)).toContain('CLAIM_ITEM_COLLECTED_AMOUNT_NOT_AUTHORITY');
  });

  it('CB-01: legacy ve canonical principal farkliysa deterministic amount diff uretir', async () => {
    const { service } = makeService(
      legacySummary({ asilAlacak: 900 }),
      canonicalBalance({
        currencyResults: [
          {
            currency: 'TRY',
            result: {
              engineVersion: 'engine-v1',
              totalDue: 775,
              totalInterest: 25,
              allocations: [{ paymentId: 'pay-1', paymentAmount: 100 }],
              segments: [{ id: 'seg-1' }],
              finalDebtStates: [
                {
                  claimId: 'p1',
                  currency: 'TRY',
                  principal: 750,
                  accruedInterest: 25,
                  costs: {},
                  ancillaries: {},
                },
              ],
            } as any,
          },
        ],
        overpayments: { held: [], blocked: [] },
      }),
    );

    const report = await service.compare('tenant-1', 'case-1', '2026-06-24', GENERATED_AT);

    expect(report.bucketDiffs.find((diff) => diff.bucket === 'PRINCIPAL')).toMatchObject({
      legacyAmount: 900,
      canonicalAmount: 750,
      canonicalDisplayable: true,
      status: 'MAJOR_DELTA',
      classification: 'EXPECTED_CANONICAL_DIVERGENCE',
      severity: 'RED',
      delta: -150,
    });
    expect(report.cutoverReadiness.safeForPrimaryDisplay).toBe(false);
    expect(report.cutoverReadiness.blockers).not.toContain('FINAL_DEBT_STATES_MISSING');
  });

  it('legacy canonicalShadow alanını canonical source olarak kullanmaz; sadece diagnostic/provenance işareti yapar', async () => {
    const { service, caseBalance } = makeService(legacySummary({
      canonicalShadow: {
        status: 'OK',
        legacyCurrency: 'TRY',
        canonicalTotalDue: 999999,
      },
    }));

    const report = await service.compare('tenant-1', 'case-1', '2026-06-24', GENERATED_AT);

    expect(caseBalance.computeCaseBalance).toHaveBeenCalledTimes(1);
    expect(report.totals.canonical?.raw.claimRemaining).toBe(900);
    expect(report.diagnostics.map((diagnostic) => diagnostic.code)).toContain('CANONICAL_SHADOW_PRESENT_NOT_USED_AS_SOURCE');
    expect(JSON.stringify(report)).not.toContain('999999');
  });

  it('exact amount karşılaştırmalarını EXACT_MATCH / GREEN olarak sınıflandırır', async () => {
    const { service } = makeService(legacySummary({
      takipOncesiFaiz: 0,
      takipSonrasiFaiz: 25,
      faizSegmentleri: { takipOncesi: [], takipSonrasi: [{ id: 'legacy-post' }] },
      toplamTahsilat: 100,
      kalanBorc: 1100,
      icraMasraflari: 50,
      vekaletUcreti: 150,
    }));

    const report = await service.compare('tenant-1', 'case-1', '2026-06-24', GENERATED_AT);

    expect(report.totals.diffs.find((diff) => diff.code === 'OUTSTANDING_DELTA')).toMatchObject({
      classification: 'EXACT_MATCH',
      severity: 'GREEN',
      status: 'MATCH',
      delta: 0,
    });
    expect(report.totals.diffs.find((diff) => diff.code === 'INTEREST_DELTA')).toMatchObject({
      classification: 'EXACT_MATCH',
      severity: 'GREEN',
      status: 'MATCH',
      delta: 0,
    });
  });

  it.each([
    { legacyOutstanding: 1099.99, minorUnitDelta: 1, expectedDelta: 0.01 },
    { legacyOutstanding: 1100.01, minorUnitDelta: -1, expectedDelta: -0.01 },
  ])(
    'ADR014-PE-01A: $minorUnitDelta minor-unit fark yuzde 1 altinda olsa da MINOR_DELTA/YELLOW uretmez',
    async ({ legacyOutstanding, expectedDelta }) => {
      const { service } = makeService(legacySummary({ kalanBorc: legacyOutstanding }));

      const report = await service.compare('tenant-1', 'case-1', '2026-06-24', GENERATED_AT);

      expect(report.totals.diffs.find((diff) => diff.code === 'OUTSTANDING_DELTA')).toMatchObject({
        classification: 'EXPECTED_CANONICAL_DIVERGENCE',
        status: 'MAJOR_DELTA',
        severity: 'RED',
        delta: expectedDelta,
      });
      expect(report.cutoverReadiness.blockers).toContain('OUTSTANDING_DELTA');
      expect(report.cutoverReadiness.safeForPrimaryDisplay).toBe(false);
    },
  );

  it('eski özet faizi hesaplamadıysa 0 TL gösterilmez; fark ve kesme engeli sürer', async () => {
    const { service } = makeService(legacySummary({ takipOncesiFaiz: null, takipSonrasiFaiz: null }));

    const report = await service.compare('tenant-1', 'case-1', '2026-06-24', GENERATED_AT);

    expect(report.totals.legacy?.interestAmount).toBeNull();
    expect(report.totals.diffs.find((diff) => diff.code === 'INTEREST_DELTA')).toMatchObject({ legacyAmount: null, status: 'CANONICAL_ONLY' });
    expect(report.comparability.warnings.map((warning) => warning.code)).toContain('LEGACY_INTEREST_STUB_OR_EMPTY');
    expect(report.cutoverReadiness.blockers).toContain('INTEREST_DELTA');
  });

  it('currency mismatch varsa amount comparison yapmaz ve RED blocker döner', async () => {
    const { service } = makeService(legacySummary({ currency: 'USD' }));

    const report = await service.compare('tenant-1', 'case-1', '2026-06-24', GENERATED_AT);

    expect(report.comparability).toMatchObject({
      comparable: false,
      classification: 'CURRENCY_MISMATCH',
      severity: 'RED',
    });
    expect(report.comparability.blockers).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'CURRENCY_MISMATCH',
        classification: 'CURRENCY_MISMATCH',
        severity: 'RED',
      }),
    ]));
    expect(report.totals.diffs).toEqual(expect.arrayContaining([
      expect.objectContaining({
        classification: 'CURRENCY_MISMATCH',
        severity: 'RED',
        status: 'NOT_COMPARABLE',
        delta: null,
        deltaPercent: null,
      }),
    ]));
    for (const diff of [...report.totals.diffs, ...report.bucketDiffs]) {
      expect(diff).toMatchObject({
        classification: 'CURRENCY_MISMATCH',
        severity: 'RED',
        status: 'NOT_COMPARABLE',
        legacyAmount: null,
        canonicalAmount: null,
        delta: null,
        deltaPercent: null,
      });
    }
    expect(report.cutoverReadiness.safeForPrimaryDisplay).toBe(false);
    expect(report.cutoverReadiness.safeForOptInShadow).toBe(false);
    expect(report.cutoverReadiness.blockers).toContain('CURRENCY_MISMATCH');
  });

  it('tenant/case mismatch varsa cross-context veriyi sessizce comparable yapmaz', async () => {
    const { service } = makeService(legacySummary({ tenantId: 'tenant-other', caseId: 'case-other' }));

    const report = await service.compare('tenant-1', 'case-1', '2026-06-24', GENERATED_AT);

    expect(report.comparability).toMatchObject({
      comparable: false,
      classification: 'CONTEXT_MISMATCH',
      severity: 'RED',
    });
    expect(report.comparability.blockers).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'CONTEXT_MISMATCH',
        classification: 'CONTEXT_MISMATCH',
        severity: 'RED',
      }),
    ]));
    expect(report.bucketDiffs).toEqual(expect.arrayContaining([
      expect.objectContaining({
        classification: 'CONTEXT_MISMATCH',
        status: 'NOT_COMPARABLE',
      }),
    ]));
    for (const diff of [...report.totals.diffs, ...report.bucketDiffs]) {
      expect(diff).toMatchObject({
        classification: 'CONTEXT_MISMATCH',
        severity: 'RED',
        status: 'NOT_COMPARABLE',
        legacyAmount: null,
        canonicalAmount: null,
        delta: null,
        deltaPercent: null,
      });
    }
    expect(report.cutoverReadiness.safeForPrimaryDisplay).toBe(false);
    expect(report.cutoverReadiness.safeForOptInShadow).toBe(false);
    expect(report.cutoverReadiness.blockers).toContain('CONTEXT_MISMATCH');
  });

  it('canonical top-level multi-currency unsafe ise amount comparison yapmaz', async () => {
    const { service } = makeService(
      legacySummary({ currency: 'TRY' }),
      canonicalBalance({
        currencyResults: [
          {
            currency: 'TRY',
            result: {
              engineVersion: 'engine-v1',
              totalDue: 900,
              totalInterest: 25,
              allocations: [{ paymentId: 'pay-1', paymentAmount: 100 }],
              segments: [{ id: 'seg-1' }],
            } as any,
          },
          {
            currency: 'USD',
            result: {
              engineVersion: 'engine-v1',
              totalDue: 50,
              totalInterest: 5,
              allocations: [],
              segments: [{ id: 'seg-usd' }],
            } as any,
          },
        ],
        overpayments: { held: [], blocked: [] },
      }),
    );

    const report = await service.compare('tenant-1', 'case-1', '2026-06-24', GENERATED_AT);

    expect(report.comparability).toMatchObject({
      comparable: false,
      classification: 'CANONICAL_UNSAFE',
      severity: 'RED',
    });
    expect(report.comparability.blockers).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'CANONICAL_CURRENCY_UNSAFE',
        classification: 'CANONICAL_UNSAFE',
        severity: 'RED',
      }),
    ]));
    expect(report.sources.canonicalBalanceDisplay.diagnostics).toContain('MULTI_CURRENCY_DISPLAY_UNSAFE');
    expect(report.sources.canonicalBalanceDisplay.unsafeSources).toContain('MULTI_CURRENCY_DISPLAY_UNSAFE');
    for (const diff of [...report.totals.diffs, ...report.bucketDiffs]) {
      expect(diff).toMatchObject({
        classification: 'CANONICAL_UNSAFE',
        severity: 'RED',
        status: 'NOT_COMPARABLE',
        legacyAmount: null,
        canonicalAmount: null,
        delta: null,
        deltaPercent: null,
      });
    }
    expect(report.cutoverReadiness.safeForPrimaryDisplay).toBe(false);
    expect(report.cutoverReadiness.safeForOptInShadow).toBe(false);
    expect(report.cutoverReadiness.blockers).toContain('CANONICAL_CURRENCY_UNSAFE');
  });

  it('canonical top-level unknown currency unsafe ise amount comparison yapmaz', async () => {
    const { service } = makeService(
      legacySummary({ currency: 'TRY' }),
      canonicalBalance({
        currencyResults: [],
        overpayments: { held: [], blocked: [] },
      }),
    );

    const report = await service.compare('tenant-1', 'case-1', '2026-06-24', GENERATED_AT);

    expect(report.comparability).toMatchObject({
      comparable: false,
      classification: 'CANONICAL_UNSAFE',
      severity: 'RED',
    });
    expect(report.comparability.blockers).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'CANONICAL_CURRENCY_UNSAFE',
        classification: 'CANONICAL_UNSAFE',
        severity: 'RED',
      }),
    ]));
    expect(report.currency).toBe('UNKNOWN');
    expect(report.sources.canonicalBalanceDisplay.diagnostics).toContain('MULTI_CURRENCY_DISPLAY_UNSAFE');
    expect(report.sources.canonicalBalanceDisplay.unsafeSources).toContain('MULTI_CURRENCY_DISPLAY_UNSAFE');
    for (const diff of [...report.totals.diffs, ...report.bucketDiffs]) {
      expect(diff).toMatchObject({
        classification: 'CANONICAL_UNSAFE',
        severity: 'RED',
        status: 'NOT_COMPARABLE',
        legacyAmount: null,
        canonicalAmount: null,
        delta: null,
        deltaPercent: null,
      });
    }
    expect(report.cutoverReadiness.safeForPrimaryDisplay).toBe(false);
    expect(report.cutoverReadiness.safeForOptInShadow).toBe(false);
    expect(report.cutoverReadiness.blockers).toContain('CANONICAL_CURRENCY_UNSAFE');
  });

  it('OVERPAYMENT_BLOCKED borç/totals kalemi değil diagnostic ve cutover blocker olarak kalır', async () => {
    const { service } = makeService();

    const report = await service.compare('tenant-1', 'case-1', '2026-06-24', GENERATED_AT);

    expect(report.totals.canonical).not.toHaveProperty('blockedOverpaymentAmount');
    expect(report.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'OVERPAYMENT_BLOCKED',
        classification: 'CANONICAL_UNSAFE',
      }),
    ]));
    expect(report.cutoverReadiness.blockers).toContain('OVERPAYMENT_BLOCKED');
  });

  it('NAFAKA legacy satırını canonical PRINCIPAL bucket kaynağı yapmaz', async () => {
    const { service } = makeService(legacySummary({
      kalemTuru: 'NAFAKA',
      asilAlacak: 750,
    }));

    const report = await service.compare('tenant-1', 'case-1', '2026-06-24', GENERATED_AT);

    expect(report.bucketDiffs.find((diff) => diff.bucket === 'PRINCIPAL')).toMatchObject({
      legacyField: 'legacy.asilAlacak',
      canonicalField: 'canonical.bucket.PRINCIPAL',
      legacyAmount: 750,
      canonicalAmount: null,
      classification: 'MISSING_CANONICAL_FIELD',
    });
    expect(report.provenance.claimItemCollectedAmountUsedAsAuthority).toBe(false);
  });

  it('shadow diff read-only kalır; tahsilat/bakiye tabloları için mutator çağırmaz', async () => {
    const { service, mutators } = makeService();

    await service.compare('tenant-1', 'case-1', '2026-06-24', GENERATED_AT);

    for (const mutator of Object.values(mutators)) {
      expect(mutator).not.toHaveBeenCalled();
    }
  });

  it('legacy üretilemezse merge/cutover değil blocker içeren read-only rapor döner', async () => {
    const { service } = makeService(new Error('Dosya bulunamadı'), canonicalBalance());

    const report = await service.compare('tenant-1', 'missing', '2026-06-24', GENERATED_AT);

    expect(report.sources.legacyCalculationSummary.available).toBe(false);
    expect(report.sources.canonicalBalanceDisplay.available).toBe(true);
    expect(report.comparability.comparable).toBe(false);
    expect(report.comparability.blockers).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'LEGACY_UNAVAILABLE',
        classification: 'MISSING_LEGACY_FIELD',
        severity: 'RED',
      }),
    ]));
    expect(report.cutoverReadiness.safeForOptInShadow).toBe(false);
  });

  it('canonical display üretilemezse legacy davranışı değiştirmeden blocker raporu üretir', async () => {
    const { service } = makeService(legacySummary(), new Error('engine down'));

    const report = await service.compare('tenant-1', 'case-1', '2026-06-24', GENERATED_AT);

    expect(report.sources.legacyCalculationSummary.available).toBe(true);
    expect(report.sources.canonicalBalanceDisplay.available).toBe(false);
    expect(report.sources.canonicalBalanceDisplay.diagnostics).toEqual(['CANONICAL_UNAVAILABLE:engine down']);
    expect(report.comparability.blockers).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'CANONICAL_DISPLAY_UNAVAILABLE',
        classification: 'MISSING_CANONICAL_FIELD',
        severity: 'RED',
      }),
    ]));
  });
});

describe('K3-L KP-7: gölge rapor hesap tarihini ve tahsilat bloğunu taşır', () => {
  it('rapor asOfDate = istenen tarih; canonical receipts aynı tarih kapsamında', async () => {
    const { service } = makeService();

    const report = await service.compare('tenant-1', 'case-1', '2026-06-24', GENERATED_AT);

    expect(report.asOfDate).toBe('2026-06-24');
    expect(report.totals.canonical?.receipts).toMatchObject({
      asOfDate: '2026-06-24',
      receivedAmount: 100,
      appliedToDebtAmount: 100,
      notAppliedAmount: 0,
    });
    expect(report.totals.canonical).toMatchObject({ grossReceivedAmount: 100, totalPaidAmount: 100 });
  });
});
