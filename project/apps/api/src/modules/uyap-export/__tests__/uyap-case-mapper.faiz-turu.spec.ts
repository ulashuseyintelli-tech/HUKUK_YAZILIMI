import { resolveUyapInterestProjection } from '../../../config/uyap-interest-crosswalk';
import { getFaizTuruByKod } from '../../../config/uyap-faiz-turleri';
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
    const code = (projection as { code: string }).code;
    expect(faizOf(interestType)).toMatchObject({ faizTuruKodu: code, faizTuruAciklama: getFaizTuruByKod(code)!.aciklama });
  });

  // Soru 22-A (27.12.2026): ticari faizin güncel UYAP kodu doğrulanana kadar hiçbir kod yazılmaz; TTK 1530 kodu da yazılmaz
  it('TICARI: kod yazılmaz, aktarım durur', () => {
    expect(() => faizOf('TICARI')).toThrow('ticari faiz');
  });
});
