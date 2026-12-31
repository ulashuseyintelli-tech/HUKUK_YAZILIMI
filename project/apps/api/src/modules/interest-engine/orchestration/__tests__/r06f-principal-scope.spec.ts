/** R06f K-03, K-04, K-32 — faizsiz asıl alacak, hesap gününden sonra başlayan faiz ve faiz bitişi bakiyede doğru işler. */
import { balance, interestFree, payment, principal, day } from './r06f-balance.fixture';

// %36,5 → 1.000 TL'ye günde 1,00 TL
describe('K-03 faizsiz asıl alacak', () => {
  it('karma dosya hesaplanır: faizsiz kalem bakiyede durur, faiz üretmez', async () => {
    const result = await balance({ items: [principal('a', 1_000, '2025-01-01'), interestFree('b', 500)] }, '2025-01-11');
    expect(result.diagnostics.fatal).toEqual([]);
    expect(result.currencyResults[0]).toMatchObject({ grossPrincipal: 1_500, result: { totalInterest: 10, totalDue: 1_510 } });
    expect(result.currencyResults[0].result?.segments.map((s) => s.claimBucketId)).toEqual(['a']);
  });

  it('yalnız faizsiz kalem: bakiye tutarın kendisidir, tür uydurulmaz', async () => {
    const result = await balance({ items: [interestFree('b', 500)], rates: [] }, '2025-01-11');
    expect(result.currencyResults[0].result).toMatchObject({ totalInterest: 0, totalDue: 500, interestType: 'NO_INTEREST', segments: [] });
  });

  it('mahsup: vadesi önce gelen borç önce kapanır; faizsiz olması sırasını değiştirmez (TBK 102)', async () => {
    const result = await balance(
      { items: [interestFree('b', 500, { dueDate: day('2023-01-01') }), principal('a', 1_000, '2025-01-01')], payments: [payment('p', '2025-01-11', 210)] },
      '2025-01-21',
    );
    // Vadesi 2023 olan faizsiz borca 210; ötekinin faizi 20 gün = 20
    expect(result.currencyResults[0].result?.finalDebtStates).toEqual(expect.arrayContaining([
      expect.objectContaining({ claimId: 'a', principal: 1_000, accruedInterest: 20 }),
      expect.objectContaining({ claimId: 'b', principal: 290, accruedInterest: 0 }),
    ]));
  });

  it('mahsup: vadesi yazılmamış faizsiz kalem sona kalır', async () => {
    const result = await balance({ items: [interestFree('b', 500), principal('a', 1_000, '2025-01-01')], payments: [payment('p', '2025-01-11', 210)] }, '2025-01-21');
    // 10 faiz + 200 anapara; kalan 800'e 10 gün = 8
    expect(result.currencyResults[0].result?.finalDebtStates).toEqual(expect.arrayContaining([
      expect.objectContaining({ claimId: 'a', principal: 800, accruedInterest: 8 }),
      expect.objectContaining({ claimId: 'b', principal: 500, accruedInterest: 0 }),
    ]));
  });

  it('denetimi eksik beyan sıfır faiz SAYILMAZ; hesap durur', async () => {
    const result = await balance({ items: [interestFree('b', 500, { noInterestReason: null })] }, '2025-01-11');
    expect(result.currencyResults[0]).toMatchObject({ result: null, skippedReason: 'INTEREST_UNRESOLVED' });
    expect(result.unsimulatedPrincipals).toEqual([expect.objectContaining({ claimItemId: 'b', reasonCode: 'NO_INTEREST_AUDIT_INCOMPLETE' })]);
  });
});

describe('K-04 faizi hesap gününden sonra başlayan alacak', () => {
  it('bir kalemin faizi başlamamışsa öteki kalemin faizi yine hesaplanır', async () => {
    const result = await balance({ items: [principal('a', 1_000, '2025-01-01'), principal('b', 2_000, '2025-03-01')] }, '2025-01-11');
    expect(result.currencyResults[0]).toMatchObject({ interestStartsAfterAsOf: 'SOME', result: { totalInterest: 10, totalDue: 3_010 } });
  });

  it('hiçbirinin faizi başlamamışsa bakiye anaparadır ve bu açıkça bildirilir', async () => {
    const result = await balance({ items: [principal('b', 2_000, '2025-03-01')] }, '2025-01-11');
    expect(result.currencyResults[0]).toMatchObject({
      interestStartsAfterAsOf: 'ALL', pendingInterestType: 'LEGAL_3095', result: { totalInterest: 0, totalDue: 2_000, interestType: 'LEGAL_3095' },
    });
  });

  it('faizi başlamamış kalemlerin türü farklıysa sonuç tek tür adı taşımaz', async () => {
    const run = (code: string) => balance({ items: [principal('p1', 1000, '2025-06-01'), principal('p2', 1000, '2025-06-01', { interestTypeCode: code })] }, '2025-01-11');
    expect((await run('COMMERCIAL_AVANS_3095_2_2')).currencyResults[0].result!.interestType).toBe('KARMA');
    expect((await run('LEGAL_3095')).currencyResults[0].result!.interestType).toBe('LEGAL_3095');
  });
  it('hesap günü başlayan faiz sıfır gündür', async () => {
    const result = await balance({ items: [principal('a', 1_000, '2025-01-11')] }, '2025-01-11');
    expect(result.currencyResults[0].result).toMatchObject({ totalInterest: 0, totalDue: 1_000 });
  });
});

describe('K-32 faiz bitiş günü', () => {
  it('bitiş günü faize dahil değildir ve sonrasında faiz işlemez', async () => {
    const result = await balance({ items: [principal('a', 1_000, '2025-01-01', { interestEndDate: day('2025-01-11') })] }, '2025-02-20');
    expect(result.currencyResults[0].result).toMatchObject({ totalInterest: 10, segments: [expect.objectContaining({ periodEnd: '2025-01-11', days: 10 })] });
  });

  it('bitişten sonraki ödeme anaparayı düşürür, yeni faiz doğurmaz', async () => {
    const result = await balance(
      { items: [principal('a', 1_000, '2025-01-01', { interestEndDate: day('2025-01-11') })], payments: [payment('p', '2025-02-01', 110)] },
      '2025-02-20',
    );
    expect(result.currencyResults[0].result).toMatchObject({ totalInterest: 10, totalDue: 900 });
  });

  it('başlangıçtan sonra olmayan bitiş hesabı durdurur', async () => {
    const result = await balance({ items: [principal('a', 1_000, '2025-01-01', { interestEndDate: day('2025-01-01') })] }, '2025-02-20');
    expect(result.unsimulatedPrincipals).toEqual([expect.objectContaining({ reasonCode: 'INTEREST_END_BEFORE_START' })]);
  });
});
