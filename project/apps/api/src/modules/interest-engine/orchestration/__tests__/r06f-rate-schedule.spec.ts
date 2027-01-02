/**
 * R06 faiz MOTOR — alacağa bağlı, kaynağı yazılı oran çizelgesi; döviz oranı (K-21, karar 11); TBK / TTK uyarıları (K-26).
 * Elle hesap: 1.000 anapara, %36,5 → günde 1,00; %18,25 → günde 0,50. Dosyalar sentetiktir.
 */
import { convertPayment } from '../../calc-prep/claim-rate-records';
import { balance, day, feri, payment, principal, rate } from './r06f-balance.fixture';

const SOURCE = 'Sentetik sözleşme m.4';
const row = (kind: string, validFrom: string, validTo: string | null, annualRatePercent: number, currency = 'TRY') =>
  ({ kind, currency, validFrom, validTo, annualRatePercent, sourceReference: kind === 'DOVIZ_BANKA' ? 'Sentetik banka yazısı 1' : SOURCE });
const contract = (rows: unknown[], extra: Record<string, unknown> = {}) =>
  principal('p1', 1000, '2025-01-01', { interestTypeCode: 'CONTRACTUAL', interestRate: 36.5, interestRateSchedule: rows, ...extra });
const legal = (percent: number) => rate('l', '2024-01-01', null, percent);
const segments = (raw: Awaited<ReturnType<typeof balance>>) =>
  raw.currencyResults[0].result!.segments.map((s) => [s.periodStart, s.periodEnd, s.days, s.rate, s.segmentInterest, s.rateKind, s.rateSource]);
const codes = (raw: Awaited<ReturnType<typeof balance>>) => raw.currencyResults[0].result!.policyWarnings.map((w) => w.code);

describe('sözleşme oran çizelgesi: akdi ve temerrüt ayrı', () => {
  it('dönemli temerrüt oranı: her dönem kendi oranı ve kaynağıyla', async () => {
    const raw = await balance({ items: [contract([row('TEMERRUT', '2025-01-01', '2025-01-10', 36.5), row('TEMERRUT', '2025-01-11', null, 18.25)])] }, '2025-01-21');
    expect(segments(raw)).toEqual([
      ['2025-01-01', '2025-01-11', 10, 0.365, 10, 'TEMERRUT', `Temerrüt faizi: ${SOURCE}`],
      ['2025-01-11', '2025-01-21', 10, 0.1825, 5, 'TEMERRUT', `Temerrüt faizi: ${SOURCE}`],
    ]);
  });

  it('temerrüt yazılıysa akdi oran kullanılmaz; yazılı değilse akdi oran işler', async () => {
    const both = await balance({ items: [contract([row('AKDI', '2024-01-01', null, 18.25), row('TEMERRUT', '2025-01-01', null, 36.5)])] }, '2025-01-11');
    expect(both.currencyResults[0].result!.totalInterest).toBe(10);
    const onlyContract = await balance({ items: [contract([row('AKDI', '2024-01-01', null, 18.25)])] }, '2025-01-11');
    expect(segments(onlyContract)).toEqual([['2025-01-01', '2025-01-11', 10, 0.1825, 5, 'AKDI', `Akdi faiz: ${SOURCE}`]]);
  });

  it('çizelge günü kapsamıyorsa kalemin eski tek oranına düşülmez, hesap durur', async () => {
    const raw = await balance({ items: [contract([row('TEMERRUT', '2025-01-01', '2025-01-05', 36.5)])] }, '2025-01-21');
    expect(raw.currencyResults[0]).toMatchObject({ result: null, skippedReason: 'INTEREST_UNRESOLVED' });
  });

  it('3095 m.2/3: yazılı akdi oran yasal orandan yüksekse temerrüt ondan az olmaz ve uyarı kaydedilir; yazılı değilse uygulanmaz', async () => {
    const item = (extra = {}) => principal('p1', 1000, '2025-01-01', extra);
    const withRow = await balance({ items: [item({ interestRateSchedule: [row('AKDI', '2024-01-01', null, 36.5)] })], rates: [legal(18.25)] }, '2025-01-11');
    expect(withRow.currencyResults[0].result!.totalInterest).toBe(10);
    expect(withRow.currencyResults[0].result!.segments[0].warnings!.join()).toContain('3095 sayılı Kanun m.2/3');
    const without = await balance({ items: [item()], rates: [legal(18.25)] }, '2025-01-11');
    expect(without.currencyResults[0].result!.totalInterest).toBe(5);
  });

  it('çizelge yazılıysa tek oran alanı aranmaz (asıl alacak ve fer\'i)', async () => {
    const rows = [row('TEMERRUT', '2025-01-01', null, 36.5)];
    const fee = feri('v1', 'ATTORNEY_FEE', 1000, { interestAccrualStatus: 'ACCRUES', interestTypeCode: 'CONTRACTUAL', interestRate: null,
      interestStartDate: day('2025-01-01'), interestStartDateProvenance: 'JUDGMENT_DATE', interestRateSchedule: rows });
    const raw = await balance({ items: [contract(rows, { interestRate: null }), fee] }, '2025-01-11');
    expect(raw.currencyResults[0].result).toMatchObject({ totalInterest: 20, totalDue: 2020 });
    const none = await balance({ items: [contract([], { interestRate: null, interestRateSchedule: null })] }, '2025-01-11');
    expect(none.diagnostics.assembler.map((d) => d.code)).toContain('FIXED_RATE_REQUIRED');
  });

  it('bozuk çizelge sessizce atlanmaz', async () => {
    await expect(balance({ items: [contract([{ ...row('AKDI', '2025-01-01', null, 10), sourceReference: '' }])] }, '2025-01-11')).rejects.toThrow('Yazılı kaynak');
    await expect(balance({ items: [contract([row('AKDI', '2025-01-01', null, 10), row('AKDI', '2025-02-01', null, 12)])] }, '2025-01-11')).rejects.toThrow('çakışıyor');
  });
});

