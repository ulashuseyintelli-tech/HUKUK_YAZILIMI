/** S23-A: iki hesap ve farkı, gerekçeli avukat seçimi, emredici sınır. Gerçek motor; kişi ve tutarlar sentetik. */
import { ClaimInterestChoiceService } from '../../../claim-item/claim-interest-choice.service';
import { CaseBalanceService } from '../case-balance.service';
import { RateProviderService } from '../../rates/rate-provider.service';
import { balance, balanceService, day, feri, principal, rate, type Dossier } from './r06f-balance.fixture';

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
    claimItem: {
      findFirst: async ({ where }: { where: { id: string; tenantId: string } }) => dossier.items.find((i) => i.id === where.id && i.tenantId === where.tenantId) ?? null,
      findMany: async ({ where }: { where: { caseId: string; tenantId: string } }) => dossier.items.filter((i) => i.caseId === where.caseId && i.tenantId === where.tenantId),
    },
    case: { findFirst: async () => ({ caseDate: day('2025-01-01'), ...dossier.caseRow }) },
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
    const note = result.diagnostics.perCurrency.find((d) => d.code === 'INTEREST_CHOICE_RECORDED')?.message;
    expect(note).toContain('E. 2015/1512');
    expect(note).toContain('E. 2017/1650, K. 2019/507');
    expect(note).toContain('kira alacağında daire kararları ayrılıyor');
  });

  it('seçim yapılmamış aşımda da ticari işte sınırın uygulanmadığı söylenir; oran kesilmez', async () => {
    const result = await balance({ items: [contract(60)], rates: RATES }, '2025-07-01');
    expect(result.currencyResults[0].result?.totalInterest).toBe(60_000);
    expect(result.diagnostics.perCurrency.find((d) => d.code === 'CONTRACT_RATE_ABOVE_LIMIT')?.message).toContain('E. 2017/1650, K. 2019/507');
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

  describe('kayıtlı işlemiş faiz varken de sınır, faizin asıl başladığı günün kanuni oranıyla ölçülür', () => {
    // Faiz 17.03.2024'te başlar (kanuni oran %9), takip 01.06.2025'tedir (%24)
    const START = '2024-03-17';
    const FILING = { caseDate: day('2025-06-01') };
    const recorded = feri('i1', 'INTEREST', 50_111.43, { interestStartDate: day(START), interestEndDate: day('2025-06-01') });
    const own = (percent: number, extra: Record<string, unknown> = {}) => principal('s1', 177_777.43, START, { interestTypeCode: 'CONTRACTUAL', interestRate: percent, ...extra });
    const read = async (items: Array<Record<string, unknown>>) => balance({ items, rates: RATES, caseRow: FILING }, '2025-07-01');
    const limitText = (result: Awaited<ReturnType<typeof read>>) => result.diagnostics.perCurrency.find((d) => d.code === 'CONTRACT_RATE_ABOVE_LIMIT')?.message;

    it.each([20, 40])('%%%s oranda uyarı, işlemiş faiz kaydı olsun olmasın aynıdır', async (percent) => {
      const without = limitText(await read([own(percent)]));
      expect(without).toContain('17.03.2024 günündeki kanuni orana (%9)');
      expect(without).toContain('(%13,5)');
      expect(without).toContain('m.120 sınırı da (%18) aşılıyor');
      expect(limitText(await read([own(percent), recorded]))).toBe(without);
    });

    it('sınır seçiminden sonra kayıtta sınırı aşan oran bulunursa hesap durur', async () => {
      const interestChoice = { chosen: 'SINIR_ORANI', reason: 'Sentetik gerekçe metni', sourceReference: 'Sentetik m.7', bothMerchants: false, rateKind: 'TEMERRUT', maxRatePercent: 18, asOfDate: '2025-07-01', compared: [], decidedById: 'u1', decidedAt: '2025-07-01T00:00:00.000Z' };
      const result = await read([own(45, { interestChoice }), recorded]);
      expect(result.currencyResults[0]).toMatchObject({ result: null, skippedReason: 'INTEREST_UNRESOLVED' });
      expect(codes(result)).toContain('CONTRACT_RATE_OVER_MANDATORY_LIMIT');
      expect(codes(await read([own(18, { interestChoice }), recorded]))).not.toContain('CONTRACT_RATE_OVER_MANDATORY_LIMIT');
    });

    it('döviz banka yazısında bir yıllık dönem de asıl başlangıçtan sayılır', async () => {
      const row = (validFrom: string, validTo: string | null, annualRatePercent: number) => ({ kind: 'DOVIZ_BANKA', currency: 'USD', validFrom, validTo, annualRatePercent, sourceReference: 'Sentetik banka yazısı' });
      const usd = (changeDay: string, dayBefore: string) => principal('d1', 7_777.43, START, {
        currency: 'USD', interestTypeCode: 'MEVDUAT_USD_KAMU', interestRateSchedule: [row(START, dayBefore, 4), row(changeDay, '2026-12-31', 5)],
      });
      const usdInterest = { ...recorded, amount: 311.43, currency: 'USD' };
      const warned = async (changeDay: string, dayBefore: string) => codes(await balance({ items: [usd(changeDay, dayBefore), usdInterest], rates: RATES, caseRow: { ...FILING, currency: 'USD', fxClaimForm: 'AYNEN_ODEME' } }, '2026-07-01'));
      expect(await warned('2026-03-17', '2026-03-16')).not.toContain('BANK_RATE_CHANGED_MID_YEAR');
      expect(await warned('2026-06-01', '2026-05-31')).toContain('BANK_RATE_CHANGED_MID_YEAR');
    });

    describe('döviz banka oranı takipte ya da önce değişmişse', () => {
      const row = (validFrom: string, validTo: string | null, annualRatePercent: number) => ({ kind: 'DOVIZ_BANKA', currency: 'USD', validFrom, validTo, annualRatePercent, sourceReference: 'Sentetik banka yazısı' });
      const usdInterest = { ...recorded, amount: 311.43, currency: 'USD' };
      const mid = async (rows: unknown[], withRecord: boolean, start = START) => (await balance({
        items: [principal('d1', 7_777.43, start, { currency: 'USD', interestTypeCode: 'MEVDUAT_USD_KAMU', interestRateSchedule: rows }), ...(withRecord ? [usdInterest] : [])],
        rates: RATES, caseRow: { ...FILING, currency: 'USD', fxClaimForm: 'AYNEN_ODEME' },
      }, '2026-01-10')).diagnostics.perCurrency.find((d) => d.code === 'BANK_RATE_CHANGED_MID_YEAR')?.message;

      it.each([['takipten önce', '2025-04-30', '2025-05-01'], ['takip gününde', '2025-05-31', '2025-06-01']])('%s: uyarı işlemiş faiz kaydıyla da çıkar', async (_ad, before, from) => {
        const rows = [row(START, before, 4), row(from, '2026-12-31', 5)];
        const without = await mid(rows, false);
        expect(without).toContain(from.split('-').reverse().join('.'));
        expect(await mid(rows, true)).toBe(without);
        // Asıl alacağın faizi takip gününden yazılmışsa da dönem kaydın başladığı günden sayılır
        expect(await mid(rows, true, '2025-06-01')).toBe(without);
      });

      it('yıl dönümünde değişen, değişmeyen ve yalnız takipten sonrası yazılmış çizelgede uyarı yoktur', async () => {
        expect(await mid([row(START, '2025-03-16', 4), row('2025-03-17', '2026-12-31', 5)], true)).toBeUndefined();
        expect(await mid([row(START, '2025-04-30', 4), row('2025-05-01', '2026-12-31', 4)], true)).toBeUndefined();
        expect(await mid([row('2025-06-01', '2026-12-31', 5)], true)).toBeUndefined();
      });
    });

    describe('asıl alacağın faizi takip gününden, önceki dönem işlemiş faiz kalemiyle istenmişse', () => {
      const FROM_FILING = '2025-06-01';
      const late = (percent: number, extra: Record<string, unknown> = {}) => own(percent, { interestStartDate: day(FROM_FILING), interestStartDateProvenance: 'ENFORCEMENT_PROCEEDING_DATE', ...extra });
      const notChecked = (result: Awaited<ReturnType<typeof read>>) => result.diagnostics.perCurrency.find((d) => d.code === 'CONTRACT_RATE_LIMIT_NOT_CHECKED')?.message;
      const choices = (items: Array<Record<string, unknown>>, stated: Record<string, unknown> = {}) => service({ items, caseRow: FILING }).alternatives('t1', 's1', '2026-01-10', stated);

      it.each([20, 40])('%%%s oranda sınır kaydın başladığı günün oranıyla ölçülür; tutar değişmez', async (percent) => {
        const got = await read([late(percent), recorded]);
        expect(limitText(got)).toBe(limitText(await read([own(percent)])));
        const interest = Math.round(((177_777.43 * percent) / 100) * (30 / 365) * 100) / 100;
        expect(got.currencyResults[0].result?.totalInterest).toBe(Math.round((50_111.43 + interest) * 100) / 100);
        expect((await choices([late(percent), recorded])).alternatives.map((row) => row.ratePercent)).toEqual([percent, 13.5, 18]);
      });

      it('feragat edilen kayıt da faizin başladığı günü gösterir; iptal edilen kayıt göstermez', async () => {
        expect(limitText(await read([late(20), { ...recorded, status: 'WAIVED' }]))).toContain('17.03.2024');
        expect(limitText(await read([late(20), { ...recorded, status: 'CANCELLED' }]))).toBeUndefined();
      });

      it('düzenleme günü yazılıysa o gün esas alınır', async () => {
        expect(limitText(await read([late(40, { issueDate: day('2024-07-01') }), recorded]))).toContain('01.07.2024 günündeki kanuni orana (%24)');
      });

      it('sınır seçiminden sonra kayıtta kalan yüksek oran hesabı durdurur; yeni yüksek oran yazılamaz', async () => {
        const interestChoice = { chosen: 'SINIR_ORANI', reason: 'Sentetik gerekçe metni', sourceReference: 'Sentetik m.7', bothMerchants: false, rateKind: 'TEMERRUT', maxRatePercent: 18, asOfDate: '2025-07-01', compared: [], decidedById: 'u1', decidedAt: '2025-07-01T00:00:00.000Z' };
        expect(codes(await read([late(40, { interestChoice }), recorded]))).toContain('CONTRACT_RATE_OVER_MANDATORY_LIMIT');
        const saved = late(18, { interestChoice });
        await expect(service({ items: [saved, recorded], caseRow: FILING }).assertMandatoryLimit('t1', saved, { interestRate: 40 })).rejects.toMatchObject({ response: { code: 'EMREDICI_SINIR_ASILAMAZ' } });
      });

      describe('S23-A: seçimden sonra ölçü günü ya da sınır değişirse hesap yeni seçime kadar durur', () => {
        const choiceBody = { ...REASON, chosen: 'SINIR_ORANI', bothMerchants: false, rateKind: 'AKDI' };
        const choiceOf = async (items: Array<Record<string, unknown>>, body: Record<string, unknown> = choiceBody) =>
          service({ items, caseRow: FILING }).derivePatch('t1', 'u1', items[0], { interestChoice: body });
        const stopText = (result: Awaited<ReturnType<typeof read>>) => result.diagnostics.perCurrency.find((d) => d.code === 'CONTRACT_RATE_OVER_MANDATORY_LIMIT')?.message;
        const cancelled = { ...recorded, status: 'CANCELLED' };

        it('işlemiş faiz kaydı iptal edilince durur ve nedenini söyler; yeni seçim hesabı açar, tutar aynı kalır', async () => {
          const chosen: Record<string, unknown> = { ...late(20), ...(await choiceOf([late(20), recorded])) };
          expect(chosen).toMatchObject({ interestRate: 13.5, interestChoice: { measuredOn: START, legalRatePercent: 9 } });
          const before = await read([chosen, recorded]);
          expect([before.currencyResults[0].result === null, stopText(before)]).toEqual([false, undefined]);

          const stopped = await read([chosen, cancelled]);
          expect(stopped.currencyResults[0]).toMatchObject({ result: null, skippedReason: 'INTEREST_UNRESOLVED' });
          expect(stopText(stopped)).toContain('17.03.2024 günündeki kanuni orana (%9)');
          expect(stopText(stopped)).toContain('01.06.2025 günündeki kanuni orana (%24)');
          expect(stopText(stopped)).toContain('yeniden seçim yapın');

          const offered = await choices([chosen, cancelled]);
          expect(offered).toMatchObject({ kind: 'TBK_SINIR', reason: null, contractRateUnknown: false, alternatives: [{ code: 'YAZILI_ORAN', ratePercent: 20 }, { code: 'KAYITLI_ORAN', ratePercent: 13.5 }] });
          const renewed = { ...chosen, ...(await choiceOf([chosen, cancelled], { ...choiceBody, chosen: 'KAYITLI_ORAN' })) };
          expect(renewed).toMatchObject({ interestChoice: { measuredOn: FROM_FILING, legalRatePercent: 24, maxRatePercent: 13.5 } });
          const open = await read([renewed, cancelled]);
          expect(stopText(open)).toBeUndefined();
          // 177.777,43 × 30 / 365 × %13,5; iptal edilen kaydın tutarı eklenmez
          expect(open.currencyResults[0].result?.totalInterest).toBe(1_972.6);
          expect(await choices([renewed, cancelled])).toMatchObject({ kind: null, reason: expect.stringContaining('sınırlarını aşmıyor') });
        });

        it('sınıra indirilen oranda sözleşmenin asıl oranı kaybolmaz: yeniden seçimde iki oranın farkı görünür, asıl oran yeni sınıra göre seçilir', async () => {
          const chosen: Record<string, unknown> = { ...late(20), ...(await choiceOf([late(20), recorded])) };
          expect(chosen).toMatchObject({ interestRate: 13.5, interestChoice: { contractRatePercent: 20 } });
          // 177.777,43 × 223 / 365 × (%20 − %13,5)
          expect(await choices([chosen, cancelled])).toMatchObject({ difference: 7_059.95 });
          const body = { ...choiceBody, chosen: 'YAZILI_ORAN' };
          const renewed = { ...chosen, ...(await choiceOf([chosen, cancelled], body)) };
          expect(renewed).toMatchObject({ interestRate: 20, interestChoice: { chosen: 'YAZILI_ORAN', maxRatePercent: 20, contractRatePercent: 20 } });
          expect((await read([renewed, cancelled])).currencyResults[0].result?.totalInterest).toBe(2_922.37);

          // Kayıtlı oran tutulsa da asıl oran kayıtta kalır ve sonraki değişiklikte yine sunulur
          const kept = { ...chosen, ...(await choiceOf([chosen, cancelled], { ...choiceBody, chosen: 'KAYITLI_ORAN' })) };
          expect(kept).toMatchObject({ interestRate: 13.5, interestChoice: { chosen: 'KAYITLI_ORAN', contractRatePercent: 20 } });
          expect((await choices([{ ...kept, issueDate: day('2024-07-01') }, cancelled])).alternatives.map((row) => [row.code, row.ratePercent])).toEqual([['YAZILI_ORAN', 20], ['KAYITLI_ORAN', 13.5]]);
        });

        it('asıl oran yeni sınırı da aşıyorsa ticari olmayan işte yine seçilemez; yeni sınır, kayıtlı oran ya da ticari işte asıl oran seçilir', async () => {
          const chosen: Record<string, unknown> = { ...late(40), ...(await choiceOf([late(40), recorded])) };
          const items = [chosen, cancelled];
          expect((await choices(items)).alternatives.map((row) => [row.code, row.rateKind, row.ratePercent])).toEqual([['YAZILI_ORAN', null, 40], ['SINIR_ORANI', 'AKDI', 36], ['KAYITLI_ORAN', null, 13.5]]);
          await expect(choiceOf(items, { ...choiceBody, chosen: 'YAZILI_ORAN' })).rejects.toMatchObject({ response: { code: 'EMREDICI_SINIR_ASILAMAZ' } });
          expect(await choiceOf(items)).toMatchObject({ interestRate: 36, interestChoice: { contractRatePercent: 40 } });
          expect(await choiceOf(items, { ...choiceBody, chosen: 'KAYITLI_ORAN' })).toMatchObject({ interestChoice: { maxRatePercent: 13.5, contractRatePercent: 40 } });
          expect(await choiceOf(items, { ...choiceBody, chosen: 'YAZILI_ORAN', bothMerchants: true })).toMatchObject({ interestRate: 40 });
        });

        it('sınır daralınca kayıtlı oran da emredici sınırı aşamaz; iki tarafın ticari işinde seçilen kayıtlı oran hesaplanır', async () => {
          const chosen: Record<string, unknown> = { ...late(40), ...(await choiceOf([late(40)])) };
          const items = [{ ...chosen, interestRate: 30 }, recorded];
          expect((await choices(items, { contractRatePercent: 40 })).alternatives.map((row) => row.ratePercent)).toEqual([40, 13.5, 18, 30]);
          expect(await choices(items)).toMatchObject({ contractRateUnknown: true, earlierRatePercents: [40] });
          await expect(choiceOf(items, { ...choiceBody, chosen: 'KALEMDEKI_ORAN' })).rejects.toMatchObject({ response: { code: 'EMREDICI_SINIR_ASILAMAZ' } });
          const merchant = { ...items[0], ...(await choiceOf(items, { ...choiceBody, chosen: 'KALEMDEKI_ORAN', bothMerchants: true })) };
          const got = await read([merchant, recorded]);
          expect([got.currencyResults[0].result === null, stopText(got)]).toEqual([false, undefined]);
        });

        it('asıl oranı yazılmamış eski kayıtta oran sözleşmenin oranı diye sunulmaz; sonradan yazılan yüksek oran da öyle', async () => {
          const chosen: Record<string, unknown> = { ...late(20), ...(await choiceOf([late(20), recorded])) };
          const { contractRatePercent: _unwritten, ...old } = chosen.interestChoice as Record<string, unknown>;
          const legacy = { ...chosen, interestChoice: old };
          expect(await choices([legacy, cancelled])).toMatchObject({ contractRateUnknown: true, alternatives: [{ code: 'KAYITLI_ORAN', ratePercent: 13.5 }], difference: 0 });
          await expect(choiceOf([legacy, cancelled], { ...choiceBody, chosen: 'YAZILI_ORAN' })).rejects.toThrow('bu alacak kaleminde yok');
          const kept = await choiceOf([legacy, cancelled], { ...choiceBody, chosen: 'KAYITLI_ORAN' });
          expect('contractRatePercent' in (kept.interestChoice as object)).toBe(false);
          const raised = [{ ...legacy, interestRate: 20 }, cancelled];
          expect(await choices(raised)).toMatchObject({ contractRateUnknown: true, alternatives: [{ code: 'KALEMDEKI_ORAN', ratePercent: 20 }] });
          const taken = (await choiceOf(raised, { ...choiceBody, chosen: 'KALEMDEKI_ORAN' })).interestChoice as object;
          expect('contractRatePercent' in taken).toBe(false);
        });

        it('seçimden sonra elle düşürülen oranda eski kayıt kesin sözleşme oranı sayılmaz; avukat asıl oranı bildirir ve kayıt düzelir', async () => {
          const chosen: Record<string, unknown> = { ...late(20), ...(await choiceOf([late(20), recorded])) };
          const lowered = [{ ...chosen, interestRate: 10 }, cancelled];
          // 177.777,43 × 223 / 365 × %10
          expect(await choices(lowered)).toMatchObject({ contractRateUnknown: true, contractRateInput: 'ORAN', earlierRatePercents: [20], alternatives: [{ code: 'KALEMDEKI_ORAN', ratePercent: 10, interest: 10_861.47 }] });
          await expect(choiceOf(lowered, { ...choiceBody, chosen: 'YAZILI_ORAN' })).rejects.toThrow('bu alacak kaleminde yok');

          const stated = { contractRatePercent: 10 };
          expect(await choices(lowered, stated)).toMatchObject({ contractRateUnknown: false, alternatives: [{ code: 'YAZILI_ORAN', ratePercent: 10 }], difference: 0 });
          expect(await choiceOf(lowered, { ...choiceBody, ...stated, chosen: 'YAZILI_ORAN' })).toMatchObject({ interestChoice: { contractRatePercent: 10, maxRatePercent: 10, earlierRatePercents: [20] } });
          // Eski kayıt doğruysa iki tutar ve farkı görünür
          expect(await choices(lowered, { contractRatePercent: 20 })).toMatchObject({ alternatives: [{ code: 'YAZILI_ORAN', interest: 21_722.94 }, { code: 'KALEMDEKI_ORAN', interest: 10_861.47 }], difference: 10_861.47 });
          // Bildirilmezse kayda sözleşme oranı yazılmaz, öbür oran kaybolmaz
          const silent = (await choiceOf(lowered, { ...choiceBody, chosen: 'KALEMDEKI_ORAN' })).interestChoice as Record<string, unknown>;
          expect(['contractRatePercent' in silent, silent.earlierRatePercents]).toEqual([false, [20]]);
          // Kayıttaki orana elle dönülmüşse iki kayıt birbirini doğrular
          expect(await choices([{ ...chosen, interestRate: 20 }, cancelled])).toMatchObject({ contractRateUnknown: false, alternatives: [{ code: 'YAZILI_ORAN', ratePercent: 20 }] });
        });

        it('bildirilen sözleşme oranı denetlenir; kalemdeki oran ondan yüksekse sunulmaz; emredici sınır bildirimle aşılamaz', async () => {
          const chosen: Record<string, unknown> = { ...late(20), ...(await choiceOf([late(20), recorded])) };
          const items = [chosen, cancelled];
          for (const contractRatePercent of [0, -1, 1000, 13.555, Number.NaN]) await expect(choices(items, { contractRatePercent })).rejects.toThrow('iki ondalıklı');
          await expect(choices(items, { contractRateScheduleIndex: 0 })).rejects.toThrow('iki ondalıklı');
          await expect(choices([late(40)], { contractRatePercent: 50 })).rejects.toThrow('faiz seçimi kaydı yok');
          expect((await choices(items, { contractRatePercent: 9 })).alternatives.map((row) => row.ratePercent)).toEqual([9]);
          await expect(choiceOf(items, { ...choiceBody, contractRatePercent: 40, chosen: 'YAZILI_ORAN' })).rejects.toMatchObject({ response: { code: 'EMREDICI_SINIR_ASILAMAZ' } });
          // Eski kayıtta asıl oran yeni sınırı aşıyorsa kaleme yazılmadan bildirilir; kalem yeni sınıra çıkar
          const { contractRatePercent: _unwritten, ...old } = chosen.interestChoice as Record<string, unknown>;
          expect(await choiceOf([{ ...chosen, interestChoice: old }, cancelled], { ...choiceBody, contractRatePercent: 40 })).toMatchObject({ interestRate: 36, interestChoice: { contractRatePercent: 40 } });
        });

        it('ölçü günü değişmeden de asıl oran sınırı aşıyorsa karşılaştırma açıktır; yanlış beyan yeni seçimle düzeltilir, ticari olmayan işte ret sürer', async () => {
          const chosen: Record<string, unknown> = { ...late(20), ...(await choiceOf([late(20), recorded])) };
          const items = [chosen, recorded];
          expect((await choices(items)).alternatives.map((row) => [row.code, row.rateKind, row.ratePercent])).toEqual([['YAZILI_ORAN', null, 20], ['SINIR_ORANI', 'AKDI', 13.5], ['SINIR_ORANI', 'TEMERRUT', 18]]);
          await expect(choiceOf(items, { ...choiceBody, chosen: 'YAZILI_ORAN' })).rejects.toMatchObject({ response: { code: 'EMREDICI_SINIR_ASILAMAZ' } });
          expect(await choiceOf(items, { ...choiceBody, rateKind: 'TEMERRUT' })).toMatchObject({ interestRate: 18, interestChoice: { contractRatePercent: 20 } });
          const merchant = { ...chosen, ...(await choiceOf(items, { ...choiceBody, chosen: 'YAZILI_ORAN', bothMerchants: true })) };
          expect(merchant).toMatchObject({ interestRate: 20 });
          expect(stopText(await read([merchant, recorded]))).toBeUndefined();
          // Asıl oranı yazılmamış eski kayıtta ileti sözleşme oranı hakkında hüküm vermez, oran bildirilince karşılaştırma açılır
          const { contractRatePercent: _unwritten, ...old } = chosen.interestChoice as Record<string, unknown>;
          const legacy = [{ ...chosen, interestChoice: old }, recorded];
          expect(await choices(legacy)).toMatchObject({ kind: null, reason: expect.stringMatching(/^Kalemdeki oran .*aşmıyor/), contractRateUnknown: true, contractRateInput: 'ORAN' });
          expect((await choices(legacy, { contractRatePercent: 20 })).alternatives.map((row) => row.ratePercent)).toEqual([20, 13.5, 18]);
        });

        it('ölçü kesin değilken kayıttaki ya da bildirilen asıl oran, denetlenmiş emredici sınırı gevşetmez', async () => {
          const chosen: Record<string, unknown> = { ...late(40), ...(await choiceOf([late(40), recorded])) };
          const items = [chosen, principal('s2', 100.43, START, {}), recorded];
          for (const stated of [{}, { contractRatePercent: 40 }]) {
            expect(await choices(items, stated)).toMatchObject({ kind: null, reason: expect.stringContaining('yeniden ölçülemediğinden'), contractRateInput: null });
            await expect(choiceOf(items, { ...choiceBody, ...stated })).rejects.toThrow('yeniden ölçülemediğinden');
          }
        });

        it('asıl oranı yazılmamış kayıtta sınır seçilirse kalemdeki oran kayda geçer ve yeniden seçimde hatırlatılır', async () => {
          const old = { ...REASON, chosen: 'YAZILI_ORAN', bothMerchants: true, rateKind: 'AKDI', maxRatePercent: 20, asOfDate: '2025-07-01', compared: [], decidedById: 'u1', decidedAt: '2025-07-01T00:00:00.000Z' };
          const legacy = late(20, { interestChoice: old });
          const capped: Record<string, unknown> = { ...legacy, ...(await choiceOf([legacy, recorded])) };
          expect(capped).toMatchObject({ interestRate: 13.5, interestChoice: { earlierRatePercents: [20] } });
          expect('contractRatePercent' in (capped.interestChoice as object)).toBe(false);
          expect(await choices([capped, cancelled])).toMatchObject({ contractRateUnknown: true, earlierRatePercents: [20], alternatives: [{ code: 'KAYITLI_ORAN', ratePercent: 13.5 }] });
        });

        it('çizelgede de elle değişen satır sözleşmenin oranını belirsizleştirir; avukat doğru çizelgeyi seçer', async () => {
          const rows = [{ kind: 'AKDI', currency: 'TRY', validFrom: START, validTo: null, annualRatePercent: 20, sourceReference: 'Sentetik m.7' }];
          const table = late(20, { interestRate: null, interestRateSchedule: rows });
          const body = { ...REASON, chosen: 'SINIR_ORANI', bothMerchants: false };
          const chosen: Record<string, unknown> = { ...table, ...(await choiceOf([table, recorded], body)) };
          const lowered = [{ ...chosen, interestRateSchedule: [{ ...rows[0], annualRatePercent: 10 }] }, cancelled];
          expect(await choices(lowered)).toMatchObject({ contractRateUnknown: true, contractRateInput: 'CIZELGE', rateSchedules: [[{ annualRatePercent: 10 }], [{ annualRatePercent: 20 }]], alternatives: [{ code: 'KALEMDEKI_ORAN', ratePercent: 10 }] });
          const own = await choiceOf(lowered, { ...body, chosen: 'YAZILI_ORAN', contractRateScheduleIndex: 0 });
          expect(own).toMatchObject({ interestChoice: { contractRateSchedule: [{ annualRatePercent: 10 }], earlierRateSchedules: [[{ annualRatePercent: 20 }]] } });
          expect((await choices(lowered, { contractRateScheduleIndex: 1 })).alternatives.map((row) => [row.code, row.ratePercent])).toEqual([['YAZILI_ORAN', 20], ['KALEMDEKI_ORAN', 10]]);
          await expect(choices(lowered, { contractRateScheduleIndex: 2 })).rejects.toThrow('listeden seçin');
          // Aynı ölçü gününde de asıl çizelgeye dönülebilir
          expect((await choices([chosen, recorded])).alternatives.map((row) => [row.code, row.ratePercent])).toEqual([['YAZILI_ORAN', 20], ['SINIR_ORANI', 13.5]]);
          // Kayıt yazılıp okunduğunda da aynı sonucu verir
          const stored = JSON.parse(JSON.stringify(own)) as Record<string, unknown>;
          expect(await choices([{ ...lowered[0], ...stored, issueDate: day('2024-07-01') }, cancelled])).toMatchObject({ contractRateUnknown: false, alternatives: [{ code: 'YAZILI_ORAN', ratePercent: 10 }] });
        });

        it('daha erken başlayan kayıt eklenince, kalemin günü ya da o günün kanuni oranı değişince de durur', async () => {
          const chosen: Record<string, unknown> = { ...late(40), ...(await choiceOf([late(40)])) };
          expect(chosen).toMatchObject({ interestRate: 36, interestChoice: { measuredOn: FROM_FILING, legalRatePercent: 24 } });
          expect(stopText(await read([chosen]))).toBeUndefined();
          expect(stopText(await read([{ ...chosen, interestRate: 12 }, recorded]))).toContain('yeniden seçim yapın');
          expect(stopText(await read([{ ...chosen, issueDate: day('2024-07-01') }]))).toContain('01.07.2024');
          const corrected = RATES.map((row) => (row.id === 'ya2' ? { ...row, annualRate: 0.25 } : row));
          expect(stopText(await balance({ items: [chosen], rates: corrected, caseRow: FILING }, '2025-07-01'))).toContain('(%25)');
        });

        it('çizelgede de yeni seçim istenir ve sınırın içindeki çizelge olduğu gibi seçilir', async () => {
          const rows = [{ kind: 'AKDI', currency: 'TRY', validFrom: START, validTo: null, annualRatePercent: 20, sourceReference: 'Sentetik m.7' }];
          const table = late(20, { interestRate: null, interestRateSchedule: rows });
          const body = { ...REASON, chosen: 'SINIR_ORANI', bothMerchants: false };
          const chosen: Record<string, unknown> = { ...table, ...(await choiceOf([table, recorded], body)) };
          expect(stopText(await read([chosen, cancelled]))).toContain('yeniden seçim yapın');
          expect((await choices([chosen, cancelled])).alternatives.map((row) => [row.code, row.ratePercent])).toEqual([['YAZILI_ORAN', 20], ['KAYITLI_ORAN', 13.5]]);
          for (const [code, percent] of [['KAYITLI_ORAN', 13.5], ['YAZILI_ORAN', 20]] as const) {
            const renewed = { ...chosen, ...(await choiceOf([chosen, cancelled], { ...body, chosen: code })) };
            expect(renewed).toMatchObject({ interestRateSchedule: [{ annualRatePercent: percent }], interestChoice: { contractRateSchedule: [{ annualRatePercent: 20 }] } });
            expect(stopText(await read([renewed, cancelled]))).toBeUndefined();
          }
          // Seçimden sonra eklenen dönem korunur; asıl satırı çizelgeden çıkmış kayıtta sözleşme oranı bilinmez
          const added = { ...rows[0], kind: 'TEMERRUT', annualRatePercent: 15 };
          const [capped] = chosen.interestRateSchedule as typeof rows;
          expect((await choiceOf([{ ...chosen, interestRateSchedule: [capped, added] }, cancelled], { ...body, chosen: 'YAZILI_ORAN' })).interestRateSchedule).toMatchObject([{ annualRatePercent: 20 }, { annualRatePercent: 15 }]);
          expect(await choices([{ ...chosen, interestRateSchedule: [{ ...capped, validFrom: '2024-04-01' }] }, cancelled])).toMatchObject({ contractRateUnknown: true, alternatives: [{ code: 'KALEMDEKI_ORAN' }] });
        });

        it('yeni ölçü gününün kanuni oranı kayıtlı değilse ileti yapılamayacak seçimi değil, oranın kaydını ya da günün düzeltilmesini ister', async () => {
          const chosen: Record<string, unknown> = { ...late(40), ...(await choiceOf([late(40)])) };
          const moved = { ...chosen, issueDate: day('2005-05-01') };
          const message = stopText(await read([moved]));
          expect(message).toContain('01.05.2005 gününün kanuni oranı kayıtlı değil');
          expect(message).toContain('kanuni oranını kaydedin ya da kalemin gününü düzeltin');
          expect(message).not.toContain('Alacak kaleminde "Faiz karşılaştırması" ile yeniden seçim yapın');
          expect(await choices([moved])).toMatchObject({ kind: null, reason: expect.stringContaining('kanuni oranı kayıtlı değil') });
          // Oran kaydedilince ileti yeniden seçimi gösterir
          const recordedRate = [...RATES, { ...RATES.find((row) => row.id === 'ya1')!, id: 'ya0', validFrom: '2005-01-01', validTo: '2005-12-31', annualRate: 0.12 }];
          expect(stopText(await balance({ items: [moved], rates: recordedRate, caseRow: FILING }, '2025-07-01'))).toContain('yeniden seçim yapın');
        });

        it('iki kalemin seçimi birlikte eskirse her birinin karşılaştırması tutarı gösterir; hesap ikisi de yenilenince açılır', async () => {
          const other = principal('s2', 100_000, FROM_FILING, { interestTypeCode: 'CONTRACTUAL', interestRate: 40, interestStartDateProvenance: 'ENFORCEMENT_PROCEEDING_DATE' });
          const pick = async (items: Array<Record<string, unknown>>, index: number, body: Record<string, unknown> = choiceBody) =>
            ({ ...items[index], ...(await service({ items, caseRow: FILING }).derivePatch('t1', 'u1', items[index], { interestChoice: body })) });
          const first = await pick([late(40), other], 0);
          const second = await pick([first, other], 1);
          const stale = [first, second].map((item) => ({ ...item, issueDate: day('2024-07-01') }));
          expect((await read(stale)).currencyResults[0]).toMatchObject({ result: null, skippedReason: 'INTEREST_UNRESOLVED' });

          // 177.777,43 × 30 / 365 × %36
          const compare = (items: Array<Record<string, unknown>>) => service({ items, caseRow: FILING }).alternatives('t1', 's1', '2025-07-01');
          expect(await compare(stale)).toMatchObject({ alternatives: [{ code: 'YAZILI_ORAN', ratePercent: 40, interest: 5_844.74 }, { code: 'SINIR_ORANI', rateKind: 'AKDI', interest: 5_260.26 }], difference: 584.48 });
          const body = choiceBody;
          const renewed = await pick(stale, 0, body);
          expect(renewed).toMatchObject({ interestChoice: { compared: [{ code: 'YAZILI_ORAN', interest: expect.any(Number) }, { code: 'SINIR_ORANI', interest: expect.any(Number) }] } });
          // Karşılaştırma ötekinin durmasını kaldırmaz: bir kalem yenilenmeden hesap açılmaz
          expect((await read([renewed, stale[1]])).currencyResults[0].result).toBeNull();
          expect((await read([renewed, await pick([renewed, stale[1]], 1, body)])).currencyResults[0].result).not.toBeNull();
          // Öteki kalemin oranı sınırı aşıyorsa karşılaştırma yine hesaplanmaz
          expect((await compare([stale[0], { ...stale[1], interestRate: 60 }])).alternatives[0].interest).toBeNull();
        });

        it('iki tarafın ticari işinde sınır emredici olmadığından ve seçim yapılmamış kalemde hesap durmaz', async () => {
          const merchant = { ...late(20), ...(await choiceOf([late(20), recorded], { ...choiceBody, bothMerchants: true })) };
          for (const item of [merchant, late(13.5)]) {
            const got = await read([item, cancelled]);
            expect([got.currencyResults[0].result === null, stopText(got)]).toEqual([false, undefined]);
          }
        });
      });

      it('kaydın hangi alacağa ait olduğu ya da başlangıcı yazılı değilse sınırın ölçülemediği söylenir', async () => {
        const second = principal('s2', 1_111.43, FROM_FILING, { interestStartDateProvenance: 'ENFORCEMENT_PROCEEDING_DATE' });
        for (const items of [[late(40), second, recorded], [late(40), { ...recorded, interestStartDate: null }]]) {
          const got = await read(items);
          expect(notChecked(got)).toContain('faizin gerçekten başladığı günü yazın');
          expect(limitText(got)).toBeUndefined();
          expect(got.currencyResults[0].result).not.toBeNull();
          // İletinin söylediği düzeltme ölçümü açar ve tutarı değiştirmez
          const fixed = await read([own(40), ...items.slice(1)]);
          expect(limitText(fixed)).toContain('17.03.2024 günündeki kanuni orana (%9)');
          expect([notChecked(fixed), fixed.currencyResults[0].result?.totalInterest]).toEqual([undefined, got.currencyResults[0].result?.totalInterest]);
          expect(await choices(items)).toMatchObject({ kind: null, alternatives: [], reason: expect.stringContaining('faizin gerçekten başladığı günü yazın') });
        }
      });

      describe('U-MALI-1: sınır seçiminden sonra ölçü günü belirsizleşirse yazılı sınır gevşemez', () => {
        const saved = (over: Record<string, unknown> = {}) => ({ chosen: 'SINIR_ORANI', reason: 'Sentetik gerekçe metni', sourceReference: 'Sentetik m.7', bothMerchants: false, rateKind: 'AKDI', maxRatePercent: 13.5, asOfDate: '2025-07-01', compared: [], decidedById: 'u1', decidedAt: '2025-07-01T00:00:00.000Z', ...over });
        const second = principal('s2', 100.43, FROM_FILING, { interestStartDateProvenance: 'ENFORCEMENT_PROCEEDING_DATE' });
        const undated = { ...recorded, interestStartDate: null };
        const write = (item: Record<string, unknown>, others: Array<Record<string, unknown>>, patch: Record<string, unknown>) =>
          service({ items: [item, ...others], caseRow: FILING }).assertMandatoryLimit('t1', item, patch);
        const refused = { response: { code: 'EMREDICI_SINIR_ASILAMAZ', message: expect.stringContaining('ölçülemedi') } };

        it.each([['ikinci alacak eklendi', [second, recorded]], ['kaydın günü boşaltıldı', [undated]]])('%s: seçimdeki oranın üstü yazılamaz, sınırın içi yazılır', async (_ad, others) => {
          const item = late(13.5, { interestChoice: saved() });
          await expect(write(item, others, { interestRate: 20 })).rejects.toMatchObject(refused);
          await expect(write(item, others, { interestRate: 13.5 })).resolves.toBeUndefined();
          await expect(write(item, others, { interestRate: 9 })).resolves.toBeUndefined();
          // Oran düşürüldükten sonra seçimdeki sınıra dönülebilir
          await expect(write(late(9, { interestChoice: saved() }), others, { interestRate: 13.5 })).resolves.toBeUndefined();
          // Ölçü günü yazılınca denetim o güne göre yapılır
          await expect(write(item, others, { interestRate: 20, issueDate: day('2024-07-01') })).resolves.toBeUndefined();
          await expect(write(item, others, { interestRate: 20, issueDate: day('2024-03-17') })).rejects.toMatchObject({ response: { code: 'EMREDICI_SINIR_ASILAMAZ', message: expect.stringContaining('%13,5') } });
        });

        it('faiz başlangıcı silinerek ya da faiz durumu değiştirilerek denetimden kaçılamaz', async () => {
          const item = late(13.5, { interestChoice: saved() });
          await expect(service({ items: [item, recorded], caseRow: { caseDate: null } }).assertMandatoryLimit('t1', item, { interestRate: 20, interestStartDate: null, interestStartDateProvenance: null })).rejects.toMatchObject({ response: { code: 'EMREDICI_SINIR_ASILAMAZ' } });
          await expect(write(item, [recorded], { interestRate: 20, interestAccrualStatus: 'UNKNOWN' })).rejects.toMatchObject({ response: { code: 'EMREDICI_SINIR_ASILAMAZ' } });
        });

        it('çizelgede akdi ve temerrüt satırı kendi denetlenmiş sınırında kalır', async () => {
          const row = (kind: string, validFrom: string, validTo: string | null, annualRatePercent: number) => ({ kind, currency: 'TRY', validFrom, validTo, annualRatePercent, sourceReference: 'Sentetik m.7' });
          const rows = (akdi: number, temerrut: number) => [row('AKDI', '2024-03-17', '2025-06-30', akdi), row('TEMERRUT', '2025-07-01', null, temerrut)];
          const item = late(0, { interestRate: null, interestRateSchedule: rows(13.5, 18), interestChoice: saved({ rateKind: null, maxRatePercent: 18 }) });
          await expect(write(item, [second, recorded], { interestRateSchedule: rows(18, 18) })).rejects.toMatchObject(refused);
          await expect(write(item, [second, recorded], { interestRateSchedule: rows(13.5, 20) })).rejects.toMatchObject(refused);
          await expect(write(item, [second, recorded], { interestRateSchedule: rows(13.5, 18) })).resolves.toBeUndefined();
        });

        it('sınırı aşan oran kayda girmişse hesap durur; seçimdeki oranla sürer', async () => {
          const got = await read([late(20, { interestChoice: saved() }), second, recorded]);
          expect(got.currencyResults[0]).toMatchObject({ result: null, skippedReason: 'INTEREST_UNRESOLVED' });
          expect(codes(got)).toContain('CONTRACT_RATE_OVER_MANDATORY_LIMIT');
          const kept = await read([late(13.5, { interestChoice: saved() }), second, recorded]);
          expect(kept.currencyResults[0].result).not.toBeNull();
          expect(notChecked(kept)).toContain('ölçülemedi');
        });
      });

      describe('DOG-1: sınır seçiminden sonra kaydın gününde başlayan ikinci alacak eklenirse yazılı sınır gevşemez', () => {
        const saved = (over: Record<string, unknown> = {}) => ({ chosen: 'SINIR_ORANI', reason: 'Sentetik gerekçe metni', sourceReference: 'Sentetik m.7', bothMerchants: false, rateKind: 'AKDI', maxRatePercent: 13.5, asOfDate: '2025-07-01', compared: [], decidedById: 'u1', decidedAt: '2025-07-01T00:00:00.000Z', ...over });
        const sameDay = principal('s2', 100.43, START, {});
        const write = (item: Record<string, unknown>, patch: Record<string, unknown>) =>
          service({ items: [item, sameDay, recorded], caseRow: FILING }).assertMandatoryLimit('t1', item, patch);

        it('seçimde denetlenen oranın üstü yazılamaz, içi yazılır; düzenleme günü yazılınca o güne göre ölçülür', async () => {
          const item = late(13.5, { interestChoice: saved() });
          for (const interestRate of [20, 36, 37]) await expect(write(item, { interestRate })).rejects.toMatchObject({ response: { code: 'EMREDICI_SINIR_ASILAMAZ' } });
          await expect(write(item, { interestRate: 20 })).rejects.toMatchObject({ response: { message: expect.stringContaining('17.03.2024 gününde başlayan işlemiş faiz kaydının hangi asıl alacağa ait olduğu yazılı değil') } });
          for (const interestRate of [13.5, 9]) await expect(write(item, { interestRate })).resolves.toBeUndefined();
          await expect(write(item, { interestRate: 20, issueDate: day('2024-07-01') })).resolves.toBeUndefined();
        });

        it('sınırı aşan oran kayda girmişse hesap durur, yeni seçimle de aklanamaz; seçimdeki oranla sürer', async () => {
          for (const percent of [20, 40]) {
            const over = late(percent, { interestChoice: saved() });
            const got = await read([over, sameDay, recorded]);
            expect(got.currencyResults[0]).toMatchObject({ result: null, skippedReason: 'INTEREST_UNRESOLVED' });
            expect(codes(got)).toContain('CONTRACT_RATE_OVER_MANDATORY_LIMIT');
            expect(await choices([over, sameDay, recorded])).toMatchObject({ kind: null, alternatives: [], reason: expect.stringContaining('ölçülemedi') });
          }
          expect((await read([late(13.5, { interestChoice: saved() }), sameDay, recorded])).currencyResults[0].result).not.toBeNull();
        });

        it('seçim, aynı günde başlayan alacak varken yapılmışsa o seçimin sınırı geçerli kalır; tutar ve uyarılar değişmez', async () => {
          const item = late(36, { interestChoice: saved({ maxRatePercent: 36 }) });
          await expect(write(item, { interestRate: 36 })).resolves.toBeUndefined();
          await expect(write(item, { interestRate: 37 })).rejects.toMatchObject({ response: { code: 'EMREDICI_SINIR_ASILAMAZ' } });
          const got = await read([item, sameDay, recorded]);
          expect([got.currencyResults[0].result === null, limitText(got), notChecked(got)]).toEqual([false, undefined, undefined]);
        });
      });

      describe('KAP-1: iki tarafın ticari işi beyan edilmiş kalemde ölçü günü belirsizleşirse yazma, hesap ve karşılaştırma aynı kuralı söyler', () => {
        const saved = (over: Record<string, unknown> = {}) => ({ chosen: 'SINIR_ORANI', reason: 'Sentetik gerekçe metni', sourceReference: 'Sentetik m.7', bothMerchants: true, rateKind: 'AKDI', maxRatePercent: 13.5, asOfDate: '2025-07-01', compared: [], decidedById: 'u1', decidedAt: '2025-07-01T00:00:00.000Z', ...over });
        const sameDay = principal('s2', 100.43, START, {});
        const otherDay = principal('s2', 100.43, FROM_FILING, { interestStartDateProvenance: 'ENFORCEMENT_PROCEEDING_DATE' });
        const write = (item: Record<string, unknown>, others: Array<Record<string, unknown>>, patch: Record<string, unknown>) =>
          service({ items: [item, ...others], caseRow: FILING }).assertMandatoryLimit('t1', item, patch);
        const total = (got: Awaited<ReturnType<typeof read>>) => got.currencyResults[0].result?.totalInterest;

        it('kaydın gününde başlayan ikinci alacak varken sınırın içindeki artış yazılır ve seçim yapılmamış kalemle aynı tutarla hesaplanır', async () => {
          await expect(write(late(13.5, { interestChoice: saved() }), [sameDay, recorded], { interestRate: 20 })).resolves.toBeUndefined();
          const items = [late(20, { interestChoice: saved() }), sameDay, recorded];
          const got = await read(items);
          expect(total(got)).toBeGreaterThan(0);
          expect(total(got)).toBe(total(await read([late(20), sameDay, recorded])));
          expect(codes(got)).not.toContain('CONTRACT_RATE_OVER_MANDATORY_LIMIT');
          expect(await choices(items)).toMatchObject({ kind: null, reason: expect.stringContaining('sınırlarını aşmıyor') });
        });

        it.each([['sınır oranı', saved(), 40, 'AKDI'], ['yazılı oran', saved({ chosen: 'YAZILI_ORAN', rateKind: 'TEMERRUT', maxRatePercent: 40 }), 50, 'TEMERRUT']])('%s seçilmiş kalemde artış sınırı aşarsa hesap yeni seçim ister; o seçim yapılabilir ve hesabı açar', async (_ad, interestChoice, percent, rateKind) => {
          const item = late(percent, { interestChoice });
          const stopped = await read([item, sameDay, recorded]);
          expect(stopped.currencyResults[0]).toMatchObject({ result: null, skippedReason: 'INTEREST_UNRESOLVED' });
          expect(stopped.diagnostics.perCurrency.map((d) => d.message).join()).toContain('yeniden seçim yapın');
          const patch = await service({ items: [item, sameDay, recorded], caseRow: FILING }).derivePatch('t1', 'u1', item, { interestChoice: { ...REASON, chosen: 'YAZILI_ORAN', bothMerchants: true, rateKind, contractRatePercent: percent } });
          expect(total(await read([{ ...item, ...patch }, sameDay, recorded]))).toBe(total(await read([late(percent), sameDay, recorded])));
        });

        it.each([20, 45])('kaydın sahibi hiç belli değilken %%%s hesaplanır ve sınırın ölçülemediği hem hesapta hem karşılaştırmada yazar', async (percent) => {
          await expect(write(late(13.5, { interestChoice: saved() }), [otherDay, recorded], { interestRate: percent })).resolves.toBeUndefined();
          const items = [late(percent, { interestChoice: saved() }), otherDay, recorded];
          const got = await read(items);
          expect(total(got)).toBeGreaterThan(0);
          expect(total(got)).toBe(total(await read([late(percent), otherDay, recorded])));
          expect(notChecked(got)).toContain('ölçülemedi');
          expect(await choices(items)).toMatchObject({ kind: null, reason: expect.stringContaining('ölçülemedi') });
        });

        it('ölçü günü belliyse kapsanmayan artış yine yeni seçim ister', async () => {
          const got = await read([late(20, { interestChoice: saved() }), recorded]);
          expect(got.currencyResults[0]).toMatchObject({ result: null, skippedReason: 'INTEREST_UNRESOLVED' });
          expect(await choices([late(20, { interestChoice: saved() }), recorded])).toMatchObject({ kind: 'TBK_SINIR' });
        });

        it('ticari iş değilse hesap, asıl alacakta yazılabilen çıkışları söyler', async () => {
          const item = late(20, { interestChoice: saved({ bothMerchants: false }) });
          for (const other of [sameDay, otherDay]) {
            const text = (await read([item, other, recorded])).diagnostics.perCurrency.map((d) => d.message).join();
            const reason = (await choices([item, other, recorded])).reason;
            expect(text).toContain('Oranı seçimde denetlenen orana indirin');
            for (const message of [text, reason]) {
              expect(message).toContain('faizin gerçekten başladığı günü yazın');
              expect(message).not.toContain('düzenleme gün');
            }
            await expect(write(item, [other, recorded], { interestRate: 13.5 })).resolves.toBeUndefined();
            expect((await read([{ ...item, interestRate: 13.5 }, other, recorded])).currencyResults[0].result).not.toBeNull();
          }
        });

        it('ticari iş değil ve sahibi belirsizken başlangıç, yazılı oranın sınırı aştığı güne alınamaz; hesap yeni seçim önermez', async () => {
          const interestChoice = saved({ bothMerchants: false, maxRatePercent: 36 });
          const moved = { interestStartDate: day('2024-05-15'), interestStartDateProvenance: 'CONTRACTUAL_DUE_DATE' };
          await expect(write(late(36, { interestChoice }), [otherDay, recorded], moved)).rejects.toMatchObject({ response: { code: 'EMREDICI_SINIR_ASILAMAZ' } });
          const got = await read([late(36, { interestChoice, ...moved }), otherDay, { ...recorded, interestEndDate: day('2024-05-01') }]);
          const text = got.diagnostics.perCurrency.map((d) => d.message).join();
          expect(got.currencyResults[0].result).toBeNull();
          expect(text).toContain('Oranı en çok %13,5 yazın');
          expect(text).not.toContain('yeniden seçim yapın');
        });

        it('günü yazılabilen yan alacakta düzenleme günü çıkışı söylenir', async () => {
          const cost = late(20, { itemType: 'EXPENSE', interestChoice: saved({ bothMerchants: false }) });
          expect((await choices([cost, sameDay, recorded])).reason).toContain('kalemin gününü');
        });
      });

      it('U-MALI-4: başka alacağın faizi kayıttan önce başlamışsa kayıt bu alacağın olabilir; sınırın ölçülemediği söylenir', async () => {
        const early = principal('s0', 1_111.43, '2024-01-10', {});
        for (const row of [recorded, { ...recorded, interestStartDate: null }]) {
          const items = [late(20), early, row];
          const got = await read(items);
          expect(notChecked(got)).toContain('Sözleşme oranının üst sınırı (TBK m.88 ve m.120) ölçülemedi');
          expect(got.currencyResults[0].result).not.toBeNull();
          expect(await choices(items)).toMatchObject({ kind: null, reason: expect.stringContaining('ölçülemedi') });
          // Düzenleme günü yazılınca ölçülür
          expect(notChecked(await read([late(20, { issueDate: day(FROM_FILING) }), early, row]))).toBeUndefined();
        }
        // Başlangıcı kendisi erken yazılı alacağın ölçü günü bellidir
        expect(notChecked(await read([own(20, { interestStartDate: day('2024-01-10') }), principal('s3', 1_111.43, FROM_FILING, { interestStartDateProvenance: 'ENFORCEMENT_PROCEEDING_DATE' }), recorded]))).toBeUndefined();
      });

      it('kaydın başladığı günde faizi başlayan başka alacak varsa takip gününden başlayan alacağın ölçü günü değişmez', async () => {
        const first = principal('s0', 1_111.43, START, {});
        const got = await read([late(60), first, recorded]);
        expect(limitText(got)).toContain('01.06.2025 günündeki kanuni orana (%24)');
        expect(notChecked(got)).toBeUndefined();
      });
    });
  });
});

