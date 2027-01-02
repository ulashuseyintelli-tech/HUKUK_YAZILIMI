import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../../prisma/prisma.service';
import { RateWriteRefusedError } from './rate-schedule.service';
import { InterestTypeCode } from './types';
import { derive3095RateRows, newYearRateNote, splitHalfYears, type TcmbRateChange, type TcmbRateHistory } from './rates/derive-3095-rates';
import { OfficialPageError, parseReeskontAvansPage, parseTtk1530Page } from './rates/official-rate-pages';
import { MINIMUM_RECOVERY_KIND, minimumRecoveryCandidates, PROPOSAL_ORIGIN, rateCandidate, type OfficialValueCandidate } from './rates/rate-candidates';
import { RateSourceType } from './rates/rate-entry.entity';
import { isOfficialRateCheckEnabled, RateProposalService, type SourceDocumentInput } from './rates/rate-proposal.service';
import { derivedVerifiedRate, RATE_CALCULATION_METHOD, RATE_VERIFICATION_METHOD, trDay, verifiedRateCatalog, type Derived3095Type } from './rates/verified-rate-catalog';
import { TCMB_REESKONT_AVANS_HISTORY, TCMB_REESKONT_AVANS_PAGE } from './rates/tcmb-reeskont-avans';
import { TTK_1530_PAGE, TTK_1530_RATE_TABLE } from './rates/ttk-1530-rate-table';
import { diffRateTable } from './rates/rate-table-diff';
import { RATE_ROW_SELECT, toStoredRateRow, type StoredRateRow } from './rates/rate-schedule-reader';
import { addIsoDays, isUsableRateRow, RATE_STATUS, rateRowOn } from './rates/rate-selection';
import { fetchWithTimeout } from '../../common/fetch-with-timeout.util';
import { readLimitedBody, ResponseBodyTooLargeError } from '../../common/read-limited-body.util';
import { SCHEDULER_TIMEZONE } from '../../common/scheduler-timezone';
import { turkeyToday } from '../../common/turkey-calendar';
import { reportCronJobFailure } from '../../common/cron-failure-reporting';
import { runWithOverlapGuard } from '../../common/scheduler-overlap-guard';
import { IntegrationErrorReporter } from '../error-log/integration-error-reporter';
import { ACTIVE_TENANT_WHERE } from '../tenant/tenant-lifecycle';

const trPercent = (rate: number): string => `%${(rate * 100).toFixed(2).replace('.', ',')}`;

const RATE_NAMES: Record<Derived3095Type, string> = {
  [InterestTypeCode.COMMERCIAL_AVANS_3095_2_2]: 'avans faizi',
  [InterestTypeCode.LEGAL_3095]: 'kanuni faiz',
};

/** Servisten istenen ilk gün. */
const SERIES_START = '2020-01-01';

/** Otomatik okuma başarısız: ileti yöneticinin hata kaydında aynen görünür (adres, anahtar ve ham yanıt içermez). */
class TcmbSourceError extends Error {}

const MANUAL_ENTRY = 'Bu kaynaktan oran adayı hazırlanamadı; yeni dönemin oranı Ayarlar > Faiz Oranları ekranında resmî belgesiyle elle girilip onaylanmalıdır.';
const ACTOR = 'RateSyncService';
/** Resmî sayfalar bugün 60 KB'ın altındadır. Sınır, gövde indirilirken işler. */
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const BODY_TIMEOUT_MS = 20_000;

/** Okunan tarihçe, okunduğu yanıt (aday yazılırsa kaynak belgesi olur) ve elde ediliş yolu. */
export interface TcmbReading {
  history: TcmbRateHistory;
  method: string;
  document: SourceDocumentInput;
}
export interface TtkReading {
  candidates: OfficialValueCandidate[];
  document: SourceDocumentInput;
}
export interface OfficialReadings {
  tcmb: TcmbReading | TcmbSourceError;
  ttk: TtkReading | TcmbSourceError;
}

