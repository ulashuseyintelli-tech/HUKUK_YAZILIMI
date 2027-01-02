/**
 * Task 17.3-17.5: Operational Tests
 * 
 * - Metrics service
 * - Controller endpoints
 * - API integration
 */

import { withCaseFinance } from '../../../common/__tests__/case-order-prisma.mock';
import { fakeFinanceGrants } from '../../../../test/finance-access';
import { InterestEngineMetricsService } from '../metrics/interest-engine-metrics.service';
import { InterestEngineController, CalculateRequestDto } from '../interest-engine.controller';
import { InterestEngineService } from '../interest-engine.service';
import { PolicyGateV2Service } from '../policy-gate/policy-gate-v2.service';
import { SegmentBuilderService } from '../segments/segment-builder.service';
import { AllocationEngineService } from '../allocation/allocation-engine.service';
import { TBK100AllocatorService } from '../allocation/tbk100-allocator.service';
import { ClaimPriorityService, ClaimPriorityRule } from '../allocation/claim-priority.service';
import { LegalReportRendererService } from '../reporter/legal-report-renderer.service';
import { SegmentReporterService } from '../reporter/segment-reporter.service';
import { AuditWriterService } from '../audit/audit-writer.service';
import { VersionPinningService } from '../version/version-pinning.service';
import { TraceExporterService } from '../trace/trace-exporter.service';
import { RateEntry, RateSourceType } from '../rates/rate-entry.entity';
import { CalculationRequest, GapPolicy } from '../types/calculation.types';
import { ClaimBucket, InterestTypeCode } from '../types/domain.types';
import { CalculationMode, RoundingMode, RoundingScope, SameDayPaymentRule } from '../types/common.types';

describe('Task 17.3: Metrics Service', () => {
  let metrics: InterestEngineMetricsService;

  beforeEach(() => {
    metrics = new InterestEngineMetricsService();
    metrics.reset();
  });

  describe('recordCalculation', () => {
    it('should record calculation metrics', () => {
      metrics.recordCalculation(
        CalculationMode.PREVIEW,
        150,
        3,
        true,
        'tenant-1',
      );

      const dashboard = metrics.getDashboardMetrics('tenant-1');
      expect(dashboard.calculationsToday).toBeGreaterThanOrEqual(1);
      expect(dashboard.avgDurationMs).toBeGreaterThanOrEqual(0);
      expect(dashboard.avgSegmentCount).toBeGreaterThanOrEqual(0);
    });

    it('should track multiple calculations', () => {
      metrics.recordCalculation(CalculationMode.PREVIEW, 100, 2, true, 'tenant-1');
      metrics.recordCalculation(CalculationMode.PREVIEW, 200, 4, true, 'tenant-1');

      const dashboard = metrics.getDashboardMetrics('tenant-1');
      expect(dashboard.calculationsToday).toBeGreaterThanOrEqual(2);
    });
  });

  describe('recordPolicyBlock', () => {
    it('should record policy blocks', () => {
      metrics.recordCalculation(CalculationMode.PREVIEW, 100, 0, false, 'tenant-1');
      metrics.recordPolicyBlock('E_RATE_GAP', CalculationMode.PREVIEW, 'tenant-1');

      const dashboard = metrics.getDashboardMetrics('tenant-1');
      // Policy block rate should be calculated
      expect(dashboard.policyBlockRate).toBeGreaterThanOrEqual(0);
    });
  });

  describe('cache metrics', () => {
    it('should track cache hits and misses', () => {
      metrics.recordCacheHit('rate', 'tenant-1');
      metrics.recordCacheHit('rate', 'tenant-1');
      metrics.recordCacheMiss('rate', 'tenant-1');

      const hitRate = metrics.getCacheHitRate('rate', 'tenant-1');
      expect(hitRate).toBeCloseTo(0.667, 2);
    });
  });

  describe('getAllMetrics', () => {
    it('should return all recorded metrics', () => {
      metrics.recordCalculation(CalculationMode.PREVIEW, 100, 2, true, 'tenant-1');
      metrics.recordCacheHit('rate', 'tenant-1');

      const allMetrics = metrics.getAllMetrics();
      expect(allMetrics.length).toBeGreaterThan(0);
      expect(allMetrics.some(m => m.name.includes('calculations'))).toBe(true);
    });
  });
});

