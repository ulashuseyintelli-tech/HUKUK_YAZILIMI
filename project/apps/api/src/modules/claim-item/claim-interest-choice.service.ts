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
  carriedLimitChoice,
  checkedLimitExceeded,
  checkedLimitText,
  choiceReason,
  contractRates,
  exceededLimits,
  isWrittenRate,
  limitChoiceOf,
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
  /** Sözleşmedeki asıl oran bilinmiyor (kayıtta yok ya da kalemin oranı seçimden sonra değiştirilmiş); avukat denetler. */
  contractRateUnknown: boolean;
  /** Avukat sözleşmedeki asıl oranı bildirebilir mi: tek oran, çizelge ya da hayır (önceki seçim yok). */
  contractRateInput: 'ORAN' | 'CIZELGE' | null;
  /** Kayıtta duran, kalemdekinden başka oranlar. */
  earlierRatePercents: number[];
  /** Çizelgeler: kalem çizelgeliyse ilki kalemdeki, öbürleri önceki kayıtlardaki. */
  rateSchedules: ClaimRateRow[][];
  alternatives: InterestAlternative[];
  /** En yüksek ile en düşük faiz arasındaki fark; biri hesaplanamadıysa null. */
  difference: number | null;
}

export interface StatedContractRate { contractRatePercent?: number; contractRateScheduleIndex?: number }
type ContractRateState = Pick<InterestAlternatives, 'contractRateUnknown' | 'contractRateInput' | 'earlierRatePercents' | 'rateSchedules'>;
const NO_CONTRACT_STATE: ContractRateState = { contractRateUnknown: false, contractRateInput: null, earlierRatePercents: [], rateSchedules: [] };

interface Plan {
  kind: InterestChoice['kind'];
  options: Array<Omit<InterestAlternative, 'interest'> & { override: Partial<ClaimItemInput>; patch: Record<string, unknown> }>;
  rateKindRequired: boolean;
  state: ContractRateState;
  /** TBK sınırı: ölçü günü ve o günün kanuni oranı; seçimle birlikte yazılır. */
  measure: Pick<InterestChoice, 'measuredOn' | 'legalRatePercent'>;
  /** TBK sınırı: seçimle birlikte yazılan oran kaydı; asıl oran biliniyorsa o, bilinmiyorsa kaybolacak öbür oranlar. */
  rates: (option: Plan['options'][number]) => Pick<InterestChoice, 'contractRatePercent' | 'contractRateSchedule' | 'appliedRateSchedule' | 'earlierRatePercents' | 'earlierRateSchedules'>;
  /** TBK sınırı: yazılı ya da kayıtlı oranın, söylenen türe göre aşımı. */
  exceeded: (chosen: InterestChoiceCode, kind: ContractRateKind | null) => ExceededLimit[];
  /** TBK sınırı: ölçü kesin değilken seçenek, önceki seçimde denetlenen sınırı aşıyorsa ret (`checkedLimitError`); yoksa null. */
  overChecked: (option: Plan['options'][number], kind: ContractRateKind | null) => BadRequestException | null;
  /** TBK sınırı: ölçü kesin değilken önceki seçim ticari olmayan işteyse ölçünün neden bilinmediği; yoksa null. */
  heldBy: string | null;
}

/** Karşılaştırma yapılamıyorsa nedeni; asıl oranın bildirilebildiği kalemde `state` bunu söyler. */
interface NoPlan { reason: string; state?: ContractRateState; code?: 'EMREDICI_SINIR_ASILAMAZ' }

/** Kalemin oranı iki ondalıkla saklanır; yuvarlama farkı ayrı bir oran sayılmaz (yüzde). */
const SAME_RATE = 0.0075;
const percentOf = (rate: number): number => Number(rateToPercent(rate).toFixed(6));
const limitError = (over: ExceededLimit): BadRequestException =>
  new BadRequestException({
    code: 'EMREDICI_SINIR_ASILAMAZ',
    message: `Yazılı ${LIMIT_FACTOR[over.kind].label} faiz oranı Türk Borçlar Kanunu ${LIMIT_FACTOR[over.kind].article} sınırını (${percentText(over.limit)}) aşıyor. İş iki tarafın da ticari işletmesiyle ilgili olmadığından bu oran yazılamaz.`,
  });
