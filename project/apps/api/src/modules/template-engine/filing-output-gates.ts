/**
 * Takip talebi, ödeme / icra emri ve UYAP çıktısının ortak kapıları: hesap motoru duruyorsa belge de aynı nedenle durur; belgenin
 * yazamayacağı bir faiz kaydı varsa (bitiş günü, dönemli oran, takip sonrası faiz kalemi) sessizce düşmez, çıktı gerekçesiyle durur.
 */
import { BadRequestException } from '@nestjs/common';
import { rateToPercent, requiresFixedRate } from '@shared/types';
import { roleRefusal } from '../../common/f03-role-refusal';
import type { PrismaService } from '../../prisma/prisma.service';
import { addDays } from '../interest-engine/segments/day-count-calculator';
import type { CaseBalanceFxInterest, CaseBalanceResult, CaseBalanceService } from '../interest-engine/orchestration/case-balance.service';
import { toClaimItemInput, toISO } from '../interest-engine/orchestration/claim-item-input';
import { INTEREST_RATE_UNAVAILABLE_CODE } from '../interest-engine/rates/interest-rate-unavailable';
import { hasUnledgeredCollection, UNLEDGERED_COLLECTION_REASON } from '../interest-engine/orchestration/unledgered-collections';
import { isBankRate } from '../interest-engine/calc-prep/claim-rate-records';
import { closedContractPeriod } from '../interest-engine/calc-prep/rate-coverage';
import { InterestTypeCode } from '../interest-engine/types/domain.types';
import { reportInterestOf } from '../report/report-interest';
import { buildEngineAccount, PAYMENT_REASON_CODES } from '../interest-engine/engine-account/engine-account';
import { isClientFinanceHidden } from '../work-scope-permission/client-finance-scope';
import type { DocumentTextKey } from './document-text-registry';
import { pendingTexts, type RatePeriod } from './interest-text-plan';
import { filingRecordsOf, hasRecordedInterestBeforeFiling, type FilingClaims } from './filing-claims';
import { FX_OUTPUT_MISMATCH_CODE, FxEquivalentMismatch, isConvertingForm, isForeignCurrency, readFxClaimOutput, type FxClaimOutput } from './fx-claim-output';
import { accruedBeforeFiling, type AccruedBeforeFiling } from './accrued-interest';
import { itemDemandsInterest } from './interest-rate-gate';
import { assertDescribedPeriodMatches } from './recorded-interest-period';
import { interestCodeOf } from './uyap-line-rates';
import { isPrincipalClaimType, isTemplateEligibleClaimItem, templateTotalsBucket, type ProceedingKind } from './template-case-classification';
import type { TemplateInterestInfo } from './template-interest-info';

/** Motorun takip gününde kalem için kullandığı doğrulanmış oran. */
export interface FilingDayRate {
  rate: number;
  rateId: string;
  rateSource: string;
}

export interface FilingEngine {
  /** Motorun hesap yapamama nedeni; yoksa null. */
  stop: string | null;
  rates: ReadonlyMap<string, FilingDayRate>;
  /** Asıl alacak kalemlerinin takip gününe kadar işlemiş faizi (kayıt kimliğiyle); tutar okunamıyorsa null. */
  accrued?: ReadonlyMap<string, AccruedBeforeFiling> | null;
  /** Yan alacakların faizi de okunarak aynı tutarlar; yalnız faizi ayrı ayrı yazılan dosyada kullanılır. */
  accruedWithSides?: ReadonlyMap<string, AccruedBeforeFiling> | null;
  /** Masraf / yan alacak kalemlerinin takip günü oranı. */
  sideRates?: ReadonlyMap<string, FilingDayRate>;
  /** Kaydı eksik olduğu için motorun faiz işletmediği yan alacaklar. */
  sideInterestMissing?: ReadonlySet<string>;
  /** Takip gününe kadar uygulanan oranlar (yıllık yüzde), kalem başına ve oranın değiştiği günlerle. */
  periods?: ReadonlyMap<string, readonly RatePeriod[]>;
  /** Takip kuruyla çevrilen alacağın takip öncesi döviz faizi. */
  fxInterest?: readonly CaseBalanceFxInterest[];
}