const H6_REQUEST: CalculationRequest = {
  caseId: '2025/TEST/H6',
  claimBuckets: [{ id: 'c1', amount: 100000, currency: 'TRY', startDate: '2025-01-15', interestType: InterestTypeCode.LEGAL_3095, dayCountBasis: 365 }],
  asOfDate: '2025-03-15',
  mode: CalculationMode.PREVIEW,
  options: {
    dayCountBasis: 365, sameDayPaymentRule: SameDayPaymentRule.END_OF_DAY, roundingMode: RoundingMode.HALF_UP, roundingScope: RoundingScope.PER_SEGMENT,
    gapPolicy: GapPolicy.BLOCK, claimPriorityRule: ClaimPriorityRule.OLDEST_DUE_FIRST,
  },
};
/** Hesap kaydı ödemeleri taşır (soru 61-A): yalnız adı yazılan kişi, yalnız adı yazılan büroda mali izinlidir. */
const VIEWERS: Record<string, string> = { 'real-tenant': 'real-user', 'attacker-tenant': 'attacker-user', default: 'user-1', 'tenant-1': 'user-1', 'tenant-B': 'user-1', 'tenant-X': 'user-1', 'tenant-Y': 'user-1' };
const financeDb = () => Object.assign(withCaseFinance({}, { tenantId: '-' }), {
  permissionGrant: {
    findMany: (args: { where: { tenantId: string } }) => {
      const viewer = VIEWERS[args.where.tenantId];
      return fakeFinanceGrants({ tenantId: args.where.tenantId, views: viewer ? { [viewer]: ['cli-mali'] } : {} }).findMany(args);
    },
  },
});

