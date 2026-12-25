import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../../prisma/prisma.service';
import { RateScheduleService } from './rate-schedule.service';
import { InterestTypeCode, RateSourceType } from './types';
import { derive3095RateRows, type DerivedRateRow, type TcmbRateChange } from './rates/derive-3095-rates';
import { fetchWithTimeout } from '../../common/fetch-with-timeout.util';
import { SCHEDULER_TIMEZONE } from '../../common/scheduler-timezone';
import { turkeyToday } from '../../common/turkey-calendar';
import { reportCronJobFailure } from '../../common/cron-failure-reporting';
import { runWithOverlapGuard } from '../../common/scheduler-overlap-guard';
import { IntegrationErrorReporter } from '../error-log/integration-error-reporter';
import { ACTIVE_TENANT_WHERE } from '../tenant/tenant-lifecycle';

const trDay = (iso: string): string => iso.split('-').reverse().join('.');
const trPercent = (rate: number): string => `%${(rate * 100).toFixed(2).replace('.', ',')}`;

/** Tam yıl satırı iki yarıya bölünür: ilk yarısı önceden yazılmışsa ikinci yarı, yazılı satıra dokunmadan eklenir. */
const splitHalfYears = (row: DerivedRateRow): DerivedRateRow[] => {
  const year = row.validFrom.slice(0, 4);
  return row.validFrom <= `${year}-06-30` && row.validTo > `${year}-06-30`
    ? [{ ...row, validTo: `${year}-06-30` }, { ...row, validFrom: `${year}-07-01` }]
    : [row];
};

/**
 * TCMB Faiz Oranı Senkronizasyon Servisi
 * 
 * TCMB EVDS API veya web scraping ile faiz oranlarını otomatik günceller.
 */
@Injectable()
export class RateSyncService {
  private readonly logger = new Logger(RateSyncService.name);

  /** Dönem başından bu kadar gün sonrasına dek gelen satır yeni dönemin satırı sayılır. */
  private static readonly LATE_ROW_DAYS = 31;

  // TCMB EVDS API endpoints
  private readonly EVDS_BASE_URL = 'https://evds2.tcmb.gov.tr/service/evds';

  // Faiz oranı serileri
  private readonly RATE_SERIES = {
    REESKONT: 'TP.PY.REESKONT',
    AVANS: 'TP.PY.AVANS',
    MEVDUAT_TL: 'TP.TRY.MT01',
    MEVDUAT_USD: 'TP.USD.MT01',
    MEVDUAT_EUR: 'TP.EUR.MT01',
    KAMU_MEVDUAT_TL: 'TP.TRY.KMT01',
    KAMU_MEVDUAT_USD: 'TP.USD.KMT01',
    KAMU_MEVDUAT_EUR: 'TP.EUR.KMT01',
  };

  constructor(
    private readonly prisma: PrismaService,
    private readonly rateSchedule: RateScheduleService,
    private readonly errorReporter: IntegrationErrorReporter,
  ) {}

  /**
   * Günlük TCMB faiz oranı senkronizasyonu
   * Her gün 09:30'da çalışır (TCMB duyurularından sonra)
   */
  @Cron('30 9 * * *', { name: 'RateSyncService.syncTcmbRates', timeZone: SCHEDULER_TIMEZONE })
  async syncTcmbRates(): Promise<void> {
    const result = await runWithOverlapGuard('RateSyncService.syncTcmbRates', async () => {
      this.logger.log('TCMB faiz oranı senkronizasyonu başlıyor...');

      try {
        // C15 PR-4A: yalnız ACTIVE tenant'ların office'leri — non-ACTIVE tenant'a
        // per-tenant RateSchedule yazımı ve tenant başına EVDS çağrısı yapılmaz.
        // (Bu motorda "tenant.id" = Office.id; predicate Office->Tenant ilişkisindedir.)
        const tenants = await this.prisma.office.findMany({
          where: { tenant: ACTIVE_TENANT_WHERE },
          select: { id: true },
        });

        for (const tenant of tenants) {
          await this.syncRatesForTenant(tenant.id);
        }

        this.logger.log('TCMB faiz oranı senkronizasyonu tamamlandı');
      } catch (error) {
        this.logger.error(`TCMB sync hatası: ${error instanceof Error ? error.message : error}`);
        reportCronJobFailure(this.errorReporter, 'rateSync.syncTcmbRates', error);
      }
    });
    if (result === 'SKIPPED_ALREADY_RUNNING') {
      this.logger.warn('[scheduler] RateSyncService.syncTcmbRates already running, skipping');
    }
  }

