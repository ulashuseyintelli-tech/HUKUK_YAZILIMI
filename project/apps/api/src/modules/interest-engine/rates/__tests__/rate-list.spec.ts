import { buildRateList, type RateHistoryRow, type RateListInputRow } from '../rate-list';
import { resolveRateTablePermissions } from '../rate-table-permission';
import { InterestTypeCode } from '../../types/domain.types';
import { fakeFinanceGrants } from '../../../../../test/finance-access';

const row = (validFrom: string, validTo: string | null, p: Partial<RateListInputRow> = {}): RateListInputRow => ({
  id: `${validFrom}-${validTo}`, interestType: 'LEGAL_3095', validFrom, validTo, annualRate: 0.31, source: 'TCMB', sourceRef: 'TCMB reeskont', versionHash: 'h',
  createdAt: '2026-12-27T00:00:00Z', createdBy: 'seed-interest-rates', sourceUrl: 'https://www.tcmb.gov.tr', gazetteDate: '2026-07-31', gazetteNumber: '33326',
  verifiedAt: '2026-12-27', verificationMethod: 'TCMB_GOZLEMINDEN_TURETILDI', status: 'DOGRULANDI',
  approvedById: 'u1', approvedBy: 'Sentetik Sahip', approvedAt: '2026-12-31T09:00:00Z', calculationMethod: 'REESKONT_YUZDE_80', sourceDocumentId: 'b1', previousRateId: null, changeReason: 'ilk onay', ...p,
});
const legal = (rows: RateListInputRow[], today: string, history: Array<RateHistoryRow & { interestType: string }> = []) =>
  buildRateList(rows, history, today).find((type) => type.interestType === 'LEGAL_3095')!;
const year2026 = row('2026-07-31', '2026-12-31');
/** Doğrulanmış katalogdaki daha eski dönemler tek satırda: bu testler yalnız son dönemi sınar. */
const before2026 = row('2005-01-01', '2026-07-30');

describe('oran listesi', () => {
  it('yıl geçişi: bitmeden önce hatırlatır, 1 Ocak\'ta eksikliği söyler, yeni satırla susar', () => {
    expect(legal([before2026, year2026], '2026-10-01').warnings).toEqual([]);
    expect(legal([before2026, year2026], '2026-12-27').warnings).toEqual([expect.stringMatching(/31\.12\.2026 gününde bitiyor.*2027 oranı 31\.12\.2026 günkü TCMB oranından hazırlanır.*onaylayınca/)]);
    expect(legal([before2026, year2026], '2027-01-01').warnings).toEqual([expect.stringMatching(/Bugün geçerli, onaylı oran yok; son oran 31\.12\.2026.*2027 oranı 31\.12\.2026 günkü/)]);
    expect(legal([before2026, year2026, row('2027-01-01', '2027-06-30')], '2027-01-12').warnings).toEqual([]);
  });

  it('satırsız türler de listelenir ve eksikliği söylenir', () => {
    const list = buildRateList([], [], '2026-12-27');
    expect(list.map((type) => type.interestType)).toEqual(['LEGAL_3095', 'COMMERCIAL_AVANS_3095_2_2', 'TTK_1530']);
    for (const type of list) expect(type.warnings).toEqual([expect.stringContaining('Bugün geçerli, onaylı oran yok')]);
  });

  it('oranı resmî olarak doğrulanmış ama büroya yazılmamış eski dönem uyarılır; tablonun başladığı gün ayrıca verilir', () => {
    const type = legal([year2026], '2026-11-01');
    expect(type.warnings).toEqual(['Eksik dönem: 01.01.2005 – 30.07.2026. Bu günleri içeren faiz hesabı yapılmaz.']);
    expect(type.startsOn).toBe('2026-07-31');
    expect(legal([before2026, year2026], '2026-11-01')).toMatchObject({ warnings: [], startsOn: '2005-01-01' });
    expect(legal([], '2026-11-01').startsOn).toBeNull();
  });

  it('mevduat türü: girilecek oran beklendiği izlenimi verilmez, desteklenmediği söylenir', () => {
    const deposit = InterestTypeCode.MEVDUAT_TL_BANKALARCA;
    const list = buildRateList([row('2025-01-01', null, { interestType: deposit, status: null, verifiedAt: null, sourceUrl: null })], [], '2026-12-27');
    const { warnings } = list.find((type) => type.interestType === deposit)!;
    expect(warnings[0]).toMatch(/şu anda desteklenmiyor/);
    expect(warnings.join(' ')).not.toMatch(/Bugün geçerli/);
  });

  it('aradaki eksik dönem gün gün yazılır', () => {
    expect(legal([row('2005-01-01', '2026-03-31'), year2026], '2026-10-01').warnings).toEqual(['Eksik dönem: 01.04.2026 – 30.07.2026. Bu günleri içeren faiz hesabı yapılmaz.']);
  });

  it('eski ve yerine geçilen satır ayrı durumla görünür, bugünkü oran sayılmaz', () => {
    const type = legal([row('2024-06-01', null, { status: null, verifiedAt: null, sourceUrl: null }), row('2024-01-01', '2026-12-31', { status: 'YERINE_GECILDI' }), year2026], '2026-12-01');
    expect(type.rows.map((r) => [r.validFrom, r.status, r.current])).toEqual([
      ['2026-07-31', 'KULLANILIR', true], ['2024-06-01', 'DOGRULANMAMIS', false], ['2024-01-01', 'YERINE_GECILDI', false],
    ]);
    expect(type.warnings).toContain('1 satırın bitiş tarihi, resmî kaynak doğrulaması ya da onayı yok; bu satırlar hesaba girmez.');
    expect(JSON.stringify(type)).not.toMatch(/seed-interest-rates|TCMB_GOZLEMINDEN/); // iç adlar ekrana çıkmaz
  });
});

