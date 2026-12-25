/**
 * Dosya ekranındaki UYAP dışa aktarımının alacak satırları: takip talebinde istenen kalem çıktıdan sessizce düşmez, aynı
 * alacak iki kez yazılmaz. Gerçek HTTP kanıtı: template-engine/__tests__/faiz-orani-tek-kaynak.http.db-gated.integration.spec.ts
 */
import { ClaimItemType } from '@prisma/client';
import { exportedClaims, missingInterestWarnings } from '../uyap-export-claim-rows';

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

  it('faizi yazılamayan satır adıyla ve eksiğiyle bildirilir; faiz istenmeyen ve faizi yazılan satır bildirilmez', () => {
    const warnings = (dues: object[], items: object[]) =>
      missingInterestWarnings(exportedClaims({ id: 'c', caseDate: new Date('2026-07-01'), dues, claimItems: items } as never));
    const start = { interestStartDate: new Date('2026-07-01') };
    expect(
      warnings([], [
        item('tam', 1, { interestType: 'YASAL', ...start }),
        item('dayanak', 1, { interestType: 'YASAL', interestStartDateProvenance: 'ENFORCEMENT_PROCEEDING_DATE' }),
        item('faizsiz', 1, { interestAccrualStatus: 'NO_INTEREST' }),
        item('masraf', 1, { itemType: 'EXPENSE' }),
        item('gunsuz', 1, { interestType: 'YASAL' }),
        item('tursuz', 1, start),
      ]),
    ).toEqual([expect.stringContaining('"gunsuz": faiz başlangıç günü kayıtlı değil'), expect.stringContaining('"tursuz": faiz türü kayıtlı değil')]);
    // Asıl alacağı olmayan dosyada faiz öteki kalemlere istenir; işlemiş faiz satırına istenmez
    expect(warnings([], [item('ucret', 1, { itemType: 'ATTORNEY_FEE' }), item('faiz', 1, { itemType: 'INTEREST' })])).toEqual([
      expect.stringContaining('"ucret": faiz türü ve faiz başlangıç günü kayıtlı değil'),
    ]);
    // Bağlı kalemin dayanağı Due satırına taşınır; bağsız Due'da faiz işlemez işareti okunur
    expect(warnings([due('d1', 1, { interestType: null, interestStartDate: null })], [item('i1', 1, { interestType: 'YASAL', interestStartDateProvenance: 'ENFORCEMENT_PROCEEDING_DATE', ...bound('d1') })])).toEqual([]);
    expect(warnings([due('d1', 1, { accruesInterest: false })], [])).toEqual([]);
  });

  it('türü zengin kodda kayıtlı ama yazılamayan faiz "kayıtlı değil" diye bildirilmez; gerçekten eksik olan gün ayrıca söylenir', () => {
    const warnings = (item_: object) => missingInterestWarnings(exportedClaims({ id: 'c', caseDate: new Date('2026-07-01'), dues: [], claimItems: [item('x', 1, item_)] } as never));
    const start = { interestStartDate: new Date('2026-07-01') };
    for (const [interestTypeCode, name] of [['CONTRACTUAL', 'sözleşme faizi'], ['MEVDUAT_TL_KAMU', 'mevduat faizi'], ['TTK_1530', 'TTK m.1530']]) {
      const [text, ...rest] = warnings({ interestTypeCode, ...start });
      expect(rest).toEqual([]);
      expect(text).toContain(name);
      expect(text).toContain("UYAP'ta elle girin");
      expect(text).not.toMatch(/kayıtlı değil|tamamlayın/);
    }
    expect(warnings({ interestTypeCode: 'CONTRACTUAL' })[0]).toMatch(/elle girin.*faiz başlangıç günü kayıtlı değil/);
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

  it('her kalem türü bir UYAP satır türüne eşlenir; açıklaması boş kalem Türkçe adıyla yazılır', () => {
    for (const itemType of Object.values(ClaimItemType)) {
      const [[type, description]] = rows([], [item('x', 1, { itemType, description: null })]);
      expect(type).toEqual(expect.any(String));
      expect(description).toBeTruthy();
    }
  });
});