  /**
   * Aylık mevduat faizi senkronizasyonu
   * Her ayın 2. günü 10:00'da çalışır
   */
  @Cron('0 10 2 * *', { name: 'RateSyncService.syncMonthlyMevduatRates', timeZone: SCHEDULER_TIMEZONE })
  async syncMonthlyMevduatRates(): Promise<void> {
    const result = await runWithOverlapGuard('RateSyncService.syncMonthlyMevduatRates', async () => {
      this.logger.log('Aylık mevduat faizi senkronizasyonu başlıyor...');

      try {
        const tenants = await this.prisma.office.findMany({
          where: { tenant: ACTIVE_TENANT_WHERE }, // C15 PR-4A: yalnız ACTIVE tenant office'leri
          select: { id: true },
        });

        for (const tenant of tenants) {
          await this.syncMevduatRates(tenant.id);
        }
      } catch (error) {
        this.logger.error(`Mevduat sync hatası: ${error instanceof Error ? error.message : error}`);
        reportCronJobFailure(this.errorReporter, 'rateSync.syncMonthlyMevduatRates', error);
      }
    });
    if (result === 'SKIPPED_ALREADY_RUNNING') {
      this.logger.warn('[scheduler] RateSyncService.syncMonthlyMevduatRates already running, skipping');
    }
  }

  /**
   * Manuel senkronizasyon tetikleyici
   */
  async syncRatesForTenant(tenantId: string): Promise<number> {
    let addedCount = 0;

    try {
      // 1. Avans faizi (ticari temerrüt için)
      addedCount += await this.syncAvansRate(tenantId);

      // 2. Mevduat faizleri
      addedCount += await this.syncMevduatRates(tenantId);
    } catch (error) {
      this.logger.warn(`Tenant ${tenantId} sync hatası: ${error}`);
    }

    return addedCount;
  }