describe('oran boşluğu kapanmış borcu durdurmaz', () => {
  const run = (paid: number) => balance({
    items: [principal('p1', 1000, '2025-01-01')], payments: [payment('o1', '2025-01-11', paid)], rates: [rate('l', '2024-01-01', '2025-01-31', 36.5)],
  }, '2025-03-01');

  it('oransız günden önce tamamen ödenmiş alacak: bakiye sıfır, dönem dökümü ödeme gününde biter', async () => {
    const raw = await run(1010);
    expect(raw.currencyResults[0].result).toMatchObject({ totalInterest: 10, totalDue: 0 });
    expect(segments(raw)).toEqual([['2025-01-01', '2025-01-11', 10, 0.365, 10, undefined, expect.any(String)]]);
  });

  it('faizi yarım kuruşun altında kalan ama ödenmemiş fer\'i kapanmış sayılmaz: hesap durur', async () => {
    const raw = await balance({
      items: [principal('p1', 1000, '2025-01-10'), feri('v1', 'ATTORNEY_FEE', 10, { interestAccrualStatus: 'ACCRUES', interestTypeCode: 'LEGAL_3095',
        interestStartDate: day('2025-01-10'), interestStartDateProvenance: 'JUDGMENT_DATE', issueDate: day('2025-01-12') })],
      payments: [payment('o1', '2025-01-10', 1000)], rates: [rate('l', '2024-01-01', '2025-01-10', 9)],
    }, '2025-03-01');
    expect(raw.currencyResults[0]).toMatchObject({ result: null, skippedReason: 'INTEREST_UNRESOLVED' });
  });

  it('bir kuruş kalmışsa hesap durur', async () => {
    expect((await run(1009.99)).currencyResults[0]).toMatchObject({ result: null, skippedReason: 'INTEREST_UNRESOLVED' });
  });
});

