import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../../prisma/prisma.service';
import { RateScheduleService, RateWriteRefusedError } from './rate-schedule.service';
import { InterestTypeCode } from './types';
import { derive3095RateRows, newYearRateNote, type DerivedRateRow, type TcmbRateChange, type TcmbRateHistory } from './rates/derive-3095-rates';
import { derivedVerifiedRate, RATE_VERIFICATION_METHOD, trDay, type Derived3095Type } from './rates/verified-rate-catalog';
import { TCMB_REESKONT_AVANS_HISTORY } from './rates/tcmb-reeskont-avans';
import { diffRateTable } from './rates/rate-table-diff';
import { RATE_ROW_SELECT, toStoredRateRow, type StoredRateRow } from './rates/rate-schedule-reader';
import { addIsoDays, isUsableRateRow, RATE_STATUS, rateRowOn } from './rates/rate-selection';
import { fetchWithTimeout } from '../../common/fetch-with-timeout.util';
import { SCHEDULER_TIMEZONE } from '../../common/scheduler-timezone';
import { turkeyToday } from '../../common/turkey-calendar';
import { reportCronJobFailure } from '../../common/cron-failure-reporting';
import { runWithOverlapGuard } from '../../common/scheduler-overlap-guard';
import { IntegrationErrorReporter } from '../error-log/integration-error-reporter';
import { ACTIVE_TENANT_WHERE } from '../tenant/tenant-lifecycle';

const trPercent = (rate: number): string => `%${(rate * 100).toFixed(2).replace('.', ',')}`;

/** Tam yıl satırı iki yarıya bölünür: ilk yarısı önceden yazılmışsa ikinci yarı, yazılı satıra dokunmadan eklenir. */
const splitHalfYears = (row: DerivedRateRow): DerivedRateRow[] => {
  const year = row.validFrom.slice(0, 4);
  return row.validFrom <= `${year}-06-30` && row.validTo > `${year}-06-30`
    ? [{ ...row, validTo: `${year}-06-30` }, { ...row, validFrom: `${year}-07-01` }]
    : [row];
};

const RATE_NAMES: Record<Derived3095Type, string> = {
  [InterestTypeCode.COMMERCIAL_AVANS_3095_2_2]: 'avans faizi',
  [InterestTypeCode.LEGAL_3095]: 'kanuni faiz',
};

/** Servisten istenen ilk gün. */
const SERIES_START = '2020-01-01';

/** Otomatik okuma başarısız: ileti yöneticinin hata kaydında aynen görünür (adres, anahtar ve ham yanıt içermez). */
class TcmbSourceError extends Error {}

const MANUAL_ENTRY = 'Oranlar otomatik güncellenmiyor; yeni dönemin oranı TCMB sayfasından ve Resmî Gazete\'den doğrulanarak elle girilmelidir.';

/**
 * TCMB reeskont ve avans oranlarından 3095 sayılı Kanun'un dönem satırlarını (avans m.2/2 + kanuni faiz m.1) ekler.
 *
 * Yalnız TCMB veri servisi gerçekten veri döndürdüğünde yazar. Anahtar yoksa, servis veri yerine web sayfası döndürüyorsa ya da
 * yanıt kayıtlı resmî tarihçeyle uyuşmuyorsa hiçbir şey yazılmaz ve yöneticiye uyarı düşer. (27.12.2026 ölçümü: bilinen adres
 * başka bir siteye yönleniyor ve JSON vermiyor; servis bugün çalışır kabul edilmez.) Elle giriş: scripts/seed-interest-rates.ts.
 */
@Injectable()
export class RateSyncService {
  private readonly logger = new Logger(RateSyncService.name);

  private readonly EVDS_BASE_URL = 'https://evds2.tcmb.gov.tr/service/evds';
  private readonly RATE_SERIES = { REESKONT: 'TP.PY.REESKONT', AVANS: 'TP.PY.AVANS' } as const;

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

