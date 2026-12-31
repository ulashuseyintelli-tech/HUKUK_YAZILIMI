/**
 * Büronun oran tablosunun (`rate_schedule`) TEK yazma yolu. Hesap okumaları RateProviderService'tedir.
 *
 * Yazma kuralı: satır yalnız doğrulanmış, onaylayanı belli ve kapalı dönemle eklenir, var olan doğrulanmış dönemle çakışamaz ve
 * her yazma aynı işlemde `rate_schedule_history`ye geçer. Kayıtlı satırın oranı ve dönemi hiçbir yolda değişmez; yanlış satır yalnız
 * yeni satır eklenip eskisi "yerine geçildi" diye işaretlenerek düzeltilir. Üründe tek çağıran, mali yetki sahibinin onayıdır
 * (RateProposalService.approve → `applyApproved`); otomatik denetim ve yükleme betiği yalnız aday hazırlar.
 *
 * Buradaki `tenantId` büro kimliğidir (`Office.id`); hesap yolları kiracı kimliğiyle RateProviderService'i kullanır.
 */
import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { InterestTypeCode, RateSourceType } from './types';
import { readUsableRates, toStoredRateRow } from './rates/rate-schedule-reader';
import { addIsoDays, isUsableRateRow, RATE_STATUS, uncoveredPeriods } from './rates/rate-selection';
import { generateRateEntryHash } from './rates/rate-version-hash';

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
  /** Değerin resmî kaynaktan nasıl elde edildiği (RATE_CALCULATION_METHOD). */
  calculationMethod: string;
  sourceDocumentId?: string | null;
  proposalId?: string | null;
  previousRateId?: string | null;
}

