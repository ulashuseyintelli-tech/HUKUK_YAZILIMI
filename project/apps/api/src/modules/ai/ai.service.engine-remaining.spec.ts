/** Yapay zekâ istemindeki toplam ve kalan borç, borç raporu ve kapak hesabıyla aynı hesaptan gelir (gerçek motor, sentetik dosya). 10.000 TL, %36,5 → günde 10 TL. */
import { turkeyTodayAsUtcMidnight } from '../../common/turkey-calendar';
import { CollectionService } from '../collection/collection.service';
import { balanceService, day, feri, payment, principal, type Dossier } from '../interest-engine/orchestration/__tests__/r06f-balance.fixture';
import { caseAllocationVerified } from '../interest-engine/orchestration/collection-split-check';
import { AiService } from './ai.service';

// Ayrım denetiminin kendisi collection-split-check testlerindedir; burada sonucu verilir (kapak ve istem aynı işlevi çağırır).
jest.mock('../interest-engine/orchestration/collection-split-check', () => ({
  ...jest.requireActual('../interest-engine/orchestration/collection-split-check'), caseAllocationVerified: jest.fn().mockResolvedValue(true),
}));

type Row = Record<string, unknown>;
const collected = (id: string, amount: number, date: string, currency = 'TRY') => ({ id, amount, currency, date: day(date), status: 'CONFIRMED', allocationHold: null });
const asil = principal('a', 10_000, '2025-01-01');
const items = [asil, feri('v', 'ATTORNEY_FEE', 5_000), feri('m', 'EXPENSE', 200), feri('t', 'CHECK_PENALTY', 50)];
const durmus = principal('a', 10_000, '2025-01-01', { interestTypeCode: 'MEVDUAT_TL_KAMU' });

function setup(dossier: Dossier, collections: Row[] = [], engine = true) {
  const caseRow = {
    id: 'c1', tenantId: 't1', fileNumber: '2026/1', type: 'ILAMSIZ', workflowStage: 'ENFORCEMENT', principalAmount: 10_000, currency: 'TRY', riskScore: 50, createdAt: day('2025-01-01'),
    collections, debtors: [], enforcementActions: [], lifecycleEvents: [], decisionLogs: [], riskReports: [],
  };
  const prisma = {
    case: { findFirst: async () => caseRow },
    decisionLog: { create: jest.fn() },
    collection: { findMany: async () => collections },
    collectionAllocationHold: { findMany: async () => [] },
    officeApprovalRequest: { findFirst: async () => null, findMany: async () => [], count: async () => 0 },
  };
  const balance = engine ? balanceService(dossier) : undefined;
  const create = jest.fn().mockResolvedValue({ choices: [{ message: { content: '{"suggestions":[]}' } }] });
  const service = new AiService(prisma as never, { get: () => undefined } as never, balance as never);
  (service as unknown as { openai: unknown }).openai = { chat: { completions: { create } } };
  const cover = new CollectionService(prisma as never, {} as never, {} as never, undefined, {} as never, undefined, {} as never, undefined, balance);
  jest.spyOn(cover, 'getCollectedBreakdown').mockResolvedValue({ PRINCIPAL: 0, INTEREST: 0, EXPENSE: 0, FEE: 0, ATTORNEY_FEE: 0, PENALTY: 0, OTHER: 0 } as never);
  const prompt = async (kind: 'getSuggestions' | 'getPrediction') => {
    await service[kind]('t1', 'c1');
    expect(create).toHaveBeenCalledTimes(1); // istem kurulamazsa servis kural bazlı yanıta düşer
    return create.mock.calls[0][0].messages[1].content as string;
  };
  return { prompt, create, predict: () => service.getPrediction('t1', 'c1'), cover: () => cover.calculateCover('t1', 'c1') };
}