        if (tenants.length > 0) {
          const source = await this.readTcmbHistory();
          for (const tenant of tenants) {
            // Bir büronun hatası ötekilerin satırını engellemez
            try {
              await this.syncRatesForTenant(tenant.id, source);
            } catch (error) {
              this.logger.error(`TCMB sync hatası (büro ${tenant.id}): ${error instanceof Error ? error.name : 'bilinmeyen hata'}`);
              reportCronJobFailure(this.errorReporter, 'rateSync.syncTcmbRates', error);
            }
          }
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
   * Mevduat faizi: ne otomatik kaynak ne elle giriş yolu vardır; tür desteklenmez. Eskiden serinin son değeri bitiş tarihi
   * olmadan yazılıyordu; bitişi ve doğrulaması olmayan satır hesaba girmediği için artık yazılmaz, durum yöneticiye ayda bir bildirilir.
   */
  @Cron('0 10 2 * *', { name: 'RateSyncService.syncMonthlyMevduatRates', timeZone: SCHEDULER_TIMEZONE })
  async syncMonthlyMevduatRates(): Promise<void> {
    const result = await runWithOverlapGuard('RateSyncService.syncMonthlyMevduatRates', async () => {
      try {
        const tenants = await this.prisma.office.findMany({
          where: { tenant: ACTIVE_TENANT_WHERE }, // C15 PR-4A: yalnız ACTIVE tenant office'leri
          select: { id: true },
        });
        for (const tenant of tenants) {
          await this.warn(tenant.id, 'rateSync.syncMonthlyMevduatRates',
            'Bankalarca uygulanan en yüksek mevduat faizi türleri şu anda desteklenmiyor: oran kaynağı ve giriş yolu yok. Bu türlerin seçildiği alacakta faiz hesaplanmaz, faize dayanan belge üretilmez.');
        }
      } catch (error) {
        this.logger.error(`Mevduat denetimi hatası: ${error instanceof Error ? error.message : error}`);
        reportCronJobFailure(this.errorReporter, 'rateSync.syncMonthlyMevduatRates', error);
      }
    });
    if (result === 'SKIPPED_ALREADY_RUNNING') {
      this.logger.warn('[scheduler] RateSyncService.syncMonthlyMevduatRates already running, skipping');
    }
  }

  /**
   * Bir büronun (`Office.id`) avans ve kanuni faiz satırları. Dayanak günü (31 Aralık / 30 Haziran) görülmemiş dönem yazılmaz;
   * o dönemde hesap ve belge durur. Eski (doğrulanmamış ya da farklı oranlı) satırla örtüşen dönem de yazılmaz, bildirilir:
   * kayıtlı satır burada düzeltilmez. Bulunan sorunların tamamı tek uyarıda toplanır.
   *
   * @returns eklenen satır sayısı
   */
  async syncRatesForTenant(tenantId: string, source?: TcmbRateHistory | TcmbSourceError): Promise<number> {
    const history = source ?? (await this.readTcmbHistory());
    const problems: string[] = history instanceof TcmbSourceError ? [history.message] : [];
    let added = 0;
    for (const interestType of [InterestTypeCode.COMMERCIAL_AVANS_3095_2_2, InterestTypeCode.LEGAL_3095] as const) {
      try {
        added += await this.syncDerivedType(tenantId, interestType, history instanceof TcmbSourceError ? null : history, problems);
      } catch (error) {
        if (!(error instanceof RateWriteRefusedError)) throw error;
        problems.push(error.message);
      }
    }
    if (problems.length > 0) await this.warn(tenantId, 'rateSync.syncTcmbRates', problems.join(' '));
    return added;
  }

  private async syncDerivedType(tenantId: string, interestType: Derived3095Type, history: TcmbRateHistory | null, problems: string[]): Promise<number> {
    const today = turkeyToday();
    const name = RATE_NAMES[interestType];
    const readRows = async () => (await this.prisma.rateSchedule.findMany({
      where: { tenantId, interestType }, orderBy: { validFrom: 'asc' }, select: RATE_ROW_SELECT,
    })).map(toStoredRateRow);
    let stored = await readRows();
    let added = 0;

    if (history) {
      const newest = stored.filter(isUsableRateRow).pop();
      const since = newest?.validFrom ?? `${Number(today.slice(0, 4)) - 1}-12-31`;
      const candidates = derive3095RateRows(interestType, history)
        .flatMap(splitHalfYears)
        .filter((row) => row.validFrom > since || (row.validFrom <= today && today <= row.validTo))
        .map((row) => derivedVerifiedRate(interestType, row, history, today, RATE_VERIFICATION_METHOD.EVDS));
      const diff = diffRateTable(stored, candidates);
      for (const rate of diff.additions) {
        await this.rateSchedule.addRate(rate, tenantId, { actor: 'RateSyncService' });
        added += 1;
      }
      const wrong = diff.stale.filter(({ row, problem }) => problem === 'ORAN_FARKLI' && isUsableRateRow(row));
      for (const { row, expected } of wrong) {
        problems.push(`${trDay(row.validFrom)} gününde başlayan kayıtlı ${name} oranı (${trPercent(row.annualRate)}) kurala göre bulunan orandan farklı: ${expected.map(trPercent).join(' ve ')} olmalı. Hesaplar kayıtlı oranı kullanıyor; oran tablosu elle denetlenmeli.`);
      }
      if (added > 0) stored = await readRows();
    }

    const problem = this.currentProblem(stored, today, name);
    if (problem) problems.push(problem);
    return added;
  }

  /** Bugün için hesabın kullanabileceği satır yoksa nedeni (hesap motoruyla aynı seçim kuralı); varsa null. */
  private currentProblem(stored: readonly StoredRateRow[], today: string, name: string): string | null {
    const usable = stored.filter(isUsableRateRow);
    if (rateRowOn(today, usable)) return null;
    const last = usable.filter((row) => row.validFrom <= today).pop();
    const old = stored.filter((row) => row.status !== RATE_STATUS.SUPERSEDED && !isUsableRateRow(row) && row.validFrom <= today && (row.validTo == null || row.validTo >= today)).pop();
    const year = Number(today.slice(0, 4));
    const basis = today.slice(5) >= '07-01' ? `30.06.${year} ya da 31.12.${year - 1}` : `31.12.${year - 1}`;
    return `Bugün geçerli, doğrulanmış ${name} oranı yok${last?.validTo ? `; son satır ${trDay(last.validTo)} gününde bitti` : ''}. `
      + (old ? `${trDay(old.validFrom)} gününden beri kayıtlı eski satırın (${trPercent(old.annualRate)}) bitiş tarihi ya da resmî kaynak doğrulaması olmadığından kullanılmıyor. ` : '')
      + `Yeni satır için ${basis} günkü TCMB oranı görülmelidir. `
      + (today.slice(5) < '07-01' ? `${newYearRateNote(year)} ` : '')
      + `Bu dönemde ${name} hesabı ve bu faize dayanan belge üretilmez.`;
  }

  /** Yöneticinin hata kaydı ekranında görünür; aynı ileti yinelenen koşuda tek kayıtta toplanır. */
  private async warn(officeId: string, operation: string, message: string): Promise<void> {
    this.logger.warn(`${message} (büro ${officeId})`);
    const office = await this.prisma.office.findUnique({ where: { id: officeId }, select: { tenantId: true } });
    await this.errorReporter.report({
      source: 'CRON',
      operation,
      level: 'WARN',
      error: new Error(message),
      tenantId: office?.tenantId,
      metadata: { reasonCode: 'RATE_NOT_FOUND' },
    });
  }

  /**
   * İki serinin ortak tarihçesi ya da neden okunamadığı. Eksik yanıt kullanılmaz: iki seri aynı günleri içermeli ve depodaki
   * resmî tarihçenin istenen dönemdeki her değişikliğini doğrulamalıdır. Tarihçenin gördüğü günlerde tarihçe esastır; sonrası
   * yanıttan eklenir. Dayanak günü (31 Aralık / 30 Haziran) yanıtta açıkça yoksa tarihçe ondan önceki günde biter: sonraki bir
   * günün oranı dayanak gününün oranını kanıtlamaz.
   */
  private async readTcmbHistory(): Promise<TcmbRateHistory | TcmbSourceError> {
    const apiKey = process.env.TCMB_EVDS_API_KEY;
    if (!apiKey) return new TcmbSourceError(`TCMB veri servisi anahtarı tanımlı değil. ${MANUAL_ENTRY}`);
    try {
      const [avans, reeskont] = [await this.fetchSeries(this.RATE_SERIES.AVANS, apiKey), await this.fetchSeries(this.RATE_SERIES.REESKONT, apiKey)];
      const days = [...new Set([...avans.keys(), ...reeskont.keys()])].sort();
      if (days.length === 0) throw new TcmbSourceError(`TCMB veri servisi reeskont ve avans oranı döndürmedi. ${MANUAL_ENTRY}`);
      const oneSided = days.find((day) => !avans.has(day) || !reeskont.has(day));
      if (oneSided) {
        throw new TcmbSourceError(`TCMB veri servisinin yanıtı eksik: ${trDay(oneSided)} günü reeskont ve avans serilerinin yalnız birinde var. ${MANUAL_ENTRY}`);
      }
      const changes: TcmbRateChange[] = days.map((from) => ({ from, reeskont: reeskont.get(from)!, avans: avans.get(from)! }));
      const known = TCMB_REESKONT_AVANS_HISTORY;
      for (const change of changes) {
        if (change.from > known.observedThrough) break;
        const official = known.changes.filter((row) => row.from <= change.from).pop();
        if (official && (official.avans !== change.avans || official.reeskont !== change.reeskont)) {
          throw new TcmbSourceError(`TCMB veri servisinin ${trDay(change.from)} günü için verdiği oran, kayıtlı resmî tarihçeyle uyuşmuyor. ${MANUAL_ENTRY}`);
        }
      }
      const unconfirmed = known.changes.find((row, i) => {
        const end = known.changes[i + 1] ? addIsoDays(known.changes[i + 1].from, -1) : known.observedThrough;
        return row.from >= SERIES_START && !days.some((day) => row.from <= day && day <= end);
      });
      if (unconfirmed) {
        throw new TcmbSourceError(`TCMB veri servisinin yanıtı eksik: ${trDay(unconfirmed.from)} günlü bilinen oran değişikliğini içermiyor. ${MANUAL_ENTRY}`);
      }

      const lastDay = days[days.length - 1];
      let observedThrough = lastDay > known.observedThrough ? lastDay : known.observedThrough;
      for (let year = Number(known.observedThrough.slice(0, 4)); year <= Number(lastDay.slice(0, 4)); year += 1) {
        const unseen = [`${year}-06-30`, `${year}-12-31`].find((day) => day > known.observedThrough && day <= observedThrough && !avans.has(day));
        if (unseen) {
          observedThrough = addIsoDays(unseen, -1);
          break;
        }
      }
      return { changes: [...known.changes, ...changes.filter((change) => change.from > known.observedThrough)], observedThrough };
    } catch (error) {
      return error instanceof TcmbSourceError ? error : new TcmbSourceError(`TCMB veri servisine ulaşılamadı. ${MANUAL_ENTRY}`);
    }
  }

  /** Gün → yüzde. Değeri boş gün "görülmemiş" sayılır. */
  private async fetchSeries(series: string, apiKey: string): Promise<Map<string, number>> {
    const [year, month, day] = turkeyToday().split('-');
    // Anahtar adres satırındadır; yönlendirme izlenmez ki başka adrese taşınmasın
    const url = `${this.EVDS_BASE_URL}?series=${series}&startDate=${SERIES_START.split('-').reverse().join('-')}&endDate=${day}-${month}-${year}&type=json&key=${apiKey}`;
    const response = await fetchWithTimeout(url, { headers: { Accept: 'application/json' }, redirect: 'manual' }, 15_000);
    const redirected = response.redirected || (response.status >= 300 && response.status < 400);
    if (!response.ok && !redirected) throw new TcmbSourceError(`TCMB veri servisi hata döndürdü (${response.status}). ${MANUAL_ENTRY}`);
    const body = redirected ? null : await response.json().catch(() => null);
    if ( !Array.isArray(body?.items)) {
      throw new TcmbSourceError(`TCMB veri servisi veri yerine başka bir sayfa döndürdü; servis adresi değişmiş olabilir. ${MANUAL_ENTRY}`);
    }
    // Alan adının noktalı mı alt çizgili mi geldiği gerçek yanıtla ölçülmedi: ikisi de okunur
    const values = new Map<string, number>();
    for (const item of body.items as Array<Record<string, string | null>>) {
      const value = Number.parseFloat(String(item[series] ?? item[series.replace(/\./g, '_')] ?? ''));
      if (/^\d{2}-\d{2}-\d{4}$/.test(item.Tarih ?? '') && value > 0) values.set(this.parseEvdsDate(item.Tarih!), value);
    }
    return values;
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