describe('S23-A: ölçü günü belirsizken yeni seçim, önceki seçimde denetlenen oranı aşamaz', () => {
  const FILING = { caseDate: day('2027-01-15') };
  // İşlemiş faiz %24 kanuni oranlı günde başlamış; alacağın kendi başlangıcındaki sentetik oran %29,40
  const rates = [rate('k1', '2024-06-01', '2026-12-31', 24), rate('k2', '2027-01-01', null, 29.4)];
  const recorded = feri('i1', 'INTEREST', 50_111.43, { interestStartDate: day('2026-10-01'), interestEndDate: day('2027-01-15') });
  const second = principal('s2', 100.43, '2026-10-01', {});
  const base = (extra: Record<string, unknown> = {}): Record<string, unknown> =>
    principal('s1', 177_777.43, '2027-01-15', { interestTypeCode: 'CONTRACTUAL', interestRate: 100, interestStartDateProvenance: 'ENFORCEMENT_PROCEEDING_DATE', ...extra });
  const of = (items: Array<Record<string, unknown>>, own = rates) => service({ items, rates: own, caseRow: FILING } as never);
  const body = { ...REASON, chosen: 'SINIR_ORANI', bothMerchants: false, rateKind: 'TEMERRUT' };
  const pick = (items: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}, own = rates) =>
    of(items, own).derivePatch('t1', 'u1', items[0], { interestChoice: { ...body, ...extra } });
  const offered = async (items: Array<Record<string, unknown>>, own = rates, stated = {}) => of(items, own).alternatives('t1', 's1', '2027-07-15', stated);
  const firstChoice = async (extra: Record<string, unknown> = {}, item = base()) => ({ ...item, ...(await pick([item, recorded], extra)) });
  const refused = { response: { code: 'EMREDICI_SINIR_ASILAMAZ', message: expect.stringContaining('ölçüleme') } };
  const schedule = (akdi: number, temerrut: number) => [['AKDI', '2026-10-01', '2026-12-31', akdi], ['TEMERRUT', '2027-01-01', null, temerrut]]
    .map(([kind, validFrom, validTo, annualRatePercent]) => ({ kind, currency: 'TRY', validFrom, validTo, annualRatePercent, sourceReference: 'Sentetik m.7' }));

  it('aşan oran ne sunulur ne doğrudan istekle kabul edilir; elle yazma da aynı gerekçeyle reddedilir', async () => {
    const first = await firstChoice();
    expect(first).toMatchObject({ interestRate: 48, interestChoice: { measuredOn: '2026-10-01', legalRatePercent: 24, contractRatePercent: 100 } });
    const items = [first, second, recorded];
    for (const stated of [{}, { contractRatePercent: 100 }, { contractRatePercent: 58.8 }]) {
      expect(await offered(items, rates, stated)).toMatchObject({ kind: null, alternatives: [], reason: expect.stringContaining('01.10.2026 gününde başlayan') });
      for (const chosen of ['SINIR_ORANI', 'YAZILI_ORAN']) for (const bothMerchants of [false, true]) for (const rateKind of ['AKDI', 'TEMERRUT']) {
        await expect(pick(items, { ...stated, chosen, bothMerchants, rateKind })).rejects.toMatchObject(refused);
      }
    }
    await expect(of(items).assertMandatoryLimit('t1', first, { interestRate: 58.8 })).rejects.toMatchObject(refused);
    // Kalemdeki oran ve hesap değişmez
    expect((await balance({ items, rates, caseRow: FILING } as never, '2027-07-15')).currencyResults[0].result).not.toBeNull();
  });

  it('ölçü günü yazılıp belirsizlik kalkınca seçim o günün sınırıyla açılır; asıl oran kayıttadır', async () => {
    const first = await firstChoice();
    const dated = [{ ...first, issueDate: day('2027-01-15') }, second, recorded];
    expect((await offered(dated)).alternatives.map((row) => [row.code, row.rateKind, row.ratePercent])).toEqual([
      ['YAZILI_ORAN', null, 100], ['SINIR_ORANI', 'AKDI', 44.1], ['SINIR_ORANI', 'TEMERRUT', 58.8], ['KAYITLI_ORAN', null, 48],
    ]);
    expect(await pick(dated)).toMatchObject({ interestRate: 58.8, interestChoice: { measuredOn: '2027-01-15', legalRatePercent: 29.4, contractRatePercent: 100 } });
    expect(await pick(dated, { chosen: 'KAYITLI_ORAN' })).toMatchObject({ interestChoice: { chosen: 'KAYITLI_ORAN', maxRatePercent: 48, contractRatePercent: 100 } });
    const early = [{ ...first, issueDate: day('2026-10-01') }, second, recorded];
    expect((await offered(early)).alternatives.map((row) => row.ratePercent)).toEqual([100, 36, 48]);
  });

  it('ölçü belirsizken daha dar sınır yine seçilir; oran türü değiştirilerek denetlenen sınır gevşetilemez', async () => {
    const narrower = [rates[0], rate('k2', '2027-01-01', null, 20)];
    const first = await firstChoice();
    const items = [first, second, recorded];
    const got = await offered(items, narrower);
    expect(got.alternatives.map((row) => [row.code, row.rateKind, row.ratePercent])).toEqual([['SINIR_ORANI', 'AKDI', 30], ['SINIR_ORANI', 'TEMERRUT', 40], ['KAYITLI_ORAN', null, 48]]);
    expect(got.difference).not.toBeNull();
    const lowered = await pick(items, {}, narrower);
    expect(lowered).toMatchObject({ interestRate: 40, interestChoice: { contractRatePercent: 100, compared: [{ code: 'SINIR_ORANI' }, { code: 'KAYITLI_ORAN' }] } });
    await expect(pick(items, { chosen: 'YAZILI_ORAN' }, narrower)).rejects.toMatchObject(refused);
    // Ticari iş beyanına geçip sonraki seçimde sınırdan kurtulma yolu da ölçü kesinleşene kadar kapalıdır
    for (const chosen of ['KAYITLI_ORAN', 'SINIR_ORANI']) await expect(pick(items, { chosen, bothMerchants: true }, narrower)).rejects.toMatchObject(refused);
    expect(await pick([{ ...first, issueDate: day('2027-01-15') }, second, recorded], { chosen: 'YAZILI_ORAN', bothMerchants: true }, narrower)).toMatchObject({ interestRate: 100 });

    // Akdi faiz diye denetlenen %36, temerrüt faizi denerek %48'e; temerrüt diye denetlenen %48, akdi faiz sayılarak kanuni oran %32'ye çıkarılamaz
    const akdi = [await firstChoice({ rateKind: 'AKDI' }), second, recorded];
    expect(akdi[0]).toMatchObject({ interestRate: 36 });
    const middle = [rates[0], rate('k2', '2027-01-01', null, 23)];
    expect((await offered(akdi, middle)).alternatives.map((row) => row.ratePercent)).toEqual([34.5, 36]);
    await expect(pick(akdi, { rateKind: 'TEMERRUT' }, middle)).rejects.toMatchObject(refused);
    const wider = [rates[0], rate('k2', '2027-01-01', null, 31)];
    await expect(pick(items, { chosen: 'KAYITLI_ORAN', rateKind: 'AKDI' }, wider)).rejects.toMatchObject(refused);
  });

  it('ret, kalemin günü zaten doğruysa onu değiştirmeyi önermez ve o durumda işleyen yolu söyler', async () => {
    const keepDay = 'Faizin gerçekten başladığı gün kalemde zaten yazılıysa o günü değiştirmeyin';
    const first = await firstChoice({}, base({ interestStartDateProvenance: 'CONTRACTUAL_DUE_DATE' }));
    const items = [first, second, recorded];
    const open = `${keepDay}: kalem kayıtlı oranla hesaplanmaya devam eder ve oran düşürülebilir`;
    expect((await offered(items)).reason).toContain(open);
    for (const chosen of ['YAZILI_ORAN', 'KAYITLI_ORAN', 'SINIR_ORANI']) await expect(pick(items, { chosen, bothMerchants: true })).rejects.toThrow(open);
    expect((await balance({ items, rates, caseRow: FILING } as never, '2027-07-15')).currencyResults[0].result).not.toBeNull();
    await expect(of(items).assertMandatoryLimit('t1', first, { interestRate: 40 })).resolves.toBeUndefined();
    await expect(of(items).assertMandatoryLimit('t1', first, { interestRate: 58.8 })).rejects.toThrow(`${keepDay}; bu oran sınır ölçülmeden yazılamaz`);

    // Daha dar sınırda hesap durmuştur; yol, sunulan düşük oranı beyanı değiştirmeden seçmektir
    const narrower = [rates[0], rate('k2', '2027-01-01', null, 20)];
    for (const chosen of ['KAYITLI_ORAN', 'SINIR_ORANI']) {
      await expect(pick(items, { chosen, bothMerchants: true }, narrower)).rejects.toThrow(`${keepDay}; sunulan daha düşük oran, beyan değiştirilmeden seçilebilir`);
    }
    expect(await pick(items, {}, narrower)).toMatchObject({ interestRate: 40 });
  });

  it('çizelgede de denetlenen satır sınırları aşılamaz', async () => {
    const item = base({ interestRate: null, interestRateSchedule: schedule(100, 100) });
    const first = await firstChoice({ rateKind: undefined }, item);
    expect((first as any).interestRateSchedule.map((row: any) => row.annualRatePercent)).toEqual([36, 48]);
    const items = [first, second, recorded];
    expect((await offered(items)).alternatives.map((row) => row.ratePercent)).toEqual([]);
    for (const chosen of ['SINIR_ORANI', 'YAZILI_ORAN']) await expect(pick(items, { chosen, rateKind: undefined })).rejects.toMatchObject(refused);
    const dated = [{ ...first, issueDate: day('2027-01-15') }, second, recorded];
    const reopened: any = await pick(dated, { rateKind: undefined });
    expect(reopened.interestRateSchedule.map((row: any) => row.annualRatePercent)).toEqual([44.1, 58.8]);
  });

  it('iki tarafın ticari işi beyan edilmişse belirsizlik seçimi daraltmaz', async () => {
    const items = [await firstChoice({ bothMerchants: true }), second, recorded];
    expect((await offered(items)).alternatives.map((row) => row.ratePercent)).toEqual([100, 44.1, 58.8, 48]);
    expect(await pick(items, { bothMerchants: true })).toMatchObject({ interestRate: 58.8 });
    expect(await pick(items, { bothMerchants: true, chosen: 'YAZILI_ORAN' })).toMatchObject({ interestRate: 100 });
  });

  describe('denetlenen sınır başka tür seçimle ve kalemin sonraki satırlarıyla kaybolmaz', () => {
    const terms = { ...TERMS, basis: 'FATURA', basisDate: '2026-09-01', sourceReference: 'Sentetik fatura 7' };
    type Row = Record<string, unknown>;
    /** Adımları sırayla dener: yazım denetiminden geçen adım kaleme işlenir, geçmeyen adımın ret kodu döner. */
    const walk = async (start: Row, others: Row[], steps: Row[]) => {
      let item = start;
      const log: string[] = [];
      for (const step of steps) {
        const run = of([item, ...others]);
        try {
          const patch = 'interestChoice' in step ? await run.derivePatch('t1', 'u1', item, step) : step;
          if (!('interestChoice' in step)) await run.assertMandatoryLimit('t1', item, patch);
          item = { ...item, ...patch };
          log.push('YAZILDI');
        } catch (error) {
          log.push((error as { response?: { code?: string } }).response?.code ?? String(error));
        }
      }
      return { item, log };
    };
    const computed = async (items: Row[]) => balance({ items, rates, caseRow: FILING } as never, '2027-07-15');
    const toTtk = { interestTypeCode: 'TTK_1530', interestRate: null, ttk1530Terms: terms };
    const choose = (chosen: string) => ({ interestChoice: { ...REASON, chosen } });
    const back = (interestRate: number, extra: Row = {}) => ({ interestTypeCode: 'CONTRACTUAL', interestRate, ttk1530Terms: null, ...extra });
    const refusal = 'EMREDICI_SINIR_ASILAMAZ';

    it.each([['kesin', [recorded]], ['belirsiz', [second, recorded]]])('ölçü %s: TTK 1530 seçimine geçip dönen kalemde aşan oran yazılamaz, yazılmışsa işletilmez; sınırdaki oran yazılır', async (_ad, others) => {
      const first = await firstChoice();
      for (const detour of [[choose('AVANS')], [choose('TTK_1530')], [choose('AVANS'), choose('TTK_1530')]]) {
        const { item, log } = await walk(first, others, [toTtk, ...detour, back(100), back(58.8), back(48)]);
        expect(log).toEqual(['YAZILDI', ...detour.map(() => 'YAZILDI'), refusal, refusal, 'YAZILDI']);
        expect(item).toMatchObject({ interestRate: 48, interestChoice: { kind: 'TTK1530_AVANS', limitChoice: { kind: 'TBK_SINIR', bothMerchants: false, maxRatePercent: 48, contractRatePercent: 100 } } });
        expect((await computed([item, ...others])).currencyResults[0].result).not.toBeNull();
        const over = await computed([{ ...item, interestRate: 100 }, ...others]);
        expect(over.currencyResults[0]).toMatchObject({ result: null, skippedReason: 'INTEREST_UNRESOLVED' });
        expect(codes(over)).toContain('CONTRACT_RATE_OVER_MANDATORY_LIMIT');
      }
    });

    it('ölçü belirsizken TTK 1530 dolambacından sonra ticari iş beyanına da geçilemez; ölçü kesinken sözleşmenin asıl oranı yine sunulur', async () => {
      const first = await firstChoice();
      const detour = [toTtk, choose('AVANS'), back(48)];
      const unclear = await walk(first, [second, recorded], [...detour, { interestChoice: { ...body, chosen: 'KAYITLI_ORAN', bothMerchants: true } }, { interestChoice: body }]);
      expect(unclear.log).toEqual(['YAZILDI', 'YAZILDI', 'YAZILDI', refusal, refusal]);
      const { item } = await walk(first, [recorded], detour);
      expect(await offered([item, recorded])).toMatchObject({ kind: 'TBK_SINIR', contractRateUnknown: false, alternatives: [{ code: 'YAZILI_ORAN', ratePercent: 100 }, { ratePercent: 36 }, { ratePercent: 48 }] });
    });

    it('ticari iş beyanlı ya da hiç sınır seçimi yapılmamış kalemde TTK 1530 seçiminden dönüş bugünkü gibi yalnız uyarı verir', async () => {
      for (const start of [await firstChoice({ bothMerchants: true }), base()]) {
        const { item, log } = await walk(start, [recorded], [toTtk, choose('AVANS'), back(100)]);
        expect(log).toEqual(['YAZILDI', 'YAZILDI', 'YAZILDI']);
        expect((item.interestChoice as Row).limitChoice).toBeNull();
        const got = await computed([item, recorded]);
        expect(got.currencyResults[0].result).not.toBeNull();
        expect(codes(got)).toContain('CONTRACT_RATE_ABOVE_LIMIT');
      }
    });

    it('önceki sınır seçimini taşıyıp taşımadığı bilinmeyen eski TTK 1530 kaydında aşan oran, sınır seçimi yapılana kadar işletilmez', async () => {
      const { item } = await walk(base(), [recorded], [toTtk, choose('AVANS'), back(100)]);
      const { limitChoice: _unwritten, ...old } = item.interestChoice as Row;
      const legacy = { ...item, interestChoice: old };
      const stopped = await computed([legacy, recorded]);
      expect(stopped.currencyResults[0]).toMatchObject({ result: null, skippedReason: 'INTEREST_UNRESOLVED' });
      expect(stopped.diagnostics.perCurrency.map((d) => d.message).join()).toContain('"Faiz karşılaştırması" ile');
      expect((await computed([{ ...legacy, interestRate: 30 }, recorded])).currencyResults[0].result).not.toBeNull();
      for (const pickBody of [body, { ...body, chosen: 'YAZILI_ORAN', bothMerchants: true }]) {
        const opened = await walk(legacy, [recorded], [{ interestChoice: pickBody }]);
        expect([opened.log, (await computed([opened.item, recorded])).currencyResults[0].result === null]).toEqual([['YAZILDI'], false]);
      }
      // Bilinmeyen kayıt yeniden TTK seçimiyle "önceki seçim yok"a dönüşmez
      const again = await walk(legacy, [recorded], [toTtk, choose('AVANS')]);
      expect('limitChoice' in (again.item.interestChoice as Row)).toBe(false);
    });

    it('çizelgede kanuni ya da avans türüne geçilip satır yükseltilemez; dönüşte de denetlenen satır sınırı aşılmaz', async () => {
      const first = await firstChoice({ rateKind: undefined }, base({ interestRate: null, interestRateSchedule: schedule(100, 100) }));
      for (const others of [[second, recorded], [recorded]]) {
        for (const interestTypeCode of ['LEGAL_3095', 'COMMERCIAL_AVANS_3095_2_2', null]) {
          const { item, log } = await walk(first, others, [
            { interestTypeCode, interestRate: null, interestRateSchedule: schedule(48, 48) },
            { interestTypeCode, interestRate: null },
            { interestRateSchedule: schedule(48, 48) },
            { interestTypeCode: 'CONTRACTUAL', interestRate: 48, interestRateSchedule: schedule(44.1, 58.8) },
            { interestTypeCode: 'CONTRACTUAL', interestRate: 48, interestRateSchedule: schedule(36, 48) },
          ]);
          expect(log).toEqual([refusal, 'YAZILDI', refusal, refusal, 'YAZILDI']);
          expect((item.interestRateSchedule as Row[]).map((row) => row.annualRatePercent)).toEqual([36, 48]);
          expect((await computed([item, ...others])).currencyResults[0].result).not.toBeNull();
        }
      }
    });

    it('satırlar başka yoldan yükseltilmiş olsa da hesap seçim kaydındaki sınırla durur', async () => {
      const first = await firstChoice({ rateKind: undefined }, base({ interestRate: null, interestRateSchedule: schedule(100, 100) }));
      const raised: Array<[string, Row[]]> = [['CONTRACTUAL', schedule(44.1, 58.8)], ['CONTRACTUAL', schedule(44.1, 48)], ['LEGAL_3095', [{ ...schedule(48, 48)[0], validTo: '2027-03-31' }]]];
      for (const [interestTypeCode, interestRateSchedule] of raised) {
        const got = await computed([{ ...first, interestTypeCode, interestRateSchedule }, second, recorded]);
        expect([interestTypeCode, got.currencyResults[0].result]).toEqual([interestTypeCode, null]);
        expect(codes(got)).toContain('CONTRACT_RATE_OVER_MANDATORY_LIMIT');
      }
      // Oran düşürülüp yeniden denetlenen sınıra çıkarılabilir
      expect((await walk(first, [second, recorded], [{ interestRateSchedule: schedule(20, 30) }, { interestRateSchedule: schedule(44.1, 48) }, { interestRateSchedule: schedule(36, 48) }])).log).toEqual(['YAZILDI', refusal, 'YAZILDI']);
    });

    describe('sözleşme faizi dışındaki türde yalnız gerçekten işleyen akdi satır ölçülür', () => {
      const avans = (percent: number) => rate('av', '2024-01-01', null, percent, 'COMMERCIAL_AVANS_3095_2_2');
      const older = rate('k0', '2006-01-01', '2024-05-31', 9);
      const open = [{ ...schedule(36, 48)[0], validTo: null }];
      /** İşlemiş faiz kaydı %9 kanuni oranlı güne çekilir; sınır %13,5 / %18'e iner. */
      const earlier = { ...recorded, interestStartDate: day('2024-05-01') };
      const read = (item: Row, own: typeof rates, others: Row[] = [earlier]) => balance({ items: [item, ...others], rates: own, caseRow: FILING } as never, '2027-07-15');

      it.each([
        ['temerrüt satırı varken akdi satır işlemez', 'LEGAL_3095', schedule(36, 48), 0, false],
        ['akdi dönem faizin başlangıcından önce bitmiş', 'LEGAL_3095', schedule(36, 48).slice(0, 1), 0, false],
        ['akdi dönem faiz işlerken sürüyor', 'LEGAL_3095', [{ ...schedule(36, 48)[0], validTo: '2027-03-31' }], 0, true],
        ['bitişi açık akdi satır seçilen türün oranından yüksek (3095 m.2/3)', 'LEGAL_3095', open, 0, true],
        ['bitişi açık akdi satır seçilen türün oranından düşük', 'COMMERCIAL_AVANS_3095_2_2', open, 40, false],
        ['bitişi açık akdi satır avans oranından yüksek', 'COMMERCIAL_AVANS_3095_2_2', open, 30, true],
      ])('%s', async (_ad, interestTypeCode, interestRateSchedule, avansRate, stops) => {
        const first = await firstChoice({ rateKind: undefined }, base({ interestRate: null, interestRateSchedule: schedule(100, 100) }));
        const got = await read({ ...first, interestTypeCode, interestRate: null, interestRateSchedule }, [older, ...rates, avans(avansRate || 1)]);
        expect([got.currencyResults[0].result === null, codes(got).includes('CONTRACT_RATE_OVER_MANDATORY_LIMIT')]).toEqual([stops, stops]);
      });

      it('gün değişikliği ve kanuni / avans türüne geçiş, satırlar değişmiyorsa yazılır; satır yazımı ve sözleşme faizine dönüş yine denetlenir', async () => {
        const first = await firstChoice({ rateKind: undefined }, base({ interestRate: null, interestRateSchedule: schedule(100, 100) }));
        const own = [older, ...rates];
        const tries = async (item: Row, patch: Row) => of([item, earlier], own).assertMandatoryLimit('t1', item, patch).then(() => 'YAZILDI', (error) => error.response?.code ?? String(error));
        for (const interestTypeCode of ['LEGAL_3095', 'COMMERCIAL_AVANS_3095_2_2']) {
          const moved = { ...first, interestTypeCode, interestRate: null };
          expect([
            await tries(first, { interestTypeCode }), await tries(first, { interestTypeCode, interestRateSchedule: schedule(36, 48) }),
            await tries(moved, { interestStartDate: '2024-05-01' }), await tries(moved, { interestRateSchedule: schedule(13.5, 18) }),
          ]).toEqual(['YAZILDI', 'YAZILDI', 'YAZILDI', 'YAZILDI']);
          const longer = [{ ...schedule(36, 48)[0], validTo: '2027-01-10' }, schedule(36, 48)[1]];
          expect([
            await tries(moved, { interestRateSchedule: schedule(36.01, 48) }), await tries(moved, { interestRateSchedule: schedule(36, 48.01) }), await tries(moved, { interestRateSchedule: longer }),
            await tries(moved, { interestRateSchedule: schedule(36, 48).slice(0, 1) }), await tries(moved, { interestTypeCode: 'CONTRACTUAL', interestRate: 48 }), await tries(first, { interestStartDate: '2024-05-01' }),
          ]).toEqual(Array(6).fill(refusal));
        }
      });

      it('tek temerrüt oranı seçilmişken yazılan akdi satırın reddi ve durdurması akdi sınırı söyler', async () => {
        const first = await firstChoice();
        const row = { interestTypeCode: 'LEGAL_3095', interestRate: null, interestRateSchedule: [{ ...schedule(44, 0)[0], validTo: null }] };
        const text = 'denetlenen orandan (akdi faizde en çok %36) yüksek';
        await expect(of([first, second, recorded]).assertMandatoryLimit('t1', first, row)).rejects.toThrow(text);
        const got = await computed([{ ...first, ...row }, second, recorded]);
        expect(got.diagnostics.perCurrency.map((d) => d.message).join()).toContain(text);
        await expect(of([first, second, recorded]).assertMandatoryLimit('t1', first, { interestRate: 58.8 })).rejects.toThrow('denetlenen orandan (%48) yüksek');
        // Aynı oran akdi faiz denerek yeniden seçilirse de aşılan sınır söylenir
        const narrower = [rates[0], rate('k2', '2027-01-01', null, 20)];
        await expect(pick([first, second, recorded], { chosen: 'KAYITLI_ORAN', rateKind: 'AKDI' }, narrower)).rejects.toThrow('akdi faiz sınırını (%36) aşıyor');
      });
    });

    it('satır dökümü yazılmamış eski çizelge seçiminde sınır, kayıttaki kanuni oranla; o da yoksa en dar okumayla ölçülür', async () => {
      const first: Row = await firstChoice({ rateKind: undefined }, base({ interestRate: null, interestRateSchedule: schedule(100, 100) }));
      const { appliedRateSchedule: _rows, ...measured } = first.interestChoice as Row;
      const { measuredOn: _day, legalRatePercent: _legal, ...oldest } = measured;
      for (const interestChoice of [measured, oldest]) {
        const { log } = await walk({ ...first, interestChoice }, [second, recorded], [{ interestRateSchedule: schedule(44.1, 58.8) }, { interestRateSchedule: schedule(44.1, 48) }, { interestRateSchedule: schedule(36, 48) }]);
        expect(log).toEqual([refusal, refusal, 'YAZILDI']);
        expect((await computed([{ ...first, interestChoice, interestRateSchedule: schedule(44.1, 58.8) }, second, recorded])).currencyResults[0].result).toBeNull();
      }
    });

    it.each([['kesin', [recorded]], ['belirsiz', [second, recorded]]])('ölçü %s: oranı, türü, çizelgeyi ve beyanı yazan adımların bütün birli, ikili ve üçlü dizilerinde işleyen oran denetlenen sınırı aşmaz', async (measure, others) => {
      const mixed = [{ ...schedule(100, 100)[0], validTo: null }];
      const contractual = { interestTypeCode: 'CONTRACTUAL', ttk1530Terms: null };
      const steps: Row[] = [
        toTtk, choose('AVANS'), choose('TTK_1530'),
        { ...contractual, interestRate: 100 }, { ...contractual, interestRate: 58.8 }, { ...contractual, interestRate: 30 }, { interestTypeCode: 'COMMERCIAL_FIXED', interestRate: 48, interestRateSchedule: null },
        { interestTypeCode: 'LEGAL_3095', interestRate: null }, { interestTypeCode: null, interestRate: null },
        { interestRateSchedule: schedule(44.1, 58.8) }, { interestRateSchedule: schedule(48, 48) }, { interestRateSchedule: schedule(20, 48) }, { interestRateSchedule: mixed }, { interestRateSchedule: null, interestRate: 48 },
        ...[body, { ...body, rateKind: 'AKDI' }, { ...body, chosen: 'KAYITLI_ORAN' }, { ...body, chosen: 'KALEMDEKI_ORAN' }, { ...body, contractRatePercent: 58.8, chosen: 'YAZILI_ORAN' }].map((interestChoice) => ({ interestChoice })),
        // Ölçü kesinken ticari iş beyanı gerekçeli yeni seçimle değiştirilebilir; belirsizken bu yol da kapalıdır
        ...(measure === 'belirsiz' ? [{ interestChoice: { ...body, chosen: 'KAYITLI_ORAN', bothMerchants: true } }, { interestChoice: { ...body, chosen: 'KALEMDEKI_ORAN', bothMerchants: true } }] : []),
      ];
      const LIMIT = { AKDI: 0.36, TEMERRUT: 0.48 };
      const seen = new Set<string>();
      const over: string[] = [];
      const visit = async (item: Row, path: number[]): Promise<void> => {
        const { interestChoice, ...rest } = item;
        const { decidedAt: _at, ...choice } = interestChoice as Row;
        const key = JSON.stringify([path.length, rest, choice]);
        if (seen.has(key)) return;
        seen.add(key);
        const segments = (await computed([item, ...others])).currencyResults[0].result?.segments ?? [];
        for (const row of segments) {
          if (row.claimBucketId === 's1' && !['TTK_1530', 'COMMERCIAL_AVANS_3095_2_2'].includes(String(item.interestTypeCode)) && row.rate > LIMIT[row.rateKind ?? 'TEMERRUT'] + 1e-9) over.push(`${path.join('>')}: ${row.rate}`);
        }
        if (path.length === 3) return;
        for (const [i, step] of steps.entries()) {
          const { item: next, log } = await walk(item, others, [step]);
          if (log[0] === 'YAZILDI') await visit(next, [...path, i]);
        }
      };
      await visit(await firstChoice(), []);
      await visit(await firstChoice({ rateKind: 'AKDI' }), []);
      await visit(await firstChoice({ rateKind: undefined }, base({ interestRate: null, interestRateSchedule: schedule(100, 100) })), []);
      expect(seen.size).toBeGreaterThan(200);
      expect(over).toEqual([]);
    }, 60_000);

    it('para birimi değiştirilip yüksek oran yazıldıktan sonra Türk Lirasına dönülemez', async () => {
      const { item, log } = await walk(await firstChoice(), [second, recorded], [{ currency: 'USD', interestRate: 100 }, { currency: 'TRY' }]);
      expect([log, item.currency]).toEqual([['YAZILDI', refusal], 'USD']);
    });
  });

  it('asıl oran bilinmiyorsa karşılaştırma yapılamayan her hâlde bu söylenir; "ikinci hesap yok" denmez', async () => {
    const first: Record<string, unknown> = await firstChoice();
    const { contractRatePercent: _unwritten, ...old } = first.interestChoice as Record<string, unknown>;
    const noLegal = [rate('k2', '2027-07-01', null, 29.4)];
    const unknownCases: Array<[Record<string, unknown>, typeof rates]> = [
      [{ ...first, interestChoice: old }, rates], [{ ...first, interestRate: 30 }, rates], [{ ...first, interestRate: 30 }, noLegal], [{ ...first, interestRate: 60 }, rates],
    ];
    for (const [item, own] of unknownCases) {
      const got = await offered([item, second, recorded], own);
      expect(got).toMatchObject({ kind: null, contractRateUnknown: true, contractRateInput: null });
      expect(got.reason).not.toContain('ikinci hesap yok');
    }
    // Ölçü kesinse bilinmeyen oran yine bildirilebilir
    const open = await offered([{ ...first, interestRate: 30 }, recorded]);
    expect(open).toMatchObject({ kind: null, contractRateUnknown: true, contractRateInput: 'ORAN', reason: expect.stringContaining('asıl oran bilinmediğinden') });
    expect(await offered([first, second, recorded])).toMatchObject({ contractRateUnknown: false });
  });
});
