import { DOCUMENT_TEXT_KEYS, documentText, documentTextDigest, isOfficialTextKey, type WrittenTextKey } from '../document-text-registry';
import { isTextApproved, readApprovedTexts } from '../document-text-approval';
import { documentTextSample } from '../document-text-samples';
import { OFFICIAL_TEXT_VERSIONS, officialText } from '../official-notice-texts';
import { agreedPeriodsOf } from '../filing-output-gates';
import { LEGAL_3095_RATE_TABLE } from '../../interest-engine/rates/legal-3095-rate-table';
import { planInterestText, type AccruedPeriods, type InterestLine } from '../interest-text-plan';

const BUGUNKU: Record<WrittenTextKey, [surum: string, ozet: string]> = {
  FAIZ_KARMA: ['2026-12-31.1', '9c741d2ca5334153'],
  FAIZ_VADELERI_FARKLI: ['2026-12-31.1', '744377d577bc427a'],
  FAIZ_KALEM_KALEM: ['2026-12-31.1', 'db71af655d4d3bf9'],
  FAIZ_BITIS_GUNU: ['2027-01-01.2', '5a34888129e8da71'],
  FAIZ_DONEMLI_ORAN: ['2026-12-31.1', 'f40e9752e9b3ee09'],
  FAIZ_ORAN_DONEMLERI: ['2026-12-31.1', '18d9c9e4366e1a2a'],
  FAIZ_TEK_ORAN: ['2027-01-01.1', 'df70fa908853bb80'],
  DOVIZ_TL_IKI_DONEM: ['2027-01-01.1', 'da7433512646c0c7'],
  ISLEMIS_FAIZ: ['2026-12-31.1', '07b31cb255bf42ef'],
  TASLAK_ISLEMIS_FAIZ: ['2026-12-31.1', '17a5172c259b55fe'],
  CEK_TAZMINATI_SORUMLUSU: ['2026-12-31.1', '0ef13e4357bc6567'],
};

/** Yönetmelikte örnek numarası olmayan belgeler. */
const ORNEKSIZ: Partial<Record<string, RegExp>> = {
  MAAS_HACZI: /^Maaş ve ücret haczi/, HACIZ_BANKA: /^Banka haczi/, HACIZ_ARAC: /^Araç haczi/, HACIZ_TASINMAZ: /^Taşınmaz haczi/, SATIS_TALEBI: /^Satış talebi/, ALACAK_HACZI_TALEBI: /^Alacak haczi/,
};

