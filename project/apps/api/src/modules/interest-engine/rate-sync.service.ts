import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../../prisma/prisma.service';
import { RateScheduleService } from './rate-schedule.service';
import { InterestTypeCode, RateSourceType } from './types';
import { derive3095RateRows, type TcmbRateChange } from './rates/derive-3095-rates';
import { fetchWithTimeout } from '../../common/fetch-with-timeout.util';
import { SCHEDULER_TIMEZONE } from '../../common/scheduler-timezone';
import { reportCronJobFailure } from '../../common/cron-failure-reporting';
import { runWithOverlapGuard } from '../../common/scheduler-overlap-guard';
import { IntegrationErrorReporter } from '../error-log/integration-error-reporter';
import { ACTIVE_TENANT_WHERE } from '../tenant/tenant-lifecycle';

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
      const avansAdded = await this.syncAvansRate(tenantId);
      addedCount += avansAdded ? 1 : 0;

      // 2. Mevduat faizleri
      addedCount += await this.syncMevduatRates(tenantId);
    } catch (error) {
      this.logger.warn(`Tenant ${tenantId} sync hatası: ${error}`);
    }

    return addedCount;
  }

  /**
   * Avans faizi (3095 md. 2/2) — TCMB değişikliği doğrudan yazılmaz: takvim yılı / 30 Haziran kuralıyla türetilen dönem satırı
   * eklenir. Dayanak günü serinin son gözleminden sonraysa satır üretilmez. Geçmiş dönemin sonucunu değiştirecek satır da
   * eklenmez (yalnız günlüğe yazılır); kayıtlı satır hiçbir durumda düzeltilmez.
   */
  private async syncAvansRate(tenantId: string): Promise<boolean> {
    const apiKey = process.env.TCMB_EVDS_API_KEY;

    if (!apiKey) {
      this.logger.debug('TCMB_EVDS_API_KEY tanımlı değil, avans sync atlanıyor');
      return false;
    }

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
      if (changes.length === 0) return false;

      const interestType = InterestTypeCode.COMMERCIAL_AVANS_3095_2_2;
      const row = derive3095RateRows(interestType, { changes, observedThrough: changes[changes.length - 1].from }).pop();
      if (!row) return false;

      const newest = await this.prisma.rateSchedule.findFirst({ where: { tenantId, interestType }, orderBy: { validFrom: 'desc' } });
      if (newest) {
        const periodStart = new Date(row.validFrom);
        if (newest.validFrom >= periodStart) return false;
        if (Date.now() - periodStart.getTime() > RateSyncService.LATE_ROW_DAYS * 86_400_000) {
          this.logger.warn(`Avans oranı ${row.validFrom} dönemi için kayıtlı değil; geçmiş hesapları değiştireceği için otomatik eklenmedi (büro ${tenantId})`);
          return false;
        }
      }
      return await this.rateSchedule.addRateIfNew(
        {
          interestType,
          validFrom: row.validFrom,
          annualRate: row.annualRate,
          source: RateSourceType.TCMB,
          sourceRef: `TCMB EVDS ${row.basisDate} (3095 md. 2/2)`,
        },
        tenantId,
      );
    } catch (error) {
      this.logger.warn(`Avans rate sync failed: ${error}`);
    }

    return false;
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
