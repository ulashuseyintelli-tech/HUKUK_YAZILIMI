/** K-05 / K-24: masraf ve fer'iler bakiyede, mahsupta ve — yalnız kendi dayanağıyla — faizde ayrı kalemdir. */
import { balance, balanceService, day, feri, payment, principal, rate } from './r06f-balance.fixture';
import { toCaseBalanceDisplay } from '../case-balance-display';
import { buildCaseBalanceSnapshotReadiness } from '../case-balance-snapshot-readiness';

const cost = (id: string, amount: number, date: string) => feri(id, 'EXPENSE', amount, { issueDate: day(date) });
const fee = (extra: Record<string, unknown> = {}) =>
  feri('v1', 'ATTORNEY_FEE', 2000, { issueDate: day('2025-01-01'), description: 'İlam vekâlet ücreti', ...extra });
const accrues = { interestAccrualStatus: 'ACCRUES', interestTypeCode: 'LEGAL_3095', interestStartDate: day('2025-01-11'), interestStartDateProvenance: 'JUDGMENT_DATE' };
const only = (result: Awaited<ReturnType<typeof balance>>) => result.currencyResults[0].result!;

it('MT-5: günü hesap gününden sonra olan kalem borçta kalır ama söylenir', async () => {
  const items = [principal('p1', 10000, '2025-01-01'), cost('m1', 700, '2025-06-01'), cost('m2', 50, '2025-01-05')];
  const result = await balance({ items }, '2025-01-11');
  const warnings = result.diagnostics.perCurrency.filter((d) => d.code === 'FEE_DAY_AFTER_AS_OF');
  expect(warnings).toHaveLength(1);
  expect(warnings[0].message).toContain('01.06.2025');
  expect(only(result).totalDue).toBe(10850);
  expect(only(result).policyWarnings!.map((w) => w.message).join()).toContain('01.06.2025');
  expect(buildCaseBalanceSnapshotReadiness(result).blockers).toEqual([]);
});

describe('K-05: masraf ve fer\'i mahsuba girer', () => {
  it('ödeme önce masrafa, sonra fer\'iye, sonra faize, en son anaparaya gider; faiz kalan anaparadan işler', async () => {
    const result = only(await balance({
      items: [principal('p1', 10000, '2025-01-01'), cost('m1', 300, '2025-01-01'), fee()],
      payments: [payment('o1', '2025-01-11', 2900)],
    }, '2025-01-21'));
    // 10 gün × 10 TL = 100 faiz; 2.900 = 300 masraf + 2.000 fer'i + 100 faiz + 500 anapara; sonra 9.500 → 10 gün 95,00
    expect(result.allocations!.flatMap((s) => s.allocations.map((a) => [a.category, a.amountAllocated]))).toEqual([
      ['TEBLIGAT_MASRAFI', 300], ['VEKALET_UCRETI', 2000], ['INTEREST', 100], ['PRINCIPAL', 500],
    ]);
    expect(result).toMatchObject({ totalInterest: 195, totalDue: 9595 });
  });

  it('görünüm: kalan toplam masrafı bir kez sayar; toplam borç ödemeden önceki tutardır', async () => {
    const asOf = '2025-01-21';
    const raw = await balanceService({
      items: [principal('p1', 10000, '2025-01-01'), cost('m1', 300, '2025-01-01')],
      payments: [payment('o1', '2025-01-11', 100)],
    }).computeCaseBalance('t1', 'c1', asOf);
    const view = toCaseBalanceDisplay({ tenantId: 't1', caseId: 'c1', balance: raw });
    expect(view.totals).toMatchObject({ totalDebtAmount: 10500, totalPaidAmount: 100, outstandingAmount: 10400 });
    expect(view.currencies[0]).toMatchObject({ grossPrincipal: 10000, claimRemaining: 10200 });
  });

  it('ödemeden sonra doğan masraf o ödemeyle kapanmaz', async () => {
    const result = only(await balance({
      items: [principal('p1', 10000, '2025-01-01'), cost('m1', 300, '2025-01-15')],
      payments: [payment('o1', '2025-01-11', 100)],
    }, '2025-01-21'));
    expect(result.totalDue).toBe(10400);
    expect(result.allocations!.map((s) => s.allocations[0].category)).toEqual(['INTEREST']);
  });

  describe('masraf günü yazılmamışsa kayıt günü yerine geçmez', () => {
    const undated = (extra: Record<string, unknown> = {}) => feri('m1', 'EXPENSE', 500, { createdAt: day('2025-01-12'), description: 'Tebligat', ...extra });
    const run = (item: Record<string, unknown>, paidOn: string, asOf = '2026-01-11') =>
      balance({ items: [principal('p1', 10000, '2025-01-01'), item], payments: [payment('o1', paidOn, 500)] }, asOf);

    it('kayıttan önce ödeme varsa hesap durur ve gün istenir', async () => {
      const raw = await run(undated(), '2025-01-11');
      expect(raw.currencyResults).toEqual([expect.objectContaining({ result: null, skippedReason: 'INTEREST_UNRESOLVED', grossPrincipal: 10000, unsimulatedPrincipal: 0 })]);
      expect(raw.unsimulatedPrincipals).toMatchObject([{ claimItemId: 'm1', amount: 500, reasonCode: 'FEE_DAY_MISSING' }]);
      expect(raw.diagnostics.fatal.map((d) => d.code)).toContain('INTEREST_UNRESOLVED');
      expect(raw.diagnostics.perCurrency).toContainEqual(expect.objectContaining({ code: 'FEE_DAY_MISSING', message: expect.stringContaining('Tebligat') }));
    });

    it('günü yazılınca ödeme masrafa gider: 10.000 + 375 gün × 10 = 13.750', async () => {
      expect(only(await run(undated({ issueDate: day('2025-01-10') }), '2025-01-11')).totalDue).toBe(13750);
      expect(only(await run(undated({ dueDate: day('2025-01-10') }), '2025-01-11')).totalDue).toBe(13750);
    });

    it('ödeme kayıt gününde ya da sonraysa masraf o gün zaten vardır; hesap sürer', async () => {
      const result = only(await run(undated(), '2025-01-12', '2025-01-21'));
      expect(result.allocations!.map((s) => s.allocations[0].category)).toEqual(['TEBLIGAT_MASRAFI']);
    });

    it('kendi faizi ödemeden önce başlayan fer\'i o gün vardır; ödeme yoksa gün aranmaz', async () => {
      const item = undated({ ...accrues, interestStartDate: day('2025-01-05') });
      expect(only(await run(item, '2025-01-11', '2025-01-21')).allocations![0].allocations[0].category).toBe('TEBLIGAT_MASRAFI');
      expect(only(await balance({ items: [principal('p1', 10000, '2025-01-01'), undated()] }, '2025-01-21')).totalDue).toBe(10700);
    });
  });

  it('dövizli alacakta TL masraf ayrı satırdır; para birimleri toplanmaz', async () => {
    const raw = await balance({ items: [principal('p1', 1000, '2025-01-01', { currency: 'EUR', interestTypeCode: 'CONTRACTUAL', interestRate: 10,
      interestRateSchedule: [{ kind: 'AKDI', currency: 'EUR', validFrom: '2025-01-01', validTo: null, annualRatePercent: 10, sourceReference: 'Sentetik sözleşme m.4' }] }), cost('m1', 300, '2025-01-01')] }, '2025-01-21');
    const view = toCaseBalanceDisplay({ tenantId: 't1', caseId: 'c1', balance: raw });
    expect(raw.currencyResults.map((r) => [r.currency, r.grossPrincipal])).toEqual([['EUR', 1000], ['TRY', 0]]);
    expect(view.totals.outstandingAmount).toBeNull();
  });
});

