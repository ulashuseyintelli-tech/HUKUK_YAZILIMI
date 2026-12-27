/**
 * Büronun oran tablosu (`rate_schedule`): okuma yöntemleri + TEK yazma yolu.
 *
 * Yazma kuralı: satır yalnız doğrulanmış ve kapalı dönemle eklenir, var olan doğrulanmış dönemle çakışamaz ve her yazma aynı
 * işlemde `rate_schedule_history`ye geçer. Kayıtlı satırın oranı ve dönemi hiçbir yolda değişmez; yanlış satır yalnız
 * `replaceRates` ile, yeni satır eklenip eskisi "yerine geçildi" diye işaretlenerek düzeltilir. HTTP yazma ucu YOKTUR.
 *
 * Buradaki `tenantId` büro kimliğidir (`Office.id`); hesap yolları kiracı kimliğiyle RateProviderService'i kullanır.
 */
import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { InterestTypeCode, RateSourceType, RateEntry, RateQueryResult } from './types';
import { readRatesForPeriod, readUsableRates, type StoredRateRow } from './rates/rate-schedule-reader';
import { addIsoDays, RATE_STATUS, uncoveredPeriods } from './rates/rate-selection';
import { generateRateEntryHash } from './rates/rate-version-hash';
import { turkeyToday } from '../../common/turkey-calendar';

export interface VerifiedRateInput {
  interestType: InterestTypeCode;
  /** ISO gün, dahil. */
  validFrom: string;
  /** ISO gün, dahil. */
  validTo: string;
  /** Kesir: 0.31 = yıllık %31. */
  annualRate: number;
  source: RateSourceType;
  sourceRef: string;
  /** Oranın görüldüğü resmî sayfa. */
  sourceUrl: string;
  /** ISO gün. */
  gazetteDate?: string;
  gazetteNumber?: string;
  /** ISO gün: resmî kaynaktan doğrulandığı gün. */
  verifiedAt: string;
  verificationMethod: string;
}

export interface RateWriteContext {
  /** Kullanıcı kimliği ya da işlem adı; geçmişe yazılır. */
  actor: string;
  reason?: string;
}

/** Yazma isteği reddi; hiçbir satır yazılmamıştır. */
export class RateWriteRefusedError extends Error {
  constructor(readonly reason: 'RATE_INVALID' | 'RATE_OVERLAP' | 'RATE_CHANGED', message: string) {
    super(message);
    this.name = 'RateWriteRefusedError';
  }
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const isIsoDay = (value: unknown): value is string =>
  typeof value === 'string' && ISO_DAY.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().startsWith(value);
const OFFICIAL_HOST = /(^|\.)(tcmb\.gov\.tr|resmigazete\.gov\.tr|mevzuat\.gov\.tr)$/;
const isOfficialUrl = (value: unknown): boolean => {
  try {
    const url = new URL(String(value));
    return url.protocol === 'https:' && OFFICIAL_HOST.test(url.hostname);
  } catch {
    return false;
  }
};
const trDay = (iso: string): string => iso.split('-').reverse().join('.');

function assertVerified(rate: VerifiedRateInput): void {
  const problem =
    !isIsoDay(rate.validFrom) || !isIsoDay(rate.validTo) || rate.validTo < rate.validFrom ? 'başlangıç ve bitiş günü belli, kapalı bir dönem gerekir'
    : !(rate.annualRate > 0 && rate.annualRate < 1) ? 'yıllık oran 0 ile 1 arasında kesir olmalı'
    : !isIsoDay(rate.verifiedAt) || !rate.verificationMethod?.trim() ? 'doğrulama tarihi ve yöntemi gerekir'
    : !isOfficialUrl(rate.sourceUrl) || !rate.sourceRef?.trim() ? 'resmî kaynağın adresi ve adı gerekir'
    : rate.gazetteDate !== undefined && !isIsoDay(rate.gazetteDate) ? 'Resmî Gazete tarihi geçersiz'
    : null;
  if (problem) throw new RateWriteRefusedError('RATE_INVALID', `Oran satırı yazılmadı: ${problem}.`);
}

@Injectable()
export class RateScheduleService {
  private readonly logger = new Logger(RateScheduleService.name);

  constructor(private readonly prisma: PrismaService) {}

