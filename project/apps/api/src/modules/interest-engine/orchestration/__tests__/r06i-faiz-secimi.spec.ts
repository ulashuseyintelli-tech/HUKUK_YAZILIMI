/** S23-A: iki hesap ve farkı, gerekçeli avukat seçimi, emredici sınır. Gerçek motor; kişi ve tutarlar sentetik. */
import { ClaimInterestChoiceService } from '../../../claim-item/claim-interest-choice.service';
import { CaseBalanceService } from '../case-balance.service';
import { RateProviderService } from '../../rates/rate-provider.service';
import { balance, balanceService, day, principal, rate, type Dossier } from './r06f-balance.fixture';

const RATES = [
  rate('ttk', '2024-01-01', null, 48, 'TTK_1530'),
  rate('av1', '2024-01-01', '2024-06-30', 44.25, 'COMMERCIAL_AVANS_3095_2_2'),
  rate('av2', '2024-07-01', null, 51.75, 'COMMERCIAL_AVANS_3095_2_2'),
  rate('ya1', '2006-01-01', '2024-05-31', 9),
  rate('ya2', '2024-06-01', null, 24),
];
const TERMS = { commercialEnterprises: true, creditorPerformed: true, subject: 'MAL', basis: 'ODEME_SURESI', basisDate: '2024-06-30', sourceReference: 'Sözleşme m.4' };
const REASON = { reason: 'Sentetik gerekçe: müvekkil talebi', sourceReference: 'Sözleşme m.4' };

const service = (dossier: Dossier) => {
  const provider = new RateProviderService();
  provider.loadRates((dossier.rates ?? RATES) as never);
  const prisma = {
    claimItem: { findFirst: async ({ where }: { where: { id: string; tenantId: string } }) => dossier.items.find((i) => i.id === where.id && i.tenantId === where.tenantId) ?? null },
    case: { findFirst: async () => ({ caseDate: day('2025-01-01') }) },
  };
  const engine = new Map<unknown, unknown>([[CaseBalanceService, balanceService({ rates: RATES, ...dossier })], [RateProviderService, provider]]);
  return new ClaimInterestChoiceService(prisma as never, { get: (token: unknown) => engine.get(token) } as never);
};
const ttk = (extra: Record<string, unknown> = {}) => principal('a1', 100_000, '2024-07-01', { interestTypeCode: 'TTK_1530', ttk1530Terms: TERMS, ...extra });
const contract = (percent: number, extra: Record<string, unknown> = {}) =>
  principal('s1', 100_000, '2024-07-01', { interestTypeCode: 'CONTRACTUAL', interestRate: percent, ...extra });
const choose = (item: Record<string, unknown>, choice: Record<string, unknown>) =>
  service({ items: [item] }).derivePatch('t1', 'u1', item, { interestChoice: { ...REASON, ...choice } });
const codes = (result: Awaited<ReturnType<typeof balance>>) => result.diagnostics.perCurrency.map((d) => d.code);

