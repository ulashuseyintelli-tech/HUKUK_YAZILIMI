import { INTEREST_TYPE_CATALOG } from '../../supported-types/interest-type-catalog';
import { Prisma } from '@prisma/client';
import { RateProviderService } from '../rate-provider.service';
import { InterestRateUnavailableError } from '../interest-rate-unavailable';
import { InterestTypeCode } from '../../types/domain.types';

const LEGAL = InterestTypeCode.LEGAL_3095;
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const row = (id: string, from: string, to: string | null, rate: number) => ({
  id, interestType: LEGAL, validFrom: day(from), validTo: to ? day(to) : null, annualRate: new Prisma.Decimal(rate),
  source: 'TCMB', versionHash: id, createdAt: day('2026-01-01'),
  status: 'DOGRULANDI' as string | null, verifiedAt: day('2026-01-01'), sourceUrl: 'https://example.test/oran', approvedById: 'sentetik' as string | null,
});

/** `findMany` süzgecini uygular; belge yolunun veritabanı koşulu burada da geçerlidir. */
function provider(rows: ReturnType<typeof row>[], office: { id: string } | null = { id: 'ofis' }) {
  const findMany = jest.fn(async ({ where }: any) =>
    rows
      .filter((r) => where.tenantId === 'ofis' && r.interestType === where.interestType && r.validFrom <= where.validFrom.lte)
      .sort((a, b) => +a.validFrom - +b.validFrom));
  const prisma = { office: { findUnique: jest.fn(async () => office) }, rateSchedule: { findMany } };
  return { service: new RateProviderService(prisma as never), findMany };
}
const reasonOf = (promise: Promise<unknown>) =>
  promise.then(() => 'BULUNDU', (e) => (e instanceof InterestRateUnavailableError ? e.reason : `BAŞKA HATA: ${e}`));