/**
 * Ölçü belirsizliği "faizin başladığı günü yazın" diye bildirilir; gün zaten doğruysa bu bir çıkış değildir ve kullanıcıyı gerçeğe
 * aykırı gün yazmaya götürür. Ret metinleri bu cümleyle, o durumda neyin açık olduğunu da söyler.
 */
const KEEP_TRUE_DAY = 'Faizin gerçekten başladığı gün kalemde zaten yazılıysa o günü değiştirmeyin';
const WITHIN_LIMITS = 'Türk Borçlar Kanunu m.88 ve m.120 sınırlarını aşmıyor';
const UNKNOWN_CONTRACT_RATE = 'sözleşmedeki asıl oran bilinmediğinden ikinci hesap yapılamadı';
/** Kalemin yazılı sözleşme oranları: çizelge varsa çizelge, yoksa tek oran. */
const writtenRatesOf = (item: any) => {
  const rows = parseClaimRateSchedule(item.interestRateSchedule, item.currency);
  const single = rows.length === 0;
  const fixed = toNum(item.interestRate);
  // Türü boş kalemde yazılı oran ancak sözleşme faizi olarak işleyebilir
  const interestType = item.interestTypeCode ? (mapPersistedInterestTypeCode(item.interestTypeCode) as InterestTypeCode) : InterestTypeCode.CONTRACTUAL;
  const highest = Math.max(single ? (fixed as number) : 0, ...rows.filter((row) => !isBankRate(row.kind)).map((row) => row.annualRatePercent));
  return { rows, single, fixed, highest, source: { interestType, rateSchedule: toBucketRateSchedule(rows), ...(single && fixed ? { fixedRate: fixed / 100 } : {}) } };
};
type WrittenRates = ReturnType<typeof writtenRatesOf>;
/**
 * Ölçü kesin değilken (`unknown`) ticari olmayan işte yazılacak oran, önceki seçimde denetlenen sınırı aşıyorsa ret; yoksa null.
 * `kind`: seçimde oranın türü yeniden söyleniyorsa o tür de denetlenir, tür değiştirilerek sınır gevşetilemez.
 *
 * <remarks>Çağrıldığı yerler: assertMandatoryLimit() (elle yazma), plan() (karşılaştırma ve seçim)</remarks>
 */
const checkedLimitError = (next: WrittenRates, choice: InterestChoice, unknown: string, kind: ContractRateKind | null = null): BadRequestException | null => {
  const sameKind = checkedLimitExceeded(next.source, choice);
  const over = sameKind ?? (kind && checkedLimitExceeded(next.source, choice, kind));
  if (!over) return null;
  return new BadRequestException({
    code: 'EMREDICI_SINIR_ASILAMAZ',
    message: `${sameKind || !kind
      ? `Oran, kayıtlı faiz seçiminde denetlenen orandan (${checkedLimitText(choice, over)}) yüksek yazılamaz`
      : `Oran, kayıtlı faiz seçiminde denetlenen kanuni orana göre ${LIMIT_FACTOR[kind].label} faiz sınırını (${percentText(over.limit)}) aşıyor`}; iş iki tarafın da ticari işletmesiyle ilgili değil ve Türk Borçlar Kanunu m.88 / m.120 sınırı yeniden ölçülemedi: ${unknown} ${KEEP_TRUE_DAY}; bu oran sınır ölçülmeden yazılamaz.`,
  });
};
/** Kalemin sözleşme satırları (tür, dönem, oran) aynen duruyor mu; oran farkı yuvarlanmaz, art arda küçük artışlar da değişikliktir. */
const contractRowsKept = (before: ClaimRateRow[], after: ClaimRateRow[]): boolean => {
  const key = (rows: ClaimRateRow[]): string => JSON.stringify(rows.filter((row) => !isBankRate(row.kind)).map((row) => [row.kind, row.validFrom, row.validTo ?? null, row.annualRatePercent]).sort());
  return key(before) === key(after);
};
const sameRate = (a: number, b: number): boolean => Math.abs(a - b) <= SAME_RATE;
const sameRow = (row: ClaimRateRow) => (own: ClaimRateRow): boolean => own.kind === row.kind && own.validFrom === row.validFrom;
/** Çizelgenin bütün satırları `rows` içinde aynı oranla duruyor mu (sonradan eklenen dönem engel değildir). */
const rowsKept = (schedule: ClaimRateRow[], rows: ClaimRateRow[]): boolean =>
  schedule.every((row) => { const own = rows.find(sameRow(row)); return own !== undefined && sameRate(own.annualRatePercent, row.annualRatePercent); });