const stopError = (code: string, message: string, texts: readonly DocumentTextKey[] = []): BadRequestException =>
  new BadRequestException({ code, message: `Belge üretilmedi: ${message}`, ...(texts.length > 0 ? pendingTexts(texts) : {}) });
const trDate = (iso: string): string => iso.split('-').reverse().join('.');

/** Hesap motoru bu dosyanın faizini hesaplamıyorsa takip belgesinin nedeni. */
export const engineStopError = (reason: string): BadRequestException =>
  new BadRequestException({ code: INTEREST_RATE_UNAVAILABLE_CODE, reason: 'CASE_INTEREST_UNAVAILABLE', message: `Belge üretilmedi: ${reason}` });

/**
 * Soru 50-A: mahsup kaydı olmayan eski tahsilat varken borç belgesi çıkmaz; tahsilatın günü takipten sonra olsa da sessizce yok sayılmaz.
 * Mali izni olmayan kişiye her hesap engelinde yazılan genel cümle döner (soru 61-A).
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - TemplateEngineService.getCaseData() → takip talebi, ödeme / icra emri; UYAP çıktıları için neden
 * - readCaseDocumentAmounts() → /documents belgeleri ve önizleme
 * </remarks>
 */
export async function unledgeredCollectionStop(reader: { prisma: PrismaService; actorUserId?: string | null }, tenantId: string, caseId: string): Promise<string | null> {
  if (!(await hasUnledgeredCollection(reader.prisma, { tenantId, caseIds: [caseId] }))) return null;
  return (await isClientFinanceHidden(reader.prisma, tenantId, reader.actorUserId, { cases: { id: caseId } })) ? SEE_ACCOUNT_SUMMARY : UNLEDGERED_COLLECTION_REASON;
}

/**
 * Hesap motorunun takip günü sonucu: bir günlük faizi hesaplayabiliyor mu ve o gün hangi oran satırını kullanıyor? Kalem kaydı ya
 * da asıl alacağı olmayan dosyada motorun asıl alacak hesabı yoktur (null).
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - TemplateEngineService.getCaseData() → takip belgeleri ve UYAP karşılaştırması
 * - readCaseDocumentAmounts() → /documents ödeme emri ve önizleme
 * </remarks>
 */