describe('döviz: TL oranı ve kaynaksız oran uygulanmaz', () => {
  const usd = (extra: Record<string, unknown>) => principal('u1', 1000, '2025-01-01', { currency: 'USD', ...extra });
  const bank = [row('DOVIZ_BANKA', '2025-01-01', '2025-12-31', 3.65, 'USD')];

  it.each([
    ['yasal faiz', { interestTypeCode: 'LEGAL_3095' }, 'RATE_CURRENCY_UNSUPPORTED'],
    ['kaynaksız sözleşme oranı', { interestTypeCode: 'CONTRACTUAL', interestRate: 10 }],
    ['tablodaki mevduat oranı (3095 m.4/a için kaynak sayılmaz)', { interestTypeCode: 'MEVDUAT_USD_KAMU' }, 'UNSUPPORTED_INTEREST_TYPE', 'Banka yazısındaki oran alacağa bağlanmadan hesap yapılmaz'],
    ['sözleşme türünde yalnız banka yazısı', { interestTypeCode: 'CONTRACTUAL', interestRate: 10, interestRateSchedule: bank }],
  ])('%s: tutar yok, açık neden var', async (_name, extra, code = 'FOREIGN_RATE_SOURCE_MISSING', message = 'yazılı kaynağı kayıtlı değil') => {
    const raw = await balance({ items: [usd(extra)], rates: [legal(36.5), rate('m', '2024-01-01', null, 5, 'MEVDUAT_USD_KAMU', 'USD')] }, '2025-01-11');
    expect(raw.currencyResults).toEqual([expect.objectContaining({ currency: 'USD', result: null, skippedReason: 'INTEREST_UNRESOLVED' })]);
    expect(raw.diagnostics.perCurrency).toContainEqual(expect.objectContaining({ code, message: expect.stringContaining(message) }));
  });

  it('mevduat türü seçilen fer\'i de asıl alacakla aynı nedenle durur', async () => {
    const raw = await balance({
      items: [principal('p1', 1000, '2025-01-01'), feri('v1', 'ATTORNEY_FEE', 100, {
        interestAccrualStatus: 'ACCRUES', interestTypeCode: 'MEVDUAT_TL_KAMU', interestStartDate: day('2025-01-01'), interestStartDateProvenance: 'JUDGMENT_DATE', issueDate: day('2025-01-01'),
      })],
      rates: [legal(36.5), rate('m', '2024-01-01', null, 5, 'MEVDUAT_TL_KAMU')],
    }, '2025-01-11');
    expect(raw.currencyResults[0]).toMatchObject({ result: null, skippedReason: 'INTEREST_UNRESOLVED', grossPrincipal: 1000 });
    expect(raw.unsimulatedPrincipals).toMatchObject([{ claimItemId: 'v1', reasonCode: 'UNSUPPORTED_INTEREST_TYPE' }]);
    expect(raw.diagnostics.perCurrency).toContainEqual(expect.objectContaining({ code: 'UNSUPPORTED_INTEREST_TYPE', message: expect.stringContaining('hesaplanmıyor') }));
  });

  it('banka yazısındaki oranla hesaplanır; yazının bittiği günden sonrası için durur', async () => {
    const item = usd({ interestTypeCode: 'MEVDUAT_USD_KAMU', interestRateSchedule: bank });
    const ok = await balance({ items: [item] }, '2025-01-11');
    expect(segments(ok)).toEqual([['2025-01-01', '2025-01-11', 10, 0.0365, 1, undefined, 'Banka yazısı: Sentetik banka yazısı 1']]);
    expect((await balance({ items: [item] }, '2026-01-02')).currencyResults[0].result).toBeNull();
  });

  it('dönem ortasında değişen banka oranı uyarı verir; yıldönümünde değişen vermez', async () => {
    const run = (second: string, before: string) => balance({
      items: [usd({ interestTypeCode: 'MEVDUAT_USD_KAMU', interestRateSchedule: [row('DOVIZ_BANKA', '2025-01-01', before, 3.65, 'USD'), row('DOVIZ_BANKA', second, '2026-12-31', 7.3, 'USD')] })],
    }, '2026-02-01');
    expect(codes(await run('2025-07-01', '2025-06-30'))).toContain('BANK_RATE_CHANGED_MID_YEAR');
    expect(codes(await run('2026-01-01', '2025-12-31'))).not.toContain('BANK_RATE_CHANGED_MID_YEAR');
  });

  it('TL ödeme: kuru kayıtlı değilse bakiye durur; kayıtlıysa ödeme günü kuruyla çevrilip mahsup edilir', async () => {
    const base = { interestTypeCode: 'MEVDUAT_USD_KAMU', interestRateSchedule: bank };
    const payments = [payment('t1', '2025-01-11', 10_000)];
    const stopped = await balance({ items: [usd(base)], payments }, '2025-01-21');
    expect(stopped.currencyResults.every((r) => r.result === null)).toBe(true);
    expect(stopped.unsimulatedPrincipals).toMatchObject([{ claimItemId: 'u1', reasonCode: 'PAYMENT_CONVERSION_REQUIRED', accruedInterest: null }]);
    expect(stopped.diagnostics.perCurrency).toContainEqual(expect.objectContaining({ currency: 'USD', code: 'PAYMENT_CONVERSION_REQUIRED' }));

    // 10.000 TL / 40 = 250 USD: 1 faiz + 249 anapara; kalan 751 × %3,65 × 10 / 365 = 0,75
    const conversion = { paymentId: 't1', paymentCurrency: 'TRY', rateDate: '2025-01-11', rate: 40, sourceReference: 'Sentetik kur bülteni' };
    const raw = await balance({ items: [usd({ ...base, paymentConversions: [conversion] })], payments }, '2025-01-21');
    expect(raw.currencyResults.map((r) => r.currency)).toEqual(['USD']);
    expect(raw.currencyResults[0].result).toMatchObject({ totalInterest: 1.75, totalDue: 751.75 });
    expect(raw.paymentsInScope).toEqual([expect.objectContaining({
      id: 't1', amount: 250, currency: 'USD', convertedFrom: { amount: 10_000, currency: 'TRY', rate: 40, rateDate: '2025-01-11', source: 'Sentetik kur bülteni' },
    })]);
    expect(codes(raw)).toContain('PAYMENT_CONVERTED');
  });

  describe('kur yazılı ödeme önce kendi para birimindeki masrafı kapatır', () => {
    const conversion = { paymentId: 't1', paymentCurrency: 'TRY', rateDate: '2025-01-11', rate: 40, sourceReference: 'Sentetik kur bülteni' };
    const claim = (extra = {}) => usd({ interestTypeCode: 'MEVDUAT_USD_KAMU', interestRateSchedule: bank, paymentConversions: [conversion], ...extra });
    const cost = (extra: Record<string, unknown> = { issueDate: day('2025-01-01') }) => feri('m1', 'EXPENSE', 300, extra);
    const of = (raw: Awaited<ReturnType<typeof balance>>, currency: string) => raw.currencyResults.find((r) => r.currency === currency)!;

    it('ödeme masrafa yetiyorsa çevrilmez', async () => {
      const raw = await balance({ items: [claim(), cost()], payments: [payment('t1', '2025-01-11', 300)] }, '2025-01-21');
      expect(of(raw, 'TRY').result!.totalDue).toBe(0);
      expect(of(raw, 'USD').result).toMatchObject({ totalInterest: 2, totalDue: 1002 });
      expect(raw.paymentsInScope).toEqual([{ id: 't1', date: '2025-01-11', amount: 300, currency: 'TRY' }]);
    });

    it('yalnız artan çevrilir: 10.300 TL → 300 TL masraf + 10.000 / 40 = 250 USD', async () => {
      const raw = await balance({ items: [claim(), cost()], payments: [payment('t1', '2025-01-11', 10_300)] }, '2025-01-21');
      expect(of(raw, 'TRY').result!.totalDue).toBe(0);
      expect(of(raw, 'USD').result).toMatchObject({ totalInterest: 1.75, totalDue: 751.75 });
      expect(raw.paymentsInScope).toHaveLength(2);
      expect(raw.paymentsInScope).toEqual(expect.arrayContaining([
        { id: 't1', date: '2025-01-11', amount: 300, currency: 'TRY' },
        expect.objectContaining({ id: 't1', amount: 250, currency: 'USD', convertedFrom: expect.objectContaining({ amount: 10_000, currency: 'TRY', rate: 40 }) }),
      ]));
      expect(of(raw, 'USD').result!.policyWarnings.find((w) => w.code === 'PAYMENT_CONVERTED')!.message).toContain('300 TRY');
    });

    it('masraf bir kez kapanır; ikinci ödeme bütünüyle çevrilir', async () => {
      const second = { ...conversion, paymentId: 't2', rateDate: '2025-01-12' };
      const raw = await balance({ items: [claim({ paymentConversions: [second, conversion] }), cost()], payments: [payment('t2', '2025-01-12', 4000), payment('t1', '2025-01-11', 300)] }, '2025-01-21');
      expect(raw.paymentsInScope!.map((x) => [x.id, x.currency, x.amount])).toEqual([['t1', 'TRY', 300], ['t2', 'USD', 100]]);
    });

    it('ödemeden sonra doğan masraf pay almaz; günü bilinmeyen masraf varsa iki para biriminde de durur', async () => {
      const later = await balance({ items: [claim(), cost({ issueDate: day('2025-01-15') })], payments: [payment('t1', '2025-01-11', 10_000)] }, '2025-01-21');
      expect(of(later, 'TRY').result!.totalDue).toBe(300);
      expect(of(later, 'USD').result!.totalDue).toBe(751.75);
      const unknown = await balance({ items: [claim(), cost({ createdAt: day('2025-01-15') })], payments: [payment('t1', '2025-01-11', 10_000)] }, '2025-01-21');
      expect(unknown.currencyResults.map((r) => r.result)).toEqual([null, null]);
      expect(unknown.diagnostics.perCurrency.filter((d) => d.code === 'FEE_DAY_MISSING').map((d) => d.currency).sort()).toEqual(['TRY', 'USD']);
    });
  });

  it('kur çevrimi yarım kuruşta yukarı yuvarlar: 14,44 × 41,375 = 597,455 → 597,46', () => {
    const run = (amount: number, currency: 'TRY' | 'USD', exchange: number) =>
      convertPayment({ id: 'o', date: '2025-01-11', amount, currency } as never, { paymentId: 'o', paymentCurrency: currency, rateDate: '2025-01-11', rate: exchange, sourceReference: 'Sentetik' }, currency === 'TRY' ? 'USD' : 'TRY')!.payment.amount;
    expect(run(14.44, 'USD', 41.375)).toBe(597.46);
    expect(run(10_000, 'TRY', 40)).toBe(250);
    expect(run(0.25, 'TRY', 50)).toBe(0.01);
  });

  it('ödemeden sonraki kur günü kullanılmaz', async () => {
    const conversion = { paymentId: 't1', paymentCurrency: 'TRY', rateDate: '2025-01-12', rate: 40, sourceReference: 'Sentetik kur bülteni' };
    const raw = await balance({ items: [usd({ interestTypeCode: 'MEVDUAT_USD_KAMU', interestRateSchedule: bank, paymentConversions: [conversion] })], payments: [payment('t1', '2025-01-11', 10_000)] }, '2025-01-21');
    expect(raw.currencyResults.find((r) => r.currency === 'USD')!.result).toBeNull();
  });
});

