/**
 * K-44: ön izleme yanıtı hesabın BÜTÜN dönemlerini taşır (gün, oran, matrah, tutar, oran satırı ve kaynağı). Önceden 20 dönemden
 * sonrası sessizce kesiliyor, `SEGMENTS_TRUNCATED` uyarısı uçtan hiç dönmüyordu; ekrandaki dönemlerin toplamı faizi tutmuyordu.
 */
import { InterestEngineController, PreviewRequestDto } from '../interest-engine.controller';
import { InterestEngineService } from '../interest-engine.service';
import { PolicyGateV2Service } from '../policy-gate/policy-gate-v2.service';
import { SegmentBuilderService } from '../segments/segment-builder.service';
import { AllocationEngineService } from '../allocation/allocation-engine.service';
import { TBK100AllocatorService } from '../allocation/tbk100-allocator.service';
import { ClaimPriorityService } from '../allocation/claim-priority.service';
import { LegalReportRendererService } from '../reporter/legal-report-renderer.service';
import { SegmentReporterService } from '../reporter/segment-reporter.service';
import { AuditWriterService } from '../audit/audit-writer.service';
import { VersionPinningService } from '../version/version-pinning.service';
import { RateProviderService, RateEntry } from '../rates/rate-provider.service';
import { InterestEngineMetricsService } from '../metrics/interest-engine-metrics.service';
import { InterestTypeCode } from '../types/domain.types';

const month = (index: number) => `${2020 + Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}-01`;
const dayBefore = (iso: string) => new Date(Date.parse(`${iso}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

/** Sentetik oranlar: her ay başka satır. */
const rows = (count: number): RateEntry[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `satir-${i + 1}`,
    interestType: InterestTypeCode.LEGAL_3095,
    annualRate: 0.1 + (i % 7) / 100,
    validFrom: month(i),
    validTo: i === count - 1 ? null : dayBefore(month(i + 1)),
    sourceId: `satir-${i + 1}`,
    sourceName: 'RESMI_GAZETE',
    publishedAt: month(i),
    currency: 'TRY',
  }));

function setup(rates: RateEntry[]) {
  const audit = new AuditWriterService();
  const provider = new RateProviderService();
  provider.loadRates(rates);
  const engine = new InterestEngineService(
    new PolicyGateV2Service(),
    new SegmentBuilderService(),
    new AllocationEngineService(new TBK100AllocatorService(), new ClaimPriorityService()),
    new LegalReportRendererService(new SegmentReporterService()),
    audit,
    new VersionPinningService(),
    undefined,
    provider,
  );
  return new InterestEngineController(engine, new InterestEngineMetricsService(), {} as never, {} as never);
}

const body = (over: Partial<PreviewRequestDto> = {}): PreviewRequestDto => ({
  principalAmount: 100_000, currency: 'TRY', interestType: InterestTypeCode.LEGAL_3095, startDate: '2020-01-01', endDate: '2022-07-01', ...over,
});

describe('K-44 — ön izleme dönem dökümü', () => {
  it('yirmiden çok dönem kesilmez; dönemlerin toplamı bildirilen faizdir', async () => {
    const response = await setup(rows(30)).preview(body(), 'kiraci');
    expect(response.error).toBeUndefined();
    expect(response.success).toBe(true);
    const segments = response.data!.segments;
    expect(segments).toHaveLength(30);
    expect(segments[0]).toMatchObject({ startDate: '2020-01-01', endDate: '2020-02-01', days: 31, annualRatePct: 10, principal: 100_000, rateId: 'satir-1' });
    expect(segments[0].rateSource).toContain('RESMI_GAZETE');
    expect(segments[29].endDate).toBe('2022-07-01');
    const sum = segments.reduce((total, s) => total + Math.round(s.interest * 100), 0) / 100;
    expect(sum).toBe(response.data!.estimatedInterest);
    expect(segments.reduce((total, s) => total + s.days, 0)).toBe(response.data!.days);
  });

  it('motorun uyarıları yanıtta kalır', async () => {
    const [first] = rows(1);
    const response = await setup([first, { ...first, id: 'satir-cakisan', sourceId: 'satir-cakisan', validFrom: '2020-06-01', annualRate: 0.2 }]).preview(body(), 'kiraci');
    expect(response.data!.warnings.map((w) => w.code)).toEqual(['RATE_OVERLAP']);
  });

  it.each([
    ['tutar sayı değil', { principalAmount: 'abc' as never }],
    ['oran sayı değil', { interestType: InterestTypeCode.CONTRACTUAL, fixedRate: 'x' as never }],
    ['oran eksi', { interestType: InterestTypeCode.CONTRACTUAL, fixedRate: -1 }],
  ])('%s: hesap yapılmaz, Türkçe neden döner', async (_ad, over) => {
    const response = await setup(rows(1)).preview(body(over), 'kiraci');
    expect(response).toMatchObject({ success: false, error: { code: 'INVALID_INPUT' } });
    expect(response.error!.message).toMatch(/yazın/);
  });
});

it('T-12: döviz alacağında yazılı oranın kaynağı yoksa geçici arıza değil gerçek neden söylenir', async () => {
  const response = await setup([]).preview(body({ currency: 'USD', interestType: InterestTypeCode.CONTRACTUAL, fixedRate: 10 }), 'kiraci');
  expect(response).toMatchObject({ success: false, error: { code: 'RATE_NOT_FOUND' } });
  expect(response.error!.message).toContain('oran çizelgesinde');
  expect(response.error!.message).not.toMatch(/yeniden deneyin|yöneticinize/);
});