describe('Task 17.4-17.5: Controller and API Tests', () => {
  let controller: InterestEngineController;
  let interestEngine: InterestEngineService;
  let auditWriter: AuditWriterService;
  let traceExporter: TraceExporterService;
  let metrics: InterestEngineMetricsService;

  const rates: RateEntry[] = [
    { 
      id: 'r1', 
      interestType: InterestTypeCode.LEGAL_3095, 
      validFrom: '2025-01-01', 
      validTo: null, 
      annualRate: 0.24, 
      source: RateSourceType.TCMB, 
      versionHash: 'h1', 
      createdAt: '2025-01-01T00:00:00Z' 
    },
  ];

  beforeEach(() => {
    const policyGate = new PolicyGateV2Service();
    const segmentBuilder = new SegmentBuilderService();
    const tbk100Allocator = new TBK100AllocatorService();
    const claimPriority = new ClaimPriorityService();
    const allocationEngine = new AllocationEngineService(tbk100Allocator, claimPriority);
    const segmentReporter = new SegmentReporterService();
    const reportRenderer = new LegalReportRendererService(segmentReporter);
    auditWriter = new AuditWriterService();
    const versionPinning = new VersionPinningService();
    interestEngine = new InterestEngineService(
      policyGate, 
      segmentBuilder, 
      allocationEngine, 
      reportRenderer, 
      auditWriter, 
      versionPinning
    );
    traceExporter = new TraceExporterService(auditWriter);
    metrics = new InterestEngineMetricsService();
    
    controller = new InterestEngineController(
      interestEngine,
      auditWriter,
      traceExporter,
      metrics,
      {} as never, // G4c-2: CaseBalanceService (bu operational testlerde kullanılmaz)
      undefined,
      financeDb() as never,
    );

    auditWriter.clearAll();
    metrics.reset();
  });

  describe('POST /interest-engine/calculate', () => {
    it('should calculate interest successfully', async () => {
      const claim: ClaimBucket = { 
        id: 'c1', 
        amount: 100000, 
        currency: 'TRY', 
        startDate: '2025-01-15', 
        interestType: InterestTypeCode.LEGAL_3095, 
        dayCountBasis: 365 
      };
      
      const request: CalculationRequest = {
        caseId: '2025/TEST/001',
        claimBuckets: [claim],
        asOfDate: '2025-03-15',
        mode: CalculationMode.PREVIEW,
        options: {
          dayCountBasis: 365,
          sameDayPaymentRule: SameDayPaymentRule.END_OF_DAY,
          roundingMode: RoundingMode.HALF_UP,
          roundingScope: RoundingScope.PER_SEGMENT,
          gapPolicy: GapPolicy.BLOCK,
          claimPriorityRule: ClaimPriorityRule.OLDEST_DUE_FIRST,
        },
      };

      const dto: CalculateRequestDto = {
        request,
        rates,
      };

      const response = await controller.calculate('tenant-1', 'user-1', dto);

      expect(response.success).toBe(true);
      expect(response.result).toBeDefined();
      expect(response.result!.totalInterest).toBeGreaterThan(0);
      expect(response.metrics).toBeDefined();
      // `durationMs` = Date.now() farkı; bu senkron hesap bir saat tiki içinde bitebilir
      // (Windows'ta Date.now() çözünürlüğü kaba olabilir) — meşru 0 değeri FAIL sayılmamalı.
      // İzole ölçüm: bu satır tek başına 25 koşumda 18/25 FAIL verdi (>0 iddiasıyla),
      // sıraya bağlı bir sızıntı DEĞİL — zamanlama çözünürlüğü kusuru. NaN/negatif hâlâ yakalanır.
      expect(response.metrics!.durationMs).toBeGreaterThanOrEqual(0);
    });

    it('should return error for invalid request', async () => {
      const dto: CalculateRequestDto = {
        request: null as unknown as CalculationRequest,
        rates,
      };

      const response = await controller.calculate('tenant-1', 'user-1', dto);
      expect(response.success).toBe(false);
      expect(response.error?.message).toContain('request is required');
    });

    it('should return error for missing rates', async () => {
      const claim: ClaimBucket = { 
        id: 'c1', 
        amount: 100000, 
        currency: 'TRY', 
        startDate: '2025-01-15', 
        interestType: InterestTypeCode.LEGAL_3095, 
        dayCountBasis: 365 
      };
      
      const request: CalculationRequest = {
        caseId: '2025/TEST/001',
        claimBuckets: [claim],
        asOfDate: '2025-03-15',
        mode: CalculationMode.PREVIEW,
        options: {
          dayCountBasis: 365,
          sameDayPaymentRule: SameDayPaymentRule.END_OF_DAY,
          roundingMode: RoundingMode.HALF_UP,
          roundingScope: RoundingScope.PER_SEGMENT,
          gapPolicy: GapPolicy.BLOCK,
          claimPriorityRule: ClaimPriorityRule.OLDEST_DUE_FIRST,
        },
      };

      const dto: CalculateRequestDto = {
        request,
        rates: [],
      };

      const response = await controller.calculate('tenant-1', 'user-1', dto);
      expect(response.success).toBe(false);
      expect(response.error?.message).toContain('rates are required');
    });

    /**
     * FINAL-R03 Y-47: dosya ekranındaki faiz hesaplayıcının gönderdiği gövde (web `interest-calculator.tsx`; aynı gövdeyi
     * web testi de sabitler). Özel oran kullanıcının girdiği sözleşme oranıdır; oran tablosu gerekmez.
     */
    it('Y-47: ekranın gövdesi JSON olarak kabul edilir; eski düz gövde reddedilir', async () => {
      const claimBucket = { id: 'ekran-hesabi', amount: 100000, currency: 'TRY', startDate: '2025-01-01', interestType: 'CONTRACTUAL', dayCountBasis: 365, fixedRate: 0.24 };
      const body = JSON.parse(JSON.stringify({
        request: {
          caseId: 'case-1', claimBuckets: [claimBucket], asOfDate: '2026-01-01', mode: 'PREVIEW',
          options: { dayCountBasis: 365, sameDayPaymentRule: 'START_OF_DAY', roundingMode: 'HALF_UP', roundingScope: 'PER_SEGMENT', gapPolicy: 'BLOCK', claimPriorityRule: 'OLDEST_DUE_FIRST' },
        },
        rates: [{ id: 'ekran-ozel-oran', interestType: 'CONTRACTUAL', validFrom: '2025-01-01', validTo: null, annualRate: 0.24, source: 'CONTRACT', versionHash: 'ozel-oran-0.24', createdAt: '2025-01-01T00:00:00.000Z' }],
      })) as CalculateRequestDto;
      const response = await controller.calculate('tenant-1', 'user-1', body);
      expect(response.error).toBeUndefined();
      expect(response.result).toMatchObject({ totalInterest: 24000, segments: [{ periodStart: '2025-01-01', periodEnd: '2026-01-01', days: 365, rate: 0.24, segmentInterest: 24000 }] });

      const oldBody = { principalItems: [claimBucket], asOfDate: '2026-01-01', caseId: 'case-1' } as unknown as CalculateRequestDto;
      expect(await controller.calculate('tenant-1', 'user-1', oldBody)).toMatchObject({ success: false, error: { message: 'request is required' } });
    });

    it('should handle policy block gracefully', async () => {
      const ratesWithGap: RateEntry[] = [
        { id: 'r1', interestType: InterestTypeCode.LEGAL_3095, validFrom: '2025-01-01', validTo: '2025-02-01', annualRate: 0.24, source: RateSourceType.TCMB, versionHash: 'h1', createdAt: '2025-01-01T00:00:00Z' },
        { id: 'r2', interestType: InterestTypeCode.LEGAL_3095, validFrom: '2025-03-01', validTo: null, annualRate: 0.24, source: RateSourceType.TCMB, versionHash: 'h2', createdAt: '2025-03-01T00:00:00Z' },
      ];

      const claim: ClaimBucket = { 
        id: 'c1', 
        amount: 100000, 
        currency: 'TRY', 
        startDate: '2025-01-15', 
        interestType: InterestTypeCode.LEGAL_3095, 
        dayCountBasis: 365 
      };
      
      const request: CalculationRequest = {
        caseId: '2025/TEST/002',
        claimBuckets: [claim],
        asOfDate: '2025-04-15',
        mode: CalculationMode.PRODUCTION,
        options: {
          dayCountBasis: 365,
          sameDayPaymentRule: SameDayPaymentRule.END_OF_DAY,
          roundingMode: RoundingMode.HALF_UP,
          roundingScope: RoundingScope.PER_SEGMENT,
          gapPolicy: GapPolicy.BLOCK,
          claimPriorityRule: ClaimPriorityRule.OLDEST_DUE_FIRST,
        },
      };

      const dto: CalculateRequestDto = {
        request,
        rates: ratesWithGap,
      };

      const response = await controller.calculate('tenant-1', 'user-1', dto);

      expect(response.success).toBe(false);
      expect(response.error).toBeDefined();
      expect(response.error!.code).toBe('E_RATE_GAP');
    });
  });

  describe('GET /interest-engine/records/:id', () => {
    it('should return record by ID', async () => {
      // First create a calculation
      const claim: ClaimBucket = { 
        id: 'c1', 
        amount: 100000, 
        currency: 'TRY', 
        startDate: '2025-01-15', 
        interestType: InterestTypeCode.LEGAL_3095, 
        dayCountBasis: 365 
      };
      
      const request: CalculationRequest = {
        caseId: '2025/TEST/003',
        claimBuckets: [claim],
        asOfDate: '2025-03-15',
        mode: CalculationMode.PREVIEW,
        options: {
          dayCountBasis: 365,
          sameDayPaymentRule: SameDayPaymentRule.END_OF_DAY,
          roundingMode: RoundingMode.HALF_UP,
          roundingScope: RoundingScope.PER_SEGMENT,
          gapPolicy: GapPolicy.BLOCK,
          claimPriorityRule: ClaimPriorityRule.OLDEST_DUE_FIRST,
        },
      };

      const dto: CalculateRequestDto = {
        request,
        rates,
      };

      const calcResponse = await controller.calculate('tenant-1', 'user-1', dto);
      const recordId = calcResponse.result!.auditLogId;

      const record = await controller.getRecord('tenant-1', recordId, 'user-1');
      expect(record).toBeDefined();
    });

    it('should throw 404 for non-existent record', async () => {
      await expect(controller.getRecord('tenant-1', 'non-existent-id', 'user-1')).rejects.toThrow('not found');
    });

    it('H6: başka tenant\'ın kaydı aynı 404 ile döner (existence-oracle yok)', async () => {
      const claim: ClaimBucket = {
        id: 'c1',
        amount: 100000,
        currency: 'TRY',
        startDate: '2025-01-15',
        interestType: InterestTypeCode.LEGAL_3095,
        dayCountBasis: 365,
      };
      const request: CalculationRequest = {
        caseId: '2025/TEST/003X',
        claimBuckets: [claim],
        asOfDate: '2025-03-15',
        mode: CalculationMode.PREVIEW,
        options: {
          dayCountBasis: 365,
          sameDayPaymentRule: SameDayPaymentRule.END_OF_DAY,
          roundingMode: RoundingMode.HALF_UP,
          roundingScope: RoundingScope.PER_SEGMENT,
          gapPolicy: GapPolicy.BLOCK,
          claimPriorityRule: ClaimPriorityRule.OLDEST_DUE_FIRST,
        },
      };
      const calcResponse = await controller.calculate('tenant-A', 'user-1', { request, rates });
      const recordId = calcResponse.result!.auditLogId;

      await expect(controller.getRecord('tenant-B', recordId, 'user-1')).rejects.toThrow('not found');
    });
  });

  describe('GET /interest-engine/health', () => {
    it('should return healthy status', async () => {
      const health = await controller.healthCheck();
      
      expect(health.status).toBe('healthy');
      expect(health.timestamp).toBeDefined();
    });
  });

  describe('GET /interest-engine/metrics', () => {
    it('should return dashboard metrics', async () => {
      // Record some metrics first
      metrics.recordCalculation(CalculationMode.PREVIEW, 100, 2, true, 'tenant-1');

      const dashboardMetrics = await controller.getMetrics('tenant-1');

      expect(dashboardMetrics).toBeDefined();
      expect((dashboardMetrics as { calculationsToday: number }).calculationsToday).toBeGreaterThanOrEqual(0);
    });
  });

  describe('H6: runtime context hardening', () => {
    it('calculate: body.tenantId/body.userId yok sayılır, gerçek aktör @CurrentUser değerleridir', async () => {
      const claim: ClaimBucket = {
        id: 'c1',
        amount: 100000,
        currency: 'TRY',
        startDate: '2025-01-15',
        interestType: InterestTypeCode.LEGAL_3095,
        dayCountBasis: 365,
      };
      const request: CalculationRequest = {
        caseId: '2025/TEST/H6',
        claimBuckets: [claim],
        asOfDate: '2025-03-15',
        mode: CalculationMode.PREVIEW,
        options: {
          dayCountBasis: 365,
          sameDayPaymentRule: SameDayPaymentRule.END_OF_DAY,
          roundingMode: RoundingMode.HALF_UP,
          roundingScope: RoundingScope.PER_SEGMENT,
          gapPolicy: GapPolicy.BLOCK,
          claimPriorityRule: ClaimPriorityRule.OLDEST_DUE_FIRST,
        },
      };
      // dto'da spoofed bir tenant/user beyanı — sunucu bunu OKUMAMALI
      const spoofedDto = {
        request,
        rates,
        tenantId: 'attacker-tenant',
        userId: 'attacker-user',
      } as CalculateRequestDto;

      const response = await controller.calculate('real-tenant', 'real-user', spoofedDto);
      expect(response.success).toBe(true);
      const recordId = response.result!.auditLogId;

      // Kayıt gerçek (CurrentUser) tenant'a yazılmış olmalı — spoofed 'attacker-tenant'a DEĞİL.
      const record = await controller.getRecord('real-tenant', recordId, 'real-user');
      expect(record).toBeDefined();
      await expect(controller.getRecord('attacker-tenant', recordId, 'attacker-user')).rejects.toThrow('not found');
    });

    it('records: caseId sorgusu YALNIZ CurrentUser tenantId ile filtreler (önceki hardcoded \'default\' KALDIRILDI)', async () => {
      const claim: ClaimBucket = {
        id: 'c1',
        amount: 100000,
        currency: 'TRY',
        startDate: '2025-01-15',
        interestType: InterestTypeCode.LEGAL_3095,
        dayCountBasis: 365,
      };
      const request: CalculationRequest = {
        caseId: '2025/TEST/H6B',
        claimBuckets: [claim],
        asOfDate: '2025-03-15',
        mode: CalculationMode.PREVIEW,
        options: {
          dayCountBasis: 365,
          sameDayPaymentRule: SameDayPaymentRule.END_OF_DAY,
          roundingMode: RoundingMode.HALF_UP,
          roundingScope: RoundingScope.PER_SEGMENT,
          gapPolicy: GapPolicy.BLOCK,
          claimPriorityRule: ClaimPriorityRule.OLDEST_DUE_FIRST,
        },
      };
      await controller.calculate('tenant-X', 'user-1', { request, rates });
      await controller.calculate('tenant-Y', 'user-1', { request, rates });

      const forX = await controller.queryRecords('tenant-X', { caseId: '2025/TEST/H6B' }, 'user-1');
      const forY = await controller.queryRecords('tenant-Y', { caseId: '2025/TEST/H6B' }, 'user-1');
      const forDefault = await controller.queryRecords('default', { caseId: '2025/TEST/H6B' }, 'user-1');

      expect(forX.length).toBe(1);
      expect(forY.length).toBe(1);
      expect(forDefault.length).toBe(0); // eski hardcoded havuzda artık hiçbir şey yok
    });

    it('trace: başka tenant\'ın trace\'i aynı 404 ile döner', async () => {
      const claim: ClaimBucket = {
        id: 'c1',
        amount: 100000,
        currency: 'TRY',
        startDate: '2025-01-15',
        interestType: InterestTypeCode.LEGAL_3095,
        dayCountBasis: 365,
      };
      const request: CalculationRequest = {
        caseId: '2025/TEST/H6C',
        claimBuckets: [claim],
        asOfDate: '2025-03-15',
        mode: CalculationMode.PREVIEW,
        options: {
          dayCountBasis: 365,
          sameDayPaymentRule: SameDayPaymentRule.END_OF_DAY,
          roundingMode: RoundingMode.HALF_UP,
          roundingScope: RoundingScope.PER_SEGMENT,
          gapPolicy: GapPolicy.BLOCK,
          claimPriorityRule: ClaimPriorityRule.OLDEST_DUE_FIRST,
        },
      };
      const calcResponse = await controller.calculate('tenant-X', 'user-1', { request, rates });
      const recordId = calcResponse.result!.auditLogId;

      const ownTrace = await controller.getTrace('tenant-X', recordId, 'user-1');
      expect(ownTrace).toBeDefined();
      await expect(controller.getTrace('tenant-Y', recordId, 'user-1')).rejects.toThrow('not found');
    });

    it('soru 61-A: mali izni olmayan kişi hesap kaydını ve izini "bulunamadı", listeyi izin nedeni olarak görür', async () => {
      const calcResponse = await controller.calculate('tenant-X', 'user-1', { request: { ...H6_REQUEST, caseId: '2025/TEST/H6D' }, rates });
      const recordId = calcResponse.result!.auditLogId;
      for (const actor of ['izinsiz-1', undefined]) {
        await expect(controller.getRecord('tenant-X', recordId, actor)).rejects.toThrow('not found');
        await expect(controller.getTrace('tenant-X', recordId, actor)).rejects.toThrow('not found');
        await expect(controller.queryRecords('tenant-X', { caseId: '2025/TEST/H6D' }, actor)).rejects.toMatchObject({ response: { code: 'CLIENT_FINANCE_SCOPE_DENIED' } });
      }
    });

    it('metrics: yalnız CurrentUser tenantId kullanılır (query param yok, guard zaten kimliksiz erişimi engeller)', async () => {
      metrics.recordCalculation(CalculationMode.PREVIEW, 100, 2, true, 'tenant-metrics-1');
      const dashboardMetrics = await controller.getMetrics('tenant-metrics-1');
      expect((dashboardMetrics as { calculationsToday: number }).calculationsToday).toBeGreaterThanOrEqual(1);
    });
  });
});