  async getRatesForPeriod(interestType: InterestTypeCode, startDate: string, endDate: string, tenantId: string): Promise<RateQueryResult> {
    const rates = await readRatesForPeriod(this.prisma, tenantId, interestType, startDate, endDate);
    const gaps = uncoveredPeriods(startDate, addIsoDays(endDate, 1), rates);
    return { rates: rates.map(toRateEntry), hasGaps: gaps.length > 0, gaps };
  }

  /** Bugün (Türkiye takvimi) geçerli oran. Çağıran: PolicyGateService → sözleşme faizi uyarısı. */
  async getCurrentRate(interestType: InterestTypeCode, tenantId: string): Promise<RateEntry | null> {
    return this.getRateAtDate(interestType, turkeyToday(), tenantId);
  }

  async getRateAtDate(interestType: InterestTypeCode, date: string, tenantId: string): Promise<RateEntry | null> {
    const [rate] = await readRatesForPeriod(this.prisma, tenantId, interestType, date, date);
    return rate ? toRateEntry(rate) : null;
  }

  /** Dönemin (iki uç dahil) her günü oranla kapsanıyor mu? Çağıran: PolicyGateService. */
  async checkRateCoverage(
    interestType: InterestTypeCode,
    startDate: string,
    endDate: string,
    tenantId: string,
  ): Promise<{ covered: boolean; gaps: { from: string; to: string }[]; rateCount: number }> {
    const { rates, gaps = [] } = await this.getRatesForPeriod(interestType, startDate, endDate, tenantId);
    return { covered: gaps.length === 0, gaps, rateCount: rates.length };
  }

  /**
   * Doğrulanmış yeni satır. Var olan doğrulanmış dönemle tek gün bile çakışırsa reddedilir; eski satır kapatılmaz.
   *
   * <remarks>Çağrıldığı yerler: RateSyncService (TCMB eşitlemesi); scripts/seed-interest-rates.ts --yaz.</remarks>
   */
  async addRate(rate: VerifiedRateInput, tenantId: string, context: RateWriteContext): Promise<StoredRateRef> {
    const [created] = await this.write([rate], [], tenantId, context);
    return created;
  }

  /**
   * Düzeltme: `supersededIds` satırları "yerine geçildi" diye işaretlenir (oran ve dönemleri aynen kalır), yeni satırlar
   * eklenir; hepsi tek işlemde ve geçmişe yazılarak. Gerekçe zorunludur.
   *
   * <remarks>Çağrıldığı yer: scripts/seed-interest-rates.ts --duzelt (elle, büro belirterek).</remarks>
   */
  async replaceRates(rates: VerifiedRateInput[], supersededIds: string[], tenantId: string, context: RateWriteContext & { reason: string }): Promise<StoredRateRef[]> {
    if (!context.reason?.trim()) throw new RateWriteRefusedError('RATE_INVALID', 'Düzeltme yazılmadı: gerekçe gerekir.');
    return this.write(rates, supersededIds, tenantId, context);
  }