const sameSchedule = (a: ClaimRateRow[], b: ClaimRateRow[]): boolean => a.length === b.length && rowsKept(a, b) && a.every((row) => b.find(sameRow(row))?.validTo === row.validTo);
/** Oran, seçimin kaleme bıraktığından farklı: seçimden sonra elle değiştirilmiştir. */
const editedAfterChoice = (current: WrittenRates, previous: InterestChoice | null): boolean => {
  if (previous?.kind !== 'TBK_SINIR') return false;
  if (!current.single && previous.appliedRateSchedule) return !rowsKept(previous.appliedRateSchedule, current.rows);
  return previous.maxRatePercent !== null && !sameRate(current.highest, previous.maxRatePercent);
};
/**
 * Sözleşmedeki asıl oranlar; bilinmiyorsa null. Önceki seçim kalemin oranını sınıra indirmiş olabilir: asıl oran o seçimin
 * kaydından okunur. Kayıtta asıl oran yoksa ya da kalemin oranı seçimden sonra başka bir orana değiştirilmişse hangisinin
 * sözleşmenin oranı olduğu bilinemez; avukat bildirir (`statedContractRates`).
 */
const contractRatesOf = (item: any, current: WrittenRates, previous: InterestChoice | null): WrittenRates | null => {
  if (previous?.kind !== 'TBK_SINIR') return current;
  const edited = editedAfterChoice(current, previous);
  if (current.single) {
    if (previous.contractRatePercent === undefined) return null;
    if (sameRate(previous.contractRatePercent, current.highest)) return current;
    return edited ? null : writtenRatesOf({ ...item, interestRate: previous.contractRatePercent });
  }
  const before = previous.contractRateSchedule;
  if (!before) return null;
  if (rowsKept(before, current.rows)) return current;
  if (edited || !previous.appliedRateSchedule) return null;
  return writtenRatesOf({ ...item, interestRateSchedule: current.rows.map((row) => ({ ...row, annualRatePercent: before.find(sameRow(row))?.annualRatePercent ?? row.annualRatePercent })) });
};
/** Kalemde duran ve önceki seçimin kaydında yazılı bütün oranlar, eskiden yeniye; yinelenen atlanır. */
const rateHistory = (current: WrittenRates, previous: InterestChoice | null) => {
  const percents = [...(previous?.earlierRatePercents ?? []), ...(previous?.contractRatePercent === undefined ? [] : [previous.contractRatePercent]), ...(current.single ? [current.highest] : [])];
  const schedules = [...(previous?.earlierRateSchedules ?? []), ...(previous?.contractRateSchedule ? [previous.contractRateSchedule] : []), ...(current.single ? [] : [current.rows])];
  return {
    percents: percents.filter((rate, i) => percents.findIndex((own) => sameRate(own, rate)) === i),
    schedules: schedules.filter((rows, i) => schedules.findIndex((own) => sameSchedule(own, rows)) === i),
  };
};
type RateHistory = ReturnType<typeof rateHistory>;
const without = (history: RateHistory, rates: Array<Pick<WrittenRates, 'highest' | 'rows'>>): RateHistory => ({
  percents: history.percents.filter((rate) => !rates.some((own) => own.rows.length === 0 && sameRate(own.highest, rate))),
  schedules: history.schedules.filter((rows) => !rates.some((own) => sameSchedule(own.rows, rows))),
});
/** Avukatın sözleşmeden bildirdiği asıl oran; bildirilmediyse null. */
const statedContractRates = (item: any, current: WrittenRates, schedules: ClaimRateRow[][], stated: StatedContractRate): WrittenRates | null => {
  const { contractRatePercent: percent, contractRateScheduleIndex: index } = stated;
  if (percent == null && index == null) return null;
  if (current.single) {
    if (percent == null || index != null || !(percent > 0 && percent < 1000) || Math.abs(percent * 100 - Math.round(percent * 100)) > 1e-6) {
      throw new BadRequestException('Sözleşmedeki oranı sıfırdan büyük, en çok iki ondalıklı bir yüzde olarak yazın.');
    }
    return writtenRatesOf({ ...item, interestRate: percent });
  }
  const rows = percent == null ? schedules[index as number] : undefined;
  if (!rows) throw new BadRequestException('Sözleşmedeki oran çizelgesini listeden seçin.');
  return writtenRatesOf({ ...item, interestRateSchedule: rows });
};
const sameRates = (a: Pick<WrittenRates, 'highest' | 'rows'>, b: WrittenRates): boolean => (b.single ? sameRate(a.highest, b.highest) : sameSchedule(a.rows, b.rows));
/** Kalemdeki oran sözleşmedekinden yüksek mi; öyleyse seçenek olarak sunulmaz. */
const aboveContract = (current: WrittenRates, contract: WrittenRates): boolean => (current.single
  ? current.highest > contract.highest + SAME_RATE
  : current.rows.some((row) => row.annualRatePercent > (contract.rows.find(sameRow(row))?.annualRatePercent ?? Infinity) + SAME_RATE));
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

  async alternatives(tenantId: string, claimItemId: string, asOfDate = turkeyCalendarDate(new Date()), stated: StatedContractRate = {}): Promise<InterestAlternatives> {
    const item = await this.prisma.claimItem.findFirst({ where: { id: claimItemId, tenantId } });
    if (!item) throw new NotFoundException('Alacak kalemi bulunamadı');
    const plan = await this.plan(tenantId, item, stated);
    if ('reason' in plan) return { kind: null, asOfDate, reason: plan.reason, rateKindRequired: false, ...(plan.state ?? NO_CONTRACT_STATE), alternatives: [], difference: null };
    const alternatives: InterestAlternative[] = [];
    for (const row of plan.options) {
      if (plan.overChecked(row, row.rateKind)) continue;
      const { override, patch: _patch, ...option } = row;
      alternatives.push({ ...option, interest: await this.interestOf(tenantId, item, asOfDate, override) });
    }
    const amounts = alternatives.map((row) => row.interest);
    return {
      kind: plan.kind,
      asOfDate,
      reason: null,
      rateKindRequired: plan.rateKindRequired,
      ...plan.state,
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
    const stated: StatedContractRate = { contractRatePercent: input.contractRatePercent, contractRateScheduleIndex: input.contractRateScheduleIndex };
    const plan = await this.plan(tenantId, item, stated);
    if ('reason' in plan) throw new BadRequestException(plan.code ? { code: plan.code, message: plan.reason } : plan.reason);
    const limit = plan.kind === 'TBK_SINIR';
    const rateKind = limit && plan.rateKindRequired ? (input.rateKind ?? null) : null;
    if (limit && typeof input.bothMerchants !== 'boolean') {
      throw new BadRequestException('İşin iki tarafın da ticari işletmesiyle ilgili olup olmadığını belirtin.');
    }
    if (limit && plan.rateKindRequired && !rateKind) throw new BadRequestException('Yazılı oranın akdi faiz mi temerrüt faizi mi olduğunu belirtin.');
    const chosen = plan.options.find((option) => option.code === input.chosen && (option.code !== 'SINIR_ORANI' || option.rateKind === rateKind));
    const overChecked = chosen && plan.overChecked(chosen, rateKind);
    if (overChecked) throw overChecked;
    // Beyan değişirse sonraki seçimde sınır hiç denetlenmez; denetlenmiş sınır bu yolla iki adımda da aşılamaz
    if (plan.heldBy && input.bothMerchants) {
      throw new BadRequestException({
        code: 'EMREDICI_SINIR_ASILAMAZ',
        message: `Sınır yeniden ölçülemediğinden önceki seçimdeki ticari iş beyanı değiştirilemez: ${plan.heldBy} ${KEEP_TRUE_DAY}; sunulan daha düşük oran, beyan değiştirilmeden seçilebilir.`,
      });
    }
    if (isWrittenRate(input.chosen) && limit && !input.bothMerchants) {
      const [over] = plan.exceeded(input.chosen, rateKind);
      if (over) throw limitError(over);
    }
    if (!chosen) throw new BadRequestException('Seçilen hesap bu alacak kaleminde yok.');
    const now = new Date();
    const asOfDate = turkeyCalendarDate(now);
    const { alternatives } = await this.alternatives(tenantId, item.id, asOfDate, stated);
    const limitChoice = limit ? undefined : carriedLimitChoice(parseInterestChoice(item.interestChoice));
    const choice: InterestChoice = {
      kind: plan.kind,
      chosen: chosen.code,
      reason,
      sourceReference,
      bothMerchants: limit ? (input.bothMerchants as boolean) : null,
      rateKind,
      maxRatePercent: limit ? chosen.ratePercent : null,
      ...plan.measure,
      ...plan.rates(chosen),
      ...(limitChoice === undefined ? {} : { limitChoice }),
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
   * değildir, yazım durdurulmaz (hesaptaki karşılığı: mandatoryLimitStop). Kalemin türü sabit oran istemese de yazılan akdi ve
   * temerrüt satırları denetlenir: tür sonra geri çevrilebilir, akdi satır öbür türlerde de işleyebilir. O türlerde satırlara
   * dokunmayan gün ve tür değişikliği serbesttir: işleyen satır sınırı aşıyorsa hesap durur, sözleşme faizine dönüş yine denetlenir.
   *
   * @param patch Kullanıcının değiştirdiği alanlar; denetim yalnız orana, türe, para birimine ya da güne dokunulduğunda yapılır.
   * @param written Kaleme gerçekten yazılacak alanlar (sunucunun türettiği tür ve oran dahil).
   *
   * <remarks>Çağrıldığı yerler: ClaimItemService.updateFromUser() → PUT /claim-items/:id; ClaimItemService.update() (sistem yolu)</remarks>
   */
  async assertMandatoryLimit(tenantId: string, item: any, patch: Record<string, unknown>, written: Record<string, unknown> = patch): Promise<void> {
    const choice = limitChoiceOf(parseInterestChoice(item.interestChoice));
    if (!choice || choice.bothMerchants) return;
    if (!['currency', 'interestTypeCode', 'interestType', 'interestRate', 'interestRateSchedule', 'issueDate', 'interestStartDate'].some((field) => field in patch)) return;
    const next = { ...item, ...written };
    if (next.currency !== 'TRY') return;
    // Faizsiz kalemde oran işlemez; yeni satır yazılıyorsa yine denetlenir
    if (next.interestAccrualStatus === 'NO_INTEREST' && !('interestRateSchedule' in patch)) return;
    let rates: WrittenRates;
    let rowsUntouched: boolean;
    try {
      rates = writtenRatesOf(next);
      rowsUntouched = item.currency === 'TRY' && contractRowsKept(parseClaimRateSchedule(item.interestRateSchedule, item.currency), rates.rows);
    } catch (error) {
      if (error instanceof ClaimRateRecordError) throw new BadRequestException(error.message);
      throw error;
    }
    if (contractRates(rates.source).length === 0) return;
    if (rowsUntouched && !requiresFixedRate(rates.source.interestType)) return;
    const measured = await this.legalRateAtBirth(tenantId, next);
    const unknown = measured.unknown;
    const overChecked = unknown ? checkedLimitError(rates, choice, unknown) : null;
    if (overChecked) throw overChecked;
    if (measured.legalRate === null) return;
    const [over] = exceededLimits(rates.source, measured.legalRate, choice.rateKind);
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
  private async plan(tenantId: string, item: any, stated: StatedContractRate = {}): Promise<Plan | NoPlan> {
    if (item.currency !== 'TRY') return { reason: 'Bu karşılaştırma yalnız Türk Lirası alacakta yapılır.' };
    if (item.interestAccrualStatus !== 'ACCRUES' || !item.interestTypeCode) return { reason: 'Kalemde işleyen bir faiz seçilmemiş.' };
    const code = mapPersistedInterestTypeCode(item.interestTypeCode) as InterestTypeCode;

    if (code === InterestTypeCode.TTK_1530 || (code === InterestTypeCode.COMMERCIAL_AVANS_3095_2_2 && item.ttk1530Terms != null)) {
      if (item.ttk1530Terms == null) return { reason: 'Önce TTK 1530 koşullarını kaydedin.' };
      const option = (choice: 'TTK_1530' | 'AVANS', type: InterestTypeCode) => ({
        code: choice, rateKind: null, ratePercent: null, override: { interestTypeCode: type, interestType: null }, patch: { interestTypeCode: type },
      });
      return {
        kind: 'TTK1530_AVANS', rateKindRequired: false, state: NO_CONTRACT_STATE, measure: {}, rates: () => ({}), exceeded: () => [], overChecked: () => null, heldBy: null,
        options: [option('TTK_1530', InterestTypeCode.TTK_1530), option('AVANS', InterestTypeCode.COMMERCIAL_AVANS_3095_2_2)],
      };
    }

    if (!requiresFixedRate(code)) return { reason: 'Bu kalemde karşılaştırılacak ikinci bir faiz hesabı yok.' };
    const current = writtenRatesOf(item);
    const { single, source } = current;
    const measured = await this.legalRateAtBirth(tenantId, item);
    const { legalRate, day: measuredOn, unknown } = measured;
    const previous = limitChoiceOf(parseInterestChoice(item.interestChoice));
    const history = rateHistory(current, previous);
    const others = without(history, [current]);
    const rateSchedules = [...(single ? [] : [current.rows]), ...others.schedules];
    // Seçimin yenilenemediği hâllerde de asıl oranın bilinmediği bildirilir; bildirilecek yeni oran orada bir şey değiştirmez
    const closed = (rates: WrittenRates | null): ContractRateState => ({ contractRateUnknown: !rates, contractRateInput: null, earlierRatePercents: others.percents, rateSchedules });
    if (unknown && previous && !previous.bothMerchants && checkedLimitExceeded(source, previous)) {
      return { reason: `Yazılı oran, kayıtlı faiz seçiminde denetlenen sınırı aşıyor ve sınır yeniden ölçülemedi: ${unknown} ${LOWER_TO_CHECKED}`, state: closed(contractRatesOf(item, current, previous)) };
    }
    if (legalRate === null || measuredOn === null || (unknown && !measured.sameDayClaim)) {
      return { reason: `Sözleşme oranının sınırı ölçülemedi: ${unknown}`, state: closed(contractRatesOf(item, current, previous)) };
    }
    // Sınır başka güne göre ölçülmeye başladıysa oran yeni sınırın içinde kalsa da seçim yenilenir; yoksa duran hesap açılamaz
    const renew = !unknown && limitMeasureChanged(previous, measuredOn, legalRate);
    const declaredContract = statedContractRates(item, current, rateSchedules, stated);
    if (declaredContract && !previous) throw new BadRequestException('Kalemde faiz seçimi kaydı yok; sözleşmedeki oranı kalemin oranına yazın.');
    const contract = declaredContract ?? contractRatesOf(item, current, previous);
    const overLimit = (written: WrittenRates | null): boolean => written !== null && exceededLimits(written.source, legalRate, 'AKDI').length > 0;
    // Ölçü kesin değilken asıl oran karşılaştırmayı açmaz: ticari olmayan işte denetlenen sınır, gevşek bir ölçüyle aşılamaz
    const held = unknown && previous && !previous.bothMerchants ? { previous, unknown } : null;
    const notRenewable: NoPlan = {
      code: 'EMREDICI_SINIR_ASILAMAZ',
      state: closed(contract),
      reason: `Sınır yeniden ölçülemediğinden faiz seçimi yenilenemez: ${unknown} ${KEEP_TRUE_DAY}: kalem kayıtlı oranla hesaplanmaya devam eder ve oran düşürülebilir; ` +
        'önceki seçimdeki ticari iş beyanı ölçü kesinleşene kadar değiştirilemez.',
    };
    if (held && !overLimit(current)) {
      if (overLimit(contract)) return notRenewable;
      return {
        reason: contract ? `Kalemdeki oran ${WITHIN_LIMITS}; ikinci hesap yok.` : `Kalemdeki oran ${WITHIN_LIMITS}; ${UNKNOWN_CONTRACT_RATE} ve faiz seçimi sınır yeniden ölçülene kadar yenilenemez: ${unknown}`,
        state: closed(contract),
      };
    }
    const state: ContractRateState = { contractRateUnknown: !contract, contractRateInput: !previous ? null : single ? 'ORAN' : 'CIZELGE', earlierRatePercents: others.percents, rateSchedules };
    if (!overLimit(current) && !overLimit(contract) && !renew && !declaredContract) {
      return { reason: contract ? `Sözleşme oranı ${WITHIN_LIMITS}; ikinci hesap yok.` : `Kalemdeki oran ${WITHIN_LIMITS}; ${UNKNOWN_CONTRACT_RATE}.`, state };
    }

    const limitPercent = (kind: ContractRateKind): number => percentOf(legalRate * LIMIT_FACTOR[kind].factor);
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
    if (!offeredAlready && !(contract && aboveContract(current, contract))) {
      const code = editedAfterChoice(current, previous) ? 'KALEMDEKI_ORAN' as const : 'KAYITLI_ORAN' as const;
      options.push({ code, rateKind: null, ratePercent: current.highest, ...ratesAs(current, declared(code, null, current.highest)) });
    }
    const ratesOf = ({ patch }: Plan['options'][number]): WrittenRates => writtenRatesOf({ ...item, ...patch });
    const overChecked: Plan['overChecked'] = (option, kind) => (held ? checkedLimitError(ratesOf(option), held.previous, held.unknown, kind) : null);
    // Geriye yalnız kalemde duran oran kalıyorsa karşılaştırılacak ikinci hesap yoktur
    if (held && options.every((option) => overChecked(option, option.rateKind) !== null || sameRates(ratesOf(option), current))) return notRenewable;
    return {
      kind: 'TBK_SINIR', options, rateKindRequired: single, state, overChecked, heldBy: held?.unknown ?? null,
      measure: { measuredOn, legalRatePercent: percentOf(legalRate) },
      rates: ({ ratePercent, patch }) => {
        const applied = single ? [] : ((patch.interestRateSchedule as ClaimRateRow[] | undefined) ?? current.rows);
        const lost = without(history, [{ highest: ratePercent as number, rows: applied }, ...(contract ? [contract] : [])]);
        return {
          ...(!contract ? {} : single ? { contractRatePercent: highest } : { contractRateSchedule: rows }),
          ...(single ? {} : { appliedRateSchedule: applied }),
          ...(previous && (!contract || declaredContract) && lost.percents.length > 0 ? { earlierRatePercents: lost.percents } : {}),
          ...(previous && (!contract || declaredContract) && lost.schedules.length > 0 ? { earlierRateSchedules: lost.schedules } : {}),
        };
      },
      exceeded: (chosen, kind) => exceededLimits(chosen === 'YAZILI_ORAN' ? offered : source, legalRate, kind),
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
