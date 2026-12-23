import { activePoaWindow, clientPoaValidity } from '../client-poa-validity';
import { presentInternalClient } from '../client-internal-read.presenter';

/** F09 Y-20 — müvekkil listesindeki vekâlet rozetinin dört durumu, sunucunun var olan süre kuralından. */
describe('F09 Y-20 — vekâlet süresinin durumu', () => {
  const now = new Date('2026-06-15T12:00:00Z');
  const inDays = (days: number) => new Date(now.getTime() + days * 86_400_000);
  const poa = (validUntil: Date | string | null, status = 'ACTIVE') => ({ status, validUntil });

  it.each([
    ['süresi dolmuş (bitiş geçmiş)', [poa(inDays(-1))], 'EXPIRED'],
    ['süresi dolmuş (durum işlenmiş)', [poa(inDays(-40), 'EXPIRED')], 'EXPIRED'],
    ['süresi yakın', [poa(inDays(10))], 'EXPIRING'],
    ['süresi yakın (tam 30 gün)', [poa(inDays(30))], 'EXPIRING'],
    ['en yakın bitiş belirler', [poa(inDays(400)), poa(inDays(5))], 'EXPIRING'],
    ['geçerli', [poa(inDays(31))], 'VALID'],
    ['eski vekâlet dolmuş, yenisi geçerli', [poa(inDays(-5)), poa(inDays(200))], 'VALID'],
    ['süresi bilinmiyor', [poa(null)], 'UNKNOWN'],
    ['eski vekâlet dolmuş, yenisinin süresi bilinmiyor', [poa(inDays(-5)), poa(null)], 'UNKNOWN'],
    ['süre dışında bir nedenle etkin değil', [poa(null, 'REVOKED')], 'UNKNOWN'],
    ['bozuk tarih', [poa('tarih-degil')], 'UNKNOWN'],
    ['kayıt yok', [], null],
  ])('%s', (_name, poas, expected) => {
    expect(clientPoaValidity(poas, now)).toBe(expected);
  });

  it('çalışma alanı özetiyle aynı pencere: etkin kayıtlar, en yakın bitiş, yakınlık', () => {
    const [past, near, open] = [poa(inDays(-1)), poa(inDays(3)), poa(null)];
    expect(activePoaWindow([past, near, open], now)).toEqual({ active: [near, open], nearestValidUntil: inDays(3).toISOString(), expiring: true });
  });

  it('liste yanıtı durumu taşır, ayrıntı yanıtı değişmez', () => {
    const client = { id: 'c1', powerOfAttorneys: [{ id: 'p1', status: 'ACTIVE', validUntil: new Date(Date.now() - 86_400_000), filePath: null }] };
    expect(presentInternalClient(client, 'LIST')).toMatchObject({ poaValidity: 'EXPIRED' });
    expect(presentInternalClient({ ...client, powerOfAttorneys: [] }, 'LIST')).toMatchObject({ poaValidity: null });
    expect(presentInternalClient(client, 'CONTACT_DETAIL')).not.toHaveProperty('poaValidity');
  });
});
