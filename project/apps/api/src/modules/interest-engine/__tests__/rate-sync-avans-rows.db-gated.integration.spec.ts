import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { fetchWithTimeout } from '../../../common/fetch-with-timeout.util';
import { RateScheduleService } from '../rate-schedule.service';
import { RateSyncService } from '../rate-sync.service';
import { RateProviderService } from '../rates/rate-provider.service';
import { InterestTypeCode } from '../types/domain.types';

jest.mock('../../../common/fetch-with-timeout.util', () => ({ fetchWithTimeout: jest.fn() }));

/**
 * 3095 md. 2/2 — senkronizasyonun yazdığı avans satırı dönem sonunda KAPALIDIR: dayanak günü (31 Aralık / 30 Haziran)
 * görülmemiş dönem için oran yoktur, hesap ve belge durur. Dayanak günü sonradan görülürse eksik dönem tamamlanır; kayıtlı
 * satırın verdiği geçmiş sonuç değişmez. Gerçek oran deposu + gerçek okuyucu; yalnız TCMB yanıtı sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('RATE-SYNC-AVANS-ROWS DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
const describeDb = TEST_DB_URL ? describe : describe.skip;

const interestType = InterestTypeCode.COMMERCIAL_AVANS_3095_2_2;
/** Yalnız Date sabitlenir; veritabanı bağlantısının zamanlayıcıları gerçek kalır. */
const REAL_TIMERS = ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] as const;

