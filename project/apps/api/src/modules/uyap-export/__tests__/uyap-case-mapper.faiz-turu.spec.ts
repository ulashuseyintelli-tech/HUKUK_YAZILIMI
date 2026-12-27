import { resolveUyapInterestProjection } from '../../../config/uyap-interest-crosswalk';
import { UYAP_FAIZ_KODLARI, type UyapFaizKodu } from '../../../config/uyap-resmi-kod-listesi';
import { mapInterestTypeString } from '../../interest-engine/mapping/interest-type-bridge';
import { UyapCaseMapperService } from '../uyap-case-mapper.service';

/** e-Takip dosyasındaki faiz türü, hesap motorunun ve belgenin kullandığı türün onaylı UYAP karşılığıdır. */
const faizOf = (interestType: string) => {
  const mapper = new UyapCaseMapperService({} as any) as any;
  const due = { type: 'PRINCIPAL', amount: 1_000, currency: 'TRY', interestType, interestStartDate: new Date('2026-08-15T00:00:00.000Z') };
  return mapper.mapDuesToAlacakKalemleri([due])[0].faiz;
};

describe('UyapCaseMapperService — faiz türü', () => {
  it.each(['YASAL', 'AVANS'])('%s: kod ve açıklama onaylı eşlemeyle aynıdır', (interestType) => {
    const projection = resolveUyapInterestProjection({ interestTypeCode: mapInterestTypeString(interestType), projection: 'FAIZT' });
    expect(projection).toMatchObject({ ok: true });
    const code = (projection as { code: UyapFaizKodu }).code;
    expect(faizOf(interestType)).toMatchObject({ faizTuruKodu: code, faizTuruAciklama: UYAP_FAIZ_KODLARI[code] });
  });

  it.each(['MEVDUAT', 'REESKONT', 'OZEL', 'KREDI_KARTI_AKDI', 'KREDI_KARTI_GECIKME'])('%s: kod yazılmaz, aktarım durur', (interestType) => {
    expect(() => faizOf(interestType)).toThrow('UYAP');
  });

  it('tanınmayan para birimi Türk lirasına dönmez', () => {
    const mapper = new UyapCaseMapperService({} as any) as any;
    expect(() => mapper.mapCurrency('XXX')).toThrow('XXX');
  });

  // Soru 22-A (27.12.2026): ticari faizin güncel UYAP kodu doğrulanana kadar hiçbir kod yazılmaz; TTK 1530 kodu da yazılmaz
  it('TICARI: kod yazılmaz, aktarım durur', () => {
    expect(() => faizOf('TICARI')).toThrow('ticari faiz');
  });
});