/** Belge metinlerinin kaydı (owner kararları 31.12.2026, sorular 6-B, 11, 19-A, 43). */
describe('belge metni kaydı', () => {
  // Metni değiştiren sürümü de artırır ve bu satırı yeniler; verilmiş onay kendiliğinden düşer
  it.each((Object.keys(BUGUNKU) as WrittenTextKey[]).map((key) => [key]))('%s: harf değişirse sürüm de değişir', (key) => {
    expect({ surum: documentText(key).version, ozet: documentTextDigest(key).slice(0, 16) }).toEqual({ surum: BUGUNKU[key][0], ozet: BUGUNKU[key][1] });
  });

  it('S44: resmî ihtarlar ile haciz ve satış belgelerinin on dokuzu da onay listesindedir; onay ekranı ihtarın tamamını gösterir', () => {
    const resmi = DOCUMENT_TEXT_KEYS.filter(isOfficialTextKey);
    expect(resmi).toEqual(Object.keys(OFFICIAL_TEXT_VERSIONS));
    expect([resmi.length, DOCUMENT_TEXT_KEYS.length]).toEqual([19, Object.keys(BUGUNKU).length + 19]);
    for (const key of resmi) {
      expect(documentText(key)).toMatchObject({ version: OFFICIAL_TEXT_VERSIONS[key].version, basis: OFFICIAL_TEXT_VERSIONS[key].basis, title: expect.stringMatching(ORNEKSIZ[key] ?? /Örnek \d+/) });
      expect(documentText(key).explanationOnly).toBeUndefined();
      expect(documentTextSample(key)).toBe(officialText(key));
    }
    expect(new Set(resmi.map(documentTextDigest)).size).toBe(19);
  });

  it('onay yalnız aynı sürüm ve özetin son olayı ONAY ise geçerlidir', async () => {
    const good = { textKey: 'FAIZ_KARMA', version: documentText('FAIZ_KARMA').version, digest: documentTextDigest('FAIZ_KARMA'), decision: 'ONAY', createdAt: new Date() };
    expect(isTextApproved(good, 'FAIZ_KARMA')).toBe(true);
    for (const bad of [undefined, { ...good, decision: 'GERI_ALMA' }, { ...good, version: 'x' }, { ...good, digest: 'x' }]) expect(isTextApproved(bad, 'FAIZ_KARMA')).toBe(false);
    const events = [{ ...good, decision: 'GERI_ALMA' }, good];
    expect((await readApprovedTexts({ documentTextApproval: { findMany: async () => events } } as never, 'b')).size).toBe(0);
    expect([...(await readApprovedTexts({ documentTextApproval: { findMany: async () => [...events].reverse() } } as never, 'b'))]).toEqual(['FAIZ_KARMA']);
  });

  it.each([
    ['FAIZ_KARMA', 'yalnız 777,43 TL tutarındaki kısmına (Asıl Alacak) takip tarihinden itibaren'],
    ['FAIZ_VADELERI_FARKLI', '777,43 TL için 01.04.2026, 61,17 TL için 05.05.2026 tarihinden itibaren'],
    ['FAIZ_KALEM_KALEM', '2) 61,17 TL (B sözleşmesi) için 01.04.2026 tarihinden itibaren YILLIK %30,00 (SÖZLEŞME) sabit oranda faiz. 12,34 TL (Masraf) için faiz istenmemektedir.'],
    ['FAIZ_BITIS_GUNU', '2) 61,17 TL (B faturası) için 15.02.2026 tarihinden itibaren (bu gün dahil) faiz istenmemektedir'],
    ['FAIZ_BITIS_GUNU', 'işlemiş faizinde uygulanan oran: 61,17 TL (B faturası) için 10.01.2026 - 15.02.2026 arasında (son gün hariç) yıllık %24,00.'],
    ['MAAS_HACZI', "maaş ve ücretin 1/4'üne haciz konulması rica olunur."],
    ['FAIZ_DONEMLI_ORAN', 'YILLIK 10.03.2026 gününden itibaren %30,00, 01.07.2026 gününden itibaren %36,00 (SÖZLEŞME) faiz'],
    ['FAIZ_ORAN_DONEMLERI', '01.06.2026 gününden itibaren %24,00, 31.07.2026 gününden itibaren %31,00'],
    ['FAIZ_TEK_ORAN', 'oranı değişmeyen işlemiş faizin yıllık oranı: 777,43 TL (A faturası) için 10.01.2026 gününden itibaren %24,00'],
    ['ISLEMIS_FAIZ', 'İşlemiş faiz (10.01.2026 - 10.03.2026)'],
    ['TASLAK_ISLEMIS_FAIZ', 'işlemiş faizin tutarı yoktur'],
    ['DOVIZ_TL_IKI_DONEM', 'işlemiş 3,77 USD döviz faizi (777,43 USD asıl alacak için 10.01.2026 gününden itibaren yıllık %3,00)'],
    ['DOVIZ_TL_IKI_DONEM', 'Takip gününden sonra döviz faizi istenmemekte'],
    ['MAAS_HACZI', 'en geç bir hafta içinde icra dairesine bildirmeniz'],
  ] as const)('%s: ekrandaki örnek belgeyi basan işlevden çıkar', (key, part) => expect(documentTextSample(key)).toContain(part));

  it('onay ekranındaki yasal faiz örnekleri resmî tablodaki oranlardır; gerçek olmayan oran gerçek sanılmaz', () => {
    const ornek = documentTextSample('FAIZ_ORAN_DONEMLERI');
    const resmi = (gun: string) => LEGAL_3095_RATE_TABLE.find(({ validFrom, validTo }) => validFrom <= gun && (!validTo || validTo >= gun))?.annualRate;
    const donemler = [...ornek.matchAll(/(\d\d)\.(\d\d)\.(\d{4}) gününden itibaren %(\d+),00/g)].map(([, g, a, y, oran]) => [`${y}-${a}-${g}`, Number(oran) / 100] as const);
    expect(donemler.map(([gun]) => gun)).toEqual(['2026-06-01', '2026-07-31']);
    for (const [gun, oran] of donemler) expect(oran).toBe(resmi(gun));
    expect(ornek).toContain('YILLIK %31,00 (YASAL)');
    expect(resmi('2026-08-15')).toBe(0.31);
    expect([resmi('2026-01-10'), resmi('2026-03-10')]).toEqual([0.24, 0.24]); // öteki örneklerin günleri
  });

  it('faiz bitiş metni değiştiğinden eski sürüme verilmiş onay geçmez; çek tazminatının yalnız dayanağı değişti', () => {
    const eski = { textKey: 'FAIZ_BITIS_GUNU', version: '2027-01-01.1', digest: '0d3ebf9a475f166177a6223a2a64a03dea73ff41aacba9ed5f37b0941934cfe0', decision: 'ONAY', createdAt: new Date() };
    expect(isTextApproved(eski, 'FAIZ_BITIS_GUNU')).toBe(false);
    const emir = { ...eski, textKey: 'ODEME_EMRI_ILAMSIZ', version: '2026-12-31.1', digest: '3228484805c0677e8107120413b18a7644e99787f694ad5572b86675aec50513' };
    expect(isTextApproved(emir, 'ODEME_EMRI_ILAMSIZ')).toBe(false);
    expect(documentText('CEK_TAZMINATI_SORUMLUSU').basis).toContain('TTK m. 783/3, 810, 702/1 ve 818/1-g');
  });

  it('faizi takipten önce biten kalem "takip gününe kadar" ve "itibaren" diye anlatılmaz; her dönemin son günü yazılır', () => {
    const info = { type: 'YASAL', rate: 31, description: 'x', variableRate: true, accrual: 'ACCRUES', interestTypeCode: 'LEGAL_3095' } as never;
    const line = (label: string, endDate?: string) => ({ claimItemId: label, label, amount: 777.43, currency: 'TRY', interestTypeCode: 'LEGAL_3095', rate: 31, variableRate: true, startDate: '2026-08-15', endDate }) as InterestLine;
    const row = (label: string, endDate: string | undefined, ...periods: AccruedPeriods['periods']): AccruedPeriods => ({ claimItemId: label, label, amount: 777.43, currency: 'TRY', fromRateTable: true, endDate, periods });
    const metin = (fx: boolean, ...rows: AccruedPeriods[]) => planInterestText({
      info, filingDate: '2026-08-15', split: null, withoutInterest: [], lines: [line('A', '2026-07-20'), line('B')], accrued: fx ? [] : rows, fxAccrued: fx ? rows.map((r) => ({ ...r, currency: 'USD', principal: 61.17 })) : [],
    }, new Set(DOCUMENT_TEXT_KEYS));
    const tek = metin(false, row('A', '2026-07-20', { from: '2026-06-01', rate: 24 }), row('B', undefined, { from: '2026-08-01', rate: 31 }));
    expect(tek.info.written?.notes).toContain('777,43 TL (A) için 01.06.2026 - 20.07.2026 arasında (son gün hariç) yıllık %24,00.');
    expect(tek.info.written?.notes).toContain('oranı değişmeyen işlemiş faizin yıllık oranı: 777,43 TL (B) için 01.08.2026 gününden itibaren %31,00.');
    expect(tek.required).toContain('FAIZ_BITIS_GUNU');
    expect(metin(false, row('A', '2026-07-20', { from: '2026-06-01', rate: 24 })).explanations).toEqual([]);
    const donemli = metin(false, row('A', '2026-08-10', { from: '2026-07-01', rate: 24 }, { from: '2026-07-31', rate: 31 })).info.written?.notes;
    expect(donemli).toContain('01.07.2026 - 31.07.2026 arasında (son gün hariç) yıllık %24,00, 31.07.2026 - 10.08.2026 arasında (son gün hariç) yıllık %31,00.');
    expect(donemli).not.toContain('Takip gününe kadar');
    expect(metin(true, row('A', '2026-07-20', { from: '2026-06-01', rate: 3 })).info.written?.notes).toContain('(61,17 USD asıl alacak için 01.06.2026 - 20.07.2026 arasında (son gün hariç) yıllık %3,00)');
  });

  it('sözleşme oranı çizelgesi yalnız tek nitelikte, takip gününü kapsayan, kesintisiz ve açık uçluysa cümleye yazılabilir', () => {
    const row = (kind: string, validFrom: string, validTo: string | null, annualRatePercent: number) => ({ kind, currency: 'TRY', validFrom, validTo, annualRatePercent, sourceReference: 'Sentetik sözleşme m.1' });
    const of = (...interestRateSchedule: object[]) => agreedPeriodsOf({ id: 'k', itemType: 'PRINCIPAL', amount: 777.43, currency: 'TRY', interestTypeCode: 'CONTRACTUAL', interestRateSchedule }, '2026-03-10');
    const first = row('AKDI', '2026-01-01', '2026-06-30', 30);
    expect(of(first, row('AKDI', '2026-07-01', null, 36))).toEqual({ writable: true, periods: [{ from: '2026-03-10', rate: 30 }, { from: '2026-07-01', rate: 36 }] });
    expect(of(first, row('AKDI', '2026-07-15', null, 36))?.writable).toBe(false);
    expect(of(first, row('AKDI', '2026-07-01', '2027-01-01', 36))?.writable).toBe(false);
    expect(of(first, row('TEMERRUT', '2026-07-01', null, 36))?.writable).toBe(false);
    expect(of(row('AKDI', '2026-04-01', '2026-06-30', 30), row('AKDI', '2026-07-01', null, 36))?.writable).toBe(false);
  });
});
