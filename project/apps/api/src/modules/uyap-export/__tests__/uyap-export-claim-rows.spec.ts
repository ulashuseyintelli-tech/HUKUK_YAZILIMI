/**
 * Dosya ekranındaki UYAP dışa aktarımının alacak satırları: takip talebinde istenen kalem çıktıdan sessizce düşmez, aynı
 * alacak iki kez yazılmaz. Gerçek HTTP kanıtı: template-engine/__tests__/faiz-orani-tek-kaynak.http.db-gated.integration.spec.ts
 */
import { ClaimItemType } from '@prisma/client';
import { overlayDuesWithCanonicalItems } from '../../case/due-canonical-overlay';
import { exportedClaimRows } from '../uyap-export-claim-rows';

const due = (id: string, amount: number, extra: object = {}) => ({ id, type: 'PRINCIPAL', amount, currency: 'TRY', description: id, ...extra });
const item = (id: string, amount: number, extra: object = {}) => ({ id, itemType: 'PRINCIPAL', status: 'ACTIVE', amount, currency: 'TRY', description: id, metadata: null, ...extra });
const bound = (dueId: string) => ({ metadata: { dueSync: { sourceDueId: dueId } } });
const rows = (dues: object[], items: object[]) =>
  exportedClaimRows(overlayDuesWithCanonicalItems(dues as never[], items as never), items as never).map((r) => [r.type, r.description, Number(r.amount), r.currency]);

describe('exportedClaimRows', () => {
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

  it('her kalem türü bir UYAP satır türüne eşlenir; açıklaması boş kalem Türkçe adıyla yazılır', () => {
    for (const itemType of Object.values(ClaimItemType)) {
      const [[type, description]] = rows([], [item('x', 1, { itemType, description: null })]);
      expect(type).toEqual(expect.any(String));
      expect(description).toBeTruthy();
    }
  });
});