describe('RateProviderService zorunlu oran (belge / ön izleme / masraf)', () => {
  const rows = [row('r24', '2024-06-01', '2026-07-30', 0.24), row('r31', '2026-07-31', '2026-12-31', 0.31)];
  const on = (date: string, extra: object = {}) => ({ tenantId: 't', interestType: LEGAL, date, ...extra });

  it('sınır günleri: 30.07 eski, 31.07 yeni oran', async () => {
    const { service } = provider(rows);
    expect(await service.requireRateOnDate(on('2026-07-30'))).toMatchObject({ id: 'r24', annualRate: 0.24 });
    expect(await service.requireRateOnDate(on('2026-07-31'))).toMatchObject({ id: 'r31', annualRate: 0.31 });
  });

  it('bitişi ya da doğrulaması olmayan satır hesaba girmez; süresi dolan satırın ardından eski satıra düşülmez', async () => {
    const { service } = provider([row('acik', '2024-06-01', null, 0.24), { ...row('dogrulanmamis', '2026-01-01', '2026-12-31', 0.24), status: null }, rows[1]]);
    expect((await service.requireRateOnDate(on('2026-08-01'))).id).toBe('r31');
    expect(await reasonOf(service.requireRateOnDate(on('2026-07-30')))).toBe('RATE_NOT_FOUND');
    expect(await reasonOf(service.requireRateOnDate(on('2027-01-15')))).toBe('RATE_NOT_FOUND');
    // Kapalı ama daha uzun süreli eski satır da boşluğu doldurmaz
    const long = provider([row('uzun', '2024-06-01', '2030-12-31', 0.24), rows[1]]).service;
    expect(await reasonOf(long.requireRateOnDate(on('2027-01-15')))).toBe('RATE_NOT_FOUND');
  });

  it('satır yoksa eski oran sürdürülmez', async () => {
    const { service } = provider(rows);
    expect(await reasonOf(service.requireRateOnDate(on('2027-01-01')))).toBe('RATE_NOT_FOUND');
    expect(await reasonOf(service.requireRateOnDate(on('2024-05-31')))).toBe('RATE_NOT_FOUND');
  });

  it('dönemde tek gün bile eksikse hata; tam kapsanan dönem satırları döner', async () => {
    const { service } = provider(rows);
    const period = (startDate: string, endDate: string) => service.requireRatesForPeriod({ tenantId: 't', interestType: LEGAL, startDate, endDate });
    expect((await period('2026-07-01', '2027-01-01')).map((r) => r.id)).toEqual(['r24', 'r31']);
    await expect(period('2026-07-01', '2027-01-02')).rejects.toMatchObject({ reason: 'RATE_NOT_FOUND', context: { date: '2027-01-01' } });
  });

  it('büro yok, kaynak okunamıyor, döviz uyuşmuyor: ayrı neden; oran üretilmez', async () => {
    expect(await reasonOf(provider([], null).service.requireRateOnDate(on('2026-08-01')))).toBe('OFFICE_NOT_FOUND');
    expect(await reasonOf(provider([]).service.requireRateOnDate(on('2026-08-01')))).toBe('RATE_NOT_FOUND');
    const broken = provider(rows);
    broken.findMany.mockRejectedValue(new Error('bağlantı koptu: gizli ayrıntı'));
    const error = await broken.service.requireRateOnDate(on('2026-08-01')).catch((e) => e);
    expect(error.reason).toBe('SOURCE_UNREADABLE');
    expect(error.message).not.toContain('gizli');
    const { service, findMany } = provider(rows);
    expect(await reasonOf(service.requireRateOnDate(on('2026-08-01', { currency: 'USD' })))).toBe('UNSUPPORTED_CURRENCY');
    expect(await reasonOf(service.requireRateOnDate({ ...on('2026-08-01'), interestType: InterestTypeCode.MEVDUAT_USD_KAMU, currency: 'TRY' }))).toBe('UNSUPPORTED_CURRENCY');
    expect(findMany).not.toHaveBeenCalled();
    // İleti yalnız alacak formunda gerçekten bulunan seçeneğe yönlendirir
    const usd = await service.requireRateOnDate(on('2026-08-01', { currency: 'USD' })).then(() => '', (e) => e.message);
    expect(usd).toContain('"Akdi Faiz (Sözleşme)" seçip oranı yazın');
    expect(usd).toContain('Döviz mevduat faizi alacak formundan henüz seçilemiyor');
    // Formun seçenekleri sunucudaki tek listeden gelir (K-19)
    const selectable = INTEREST_TYPE_CATALOG.filter((type) => type.destekleniyor && type.paraBirimleri.includes('USD'));
    expect(selectable.map((type) => type.ad)).toContain('Akdi Faiz (Sözleşme)');
    expect(selectable.some((type) => type.formKodu.startsWith('MEVDUAT'))).toBe(false);
  });

  it.each(Object.values(InterestTypeCode).filter((type) => type.startsWith('MEVDUAT_')))('%s: oran girecek yol olmadığından yöneticiye yönlendirilmez, desteklenmediği söylenir', async (interestType) => {
    const currency = /USD|EUR/.exec(interestType)?.[0] ?? 'TRY';
    const error = await provider([]).service.requireRateOnDate({ ...on('2026-08-01'), interestType, currency }).catch((e) => e);
    expect(error.reason).toBe('RATE_NOT_FOUND');
    expect(error.message).toMatch(/şu anda desteklenmiyor/);
    expect(error.message).not.toMatch(/yöneticinize|tabloya eklen/);
  });

  it('önbellek kullanılmaz: sonradan yüklenen oran hemen görülür', async () => {
    const late: ReturnType<typeof row>[] = [];
    const { service } = provider(late);
    expect(await reasonOf(service.requireRateOnDate(on('2026-08-01')))).toBe('RATE_NOT_FOUND');
    late.push(rows[1]);
    expect((await service.requireRateOnDate(on('2026-08-01'))).id).toBe('r31');
  });
});
