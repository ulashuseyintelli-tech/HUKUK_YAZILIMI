import { SummaryEngineService } from '../summary-engine.service';

const item = (itemType: string, amount: number, collectedAmount = 0) => ({ id: itemType, itemType, label: itemType, amount, originalAmount: amount, demandedAmount: amount, collectedAmount, status: 'ACTIVE' });
const engineRow = {
  currency: 'TRY', grossPrincipal: 1000,
  result: {
    totalInterest: 33, preEnforcementInterest: 11, postEnforcementInterest: 22, segments: [], interestType: 'LEGAL_3095',
    allocations: [{ claimBucketId: 'k', allocations: [{ category: 'INTEREST', amountAllocated: 7 }] }],
    finalDebtStates: [{ claimId: 'k', currency: 'TRY', principal: 1000, accruedInterest: 26 }],
  },
};
async function service(currencyResults: unknown[] | null, extraItems: unknown[] = []) {
  const prisma = { case: { findFirst: jest.fn(async () => ({ currency: 'TRY', claimItems: [item('PRINCIPAL', 1000, 7), ...extraItems], ledgerEntries: [] })) }, collection: { findMany: jest.fn(async () => []) } }; // mahsup edilmiş tahsilat yok: ayrım doğrulanmış sayılır
  const balance = currencyResults && { computeCaseBalance: jest.fn(async () => ({ asOfDate: '2026-12-28', currencyResults, feeProjection: { groups: [] }, diagnostics: { fatal: [], perCurrency: [], assembler: [] } })) };
  const summary = new SummaryEngineService(prisma as never, {} as never, undefined, (balance ?? undefined) as never);
  await summary.onModuleInit();
  return { summary, balance };
}
const lines = (r: { sections: Array<{ lines: Array<{ key: string; amount: number | null }> }> }) => Object.fromEntries(r.sections.flatMap((s) => s.lines.map((l) => [l.key, l.amount])));

describe('özet motoru: faiz, toplam ve kalan borç hesap motorundan', () => {
  it('motor çalışıyorsa satırlar ve toplamlar motorun sonucudur', async () => {
    const { summary, balance } = await service([engineRow]);
    const r = await summary.calculateSummary('t', 'c', new Date('2026-12-28'));
    expect(balance!.computeCaseBalance).toHaveBeenCalledWith('t', 'c', '2026-12-28');
    expect(r.totals).toMatchObject({ takipTutari: 1011, takipSonrasiFaiz: 22, toplamBorc: 1033, sonBorc: 1026, toplamTahsilat: 7 });
    expect(lines(r)).toMatchObject({ pre_interest_line: 11, takip_tutari_line: 1011, post_filing_interest_line: 22, total_gross_debt_line: 1033, final_balance_line: 1026 });
    expect(r.unavailableReason).toBeUndefined();
  });

  it.each([
    ['motor durdu', [{ currency: 'TRY', result: null, skippedReason: 'INTEREST_UNRESOLVED', grossPrincipal: 1000 }]],
    ['hesap servisi yok', null],
  ])('%s: tutar boş, neden dolu; asıl alacak eksi tahsilat yazılmaz', async (_ad, rows) => {
    const { summary } = await service(rows);
    const r = await summary.calculateSummary('t', 'c', new Date('2026-12-28'));
    expect(r.totals).toMatchObject({ takipTutari: null, takipSonrasiFaiz: null, toplamBorc: null, sonBorc: null });
    expect(lines(r)).toMatchObject({ principal_line: 1000, pre_interest_line: null, takip_tutari_line: null, total_gross_debt_line: null, final_balance_line: null });
    expect(r.alternativeScenarios.length).toBeGreaterThan(0);
    expect(r.alternativeScenarios.every((s) => s.amount === null)).toBe(true);
    expect(r.unavailableReason).toMatch(/faiz/i);
  });

  it('öteki para birimindeki kalem dosya parasına katılmaz; ayrı bildirilir, bölüm toplamı kalan borçtur', async () => {
    const usd = { ...engineRow, currency: 'USD', result: { ...engineRow.result, finalDebtStates: [{ claimId: 'u', currency: 'USD', principal: 1000, accruedInterest: 26 }] } };
    const { summary } = await service([engineRow, usd], [{ ...item('PRINCIPAL', 777.43), id: 'u', currency: 'USD' }]);
    const r = await summary.calculateSummary('t', 'c', new Date('2026-12-28'));
    expect(lines(r)).toMatchObject({ principal_line: 1000, takip_tutari_line: 1011 });
    expect(r.otherCurrencies).toEqual([expect.objectContaining({ currency: 'USD', remainingDebt: 1026 })]);
    expect(r.sections.find((s) => s.key === 'toplam')!.sectionTotal).toBe(1026);
  });

  it('gölge karşılaştırmanın okuduğu eski özet değişmez ve motora sormaz', async () => {
    const { summary, balance } = await service([engineRow]);
    const r = await summary.calculateStoredSummary('t', 'c', new Date('2026-12-28'));
    expect(r.totals).toMatchObject({ takipTutari: 1000, takipSonrasiFaiz: 0, toplamBorc: 1000, sonBorc: 993 });
    expect(balance!.computeCaseBalance).not.toHaveBeenCalled();
  });
});