describeDb('RateSyncService — avans satırları dönem sonunda kapalı yazılır (tek kullanımlık PostgreSQL)', () => {
  jest.setTimeout(120_000);
  let db: PrismaClient;
  let tenantId: string;
  let officeId: string;
  const tenants: string[] = [];
  const report = jest.fn().mockResolvedValue(undefined);
  const previousKey = process.env.TCMB_EVDS_API_KEY;

  const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
  const store = (validFrom: string, validTo: string | null, annualRate: number) =>
    db.rateSchedule.create({
      data: { tenantId: officeId, interestType, validFrom: day(validFrom), validTo: validTo ? day(validTo) : null, annualRate, source: 'TCMB', versionHash: randomUUID() },
    });

  async function sync(today: string, ...items: Array<[string, string]>): Promise<number> {
    jest.useFakeTimers({ now: new Date(`${today}T09:00:00Z`), doNotFake: [...REAL_TIMERS] });
    (fetchWithTimeout as jest.Mock).mockImplementation(async (url: string) => ({
      ok: true,
      json: async () => ({ items: url.includes('TP.PY.AVANS') ? items.map(([Tarih, value]) => ({ Tarih, 'TP.PY.AVANS': value })) : [] }),
    }));
    return new RateSyncService(db as never, new RateScheduleService(db as never), { report } as never).syncRatesForTenant(officeId);
  }

  const rows = async () =>
    (await db.rateSchedule.findMany({ where: { tenantId: officeId }, orderBy: { validFrom: 'asc' } })).map((r) => [
      r.validFrom.toISOString().slice(0, 10), r.validTo?.toISOString().slice(0, 10) ?? null, Number(r.annualRate),
    ]);
  const rateOn = async (date: string): Promise<number | string> =>
    new RateProviderService(db as never).requireRateOnDate({ tenantId, interestType, date }).then((r) => r.annualRate, (e) => e.reason);

  beforeAll(async () => {
    process.env.TCMB_EVDS_API_KEY = 'sentetik';
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
  });
  beforeEach(async () => {
    report.mockClear();
    tenantId = `test-avsync-${randomUUID().slice(0, 8)}`;
    tenants.push(tenantId);
    await db.tenant.create({ data: { id: tenantId, name: tenantId, slug: tenantId } });
    officeId = (await db.office.create({ data: { tenantId, name: 'Sentetik büro' } })).id;
  });
  afterEach(() => jest.useRealTimers());
  afterAll(async () => {
    if (previousKey === undefined) delete process.env.TCMB_EVDS_API_KEY;
    else process.env.TCMB_EVDS_API_KEY = previousKey;
    await db.rateSchedule.deleteMany({ where: { tenant: { tenantId: { in: tenants } } } });
    await db.tenant.deleteMany({ where: { id: { in: tenants } } });
    await db.$disconnect();
  });

  it('boş büroda içinde bulunulan yılın satırları kapalı yazılır; ertesi yıl için oran YOKTUR', async () => {
    expect(await sync('2026-12-18', ['20-12-2025', '39.75'], ['17-12-2026', '37.75'])).toBe(2);
    expect(await rows()).toEqual([
      ['2026-01-01', '2026-06-30', 0.3975],
      ['2026-07-01', '2026-12-31', 0.3975],
    ]);
    expect(await rateOn('2026-12-31')).toBe(0.3975);
    expect(await rateOn('2027-01-01')).toBe('RATE_NOT_FOUND');
    expect(report).not.toHaveBeenCalled();
  });

  it('31 Aralık görülmeden 2027 durur ve hata kaydına yazılır; sonraki TCMB değişikliğiyle eksik dönem tamamlanır', async () => {
    await store('2026-01-01', '2026-12-31', 0.3975);

    expect(await sync('2027-02-10', ['20-12-2025', '39.75'], ['17-12-2026', '37.75'])).toBe(0);
    expect(await rateOn('2027-02-10')).toBe('RATE_NOT_FOUND');
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0][0]).toMatchObject({ source: 'CRON', level: 'WARN', tenantId, metadata: { reasonCode: 'RATE_NOT_FOUND' } });
    expect(report.mock.calls[0][0].error.message).toContain('31.12.2026');

    // 05.03.2027'deki değişiklik 31.12.2026 gününün %37,75 olduğunu kesinleştirir; 2027'nin oranı yeni oran DEĞİLDİR
    expect(await sync('2027-03-06', ['20-12-2025', '39.75'], ['17-12-2026', '37.75'], ['05-03-2027', '36.00'])).toBe(1);
    expect(await rateOn('2027-02-10')).toBe(0.3775);
    expect(await rateOn('2026-12-31')).toBe(0.3975);
    expect(await rateOn('2027-07-01')).toBe('RATE_NOT_FOUND');

    // 30 Haziran görülünce (fark beş puanın altında) aynı oran ikinci yarıya sürer; yazılı satıra dokunulmaz
    expect(await sync('2027-07-05', ['20-12-2025', '39.75'], ['17-12-2026', '37.75'], ['05-03-2027', '36.00'], ['02-07-2027', '35.00'])).toBe(1);
    expect(await rows()).toEqual([
      ['2026-01-01', '2026-12-31', 0.3975],
      ['2027-01-01', '2027-06-30', 0.3775],
      ['2027-07-01', '2027-12-31', 0.3775],
    ]);
    expect(await rateOn('2028-01-01')).toBe('RATE_NOT_FOUND');
  });

  it('30 Haziran farkı beş puansa ikinci yarı yeni oranla kapalı yazılır; yinelenen koşu satır eklemez', async () => {
    await store('2027-01-01', '2027-06-30', 0.3775);
    const items: Array<[string, string]> = [['17-12-2026', '37.75'], ['20-05-2027', '32.75'], ['02-07-2027', '32.00']];
    expect(await sync('2027-07-05', ...items)).toBe(1);
    expect(await sync('2027-07-06', ...items)).toBe(0);
    expect(await rows()).toEqual([
      ['2027-01-01', '2027-06-30', 0.3775],
      ['2027-07-01', '2027-12-31', 0.3275],
    ]);
  });

  it('eskiden açık uçlu yazılmış satırın geçmiş sonucu değiştirilmez; farklı oran hata kaydına yazılır', async () => {
    await store('2026-01-01', null, 0.3975);
    expect(await sync('2027-03-06', ['20-12-2025', '39.75'], ['17-12-2026', '37.75'], ['05-03-2027', '36.00'])).toBe(0);
    expect(await rows()).toEqual([['2026-01-01', null, 0.3975]]);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0][0].error.message).toContain('01.01.2027');
  });

  it.each([
    ['içinde bulunulan dönemin oranı kural dışı', '2026-12-25', ['kurala göre %39,75', '%37,75']],
    ['dayanak günü hiç görülmedi', '2028-02-10', ['bitiş tarihi olmayan', '17.12.2026']],
  ])('ucu açık eski avans satırı kullanılmaya devam ediyorsa hata kaydına yazılır — %s', async (_name, today, parts) => {
    await store('2026-12-17', null, 0.3775);
    const before = await rows();
    expect(await sync(today, ['20-12-2025', '39.75'], ['17-12-2026', '37.75'])).toBe(0);
    expect(await rows()).toEqual(before); // kayıtlı satır değiştirilmez
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0][0]).toMatchObject({ level: 'WARN', tenantId, metadata: { reasonCode: 'RATE_NOT_FOUND' } });
    for (const part of parts) expect(report.mock.calls[0][0].error.message).toContain(part);
  });

  it('dönemin oranıyla aynı olan ucu açık satır uyarı üretmez', async () => {
    await store('2026-01-01', null, 0.3975);
    expect(await sync('2026-12-25', ['20-12-2025', '39.75'], ['17-12-2026', '37.75'])).toBe(0);
    expect(report).not.toHaveBeenCalled();
  });

  it.each<[string, Array<[string, string]>]>([
    ['dayanak günü görülmedi', [['20-12-2025', '39.75'], ['17-12-2026', '37.75']]],
    ['TCMB yanıtı boş', []],
  ])('büroda hiç avans satırı yokken yazılacak satır da yoksa hata kaydına yazılır — %s', async (_name, items) => {
    // 2026 satırları önceki yılın dayanağıyla yazılır; 2027'nin dayanağı (31.12.2026) görülmemiştir
    await sync('2027-02-10', ...items);
    expect(await rateOn('2027-02-10')).toBe('RATE_NOT_FOUND');
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0][0].error.message).toMatch(/avans faizi oranı/i);
  });
});
