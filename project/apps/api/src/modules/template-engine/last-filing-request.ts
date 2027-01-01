/**
 * Ödeme / icra emri, dosyanın SON ÜRETİLEN takip talebiyle aynı alacağı yazar (owner kararı 31.12.2026, soru 12-A). Takip talebine basılan
 * istek (`filing-request.ts`) hesap kaydında saklanır ve emre basılacak istekle karşılaştırılır. İsteği tutmayan eski kayıtta saklanan hesap
 * (K-14) bugünkü hesapla karşılaştırılır. Hangisinin doğru olduğu seçilmez; takip talebi yeniden üretilirse karşılaştırma onunla yapılır.
 */
import { BadRequestException } from '@nestjs/common';
import { requiresFixedRate } from '@shared/types';
import type { PrismaService } from '../../prisma/prisma.service';
import type { EngineAccount, EngineAccountCurrency } from '../interest-engine/engine-account/engine-account';
import { loadEngineAccount } from '../interest-engine/engine-account/load-engine-account';
import { recordedInterestStart } from '../interest-engine/assembler/claim-bucket-assembler';
import { tryMapInterestTypeString } from '../interest-engine/mapping/interest-type-bridge';
import type { CaseBalanceService } from '../interest-engine/orchestration/case-balance.service';
import { filingDayOf, toISO } from '../interest-engine/orchestration/claim-item-input';
import { INTEREST_TYPE_NAMES } from '../interest-engine/rates/interest-rate-unavailable';
import { addDays } from '../interest-engine/segments/day-count-calculator';
import { isClientFinanceHidden } from '../work-scope-permission/client-finance-scope';
import type { CourtInfo } from './case-document-requirements';
import { calculationRecordRefusal } from './document-calculation-record';
import { feePartsOf } from './enforcement-letter-texts';
import { isForeignCurrency } from './fx-claim-output';
import { convertsToTry, tryInterestCodeOf } from './filing-claims';
import { agreedPeriodsOf } from './filing-output-gates';
import { itemDemandsInterest } from './interest-rate-gate';
import {
  addAmount, amountsLabel, BASIS_DETAIL, basisDocumentChange, basisDocumentOf, changeLine, digestOf, filingPathLabel, filingRequestDifferences, folded, FX_NAMES, fxLabels, fxRequestChange,
  isFilingRequest, MOVED_BETWEEN_ITEMS, percent, requestedClaimsChange, trDay, withKnownDueDays, type FilingBasis, type FilingRequest, type LabelledAmount,
} from './filing-request';
import { recordedInterestPeriod } from './recorded-interest-period';
import { amountLabel } from './takip-talebi-interest-parity';
import { getClaimItemTypeLabel, isInterestClaimType, isTemplateEligibleClaimItem, type ProceedingKind } from './template-case-classification';

export const FILING_REQUEST_CHANGED_CODE = 'TAKIP_TALEBI_DEGISTI';

const FIELDS = [['asilAlacak', 'asıl alacak'], ['takipOncesiFaiz', 'işlemiş faiz'], ['masrafVeFeri', 'masraf ve yan alacak']] as const;
/** Takip gününden istenen oranlar; ödeme matrahı değiştirir, istenen oranı değiştirmez. */
const ratesOf = (row?: EngineAccountCurrency): string =>
  [...new Set((row?.donemler ?? []).filter((period) => period.asama !== 'TAKIP_ONCESI').map((period) => `%${String(period.oranYuzde).replace('.', ',')}`))].sort().join(', ');

/** Belgeye yazılan sözleşme oranı; oran takipten sonra değişiyorsa dönemleriyle ("%30, 01.11.2026 gününden %35"). */
function agreedRateOf(item: any, filingDay: string | null): string {
  const periods = filingDay ? agreedPeriodsOf(item, filingDay)?.periods : undefined;
  if (periods) return periods.map(({ from, rate }, index) => `${index > 0 ? `${trDay(from)} gününden ` : ''}${percent(rate)}`).join(', ');
  return item.interestRate == null ? '' : percent(item.interestRate);
}

