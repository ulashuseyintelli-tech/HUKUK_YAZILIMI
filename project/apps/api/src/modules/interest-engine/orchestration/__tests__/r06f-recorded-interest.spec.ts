/** K-22 / K-23 / K-25: takip öncesi kayıtlı faiz, faiz başlangıcı ve kesinleşme şartı. 10.000 TL → günde 10 TL. */
import { buildCaseBalanceSnapshotReadiness } from '../case-balance-snapshot-readiness';
import { buildEngineAccount } from '../../engine-account/engine-account';
import { balance, day, feri, interestFree, payment, principal, rate } from './r06f-balance.fixture';

const FILING = '2025-02-01';
const caseRow = { caseDate: day(FILING) };
const recorded = (id: string, amount: number, extra: Record<string, unknown> = {}) =>
  feri(id, 'INTEREST', amount, { interestAccrualStatus: null, ...extra });
const p = (extra: Record<string, unknown> = {}) => principal('p1', 10000, '2025-01-02', extra);
const row = (raw: Awaited<ReturnType<typeof balance>>) => raw.currencyResults[0];
const codes = (raw: Awaited<ReturnType<typeof balance>>) => raw.diagnostics.perCurrency.map((d) => d.code);

describe('K-22: takip öncesi faiz bir kez sayılır', () => {
  it('kayıt varsa motor takip gününden başlar: 250 kayıtlı + 10 gün × 10', async () => {
    const raw = await balance({ caseRow, items: [p(), recorded('i1', 250)] }, '2025-02-11');
    expect(row(raw).result).toMatchObject({ totalInterest: 350, totalDue: 10350 });
    expect(row(raw).result!.segments.map((s) => [s.claimBucketId, s.periodStart, s.days, s.segmentInterest])).toEqual(
      expect.arrayContaining([['p1', FILING, 10, 100]]),
    );
    expect(raw.recordedInterestItems).toEqual([{ claimItemId: 'i1', itemType: 'INTEREST', amount: 250, currency: 'TRY' }]);
    expect(raw.claimedInterestItems).toBeUndefined();
  });

  it('kayıt yoksa yazılı başlangıçtan hesaplanır: 40 gün', async () => {
    const raw = await balance({ caseRow, items: [p()] }, '2025-02-11');
    expect(row(raw).result).toMatchObject({ totalInterest: 400, totalDue: 10400 });
  });

  it.each(['CANCELLED', 'WAIVED'])('%s kaydın tutarı eklenmez, dönemi motordan da geri alınmaz', async (status) => {
    const raw = await balance({ caseRow, items: [p(), recorded('i1', 250, { status })] }, '2025-02-11');
    expect(row(raw).result).toMatchObject({ totalInterest: 100, totalDue: 10100 });
    const warning = row(raw).result!.policyWarnings.find((w) => w.code === 'RECORDED_INTEREST_NOT_CLAIMED')!;
    expect(warning.message).toContain('02.01.2025');
    expect(warning.message).toContain(status === 'WAIVED' ? 'feragat' : 'iptal');
  });

  it('takip gününden önce işleyen alacak yoksa iptal edilmiş kayıt uyarı üretmez', async () => {
    const raw = await balance({ caseRow, items: [principal('p1', 10000, FILING), recorded('i1', 250, { status: 'CANCELLED' })] }, '2025-02-11');
    expect(codes(raw)).toEqual([]);
  });

  it('birden çok asıl alacakta kaydın hangisine ait olduğu yazılı değilse uyarı verilir', async () => {
    const two = (start: string) => [p(), principal('p2', 20000, start), recorded('i1', 300)];
    const raw = await balance({ caseRow, items: two('2025-01-02') }, '2025-02-11');
    expect(row(raw).result).toMatchObject({ totalInterest: 600 });
    expect(row(raw).result!.policyWarnings).toContainEqual(expect.objectContaining({ code: 'RECORDED_INTEREST_CLAIM_UNKNOWN', message: expect.stringContaining('2 asıl alacağın') }));
    // İkinci alacağın faizi zaten takip gününden başlıyorsa kayıt yalnız birinciye ait olabilir
    expect(codes(await balance({ caseRow, items: two(FILING) }, '2025-02-11'))).toEqual([]);
  });

  it.each([
    ['RECORDED_INTEREST_CLAIM_UNKNOWN', recorded('i1', 300)],
    ['RECORDED_INTEREST_NOT_CLAIMED', recorded('i1', 300, { status: 'CANCELLED' })],
  ])('%s hesabı durdurmaz: başka nedenle duran bakiyede durma nedeni olarak gösterilmez', async (code, record) => {
    const usd = principal('u1', 1000, FILING, { currency: 'USD' });
    const raw = await balance({ caseRow, items: [p(), principal('p2', 20000, '2025-01-02'), record, usd] }, '2025-02-11');
    expect(codes(raw)).toContain(code);
    const blocker = buildCaseBalanceSnapshotReadiness(raw).blockers.find((item) => item.code === 'INTEREST_BASE')!;
    expect(blocker.sourceCodes).toContain('INTEREST_UNRESOLVED');
    expect(blocker.sourceCodes).not.toContain(code);
  });

  it('kaydın dönemi alacağın başlangıcından geç başlıyorsa ya da kayıtlar arasında boşluk varsa uyarı verilir', async () => {
    const run = async (...periods: Array<[string, string]>) => {
      const items = [p(), ...periods.map(([start, end], i) => recorded(`i${i}`, 100, { interestStartDate: day(start), interestEndDate: day(end) }))];
      return (await balance({ caseRow, items }, '2025-02-11')).diagnostics.perCurrency.filter((d) => d.code === 'RECORDED_INTEREST_GAP').map((d) => d.message);
    };
    expect(await run(['2025-01-22', FILING])).toEqual([expect.stringMatching(/02\.01\.2025.*22\.01\.2025/)]);
    expect(await run(['2025-01-02', '2025-01-10'], ['2025-01-20', FILING])).toEqual([expect.stringMatching(/10\.01\.2025.*20\.01\.2025/)]);
    expect(await run(['2025-01-02', '2025-01-10'], ['2025-01-10', FILING])).toEqual([]);
  });

  it('hesap günü takipten önceyse, o güne kadar bitmeyen kayıtlı faiz hesaba konmaz: hesap durur', async () => {
    const raw = await balance({ caseRow, items: [p(), recorded('i1', 250)] }, '2025-01-12');
    expect(row(raw)).toMatchObject({ result: null, skippedReason: 'INTEREST_UNRESOLVED' });
    expect(codes(raw)).toContain('RECORDED_INTEREST_AFTER_AS_OF');
    const closed = recorded('i1', 50, { interestStartDate: day('2025-01-02'), interestEndDate: day('2025-01-07') });
    expect(row(await balance({ caseRow, items: [p(), closed] }, '2025-01-12')).result!.totalDue).toBe(10050);
  });

  it('ödeme kayıtlı faizi de anaparadan önce kapatır; kayıtlı faize faiz işlemez', async () => {
    const raw = await balance({ caseRow, items: [p(), recorded('i1', 250)], payments: [payment('o1', '2025-02-11', 1350)] }, '2025-02-21');
    // 11.02: 250 + 100 faiz, 1.000 anapara → 9.000 × 10 gün = 90
    expect(row(raw).result).toMatchObject({ totalInterest: 440, totalDue: 9090 });
  });

  it('dönem takipten önce bitiyorsa aradaki günler hesaplanmaz, uyarı verilir', async () => {
    const raw = await balance({ caseRow, items: [p(), recorded('i1', 100, { interestStartDate: day('2025-01-02'), interestEndDate: day('2025-01-12') })] }, '2025-02-11');
    expect(row(raw).result!.totalInterest).toBe(200);
    expect(raw.diagnostics.perCurrency).toContainEqual(expect.objectContaining({ code: 'RECORDED_INTEREST_GAP', message: expect.stringContaining('12.01.2025') }));
  });

  it.each([
    ['dönem takipten sonraya taşıyor', [recorded('i1', 100, { interestStartDate: day('2025-01-02'), interestEndDate: day('2025-02-05') })], [], 'RECORDED_INTEREST_PERIOD_AFTER_FILING'],
    ['iki kaydın dönemi çakışıyor', [
      recorded('i1', 100, { interestStartDate: day('2025-01-02'), interestEndDate: day('2025-01-20') }),
      recorded('i2', 100, { interestStartDate: day('2025-01-15'), interestEndDate: day('2025-02-01') }),
    ], [], 'RECORDED_INTEREST_PERIODS_OVERLAP'],
    ['takipten önce ödeme var', [recorded('i1', 100)], [payment('o1', '2025-01-20', 50)], 'PAYMENT_BEFORE_FILING_WITH_RECORDED_INTEREST'],
  ])('%s → hesap durur', async (_ad, records, payments, code) => {
    const raw = await balance({ caseRow, items: [p(), ...records], payments }, '2025-02-11');
    expect(row(raw)).toMatchObject({ result: null, skippedReason: 'INTEREST_UNRESOLVED' });
    expect(codes(raw)).toContain(code);
    expect(raw.claimedInterestItems).toHaveLength(records.length);
  });
});