/**
 * Resmî kaynak denetleyicisi (owner kararı S3-B, S29): TCMB'nin reeskont / avans ve TTK m.1530 ilanlarını okur, büroda eksik ya da
 * farklı olan dönem için ADAY hazırlar. Oran tablosuna hiçbir yolda yazmaz; aday, mali yetki sahibi onaylayınca yürürlüğe girer.
 *
 * Varsayılan KAPALIDIR (`OFFICIAL_RATE_CHECK_ENABLED=true` ile açılır); kapalıyken ağa çıkmaz, yalnız bugün için kullanılabilir oranı
 * olmayan türü yöneticinin hata kaydına yazar. Yanıt eksikse ya da kayıtlı resmî tarihçeyle uyuşmuyorsa o kaynaktan aday çıkmaz;
 * iki kaynak birbirini durdurmaz. TCMB veri servisi (EVDS) yalnız anahtarı tanımlıysa kullanılır: 27.12.2026 ölçümünde bilinen adres
 * veri vermiyordu.
 */
@Injectable()
export class RateSyncService {
  private readonly logger = new Logger(RateSyncService.name);

  private readonly EVDS_BASE_URL = 'https://evds2.tcmb.gov.tr/service/evds';
  private readonly RATE_SERIES = { REESKONT: 'TP.PY.REESKONT', AVANS: 'TP.PY.AVANS' } as const;

  constructor(
    private readonly prisma: PrismaService,
    private readonly proposals: RateProposalService,
    private readonly errorReporter: IntegrationErrorReporter,
  ) {}