beforeAll(() => {
  jest.useFakeTimers({ now: new Date('2025-01-21T09:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
  expect(turkeyTodayAsUtcMidnight()).toEqual(day('2025-01-21'));
});
afterAll(() => jest.useRealTimers());

const odenmis: [Dossier, Row[]] = [{ items, payments: [payment('o1', '2025-01-11', 5_310)] }, [collected('x', 5_310, '2025-01-11')]];

it('öneri: kalan borç faiz, masraf ve yan alacakla birlikte motorun kalanıdır; kapak hesabıyla aynı', async () => {
  const { prompt, cover } = setup(...odenmis);
  const text = await prompt('getSuggestions');
  const { remainingDebt, totalCollected } = await cover();
  expect(remainingDebt).toBeGreaterThan(10_000);
  expect(text).toContain(`- Kalan Borç: ${remainingDebt} TL`);
  expect(text).toContain(`- Tahsil Edilen: ${totalCollected} TL`);
  expect(text).not.toContain('4690'); // asıl alacak eksi tahsilat
});

it('tahsilatın anapara / faiz ayrımı doğrulanamadıysa istem kapak gibi kalan borç yazmaz, nedenini yazar', async () => {
  (caseAllocationVerified as jest.Mock).mockResolvedValueOnce(false).mockResolvedValueOnce(false);
  const { prompt, cover } = setup(...odenmis);
  const text = await prompt('getSuggestions');
  const own = await cover();
  expect(own.remainingDebt).toBeNull();
  expect(own.unavailableReason).toMatch(/ayrımı doğrulanamadı/);
  expect(text).toContain(`- Kalan Borç: hesaplanamadı. ${own.unavailableReason}`);
});

it('tahmin: toplam borç asıl alacak değil, motorun toplamıdır', async () => {
  const { prompt, cover } = setup(...odenmis);
  const text = await prompt('getPrediction');
  expect(text).toContain(`- Toplam Borç: ${(await cover()).totalClaim} TL`);
  expect(text).toContain('- Ana Para: 10000 TL');
});

it.each<[string, Dossier, boolean]>([
  ['hesaplanamayan faiz', { items: [durmus] }, true],
  ['para birimi yazılmamış masraf', { items: [asil, feri('m', 'EXPENSE', 700, { currency: '' })] }, true],
  ['hesap motoru yok', { items: [asil] }, false],
])('hesap durduysa tutar yazılmaz, nedeni yazılır: %s', async (_ad, dossier, engine) => {
  const collections = [collected('x', 1_234, '2025-01-11')];
  const reason = (await setup(dossier, collections, engine).cover()).unavailableReason;
  expect(reason).toBeTruthy();
  const suggestion = await setup(dossier, collections, engine).prompt('getSuggestions');
  expect(suggestion).toContain(`- Kalan Borç: hesaplanamadı. ${reason}`);
  expect(suggestion).not.toContain('8766');
  const tahmin = setup(dossier, collections, engine);
  expect(await tahmin.predict()).toMatchObject({ collectionProbability: null, estimatedDays: null, unavailableReason: `Tahsilat olasılığı hesaplanamadı. ${reason}` }); // S30-A
  expect(tahmin.create).not.toHaveBeenCalled();
});

it('başka para birimindeki borç ayrı satırdadır; o para birimindeki ve ileri günlü tahsilat TL toplamına girmez', async () => {
  const dolar = principal('u', 1_000, '2025-01-01', { currency: 'USD', interestTypeCode: 'MEVDUAT_USD_KAMU', interestRateSchedule: [{ kind: 'DOVIZ_BANKA', currency: 'USD', validFrom: '2025-01-01', validTo: '2030-12-31', annualRatePercent: 3.65, sourceReference: 'Sentetik banka yazısı' }] });
  const { prompt, cover } = setup({ items: [asil, dolar] }, [collected('x', 300, '2025-01-11'), collected('y', 40, '2025-01-11', 'USD'), collected('z', 100, '2025-03-01')]);
  const { otherCurrencies } = await cover();
  const [usd] = otherCurrencies;
  const text = await prompt('getSuggestions');
  expect(text).toContain('- Tahsil Edilen: 300 TL');
  expect(usd.currency).toBe('USD');
  expect(text).toContain(usd.remainingDebt === null ? `- Kalan Borç (USD): hesaplanamadı. ${usd.reason}` : `- Kalan Borç (USD): ${usd.remainingDebt} USD`);
});