describe('H-02: aynı dönem iki kayıtla iki kez istenemez', () => {
  const period = (id: string, start: string | null, end: string | null) =>
    recorded(id, 100, { interestStartDate: start ? day(start) : null, interestEndDate: end ? day(end) : null });
  const overlapping = [period('i1', '2025-01-02', '2025-01-20'), period('i2', '2025-01-15', FILING)];

  it.each<[string, Array<Record<string, unknown>>, string]>([
    ['iki alacaktan yalnız biri takipten önce başlıyor', [p(), principal('p2', 20000, FILING), ...overlapping], 'RECORDED_INTEREST_PERIODS_OVERLAP'],
    ['ikinci alacak faizsiz', [p(), interestFree('p2', 20000), ...overlapping], 'RECORDED_INTEREST_PERIODS_OVERLAP'],
    ['iki kaydın da dönemi yok', [p(), period('i1', null, null), period('i2', null, null)], 'RECORDED_INTEREST_PERIOD_UNKNOWN'],
    ['kayıtlardan birinin dönemi yok', [p(), period('i1', '2025-01-02', FILING), period('i2', null, null)], 'RECORDED_INTEREST_PERIOD_UNKNOWN'],
    ['kayıt takip gününden başlıyor, sonu yok', [p(), period('i1', FILING, null)], 'RECORDED_INTEREST_PERIOD_AFTER_FILING'],
  ])('%s → hesap durur', async (_ad, items, code) => {
    const raw = await balance({ caseRow, items }, '2025-02-11');
    expect(row(raw)).toMatchObject({ result: null, skippedReason: 'INTEREST_UNRESOLVED' });
    expect(codes(raw)).toContain(code);
  });

  it('kayıtların ait olabileceği birden çok alacak varsa çakışma hesabı durdurmaz, uyarı verilir', async () => {
    const raw = await balance({ caseRow, items: [p(), principal('p2', 20000, '2025-01-02'), ...overlapping] }, '2025-02-11');
    expect(row(raw).result).toMatchObject({ totalInterest: 500 });
    expect(codes(raw)).toEqual(['RECORDED_INTEREST_CLAIM_UNKNOWN', 'RECORDED_INTEREST_OVERLAP_POSSIBLE']);
    const separate = [period('i1', '2025-01-02', '2025-01-20'), period('i2', '2025-01-20', FILING)];
    expect(codes(await balance({ caseRow, items: [p(), principal('p2', 20000, '2025-01-02'), ...separate] }, '2025-02-11'))).toEqual(['RECORDED_INTEREST_CLAIM_UNKNOWN']);
  });

  it('yazılı faiz başlangıcı kayıtlı dönemin içindeyse hesap durur (TAKIP_ONCESI-02)', async () => {
    const raw = await balance({ caseRow, items: [principal('p1', 10000, '2025-01-12'), period('i1', '2025-01-02', FILING)] }, '2025-02-11');
    expect(row(raw).result).toBeNull();
    expect(codes(raw)).toContain('RECORDED_INTEREST_START_INSIDE_PERIOD');
  });

  it('işlemiş faiz kaydında "faiz işler" seçiliyse istem yok sayılmaz, hesap durur (FAIZE_FAIZ-02, FAIZE_FAIZ-03)', async () => {
    const items = [principal('p1', 10000, FILING), recorded('i1', 100, { itemType: 'PRE_INTEREST', interestAccrualStatus: 'ACCRUES', interestTypeCode: 'LEGAL_3095', interestStartDate: day(FILING) })];
    const raw = await balance({ caseRow, items }, '2025-02-11');
    expect(row(raw).result).toBeNull();
    expect(raw.diagnostics.perCurrency).toContainEqual(expect.objectContaining({ code: 'RECORDED_INTEREST_BEARS_INTEREST', message: expect.stringContaining('m.121') }));
  });
});

