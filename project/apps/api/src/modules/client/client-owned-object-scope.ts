import { NotFoundException } from '@nestjs/common';
import { assertClientObjectScope } from './client-object-scope';

/**
 * K-EK-09 (FINAL R03): kendi kimliğiyle gelen müvekkil nesnesinin (vekâlet, onay talebi, form bağlantısı, KVKK başvurusu,
 * saklama kaydı, bilgi talebi) kapsam denetimi. Kural `assertClientObjectScope` ile AYNIDIR; yalnız 404 metni nesnenin
 * kendi "bulunamadı" metnine iner: kapsam dışındaki kayıt, var olmayan kayıtla aynı yanıtı alır. 403 (rol / aktör reddi)
 * aynen kalır.
 *
 * @remarks Çağrıldığı yerler (hepsi nesne satırı okunduktan hemen sonra; yazma işleminin içinde de yinelenir):
 * PoaService, ClientApprovalService, ClientIntakeLinkService, ClientDataSubjectRequestService, ClientLegalHoldService,
 * ClientInfoRequestService.
 */
export async function assertOwnedObjectClientScope(
  notFoundMessage: string,
  ...scope: Parameters<typeof assertClientObjectScope>
): Promise<void> {
  try {
    await assertClientObjectScope(...scope);
  } catch (error) {
    if (error instanceof NotFoundException) throw new NotFoundException(notFoundMessage);
    throw error;
  }
}