describe('S23-A: iki hesap ve farkı', () => {
  it('TTK 1530 ile avans faizini aynı dönem için hesaplar, farkı yazar', async () => {
    const got = await service({ items: [ttk()] }).alternatives('t1', 'a1', '2025-01-01');
    expect(got).toMatchObject({ kind: 'TTK1530_AVANS', reason: null, rateKindRequired: false });
    expect(got.alternatives.map((row) => [row.code, row.interest])).toEqual([['TTK_1530', 24_197.26], ['AVANS', 26_087.67]]);
    expect(got.difference).toBe(1_890.41);
  });

  it('karşılaştırma kaydı değiştirmez; seçim yoksa hesap seçili türle ve uyarıyla sürer', async () => {
    const item = ttk();
    const before = JSON.stringify(item);
    await service({ items: [item] }).alternatives('t1', 'a1', '2025-01-01');
    expect(JSON.stringify(item)).toBe(before);
    const result = await balance({ items: [item], rates: RATES }, '2025-01-01');
    expect(result.currencyResults[0].result).not.toBeNull();
    expect(codes(result)).toContain('TTK_1530_BELOW_AVANS');
  });

  it('koşulu kayıtlı olmayan TTK 1530 alacağında, ikinci hesabı olmayan kalemde ve başka büronun kaleminde karşılaştırma yoktur', async () => {
    expect((await service({ items: [ttk({ ttk1530Terms: null })] }).alternatives('t1', 'a1', '2025-01-01')).reason).toBe('Önce TTK 1530 koşullarını kaydedin.');
    expect(await service({ items: [principal('y1', 1000, '2024-07-01')] }).alternatives('t1', 'y1', '2025-01-01')).toMatchObject({ kind: null, alternatives: [] });
    await expect(service({ items: [ttk()] }).alternatives('t2', 'a1', '2025-01-01')).rejects.toThrow('bulunamadı');
  });

  it('avans seçimi türü değiştirir; koşul kaydı durduğundan karşılaştırma sonra da görülür', async () => {
    const patch = await choose(ttk(), { chosen: 'AVANS' });
    expect(patch).toMatchObject({ interestTypeCode: 'COMMERCIAL_AVANS_3095_2_2', interestChoice: { kind: 'TTK1530_AVANS', chosen: 'AVANS', decidedById: 'u1', bothMerchants: null } });
    const saved = ttk(patch);
    expect((await service({ items: [saved] }).alternatives('t1', 'a1', '2025-01-01')).alternatives).toHaveLength(2);
  });

  it('gerekçesiyle seçilen TTK 1530 oranında uyarı yerini kayıtlı seçim notuna bırakır', async () => {
    const saved = ttk(await choose(ttk(), { chosen: 'TTK_1530' }));
    const result = await balance({ items: [saved], rates: RATES }, '2025-01-01');
    expect(codes(result)).toEqual(expect.arrayContaining(['INTEREST_CHOICE_RECORDED']));
    expect(codes(result)).not.toContain('TTK_1530_BELOW_AVANS');
  });

  it('gerekçe, kaynak ve kalemde bulunan bir hesap ister; başka değişiklikle birlikte gönderilemez', async () => {
    await expect(choose(ttk(), { chosen: 'AVANS', reason: 'kısa' })).rejects.toThrow('gerekçesini');
    await expect(choose(ttk(), { chosen: 'AVANS', sourceReference: '' })).rejects.toThrow('kaynak');
    await expect(choose(ttk(), { chosen: 'YAZILI_ORAN' })).rejects.toThrow('bu alacak kaleminde yok');
    await expect(service({ items: [ttk()] }).derivePatch('t1', 'u1', ttk(), { amount: 1, interestChoice: { ...REASON, chosen: 'AVANS' } })).rejects.toThrow('birlikte');
  });
});