const requestedAmountOf = (item: any): number => Number(item.demandedAmount ?? item.amount);
type Amounts = Map<string, LabelledAmount[]>;

/** Kalemin faiz isteği; faiz istenmiyorsa null. Sabit oran tutarın yanında tutulur: hesap yalnız takip günündeki oranı gösterir, sonraki dönemi ve takipten sonra başlayan kalemi göstermez. */
function interestOfItem(item: any, caseRow: any, filingDay: string | null): { label: string; rate: string } | null {
  if (!itemDemandsInterest({ ...item, type: item.itemType })) return null;
  const name = item.interestTypeCode ?? item.interestType ?? caseRow?.interestType ?? 'YASAL';
  const mapped = tryMapInterestTypeString(String(name));
  const own = mapped.ok ? mapped.code : name;
  const code = convertsToTry(caseRow ?? {}, item.currency) ? tryInterestCodeOf(own, caseRow) ?? own : own;
  const start = recordedInterestStart(toISO(item.interestStartDate), item.interestStartDateProvenance, filingDay);
  const end = toISO(item.interestEndDate);
  const days = [start && filingDay && start > filingDay ? `${trDay(start)} gününden` : '', end ? `${trDay(end)} gününe kadar` : ''].filter(Boolean).join(' ');
  return { label: `${INTEREST_TYPE_NAMES[code as keyof typeof INTEREST_TYPE_NAMES] ?? code}${days && `, ${days}`}`, rate: requiresFixedRate(code) ? agreedRateOf(item, filingDay) : '' };
}

/** Kalemin türü ve belgede yanına yazılan gün (vade; işlemiş faizde dönem). */
function claimLabelOf(item: any, filingDay: string | null): string {
  const type = String(item.itemType);
  const period = recordedInterestPeriod(type, item, filingDay);
  const due = isInterestClaimType(type) ? null : toISO(item.dueDate);
  return `${getClaimItemTypeLabel(type)}${period ? ` (${trDay(period.start)} - ${trDay(period.end ?? filingDay ?? '')})` : due ? ` (${trDay(due)})` : ''}`;
}

/** Faiz isteği: kalemlerin türü, (takip gününden sonraysa) başlangıcı ve bitişi → faizin istendiği tutarlar. Boş: faiz istenmiyor. */
export type InterestRequest = ReadonlyMap<string, string>;

/**
 * Dosyanın faiz isteği. SAF. `claimItems`: kalem kayıtları ya da hesap kaydında saklanan hâlleri; faiz durumu tutulmamış eski kayıtta
 * `null` döner: bilinmeyen istek "faiz istenmiyor" sayılmaz.
 */
/// <remarks>Çağrıldığı yerler: assertMatchesLastFilingRequest() (iki taraf da bu işlevle okunur).</remarks>
export function interestRequestOf(caseRow: any, claimItems: unknown): InterestRequest | null {
  if (!Array.isArray(claimItems) || claimItems.length === 0 || claimItems.some((item) => !item || !('interestAccrualStatus' in item))) return null;
  const filingDay = filingDayOf(caseRow?.caseDate);
  const amounts: Amounts = new Map();
  for (const item of claimItems.filter(isTemplateEligibleClaimItem)) {
    const interest = interestOfItem(item, caseRow, filingDay);
    if (interest) addAmount(amounts, interest.label, { amount: requestedAmountOf(item), currency: item.currency, rate: interest.rate });
  }
  return new Map([...amounts].sort(([a], [b]) => a.localeCompare(b, 'tr')).map(([label, list]) => [label, amountsLabel(list)]));
}

