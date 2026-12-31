import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { InterestTypeCode } from '../../types/domain.types';
import { LEGAL_3095_RATE_TABLE } from '../legal-3095-rate-table';
import { applyManualObservation } from '../manual-rate-observation';
import { minimumRecoveryCandidates } from '../rate-candidates';
import { diffRateTable, supersededBy } from '../rate-table-diff';
import type { StoredRateRow } from '../rate-schedule-reader';
import { generateRateEntryHash } from '../rate-version-hash';
import { toEntityRate } from '../to-entity-rate';
import { REPOSITORY_OBSERVATIONS, verifiedRateCatalog, type VerifiedRateType } from '../verified-rate-catalog';

const { LEGAL_3095: LEGAL, COMMERCIAL_AVANS_3095_2_2: AVANS, TTK_1530: TTK } = InterestTypeCode;
const TYPES: VerifiedRateType[] = [LEGAL, AVANS, TTK];
const values = (type: VerifiedRateType, observations = REPOSITORY_OBSERVATIONS) =>
  verifiedRateCatalog(type, observations).map((r) => [r.validFrom, r.validTo, r.annualRate]);

describe('doğrulanmış oran kataloğu (27.12.2026 doğrulaması)', () => {
  it('TTK m.1530/7: TCMB\'nin yıllık ilanı; avanstan türetilmez', () => {
    expect(values(TTK)).toEqual([
      [2013, 0.15], [2014, 0.1275], [2015, 0.115], [2016, 0.115], [2017, 0.1075], [2018, 0.1075], [2019, 0.2125],
      [2020, 0.15], [2021, 0.1825], [2022, 0.1725], [2023, 0.1175], [2024, 0.48], [2025, 0.5325], [2026, 0.43],
    ].map(([year, rate]) => [`${year}-01-01`, `${year}-12-31`, rate]));
  });

  it('kanuni faiz: 2005 satırları + %9 + %24 + 31.07.2026\'dan türetilen %31', () => {
    expect(values(LEGAL)).toEqual([
      ['2005-01-01', '2005-04-30', 0.38], ['2005-05-01', '2005-12-31', 0.12], ['2006-01-01', '2024-05-31', 0.09],
      ['2024-06-01', '2026-07-30', 0.24], ['2026-07-31', '2026-12-31', 0.31],
    ]);
  });

  it('avans yılbaşı satırları (eski betiğin yanlış yazdığı yıllar)', () => {
    const at = (day: string) => values(AVANS).find(([from, to]) => from <= day && day <= to)?.[2];
    expect(['2005-03-01', '2005-08-01', '2020-06-01', '2021-06-01', '2022-06-01', '2023-08-01', '2024-03-01', '2025-04-01', '2025-10-01', '2026-12-20'].map(at))
      .toEqual([0.42, 0.3, 0.1375, 0.1675, 0.1575, 0.1675, 0.4425, 0.4925, 0.4425, 0.3975]);
  });

  it.each(TYPES)('%s: her satır kapalı, kaynaklı, bitişik; 2027 satırı yok', (type) => {
    const rows = verifiedRateCatalog(type);
    for (const [i, r] of rows.entries()) {
      expect(new URL(r.sourceUrl).hostname).toMatch(/(^|\.)(tcmb|resmigazete)\.gov\.tr$/);
      expect(r).toMatchObject({ verifiedAt: expect.stringMatching(/^2026-/), gazetteDate: expect.stringMatching(/^\d{4}-\d\d-\d\d$/), gazetteNumber: expect.stringMatching(/^\d+/) });
      if (i > 0) expect(Date.parse(r.validFrom) - Date.parse(rows[i - 1].validTo)).toBe(86_400_000);
    }
    expect(rows[rows.length - 1].validTo).toBe('2026-12-31');
  });

  it('sayfada görülen satır da resmî adres, tarih ve bulgu taşır', () => {
    const seen = LEGAL_3095_RATE_TABLE.filter((r) => r.verification === 'VERIFIED_SEEN');
    expect(seen).toHaveLength(3);
    for (const e of seen.flatMap((r) => r.evidence)) {
      expect(new URL(e.url).hostname).toBe('www.resmigazete.gov.tr');
      expect(e.finding.length).toBeGreaterThan(20);
      expect(e.sha256).toBeUndefined(); // özet alınmadıysa alınmış gibi yazılmaz
    }
  });

  it('yükleme betiğinde oran değeri yoktur', () => {
    const script = readFileSync(resolve(__dirname, '../../../../../scripts/seed-interest-rates.ts'), 'utf8');
    expect(script).not.toMatch(/annualRate:\s*[\d.]/);
    expect(script).not.toMatch(/\b0\.\d{2,}/);
  });
});