describe('onay ve sürüm bilgisi (S3-B: dokuz alan)', () => {
  it('satır yöntem, belge, kayıt anı, onaylayan, önceki sürüm ve gerekçeyi taşır', () => {
    expect(legal([row('2026-07-31', '2026-12-31', { previousRateId: 'eski' })], '2026-12-01').rows[0]).toMatchObject({
      calculationMethod: 'REESKONT_YUZDE_80', sourceDocumentId: 'b1', recordedAt: '2026-12-27T00:00:00Z', approvedBy: 'Sentetik Sahip', approvedAt: '2026-12-31T09:00:00Z', previousRateId: 'eski', changeReason: 'ilk onay',
    });
  });

  it('onaylayanı olmayan satır doğrulanmış olsa da hesaba girmez ve bugünkü oran sayılmaz', () => {
    const type = legal([row('2026-07-31', '2026-12-31', { approvedById: null, approvedBy: null, approvedAt: null })], '2026-12-01');
    expect(type.rows[0]).toMatchObject({ status: 'DOGRULANMAMIS', current: false });
    expect(type.warnings).toContain('Bugün geçerli, onaylı oran yok. Bu türde faiz hesaplanmaz, faize dayanan belge üretilmez.');
  });
});

describe('oran tablosu izinleri', () => {
  /** Mali yetki sahibi kaydı gerçek okuyucudan geçer (second-finance-approver.ts `financeManagerId`). */
  const resolve = (manager: string | undefined, ...grants: Array<[string, string]>) => {
    const finance = fakeFinanceGrants({ tenantId: 't', manager });
    return resolveRateTablePermissions({
      permissionGrant: {
        ...finance,
        findMany: async (args: any) => args.where.permissionKey === 'interest.rates.read'
          ? grants.filter(([key, effect]) => key === 'interest.rates.read' && effect === args.where.effect).map(() => ({ id: 'g' })) : finance.findMany(args),
      },
      user: { findFirst: async () => ({ id: manager }), findMany: async () => [{ id: manager }] },
    } as never, 't', 'u');
  };

  it.each<[string, string | undefined, Array<[string, string]>, { read: boolean; change: boolean }]>([
    ['kayıt yok', undefined, [], { read: true, change: false }],
    ['mali yetki sahibi', 'u', [], { read: true, change: true }],
    ['başka biri mali yetki sahibi', 'baska', [], { read: true, change: false }],
    ['eski değiştirme izni artık yetmez', undefined, [['interest.rates.change', 'ALLOW']], { read: true, change: false }],
    ['okuma reddi değiştirmeyi de kapatır', 'u', [['interest.rates.read', 'DENY']], { read: false, change: false }],
    ['okuma izni değiştirme izni değildir', undefined, [['interest.rates.read', 'ALLOW']], { read: true, change: false }],
  ])('%s', async (_name, manager, grants, expected) => {
    expect(await resolve(manager, ...grants)).toEqual(expected);
  });
});