export async function readFilingEngine(
  caseBalance: Pick<CaseBalanceService, 'computeCaseBalance'> | undefined,
  tenantId: string,
  caseRecord: any,
  { filingDate, totals }: Pick<FilingClaims, 'filingDate' | 'totals'>,
  reader: { prisma: PrismaService; actorUserId?: string | null },
): Promise<FilingEngine | null> {
  if (!caseBalance || !filingDate || !(caseRecord.claimItems?.length > 0) || !(totals.principal > 0)) return null;
  let balance: CaseBalanceResult;
  try {
    balance = await caseBalance.computeCaseBalance(tenantId, caseRecord.id, addDays(filingDate, 1));
  } catch (error) {
    if (!roleRefusal(error)) throw error;
    return { stop: 'Faiz hesaplanamadı: faiz oranı tablosu bu kullanım kipinde kapalı.', rates: new Map() };
  }
  const rates = new Map<string, FilingDayRate>();
  const sideRates = new Map<string, FilingDayRate>();
  const segments = new Map<string, Array<{ from: string; rate: number }>>();
  const sideInterestMissing = new Set<string>();
  for (const { result } of balance.currencyResults) {
    for (const warning of result?.policyWarnings ?? []) {
      const id = (warning.evidence as { claimItemId?: unknown } | undefined)?.claimItemId;
      if (warning.code === 'FEE_INTEREST_BASIS_MISSING' && typeof id === 'string') sideInterestMissing.add(id);
    }
    for (const segment of result?.segments ?? []) {
      if (!(segment.days > 0) || segment.periodStart > filingDate) continue;
      if (segment.periodStart < filingDate) segments.set(segment.claimBucketId, [...(segments.get(segment.claimBucketId) ?? []), { from: segment.periodStart, rate: segment.rate }]);
      const target = (segment.component ?? 'PRINCIPAL') === 'PRINCIPAL' ? rates : sideRates;
      if (filingDate < segment.periodEnd) target.set(segment.claimBucketId, { rate: segment.rate, rateId: segment.rateId, rateSource: segment.rateSource });
    }
  }
  let stop = engineStopReason(balance, totals.currency, caseRecord.fxClaimForm);
  // Genel metin yalnız ödeme nedeninde yazılsaydı ödemenin varlığını söylerdi: mali izni olmayan kişiye her neden aynı yazılır (soru 61-A)
  if (stop && (await isClientFinanceHidden(reader.prisma, tenantId, reader.actorUserId, { cases: { id: caseRecord.id } }))) stop = SEE_ACCOUNT_SUMMARY;
  return {
    stop, rates, sideRates, sideInterestMissing,
    accrued: accruedBeforeFiling(balance, filingDate),
    accruedWithSides: accruedBeforeFiling(balance, filingDate, true),
    periods: new Map([...segments].map(([id, rows]) => [id, ratePeriods(rows)])),
    ...(balance.fxInterestBeforeFiling ? { fxInterest: balance.fxInterestBeforeFiling } : {}),
  };
}

/** Ardışık dönemler; oranı değişmeyen dönem yeniden yazılmaz. Kesir oran yüzdeye çevrilir. */
export function ratePeriods(rows: ReadonlyArray<{ from: string; rate: number }>): RatePeriod[] {
  const out: RatePeriod[] = [];
  for (const row of [...rows].sort((a, b) => a.from.localeCompare(b.from))) {
    const rate = Number(rateToPercent(row.rate).toFixed(4));
    if (out[out.length - 1]?.rate !== rate) out.push({ from: row.from, rate });
  }
  return out;
}

/** Mali izni olmayan kişiye her hesap engelinde yazılan TEK cümle: nedeni (faiz, ödeme, mahsup) söylemez, yanlış neden de göstermez. */
export const SEE_ACCOUNT_SUMMARY = 'Dosyanın tutar hesabı tamamlanamadı. Ayrıntı için dosyanın hesap özetine bakın.';

function engineStopReason(balance: CaseBalanceResult, currency: string, fxClaimForm: unknown): string | null {
  const unresolved = (balance.unsimulatedPrincipals ?? []).some((item) => item.currency === currency && item.kind === 'UNRESOLVED');
  // Türk Lirasına çevrilen talebin sonucu TL satırındadır; çevrilemediyse neden döviz satırında yazar
  const target = !unresolved && isForeignCurrency(currency) && isConvertingForm(fxClaimForm) ? 'TRY' : currency;
  const row = balance.currencyResults.find((item) => item.currency === target);
  if (row?.interestStartsAfterAsOf && !unresolved) return null; // takipten sonra başlayacak faiz hesabı durdurmaz
  const interest = reportInterestOf(balance, target);
  if (interest.available) return null;
  // Takip belgesi mali izin aramaz: takipten önceki ödemenin varlığı ret metninden anlaşılmaz (soru 61-A)
  const codes = buildEngineAccount({ balance }).paraBirimleri.find((item) => item.paraBirimi === target)?.nedenler.map((item) => item.kod) ?? [];
  return codes.some((code) => PAYMENT_REASON_CODES.has(code)) ? SEE_ACCOUNT_SUMMARY : interest.reason;
}