describe('K-26: oran uyarıları tutarı değiştirmez', () => {
  it('akdi oran 1,5 katı, temerrüt 2 katı aşarsa ayrı ayrı uyarır; oran düşürülmez', async () => {
    const run = (rows: unknown[]) => balance({ items: [contract(rows, { issueDate: new Date('2024-06-01T00:00:00Z') })], rates: [legal(9)] }, '2025-01-11');
    const above = await run([row('AKDI', '2024-01-01', null, 14), row('TEMERRUT', '2024-01-01', null, 36.5)]);
    expect(above.currencyResults[0].result!.totalInterest).toBe(10);
    const texts = above.currencyResults[0].result!.policyWarnings.filter((w) => w.code === 'CONTRACT_RATE_ABOVE_LIMIT').map((w) => w.message);
    expect(texts).toEqual([expect.stringContaining('m.88 sınırını (%13,5)'), expect.stringContaining('m.120 sınırını (%18)')]);
    expect(texts[0]).toContain('01.06.2024');
    expect(codes(await run([row('AKDI', '2024-01-01', null, 13.5), row('TEMERRUT', '2024-01-01', null, 18)]))).toEqual([]);
  });

  it('karşılaştırılacak kanuni oran yoksa sessiz kalmaz', async () => {
    const raw = await balance({ items: [contract([row('AKDI', '2024-01-01', null, 14)])], rates: [rate('l', '2025-06-01', null, 9)] }, '2025-01-11');
    expect(codes(raw)).toEqual(['CONTRACT_RATE_LIMIT_NOT_CHECKED']);
  });

  it('TTK 1530: niteliği doğrulama uyarısı her zaman; avansın altına düştüğü ilk gün ayrıca', async () => {
    const run = (avans: number) => balance({
      items: [principal('p1', 1000, '2025-01-01', { interestTypeCode: 'TTK_1530', ttk1530Terms: { commercialEnterprises: true, creditorPerformed: true, subject: 'HIZMET', basis: 'ODEME_SURESI', basisDate: '2024-12-31', termCountedFrom: '2024-12-01', sourceReference: 'Sentetik sözleşme m.3' } })],
      rates: [rate('t', '2024-01-01', null, 36.5, 'TTK_1530'), rate('a1', '2024-01-01', '2025-01-05', 30, 'COMMERCIAL_AVANS_3095_2_2'), rate('a2', '2025-01-06', null, avans, 'COMMERCIAL_AVANS_3095_2_2')],
    }, '2025-01-11');
    const lower = await run(40);
    expect(lower.currencyResults[0].result!.totalInterest).toBe(10);
    expect(codes(lower)).toEqual(['TTK_1530_NATURE_UNCONFIRMED', 'TTK_1530_BELOW_AVANS']);
    expect(lower.currencyResults[0].result!.policyWarnings[1].message).toContain('06.01.2025');
    expect(codes(await run(30))).toEqual(['TTK_1530_NATURE_UNCONFIRMED']);
  });
});