it('MT-2: para biriminde asıl alacak olmayan kayıtlı faiz görünür kalır; o para biriminin hesabı durur', async () => {
  const raw = await balance({ caseRow, items: [principal('p1', 10000, FILING), recorded('i1', 500, { currency: 'USD' })] }, '2025-02-11');
  expect(raw.currencyResults.map((r) => [r.currency, r.result?.totalInterest ?? null, r.skippedReason ?? null])).toEqual([['TRY', 100, null], ['USD', null, 'INTEREST_UNRESOLVED']]);
  expect(raw.claimedInterestItems).toEqual([expect.objectContaining({ claimItemId: 'i1', amount: 500, currency: 'USD' })]);
  const account = buildEngineAccount({ balance: raw });
  expect(account.durum).toBe('KISMEN');
  expect(account.paraBirimleri[1]).toMatchObject({ paraBirimi: 'USD', durum: 'HESAPLANMADI', asilAlacak: 0, kayitliFaizHaric: 500, gerekceler: expect.arrayContaining([expect.stringContaining('para biriminde asıl alacak yok')]) });
  const only = buildEngineAccount({ balance: await balance({ caseRow, items: [recorded('i1', 500)] }, '2025-02-11') });
  expect(only.paraBirimleri).toEqual([expect.objectContaining({ paraBirimi: 'TRY', kayitliFaizHaric: 500 })]);
});