export interface FilingOutputInput {
  caseRecord: any;
  claims: FilingClaims;
  /** Talep cümlesi yazan belgede takibin türü. */
  kind?: ProceedingKind;
  interestInfo?: TemplateInterestInfo;
  /** Takipte faiz isteniyor mu? */
  demanded: boolean;
  /** Belge faiz isteğini yazıyor mu (takip talebi, XML, UDF, UYAP)? */
  printsInterest: boolean;
  engine: FilingEngine | null;
  /** Bu belgede basılabilecek onaylı metinler; verilmezse onay bekleyen metin isteyen belge durur. */
  texts?: ReadonlySet<DocumentTextKey>;
}

/** Kur çelişkisinin iletisindeki tutarlar mali izni olmayan kişiye yazılmaz (soru 61-A); öteki hata olduğu gibi döner. */
/// <remarks>Çağrıldığı yerler: TemplateEngineService.getCaseData(), readCaseDocumentAmounts().</remarks>
export async function withoutHiddenFxAmounts(error: unknown, reader: { prisma: PrismaService; actorUserId?: string | null }, tenantId: string, caseId: string): Promise<unknown> {
  return error instanceof FxEquivalentMismatch && (await isClientFinanceHidden(reader.prisma, tenantId, reader.actorUserId, { cases: { id: caseId } }))
    ? new BadRequestException({ code: FX_OUTPUT_MISMATCH_CODE, message: FxEquivalentMismatch.WITHOUT_AMOUNTS })
    : error;
}

/**
 * Belgenin kapıları; ilk engelde durur. Dönen değer dövizli dosyada basılacak kur bilgisidir.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - TemplateEngineService.getCaseData() → takip talebi, ödeme / icra emri (bütün biçimler); UYAP çıktıları için neden
 * - readCaseDocumentAmounts() → /documents ödeme emri ve önizleme
 * </remarks>
 */
export function assertFilingOutput(input: FilingOutputInput): FxClaimOutput | null {
  const { caseRecord, claims, demanded, printsInterest, engine, kind } = input;
  const records = eligibleRecords(caseRecord);
  assertNoDroppedInterest(caseRecord, records);
  for (const item of records) assertDescribedPeriodMatches(item.description, typeOf(item), item, claims.filingDate);
  const principalDueDates = records.filter((item: any) => isPrincipalClaimType(typeOf(item))).map((item: any) => toISO(item.dueDate));
  const fx = readFxClaimOutput(caseRecord, claims, principalDueDates);
  if (demanded) assertNoFxInterestBeforeFiling(input.interestInfo, input.texts);
  if (demanded && printsInterest) {
    assertWritableInterest(records.filter((item: any) => itemDemandsInterest({ ...item, type: typeOf(item) })), claims.filingDate, input.texts);
    assertStatementMatchesType(input.interestInfo);
    if (kind) assertEarlyStartConfirmed(caseRecord, claims.filingDate, kind);
  }
  if (demanded && engine?.stop) throw engineStopError(engine.stop);
  return fx;
}

/**
 * Takip kuruyla Türk Lirasına çevrilen alacakta takip gününe kadar döviz faizi, sonra çevrilen asıl alacağa TL faizi işler (3095 s.K.
 * m.4/a). Belgenin tek faiz cümlesi TL faizini baştan isterdi: iki dönemi ayrı yazan cümle onaylanana kadar faizli belge durur.
 *
 * <remarks>Çağrıldığı yerler: assertFilingOutput(); TemplateEngineService.getCaseData() (UYAP farkı kapısından önce, asıl neden söylensin diye);
 * DocumentTemplateService.prepareVariablesFromCase() (başlangıç günü basan şablon).</remarks>
 */
