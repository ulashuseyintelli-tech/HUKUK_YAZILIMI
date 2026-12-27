import { buildRateList, type RateHistoryRow } from '../rate-list';
import { resolveRateTablePermissions } from '../rate-table-permission';
import type { StoredRateRow } from '../rate-schedule-reader';

const row = (validFrom: string, validTo: string | null, p: Partial<StoredRateRow> = {}): StoredRateRow => ({
  id: `${validFrom}-${validTo}`, interestType: 'LEGAL_3095', validFrom, validTo, annualRate: 0.31, source: 'TCMB', sourceRef: 'TCMB reeskont', versionHash: 'h',
  createdAt: '2026-12-27T00:00:00Z', createdBy: 'seed-interest-rates', sourceUrl: 'https://www.tcmb.gov.tr', gazetteDate: '2026-07-31', gazetteNumber: '33326',
  verifiedAt: '2026-12-27', verificationMethod: 'TCMB_GOZLEMINDEN_TURETILDI', status: 'DOGRULANDI', ...p,
});
const legal = (rows: StoredRateRow[], today: string, history: Array<RateHistoryRow & { interestType: string }> = []) =>
  buildRateList(rows, history, today).find((type) => type.interestType === 'LEGAL_3095')!;
const year2026 = row('2026-07-31', '2026-12-31');

describe('oran listesi', () => {
  it('yıl geçişi: bitmeden önce hatırlatır, 1 Ocak\'ta eksikliği söyler, yeni satırla susar', () => {
    expect(legal([year2026], '2026-10-01').warnings).toEqual([]);
    expect(legal([year2026], '2026-12-27').warnings).toEqual([expect.stringContaining('31.12.2026 gününde bitiyor')]);
    expect(legal([year2026], '2027-01-01').warnings).toEqual([expect.stringMatching(/Bugün geçerli, doğrulanmış oran yok; son oran 31\.12\.2026/)]);
    expect(legal([year2026, row('2027-01-01', '2027-06-30')], '2027-01-02').warnings).toEqual([]);
  });

  it('satırsız türler de listelenir ve eksikliği söylenir', () => {
    const list = buildRateList([], [], '2026-12-27');
    expect(list.map((type) => type.interestType)).toEqual(['LEGAL_3095', 'COMMERCIAL_AVANS_3095_2_2', 'TTK_1530']);
    for (const type of list) expect(type.warnings).toEqual([expect.stringContaining('Bugün geçerli, doğrulanmış oran yok')]);
  });

  it('aradaki eksik dönem gün gün yazılır', () => {
    expect(legal([row('2026-01-01', '2026-03-31'), year2026], '2026-10-01').warnings).toEqual(['Eksik dönem: 01.04.2026 – 30.07.2026. Bu günleri içeren faiz hesabı yapılmaz.']);
  });

  it('eski ve yerine geçilen satır ayrı durumla görünür, bugünkü oran sayılmaz', () => {
    const type = legal([row('2024-06-01', null, { status: null, verifiedAt: null, sourceUrl: null }), row('2024-01-01', '2026-12-31', { status: 'YERINE_GECILDI' }), year2026], '2026-12-01');
    expect(type.rows.map((r) => [r.validFrom, r.status, r.current])).toEqual([
      ['2026-07-31', 'KULLANILIR', true], ['2024-06-01', 'DOGRULANMAMIS', false], ['2024-01-01', 'YERINE_GECILDI', false],
    ]);
    expect(type.warnings).toContain('1 eski satırın bitiş tarihi ya da resmî kaynak doğrulaması yok; bu satırlar hesaba girmez.');
    expect(JSON.stringify(type)).not.toMatch(/seed-interest-rates|TCMB_GOZLEMINDEN/); // iç adlar ekrana çıkmaz
  });
});

describe('oran tablosu izinleri', () => {
  const resolve = (...grants: Array<[string, string]>) =>
    resolveRateTablePermissions({ permissionGrant: { findMany: async () => grants.map(([permissionKey, effect]) => ({ permissionKey, effect })) } } as never, 't', 'u');

  it.each<[string, Array<[string, string]>, { read: boolean; change: boolean }]>([
    ['kayıt yok', [], { read: true, change: false }],
    ['değiştirme izni', [['interest.rates.change', 'ALLOW']], { read: true, change: true }],
    ['değiştirme izni + ret', [['interest.rates.change', 'ALLOW'], ['interest.rates.change', 'DENY']], { read: true, change: false }],
    ['okuma reddi değiştirmeyi de kapatır', [['interest.rates.read', 'DENY'], ['interest.rates.change', 'ALLOW']], { read: false, change: false }],
    ['okuma izni değiştirme izni değildir', [['interest.rates.read', 'ALLOW']], { read: true, change: false }],
  ])('%s', async (_name, grants, expected) => {
    expect(await resolve(...grants)).toEqual(expected);
  });
});
