import { INestApplication } from '@nestjs/common';
import { PrismaService } from '../../../../prisma/prisma.service';
import { refusalHttpApp } from '../../../../common/__tests__/refusal-http-app.fixture';
import { ComputeRegistryService } from '../compute-registry.service';
import { EngineRunnerService } from '../engine-runner.service';
import { ExpressionEvaluatorService } from '../expression-evaluator.service';
import { RuleLoaderService } from '../rule-loader.service';
import { ComputeController } from '../v28-engine.controller';

/**
 * v28 hesap motorları risk puanını, tahsilat tahminini, haciz sırasını, önceki borcu ve borçlu davranış puanını rastgele sayıyla üretiyor;
 * varsayılan kurallar bunları dosyaya olgu olarak yazıp işlem kuyruğuna koyuyordu. Hesaplanamayan sonuç hiçbir uçtan dönmemeli, yazılmamalı.
 */
describe('v28 hesap motorları — rastgele ya da varsayılan değerle mali / hukuki sonuç üretilmez', () => {
  let app: INestApplication;
  let http: Awaited<ReturnType<typeof refusalHttpApp>>['http'];
  let errorLog: unknown[];

  beforeAll(async () => {
    ({ app, http, errorLog } = await refusalHttpApp({ controllers: [ComputeController], providers: [ComputeRegistryService, { provide: PrismaService, useValue: {} }] }));
  });
  afterAll(async () => { await app?.close(); });

  const compute = (engine: string, input: object) => http().post(`/icrabot/v28/compute/${engine}`).send(input);

  const REFUSED: [string, object][] = [
    ['RiskScoring', { caseId: 'dosya', debtorId: 'borclu' }],
    ['RecoverySimulator', { caseId: 'dosya', enforcementRank: 1, vehicleValueEstimate: 100000 }],
    ['RecoverySimulator', {}],
    ['LienRankCalculator', { caseId: 'dosya', assetType: 'VEHICLE' }],
    ['DebtorBehaviorScore', { caseId: 'dosya', debtorId: 'borclu' }],
    // Girdi eksikse yerine 2020 model, 500.000 TL, 100 m² ya da 50 puan konmaz
    ['AssetValuation', {}],
    ['AssetValuation', { assetType: 'VEHICLE', assetDetails: { year: 2022 } }],
    ['AssetValuation', { assetType: 'VEHICLE', assetDetails: { basePrice: 100000 } }],
    ['AssetValuation', { assetType: 'REAL_ESTATE', assetDetails: { squareMeters: 80 } }],
    ['AssetValuation', { assetType: 'BANK_ACCOUNT', assetDetails: {} }],
    ['SettlementCalculator', { totalDebt: 1000 }],
    ['SettlementCalculator', { totalDebt: 1000, riskScore: 60 }],
    ['SettlementCalculator', { riskScore: 60, debtorBehavior: 'NEUTRAL' }],
  ];
  it.each(REFUSED)('%s %j: "hesaplanamadı" der, değer döndürmez', async (engine, input) => {
    const res = await compute(engine, input);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('COMPUTE_UNAVAILABLE');
    expect(res.body.message).toContain('hesaplanamadı');
    expect(res.body.result).toBeUndefined();
  });

  it('girdisi tam olan hesap çalışmaya devam eder; çağıranın verdiği bakiye "banka sorgusu" diye sunulmaz', async () => {
    const res = await compute('AssetValuation', { assetType: 'BANK_ACCOUNT', assetDetails: { balance: 0 } });
    expect(res.status).toBe(200);
    expect(res.body.result).toMatchObject({ estimatedValue: 0, method: 'caller_input', confidence: 'low' });
    expect((await compute('SettlementCalculator', { totalDebt: 1000, riskScore: 60, debtorBehavior: 'NEUTRAL' })).body.result).toMatchObject({ originalDebt: 1000, settlementAmount: 850 });
  });

  it('ret, sunucu hatası olarak günlüğe yazılmaz', () => expect(errorLog).toEqual([]));

  it('hiçbir motor Math.random kullanmaz: aynı girdi aynı yanıtı verir', async () => {
    const random = jest.spyOn(Math, 'random');
    const registry = app.get(ComputeRegistryService);
    for (const engine of registry.listEngines()) await registry.run(engine, { totalDebt: 1000, riskScore: 60, debtorBehavior: 'NEUTRAL' }).catch(() => undefined);
    expect(random).not.toHaveBeenCalled();
    random.mockRestore();
  });

  describe('varsayılan kurallar', () => {
    const FACTS = { case: { id: 'dosya', status: 'finalized' }, debtor: { id: 'borclu' }, lien: { rank: 1 }, haciz: { type: 'VEHICLE' }, assets: { vehicle: { found: true, year: 2022, plate: 'SENTETIK', estimated_value: 900000 } } };
    const run = async (ruleId: string, flags: Record<string, boolean>) => {
      const calls = { facts: [] as unknown[], actions: [] as unknown[], runs: [] as any[], timeline: [] as any[] };
      const prisma = { icrabotEngineRun: { create: async () => ({ id: 'kosu' }), update: async ({ data }: any) => { calls.runs.push(data); } } };
      const registry = new ComputeRegistryService(prisma as never);
      const logged: unknown[] = [];
      (registry as any).logger = { debug: () => undefined, log: () => undefined, error: (text: unknown) => logged.push(text) };
      const runner = new EngineRunnerService(
        prisma as never,
        { getSnapshot: async () => ({ facts: FACTS, flags }), write: async (...args: unknown[]) => { calls.facts.push(args); } } as never,
        { addEntry: async (entry: unknown) => { calls.timeline.push(entry); } } as never,
        { createAction: async (action: unknown) => { calls.actions.push(action); return 'eylem'; } } as never,
        new ExpressionEvaluatorService(), registry,
      );
      (runner as any).logger = { debug: () => undefined, log: () => undefined, warn: () => undefined, error: (text: unknown) => logged.push(text) };
      const rule = (RuleLoaderService.prototype as any).getDefaultRules.call({}).find((item: { rule_id: string }) => item.rule_id === ruleId);
      const result = await runner.runRulesForEvent('dosya', { event_id: 'olay' }, [rule], 'buro');
      return { ...calls, logged, result };
    };

    it.each([
      ['post_asset_discovery_vehicle', {}],
      ['post_tebligat_finalization_check', { TEBLIGAT_COMPLETED: true }],
      ['post_haciz_sale_planning', { HACIZ_ACTIVE: true }],
    ])('%s: olgu yazılmaz, işlem kuyruğa girmez; koşu "hesaplanamadı" nedeniyle kapanır', async (ruleId, flags) => {
      const { facts, actions, runs, timeline, logged, result } = await run(ruleId, flags);
      expect(facts).toEqual([]);
      expect(actions).toEqual([]);
      expect(result.matched).toEqual([]);
      expect(runs).toEqual([expect.objectContaining({ status: 'failed', error: { code: 'COMPUTE_UNAVAILABLE', error: expect.stringContaining('hesaplanamadı') } })]);
      expect(timeline).toEqual([expect.objectContaining({ severity: 'warn', body: { code: 'COMPUTE_UNAVAILABLE', error: expect.stringContaining('hesaplanamadı') } })]);
      expect(logged).toEqual([]);
    });
  });
});