export function assertNoFxInterestBeforeFiling(info: Pick<TemplateInterestInfo, 'fxInterestBeforeFiling'> | undefined, texts?: ReadonlySet<DocumentTextKey>): void {
  if (!info?.fxInterestBeforeFiling || texts?.has('DOVIZ_TL_IKI_DONEM')) return;
  throw stopError('DOVIZ_TAKIP_ONCESI_FAIZ',
    `alacak takip günündeki kurla Türk Lirasına çevriliyor, faizi ise ${trDate(info.fxInterestBeforeFiling)} gününden, yani takip gününden önce başlıyor. Takip gününden önce işleyen döviz faizi ile sonraki Türk Lirası faizini ayrı yazan cümle henüz onaylanmadı; belge önceki süreye de Türk Lirası faizi istemiş olurdu. Takip gününe kadar işlemiş faizi ayrı alacak kalemi olarak eklerseniz faiz takip gününden istenir.`, ['DOVIZ_TL_IKI_DONEM']);
}

/**
 * Takip kuruyla Türk Lirasına çevrilen alacağın faizi Türk Lirasınadır; UYAP satırı ise döviz kalemini ve onun faiz türünü taşır. Bu ayrım
 * UYAP biçimine yazılamadığından dosya üretilmez; metin, Word ve PDF bundan etkilenmez.
 *
 * <remarks>Çağrıldığı yerler: assertUyapFormatCarriesInterest().</remarks>
 */
function assertNoTlInterestInUyapFile(info: Pick<TemplateInterestInfo, 'onTlEquivalent'>): void {
  if (!info.onTlEquivalent) return;
  throw stopError('DOVIZ_TL_FAIZI_UYAP',
    "döviz alacağı takip günündeki kurla Türk Lirasına çevriliyor ve faizi Türk Lirası karşılığına isteniyor; UYAP dosyası bu ayrımı taşımıyor. Takip talebi metin, Word ve PDF olarak alınabilir.");
}

const UYAP_FORMAT_LIMIT = 'UYAP biçimi (XML ve UDF) bunu yazamıyor; dosya, faiz isteği yanlış yazılmasın diye üretilmedi. Takip talebini ve ödeme emrini metin, Word ya da PDF olarak alabilirsiniz.';

/**
 * Onaylı metnin yazabildiği ama UYAP biçiminin taşıyamadığı faiz isteği: çevrilen dövizin takip öncesi faizi, faizin bitiş günü, dönemli
 * sözleşme oranı. Metin onayı arandıktan SONRA çağrılır; böylece "Word ya da PDF alabilirsiniz" ancak doğruyken söylenir.
 *
 * <remarks>Çağrıldığı yerler: TemplateEngineService.getCaseData() → XML / UDF ve UYAP yollarının (dışa aktarım, XML) engeli.</remarks>
 */
export function assertUyapFormatCarriesInterest(caseRecord: any, info: Pick<TemplateInterestInfo, 'fxInterestBeforeFiling' | 'onTlEquivalent'>, filingDate: string): void {
  if (info.fxInterestBeforeFiling) {
    throw stopError('DOVIZ_TAKIP_ONCESI_FAIZ',
      `alacak takip günündeki kurla Türk Lirasına çevriliyor; ${trDate(info.fxInterestBeforeFiling)} gününden takip gününe kadar döviz faizi, sonra Türk Lirası faizi isteniyor. ${UYAP_FORMAT_LIMIT}`);
  }
  assertNoTlInterestInUyapFile(info);
  for (const item of eligibleRecords(caseRecord)) {
    if (!itemDemandsInterest({ ...item, type: typeOf(item) })) continue;
    const name = item.description || 'Alacak kalemi';
    const end = toISO(item.interestEndDate);
    if (end) throw stopError('FAIZ_BITIS_GUNU_YAZILAMIYOR', `"${name}" kaleminin faizi ${trDate(end)} gününde bitiyor. ${UYAP_FORMAT_LIMIT}`);
    if ((agreedPeriodsOf(item, filingDate)?.periods.length ?? 0) > 1) {
      throw stopError('DONEMLI_ORAN_YAZILAMIYOR', `"${name}" kaleminin sözleşme oranı takipten sonra değişiyor. ${UYAP_FORMAT_LIMIT}`);
    }
  }
}