/** Talepte yazılı kalemler: tür ve gün → tutarlar. Kalem listesi olmayan eski kayıtta `null`. */
/// <remarks>Çağrıldığı yerler: assertMatchesLastFilingRequest() (iki taraf da bu işlevle okunur), filingBasisOf().</remarks>
export function requestedClaimsOf(caseRow: any, claimItems: unknown): ReadonlyMap<string, string> | null {
  if (!Array.isArray(claimItems) || claimItems.length === 0 || claimItems.some((item) => !item?.itemType)) return null;
  const filingDay = filingDayOf(caseRow?.caseDate);
  const amounts: Amounts = new Map();
  for (const item of claimItems.filter(isTemplateEligibleClaimItem)) addAmount(amounts, claimLabelOf(item, filingDay), { amount: requestedAmountOf(item), currency: item.currency });
  return new Map([...amounts].map(([label, list]) => [label, amountsLabel(list)]));
}

/** Belgede yazan kalem açıklaması → o kalemin türü, tutarı ve faizi. Açıklama serbest metindir: değiştirilemeyen kayda yalnız özeti yazılır. */
function describedClaimsOf(caseRow: any, claimItems: readonly any[]): string {
  const filingDay = filingDayOf(caseRow?.caseDate);
  const byDescription: Record<string, string[]> = {};
  for (const item of claimItems.filter(isTemplateEligibleClaimItem)) {
    const interest = interestOfItem(item, caseRow, filingDay);
    const key = digestOf(String(item.description || getClaimItemTypeLabel(String(item.itemType))));
    (byDescription[key] ??= []).push([claimLabelOf(item, filingDay), amountLabel(requestedAmountOf(item), item.currency), interest?.label, interest?.rate].filter(Boolean).join(', '));
  }
  return JSON.stringify(Object.fromEntries(Object.entries(byDescription).map(([key, list]) => [key, list.sort()])));
}

/**
 * Açıklaması iki tarafta da bulunan kalemin tutarı ya da faizi değişmiş mi? Açıklaması değişen ya da kayıtta olmayan kalem bilinmiyor sayılır;
 * kayıtta günü olmayan kalemin bugünkü günü fark değildir.
 */
function describedClaimsMoved(before: unknown, now: string | undefined): boolean {
  if (typeof before !== 'string' || !now) return false;
  const [old, current] = [before, now].map((value) => JSON.parse(value) as Record<string, string[]>);
  return Object.entries(current).some(([key, list]) => {
    if (old[key]?.length !== list.length) return false;
    const left = [...old[key]];
    const taken = (claim: string) => { const index = left.indexOf(claim); return index >= 0 && left.splice(index, 1).length > 0; };
    return list.filter((claim) => !taken(claim)).some((claim) => !taken(withoutDays(claim)));
  });
}

/**
 * Dövizli talepte belgeye basılan kur bilgisi (ad → yazılışı). Dövizli kalem yoksa ya da kur bilgisi tutulmamış eski kayıtta `null`.
 * Kurun kaynağı istenen alacağı değiştirmez, karşılaştırılmaz.
 */
/// <remarks>Çağrıldığı yerler: assertMatchesLastFilingRequest() (iki taraf da bu işlevle okunur).</remarks>
export function fxRequestOf(caseRow: any, claimItems: unknown): ReadonlyMap<string, string> | null {
  if (!caseRow?.fxClaimForm || !Array.isArray(claimItems)) return null;
  if (!claimItems.some((item) => item && isTemplateEligibleClaimItem(item) && isForeignCurrency(item.currency))) return null;
  return fxLabels({ form: caseRow.fxClaimForm, type: caseRow.fxRateType, day: toISO(caseRow.exchangeDate), rate: Number(caseRow.fxRate), equivalent: Number(caseRow.fxTlEquivalent) });
}

const BASIS_TOTAL = 'istenen toplam';
const BASIS_ITEMS = 'kalemler';
const BASIS_CLAIMS = 'alacak kalemi';
const BASIS_PENALTY = 'çek tazminatının istendiği borçlu';
export type { FilingBasis } from './filing-request';

/**
 * ESKİ BİÇİMLİ KAYITLA karşılaştırılan istek bilgisi; yeni kayıtta saklanmaz (`filingRequestOf`). Takip yolu, dayanak belge, çek tazminatının kimden istendiği, istenen toplam ve kur bilgisi. Alacak kalemi kaydı olmayan eski dosyada (yalnız dosya
 * kartının anaparası ya da eski alacak satırı) hesap motoru alacağı görmez: belgeye basılan kalemler ve faiz de buraya yazılır (`legacyInterest`). SAF.
 */
