import { TariffService } from '../tariff.service';

/**
 * Depodaki gerçek 2026 tarifesini hem dosya yılı hem "bugün" için kullandırır: yeni yılda sınama, o yılın tarifesi depoda
 * olmadığı için kırılmasın. Tarife yılı kuralının kendisi fee-engine ve expense-request sınamalarındadır.
 *
 * <remarks>Çağrıldığı yerler: masraf / hesap özeti DB sınamalarının dosya başı</remarks>
 */
export function useTariff2026(): void {
  beforeAll(() => {
    const original = TariffService.prototype.getTariffData;
    const only2026 = function (this: TariffService) {
      return original.call(this, 2026);
    };
    jest.spyOn(TariffService.prototype, 'getTariffData').mockImplementation(only2026);
    jest.spyOn(TariffService.prototype, 'getActiveTariffData').mockImplementation(only2026);
  });
}