const percent = (rate: number): string => `%${Number(rate.toFixed(4)).toString().replace('.', ',')}`;

/**
 * Oranı doğrulanmış tablodan gelen türde (yasal, avans…) kaleme elle başka bir oran yazılmışsa hangisinin istendiği belirsizdir. Takip
 * talebi, ödeme ve icra emri tablodaki oranla sessizce çıkmaz. Sözleşme / sabit oran kayıttan gelir.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - TemplateEngineService.getCaseData() → takip talebi, ödeme emri, icra emri (bütün biçimler)
 * - readCaseDocumentAmounts() → /documents ödeme emri ve önizleme
 * </remarks>
 */
export function assertWrittenRatesMatchTable(caseRecord: any, currency: string, info: TemplateInterestInfo | undefined, engine: FilingEngine | null): void {
  // Türk Lirasına çevrilen talepte belge TL faizini yazar; kalemdeki oran döviz faizinindir, karşılaştırılmaz
  if (!info || (isForeignCurrency(currency) && isConvertingForm(caseRecord.fxClaimForm))) return;
  for (const item of eligibleRecords(caseRecord)) {
    const written = Number(item.interestRate ?? 0);
    const code = interestCodeOf(String(item.interestTypeCode ?? item.interestType ?? caseRecord.interestType ?? ''));
    if (item.interestRate == null || !code || requiresFixedRate(code) || !itemDemandsInterest({ ...item, type: typeOf(item) })) continue;
    const own = engine?.rates.get(item.id)?.rate;
    const sameType = [...new Set((info.components ?? []).filter((c) => c.interestTypeCode === code).map((c) => c.rate))];
    const printed = own !== undefined ? rateToPercent(own) : (sameType.length === 1 ? sameType[0] : (info.interestTypeCode === code ? info.rate : undefined));
    if (printed === undefined || printed === null || Math.abs(printed - written) < 0.00005) continue;
    throw stopError('FAIZ_ORANI_TABLODAN_FARKLI',
      `"${item.description || 'Alacak kalemi'}" kalemine yıllık ${percent(written)} yazılmış; doğrulanmış oran tablosunda bu faiz türünün takip günündeki oranı ${percent(printed)}. Hangi oranın istendiği belli değil. Kalemdeki oranı silin ya da düzeltin; sözleşme oranı isteniyorsa faiz türünü sözleşme faizi olarak seçin.`);
  }
}

const typeOf = (item: any): string => String(item.itemType || item.type || 'PRINCIPAL');
/** Belgeye giren kayıtlar: kalem kaydı varsa etkin kalemler, yoksa eski dosya satırları. */
const eligibleRecords = (caseRecord: any): any[] => filingRecordsOf(caseRecord).filter((item) => isTemplateEligibleClaimItem(item));

/** Kayıtlı olduğu hâlde belgeye giremeyecek işlemiş faiz tutarı. */
function assertNoDroppedInterest(caseRecord: any, records: any[]): void {
  if (records.some((item) => typeOf(item) === 'POST_INTEREST' && Number(item.demandedAmount ?? item.amount) > 0)) {
    throw stopError('TAKIP_SONRASI_FAIZ_KAYDI',
      'dosyada takipten sonraki faiz ayrı bir alacak kalemi olarak kayıtlı. Bu faizi hesap motoru gün gün hesaplar; kalem de yazılırsa aynı dönem iki kez istenir. Kalemi iptal edip yeniden deneyin.');
  }
  const written = records.find((item) => Number(item.metadata?.dueInterest?.interestAmount) > 0);
  if (written && !hasRecordedInterestBeforeFiling(filingRecordsOf(caseRecord))) {
    throw stopError('ISLEMIS_FAIZ_KALEMI_EKSIK',
      `"${written.description || 'Asıl alacak'}" satırında işlemiş faiz tutarı yazılı ama ayrı bir işlemiş faiz kalemi yok; tutar belgeye girmezdi. İşlemiş faizi alacak kalemi olarak ekleyin.`);
  }
}