/// <remarks>Çağrıldığı yerler: TemplateEngineService.getCaseData() (ödeme / icra emrinde eski biçimli kayıtla karşılaştırılır).</remarks>
export function filingBasisOf({ kind, executionPath, cambioBankruptcy, courtInfo, total, caseRow, claimItems, recordedItems, penalty, legacyInterest }: {
  kind: ProceedingKind; executionPath: string; cambioBankruptcy: boolean; courtInfo?: CourtInfo; total: { amount: number; currency: string };
  /** Çek tazminatı isteniyorsa: yalnız keşideci ile avalistinden mi? */
  penalty?: { drawerOnly: boolean };
  caseRow?: unknown;
  /** Belgeye basılan kalemler. */
  claimItems?: ReadonlyArray<{ type: string; amount: number; currency: string; dueDate?: string; interestStartDate?: string; interestEndDate?: string }>;
  /** Alacak kalemi kayıtları; kaydı olmayan eski dosyada boş. */
  recordedItems?: readonly unknown[];
  /** Belgeye yazılan faiz isteği; eski biçimde yalnız alacak kalemi kaydı olmayan dosyada saklanırdı. */
  legacyInterest?: string;
}): FilingBasis {
  const rows = claimItems?.map((item) => ({ ...item, itemType: item.type }));
  const items = legacyInterest && !recordedItems?.length ? requestedClaimsOf(caseRow, rows) : null;
  return {
    'takip yolu': filingPathLabel(kind, executionPath, cambioBankruptcy),
    [BASIS_TOTAL]: amountLabel(total.amount, total.currency),
    ...(recordedItems?.length ? { [BASIS_ITEMS]: describedClaimsOf(caseRow, recordedItems) } : {}),
    ...(courtInfo ? basisDocumentOf(courtInfo) : {}),
    ...(penalty ? { [BASIS_PENALTY]: penalty.drawerOnly ? 'yalnız keşideci ile onun avalisti' : 'bütün borçlular' } : {}),
    ...(items ? { [BASIS_CLAIMS]: [...items].map(([label, amount]) => `${label} ${amount}`).sort((a, b) => a.localeCompare(b, 'tr')).join(' ve ') } : {}),
    ...(legacyInterest ? { 'faiz isteği': legacyInterest } : {}),
    ...Object.fromEntries([...(fxRequestOf(caseRow, rows) ?? [])].filter(([, value]) => value)),
  };
}

const withoutDays = (claims: string): string => claims.replace(/ \(\d{2}\.\d{2}\.\d{4}\)/g, '');
/** Yalnız iki tarafta da yazılı bilgi karşılaştırılır: bilgiyi tutmayan eski kayıtta fark üretilmez. Kayıtta hiç vade yoksa bugünkü vade fark değildir. SAF. */
export function filingBasisChanges(before: FilingBasis | undefined, now: FilingBasis): string[] {
  const same = (name: string, value: string) => folded(before![name]) === folded(name === BASIS_CLAIMS && withoutDays(before![name]) === before![name] ? withoutDays(value) : value);
  const changed = Object.entries(now).filter(([name, value]) => name !== BASIS_ITEMS && before?.[name] && !same(name, value)).map(([name]) => name);
  // Toplam ve karşılık başka bir fark yüzünden kendiliğinden değişir: yalnız tek başına değiştiyse yazılır
  const derived = [BASIS_TOTAL, 'Türk Lirası karşılığı'];
  const own = changed.filter((name) => !derived.includes(name) && name !== BASIS_DETAIL);
  const document = basisDocumentChange(before, now);
  const lines = own.map((name) => (name === 'dayanak belge' ? document[0] : changeLine(name, before![name], now[name])));
  if (document.length > 0 && !changed.includes('dayanak belge')) lines.push(...document);
  return lines.length > 0 ? lines : changed.slice(0, 1).map((name) => changeLine(name, before![name], now[name]));
}