describe('elle doğrulanmış gözlem', () => {
  const file = (extra: object = {}) => ({
    sayfa: { adres: 'https://www.tcmb.gov.tr/oran', sha256: 'a'.repeat(64), gorulmeTarihi: '2027-01-10' }, gorulenSonGun: '2027-01-10', ...extra,
  });
  const apply = (input: object, today = '2027-01-11') => applyManualObservation(REPOSITORY_OBSERVATIONS, input, today);

  it('31.12.2026 görülünce 2027\'nin yalnız ilk yarısı oluşur; eski satırlar değişmez', () => {
    const seen = apply(file());
    expect(values(LEGAL, seen).slice(-1)).toEqual([['2027-01-01', '2027-06-30', 0.294]]);
    expect(values(AVANS, seen).slice(-1)).toEqual([['2027-01-01', '2027-06-30', 0.3775]]);
    expect(values(AVANS, seen).slice(0, -1)).toEqual(values(AVANS));
    expect(verifiedRateCatalog(AVANS, seen).pop()).toMatchObject({ verifiedAt: '2027-01-10', gazetteNumber: '33463' });
    expect(values(TTK, seen)).toEqual(values(TTK)); // tebliği verilmeyen TTK yılı eklenmez
  });

  it('görülen son gün 30 Aralık ise 2027 adayı oluşmaz; 31 Aralık yeterlidir (10 Ocak beklenmez)', () => {
    for (const type of [LEGAL, AVANS] as const) {
      expect(values(type, apply(file({ gorulenSonGun: '2026-12-30' })))).toEqual(values(type));
      for (const gorulenSonGun of ['2026-12-31', '2027-01-09']) expect(values(type, apply(file({ gorulenSonGun }))).slice(-1)).toEqual([['2027-01-01', '2027-06-30', type === LEGAL ? 0.294 : 0.3775]]);
    }
  });

  it('asgari giderim tutarları TCMB sayfasındaki gibidir ve orandan ayrı adaydır', () => {
    expect(minimumRecoveryCandidates().map((row) => [row.validFrom.slice(0, 4), row.amount, row.annualRate, row.kind])).toEqual([
      95, 120, 120, 130, 150, 185, 245, 260, 385, 555, 800, 1310, 1475, 2020,
    ].map((amount, i) => [String(2013 + i), amount, null, 'TTK_1530_ASGARI_GIDERIM']));
  });

  it('yeni TCMB değişikliği ve TTK yılı kaynağıyla eklenir', () => {
    const seen = apply(file({
      degisiklikler: [{ yururluk: '2026-12-31', reeskont: 30, avans: 31, resmiGazete: { tarih: '2026-12-31', sayi: '1' } }],
      ttk1530: [{ yil: 2027, oran: 20, asgariGiderim: 777.43, adres: 'https://www.resmigazete.gov.tr/x', resmiGazete: { tarih: '2027-01-02', sayi: '2' } }],
    }));
    expect(values(LEGAL, seen).pop()).toEqual(['2027-01-01', '2027-06-30', 0.24]);
    expect(values(TTK, seen).pop()).toEqual(['2027-01-01', '2027-12-31', 0.2]);
  });

  it.each<[string, object]>([
    ['resmî olmayan sayfa', { sayfa: { adres: 'https://example.test', sha256: 'a'.repeat(64), gorulmeTarihi: '2027-01-04' } }],
    ['özetsiz sayfa', { sayfa: { adres: 'https://www.tcmb.gov.tr/x', gorulmeTarihi: '2027-01-04' } }],
    ['gelecek gözlem', { gorulenSonGun: '2027-02-01' }],
    ['tarihçede görülmüş güne geriye dönük değişiklik', { degisiklikler: [{ yururluk: '2026-12-20', reeskont: 30, avans: 31, resmiGazete: { tarih: '2026-12-20', sayi: '1' } }] }],
    ['Resmî Gazete bilgisi olmayan değişiklik', { degisiklikler: [{ yururluk: '2027-01-02', reeskont: 30, avans: 31 }] }],
    ['asgari giderim tutarı verilmeyen TTK yılı', { ttk1530: [{ yil: 2027, oran: 20, adres: 'https://www.resmigazete.gov.tr/x', resmiGazete: { tarih: '2027-01-02', sayi: '2' } }] }],
    ['atlanmış TTK yılı', { ttk1530: [{ yil: 2028, oran: 20, asgariGiderim: 777.43, adres: 'https://www.resmigazete.gov.tr/x', resmiGazete: { tarih: '2027-01-02', sayi: '2' } }] }],
  ])('%s kabul edilmez', (_name, extra) => {
    expect(() => apply(file(extra))).toThrow(/^Gözlem dosyası kabul edilmedi/);
  });
});

