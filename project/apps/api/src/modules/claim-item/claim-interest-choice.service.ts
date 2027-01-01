import { BadRequestException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { InterestTypeCode, rateToPercent, requiresFixedRate } from '@shared/types';
import { turkeyCalendarDate } from '../../common/turkey-calendar';
import { PrismaService } from '../../prisma/prisma.service';
import type { ClaimItemInput } from '../interest-engine/assembler/claim-bucket-assembler';
import { ClaimRateRecordError, isBankRate, parseClaimRateSchedule, reference, toBucketRateSchedule, type ClaimRateRow } from '../interest-engine/calc-prep/claim-rate-records';
import {
  CONTRACT_RATE_KINDS,
  LIMIT_FACTOR,
  LOWER_TO_CHECKED,
  choiceReason,
  exceededLimits,
  exceedsCheckedLimit,
  limitMeasureChanged,
  parseInterestChoice,
  percentText,
  type ContractRateKind,
  type ExceededLimit,
  type InterestChoice,
  type InterestChoiceCode,
} from '../interest-engine/calc-prep/interest-choice';
import { CaseBalanceService } from '../interest-engine/orchestration/case-balance.service';
import { filingDayOf, toISO, toNum } from '../interest-engine/orchestration/claim-item-input';
import { recordedInterestStart } from '../interest-engine/orchestration/recorded-interest';
import { RateProviderService } from '../interest-engine/rates/rate-provider.service';
import { mapPersistedInterestTypeCode } from '../interest-engine/mapping/interest-type-bridge';
import type { InterestChoiceDto } from './dto/claim-item.dto';

export interface InterestAlternative {
  code: InterestChoiceCode;
  /** Yalnız SINIR_ORANI: hangi sınır (tek oranlı kalemde avukat söyler). */
  rateKind: ContractRateKind | null;
  /** Yalnız TBK sınırında: uygulanacak en yüksek yazılı oran (yüzde). */
  ratePercent: number | null;
  /** Kalemin hesap gününe kadarki faizi; hesaplanamadıysa null. */
  interest: number | null;
}

export interface InterestAlternatives {
  kind: InterestChoice['kind'] | null;
  asOfDate: string;
  /** Karşılaştırma yoksa sade nedeni. */
  reason: string | null;
  /** Kalemin tek oranının akdi mi temerrüt faizi mi olduğu sorulacak mı. */
  rateKindRequired: boolean;
  /** Önceki seçimin kaydında sözleşmedeki asıl oran yok: kalemdeki oran sözleşmeninki olmayabilir, avukat denetler. */
  contractRateUnknown: boolean;
  alternatives: InterestAlternative[];
  /** En yüksek ile en düşük faiz arasındaki fark; biri hesaplanamadıysa null. */
  difference: number | null;
}

interface Plan {
  kind: InterestChoice['kind'];
  options: Array<Omit<InterestAlternative, 'interest'> & { override: Partial<ClaimItemInput>; patch: Record<string, unknown> }>;
  rateKindRequired: boolean;
  contractRateUnknown: boolean;
  /** TBK sınırı: ölçü günü ve o günün kanuni oranı; seçimle birlikte yazılır. */
  measure: Pick<InterestChoice, 'measuredOn' | 'legalRatePercent'>;
  /** TBK sınırı: sözleşmedeki asıl oran, biliniyorsa; seçimle birlikte yazılır. */
  contract: Pick<InterestChoice, 'contractRatePercent' | 'contractRateSchedule'>;
  /** TBK sınırı: yazılı ya da kayıtlı oranın, söylenen türe göre aşımı. */
  exceeded: (chosen: InterestChoiceCode, kind: ContractRateKind | null) => ExceededLimit[];
}

/** Kalemin oranı iki ondalıkla saklanır; yuvarlama farkı ayrı bir oran sayılmaz (yüzde). */
const SAME_RATE = 0.0075;
const percentOf = (rate: number): number => Number(rateToPercent(rate).toFixed(6));
const limitError = (over: ExceededLimit): BadRequestException =>
  new BadRequestException({
    code: 'EMREDICI_SINIR_ASILAMAZ',
    message: `Yazılı ${LIMIT_FACTOR[over.kind].label} faiz oranı Türk Borçlar Kanunu ${LIMIT_FACTOR[over.kind].article} sınırını (${percentText(over.limit)}) aşıyor. İş iki tarafın da ticari işletmesiyle ilgili olmadığından bu oran yazılamaz.`,
  });
/** Kalemin yazılı sözleşme oranları: çizelge varsa çizelge, yoksa tek oran. */
const writtenRatesOf = (item: any) => {
  const rows = parseClaimRateSchedule(item.interestRateSchedule, item.currency);
  const single = rows.length === 0;
  const fixed = toNum(item.interestRate);
  const interestType = mapPersistedInterestTypeCode(item.interestTypeCode) as InterestTypeCode;
  const highest = Math.max(single ? (fixed as number) : 0, ...rows.filter((row) => !isBankRate(row.kind)).map((row) => row.annualRatePercent));
  return { rows, single, fixed, highest, source: { interestType, rateSchedule: toBucketRateSchedule(rows), ...(single && fixed ? { fixedRate: fixed / 100 } : {}) } };
};
type WrittenRates = ReturnType<typeof writtenRatesOf>;
/**
 * Sözleşmedeki asıl oranlar; bilinmiyorsa null. Önceki seçim kalemin oranını sınıra indirmiş olabilir: asıl oran o seçimin
 * kaydından okunur. Kayıt yoksa kalemdeki oran ancak seçimdekinden yüksekse (sonradan yazılmış) sözleşmenin oranı sayılır.
 */
const contractRatesOf = (item: any, current: WrittenRates, previous: InterestChoice | null): WrittenRates | null => {
  if (previous?.kind !== 'TBK_SINIR') return current;
  if (current.single && previous.contractRatePercent !== undefined) {
    return previous.contractRatePercent > current.highest + SAME_RATE ? writtenRatesOf({ ...item, interestRate: previous.contractRatePercent }) : current;
  }
  const original = (row: ClaimRateRow) => current.rows.find((own) => own.kind === row.kind && own.validFrom === row.validFrom);
  if (!current.single && previous.contractRateSchedule?.every(original)) {
    const before = previous.contractRateSchedule;
    return writtenRatesOf({
      ...item,
      interestRateSchedule: current.rows.map((row) => {
        const written = before.find((own) => own.kind === row.kind && own.validFrom === row.validFrom);
        return written && written.annualRatePercent > row.annualRatePercent ? { ...row, annualRatePercent: written.annualRatePercent } : row;
      }),
    });
  }
  return previous.maxRatePercent !== null && current.highest > previous.maxRatePercent + SAME_RATE ? current : null;
};
const sameRates = (a: Pick<WrittenRates, 'highest' | 'rows'>, b: WrittenRates): boolean =>
  Math.abs(a.highest - b.highest) <= SAME_RATE && a.rows.every((row, i) => Math.abs(row.annualRatePercent - b.rows[i].annualRatePercent) <= SAME_RATE);
const kurus = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;

/**
 * S23-A: iki faiz hesabını ve farkını gösterir, avukatın gerekçeli seçimini denetleyip yazılacak alanlara çevirir. Kural:
 * interest-engine/calc-prep/interest-choice.ts. Hiçbir şey yazmaz; yazım iki kişi onayından geçer.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ClaimItemController.interestAlternatives() → GET /claim-items/:id/interest-alternatives
 * - ClaimItemService.updateFromUser() → PUT /claim-items/:id (`interestChoice`)
 * </remarks>
 */
@Injectable()
export class ClaimInterestChoiceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly moduleRef: ModuleRef,
  ) {}

  /** Hesap motoru çalışma anında bulunur (ClaimItemModule, InterestEngineModule'ü içe aktarmaz); yoksa karşılaştırma ve seçim kapalıdır. */
  private engine(): { balance: CaseBalanceService; rates: RateProviderService } {
    try {
      return { balance: this.moduleRef.get(CaseBalanceService, { strict: false }), rates: this.moduleRef.get(RateProviderService, { strict: false }) };
    } catch {
      throw new ServiceUnavailableException('Faiz hesabı şu anda yapılamıyor; seçim kaydedilmedi.');
    }
  }

  async alternatives(tenantId: string, claimItemId: string, asOfDate = turkeyCalendarDate(new Date())): Promise<InterestAlternatives> {
    const item = await this.prisma.claimItem.findFirst({ where: { id: claimItemId, tenantId } });
    if (!item) throw new NotFoundException('Alacak kalemi bulunamadı');
    const plan = await this.plan(tenantId, item);
    if (typeof plan === 'string') return { kind: null, asOfDate, reason: plan, rateKindRequired: false, contractRateUnknown: false, alternatives: [], difference: null };
    const alternatives: InterestAlternative[] = [];
    for (const { override, patch: _patch, ...option } of plan.options) {
      alternatives.push({ ...option, interest: await this.interestOf(tenantId, item, asOfDate, override) });
    }
    const amounts = alternatives.map((row) => row.interest);
    return {
      kind: plan.kind,
      asOfDate,
      reason: null,
      rateKindRequired: plan.rateKindRequired,
      contractRateUnknown: plan.contractRateUnknown,
      alternatives,
      difference: amounts.some((amount) => amount === null) ? null : kurus(Math.max(...(amounts as number[])) - Math.min(...(amounts as number[]))),
    };
  }

  /** Seçimi denetler ve onay talebine yazılacak alanları döner. Seçim başka değişiklikle birlikte gönderilemez. */
  async derivePatch(tenantId: string, actorUserId: string, item: any, patch: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (Object.keys(patch).length !== 1) throw new BadRequestException('Faiz seçimi başka bir değişiklikle birlikte gönderilemez.');
    const input = patch.interestChoice as InterestChoiceDto | null;
    if (!input) throw new BadRequestException('Faiz seçimi boş olamaz.');
    let reason: string;
    let sourceReference: string;
    try {
      reason = choiceReason(input.reason);
      sourceReference = reference(input.sourceReference);
    } catch (error) {
      if (error instanceof ClaimRateRecordError) throw new BadRequestException(error.message);
      throw error;
    }
    const plan = await this.plan(tenantId, item);
    if (typeof plan === 'string') throw new BadRequestException(plan);
    const limit = plan.kind === 'TBK_SINIR';
    const rateKind = limit && plan.rateKindRequired ? (input.rateKind ?? null) : null;
    if (limit && typeof input.bothMerchants !== 'boolean') {
      throw new BadRequestException('İşin iki tarafın da ticari işletmesiyle ilgili olup olmadığını belirtin.');
    }
    if (limit && plan.rateKindRequired && !rateKind) throw new BadRequestException('Yazılı oranın akdi faiz mi temerrüt faizi mi olduğunu belirtin.');
    if ((input.chosen === 'YAZILI_ORAN' || input.chosen === 'KAYITLI_ORAN') && limit && !input.bothMerchants) {
      const [over] = plan.exceeded(input.chosen, rateKind);
      if (over) throw limitError(over);
    }
    const chosen = plan.options.find((option) => option.code === input.chosen && (option.code !== 'SINIR_ORANI' || option.rateKind === rateKind));
    if (!chosen) throw new BadRequestException('Seçilen hesap bu alacak kaleminde yok.');
    const now = new Date();
    const asOfDate = turkeyCalendarDate(now);
    const { alternatives } = await this.alternatives(tenantId, item.id, asOfDate);
    const choice: InterestChoice = {
      kind: plan.kind,
      chosen: chosen.code,
      reason,
      sourceReference,
      bothMerchants: limit ? (input.bothMerchants as boolean) : null,
      rateKind,
      maxRatePercent: limit ? chosen.ratePercent : null,
      ...plan.measure,
      ...plan.contract,
      asOfDate,
      compared: alternatives.filter((row) => !row.rateKind || row.rateKind === rateKind).map(({ code, interest }) => ({ code, interest })),
      decidedById: actorUserId,
      decidedAt: now.toISOString(),
    };
    return { ...chosen.patch, interestChoice: choice };
  }

  /**
   * İşin iki tarafın ticari işi olmadığı kaydedilmiş kalemde oran, sonraki olağan değişiklikle de emredici sınırın üstüne
   * çıkarılamaz. Sınırın ölçü günü sonradan belirsizleşmişse (ikinci alacak eklendi, işlemiş faiz kaydının günü silindi) seçimin
   * denetlediği orandan yükseği de yazılamaz; belirsizlik sınırı gevşetmez. Ticari iş beyan edilmiş kalemde sınır emredici
   * değildir, yazım durdurulmaz (hesaptaki karşılığı: mandatoryLimitStop).
   *
   * <remarks>Çağrıldığı yerler: ClaimItemService.updateFromUser() → PUT /claim-items/:id</remarks>
   */
  async assertMandatoryLimit(tenantId: string, item: any, patch: Record<string, unknown>): Promise<void> {
    const choice = parseInterestChoice(item.interestChoice);
    if (choice?.kind !== 'TBK_SINIR' || choice.bothMerchants) return;
    if (!['interestTypeCode', 'interestType', 'interestRate', 'interestRateSchedule', 'issueDate', 'interestStartDate'].some((field) => field in patch)) return;
    const next = { ...item, ...patch };
    if (next.currency !== 'TRY' || !next.interestTypeCode) return;
    let written: ReturnType<typeof writtenRatesOf>;
    try {
      written = writtenRatesOf(next);
    } catch (error) {
      if (error instanceof ClaimRateRecordError) throw new BadRequestException(error.message);
      throw error;
    }
    if (!requiresFixedRate(written.source.interestType)) return;
    const measured = await this.legalRateAtBirth(tenantId, next);
    const unknown = measured.unknown;
    if (unknown && exceedsCheckedLimit(written.source, choice, writtenRatesOf(item).source)) {
      throw new BadRequestException({
        code: 'EMREDICI_SINIR_ASILAMAZ',
        message: `Oran, kayıtlı faiz seçiminde denetlenen orandan (${percentText((choice.maxRatePercent ?? 0) / 100)}) yüksek yazılamaz; iş iki tarafın da ticari işletmesiyle ilgili değil ve Türk Borçlar Kanunu m.88 / m.120 sınırı yeniden ölçülemedi: ${unknown}`,
      });
    }
    if (measured.legalRate === null) return;
    const [over] = exceededLimits(written.source, measured.legalRate, choice.rateKind);
    if (over) throw limitError(over);
  }

  /**
   * Alacağın doğduğu günün kanuni oranı; gün ya da oran kesin değilse nedeni (`unknown`). İşlemiş faiz kaydının sahibi belirsizse
   * `legalRate` alacağın kendi başlangıcına göredir: aynı günde başlayan başka alacak varsa (`sameDayClaim`) karşılaştırma onunla
   * yapılır, yoksa yalnız en geç doğum günü olarak yazım ve hesapta aşılamaz. Denetlenmiş sınır iki hâlde de gevşemez.
   *
   * <remarks>Çağrıldığı yerler: ClaimInterestChoiceService.plan(), assertMandatoryLimit()</remarks>
   */
  private async legalRateAtBirth(tenantId: string, item: any): Promise<{ legalRate: number | null; day: string | null; unknown?: string; sameDayClaim?: true }> {
    const caseRow = await this.prisma.case.findFirst({ where: { id: item.caseId, tenantId }, select: { caseDate: true } });
    const filingDay = filingDayOf(caseRow?.caseDate);
    const issued = toISO(item.issueDate);
    const recorded = issued ? null : await this.recordedStart(tenantId, item, filingDay);
    const owner = recorded && 'unknown' in recorded ? { unknown: recorded.unknown, sameDayClaim: recorded.sameDayClaim } : {};
    const born = issued ?? (recorded && 'day' in recorded ? recorded.day : null) ?? this.ownStart(item, filingDay);
    if (!born) return { legalRate: null, day: null, unknown: owner.unknown ?? 'faiz başlangıç günü yazılı değil.' };
    const [legal] = (await this.engine().rates.getRatesForPeriod({ tenantId, interestType: InterestTypeCode.LEGAL_3095, startDate: born, endDate: born, currency: 'TRY' }))
      .filter((row) => row.validFrom <= born && (!row.validTo || row.validTo >= born));
    return legal ? { legalRate: legal.annualRate, day: born, ...owner } : { legalRate: null, day: born, unknown: owner.unknown ?? 'alacağın doğduğu günün kanuni oranı kayıtlı değil.' };
  }

  /**
   * İşlemiş faiz kaydına göre faizin başladığı gün (kural: recordedInterestStart, hesapla aynı).
   *
   * <remarks>Çağrıldığı yerler: ClaimInterestChoiceService.plan()</remarks>
   */
  private async recordedStart(tenantId: string, item: any, filingDay: string | null): Promise<ReturnType<typeof recordedInterestStart>> {
    const rows = (await this.prisma.claimItem.findMany({ where: { tenantId, caseId: item.caseId } })).filter((row) => row.currency === item.currency);
    const principals = rows.map((row) => (row.id === item.id ? item : row))
      .filter((row) => row.itemType === 'PRINCIPAL' && !row.isVirtual && !['CANCELLED', 'WAIVED'].includes(row.status) && row.interestAccrualStatus !== 'NO_INTEREST');
    return recordedInterestStart(
      rows.map((row) => ({ itemType: row.itemType, isVirtual: row.isVirtual, status: row.status, amount: toNum(row.amount) ?? 0, demandedAmount: toNum(row.demandedAmount), interestStartDate: toISO(row.interestStartDate) })),
      principals.map((row) => ({ start: this.ownStart(row, filingDay) })),
      filingDay,
      this.ownStart(item, filingDay),
      item.itemType,
    );
  }

  private ownStart(item: any, filingDay: string | null): string | null {
    return toISO(item.interestStartDate) ?? (item.interestStartDateProvenance === 'ENFORCEMENT_PROCEEDING_DATE' ? filingDay : null);
  }

  /** Kalemde karşılaştırılacak iki hesap ya da neden olmadığı. */
  private async plan(tenantId: string, item: any): Promise<Plan | string> {
    if (item.currency !== 'TRY') return 'Bu karşılaştırma yalnız Türk Lirası alacakta yapılır.';
    if (item.interestAccrualStatus !== 'ACCRUES' || !item.interestTypeCode) return 'Kalemde işleyen bir faiz seçilmemiş.';
    const code = mapPersistedInterestTypeCode(item.interestTypeCode) as InterestTypeCode;

    if (code === InterestTypeCode.TTK_1530 || (code === InterestTypeCode.COMMERCIAL_AVANS_3095_2_2 && item.ttk1530Terms != null)) {
      if (item.ttk1530Terms == null) return 'Önce TTK 1530 koşullarını kaydedin.';
      const option = (choice: 'TTK_1530' | 'AVANS', type: InterestTypeCode) => ({
        code: choice, rateKind: null, ratePercent: null, override: { interestTypeCode: type, interestType: null }, patch: { interestTypeCode: type },
      });
      return {
        kind: 'TTK1530_AVANS', rateKindRequired: false, contractRateUnknown: false, measure: {}, contract: {}, exceeded: () => [],
        options: [option('TTK_1530', InterestTypeCode.TTK_1530), option('AVANS', InterestTypeCode.COMMERCIAL_AVANS_3095_2_2)],
      };
    }

    if (!requiresFixedRate(code)) return 'Bu kalemde karşılaştırılacak ikinci bir faiz hesabı yok.';
    const current = writtenRatesOf(item);
    const { single, source } = current;
    const measured = await this.legalRateAtBirth(tenantId, item);
    const { legalRate, day: measuredOn, unknown } = measured;
    const recordedChoice = parseInterestChoice(item.interestChoice);
    if (unknown && recordedChoice?.kind === 'TBK_SINIR' && !recordedChoice.bothMerchants && exceedsCheckedLimit(source, recordedChoice)) {
      return `Yazılı oran, kayıtlı faiz seçiminde denetlenen sınırı aşıyor ve sınır yeniden ölçülemedi: ${unknown} ${LOWER_TO_CHECKED}`;
    }
    if (legalRate === null || measuredOn === null || (unknown && !measured.sameDayClaim)) return `Sözleşme oranının sınırı ölçülemedi: ${unknown}`;
    // Sınır başka güne göre ölçülmeye başladıysa oran yeni sınırın içinde kalsa da seçim yenilenir; yoksa duran hesap açılamaz
    const renew = !unknown && limitMeasureChanged(recordedChoice, measuredOn, legalRate);
    if (exceededLimits(source, legalRate, 'AKDI').length === 0 && !renew) return 'Sözleşme oranı Türk Borçlar Kanunu m.88 ve m.120 sınırlarını aşmıyor; ikinci hesap yok.';

    const limitPercent = (kind: ContractRateKind): number => percentOf(legalRate * LIMIT_FACTOR[kind].factor);
    const contract = contractRatesOf(item, current, recordedChoice);
    const { rows, highest, source: offered } = contract ?? current;
    const exceeded = (kind: ContractRateKind | null) => exceededLimits(offered, legalRate, kind);
    const declared = (chosen: InterestChoiceCode, rateKind: ContractRateKind | null, maxRatePercent: number) =>
      ({ kind: 'TBK_SINIR' as const, chosen, bothMerchants: true, rateKind, maxRatePercent });
    const ratesAs = (written: WrittenRates, interestChoice: ReturnType<typeof declared>): Pick<Plan['options'][number], 'override' | 'patch'> => {
      if (sameRates(written, current)) return { override: { interestChoice }, patch: {} };
      return single
        ? { override: { interestRate: written.highest, interestChoice }, patch: { interestRate: written.highest } }
        : { override: { rateSchedule: toBucketRateSchedule(written.rows), interestChoice }, patch: { interestRateSchedule: written.rows } };
    };
    const options: Plan['options'] = contract
      ? [{ code: 'YAZILI_ORAN', rateKind: null, ratePercent: highest, ...ratesAs(contract, declared('YAZILI_ORAN', null, highest)) }]
      : [];
    if (single) {
      for (const kind of CONTRACT_RATE_KINDS.filter((candidate) => exceeded(candidate).length > 0)) {
        const rate = limitPercent(kind);
        options.push({
          code: 'SINIR_ORANI', rateKind: kind, ratePercent: rate,
          override: { interestRate: rate, interestChoice: declared('SINIR_ORANI', kind, rate) }, patch: { interestRate: rate },
        });
      }
    } else if (exceeded(null).length > 0) {
      const capped = rows.map((row): ClaimRateRow => (row.kind === 'AKDI' || row.kind === 'TEMERRUT'
        ? { ...row, annualRatePercent: Math.min(row.annualRatePercent, limitPercent(row.kind)) } : row));
      const rate = Math.max(...capped.map((row) => row.annualRatePercent));
      options.push({
        code: 'SINIR_ORANI', rateKind: null, ratePercent: rate,
        override: { rateSchedule: toBucketRateSchedule(capped), interestChoice: declared('SINIR_ORANI', null, rate) }, patch: { interestRateSchedule: capped },
      });
    }
    // Kalemde duran oran yeni sınırla aynıysa ikinci kez sunulmaz
    const offeredAlready = options.some(({ ratePercent, patch }) =>
      sameRates({ highest: ratePercent as number, rows: (patch.interestRateSchedule as ClaimRateRow[] | undefined) ?? current.rows }, current));
    if (!offeredAlready) {
      options.push({ code: 'KAYITLI_ORAN', rateKind: null, ratePercent: current.highest, ...ratesAs(current, declared('KAYITLI_ORAN', null, current.highest)) });
    }
    return {
      kind: 'TBK_SINIR', options, rateKindRequired: single, contractRateUnknown: !contract,
      measure: { measuredOn, legalRatePercent: percentOf(legalRate) },
      contract: !contract ? {} : single ? { contractRatePercent: highest } : { contractRateSchedule: rows },
      exceeded: (chosen, kind) => exceededLimits(chosen === 'KAYITLI_ORAN' ? source : offered, legalRate, kind),
    };
  }

  /** Dosya hesabı, yalnız bu kalemin faizi değiştirilerek; ödemeler ve öbür kalemler aynıdır. */
  private async interestOf(tenantId: string, item: { id: string; caseId: string; currency: string }, asOfDate: string, override: Partial<ClaimItemInput>): Promise<number | null> {
    const result = await this.engine().balance.computeCaseBalance(tenantId, item.caseId, asOfDate, undefined, { itemOverrides: new Map([[item.id, override]]) });
    const row = result.currencyResults.find((entry) => entry.currency === item.currency)?.result;
    if (!row) return null;
    const segments = row.segments.filter((segment) => segment.claimBucketId === item.id);
    return segments.length === 0 ? null : kurus(segments.reduce((sum, segment) => sum + segment.segmentInterest, 0));
  }
}