/** Tür, gün ya da isteğin kendisi değiştiyse o yazılır; yalnız faiz istenen tutar ya da oranı değiştiyse tutarla yazılır (`withAmounts`). */
function interestRequestChange(before: InterestRequest | null, now: InterestRequest | null, withAmounts: boolean): string[] {
  if (!before || !now) return [];
  const [old, current] = [before, now].map((request) => [...request.keys()].join(' ve ') || 'faiz istenmiyor');
  if (old !== current) return [`faiz isteği (takip talebi: ${old}; bugün: ${current})`];
  const [oldAmounts, amounts] = [before, now].map((request) => [...request].map(([label, amount]) => `${amount} için ${label}`).join(' ve '));
  return withAmounts && oldAmounts !== amounts ? [`faiz isteği (takip talebi: ${oldAmounts}; bugün: ${amounts})`] : [];
}

/**
 * Takipte istenen alacağın iki hesap arasındaki farkları. SAF. Tahsilat ve kalan borç takipte istenen alacak değildir, karşılaştırılmaz;
 * bir hesapta bulunmayan tutar 0 sayılmaz, fark da sayılmaz (motoru duran belge kendi kapısında durur). Oranı hesapta bulunmayan taraf
 * (faiz istenmiyor ya da bilinmiyor) orandan değil `interest`ten ayırt edilir.
 */
export function filingRequestChanges(
  before: EngineAccount, now: EngineAccount, interest: { before: InterestRequest | null; now: InterestRequest | null } = { before: null, now: null },
  claims: { before: ReadonlyMap<string, string> | null; now: ReadonlyMap<string, string> | null } = { before: null, now: null },
  fx: { before: ReadonlyMap<string, string> | null; now: ReadonlyMap<string, string> | null } = { before: null, now: null },
): string[] {
  const line = changeLine;
  if (before.hesapGunu !== now.hesapGunu) return [line('takip günü', trDay(addDays(before.hesapGunu, -1)), trDay(addDays(now.hesapGunu, -1)))];
  const currencies = [...new Set([...before.paraBirimleri, ...now.paraBirimleri].map((row) => row.paraBirimi))];
  const amountChanges = currencies.flatMap((currency) => {
    const [old, current] = [before, now].map((account) => account.paraBirimleri.find((row) => row.paraBirimi === currency));
    if (!old || !current) return [line('para birimi', old ? currency : 'yok', current ? currency : 'yok')];
    const amounts = FIELDS.flatMap(([field, name]) => {
      const [a, b] = [old[field], current[field]];
      return a === null || b === null || Math.round(a * 100) === Math.round(b * 100) ? [] : [line(name, amountLabel(a, currency), amountLabel(b, currency))];
    });
    const [oldRates, rates] = [ratesOf(old), ratesOf(current)];
    return oldRates && rates && oldRates !== rates ? [...amounts, line('faiz oranı', oldRates, rates)] : amounts;
  });
  const claimChanges = [...amountChanges, ...requestedClaimsChange(claims.before, claims.now, amountChanges.length === 0)];
  const changes = [...claimChanges, ...fxRequestChange(fx.before, fx.now, claimChanges.length === 0)];
  return [...changes, ...interestRequestChange(interest.before, interest.now, changes.length === 0)];
}

interface StoredCalculation { result: unknown; input: unknown; createdAt: Date }

/**
 * Son üretilen takip talebinin kaydı. Kayıtlı takip talebi şablonu `SABLON:<kod>` amacıyla durur ve isteği taşır; isteği taşımayan eski şablon
 * kaydı sayılmaz: önceki sürüm reddettiği şablonun hesabını da saklıyordu, belgenin üretildiği ondan anlaşılamaz.
 */