  private async write(rates: VerifiedRateInput[], supersededIds: string[], tenantId: string, context: RateWriteContext): Promise<StoredRateRef[]> {
    const interestType = rates[0]?.interestType;
    if (!interestType || rates.some((rate) => rate.interestType !== interestType)) {
      throw new RateWriteRefusedError('RATE_INVALID', 'Oran satırı yazılmadı: tek türde en az bir satır gerekir.');
    }
    if (!context.actor?.trim()) throw new RateWriteRefusedError('RATE_INVALID', 'Oran satırı yazılmadı: işlemi yapan belirtilmeli.');
    rates.forEach(assertVerified);

    return this.prisma.$transaction(async (tx) => {
      // Aynı büro ve türe eşzamanlı iki yazma sıralanır; çakışma denetimi ile ekleme arasına başka satır giremez
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`rate-schedule:${tenantId}:${interestType}`}, 0))`;
      const superseded = supersededIds.length === 0 ? [] : await tx.rateSchedule.findMany({
        where: { id: { in: supersededIds }, tenantId, interestType, OR: [{ status: null }, { status: RATE_STATUS.VERIFIED }] },
        orderBy: { validFrom: 'asc' },
      });
      if (superseded.length !== new Set(supersededIds).size) {
        throw new RateWriteRefusedError('RATE_CHANGED', 'Düzeltme yazılmadı: düzeltilecek satırlar bu arada değişti. Fark raporunu yeniden alın.');
      }
      if (superseded.length > 0) {
        await tx.rateSchedule.updateMany({ where: { id: { in: supersededIds } }, data: { status: RATE_STATUS.SUPERSEDED } });
      }

      const taken: Array<{ validFrom: string; validTo: string | null }> = await readUsableRates(tx, tenantId, interestType);
      const created: Array<StoredRateRef & { hash: string }> = [];
      for (const rate of rates) {
        const clash = taken.find((row) => row.validFrom <= rate.validTo && row.validTo! >= rate.validFrom);
        if (clash) {
          throw new RateWriteRefusedError('RATE_OVERLAP',
            `Oran satırı yazılmadı: ${trDay(rate.validFrom)} – ${trDay(rate.validTo)} dönemi kayıtlı ${trDay(clash.validFrom)} – ${trDay(clash.validTo!)} dönemiyle çakışıyor.`);
        }
        taken.push(rate);
        const versionHash = generateRateEntryHash(rate);
        const row = await tx.rateSchedule.create({
          data: {
            tenantId, interestType, validFrom: new Date(rate.validFrom), validTo: new Date(rate.validTo), annualRate: rate.annualRate,
            source: rate.source, sourceRef: rate.sourceRef, sourceUrl: rate.sourceUrl,
            gazetteDate: rate.gazetteDate ? new Date(rate.gazetteDate) : null, gazetteNumber: rate.gazetteNumber ?? null,
            verifiedAt: new Date(rate.verifiedAt), verificationMethod: rate.verificationMethod, status: RATE_STATUS.VERIFIED,
            versionHash, createdBy: context.actor,
          },
          select: { id: true },
        });
        created.push({ id: row.id, validFrom: rate.validFrom, validTo: rate.validTo, hash: versionHash });
      }

      const reason = context.reason?.trim() || null;
      const history: Prisma.RateScheduleHistoryCreateManyInput[] = [];
      for (const old of superseded) {
        const from = old.validFrom.toISOString().slice(0, 10);
        const successor = created.find((row) => row.validFrom <= from && from <= row.validTo) ?? created.find((row) => row.validFrom > from) ?? null;
        if (successor) await tx.rateSchedule.update({ where: { id: old.id }, data: { supersededById: successor.id } });
        history.push({
          tenantId, interestType, rateId: old.id, action: RATE_STATUS.SUPERSEDED, validFrom: old.validFrom, validTo: old.validTo, annualRate: old.annualRate,
          sourceRef: old.sourceRef, sourceUrl: old.sourceUrl, verifiedAt: old.verifiedAt, verificationMethod: old.verificationMethod,
          versionHash: old.versionHash, relatedRateId: successor?.id ?? null, reason, actor: context.actor,
        });
      }
      const replacedBy = (rate: VerifiedRateInput) => // superseded: yerine geçilen, dönemi örtüşen ilk eski satır
        superseded.find((old) => old.validFrom <= new Date(rate.validTo) && (!old.validTo || old.validTo >= new Date(rate.validFrom)))?.id ?? null;
      rates.forEach((rate, i) => history.push({
        tenantId, interestType, rateId: created[i].id, action: 'EKLENDI', validFrom: new Date(rate.validFrom), validTo: new Date(rate.validTo), annualRate: rate.annualRate,
        sourceRef: rate.sourceRef, sourceUrl: rate.sourceUrl, verifiedAt: new Date(rate.verifiedAt), verificationMethod: rate.verificationMethod,
        versionHash: created[i].hash, relatedRateId: replacedBy(rate), reason, actor: context.actor,
      }));
      await tx.rateScheduleHistory.createMany({ data: history });
      this.logger.log(`Oran tablosu: ${interestType} için ${created.length} satır eklendi, ${superseded.length} satırın yerine geçildi`);
      return created.map(({ id, validFrom, validTo }) => ({ id, validFrom, validTo }));
    });
  }
}

export interface StoredRateRef {
  id: string;
  validFrom: string;
  validTo: string;
}

const toRateEntry = (r: StoredRateRow): RateEntry => ({
  id: r.id,
  interestType: r.interestType as InterestTypeCode,
  validFrom: r.validFrom,
  validTo: r.validTo,
  annualRate: r.annualRate,
  source: r.source as RateSourceType,
  sourceReference: r.sourceRef ?? undefined,
  versionHash: r.versionHash,
  createdAt: r.createdAt,
  createdBy: r.createdBy ?? undefined,
});