export interface RateWriteContext {
  /** Kullanıcı kimliği ya da işlem adı; geçmişe yazılır. */
  actor: string;
  /** Oranı onaylayan kullanıcı; onaysız satır yazılmaz. */
  approvedById: string;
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

/**
 * Kaynağı, dönemi ve doğrulaması eksik satırı reddeder.
 *
 * <remarks>Çağrıldığı yerler: RateScheduleService.write(); RateProposalService (aday hazırlanırken).</remarks>
 */
export function assertVerified(rate: Omit<VerifiedRateInput, 'interestType'>): void {
  const problem =
    !isIsoDay(rate.validFrom) || !isIsoDay(rate.validTo) || rate.validTo < rate.validFrom ? 'başlangıç ve bitiş günü belli, kapalı bir dönem gerekir'
    : !(rate.annualRate > 0 && rate.annualRate < 1) ? 'yıllık oran 0 ile 1 arasında kesir olmalı'
    : !isIsoDay(rate.verifiedAt) || !rate.verificationMethod?.trim() ? 'doğrulama tarihi ve yöntemi gerekir'
    : !rate.calculationMethod?.trim() ? 'hesaplama yöntemi gerekir'
    : !isOfficialUrl(rate.sourceUrl) || !rate.sourceRef?.trim() ? 'resmî kaynağın adresi ve adı gerekir'
    : rate.gazetteDate !== undefined && !isIsoDay(rate.gazetteDate) ? 'Resmî Gazete tarihi geçersiz'
    : null;
  if (problem) throw new RateWriteRefusedError('RATE_INVALID', `Oran satırı yazılmadı: ${problem}.`);
}

@Injectable()
export class RateScheduleService {
  private readonly logger = new Logger(RateScheduleService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Doğrulanmış yeni satır. Var olan doğrulanmış dönemle tek gün bile çakışırsa reddedilir; eski satır kapatılmaz.
   *
   * <remarks>Üründe çağıranı yoktur; yazma yolunun testleri kullanır.</remarks>
   */
  async addRate(rate: VerifiedRateInput, tenantId: string, context: RateWriteContext): Promise<StoredRateRef> {
    const [created] = await this.prisma.$transaction((tx) => this.write(tx, [rate], [], tenantId, context));
    return created;
  }

  /**
   * Düzeltme: `supersededIds` satırları "yerine geçildi" diye işaretlenir (oran ve dönemleri aynen kalır), yeni satırlar
   * eklenir; hepsi tek işlemde ve geçmişe yazılarak. Gerekçe zorunludur.
   *
   * <remarks>Üründe çağıranı yoktur; yazma yolunun testleri kullanır.</remarks>
   */
  async replaceRates(rates: VerifiedRateInput[], supersededIds: string[], tenantId: string, context: RateWriteContext & { reason: string }): Promise<StoredRateRef[]> {
    if (!context.reason?.trim()) throw new RateWriteRefusedError('RATE_INVALID', 'Düzeltme yazılmadı: gerekçe gerekir.');
    return this.prisma.$transaction((tx) => this.write(tx, rates, supersededIds, tenantId, context));
  }

  /**
   * Onaylanan adayları yürürlüğe koyar. Aynı döneme düşen eski satırların yerine geçilir; kullanılan eski satırın yeni dönem dışında
   * kalan günleri, eski oranıyla yeni sürüm olarak sürdürülür (oransız gün kalmaz). `preparedAt`ten sonra yazılmış satırın üstüne geçilmez.
   *
   * <remarks>Çağrıldığı yer: RateProposalService.approve() — onay kaydıyla aynı işlemde.</remarks>
   */
  async applyApproved(
    tx: Prisma.TransactionClient, rates: Array<VerifiedRateInput & { proposalId: string; preparedAt: Date }>, tenantId: string, context: RateWriteContext & { reason: string },
  ): Promise<StoredRateRef[]> {
    const interestType = rates[0]?.interestType;
    await this.lock(tx, tenantId, interestType);
    const all = await tx.rateSchedule.findMany({ where: { tenantId, interestType }, orderBy: { validFrom: 'asc' } });
    const active = all.filter((row) => row.status === null || row.status === RATE_STATUS.VERIFIED);
    const byId = new Map(all.map((row) => [row.id, row]));
    /** Değerin ilk yazıldığı an: başka dönemin onayında kalan günler için aynı oranla yinelenen satır yeni değişiklik sayılmaz. */
    const writtenAt = (row: (typeof all)[number]): Date => {
      const old = row.previousRateId ? byId.get(row.previousRateId) : undefined;
      const continued = old?.validTo && row.validTo && old.annualRate.equals(row.annualRate) && old.sourceRef === row.sourceRef && old.validFrom <= row.validFrom && row.validTo <= old.validTo;
      return continued ? writtenAt(old) : row.createdAt;
    };
    const isoDay = (date: Date) => date.toISOString().slice(0, 10);
    const written: VerifiedRateInput[] = [];
    const superseded = new Set<string>();
    for (const { preparedAt, ...rate } of rates) {
      const replaced = active.filter((row) => isoDay(row.validFrom) <= rate.validTo && (!row.validTo || isoDay(row.validTo) >= rate.validFrom));
      const usable = replaced.filter((row) => isUsableRateRow(toStoredRateRow(row)));
      if (usable.some((row) => writtenAt(row) > preparedAt)) {
        throw new RateWriteRefusedError('RATE_CHANGED', `Oran yürürlüğe girmedi: ${trDay(rate.validFrom)} – ${trDay(rate.validTo)} dönemi, aday hazırlandıktan sonra değişti. Adayı reddedip yeniden hazırlayın.`);
      }
      replaced.forEach((row) => superseded.add(row.id));
      written.push({ ...rate, previousRateId: (usable[0] ?? replaced[0])?.id ?? null });
    }
    for (const old of active.filter((row) => superseded.has(row.id) && isUsableRateRow(toStoredRateRow(row)))) {
      const from = isoDay(old.validFrom);
      for (const gap of uncoveredPeriods(from, addIsoDays(isoDay(old.validTo!), 1), rates)) {
        const cover = rates.find((rate) => rate.validFrom <= isoDay(old.validTo!) && rate.validTo >= from)!;
        written.push({
          interestType, validFrom: gap.from, validTo: gap.to, annualRate: Number(old.annualRate), source: old.source as RateSourceType, sourceRef: old.sourceRef!, sourceUrl: old.sourceUrl!,
          ...(old.gazetteDate ? { gazetteDate: isoDay(old.gazetteDate) } : {}), ...(old.gazetteNumber ? { gazetteNumber: old.gazetteNumber } : {}),
          verifiedAt: isoDay(old.verifiedAt!), verificationMethod: old.verificationMethod!, calculationMethod: old.calculationMethod ?? 'ONCEKI_SURUMDEN',
          sourceDocumentId: old.sourceDocumentId, proposalId: cover.proposalId, previousRateId: old.id,
        });
      }
    }
    return this.write(tx, written, [...superseded], tenantId, context);
  }

  /** Aynı büro ve türe eşzamanlı iki yazma sıralanır; çakışma denetimi ile ekleme arasına başka satır giremez. */
  private async lock(tx: Prisma.TransactionClient, tenantId: string, interestType: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`rate-schedule:${tenantId}:${interestType}`}, 0))`;
  }

  private async write(tx: Prisma.TransactionClient, rates: VerifiedRateInput[], supersededIds: string[], tenantId: string, context: RateWriteContext): Promise<StoredRateRef[]> {
    const interestType = rates[0]?.interestType;
    if (!interestType || rates.some((rate) => rate.interestType !== interestType)) {
      throw new RateWriteRefusedError('RATE_INVALID', 'Oran satırı yazılmadı: tek türde en az bir satır gerekir.');
    }
    if (!context.actor?.trim()) throw new RateWriteRefusedError('RATE_INVALID', 'Oran satırı yazılmadı: işlemi yapan belirtilmeli.');
    if (!context.approvedById?.trim()) throw new RateWriteRefusedError('RATE_INVALID', 'Oran satırı yazılmadı: onaylayan belirtilmeli.');
    rates.forEach(assertVerified);
    if (rates.some((rate) => !rate.proposalId)) throw new RateWriteRefusedError('RATE_INVALID', 'Oran satırı yazılmadı: satır yalnız onaylanmış adaydan yazılır.');

    const approvedAt = new Date();
    await this.lock(tx, tenantId, interestType);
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
          versionHash, createdBy: context.actor, calculationMethod: rate.calculationMethod, sourceDocumentId: rate.sourceDocumentId ?? null,
          proposalId: rate.proposalId ?? null, approvedById: context.approvedById, approvedAt, previousRateId: rate.previousRateId ?? null,
          changeReason: context.reason?.trim() || null,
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
  }
}

export interface StoredRateRef {
  id: string;
  validFrom: string;
  validTo: string;
}