  /**
   * Avans faizi (3095 md. 2/2) — TCMB değişikliği doğrudan yazılmaz: takvim yılı / 30 Haziran kuralıyla türetilen dönem
   * satırları KAPALI (validTo dolu) eklenir. Dayanak günü serinin son gözleminden sonraysa satır üretilmez; o dönemde hesap
   * ve belge durur, durum hata kaydına yazılır. Kaçan dönem, dayanak günü görülünce tamamlanır. Kayıtlı satırın kapsadığı
   * geçmiş dönemin sonucunu değiştirecek satır eklenmez; kayıtlı satır burada düzeltilmez. Koşu sonunda BUGÜN geçerli olan
   * satır denetlenir: yoksa, süresi dolmuşsa ya da kuralla doğrulanamıyorsa hata kaydına yazılır.
   */
  private async syncAvansRate(tenantId: string): Promise<number> {
    const apiKey = process.env.TCMB_EVDS_API_KEY;

    if (!apiKey) {
      this.logger.debug('TCMB_EVDS_API_KEY tanımlı değil, avans sync atlanıyor');
      return 0;
    }

    let addedCount = 0;
    try {
      const response = await this.fetchEvdsData(this.RATE_SERIES.AVANS, apiKey);
      const changes: TcmbRateChange[] = (response?.items ?? [])
        .map((item: Record<string, string>) => ({
          from: this.parseEvdsDate(item.Tarih),
          reeskont: Number.NaN,
          avans: parseFloat(item[this.RATE_SERIES.AVANS]),
        }))
        .filter((change: TcmbRateChange) => change.avans > 0)
        .sort((a: TcmbRateChange, b: TcmbRateChange) => a.from.localeCompare(b.from));
      const interestType = InterestTypeCode.COMMERCIAL_AVANS_3095_2_2;
      const today = turkeyToday();
      const stored = await this.prisma.rateSchedule.findFirst({ where: { tenantId, interestType }, orderBy: { validFrom: 'desc' } });
      let newest = stored && {
        validFrom: stored.validFrom.toISOString().slice(0, 10),
        validTo: stored.validTo?.toISOString().slice(0, 10) ?? null,
        annualRate: Number(stored.annualRate),
      };
      const since = newest?.validFrom ?? `${Number(today.slice(0, 4)) - 1}-12-31`;
      const derived = derive3095RateRows(interestType, { changes, observedThrough: changes[changes.length - 1]?.from ?? '' });
      const candidates = derived.flatMap(splitHalfYears).filter((row) => row.validFrom > since);
      let mismatchReported = false;

      for (const row of candidates) {
        const covered = newest != null && (newest.validTo == null || newest.validTo >= row.validFrom);
        if (covered && newest!.annualRate === row.annualRate) continue;
        if (covered && Date.now() - new Date(row.validFrom).getTime() > RateSyncService.LATE_ROW_DAYS * 86_400_000) {
          await this.reportAvansProblem(
            tenantId,
            `${trDay(row.validFrom)} döneminin avans oranı kayıtlı satırdan farklı; geçmiş hesapları değiştireceği için otomatik eklenmedi. Oran tablosu elle denetlenmeli.`,
          );
          mismatchReported = true;
          continue;
        }
        const added = await this.rateSchedule.addRateIfNew(
          {
            interestType,
            validFrom: row.validFrom,
            validTo: row.validTo,
            annualRate: row.annualRate,
            source: RateSourceType.TCMB,
            sourceRef: `TCMB EVDS ${row.basisDate} (3095 md. 2/2)`,
          },
          tenantId,
        );
        if (added) addedCount += 1;
        newest = row;
      }

      const problem = mismatchReported ? null : await this.currentAvansProblem(tenantId, today, derived);
      if (problem) await this.reportAvansProblem(tenantId, problem);
    } catch (error) {
      this.logger.warn(`Avans rate sync failed: ${error}`);
    }

    return addedCount;
  }

  /** Bugün hesapta kullanılan avans satırının sorunu (hesap motoruyla aynı seçim: en geç başlayan satır); sorun yoksa null. */
  private async currentAvansProblem(tenantId: string, today: string, derived: readonly DerivedRateRow[]): Promise<string | null> {
    const row = await this.prisma.rateSchedule.findFirst({
      where: { tenantId, interestType: InterestTypeCode.COMMERCIAL_AVANS_3095_2_2, validFrom: { lte: new Date(today) } },
      orderBy: { validFrom: 'desc' },
    });
    const stops = 'TCMB serisinde dönemin dayanak günü henüz görülmedi. Bu dönemde ticari faiz hesabı ve takip belgesi üretilmez.';
    if (!row) return `Büronun oran tablosunda bugün geçerli avans faizi oranı yok: ${stops}`;
    const validTo = row.validTo?.toISOString().slice(0, 10);
    if (validTo != null && validTo < today) return `Avans faizi oranı ${trDay(validTo)} gününden sonrası için kayıtlı değil: ${stops}`;

    const from = trDay(row.validFrom.toISOString().slice(0, 10));
    const expected = derived.find((period) => period.validFrom <= today && today <= period.validTo);
    if (expected && expected.annualRate !== Number(row.annualRate)) {
      return `${from} gününden beri kayıtlı avans oranı (${trPercent(Number(row.annualRate))}) ${trDay(expected.validFrom)} döneminin oranından farklı: kurala göre ${trPercent(expected.annualRate)} olmalı. Hesaplar kayıtlı oranı kullanıyor; oran tablosu elle denetlenmeli.`;
    }
    if (!expected && validTo == null) {
      return `${from} gününden beri kayıtlı, bitiş tarihi olmayan avans oranı (${trPercent(Number(row.annualRate))}) içinde bulunulan dönem için doğrulanamadı: TCMB serisinde dönemin dayanak günü henüz görülmedi. Hesaplar bu oranı kullanmaya devam ediyor; oran tablosu elle denetlenmeli.`;
    }
    return null;
  }

