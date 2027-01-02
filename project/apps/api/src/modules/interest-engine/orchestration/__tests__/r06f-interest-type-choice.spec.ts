/** K-09 / K-10: belirsiz faiz türü ne ticariye ne TTK 1530'a çevrilir; avukat seçene kadar hesap durur. */
import { casePrincipalInterest } from '../case-principal-interest';
import { toClaimItemInput } from '../claim-item-input';
import { balance, payment, principal, rate } from './r06f-balance.fixture';

const RATES = [rate('l1', '2024-01-01', null, 36.5), rate('a1', '2024-01-01', null, 73, 'COMMERCIAL_AVANS_3095_2_2'), rate('t1', '2024-01-01', null, 60, 'TTK_1530')];
const untyped = principal('p1', 1000, '2025-01-01', { interestTypeCode: null });
const run = (caseRow: Record<string, unknown>, items = [untyped]) => balance({ items, caseRow, rates: RATES }, '2025-01-31');
const codes = (result: Awaited<ReturnType<typeof run>>) => result.diagnostics.assembler.map((d) => d.code);

describe('K-09: kambiyo dosyasında seçilmemiş faiz türü', () => {
  it.each(['CHECK', 'BOND'])('%s dosyası, sistem varsayılanı YASAL → tutar üretilmez, seçim istenir', async (type) => {
    const result = await run({ type, metadata: { interestTypeSource: 'SYSTEM_DEFAULT' } });
    expect(result.currencyResults[0]?.result ?? null).toBeNull();
    expect(codes(result)).toContain('INTEREST_TYPE_CHOICE_REQUIRED');
  });

  it('takip belgesinin okuduğu yol da aynı yerde durur', () => {
    const [item] = casePrincipalInterest({ id: 'c1', type: 'CHECK', interestType: 'YASAL', metadata: null } as never, [toClaimItemInput(untyped as never, new Set())]);
    expect(item).toMatchObject({ kind: 'UNRESOLVED', reasonCode: 'INTEREST_TYPE_CHOICE_REQUIRED' });
  });

  it('tür açıkça seçilmişse olduğu gibi çalışır: YASAL 30 gün = 30,00; TİCARİ = 60,00', async () => {
    const legal = await run({ type: 'CHECK', interestType: 'YASAL', metadata: { interestTypeSource: 'REQUEST_EXPLICIT' } });
    expect(legal.currencyResults[0].result?.totalInterest).toBe(30);
    const commercial = await run({ type: 'CHECK', interestType: 'TICARI', metadata: null });
    expect(commercial.currencyResults[0].result?.totalInterest).toBe(60);
  });

  it('kalemin kendi türü seçilmişse dosyanın seçimi aranmaz', async () => {
    const result = await run({ type: 'CHECK', metadata: null }, [principal('p1', 1000, '2025-01-01')]);
    expect(result.currencyResults[0].result?.totalInterest).toBe(30);
  });

  it('genel takipte (fatura) onaylanmamış YASAL hesaplanır ama uyarı taşır', async () => {
    const result = await run({ type: 'GENERAL_EXECUTION', metadata: null });
    expect(result.currencyResults[0].result?.totalInterest).toBe(30);
    expect(codes(result)).toContain('CASE_INTEREST_TYPE_UNCONFIRMED');
  });
});

describe('K-10: "temerrüt" bir oran türü değildir', () => {
  it.each([
    ['dosya düzeyinde', { type: 'GENERAL_EXECUTION', interestType: 'TEMERRUT' }, [untyped]],
    ['kalem düzeyinde', { type: 'GENERAL_EXECUTION' }, [principal('p1', 1000, '2025-01-01', { interestTypeCode: null, interestType: 'TEMERRUT' })]],
  ])('%s TEMERRUT → TTK 1530 uygulanmaz, hesap durur', async (_ad, caseRow, items) => {
    const result = await run(caseRow, items);
    expect(result.currencyResults[0]?.result ?? null).toBeNull();
    expect(codes(result)).toContain('UNSUPPORTED_INTEREST_TYPE');
  });

  it('TTK 1530 açıkça seçilmişse kendi oranıyla çalışır; ödeme varken de', async () => {
    const result = await balance({ items: [principal('p1', 36500, '2025-01-01', { interestTypeCode: 'TTK_1530', ttk1530Terms: { commercialEnterprises: true, creditorPerformed: true, subject: 'MAL', basis: 'ODEME_SURESI', basisDate: '2024-12-31', sourceReference: 'Sentetik sözleşme m.3' } })], payments: [payment('o1', '2025-01-11', 600)], rates: RATES }, '2025-01-11');
    expect(result.currencyResults[0].result).toMatchObject({ totalInterest: 600, totalDue: 36500 });
  });
});