describe('K-24: fer\'inin faizi kendi kaydından', () => {
  it('kendi türü ve başlangıcı yazılı fer\'i ayrı dönem satırıyla işler: 2.000 × 10 gün = 20,00', async () => {
    const result = only(await balance({ items: [principal('p1', 10000, '2025-01-01'), fee(accrues)] }, '2025-01-21'));
    expect(result.segments.map((s) => [s.claimBucketId, s.component ?? 'PRINCIPAL', s.periodStart, s.days, s.principal, s.segmentInterest])).toEqual([
      ['p1', 'PRINCIPAL', '2025-01-01', 20, 10000, 200], ['v1', 'ANCILLARY', '2025-01-11', 10, 2000, 20],
    ]);
    expect(result.totalInterest).toBe(220);
  });

  it('kendi oranı olan fer\'i asıl alacağın oranını almaz', async () => {
    const result = only(await balance({ items: [principal('p1', 10000, '2025-01-01'), fee({ ...accrues, interestTypeCode: 'CONTRACTUAL', interestRate: 73 })] }, '2025-01-21'));
    expect(result.segments.find((s) => s.claimBucketId === 'v1')).toMatchObject({ rate: 0.73, segmentInterest: 40 });
  });

  it.each([
    ['durum seçilmemiş', { interestAccrualStatus: 'UNKNOWN' }, 'faiz işleyip işlemeyeceği seçilmemiş'],
    ['başlangıç dayanağı yok', { ...accrues, interestStartDateProvenance: null }, 'başlangıcının dayanağı seçilmemiş'],
  ])('%s → tutar bakiyede, faiz yok, uyarı var', async (_ad, extra, neden) => {
    const raw = await balance({ items: [principal('p1', 10000, '2025-01-01'), fee(extra)] }, '2025-01-21');
    expect(only(raw)).toMatchObject({ totalInterest: 200, totalDue: 12200 });
    expect(only(raw).policyWarnings).toEqual([expect.objectContaining({ code: 'FEE_INTEREST_BASIS_MISSING', message: expect.stringContaining(neden) })]);
    expect(raw.diagnostics.perCurrency[0].message).toContain('İlam vekâlet ücreti: faiz dayanağı belirlenmedi');
  });

  it('açıkça faizsiz fer\'i uyarı vermez', async () => {
    const raw = await balance({ items: [principal('p1', 10000, '2025-01-01'), fee()] }, '2025-01-21');
    expect(only(raw).totalDue).toBe(12200);
    expect(only(raw).policyWarnings).toEqual([]);
  });

  it('fer\'inin oranı bulunamazsa o para biriminde hesap durur (fer\'i faizsiz sayılmaz)', async () => {
    const raw = await balance({ items: [principal('p1', 10000, '2025-01-01'), fee({ ...accrues, interestTypeCode: 'TTK_1530', ttk1530Terms: { commercialEnterprises: true, creditorPerformed: true, subject: 'MAL', basis: 'ODEME_SURESI', basisDate: '2024-12-31', sourceReference: 'Sentetik sözleşme m.3' } })], rates: [rate('l1', '2024-01-01', null, 36.5)] }, '2025-01-21');
    expect(raw.currencyResults[0]).toMatchObject({ result: null, skippedReason: 'INTEREST_UNRESOLVED', grossPrincipal: 10000, unsimulatedPrincipal: 0 });
  });
});
