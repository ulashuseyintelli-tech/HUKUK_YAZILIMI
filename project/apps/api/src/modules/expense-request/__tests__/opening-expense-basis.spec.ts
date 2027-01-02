import {
  buildOpeningExpenseNotCreatedOutcome,
  evaluateOpeningExpenseBasis,
  openingPrincipalGap,
  OpeningExpenseBasisNotCalculable,
} from '../opening-expense-basis';
import { readCasePrincipal } from '../case-principal';

/**
 * Açılış masraf seti — peşin harç matrahı TL olarak hesaplanabilir mi? (saf karar; hesap ve çevirme YOK)
 */
describe('evaluateOpeningExpenseBasis', () => {
  const notCalculable = (input: Parameters<typeof evaluateOpeningExpenseBasis>[0]): OpeningExpenseBasisNotCalculable => {
    const decision = evaluateOpeningExpenseBasis(input);
    if (decision.calculable) throw new Error('beklenen: hesaplanamaz');
    return decision;
  };

  it.each([
    ['dosya TRY, kalemler TRY', { caseCurrency: 'TRY', basisRecordCurrencies: ['TRY', 'TRY'] }],
    ['dosya TRY, kalem yok (matrah dosya anaparası)', { caseCurrency: 'TRY', basisRecordCurrencies: [] }],
    ['küçük harf / boşluklu kod', { caseCurrency: ' try ', basisRecordCurrencies: ['try'] }],
    ['boş para birimi: şema varsayılanı (TRY) ve dosya para birimi', { caseCurrency: null, basisRecordCurrencies: [undefined, ''] }],
  ])('%s → hesaplanabilir', (_title, input) => {
    expect(evaluateOpeningExpenseBasis(input)).toEqual({ calculable: true });
  });

  it.each(['USD', 'EUR', 'GBP', 'CHF'])('dosya %s, kalemler aynı para biriminde → hesaplanamaz; tutar, kur ya da toplam üretilmez', (currency) => {
    const decision = notCalculable({ caseCurrency: currency, basisRecordCurrencies: [currency] });

    expect(decision).toEqual({
      calculable: false,
      reasonCode: 'OPENING_EXPENSE_FX_BASIS_POLICY_MISSING',
      message: expect.stringContaining(`dosya para birimi ${currency}`),
      requiredInfo: ['Peşin harç tutarı (TL)'],
      notCalculableItems: [{ itemCode: 'PESIN_HARC', label: 'Peşin Harç' }],
      caseCurrency: currency,
      basisCurrencies: [currency],
      tariffCurrency: 'TRY',
    });
    // Mesaj neden + sonraki adımı söyler; kur ya da tutar ÖNERMEZ
    expect(decision.message).toContain('otomatik oluşturulmadı');
    expect(decision.message).toContain('sistemde tanımlı değildir');
    expect(decision.message).toContain('elle girilerek');
    expect(decision.message).not.toMatch(/\d/);
  });

  it('dövizli dosyada kalem yok (matrah dosya anaparası) → hesaplanamaz', () => {
    expect(notCalculable({ caseCurrency: 'USD', basisRecordCurrencies: [] })).toMatchObject({
      caseCurrency: 'USD',
      basisCurrencies: ['USD'],
    });
  });

  it('dosya TRY, anapara kalemi USD → hesaplanamaz; uyuşmazlık bildirilir', () => {
    const decision = notCalculable({ caseCurrency: 'TRY', basisRecordCurrencies: ['USD'] });

    expect(decision.basisCurrencies).toEqual(['TRY', 'USD']);
    expect(decision.message).toContain('dosya para birimi (TRY) ile anapara kalemlerinin para birimi (USD) uyuşmuyor');
  });

  it('dosya USD, anapara kalemi TRY damgalı (eski kayıt) → hesaplanamaz; kalem TRY diye TL dosya sayılmaz', () => {
    const decision = notCalculable({ caseCurrency: 'USD', basisRecordCurrencies: ['TRY'] });

    expect(decision.basisCurrencies).toEqual(['TRY', 'USD']);
    expect(decision.message).toContain('dosya para birimi (USD) ile anapara kalemlerinin para birimi (TRY) uyuşmuyor');
  });

  it('anapara kalemleri birden fazla para biriminde → hesaplanamaz; para birimleri sıralı ve tekil', () => {
    const decision = notCalculable({ caseCurrency: 'TRY', basisRecordCurrencies: ['USD', 'TRY', 'EUR', 'usd'] });

    expect(decision.basisCurrencies).toEqual(['EUR', 'TRY', 'USD']);
    expect(decision.message).toContain('anapara kalemleri birden fazla para biriminde (EUR, TRY, USD)');
  });
});