it('MT-3: kayıtlı faiz mahsup sırasını değiştirmez; eski alacak önce kapanır', async () => {
  const items = [principal('eski', 1000, '2024-06-01'), principal('yeni', 50000, '2025-01-02'), recorded('i1', 300)];
  const raw = await balance({ caseRow, items, payments: [payment('o1', '2025-02-11', 11000)] }, '2025-02-21');
  // 11.02: 300 kayıtlı + 10 gün × 51 TL = 810 faiz; kalan 10.190 TL önce 1.000 TL'lik eski alacağa
  expect(row(raw).result!.finalDebtStates!.map((s) => [s.claimId, s.principal]).sort()).toEqual([['eski', 0], ['i1', 0], ['yeni', 40810]]);
});

describe('K-23: takip öncesi başlangıcın dayanağı', () => {
  it('TAKIP_ONCESI-09: dayanaksız başlangıçtan faiz üretilmez; hesap durur ve dayanağın seçilmesi istenir', async () => {
    const raw = await balance({ caseRow, items: [p({ interestStartDateProvenance: null })] }, '2025-02-11');
    expect(row(raw)).toMatchObject({ result: null, skippedReason: 'INTEREST_UNRESOLVED', unsimulatedPrincipal: 10000 });
    expect(raw.unsimulatedPrincipals).toEqual([expect.objectContaining({ claimItemId: 'p1', reasonCode: 'PRE_FILING_START_UNCONFIRMED' })]);
    expect(raw.diagnostics.perCurrency.find((d) => d.code === 'PRE_FILING_START_UNCONFIRMED')?.message).toMatch(/dayanağı kayıtlı değil.*seçin/);
  });
  it('faizi çek / senet kaydındaki günden başlayan alacakta dayanak o kayıttır, hesap sürer', async () => {
    const items = [p({ interestStartDateProvenance: null, instrumentId: 's1', dueDate: day('2025-01-02') })];
    const run = (maturity: string) => balance({ caseRow, items, tables: { caseInstrument: [{ id: 's1', instrumentType: 'SENET', maturityDate: day(maturity), presentmentDate: null }] } }, '2025-02-11');
    expect(row(await run('2025-01-02')).result!.totalInterest).toBe(400);
    expect(row(await run('2024-12-01')).result).toBeNull();
  });
  it('dayanağı yazılı ya da takip gününden başlayan alacakta uyarı yok', async () => {
    expect(codes(await balance({ caseRow, items: [p()] }, '2025-02-11'))).toEqual([]);
    expect(codes(await balance({ caseRow, items: [principal('p1', 10000, FILING, { interestStartDateProvenance: null })] }, '2025-02-11'))).toEqual([]);
  });
});

