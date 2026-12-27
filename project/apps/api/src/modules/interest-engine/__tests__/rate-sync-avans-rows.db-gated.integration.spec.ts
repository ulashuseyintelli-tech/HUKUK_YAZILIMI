import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { SENTETIK_DOGRULAMA } from '../../../../test/sentetik-oran-satirlari';
import { fetchWithTimeout } from '../../../common/fetch-with-timeout.util';
import { RateScheduleService } from '../rate-schedule.service';
import { RateSyncService } from '../rate-sync.service';
import { RateProviderService } from '../rates/rate-provider.service';
import { TCMB_REESKONT_AVANS_HISTORY } from '../rates/tcmb-reeskont-avans';
import { InterestTypeCode } from '../types/domain.types';

jest.mock('../../../common/fetch-with-timeout.util', () => ({ fetchWithTimeout: jest.fn() }));

/**
 * 3095 m.1 ve m.2/2 — senkronizasyonun yazdığı avans ve kanuni faiz satırı dönem sonunda KAPALIDIR: dayanak günü (31 Aralık / 30 Haziran)
 * görülmemiş dönem için oran yoktur, hesap ve belge durur. Dayanak günü sonradan görülürse eksik dönem tamamlanır; kayıtlı
 * satırın verdiği geçmiş sonuç değişmez. Gerçek oran deposu + gerçek okuyucu; yalnız TCMB yanıtı sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('RATE-SYNC-AVANS-ROWS DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
const describeDb = TEST_DB_URL ? describe : describe.skip;

const AVANS = InterestTypeCode.COMMERCIAL_AVANS_3095_2_2;
const LEGAL = InterestTypeCode.LEGAL_3095;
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
  /** `validTo` null = eski eşitlemenin bıraktığı açık uçlu, doğrulaması olmayan satır. */
  const store = (validFrom: string, validTo: string | null, annualRate: number, interestType = AVANS) =>
    db.rateSchedule.create({
      data: { ...(validTo ? SENTETIK_DOGRULAMA : {}), tenantId: officeId, interestType, validFrom: day(validFrom), validTo: validTo ? day(validTo) : null, annualRate, source: 'TCMB', versionHash: randomUUID() },
    });

  const iso = (tarih: string) => tarih.split('-').reverse().join('-');
  async function sync(today: string, ...given: Array<[string, string]>): Promise<number> {
    // İstek 01.01.2020'den başlar: tam yanıt, verilen ilk günden önceki bilinen değişiklikleri de içerir
    const items = given.length === 0 ? [] : [
      ...TCMB_REESKONT_AVANS_HISTORY.changes.filter((c) => c.from >= '2020-01-01' && c.from < iso(given[0][0])).map((c): [string, string] => [iso(c.from), String(c.avans)]),
      ...given,
    ];
    jest.useFakeTimers({ now: new Date(`${today}T09:00:00Z`), doNotFake: [...REAL_TIMERS] });
    (fetchWithTimeout as jest.Mock).mockImplementation(async (url: string) => ({
      ok: true,
      json: async () => ({ items: items.map(([Tarih, value]) => // reeskont = avans − 1 puan (TCMB tarihçesindeki son satırlar gibi)
        url.includes('TP.PY.AVANS') ? { Tarih, 'TP.PY.AVANS': value } : { Tarih, 'TP.PY.REESKONT': String(Number(value) - 1) }) }),
    }));
    return new RateSyncService(db as never, new RateScheduleService(db as never), { report } as never).syncRatesForTenant(officeId);
  }

  const rows = async (interestType = AVANS) =>
    (await db.rateSchedule.findMany({ where: { tenantId: officeId, interestType }, orderBy: { validFrom: 'asc' } })).map((r) => [
      r.validFrom.toISOString().slice(0, 10), r.validTo?.toISOString().slice(0, 10) ?? null, Number(r.annualRate),
    ]);
  const rateOn = async (date: string, interestType = AVANS): Promise<number | string> =>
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

  it('boş büroda içinde bulunulan yılın satırları kapalı, kaynaklı ve geçmişiyle yazılır; ertesi yıl için oran YOKTUR', async () => {
    expect(await sync('2026-12-18', ['20-12-2025', '39.75'], ['17-12-2026', '37.75'])).toBe(3);
    expect(await rows()).toEqual([
      ['2026-01-01', '2026-06-30', 0.3975],
      ['2026-07-01', '2026-12-31', 0.3975],
    ]);
    expect(await rows(LEGAL)).toEqual([['2026-07-31', '2026-12-31', 0.31]]);
    expect(await rateOn('2026-12-31')).toBe(0.3975);
    expect(await rateOn('2027-01-01')).toBe('RATE_NOT_FOUND');
    expect(await rateOn('2027-01-01', LEGAL)).toBe('RATE_NOT_FOUND');
    expect(report).not.toHaveBeenCalled();
    const [stored] = await db.rateSchedule.findMany({ where: { tenantId: officeId, interestType: LEGAL } });
    expect(stored).toMatchObject({ status: 'DOGRULANDI', verificationMethod: 'TCMB_VERI_SERVISINDEN_TURETILDI', verifiedAt: day('2026-12-18') });
    expect(stored.sourceUrl).toContain('tcmb.gov.tr');
    expect(await db.rateScheduleHistory.count({ where: { tenantId: officeId, action: 'EKLENDI', actor: 'RateSyncService' } })).toBe(3);
  });

  it('31 Aralık görülmeden 2027 durur ve hata kaydına yazılır; o günün oranı görülünce eksik dönem tamamlanır', async () => {
    await store('2026-01-01', '2026-12-31', 0.3975);
    await store('2026-07-31', '2026-12-31', 0.31, LEGAL);

    expect(await sync('2027-02-10', ['20-12-2025', '39.75'], ['17-12-2026', '37.75'])).toBe(0);
    expect(await rateOn('2027-02-10')).toBe('RATE_NOT_FOUND');
    expect(await rateOn('2027-02-10', LEGAL)).toBe('RATE_NOT_FOUND');
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0][0]).toMatchObject({ source: 'CRON', level: 'WARN', tenantId, metadata: { reasonCode: 'RATE_NOT_FOUND' } });
    expect(report.mock.calls[0][0].error.message).toContain('31.12.2026');

    // Yalnız sonraki değişikliğin görülmesi 31.12.2026 gününü görülmüş yapmaz (arada kaçan değişiklik olabilir)
    expect(await sync('2027-03-06', ['20-12-2025', '39.75'], ['17-12-2026', '37.75'], ['05-03-2027', '36.00'])).toBe(0);
    expect(await rateOn('2027-02-10')).toBe('RATE_NOT_FOUND');

    // 31.12.2026 görülünce 2027'nin oranı o günün oranıdır; 05.03.2027'deki yeni oran DEĞİLDİR
    expect(await sync('2027-03-06', ['20-12-2025', '39.75'], ['17-12-2026', '37.75'], ['31-12-2026', '37.75'], ['05-03-2027', '36.00'])).toBe(2);
    expect(await rateOn('2027-02-10')).toBe(0.3775);
    expect(await rateOn('2027-02-10', LEGAL)).toBe(0.294);
    expect(await rateOn('2026-12-31')).toBe(0.3975);
    expect(await rateOn('2027-07-01')).toBe('RATE_NOT_FOUND');

    // 30 Haziran görülünce (fark beş puanın altında) aynı oran ikinci yarıya sürer; yazılı satıra dokunulmaz
    expect(await sync('2027-07-05', ['20-12-2025', '39.75'], ['17-12-2026', '37.75'], ['31-12-2026', '37.75'], ['05-03-2027', '36.00'], ['30-06-2027', '36.00'], ['02-07-2027', '35.00'])).toBe(2);
    expect(await rows()).toEqual([
      ['2026-01-01', '2026-12-31', 0.3975],
      ['2027-01-01', '2027-06-30', 0.3775],
      ['2027-07-01', '2027-12-31', 0.3775],
    ]);
    expect(await rateOn('2028-01-01')).toBe('RATE_NOT_FOUND');
  });

  it('30 Haziran farkı beş puansa ikinci yarı yeni oranla kapalı yazılır; yinelenen koşu satır eklemez', async () => {
    await store('2027-01-01', '2027-06-30', 0.3775);
    await store('2027-01-01', '2027-06-30', 0.294, LEGAL);
    const items: Array<[string, string]> = [['17-12-2026', '37.75'], ['31-12-2026', '37.75'], ['20-05-2027', '32.75'], ['30-06-2027', '32.75'], ['02-07-2027', '32.00']];
    expect(await sync('2027-07-05', ...items)).toBe(2);
    expect(await sync('2027-07-06', ...items)).toBe(0);
    expect(await rows()).toEqual([
      ['2027-01-01', '2027-06-30', 0.3775],
      ['2027-07-01', '2027-12-31', 0.3275],
    ]);
  });

  it.each<[string, string, number, string, Array<[string, string, number]>]>([
    ['oranı doğru', '2026-01-01', 0.3975, '2027-03-06', []],
    // Eski satırla örtüşmeyen ilk yarı eklenir; örtüşen ikinci yarı düzeltme bekler
    ['oranı kural dışı', '2026-12-17', 0.3775, '2026-12-25', [['2026-01-01', '2026-06-30', 0.3975]]],
    ['dayanak günü hiç görülmedi', '2026-12-17', 0.3775, '2028-02-10', []],
  ])('ucu açık, doğrulanmamış eski avans satırı hesaba girmez, değiştirilmez ve bildirilir — %s', async (_name, from, rate, today, added) => {
    await store(from, null, rate);
    await store('2026-07-31', '2099-12-31', 0.31, LEGAL);
    expect(await sync(today, ['20-12-2025', '39.75'], ['17-12-2026', '37.75'])).toBe(added.length);
    expect(await rows()).toEqual([...added, [from, null, rate]]);
    expect(await rateOn(today)).toBe('RATE_NOT_FOUND');
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0][0].error.message).toContain(`${from.split('-').reverse().join('.')} gününden beri kayıtlı eski satırın`);
  });

  it('kayıtlı doğrulanmış satır kural oranından farklıysa değiştirilmez, bildirilir', async () => {
    await store('2026-01-01', '2026-12-31', 0.4225);
    await sync('2026-12-18', ['20-12-2025', '39.75'], ['17-12-2026', '37.75']);
    expect(await rows()).toEqual([['2026-01-01', '2026-12-31', 0.4225]]);
    expect(report.mock.calls[0][0].error.message).toMatch(/%42,25.*%39,75 olmalı/);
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