  /** Günlük resmî oran denetimi. Her gün 09:30'da çalışır. */
  @Cron('30 9 * * *', { name: 'RateSyncService.syncTcmbRates', timeZone: SCHEDULER_TIMEZONE })
  async syncTcmbRates(): Promise<void> {
    const result = await runWithOverlapGuard('RateSyncService.syncTcmbRates', async () => {
      this.logger.log('Resmî faiz oranı denetimi başlıyor...');

      try {
        // C15 PR-4A: yalnız ACTIVE tenant'ların office'leri — non-ACTIVE tenant'a
        // oran adayı yazılmaz; resmî kaynak büro başına değil koşu başına bir kez okunur.
        // (Bu motorda "tenant.id" = Office.id; predicate Office->Tenant ilişkisindedir.)
        const tenants = await this.prisma.office.findMany({
          where: { tenant: ACTIVE_TENANT_WHERE },
          select: { id: true },
        });

        if (tenants.length > 0) {
          const source = isOfficialRateCheckEnabled() ? await this.readOfficialSources() : null;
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

        this.logger.log('Resmî faiz oranı denetimi tamamlandı');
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
   * Mevduat faizinin otomatik kaynağı yoktur; oran alacak kaleminin çizelgesine banka yazısıyla girilir (S26). Resmî seriden
   * oran yazılmaz, bunun gerektiği yöneticiye ayda bir bildirilir.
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
            'En yüksek mevduat faizinin oranı kendiliğinden yüklenmez. Bu türün seçildiği alacakta oranı, banka yazısına dayanarak alacak kalemindeki "Oran çizelgesi" ile girin; faiz bu oranla hesaplanır. Faiz döneminin oranı girilmemiş alacakta faiz hesaplanmaz, faize dayanan belge üretilmez.');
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
   * Bir büronun (`Office.id`) denetimi. Dayanak günü (31 Aralık / 30 Haziran) görülmemiş dönem için aday çıkmaz. Kayıtlı satır burada
   * düzeltilmez: farklı oran hem bildirilir hem aday olur. Bulunan sorunların tamamı tek uyarıda toplanır.
   *
   * @param source verilmezse: denetim açıksa kaynak okunur, kapalıysa ağa çıkılmaz (null)
   * @returns hazırlanan aday sayısı
   */
  async syncRatesForTenant(tenantId: string, source?: OfficialReadings | null): Promise<number> {
    const readings = source !== undefined ? source : isOfficialRateCheckEnabled() ? await this.readOfficialSources() : null;
    const problems: string[] = readings ? [readings.tcmb, readings.ttk].flatMap((item) => (item instanceof TcmbSourceError ? [item.message] : [])) : [];
    let prepared = 0;
    for (const interestType of [InterestTypeCode.COMMERCIAL_AVANS_3095_2_2, InterestTypeCode.LEGAL_3095] as const) {
      prepared += await this.refusalAsProblem(problems, () => this.syncDerivedType(tenantId, interestType, readings && !(readings.tcmb instanceof TcmbSourceError) ? readings.tcmb : null, problems));
    }
    if (readings && !(readings.ttk instanceof TcmbSourceError)) {
      const { candidates, document } = readings.ttk;
      for (const kind of [InterestTypeCode.TTK_1530, MINIMUM_RECOVERY_KIND]) {
        prepared += await this.refusalAsProblem(problems, () => this.prepareMissing(tenantId, candidates.filter((item) => item.kind === kind), document));
      }
    }
    if (prepared > 0) problems.unshift(`${prepared} yeni resmî oran adayı onay bekliyor (Ayarlar > Faiz Oranları). Onaylanmadan hesaba girmez.`);
    if (problems.length > 0) await this.warn(tenantId, 'rateSync.syncTcmbRates', problems.join(' '));
    return prepared;
  }

  /** Bir türün reddi ötekileri durdurmaz. */
  private async refusalAsProblem(problems: string[], work: () => Promise<number>): Promise<number> {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof RateWriteRefusedError)) throw error;
      problems.push(error.message);
      return 0;
    }
  }

  private readRows = async (tenantId: string, interestType: string): Promise<StoredRateRow[]> => (await this.prisma.rateSchedule.findMany({
    where: { tenantId, interestType }, orderBy: { validFrom: 'asc' }, select: RATE_ROW_SELECT,
  })).map(toStoredRateRow);

  /** Büroda aynı değerle kayıtlı olmayan adayları yazar. */
  private async prepareMissing(tenantId: string, candidates: readonly OfficialValueCandidate[], document: SourceDocumentInput): Promise<number> {
    const missing: OfficialValueCandidate[] = [];
    for (const candidate of candidates) {
      const stored = candidate.kind === MINIMUM_RECOVERY_KIND ? [] : (await this.readRows(tenantId, candidate.kind)).filter(isUsableRateRow);
      if (!stored.some((row) => row.validFrom <= candidate.validFrom && row.validTo! >= candidate.validTo && row.annualRate === candidate.annualRate)) missing.push(candidate);
    }
    return this.proposals.prepare(tenantId, missing, { origin: PROPOSAL_ORIGIN.CHECK, preparedBy: ACTOR, reason: 'Resmî kaynak denetimi', document });
  }

  private async syncDerivedType(tenantId: string, interestType: Derived3095Type, reading: TcmbReading | null, problems: string[]): Promise<number> {
    const today = turkeyToday();
    const name = RATE_NAMES[interestType];
    const stored = await this.readRows(tenantId, interestType);
    let prepared = 0;

    if (reading) {
      const newest = stored.filter(isUsableRateRow).pop();
      const since = newest?.validFrom ?? `${Number(today.slice(0, 4)) - 1}-12-31`;
      const candidates = derive3095RateRows(interestType, reading.history)
        .flatMap(splitHalfYears)
        .filter((row) => row.validFrom >= since || (row.validFrom <= today && today <= row.validTo))
        .map((row) => derivedVerifiedRate(interestType, row, reading.history, today, reading.method));
      const diff = diffRateTable(stored, candidates);
      prepared = await this.proposals.prepare(tenantId, [...diff.additions, ...diff.corrections].map(rateCandidate), {
        origin: PROPOSAL_ORIGIN.CHECK, preparedBy: ACTOR, reason: 'Resmî kaynak denetimi', document: reading.document,
      });
      const wrong = diff.stale.filter(({ row, problem }) => problem === 'ORAN_FARKLI' && isUsableRateRow(row));
      for (const { row, expected } of wrong) {
        problems.push(`${trDay(row.validFrom)} gününde başlayan kayıtlı ${name} oranı (${trPercent(row.annualRate)}) kurala göre bulunan orandan farklı: ${expected.map(trPercent).join(' ve ')} olmalı. Hesaplar kayıtlı oranı kullanıyor; hazırlanan aday onaylanmalı ya da reddedilmeli.`);
      }
    }

    const problem = this.currentProblem(stored, today, name);
    if (problem) problems.push(problem);
    return prepared;
  }

  /** Bugün için hesabın kullanabileceği satır yoksa nedeni (hesap motoruyla aynı seçim kuralı); varsa null. */
  private currentProblem(stored: readonly StoredRateRow[], today: string, name: string): string | null {
    const usable = stored.filter(isUsableRateRow);
    if (rateRowOn(today, usable)) return null;
    const last = usable.filter((row) => row.validFrom <= today).pop();
    const old = stored.filter((row) => row.status !== RATE_STATUS.SUPERSEDED && !isUsableRateRow(row) && row.validFrom <= today && (row.validTo == null || row.validTo >= today)).pop();
    const year = Number(today.slice(0, 4));
    const basis = today.slice(5) >= '07-01' ? `30.06.${year} ya da 31.12.${year - 1}` : `31.12.${year - 1}`;
    return `Bugün geçerli, onaylı ${name} oranı yok${last?.validTo ? `; son satır ${trDay(last.validTo)} gününde bitti` : ''}. `
      + (old ? `${trDay(old.validFrom)} gününden beri kayıtlı eski satırın (${trPercent(old.annualRate)}) bitiş tarihi, resmî kaynak doğrulaması ya da onayı olmadığından kullanılmıyor. ` : '')
      + `Yeni satır için ${basis} günkü TCMB oranı görülmeli ve onaylanmalıdır. `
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

  /** İki kaynak ayrı ayrı okunur; birinin hatası ötekinin adayını engellemez. */
  private async readOfficialSources(): Promise<OfficialReadings> {
    return {
      tcmb: process.env.TCMB_EVDS_API_KEY ? await this.readTcmbHistory(process.env.TCMB_EVDS_API_KEY) : await this.readReeskontAvansPage(),
      ttk: await this.readTtk1530Page(),
    };
  }

  /** TCMB sayfasındaki değişiklik listesi. Sayfa dünün sonuna kadar kesin sayılır: bugünün tebliği sayfaya sonradan girebilir. */
  private readReeskontAvansPage = (): Promise<TcmbReading | TcmbSourceError> => this.readPage('reeskont ve avans', TCMB_REESKONT_AVANS_PAGE, 'tcmb-reeskont-avans.html', (html, document) => {
    const known = TCMB_REESKONT_AVANS_HISTORY;
    const seen = parseReeskontAvansPage(html).filter((change) => change.from >= known.changes[0].from);
    const settled = seen.filter((change) => change.from <= known.observedThrough);
    const differs = known.changes.length !== settled.length || known.changes.some((row, i) => row.from !== settled[i].from || row.reeskont !== settled[i].reeskont || row.avans !== settled[i].avans);
    if (differs) throw new OfficialPageError('resmî sayfadaki geçmiş oranlar kayıtlı resmî tarihçeyle uyuşmuyor');
    const yesterday = addIsoDays(turkeyToday(), -1);
    return {
      history: { changes: [...known.changes, ...seen.slice(settled.length)], observedThrough: yesterday > known.observedThrough ? yesterday : known.observedThrough },
      method: RATE_VERIFICATION_METHOD.PAGE_CHECK, document,
    };
  });

  /** TTK m.1530/7 ilanı: içinde bulunulan yılın oranı ve asgari giderim tutarı, iki ayrı aday. */
  private readTtk1530Page = (): Promise<TtkReading | TcmbSourceError> => this.readPage('TTK m.1530', TTK_1530_PAGE, 'tcmb-ttk-1530.html', (html, document) => {
    const seen = parseTtk1530Page(html);
    const differs = TTK_1530_RATE_TABLE.some((row) => {
      const same = seen.find((item) => item.year === row.year);
      return !same || same.percent !== row.percent || same.minimumRecovery !== row.minimumRecovery;
    });
    if (differs) throw new OfficialPageError('resmî sayfadaki geçmiş oranlar kayıtlı resmî tarihçeyle uyuşmuyor');
    const today = turkeyToday();
    const year = Number(today.slice(0, 4));
    const period = { validFrom: `${year}-01-01`, validTo: `${year}-12-31` };
    const known = [...verifiedRateCatalog(InterestTypeCode.TTK_1530).map(rateCandidate), ...minimumRecoveryCandidates()].filter((item) => item.validFrom === period.validFrom);
    const current = seen.find((item) => item.year === year);
    if (known.length > 0 || !current) return { candidates: known, document };
    const base = {
      ...period, source: RateSourceType.TCMB, sourceRef: `TCMB TTK m.1530 sayfası, ${year} satırı`, sourceUrl: TTK_1530_PAGE, verifiedAt: today,
      verificationMethod: RATE_VERIFICATION_METHOD.PAGE_READ, calculationMethod: RATE_CALCULATION_METHOD.PUBLISHED,
    };
    return {
      candidates: [
        { ...base, kind: InterestTypeCode.TTK_1530, annualRate: Math.round(current.percent * 100) / 10_000, amount: null },
        { ...base, kind: MINIMUM_RECOVERY_KIND, annualRate: null, amount: current.minimumRecovery },
      ],
      document,
    };
  });

  /** Yönlendirme izlenmez; HTML olmayan, büyük ya da tanınmayan yanıt kullanılmaz. */
  private async readPage<T>(name: string, url: string, fileName: string, parse: (html: string, document: SourceDocumentInput) => T): Promise<T | TcmbSourceError> {
    try {
      const response = await fetchWithTimeout(url, { headers: { Accept: 'text/html' }, redirect: 'manual' }, 20_000);
      if (response.status !== 200 || !/^text\/html\b/i.test(response.headers.get('content-type') ?? '')) throw new OfficialPageError(`resmî sayfa beklenen yanıtı vermedi (${response.status})`);
      if (Number(response.headers.get('content-length') ?? 0) > MAX_PAGE_BYTES) throw new OfficialPageError('resmî sayfanın yanıtı beklenenden büyük');
      const content = await readLimitedBody(response, MAX_PAGE_BYTES, BODY_TIMEOUT_MS).catch((error) => {
        throw error instanceof ResponseBodyTooLargeError ? new OfficialPageError('resmî sayfanın yanıtı beklenenden büyük') : error;
      });
      return parse(content.toString('utf8'), { fileName, mimeType: 'text/html', content, addedBy: ACTOR, sourceUrl: url });
    } catch (error) {
      const reason = error instanceof OfficialPageError ? error.message : 'resmî sayfaya ulaşılamadı';
      return new TcmbSourceError(`TCMB ${name} sayfası kullanılamadı: ${reason}. ${MANUAL_ENTRY}`);
    }
  }

  /**
   * İki serinin ortak tarihçesi ya da neden okunamadığı. Eksik yanıt kullanılmaz: iki seri aynı günleri içermeli ve depodaki
   * resmî tarihçenin istenen dönemdeki her değişikliğini doğrulamalıdır. Tarihçenin gördüğü günlerde tarihçe esastır; sonrası
   * yanıttan eklenir. Dayanak günü (31 Aralık / 30 Haziran) yanıtta açıkça yoksa tarihçe ondan önceki günde biter: sonraki bir
   * günün oranı dayanak gününün oranını kanıtlamaz.
   */
  private async readTcmbHistory(apiKey: string): Promise<TcmbReading | TcmbSourceError> {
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
      return {
        history: { changes: [...known.changes, ...changes.filter((change) => change.from > known.observedThrough)], observedThrough },
        method: RATE_VERIFICATION_METHOD.EVDS,
        document: { fileName: 'tcmb-veri-servisi.json', mimeType: 'application/json', content: Buffer.from(JSON.stringify(changes)), addedBy: ACTOR, sourceUrl: this.EVDS_BASE_URL },
      };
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
    const body = redirected ? null : this.parseJson(await readLimitedBody(response, MAX_PAGE_BYTES, BODY_TIMEOUT_MS));
    if (!Array.isArray(body?.items)) {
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

  /** JSON olmayan gövde (web sayfası) null döner; nedeni çağıran yazar. Çağrıldığı yer: fetchSeries. */
  private parseJson(content: Buffer): { items?: unknown } | null {
    try {
      return JSON.parse(content.toString('utf8'));
    } catch {
      return null;
    }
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