describe('S23-A: emredici sınır (TBK m.88 / m.120)', () => {
  it('sınırı aşan tek oranda yazılı oran ile iki sınırın hesabını gösterir', async () => {
    const got = await service({ items: [contract(60)] }).alternatives('t1', 's1', '2025-07-01');
    expect(got).toMatchObject({ kind: 'TBK_SINIR', rateKindRequired: true });
    expect(got.alternatives.map((row) => [row.code, row.rateKind, row.ratePercent, row.interest])).toEqual([
      ['YAZILI_ORAN', null, 60, 60_000], ['SINIR_ORANI', 'AKDI', 36, 36_000], ['SINIR_ORANI', 'TEMERRUT', 48, 48_000],
    ]);
    expect(got.difference).toBe(24_000);
  });

  it('ticari iş beyanı yoksa sınırı aşan oran seçilemez; sınırdaki oran seçilir', async () => {
    await expect(choose(contract(60), { chosen: 'YAZILI_ORAN', bothMerchants: false, rateKind: 'TEMERRUT' })).rejects.toMatchObject({ response: { code: 'EMREDICI_SINIR_ASILAMAZ' } });
    const patch = await choose(contract(60), { chosen: 'SINIR_ORANI', bothMerchants: false, rateKind: 'TEMERRUT' });
    expect(patch).toMatchObject({ interestRate: 48, interestChoice: { chosen: 'SINIR_ORANI', rateKind: 'TEMERRUT', maxRatePercent: 48 } });
    const result = await balance({ items: [contract(48, patch)], rates: RATES }, '2025-07-01');
    expect(result.currencyResults[0].result?.totalInterest).toBe(48_000);
    expect(codes(result)).not.toContain('CONTRACT_RATE_ABOVE_LIMIT');
  });

  it('ticari iş beyanı ve oran türü sorulmadan seçim kabul edilmez', async () => {
    await expect(choose(contract(60), { chosen: 'SINIR_ORANI', rateKind: 'AKDI' })).rejects.toThrow('ticari işletmesiyle');
    await expect(choose(contract(60), { chosen: 'SINIR_ORANI', bothMerchants: false })).rejects.toThrow('akdi faiz mi');
  });

  it('m.120 sınırını aşmayan temerrüt oranı ticari iş olmasa da seçilir', async () => {
    const patch = await choose(contract(40), { chosen: 'YAZILI_ORAN', bothMerchants: false, rateKind: 'TEMERRUT' });
    expect(codes(await balance({ items: [contract(40, patch)], rates: RATES }, '2025-07-01'))).not.toContain('CONTRACT_RATE_ABOVE_LIMIT');
  });

  it('iki tarafın ticari işinde yazılı oran seçilir; hesap içtihat notunu taşır', async () => {
    const patch = await choose(contract(60), { chosen: 'YAZILI_ORAN', bothMerchants: true, rateKind: 'AKDI' });
    const result = await balance({ items: [contract(60, patch)], rates: RATES }, '2025-07-01');
    expect(result.currencyResults[0].result?.totalInterest).toBe(60_000);
    expect(result.diagnostics.perCurrency.find((d) => d.code === 'INTEREST_CHOICE_RECORDED')?.message).toContain('E. 2015/1512');
  });

  it('seçimden sonra oran sınırın üstüne çıkarılırsa hesap durur (her iki seçimde)', async () => {
    for (const [saved, choice] of [
      [48, { chosen: 'SINIR_ORANI', bothMerchants: false, rateKind: 'TEMERRUT' }],
      [60, { chosen: 'YAZILI_ORAN', bothMerchants: true, rateKind: 'AKDI' }],
    ] as const) {
      const patch = await choose(contract(60), choice);
      const result = await balance({ items: [contract(saved + 20, { interestChoice: patch.interestChoice })], rates: RATES }, '2025-07-01');
      expect(result.currencyResults[0]).toMatchObject({ result: null, skippedReason: 'INTEREST_UNRESOLVED' });
      expect(codes(result)).toContain('CONTRACT_RATE_OVER_MANDATORY_LIMIT');
    }
  });

  it('çizelgede her dönem kendi sınırına indirilir; sınırın altındaki dönem değişmez', async () => {
    const row = (kind: string, validFrom: string, validTo: string | null, annualRatePercent: number) => ({ kind, currency: 'TRY', validFrom, validTo, annualRatePercent, sourceReference: 'Sözleşme m.7' });
    const item = contract(0, { interestRate: null, interestRateSchedule: [row('AKDI', '2024-07-01', '2024-12-31', 30), row('TEMERRUT', '2025-01-01', null, 90)] });
    const patch = await choose(item, { chosen: 'SINIR_ORANI', bothMerchants: false });
    expect((patch.interestRateSchedule as Array<{ annualRatePercent: number }>).map((r) => r.annualRatePercent)).toEqual([30, 48]);
  });

  it('sınır, alacağın doğduğu günün resmî kanuni oranına göre ölçülür', async () => {
    const item = contract(40, { issueDate: day('2024-01-15') });
    const got = await service({ items: [item] }).alternatives('t1', 's1', '2025-07-01');
    expect(got.alternatives.filter((row) => row.code === 'SINIR_ORANI').map((row) => row.ratePercent)).toEqual([13.5, 18]);
  });
});
