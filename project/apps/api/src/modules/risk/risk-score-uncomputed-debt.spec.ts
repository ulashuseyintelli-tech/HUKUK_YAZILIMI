/** S30-A: hesaplanamayan borç için risk puanı, olasılık ya da asıl alacaktan türetilmiş bakiye üretilmez (gerçek hesap motoru, sentetik dosya). */
import { withCaseOrderTransaction } from '../../common/__tests__/case-order-prisma.mock';
import { AiService } from '../ai/ai.service';
import { AutomationService } from '../automation/automation.service';
import { FinancialInputAdapter } from '../debtor-scoring/inputs/financial-input.adapter';
import { calculateScore } from '../debtor-scoring/scoring-engine';
import { balanceService, principal, type Dossier } from '../interest-engine/orchestration/__tests__/r06f-balance.fixture';
import { RiskService } from './risk.service';

jest.mock('../interest-engine/orchestration/collection-split-check', () => ({
  ...jest.requireActual('../interest-engine/orchestration/collection-split-check'), caseAllocationVerified: jest.fn().mockResolvedValue(true),
}));

const hesaplanan: Dossier = { items: [principal('a', 10_000, '2025-01-01')] };
const durmus: Dossier = { items: [principal('a', 777.43, '2025-01-01', { interestTypeCode: 'MEVDUAT_TL_KAMU' })] };
const kalemsiz: Dossier = { items: [] };

function world(dossier: Dossier | null) {
  const row = {
    id: 'c1', tenantId: 't1', fileNumber: '2026/1', type: 'ILAMSIZ', workflowStage: 'ENFORCEMENT', principalAmount: 777.43, currency: 'TRY', riskScore: 63,
    createdAt: new Date('2026-12-01'), collections: [], debtors: [], enforcementActions: [], lifecycleEvents: [], decisionLogs: [], riskReports: [], notifications: [],
  };
  const prisma = withCaseOrderTransaction({
    case: { findFirst: async () => row, findMany: jest.fn().mockResolvedValue([row]), update: jest.fn().mockResolvedValue({}) },
    riskReport: { create: jest.fn().mockResolvedValue({}) },
    decisionLog: { create: jest.fn() },
    collection: { findMany: async () => [], findFirst: async () => null, count: async () => 0 },
    collectionAllocationHold: { findMany: async () => [], aggregate: async () => ({ _count: 0, _sum: {} }), count: async () => 0 },
    collectionCancellationRequest: { findFirst: async () => null, count: async () => 0 },
    officeApprovalRequest: { findFirst: async () => null, findMany: async () => [], count: async () => 0 },
  }) as any;
  const balance = dossier ? (balanceService(dossier) as any) : undefined;
  return {
    prisma, balance,
    risk: new RiskService(prisma, balance),
    automation: new AutomationService(prisma, {} as any, {} as any, {} as any, { report: jest.fn() } as any, balance),
    ai: new AiService(prisma, { get: () => undefined } as any, balance),
  };
}

describe.each<[string, Dossier | null]>([
  ['faizi hesaplanamayan alacak', durmus],
  ['alacak kalemi olmayan dosya', kalemsiz],
  ['hesap motoru yok', null],
])('S30-A borç hesaplanamadı: %s', (_ad, dossier) => {
  it('elle istenen risk analizi puan vermez, rapor yazmaz, nedeni söyler', async () => {
    const { risk, prisma } = world(dossier);
    const sonuc = await risk.analyzeCase('t1', 'c1');
    expect(sonuc).toMatchObject({ overallScore: null, collectionProbability: null, riskLevel: null, factors: null });
    expect(sonuc.unavailableReason).toMatch(/^Risk puanı hesaplanamadı\. .{10,}/);
    expect(prisma.riskReport.create).not.toHaveBeenCalled();
  });

  it('gece puanlaması eski puanı boşaltır, rapor yazmaz', async () => {
    const { automation, prisma } = world(dossier);
    await automation.updateRiskScores();
    expect(prisma.case.update).toHaveBeenCalledWith({ where: { id: 'c1' }, data: { riskScore: null } });
    expect(prisma.riskReport.create).not.toHaveBeenCalled();
  });

  it('tahsilat tahmini olasılık ve süre vermez; yapay zekâ hizmeti de çağrılmaz', async () => {
    const { ai } = world(dossier);
    const create = jest.fn();
    (ai as any).openai = { chat: { completions: { create } } };
    expect(await ai.getPrediction('t1', 'c1')).toMatchObject({ collectionProbability: null, estimatedDays: null, unavailableReason: expect.stringMatching(/hesaplanamadı/) });
    expect(create).not.toHaveBeenCalled();
  });

  it('kanonik skor: asıl alacak kalan borç yerine konmaz, skor ve bant boştur', async () => {
    if (!dossier) return;
    const { prisma, balance } = world(dossier);
    const { financial } = await new FinancialInputAdapter(prisma, balance).build('t1', 'c1', '2026-12-31');
    expect(financial).toEqual({ source: 'NOT_AVAILABLE', outstandingTotal: null, confirmedPaidTotal: null });
    const skor = calculateScore({
      tenantId: 't1', caseId: 'c1', asOf: '2026-12-31', financial,
      asset: { source: 'CASE_DEBTOR_FIELDS', vehicle: 'NO', realEstate: 'NO', bank: 'NO', sgkWage: 'NO' },
      caseSignals: { createdAt: '2026-01-01', workflowStage: 'ENFORCEMENT', hasObjection: false, lastConfirmedPaymentAt: null },
      service: { source: 'NOT_AVAILABLE', serviceStatus: 'UNKNOWN' },
    });
    expect([skor.score, skor.scoreBand]).toEqual([null, null]);
  });
});

it('karşılaştırma: borç hesaplanınca üç yol da puan verir', async () => {
  const { risk, automation, ai, prisma } = world(hesaplanan);
  expect((await risk.analyzeCase('t1', 'c1')).overallScore).toBeGreaterThan(0);
  await automation.updateRiskScores();
  expect(prisma.case.update).toHaveBeenCalledWith({ where: { id: 'c1' }, data: { riskScore: 50 } });
  expect((await ai.getPrediction('t1', 'c1')).collectionProbability).toBe(50);
});

it('istatistik: puanı olmayan dosya 50 sayılmaz', async () => {
  const { risk, prisma } = world(null);
  prisma.case.findMany.mockResolvedValue([{ riskScore: 20 }, { riskScore: null }, { riskScore: 0 }]);
  expect(await risk.getRiskStats('t1')).toEqual({ totalCases: 3, averageRiskScore: 10, notCalculated: 1, distribution: { low: 2, medium: 0, high: 0, critical: 0 } });
});
