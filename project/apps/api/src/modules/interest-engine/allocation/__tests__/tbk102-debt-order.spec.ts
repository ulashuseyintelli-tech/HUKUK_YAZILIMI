import { AllocationEngineService, type ClaimDebtState } from '../allocation-engine.service';
import { ClaimPriorityRule, ClaimPriorityService } from '../claim-priority.service';
import { TBK100AllocatorService } from '../tbk100-allocator.service';
import { debtOrderHold, orderDebtShares, type OrderedDebt } from '../tbk102-debt-order';
import { readAllocationDirective } from '../../orchestration/ledger-debt-shares';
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

  it('güvence sırası, ödemenin muaccel borçtan artan kısmı vadesi gelmemiş birden çok borca kalınca aranır', () => {
    const gelecek = [debt('a', '2025-07-01', 0n, 100n), debt('b', '2025-08-01', 0n, 100n)];
    const hold = (availableCents: bigint, debts: OrderedDebt[], paymentDay = '2025-06-03', first?: string) => debtOrderHold({ availableCents, debts, paymentDay, first });
    expect(hold(50n, gelecek)).toBe('SECURITY_ORDER_UNKNOWN');
    expect(hold(200n, gelecek)).toBeNull();
    expect(hold(150n, gelecek, '2025-06-03', 'a')).toBeNull();
    expect(hold(50n, gelecek, '2025-07-01')).toBeNull();
    const muaccel = [debt('m', '2025-06-03', 10n, 90n), ...gelecek];
    expect([hold(100n, muaccel), hold(101n, muaccel), hold(299n, muaccel), hold(300n, muaccel)]).toEqual([null, 'SECURITY_ORDER_UNKNOWN', 'SECURITY_ORDER_UNKNOWN', null]);
    expect(hold(150n, [debt('kayitli', null, 100n, 0n, true), ...gelecek])).toBe('SECURITY_ORDER_UNKNOWN');
  });

  it('vadesi yazılı olmayan borç vadesi gelmemişle birlikte açıksa sıra bilinmez; yalnız muaccel ya da vadesizse sıra kurulur', () => {
    const [gelecek, vadesiz, vadesiz2, muaccel] = [debt('g', '2025-07-01', 0n, 100n), debt('v', null, 0n, 100n), debt('v2', null, 0n, 100n), debt('m', '2025-01-01', 0n, 100n)];
    const hold = (availableCents: bigint, debts: OrderedDebt[]) => debtOrderHold({ availableCents, debts, paymentDay: '2025-06-03' });
    expect(hold(50n, [gelecek, vadesiz])).toBe('DEBT_DUE_DATE_UNKNOWN');
    expect(hold(150n, [muaccel, gelecek, vadesiz])).toBe('DEBT_DUE_DATE_UNKNOWN');
    expect(hold(200n, [gelecek, vadesiz])).toBeNull();
    expect(hold(150n, [muaccel, vadesiz, vadesiz2])).toBeNull();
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

describe('ödeyenin sorumlu olmadığı masraf ve fer\'i', () => {
  it('sınırı olan kalem yalnız sınırı kadar kapanır, artan para anaparaya gider', () => {
    const engine = new AllocationEngineService(new TBK100AllocatorService(), new ClaimPriorityService());
    const state = (id: string, component: 'PRINCIPAL' | 'COST' | 'ANCILLARY', amount: number, code = AncillaryType.DIGER): ClaimDebtState => ({
      claimId: id, segments: [],
      claim: { id, amount, currency: 'TRY', startDate: '2026-02-01', dueDate: '2026-02-01', interestType: InterestTypeCode.LEGAL_3095, component } as unknown as ClaimBucket,
      debtState: { principal: component === 'PRINCIPAL' ? amount : 0, accruedInterest: 0, costs: new Map(component === 'COST' ? [[code, amount]] : []), ancillaries: new Map(component === 'ANCILLARY' ? [[code, amount]] : []) },
    } as unknown as ClaimDebtState);
    const run = (feeLimits?: Record<string, number>) => {
      const payment = { id: 'p', amount: 500, currency: 'TRY', date: '2026-03-01', ...(feeLimits ? { appliesTo: { claimIds: ['asil'], feeLimits } } : {}) } as unknown as Payment;
      const steps = engine.allocateSinglePayment(payment, [state('asil', 'PRINCIPAL', 1_000), state('ceza', 'ANCILLARY', 100), state('masraf', 'COST', 40)], { claimPriorityRule: ClaimPriorityRule.OLDEST_DUE_FIRST });
      return steps.map((step) => [step.claimBucketId, step.allocations[0].amountAllocated]);
    };
    expect(run()).toEqual([['masraf', 40], ['ceza', 100], ['asil', 360]]);
    expect(run({ ceza: 0 })).toEqual([['masraf', 40], ['asil', 460]]);
    expect(run({ ceza: 25, masraf: 0 })).toEqual([['ceza', 25], ['asil', 475]]);
  });

  it('bozuk sınır yok sayılmaz', () => {
    const oku = (feeLimits: unknown) => readAllocationDirective({ allocationDirective: { v: 1, appliesTo: { claimIds: ['asil'], feeLimits } } });
    expect(oku({ ceza: 0 })?.appliesTo?.feeLimits).toEqual({ ceza: 0 });
    for (const bozuk of [null, 'x', { ceza: -1 }, { ceza: '5' }, { ceza: Number.NaN }]) expect(() => oku(bozuk)).toThrow('ALLOCATION_DIRECTIVE_INVALID');
  });
});