it('hesabı durdurmayan uyarı, durma nedenleri arasında gösterilmez', async () => {
  const gap = recorded('i1', 250, { interestStartDate: day('2025-01-02'), interestEndDate: day('2025-01-20') });
  const raw = await balance({ caseRow, items: [p(), gap], rates: [rate('l', '2024-01-01', '2025-01-31', 36.5)] }, '2025-02-11');
  expect(codes(raw)).toContain('RECORDED_INTEREST_GAP');
  const blocker = buildCaseBalanceSnapshotReadiness(raw).blockers.find((item) => item.code === 'INTEREST_BASE')!;
  expect(blocker.sourceCodes).toEqual(['INTEREST_UNRESOLVED', 'RATE_COVERAGE_MISSING']);
});

describe('K-25: kesinleşmeye bağlı başlangıç', () => {
  const finality = { interestStartDateProvenance: 'JUDGMENT_FINALIZATION_DATE' };
  const judgment = (date: string) => ({ caseJudgment: [{ finalizationDate: day(date) }] });

  it('kesinleşme kaydı yoksa ya da başlangıçtan sonraysa asıl alacak hesabı durur', async () => {
    for (const tables of [{ caseJudgment: [] }, judgment('2025-01-10')]) {
      const raw = await balance({ caseRow, items: [p(finality)], tables }, '2025-02-11');
      expect(row(raw)).toMatchObject({ result: null, skippedReason: 'INTEREST_UNRESOLVED' });
      expect(codes(raw)).toContain('FINALITY_RECORD_MISSING');
    }
  });
  it('başlangıç günü kesinleşmişse hesaplanır', async () => {
    const raw = await balance({ caseRow, items: [p(finality)], tables: judgment('2025-01-02') }, '2025-02-11');
    expect(row(raw).result!.totalInterest).toBe(400);
  });
  it('kalemin kendi ilam bilgisindeki kesinleşme günü de kayıttır; o gün başlangıçtan sonraysa dosyadaki başka ilam yerine geçmez', async () => {
    const own = (kesinlesmeTarihi: string) => p({ ...finality, metadata: { ilam: { kesinlesmeTarihi } } });
    const ok = await balance({ caseRow, items: [own('2025-01-02')], tables: { caseJudgment: [] } }, '2025-02-11');
    expect(row(ok).result!.totalInterest).toBe(400);
    const late = await balance({ caseRow, items: [own('2025-01-20')], tables: judgment('2024-12-01') }, '2025-02-11');
    expect(row(late)).toMatchObject({ result: null, skippedReason: 'INTEREST_UNRESOLVED' });
    const fee = feri('v1', 'ATTORNEY_FEE', 2000, { interestAccrualStatus: 'ACCRUES', interestTypeCode: 'LEGAL_3095', interestStartDate: day(FILING), ...finality, metadata: { ilam: { kesinlesmeTarihi: '2025-01-15' } } });
    const alone = await balance({ caseRow, items: [fee], tables: { caseJudgment: [] } }, '2025-02-11');
    expect(alone.principalFreeBasis![0].items[0].interest).toMatchObject({ status: 'COMPUTED', totalInterest: 20 });
  });
  it('kalemdeki kesinleşme anı Türkiye gününe çevrilir; geçersiz gün kesinleşme kaydı sayılmaz', async () => {
    const run = (kesinlesmeTarihi: string) => balance({ caseRow, items: [p({ ...finality, metadata: { ilam: { kesinlesmeTarihi } } })], tables: judgment('2024-12-01') }, '2025-02-11');
    expect(row(await run('2025-01-01T20:59:00.000Z')).result!.totalInterest).toBe(400);
    // TSİ 03.01.2025 01:00 → başlangıçtan (02.01) sonra
    for (const value of ['2025-01-02T22:00:00.000Z', '2024-13-45', '2024-02-30T10:00:00.000Z', '01.12.2024']) {
      expect(row(await run(value))).toMatchObject({ result: null, skippedReason: 'INTEREST_UNRESOLVED' });
    }
  });
  it('fer\'ide kesinleşme kaydı yoksa yalnız fer\'i faizsiz kalır, uyarı verilir', async () => {
    const fee = feri('v1', 'ATTORNEY_FEE', 2000, { interestAccrualStatus: 'ACCRUES', interestTypeCode: 'LEGAL_3095', interestStartDate: day(FILING), ...finality });
    const raw = await balance({ caseRow, items: [p(), fee], tables: { caseJudgment: [] } }, '2025-02-11');
    expect(row(raw).result).toMatchObject({ totalInterest: 400, totalDue: 12400 });
    expect(raw.diagnostics.perCurrency[0].message).toContain('kesinleşmiş ilam kaydı yok');
  });
});
