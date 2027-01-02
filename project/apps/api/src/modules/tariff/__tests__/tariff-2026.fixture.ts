import { TariffService } from '../tariff.service';

/**
 * Depodaki gerçek 2026 tarifesini hem dosya yılı hem "bugün" için kullandırır: yeni yılda sınama, o yılın tarifesi depoda
 * olmadığı için kırılmasın. Tarife yılı kuralının kendisi fee-engine ve expense-request sınamalarındadır.
 *
 * jest casusu kurulmaz: sınamalar arasındaki `jest.restoreAllMocks()` onu kaldırır ve sonraki sınama yine boş yıla düşerdi.
 *
 * <remarks>Çağrıldığı yerler: masraf / hesap özeti DB sınamalarının dosya başı</remarks>
 */
export function useTariff2026(): void {
  const proto = TariffService.prototype;
  const { getTariffData, getActiveTariffData } = proto;
  beforeAll(() => {
    const only2026 = function (this: TariffService) {
      return getTariffData.call(this, 2026);
    };
    proto.getTariffData = only2026;
    proto.getActiveTariffData = only2026;
  });
  afterAll(() => {
    proto.getTariffData = getTariffData;
    proto.getActiveTariffData = getActiveTariffData;
  });
}