  /** Yöneticinin hata kaydı ekranında görünür; aynı ileti yinelenen koşuda tek kayıtta toplanır. */
  private async reportAvansProblem(officeId: string, message: string): Promise<void> {
    this.logger.warn(`${message} (büro ${officeId})`);
    const office = await this.prisma.office.findUnique({ where: { id: officeId }, select: { tenantId: true } });
    await this.errorReporter.report({
      source: 'CRON',
      operation: 'rateSync.syncAvansRate',
      level: 'WARN',
      error: new Error(message),
      tenantId: office?.tenantId,
      metadata: { reasonCode: 'RATE_NOT_FOUND' },
    });
  }

  /**
   * Mevduat faizleri senkronizasyonu
   */
  private async syncMevduatRates(tenantId: string): Promise<number> {
    const apiKey = process.env.TCMB_EVDS_API_KEY;
    let addedCount = 0;

    if (!apiKey) {
      this.logger.debug('TCMB_EVDS_API_KEY tanımlı değil, mevduat sync atlanıyor');
      return 0;
    }

    const mevduatTypes = [
      { series: this.RATE_SERIES.MEVDUAT_TL, type: InterestTypeCode.MEVDUAT_TL_BANKALARCA },
      { series: this.RATE_SERIES.MEVDUAT_USD, type: InterestTypeCode.MEVDUAT_USD_BANKALARCA },
      { series: this.RATE_SERIES.MEVDUAT_EUR, type: InterestTypeCode.MEVDUAT_EUR_BANKALARCA },
      { series: this.RATE_SERIES.KAMU_MEVDUAT_TL, type: InterestTypeCode.MEVDUAT_TL_KAMU },
      { series: this.RATE_SERIES.KAMU_MEVDUAT_USD, type: InterestTypeCode.MEVDUAT_USD_KAMU },
      { series: this.RATE_SERIES.KAMU_MEVDUAT_EUR, type: InterestTypeCode.MEVDUAT_EUR_KAMU },
    ];

    for (const { series, type } of mevduatTypes) {
      try {
        const response = await this.fetchEvdsData(series, apiKey);

        if (response?.items?.length > 0) {
          const latest = response.items[response.items.length - 1];
          const rateValue = latest[series];

          if (rateValue) {
            const rate = parseFloat(rateValue) / 100;
            const date = this.parseEvdsDate(latest.Tarih);

            const added = await this.rateSchedule.addRateIfNew(
              {
                interestType: type,
                validFrom: date,
                annualRate: rate,
                source: RateSourceType.TCMB,
                sourceRef: `TCMB EVDS ${latest.Tarih}`,
              },
              tenantId,
            );

            if (added) addedCount++;
          }
        }
      } catch (error) {
        this.logger.warn(`${type} sync failed: ${error}`);
      }
    }

    return addedCount;
  }

  /**
   * EVDS API'den veri çek
   */
  private async fetchEvdsData(seriesCode: string, apiKey: string): Promise<any> {
    const today = new Date();
    const startDate = '01-01-2020';
    const endDate = `${today.getDate().toString().padStart(2, '0')}-${(today.getMonth() + 1).toString().padStart(2, '0')}-${today.getFullYear()}`;

    const url = `${this.EVDS_BASE_URL}?series=${seriesCode}&startDate=${startDate}&endDate=${endDate}&type=json&key=${apiKey}`;

    const response = await fetchWithTimeout(url, {
      headers: { Accept: 'application/json' },
    }, 15_000); // EVDS API — 15s timeout

    if (!response.ok) {
      throw new Error(`EVDS API error: ${response.status}`);
    }

    return response.json();
  }

  /**
   * EVDS tarih formatını ISO'ya çevir
   */
  private parseEvdsDate(dateStr: string): string {
    // Format: "01-01-2024" -> "2024-01-01"
    const [day, month, year] = dateStr.split('-');
    return `${year}-${month}-${day}`;
  }
}
