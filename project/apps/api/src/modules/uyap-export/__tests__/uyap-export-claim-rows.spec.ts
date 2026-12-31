/**
 * Dosya ekranındaki UYAP dışa aktarımının alacak satırları: takip talebinde istenen kalem çıktıdan sessizce düşmez, aynı
 * alacak iki kez yazılmaz. Gerçek HTTP kanıtı: template-engine/__tests__/faiz-orani-tek-kaynak.http.db-gated.integration.spec.ts
 */
import { ClaimItemType } from '@prisma/client';
import { exportedClaims, missingInterestErrors, missingInterestWarnings, unwritableInterestErrors } from '../uyap-export-claim-rows';
import { exportInterestLines } from '../uyap-case-mapper.service';
import { claimItemLines } from '../../template-engine/takip-talebi-interest-parity';

const due = (id: string, amount: number, extra: object = {}) => ({ id, type: 'PRINCIPAL', amount, currency: 'TRY', description: id, ...extra });
const item = (id: string, amount: number, extra: object = {}) => ({ id, itemType: 'PRINCIPAL', status: 'ACTIVE', amount, currency: 'TRY', description: id, metadata: null, ...extra });
const bound = (dueId: string) => ({ metadata: { dueSync: { sourceDueId: dueId } } });
const rows = (dues: object[], items: object[]) =>
  exportedClaims({ id: 'c', caseDate: new Date('2026-07-01'), dues, claimItems: items } as never).map((r) => [r.type, r.description, Number(r.amount), r.currency]);