describe('readCasePrincipal + openingPrincipalGap — matrahın tek ölçüsü', () => {
  const due = (id: string, amount: number, type = 'PRINCIPAL', currency = 'TRY') => ({ id, type, amount, currency });
  const item = (amount: number, over: Record<string, unknown> = {}) => ({ id: `k-${amount}`, itemType: 'PRINCIPAL', amount, currency: 'TRY', status: 'ACTIVE', metadata: null, ...over }) as never;
  const bound = (sourceDueId: string) => ({ metadata: { dueSync: { sourceDueId } } });
  const read = (dues: ReturnType<typeof due>[], items: never[], principalAmount = 0) => readCasePrincipal({ id: 'case-1', principalAmount }, dues, items);

  it('bağlı kalem bir kez sayılır, bağlı olmayan kalem eklenir', () => {
    expect(read([due('d1', 500)], [item(777.43, bound('d1')), item(222.11)])).toMatchObject({ state: 'RECORDED', principal: 999.54 });
  });

  it('bağı olmayan borç satırı ile kalem: eşit tutar bir kez sayılır, farklı tutar çelişkidir ve biri seçilmez', () => {
    expect(read([due('d1', 777.43)], [item(777.43)])).toMatchObject({ state: 'RECORDED', principal: 777.43 });
    expect(read([due('d1', 777.43)], [item(222.11)])).toMatchObject({ state: 'CONFLICT', principal: 0 });
  });

  it('kart özeti yalnız hiç asıl alacak kaydı yokken okunur; iptal edilmiş kalem kart özetiyle dirilmez', () => {
    expect(read([], [], 1000)).toMatchObject({ state: 'RECORDED', principal: 1000 });
    expect(read([], [item(777.43)], 1000)).toMatchObject({ state: 'RECORDED', principal: 777.43 });
    expect(read([], [item(777.43, { status: 'CANCELLED' })], 1000)).toMatchObject({ state: 'EXCLUDED', principal: 0 });
  });

  it('matraha giren kayıtların para birimleri bildirilir; iptal edilmiş kaleminki girmez', () => {
    expect(read([], [item(5, { currency: 'USD' }), item(6, { currency: 'EUR' }), item(7, { currency: 'GBP', status: 'WAIVED' })]).currencies).toEqual(['USD', 'EUR']);
    expect(read([due('d1', 5)], [item(5, { currency: 'USD' })]).currencies).toEqual(['TRY', 'USD']);
  });

  it('asıl alacak türünde olmayan borçta matrah belirlenmemiştir; hiç borç yoksa asıl alacak kayıtlı değildir', () => {
    const undecided = read([due('d1', 777.43, 'NAFAKA')], []);
    expect(undecided).toMatchObject({ state: 'UNDECIDED', debtLabels: ['nafaka'] });
    expect(openingPrincipalGap(undecided, 'ILAMSIZ')).toMatchObject({ calculable: false, reasonCode: 'OPENING_EXPENSE_PRINCIPAL_BASIS_UNDECIDED' });
    expect(openingPrincipalGap(read([], []), 'ILAMSIZ')).toMatchObject({ reasonCode: 'OPENING_EXPENSE_PRINCIPAL_MISSING' });
  });

  it('peşin harç alınmayan ilamlı takipte hiçbir durum engel değildir; tahliyede yalnız çelişki engeldir', () => {
    const conflict = read([due('d1', 777.43)], [item(222.11)]);
    expect(openingPrincipalGap(conflict, 'ILAMLI')).toBeNull();
    expect(openingPrincipalGap(conflict, 'TAHLIYE')).toMatchObject({ reasonCode: 'OPENING_EXPENSE_PRINCIPAL_CONFLICT' });
    expect(openingPrincipalGap(read([], []), 'TAHLIYE')).toBeNull();
  });
});

describe('buildOpeningExpenseNotCreatedOutcome', () => {
  it('kararı açılış yanıtı sonucuna çevirir: tutar alanı yoktur; e-posta gönderilmedi bilgisi açıktır', () => {
    const decision = evaluateOpeningExpenseBasis({ caseCurrency: 'USD', basisRecordCurrencies: ['USD'] });
    if (decision.calculable) throw new Error('beklenen: hesaplanamaz');

    const outcome = buildOpeningExpenseNotCreatedOutcome(decision, true);

    expect(outcome).toEqual({
      status: 'NOT_CREATED',
      reasonCode: decision.reasonCode,
      message: decision.message,
      requiredInfo: decision.requiredInfo,
      notCalculableItems: decision.notCalculableItems,
      caseCurrency: 'USD',
      basisCurrencies: ['USD'],
      tariffCurrency: 'TRY',
      expenseEmailRequested: true,
      expenseEmailSent: false,
    });
    expect(Object.keys(outcome).some((key) => /amount|total|tutar|toplam/i.test(key))).toBe(false);
    expect(buildOpeningExpenseNotCreatedOutcome(decision, false).expenseEmailRequested).toBe(false);
  });
});