/** Talep cümlesi tek oran ve yalnız başlangıç günü yazar: bitiş günü ya da dönemli oran varsa hesaptan farklı bir istek yazılırdı. */
function assertWritableInterest(items: any[], filingDate: string, texts?: ReadonlySet<DocumentTextKey>): void {
  for (const item of items) {
    const name = item.description || 'Alacak kalemi';
    const end = toISO(item.interestEndDate);
    if (end && !texts?.has('FAIZ_BITIS_GUNU')) {
      throw stopError('FAIZ_BITIS_GUNU_YAZILAMIYOR',
        `"${name}" kaleminin faizi ${trDate(end)} gününde bitiyor; talep cümlesi yalnız başlangıç gününü yazdığından faiz süresiz istenmiş olurdu. Bitiş gününü yazan cümle avukat onayı bekliyor.`, ['FAIZ_KALEM_KALEM', 'FAIZ_BITIS_GUNU']);
    }
    // Akdi dönem kapanınca başka bir faiz türü işler: sözleşme oranı cümlesi bu geçişi yazmaz, metin onaylansa da belge durur
    const input = item.interestRateSchedule ? toClaimItemInput(item, new Set()) : null;
    const period = input && closedContractPeriod({ currency: item.currency ?? 'TRY', interestType: input.interestTypeCode as InterestTypeCode, rateSchedule: input.rateSchedule }).find((row) => (row.validTo as string) >= filingDate);
    if (period) {
      throw stopError('DONEMLI_ORAN_YAZILAMIYOR',
        `"${name}" kaleminde akdi faiz ${trDate(period.validTo as string)} gününde bitiyor, sonra başka bir faiz türü işliyor; talep cümlesi tek oran yazıyor. Dönemli oranı yazan cümle avukat onayı bekliyor.`);
    }
    const agreed = agreedPeriodsOf(item, filingDate);
    if (agreed && agreed.periods.length > 1 && texts?.has('FAIZ_DONEMLI_ORAN') && !agreed.writable) {
      throw stopError('DONEMLI_ORAN_YAZILAMIYOR',
        `"${name}" kaleminin sözleşme oranı takipten sonra değişiyor ama çizelge cümleye yazılamıyor: dönemler takip gününden başlayıp kesintisiz sürmeli, son dönemin bitişi boş olmalı ve akdi faiz ile temerrüt faizi birlikte yazılmamalı.`);
    }
    if (agreed && agreed.periods.length > 1 && !texts?.has('FAIZ_DONEMLI_ORAN')) {
      throw stopError('DONEMLI_ORAN_YAZILAMIYOR',
        `"${name}" kaleminin sözleşme oranı takipten sonra değişiyor; talep cümlesi tek oran yazıyor. Dönemli oranı yazan cümle avukat onayı bekliyor.`, ['FAIZ_KALEM_KALEM', 'FAIZ_DONEMLI_ORAN']);
    }
  }
}

/** Çizelge oranı yalnız sözleşme / sabit faiz türünde tek başına uygulanır; öteki türde motor onu tablo oranıyla karşılaştırır. */
function contractType(item: any): boolean {
  const code = interestCodeOf(String(item.interestTypeCode ?? item.interestType ?? ''));
  return Boolean(code && requiresFixedRate(code));
}

/**
 * Takip gününden sonra geçerli sözleşme oranları; çizelge yoksa null. `writable`: dönemler tek nitelikte, takip gününü kapsıyor,
 * kesintisiz ve son dönem açık uçlu; değilse "şu günden itibaren" cümlesi çizelgede olmayan bir oran istemiş olurdu.
 */