describe('fark raporu', () => {
  const stored = (validFrom: string, validTo: string | null, annualRate: number, verified = false): StoredRateRow => ({
    id: `${validFrom}-${validTo}`, interestType: AVANS, validFrom, validTo, annualRate, source: 'TCMB', sourceRef: null, versionHash: 'h', createdAt: '2026-01-01T00:00:00Z',
    createdBy: null, sourceUrl: verified ? 'https://www.tcmb.gov.tr' : null, gazetteDate: null, gazetteNumber: null, verifiedAt: verified ? '2026-12-27' : null,
    verificationMethod: null, status: verified ? 'DOGRULANDI' : null, approvedById: verified ? 'sentetik' : null,
  });
  const catalog = verifiedRateCatalog(AVANS);

  it('eski betiğin açık uçlu yanlış satırı bildirilir; örttüğü dönemler düzeltme bekler, öncekiler eklenebilir', () => {
    const diff = diffRateTable([stored('2025-09-17', null, 0.4225)], catalog);
    expect(diff.stale).toMatchObject([{ problem: 'ORAN_FARKLI', expected: [0.4425, 0.3975] }]);
    expect(diff.corrections.map((r) => r.validFrom)).toEqual(['2025-07-01', '2026-01-01']);
    expect(diff.additions).toHaveLength(catalog.length - 2);
    expect(supersededBy(diff)).toEqual(['2025-09-17-null']);
  });

  it('oranı doğru ama bitişi / doğrulaması olmayan satır ayrı adla bildirilir', () => {
    expect(diffRateTable([stored('2026-01-01', null, 0.3975)], catalog).stale).toMatchObject([{ problem: 'DOGRULANMAMIS' }]);
  });

  it('yarım yıllık doğru satır yeterlidir; yalnız eksik yarı istenir. Katalogdan yeni doğrulanmış satır yanlış sayılmaz', () => {
    const diff = diffRateTable([stored('2026-01-01', '2026-06-30', 0.3975, true), stored('2027-01-01', '2027-06-30', 0.3775, true)], catalog);
    expect(diff.stale).toEqual([]);
    expect(diff.additions.filter((r) => r.validFrom >= '2026-01-01').map((r) => [r.validFrom, r.validTo])).toEqual([['2026-07-01', '2026-12-31']]);
  });
});

describe('kaynak uçtan uca taşınır', () => {
  const provider = {
    id: 'r1', interestType: LEGAL, annualRate: 0.24, validFrom: '2024-06-01', validTo: '2026-07-30', sourceId: 'ozet', sourceName: 'RESMI_GAZETE', currency: 'TRY',
    sourceReference: 'CB Karari 8485', publishedAt: '2024-05-21', recordedAt: '2026-11-12T10:00:00.000Z',
  };

  it('Resmî Gazete satırı TCMB diye, kayıt anı yayım tarihi diye gösterilmez', () => {
    expect(toEntityRate(provider)).toMatchObject({
      source: 'RESMI_GAZETE', sourceReference: 'CB Karari 8485', publishedDate: '2024-05-21', versionHash: 'ozet', createdAt: '2026-11-12T10:00:00.000Z',
    });
    expect(toEntityRate({ ...provider, publishedAt: undefined }).publishedDate).toBeUndefined();
  });

  it('sürüm özeti bitiş ve kaynak değişince değişir', () => {
    const [row] = verifiedRateCatalog(LEGAL);
    const hash = generateRateEntryHash(row);
    for (const change of [{ validTo: '2005-04-29' }, { annualRate: 0.37 }, { sourceRef: 'x' }, { sourceUrl: 'https://www.tcmb.gov.tr/y' }, { gazetteNumber: '1' }]) {
      expect(generateRateEntryHash({ ...row, ...change })).not.toBe(hash);
    }
    expect(generateRateEntryHash({ ...row })).toBe(hash);
  });
});
