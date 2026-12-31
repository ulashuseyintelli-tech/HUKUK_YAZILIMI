import { AllocationEngineService, type ClaimDebtState } from '../allocation-engine.service';
import { ClaimPriorityRule, ClaimPriorityService } from '../claim-priority.service';
import { TBK100AllocatorService } from '../tbk100-allocator.service';
import { needsSecurityOrder, orderDebtShares, type OrderedDebt } from '../tbk102-debt-order';
import { AncillaryType, InterestTypeCode, type ClaimBucket, type Payment } from '../../types/domain.types';

/** S22-A: TBK 100-101-102. Tutarlar kuruştur ve elle hesaplanmıştır. */
const debt = (id: string, due: string | null, interestCents: bigint, principalCents: bigint, unassigned?: boolean): OrderedDebt => ({ id, due, interestCents, principalCents, unassigned });
const text = (availableCents: bigint, debts: OrderedDebt[], first?: string) =>
  orderDebtShares({ availableCents, paymentDay: '2025-06-03', debts, first }).map((s) => `${s.id}:${s.interestCents}+${s.principalCents}`);

describe('TBK 102 — kanuni sıra', () => {
  it('vadesi önce gelen borcun önce faizi, sonra anaparası ödenir; sonraki borcun faizi beklemez', () => {
    const debts = [debt('b', '2025-02-01', 300n, 5_000n), debt('a', '2025-01-01', 200n, 1_000n)];
    expect(text(777n, debts)).toEqual(['a:200+577']);
    expect(text(1_250n, debts)).toEqual(['a:200+1000', 'b:50+0']);
  });

  it('vadesi aynı borçlar kalan borçları oranında ödenir', () => {
    // Borçlar 10.604,93 ve 42.419,73; ödeme 12.000,00 → 2.400,00 / 9.600,00
    expect(text(1_200_000n, [debt('a1', '2025-03-03', 60_493n, 1_000_000n), debt('a2', '2025-03-03', 241_973n, 4_000_000n)]))
      .toEqual(['a1:60493+179507', 'a2:241973+718027']);
  });

  it('orantının artan kuruşu kaybolmaz ve girdi sırasına bağlı değildir', () => {
    const debts = ['c', 'a', 'b'].map((id) => debt(id, '2025-01-01', 0n, 100n));
    expect(text(100n, debts)).toEqual(['a:0+34', 'b:0+33', 'c:0+33']);
    expect(text(100n, [...debts].reverse())).toEqual(text(100n, debts));
  });

  it('muaccel borç vadesi gelmemişten, o da vadesi bilinmeyenden önce gelir', () => {
    const debts = [debt('bilinmeyen', null, 0n, 100n), debt('gelecek', '2025-07-01', 0n, 100n), debt('muaccel', '2025-06-03', 0n, 100n)];
    expect(text(250n, debts)).toEqual(['muaccel:0+100', 'gelecek:0+100', 'bilinmeyen:0+50']);
  });

  it('hiçbir borca bağlanamayan faiz bütün borçlardan önce gelir', () => {
    expect(text(150n, [debt('a', '2025-01-01', 0n, 100n), debt('kayitli', null, 120n, 0n, true)], 'a')).toEqual(['kayitli:120+0', 'a:0+30']);
  });

  it('güvence sırası yalnız vadesi gelmiş borç yokken ve birden çok borç açıkken aranır', () => {
    const gelecek = [debt('a', '2025-07-01', 0n, 1n), debt('b', '2025-08-01', 0n, 1n)];
    expect(needsSecurityOrder({ paymentDay: '2025-06-03', debts: gelecek })).toBe(true);
    expect(needsSecurityOrder({ paymentDay: '2025-06-03', debts: gelecek, first: 'a' })).toBe(false);
    expect(needsSecurityOrder({ paymentDay: '2025-07-01', debts: gelecek })).toBe(false);
  });
});

describe('TBK 100-101 — seçim ve masraf', () => {
  const engine = new AllocationEngineService(new TBK100AllocatorService(), new ClaimPriorityService());
  const claim = (id: string, startDate: string, extra: Partial<ClaimBucket> = {}): ClaimBucket =>
    ({ id, amount: 1_000, currency: 'TRY', startDate, interestType: InterestTypeCode.LEGAL_3095, dayCountBasis: 365, ...extra });
  const state = (bucket: ClaimBucket, accruedInterest: number, principal = 1_000, cost = 0): ClaimDebtState =>
    ({ claimId: bucket.id, claim: bucket, debtState: { principal, accruedInterest, costs: new Map(cost ? [[AncillaryType.HARC, cost]] : []), ancillaries: new Map() }, segments: [] });
  const run = (payment: Partial<Payment>, states: ClaimDebtState[]) =>
    engine.allocateSinglePayment({ id: 'p', date: '2025-06-03', amount: 0, currency: 'TRY', ...payment }, states, { claimPriorityRule: ClaimPriorityRule.OLDEST_DUE_FIRST })
      .map((s) => `${s.claimBucketId}:${s.allocations[0].category}:${s.allocations[0].amountAllocated}`);
  const both = () => [state(claim('eski', '2025-01-01'), 40), state(claim('yeni', '2025-03-01'), 30)];

  it('borçlunun gösterdiği borç vade sırasını geçer; önce o borcun faizi ödenir', () => {
    expect(run({ amount: 777.43, firstDebt: 'yeni' }, both())).toEqual(['yeni:INTEREST:30', 'yeni:PRINCIPAL:747.43']);
  });

  it('seçim masrafı geçemez; seçilen borcu aşan tutar kanuni sıraya döner', () => {
    const masraf = state(claim('masraf', '2025-05-01', { component: 'COST', componentCode: AncillaryType.HARC }), 0, 0, 50);
    expect(run({ amount: 1_100, firstDebt: 'yeni' }, [...both(), masraf])).toEqual(['masraf:HARC:50', 'yeni:INTEREST:30', 'yeni:PRINCIPAL:1000', 'eski:INTEREST:20']);
  });

  it('yalnız bir borçlunun borçlarına sayılan ödeme önce o borçlara ve sınırına kadar gider', () => {
    expect(run({ amount: 500, appliesTo: { claimIds: ['yeni'], principalLimits: { yeni: 200 } } }, both()))
      .toEqual(['yeni:INTEREST:30', 'yeni:PRINCIPAL:200', 'eski:INTEREST:40', 'eski:PRINCIPAL:230']);
  });

  it('yazılı vade faiz başlangıcından önce gelir', () => {
    expect(run({ amount: 100 }, [state(claim('a', '2025-01-01', { priorityDate: '2025-04-01' }), 0), state(claim('b', '2025-02-01'), 0)])).toEqual(['b:PRINCIPAL:100']);
  });
});