export function agreedPeriodsOf(item: any, filingDate: string): { periods: RatePeriod[]; writable: boolean } | null {
  const rows = ((item.interestRateSchedule ? toClaimItemInput(item, new Set()).rateSchedule : null) ?? [])
    .filter((row) => !isBankRate(row.kind) && (!row.validTo || row.validTo >= filingDate))
    .sort((a, b) => a.validFrom.localeCompare(b.validFrom));
  if (rows.length === 0) return null;
  const joined = rows.every((row, index) => (index === 0 ? row.validFrom <= filingDate : rows[index - 1].validTo != null && addDays(rows[index - 1].validTo!, 1) === row.validFrom));
  return {
    periods: ratePeriods(rows.map((row) => ({ from: row.validFrom < filingDate ? filingDate : row.validFrom, rate: row.annualRate }))),
    writable: contractType(item) && new Set(rows.map(({ kind }) => kind)).size === 1 && joined && !rows[rows.length - 1].validTo,
  };
}

/** Avukatın kayıtlı cümlesi (yalnız dövizli dosyada basılır) seçilen faiz türünden başka bir tür söylüyorsa hangisinin istendiği belirsizdir. */
function assertStatementMatchesType(info: TemplateInterestInfo | undefined): void {
  const text = info?.statement?.toLocaleLowerCase('tr-TR');
  if (!text || !/fai[zi]/.test(text)) return;
  const codes = info!.components?.map((c) => c.interestTypeCode) ?? (info!.interestTypeCode ? [info!.interestTypeCode] : []);
  if (codes.length === 0) return;
  const commercial = codes.every((code) => code === InterestTypeCode.COMMERCIAL_AVANS_3095_2_2 || code === InterestTypeCode.COMMERCIAL_FIXED);
  const legal = codes.every((code) => code === InterestTypeCode.LEGAL_3095);
  if ((/ticari|avans/.test(text) && !commercial) || (/yasal faiz|kanuni faiz|kanunî faiz/.test(text) && !legal)) {
    throw stopError('FAIZ_CUMLESI_TURLE_CELISIYOR', 'dosyanın kayıtlı talep cümlesindeki faiz türü, alacak kaleminde seçilen türden farklı. Cümleyi ya da faiz türünü düzeltin.');
  }
}

/**
 * Takipten önce başlayan faiz için işlemiş faiz kaydı da başlangıcın hukuki dayanağı da yoksa gün tahmin edilmez (faiz talimatı §3B).
 * Senet takibinde vadeden başlayan faizin dayanağı vadedir.
 *
 * <remarks>Çağrıldığı yerler: assertFilingOutput(), readCaseDocumentAmounts() (belge gününe kadar hesaplanan belgeler).</remarks>
 */
export function assertEarlyStartConfirmed(caseRecord: any, filingDate: string, kind: ProceedingKind): void {
  if (hasRecordedInterestBeforeFiling(filingRecordsOf(caseRecord))) return;
  const open = (caseRecord.claimItems ?? []).filter(isTemplateEligibleClaimItem).find((item: any) => {
    const start = toISO(item.interestStartDate);
    if (!start || start >= filingDate || item.interestStartDateProvenance || !itemDemandsInterest({ ...item, type: item.itemType })) return false;
    return templateTotalsBucket(item.itemType) !== 'interest' && !(kind === 'KAMBIYO_SENET' && start === toISO(item.dueDate));
  });
  if (!open) return;
  throw stopError('FAIZ_BASLANGICI_DAYANAKSIZ',
    `"${open.description || 'Alacak kalemi'}" kaleminin faizi takipten önce, ${trDate(toISO(open.interestStartDate)!)} gününden başlıyor; ne işlemiş faiz kaydı ne de bu günün dayanağı var. Avukat incelemesi gerekir: dayanağı seçin ya da işlemiş faizi kalem olarak ekleyin.`);
}