describe('exportedClaims', () => {
  it('kalem kaydı olmayan eski dosyada yalnız Due satırları yazılır', () => {
    expect(rows([due('d1', 100)], [])).toEqual([['PRINCIPAL', 'd1', 100, 'TRY']]);
  });

  it('Due satırı olmayan etkin kalem eklenir; bağlı olan iki kez, iptal / feragat edilen ve sanal olan hiç yazılmaz', () => {
    expect(
      rows(
        [due('d1', 100, { type: 'KIRA' })],
        [
          item('i1', 90, { demandedAmount: 95, ...bound('d1') }),
          item('i2', 10, { itemType: 'ATTORNEY_FEE', demandedAmount: 12, currency: 'USD' }),
          item('i3', 5, { status: 'WAIVED' }),
          item('i4', 5, { status: 'CANCELLED' }),
          item('i5', 5, { isVirtual: true }),
          item('i6', 7, { itemType: 'EXPENSE', ...bound('silinmis-due') }),
        ],
      ),
    ).toEqual([['KIRA', 'i1', 95, 'TRY'], ['VEKALET_UCRETI', 'i2', 12, 'USD'], ['EXPENSE', 'i6', 7, 'TRY']]);
  });

  it('bağ işareti olmayan eski kayıtta toplamlar aynıysa Due satırları tek başına yazılır; nafaka karşılaştırmaya girmez', () => {
    expect(rows([due('d1', 60), due('d2', 40, { type: 'AIDAT' }), due('d3', 9, { type: 'NAFAKA' })], [item('i1', 100)])).toEqual([
      ['PRINCIPAL', 'd1', 60, 'TRY'], ['AIDAT', 'd2', 40, 'TRY'], ['NAFAKA', 'd3', 9, 'TRY'],
    ]);
  });

  it.each([
    ['kalem fazlası', [item('i1', 100), item('i2', 5, { itemType: 'INTEREST' })]],
    ['tür kayması (toplam aynı, faiz / asıl ayrımı farklı)', [item('i1', 90), item('i2', 10, { itemType: 'INTEREST' })]],
    ['para birimi farkı', [item('i1', 100, { currency: 'USD' })]],
    ['bütün kalemler iptal', [item('i1', 100, { status: 'CANCELLED' })]],
  ])('bağ işareti yokken toplamlar tutmuyorsa çıktı durur: %s', (_ad, items) => {
    expect(() => rows([due('d1', 100)], items)).toThrow(expect.objectContaining({ response: expect.objectContaining({ code: 'UYAP_EXPORT_CLAIMS_UNMATCHED' }) }));
  });

  it('faizi yazılamayan satır adıyla ve eksiğiyle dosyayı durdurur; faiz istenmeyen ve faizi yazılan satır bildirilmez', () => {
    const engeller = (dues: object[], items: object[]) =>
      missingInterestErrors(exportedClaims({ id: 'c', caseDate: new Date('2026-07-01'), dues, claimItems: items } as never));
    const start = { interestStartDate: new Date('2026-07-01') };
    expect(
      engeller([], [
        item('tam', 1, { interestType: 'YASAL', ...start }),
        item('dayanak', 1, { interestType: 'YASAL', interestStartDateProvenance: 'ENFORCEMENT_PROCEEDING_DATE' }),
        item('faizsiz', 1, { interestAccrualStatus: 'NO_INTEREST' }),
        item('masraf', 1, { itemType: 'EXPENSE' }),
        item('gunsuz', 1, { interestType: 'YASAL' }),
        item('tursuz', 1, start),
      ]),
    ).toEqual([expect.stringContaining('"gunsuz": faiz başlangıç günü kayıtlı değil'), expect.stringContaining('"tursuz": faiz türü kayıtlı değil')]);
    // Asıl alacağı olmayan dosyada faiz öteki kalemlere istenir; işlemiş faiz satırına istenmez
    expect(engeller([], [item('ucret', 1, { itemType: 'ATTORNEY_FEE' }), item('faiz', 1, { itemType: 'INTEREST' })])).toEqual([
      expect.stringContaining('"ucret": faiz türü ve faiz başlangıç günü kayıtlı değil'),
    ]);
    // Bağlı kalemin dayanağı Due satırına taşınır; bağsız Due'da faiz işlemez işareti okunur
    expect(engeller([due('d1', 1, { interestType: null, interestStartDate: null })], [item('i1', 1, { interestType: 'YASAL', interestStartDateProvenance: 'ENFORCEMENT_PROCEEDING_DATE', ...bound('d1') })])).toEqual([]);
    expect(engeller([due('d1', 1, { accruesInterest: false })], [])).toEqual([]);
  });

  it.each<[string, object, string]>([
    ['tür', { interestType: 'YASAL' }, 'faiz türü'],
    ['zengin tür kodu', { interestTypeCode: 'LEGAL_3095' }, 'faiz türü'],
    ['oran', { interestRate: 24 }, 'faiz oranı'],
    ['başlangıç günü', { interestStartDate: new Date('2026-07-01') }, 'faiz başlangıç günü'],
    ['başlangıç dayanağı', { interestStartDateProvenance: 'ENFORCEMENT_PROCEEDING_DATE' }, 'faiz başlangıç günü'],
  ])('"faiz işlemez" kalemde faiz bilgisi de yazılıysa sessizce faizsiz sayılmaz, adıyla bildirilir: %s', (_ad, extra, alan) => {
    const engeller = (dues: object[], items: object[]) =>
      missingInterestErrors(exportedClaims({ id: 'c', caseDate: new Date('2026-07-01'), dues, claimItems: items } as never));
    const celiski = [expect.stringMatching(new RegExp(`"x": "faiz işlemez" kayıtlı ama ${alan} da yazılı`))];
    const faizsiz = { interestAccrualStatus: 'NO_INTEREST', ...extra };
    expect(engeller([], [item('x', 1, faizsiz)])).toEqual(celiski);
    expect(engeller([due('d1', 1, { interestType: null, interestTypeCode: null, interestRate: null, interestStartDate: null })], [item('x', 1, { ...faizsiz, ...bound('d1') })])).toEqual(celiski);
    if (!('interestStartDateProvenance' in extra)) expect(engeller([due('x', 1, { accruesInterest: false, ...extra })], [])).toEqual(celiski);
    // Asıl alacağın yanındaki faiz istenmeyen yan kalemde de geçerli
    expect(engeller([], [item('asil', 1, { interestType: 'YASAL', interestStartDate: new Date('2026-07-01') }), item('x', 1, { itemType: 'EXPENSE', ...faizsiz })])).toEqual(celiski);
    // İşlemiş faiz satırının günleri faizin dönemidir, faiz isteği değildir
    expect(engeller([], [item('asil', 1, { interestType: 'YASAL', interestStartDate: new Date('2026-07-01') }), item('x', 1, { itemType: 'PRE_INTEREST', ...faizsiz })])).toEqual([]);
  });

  it('işlemiş faiz satırının dönemi faiz isteği sayılmaz; tür, oran ya da "faiz işler" yazılıysa sayılmaya devam eder', () => {
    const asil = { interestType: 'YASAL', interestStartDate: new Date('2026-07-01') };
    const donem = { interestStartDate: new Date('2026-06-01'), interestAccrualStatus: 'UNKNOWN' };
    const satirlar = (dues: object[], items: object[]) => exportInterestLines(exportedClaims({ id: 'c', caseDate: new Date('2026-07-01'), dues, claimItems: items } as never));
    const xml = (extra: object) => claimItemLines({ claimItems: [{ id: 'x', itemType: 'INTEREST', amount: 7, currency: 'TRY', ...donem, ...extra }] })[0];
    const faizsiz = { interestType: null, interestRate: null, interestStartDate: null };
    for (const itemType of ['INTEREST', 'PRE_INTEREST', 'POST_INTEREST']) {
      expect(satirlar([], [item('asil', 100, asil), item('x', 7, { itemType, ...donem })]).map((line) => line.interestStartDate)).toEqual(['2026-07-01', null]);
    }
    expect(satirlar([due('d1', 100, asil), due('d2', 7, { type: 'INTEREST', interestStartDate: donem.interestStartDate })], [])[1]).toMatchObject(faizsiz);
    expect(xml({})).toMatchObject(faizsiz);
    expect(xml({ interestAccrualStatus: 'NO_INTEREST' })).toMatchObject(faizsiz);
    for (const istek of [{ interestType: 'YASAL' }, { interestRate: 9 }, { interestAccrualStatus: 'ACCRUES' }, { interestRateSchedule: [{ kind: 'TEMERRUT', annualRatePercent: 40 }] }, { interestStartDateProvenance: 'ENFORCEMENT_PROCEEDING_DATE' }]) {
      expect(xml(istek).interestStartDate).toBe('2026-06-01');
      expect(satirlar([], [item('asil', 100, asil), item('x', 7, { itemType: 'INTEREST', ...donem, ...istek })])[1].interestStartDate).not.toBeNull();
    }
    // Masraf satırının günü dönem değildir: davranışı değişmez
    expect(satirlar([], [item('asil', 100, asil), item('x', 7, { itemType: 'EXPENSE', ...donem })])[1].interestStartDate).not.toBeNull();
  });

  it('türü zengin kodda kayıtlı ama yazılamayan faiz "kayıtlı değil" diye bildirilmez; gerçekten eksik olan gün ayrıca söylenir', () => {
    const engeller = (item_: object) => missingInterestErrors(exportedClaims({ id: 'c', caseDate: new Date('2026-07-01'), dues: [], claimItems: [item('x', 1, item_)] } as never));
    const start = { interestStartDate: new Date('2026-07-01') };
    for (const [interestTypeCode, name] of [['CONTRACTUAL', 'sözleşme faizi'], ['MEVDUAT_TL_KAMU', 'mevduat faizi']]) {
      const [text, ...rest] = engeller({ interestTypeCode, ...start });
      expect(rest).toEqual([]);
      expect(text).toContain(name);
      expect(text).toContain('UYAP dosyasına nasıl yazılacağı doğrulanmadı');
      expect(text).not.toMatch(/kayıtlı değil|tamamlayın/);
    }
    // Avans ve TTK 1530'un kodu resmî listede adıyla vardır: yalnız gerçekten eksik olan bilgi söylenir
    for (const interestTypeCode of ['TTK_1530', 'COMMERCIAL_AVANS_3095_2_2']) {
      expect(engeller({ interestTypeCode, ...start })).toEqual([]);
      expect(engeller({ interestTypeCode })).toEqual([expect.stringMatching(/"x": faiz başlangıç günü kayıtlı değil/)]);
    }
    expect(engeller({ interestTypeCode: 'CONTRACTUAL' })[0]).toMatch(/doğrulanmadı.*faiz başlangıç günü kayıtlı değil/);
  });

  it('bilgisi tam ama UYAP kodu yazılamayan faiz türü kalem adıyla bildirilir; yasal, avans ve TTK 1530 faizi bildirilmez', () => {
    const engeller = (item_: object) =>
      unwritableInterestErrors(exportedClaims({ id: 'c', caseDate: new Date('2026-07-01'), dues: [], claimItems: [item('x', 1, { interestStartDate: new Date('2026-07-01'), ...item_ })] } as never));
    for (const interestType of ['SABIT', 'BANKA_MEVDUAT', 'KREDI_KARTI_AKDI', 'REESKONT', 'OZEL', 'TEMERRUT']) {
      expect(engeller({ interestType })).toEqual([expect.stringMatching(/^Alacak kalemi "x": .+ kayıtlı, ancak bu faiz türünün UYAP dosyasına nasıl yazılacağı doğrulanmadı\.$/)]);
    }
    for (const satir of [{ interestType: 'YASAL' }, { interestType: 'AVANS' }, { interestType: 'TICARI' }, { interestTypeCode: 'TTK_1530' }, { interestType: 'SABIT', interestAccrualStatus: 'NO_INTEREST' }]) expect(engeller(satir)).toEqual([]);
  });

  it('bağsız eski kayıt: masraf / işlemiş faiz satırının yazılmayan faiz alanları fark sayılmaz; eşdeğer tür adları aynıdır', () => {
    const start = { interestStartDate: new Date('2026-07-01') };
    expect(rows(
      [due('d1', 100, { interestType: 'AVANS', ...start }), due('d2', 5, { type: 'EXPENSE' }), due('d3', 7, { type: 'INTEREST', interestType: 'YASAL' })],
      [item('i1', 100, { interestType: 'TICARI', interestTypeCode: 'COMMERCIAL_AVANS_3095_2_2', ...start }), item('i2', 5, { itemType: 'EXPENSE', interestAccrualStatus: 'NO_INTEREST' }), item('i3', 7, { itemType: 'INTEREST', interestAccrualStatus: 'NO_INTEREST' })],
    ).map(([, name]) => name)).toEqual(['d1', 'd2', 'd3']);
  });

  it('bağlı ve bağsız eski kayıt birlikteyse yalnız bağsız olanın yerine kalem yazılır', () => {
    expect(rows(
      [due('d1', 60, { type: 'KIRA' }), due('d2', 40)],
      [item('i1', 60, bound('d1')), item('i2', 40, { interestType: 'YASAL', interestStartDate: new Date('2026-07-01') })],
    )).toEqual([['KIRA', 'i1', 60, 'TRY'], ['PRINCIPAL', 'i2', 40, 'TRY']]);
  });

  describe('bağsız eski kayıtta kalemin faiz alanı yazılmamışsa bu fark sayılmaz (14-20.06.2026 köprüsü faizi kaleme yazmıyordu)', () => {
    const start = (iso: string) => ({ interestStartDate: new Date(iso) });
    const claims = (dues: object[], items: object[]) => exportedClaims({ id: 'c', caseDate: new Date('2026-07-01'), dues, claimItems: items } as never);
    const written = (dues: object[], items: object[]) => claims(dues, items).map((r) => [r.description, r.noInterest ? null : r.interestType ?? null, r.interestStart]);
    const legal = { interestType: 'YASAL', ...start('2026-07-01') };
    const KEPT = expect.stringContaining('eski alacak kaydındaki faiz esas alındı');
    const DIFFERS = expect.stringContaining('alacak kalemlerinden farklı');

    it.each([
      ['alanların hepsi boş', {}],
      ['tür yazılı ve aynı, gün boş; eski kayıttaki değişken oran kopyası fark değildir', { interestType: 'YASAL' }],
      ['gün yazılı ve aynı, tür boş', start('2026-07-01')],
    ])('Due satırındaki faiz yazılır ve bildirilir: %s', (_ad, extra) => {
      const dues = [due('d1', 100, { ...legal, interestRate: 24 })];
      expect(written(dues, [item('i1', 100, extra)])).toEqual([['d1', 'YASAL', '2026-07-01']]);
      expect(missingInterestWarnings(claims(dues, [item('i1', 100, extra)]))).toEqual([KEPT]);
    });

    it('farklı günlü iki eski kayıt ve iki boş kalem: her tutar kendi eski faiziyle kalır', () => {
      const dues = [due('d1', 60, legal), due('d2', 40, { type: 'KIRA', interestType: 'TICARI', ...start('2026-08-01') })];
      expect(written(dues, [item('i1', 60), item('i2', 40)])).toEqual([['d1', 'YASAL', '2026-07-01'], ['d2', 'TICARI', '2026-08-01']]);
      // Bir kalemde faiz yazılı ve eski kayıtlardan biriyle aynı: çelişki yok
      expect(written(dues, [item('i1', 60, legal), item('i2', 40)])).toEqual([['d1', 'YASAL', '2026-07-01'], ['d2', 'TICARI', '2026-08-01']]);
    });

    it('işlemiş faiz satırındaki fark asıl alacağın faizini düşürmez; o satıra faiz istenmez', () => {
      const dues = [due('d1', 100, legal), due('d2', 7, { type: 'INTEREST', ...legal })];
      expect(written(dues, [item('i1', 100), item('i2', 7, { itemType: 'INTEREST' })])).toEqual([['d1', 'YASAL', '2026-07-01'], ['i2', null, null]]);
    });

    it('asıl alacağı olmayan dosyada aynı kural faiz istenen öteki kalemlere uygulanır', () => {
      expect(written([due('d1', 9, { type: 'VEKALET_UCRETI', ...legal })], [item('i1', 9, { itemType: 'ATTORNEY_FEE' })])).toEqual([['d1', 'YASAL', '2026-07-01']]);
    });

    it('eski kayıt faiz işlemez diyorsa ya da kalemde açıkça faiz istenmiyorsa Due satırına dönülmez', () => {
      expect(missingInterestWarnings(claims([due('d1', 100, { ...legal, accruesInterest: false })], [item('i1', 100)]))).toEqual([DIFFERS]);
      expect(missingInterestErrors(claims([due('d1', 100, { ...legal, accruesInterest: false })], [item('i1', 100)]))).toEqual([expect.stringContaining('"i1": faiz türü ve faiz başlangıç günü kayıtlı değil')]);
      expect(written([due('d1', 100, legal)], [item('i1', 100, { interestAccrualStatus: 'NO_INTEREST' })])).toEqual([['i1', null, null]]);
    });

    it.each([
      ['bir kalem çelişiyor, ötekinin faizi boş', [due('d1', 60, legal), due('d2', 40, legal)], [item('i1', 60, { interestType: 'TICARI', ...start('2026-07-01') }), item('i2', 40)]],
      ['kalemin türü farklı, günü boş', [due('d1', 100, legal)], [item('i1', 100, { interestType: 'TICARI' })]],
      ['kalemin günü farklı, türü boş', [due('d1', 100, legal)], [item('i1', 100, start('2026-09-01'))]],
    ])('kayıtlı faiz sessizce düşmez, hangi tutara ait olduğu da tahmin edilmez; çıktı durur: %s', (_ad, dues, items) => {
      expect(() => claims(dues, items)).toThrow(expect.objectContaining({ response: { code: 'UYAP_EXPORT_CLAIMS_UNMATCHED', message: expect.stringContaining('faiz bilgisini tamamlayın') } }));
    });
  });

  it('sabit oranlı ticari faiz için "elle girin" uyarısı çıkmaz: dosyayı kod kapısı durdurur (soru 22-A)', () => {
    const claims = (extra: object) => missingInterestWarnings(exportedClaims({ id: 'c', caseDate: new Date('2026-07-01'), dues: [], claimItems: [item('x', 1, { interestStartDate: new Date('2026-07-01'), ...extra })] } as never));
    expect(claims({ interestType: 'SABIT', interestTypeCode: 'COMMERCIAL_FIXED', interestRate: 40 })).toEqual([]);
    expect(claims({ interestType: 'SABIT' })).toEqual([]);
    expect(claims({ interestType: 'TICARI' })).toEqual([]);
  });

  it('her kalem türü bir UYAP satır türüne eşlenir; açıklaması boş kalem Türkçe adıyla yazılır', () => {
    for (const itemType of Object.values(ClaimItemType)) {
      const [[type, description]] = rows([], [item('x', 1, { itemType, description: null })]);
      expect(type).toEqual(expect.any(String));
      expect(description).toBeTruthy();
    }
  });
});