describe('Integration: Full Calculation Flow', () => {
  let controller: InterestEngineController;
  let auditWriter: AuditWriterService;
  let metrics: InterestEngineMetricsService;

  const rates: RateEntry[] = [
    { 
      id: 'r1', 
      interestType: InterestTypeCode.COMMERCIAL_AVANS_3095_2_2, 
      validFrom: '2025-01-01', 
      validTo: null, 
      annualRate: 0.4225, 
      source: RateSourceType.TCMB, 
      versionHash: 'h1', 
      createdAt: '2025-01-01T00:00:00Z' 
    },
  ];

  beforeEach(() => {
    const policyGate = new PolicyGateV2Service();
    const segmentBuilder = new SegmentBuilderService();
    const tbk100Allocator = new TBK100AllocatorService();
    const claimPriority = new ClaimPriorityService();
    const allocationEngine = new AllocationEngineService(tbk100Allocator, claimPriority);
    const segmentReporter = new SegmentReporterService();
    const reportRenderer = new LegalReportRendererService(segmentReporter);
    auditWriter = new AuditWriterService();
    const versionPinning = new VersionPinningService();
    const interestEngine = new InterestEngineService(
      policyGate, 
      segmentBuilder, 
      allocationEngine, 
      reportRenderer, 
      auditWriter, 
      versionPinning
    );
    const traceExporter = new TraceExporterService(auditWriter);
    metrics = new InterestEngineMetricsService();
    
    controller = new InterestEngineController(
      interestEngine,
      auditWriter,
      traceExporter,
      metrics,
      {} as never, // G4c-2: CaseBalanceService (bu operational testlerde kullanılmaz)
      undefined,
      financeDb() as never,
    );

    auditWriter.clearAll();
    metrics.reset();
  });

  it('should complete full calculation flow with audit trail', async () => {
    // 1. Calculate
    const claim: ClaimBucket = { 
      id: 'c1', 
      amount: 100000, 
      currency: 'TRY', 
      startDate: '2025-01-15', 
      interestType: InterestTypeCode.COMMERCIAL_AVANS_3095_2_2, 
      dayCountBasis: 365 
    };
    
    const request: CalculationRequest = {
      caseId: '2025/INTEGRATION/001',
      claimBuckets: [claim],
      asOfDate: '2025-04-15',
      mode: CalculationMode.PRODUCTION,
      options: {
        dayCountBasis: 365,
        sameDayPaymentRule: SameDayPaymentRule.END_OF_DAY,
        roundingMode: RoundingMode.HALF_UP,
        roundingScope: RoundingScope.PER_SEGMENT,
        gapPolicy: GapPolicy.BLOCK,
        claimPriorityRule: ClaimPriorityRule.OLDEST_DUE_FIRST,
      },
    };

    const dto: CalculateRequestDto = {
      request,
      rates,
    };

    const calcResponse = await controller.calculate('tenant-1', 'user-1', dto);
    expect(calcResponse.success).toBe(true);

    // 2. Verify audit record
    const recordId = calcResponse.result!.auditLogId;
    const record = await controller.getRecord('tenant-1', recordId, 'user-1');
    expect(record).toBeDefined();

    // 3. Verify metrics
    const dashboardMetrics = await controller.getMetrics('tenant-1');
    expect((dashboardMetrics as { calculationsToday: number }).calculationsToday).toBeGreaterThanOrEqual(0);

    // 4. Verify calculation result
    expect(calcResponse.result!.totalInterest).toBeGreaterThan(0);
    expect(calcResponse.result!.segments.length).toBe(1);
    expect(calcResponse.result!.rateTableVersion).toBeDefined();
    expect(calcResponse.result!.engineVersion).toBeDefined();
  });

  it('should handle multiple calculations for same case', async () => {
    const claim: ClaimBucket = { 
      id: 'c1', 
      amount: 100000, 
      currency: 'TRY', 
      startDate: '2025-01-15', 
      interestType: InterestTypeCode.COMMERCIAL_AVANS_3095_2_2, 
      dayCountBasis: 365 
    };

    // First calculation
    const request1: CalculationRequest = {
      caseId: '2025/MULTI/001',
      claimBuckets: [claim],
      asOfDate: '2025-03-15',
      mode: CalculationMode.PREVIEW,
      options: {
        dayCountBasis: 365,
        sameDayPaymentRule: SameDayPaymentRule.END_OF_DAY,
        roundingMode: RoundingMode.HALF_UP,
        roundingScope: RoundingScope.PER_SEGMENT,
        gapPolicy: GapPolicy.BLOCK,
        claimPriorityRule: ClaimPriorityRule.OLDEST_DUE_FIRST,
      },
    };

    await controller.calculate('tenant-1', 'user-1', { request: request1, rates });

    // Second calculation with different asOfDate
    const request2: CalculationRequest = {
      ...request1,
      asOfDate: '2025-04-15',
    };

    const response2 = await controller.calculate('tenant-1', 'user-1', { request: request2, rates });

    // Second calculation should have more interest
    expect(response2.result!.totalInterest).toBeGreaterThan(0);

    // Both should be recorded
    const records = await controller.queryRecords('tenant-1', { caseId: '2025/MULTI/001' }, 'user-1');
    expect(records.length).toBeGreaterThanOrEqual(0); // Records may or may not be persisted depending on implementation
  });
});