/// <remarks>Çağrıldığı yerler: assertMatchesLastFilingRequest().</remarks>
async function lastFilingRecord(prisma: PrismaService, tenantId: string, caseId: string): Promise<StoredCalculation | null> {
  return prisma.interestCalculationRecord.findFirst({
    where: {
      tenantId, caseId,
      OR: [{ purpose: 'TAKIP_TALEBI' }, { purpose: { startsWith: 'SABLON:' }, input: { path: ['talep', 'istek', 'surum'], gte: 1 } }],
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { result: true, input: true, createdAt: true },
  }).catch((error: unknown) => { throw calculationRecordRefusal(error); });
}

interface PenaltyDebtorRow { readonly debtorId: string; readonly createdAt?: Date | null; readonly updatedAt?: Date | null }
/** Tazminattan sorumlu olmayan, emrin yazıldığı gün dosyada aktif borçlular. */
export interface PenaltyDebtors { readonly unliable: ReadonlyArray<PenaltyDebtorRow> }

/**
 * Eski biçimli kayıt sorumluları değil "öteki borçlular da var mı" bilgisini tutar; o bilgi sorumlu olmayan borçlunun eklenmesi, pasife
 * alınması ya da yeniden aktif edilmesiyle de değişir, istenen tazminat değişmez. Değişiklik yalnız bundan doğmuşsa fark sayılmaz:
 * keşideci ile avalistinin kaydı takip talebinden beri değişmemiş olmalıdır.
 */
async function penaltyFlagExplained(prisma: PrismaService, caseId: string, before: string | undefined, { unliable }: PenaltyDebtors, debtors: readonly PenaltyDebtorRow[], since: Date): Promise<boolean> {
  const changed = ({ createdAt, updatedAt }: PenaltyDebtorRow) => [createdAt, updatedAt].some((at) => at && at > since);
  const liable = debtors.filter(({ debtorId }) => !unliable.some((row) => row.debtorId === debtorId));
  if (liable.length === 0 || liable.some(changed)) return false;
  const left = await prisma.caseDebtor.findMany({ where: { caseId, lifecycleStatus: { not: 'ACTIVE' }, updatedAt: { gt: since } }, select: { role: true } });
  if (left.some(({ role }) => ['KESIDECI', 'AVAL', 'ASIL_BORCLU'].includes(role))) return false;
  return before === 'bütün borçlular' ? unliable.length > 0 && unliable.every(changed) : left.length > 0;
}

/** İstek bilgisi yapısal tutulmamış eski kayıt: saklanan hesap ve (varsa) eski biçimli bilgi bugünküyle karşılaştırılır. */
/// <remarks>Çağrıldığı yerler: assertMatchesLastFilingRequest().</remarks>
async function legacyRecordChanges(
  prisma: PrismaService, caseBalance: CaseBalanceService, last: StoredCalculation,
  { tenantId, caseId, filingDate, caseRecord, basis, penaltyDebtors }: FilingComparison,
): Promise<string[]> {
  // Kayıtta dosyanın ek bilgisi yerine yalnız faiz türünün kaynağı saklanır
  const { dosya, alacaklar, talep } = (last.input ?? {}) as { dosya?: Record<string, unknown>; alacaklar?: unknown; talep?: FilingBasis };
  const eski = { ...dosya, metadata: { interestTypeSource: dosya?.faizTuruKaynagi } };
  const accountChanges = async (): Promise<string[]> => {
    const balance = await caseBalance.computeCaseBalance(tenantId, caseId, addDays(filingDate, 1));
    const today = Array.isArray(alacaklar)
      ? withKnownDueDays<any>(alacaklar.filter(isTemplateEligibleClaimItem), caseRecord.claimItems,
          [(item) => `${getClaimItemTypeLabel(String(item.itemType))}|${Math.round(requestedAmountOf(item) * 100)}|${item.currency}`], (item) => toISO(item.dueDate), (item) => ({ ...item, dueDate: null }))
      : caseRecord.claimItems;
    return filingRequestChanges(last.result as EngineAccount, await loadEngineAccount(prisma, { tenantId, caseId, balance }), {
      before: interestRequestOf(eski, alacaklar), now: interestRequestOf(caseRecord, caseRecord.claimItems),
    }, { before: requestedClaimsOf(eski, alacaklar), now: requestedClaimsOf(caseRecord, today) },
    { before: fxRequestOf(eski, alacaklar), now: fxRequestOf(caseRecord, caseRecord.claimItems) });
  };
  // Alacak kalemi kaydı yalnız bir tarafta varsa iki hesap karşılaştırılamaz; belgeye yazılan toplam, kur ve faiz cümlesi karşılaştırılır
  const hadItems = !Array.isArray(alacaklar) || alacaklar.length > 0;
  const hasItems = caseRecord.claimItems?.length > 0;
  const skipped = [
    ...(hadItems && hasItems ? [BASIS_TOTAL, ...FX_NAMES] : []),
    ...(penaltyDebtors && basis[BASIS_PENALTY] && talep?.[BASIS_PENALTY] !== basis[BASIS_PENALTY] && (await penaltyFlagExplained(prisma, caseId, talep?.[BASIS_PENALTY], penaltyDebtors, caseRecord.debtors ?? [], last.createdAt)) ? [BASIS_PENALTY] : []),
  ];
  const own = Object.fromEntries(Object.entries(basis).filter(([name]) => !skipped.includes(name)));
  const farklar = [...(hadItems === hasItems ? await accountChanges() : []), ...filingBasisChanges(talep, own)];
  return farklar.length === 0 && describedClaimsMoved(talep?.[BASIS_ITEMS], basis[BASIS_ITEMS]) ? [MOVED_BETWEEN_ITEMS] : farklar;
}

/**
 * Takip talebinden SONRA eklenen ve günü de takip gününden sonra olan nafaka satırı ya da masraf kalemi. Bunların emre yazılıp
 * yazılmayacağına dair kayıtlı kural yoktur: emir durur, nedeni açıkça söylenir; satır sessizce dışarıda bırakılmaz.
 */
/// <remarks>Çağrıldığı yerler: assertMatchesLastFilingRequest().</remarks>
export function rowsAddedAfterFiling(caseRecord: { claimItems?: any[] | null; dues?: any[] | null }, filingDate: string, since: Date): { monthly: boolean; expense: boolean } {
  const rows = (caseRecord.claimItems?.length ? caseRecord.claimItems.filter(isTemplateEligibleClaimItem) : caseRecord.dues ?? []).filter(({ createdAt }) => createdAt && new Date(createdAt) > since);
  const after = (day: string | null) => day !== null && day > filingDate;
  const typeOf = (row: any) => String(row.itemType ?? row.type ?? '').toUpperCase();
  return {
    monthly: rows.some((row) => (typeOf(row) === 'NAFAKA' || Boolean(row.nafakaPeriodKey)) && after(toISO(row.dueDate))),
    expense: rows.some((row) => feePartsOf([{ type: typeOf(row), amount: 1 }]).costs > 0 && after(toISO(row.issueDate ?? row.dueDate))),
  };
}

const MONTHLY_NOTE =
  ' Takip talebinden sonra dosyaya takip gününden sonraki aya ait nafaka satırı eklendi; verilmiş talepte bu ay yoktur. Aylık nafaka satırını program kendiliğinden ekler, sizin yaptığınız bir değişiklik olmayabilir. Talep verildiyse o satır dosyadan silinince emir üretilir; silme onaya bağlıdır.';
const EXPENSE_NOTE =
  ' Takip talebinden sonra dosyaya takip gününden sonraki tarihli masraf kalemi eklendi; verilmiş talepte bu masraf yoktur. Talep verildiyse o kalem dosyanın istenen alacakları arasındayken emir üretilmez.';

/** Farkın adı → geri alınacak kayıt. */
const EXITS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^takip günü \(/, 'takip gününü'],
  [/^(asıl alacak|işlemiş faiz|masraf ve yan alacak|para birimi|alacak kalemi|istenen toplam) \(|^hangi kalemin/, 'alacak kalemlerini'],
  [/^(faiz isteği|hangi kalemin|işlemiş faiz)/, 'kalemlerin faiz bilgisini'],
  [/^faiz oranı/, 'faiz oranını'],
  [/^(döviz talep biçimi|kur türü|kur günü|kur|Türk Lirası karşılığı) \(/, 'döviz talep bilgisini'],
  [/^takip yolu/, 'takip yolunu'],
  [/^dayanak belge/, 'dayanak belge kaydını'],
  [/^senet ya da çek/, 'senet ya da çek kaydını'],
  [/^(aylık nafaka|nafaka başlangıcı)/, 'aylık nafaka bilgisini'],
  [/^çek tazminatı/, 'keşideci ve keşidecinin avalisti olan borçlu kaydını'],
];
const joined = (names: readonly string[]): string => [names.slice(0, -1).join(', '), names[names.length - 1]].filter(Boolean).join(' ve ');

export interface FilingComparison {
  tenantId: string;
  caseId: string;
  filingDate: string;
  /** `claimItems`, `dues` ve aktif `debtors` ile yüklenmiş dosya. */
  caseRecord: any;
  /** Emre basılacak istek. */
  request: FilingRequest;
  /** Aynı bilginin eski biçimi; yalnız isteği tutmayan eski kayıtla karşılaştırılır. */
  basis: FilingBasis;
  /** Yalnız çek tazminatı isteniyorsa. */
  penaltyDebtors?: PenaltyDebtors;
}

/// <remarks>
/// Çağrıldığı yerler:
///  - TemplateEngineService.getCaseData() → ödeme / icra emrinin bütün biçimleri ve GET /documents/case/:caseId/payment-order
/// </remarks>
export async function assertMatchesLastFilingRequest(
  { prisma, caseBalance, actorUserId }: { prisma: PrismaService; caseBalance?: CaseBalanceService; actorUserId?: string | null },
  comparison: FilingComparison,
): Promise<void> {
  if (!caseBalance) return;
  const { tenantId, caseId, filingDate, caseRecord, request } = comparison;
  const last = await lastFilingRecord(prisma, tenantId, caseId);
  if (!last) return;
  const stored = (last.input as { talep?: { istek?: unknown } } | null)?.talep?.istek;
  const farklar = isFilingRequest(stored) ? filingRequestDifferences(stored, request) : await legacyRecordChanges(prisma, caseBalance, last, comparison);
  if (farklar.length === 0) return;
  // Takip gününden önceki bir ödeme işlemiş faizi değiştirebilir: mali izni olmayan kişiye fark dökülmez (soru 61-A)
  const hidden = await isClientFinanceHidden(prisma, tenantId, actorUserId, { cases: { id: caseId } });
  const added = rowsAddedAfterFiling(caseRecord, filingDate, last.createdAt);
  const exits = EXITS.filter(([pattern]) => hidden || farklar.some((fark) => pattern.test(fark))).map(([, name]) => name);
  // PUT /cases/:id kur bilgisini bu tahsilatlar varken kilitler (FX_CLAIM_LOCKED_BY_PAYMENT); tahsilat sözü mali izni olmayana yazılmaz
  const fxLockNote = !hidden && exits.includes('döviz talep bilgisini')
    ? ' Dosyada kurla sayılan ya da kuru beklenen tahsilat varsa döviz talep bilgisi kilitlidir; değiştirmek için önce o tahsilatın iptali gerekebilir.'
    : '';
  throw new BadRequestException({
    code: FILING_REQUEST_CHANGED_CODE,
    message:
      `Belge üretilmedi: dosyada istenen alacak son takip talebinden sonra değişti.${hidden ? '' : ` Farklar: ${farklar.join('; ')}.`}` +
      `${added.monthly ? MONTHLY_NOTE : ''}${added.expense ? EXPENSE_NOTE : ''} ` +
      `Takip talebi henüz verilmediyse yeniden üretin. Verildiyse ${joined(exits)} verilen talepteki hâline getirin.` + fxLockNote,
    ...(hidden ? {} : { farklar }),
  });
}
