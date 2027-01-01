/**
 * Ödeme / icra emri, dosyanın SON ÜRETİLEN takip talebiyle aynı alacağı yazar (owner kararı 31.12.2026, soru 12-A). Takip talebi üretilirken
 * saklanan hesap (K-14) bugünkü hesapla karşılaştırılır: talep üretildikten sonra değişen kalem, oran ya da takip günü sessizce emre geçmez.
 * Hangisinin doğru olduğu seçilmez; takip talebi yeniden üretilirse karşılaştırma onunla yapılır.
 */
import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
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
import { comparable, type CourtInfo } from './case-document-requirements';
import { calculationRecordRefusal } from './document-calculation-record';
import { fxClaimFormLabel, fxRateLabel, fxRateTypeLabel, isForeignCurrency } from './fx-claim-output';
import { convertsToTry, tryInterestCodeOf } from './filing-claims';
import { agreedPeriodsOf } from './filing-output-gates';
import { itemDemandsInterest } from './interest-rate-gate';
import { executionPathLabel } from './payment-order-notice';
import { recordedInterestPeriod } from './recorded-interest-period';
import { amountLabel } from './takip-talebi-interest-parity';
import { getClaimItemTypeLabel, isInterestClaimType, isKambiyoKind, isTemplateEligibleClaimItem, type ProceedingKind } from './template-case-classification';

export const FILING_REQUEST_CHANGED_CODE = 'TAKIP_TALEBI_DEGISTI';

const trDay = (iso: string): string => iso.split('-').reverse().join('.');
const FIELDS = [['asilAlacak', 'asıl alacak'], ['takipOncesiFaiz', 'işlemiş faiz'], ['masrafVeFeri', 'masraf ve yan alacak']] as const;
/** Takip gününden istenen oranlar; ödeme matrahı değiştirir, istenen oranı değiştirmez. */
const ratesOf = (row?: EngineAccountCurrency): string =>
  [...new Set((row?.donemler ?? []).filter((period) => period.asama !== 'TAKIP_ONCESI').map((period) => `%${String(period.oranYuzde).replace('.', ',')}`))].sort().join(', ');

const percent = (rate: unknown): string => `%${String(Number(rate)).replace('.', ',')}`;
/** Belgeye yazılan sözleşme oranı; oran takipten sonra değişiyorsa dönemleriyle ("%30, 01.11.2026 gününden %35"). */
function agreedRateOf(item: any, filingDay: string | null): string {
  const periods = filingDay ? agreedPeriodsOf(item, filingDay)?.periods : undefined;
  if (periods) return periods.map(({ from, rate }, index) => `${index > 0 ? `${trDay(from)} gününden ` : ''}${percent(rate)}`).join(', ');
  return item.interestRate == null ? '' : percent(item.interestRate);
}

/** Aynı başlıktaki tutarlar toplanmaz: toplamı koruyup kalemler arasında değişen tutar da farktır. Kalemlerin sırası fark değildir. */
const amountsLabel = (amounts: ReadonlyArray<{ amount: number; currency: string; rate?: string }>): string =>
  [...amounts].sort((a, b) => (a.currency + (a.rate ?? '')).localeCompare(b.currency + (b.rate ?? ''), 'tr') || b.amount - a.amount)
    .map(({ amount, currency, rate }) => `${amountLabel(amount, currency)}${rate ? ` (${rate})` : ''}`).join(' + ');
const requestedAmountOf = (item: any): number => Number(item.demandedAmount ?? item.amount);
type Amounts = Map<string, Array<{ amount: number; currency: string; rate?: string }>>;
const addAmount = (to: Amounts, label: string, amount: { amount: number; currency: string; rate?: string }) => to.set(label, [...(to.get(label) ?? []), amount]);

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
    const key = createHash('sha256').update(folded(String(item.description || getClaimItemTypeLabel(String(item.itemType))))).digest('hex');
    (byDescription[key] ??= []).push([claimLabelOf(item, filingDay), amountLabel(requestedAmountOf(item), item.currency), interest?.label, interest?.rate].filter(Boolean).join(', '));
  }
  return JSON.stringify(Object.fromEntries(Object.entries(byDescription).map(([key, list]) => [key, list.sort()])));
}

/** Açıklaması iki tarafta da bulunan kalemin tutarı ya da faizi değişmiş mi? Açıklaması değişen ya da kayıtta olmayan kalem bilinmiyor sayılır. */
function describedClaimsMoved(before: string | undefined, now: string | undefined): boolean {
  if (!before || !now) return false;
  const [old, current] = [before, now].map((value) => JSON.parse(value) as Record<string, string[]>);
  return Object.entries(current).some(([key, list]) => old[key]?.length === list.length && old[key].join('|') !== list.join('|'));
}

/**
 * Dövizli talepte belgeye basılan kur bilgisi (ad → yazılışı). Dövizli kalem yoksa ya da kur bilgisi tutulmamış eski kayıtta `null`.
 * Kurun kaynağı istenen alacağı değiştirmez, karşılaştırılmaz.
 */
/// <remarks>Çağrıldığı yerler: assertMatchesLastFilingRequest() (iki taraf da bu işlevle okunur).</remarks>
export function fxRequestOf(caseRow: any, claimItems: unknown): ReadonlyMap<string, string> | null {
  if (!caseRow?.fxClaimForm || !Array.isArray(claimItems)) return null;
  if (!claimItems.some((item) => item && isTemplateEligibleClaimItem(item) && isForeignCurrency(item.currency))) return null;
  const day = toISO(caseRow.exchangeDate);
  return new Map([
    ['döviz talep biçimi', fxClaimFormLabel(caseRow.fxClaimForm)],
    ['kur türü', fxRateTypeLabel(caseRow.fxRateType)],
    ['kur günü', day ? trDay(day) : ''],
    ['kur', Number(caseRow.fxRate) > 0 ? fxRateLabel(Number(caseRow.fxRate)) : ''],
    ['Türk Lirası karşılığı', Number(caseRow.fxTlEquivalent) > 0 ? amountLabel(Number(caseRow.fxTlEquivalent), 'TRY') : ''],
  ]);
}

const FX_NAMES = ['döviz talep biçimi', 'kur türü', 'kur günü', 'kur', 'Türk Lirası karşılığı'];
/** Karşılık kur ya da talep tutarı değişince kendiliğinden değişir; yalnız başka fark yoksa (`alone`) ayrıca yazılır. */
function fxRequestChange(before: ReadonlyMap<string, string> | null, now: ReadonlyMap<string, string> | null, alone: boolean): string[] {
  if (!before || !now) return [];
  const changed = [...before].filter(([name, value]) => value && now.get(name) && now.get(name) !== value);
  const own = changed.filter(([name]) => name !== 'Türk Lirası karşılığı');
  return (own.length > 0 ? own : alone ? changed : []).map(([name, value]) => `${name} (takip talebi: ${value}; bugün: ${now.get(name)})`);
}

/** Takip talebinde yazan, hesabın okumadığı istek bilgisi (ad → yazılışı); takip talebinin hesap kaydında `talep` adıyla saklanır. */
export type FilingBasis = Readonly<Record<string, string>>;
const BASIS_TOTAL = 'istenen toplam';
const BASIS_ITEMS = 'kalemler';
const BASIS_DETAIL = 'dayanak belgenin yevmiye, taraf ya da şerh bilgisi';
const KIND_NAMES: Partial<Record<ProceedingKind, string>> = { ILAMLI: 'ilamlı takip', NAFAKA: 'nafaka ilamına dayalı takip', KIRA: 'kira takibi' };
/** Boşluk ile büyük / küçük harf fark sayılmaz. */
const folded = (value: string): string => value.toLocaleLowerCase('tr-TR').replace(/\s+/g, '');

/** Dayanak belge belgedeki alanlarıyla yazılır; taraf adı ve şerh metni değiştirilemeyen kayda girmez, yalnız özeti tutulur. */
function basisDocumentOf({ name, caseNumber, decisionNumber, decisionDate, basis }: CourtInfo): FilingBasis {
  const numbers = [caseNumber && `${comparable('caseNumber', caseNumber)} E.`, !basis && decisionNumber && `${comparable('decisionNumber', decisionNumber)} K.`];
  return {
    'dayanak belge': [basis?.label ?? 'Mahkeme ilamı', name, ...numbers, decisionDate && trDay(decisionDate)].filter(Boolean).join(', '),
    ...(basis ? { [BASIS_DETAIL]: createHash('sha256').update(folded(basis.lines.join('\n'))).digest('hex') } : {}),
  };
}

/**
 * Takip yolu, dayanak belge, çek tazminatının kimden istendiği, istenen toplam ve kur bilgisi. Alacak kalemi kaydı olmayan eski dosyada (yalnız dosya
 * kartının anaparası ya da eski alacak satırı) hesap motoru alacağı görmez: belgeye basılan kalemler ve faiz de buraya yazılır (`legacyInterest`). SAF.
 */
/// <remarks>Çağrıldığı yerler: TemplateEngineService.getCaseData() (takip talebinde saklanır, ödeme / icra emrinde karşılaştırılır).</remarks>
export function filingBasisOf({ kind, executionPath, cambioBankruptcy, courtInfo, total, caseRow, claimItems, recordedItems, penalty, legacyInterest }: {
  kind: ProceedingKind; executionPath: string; cambioBankruptcy: boolean; courtInfo?: CourtInfo; total: { amount: number; currency: string };
  /** Çek tazminatı isteniyorsa: yalnız keşideci ile avalistinden mi? */
  penalty?: { drawerOnly: boolean };
  caseRow?: unknown;
  /** Belgeye basılan kalemler. */
  claimItems?: ReadonlyArray<{ type: string; amount: number; currency: string; dueDate?: string; interestStartDate?: string; interestEndDate?: string }>;
  /** Alacak kalemi kayıtları; kaydı olmayan eski dosyada boş. */
  recordedItems?: readonly unknown[];
  /** Yalnız alacak kalemi kaydı olmayan dosyada: belgeye yazılan faiz isteği. */
  legacyInterest?: string;
}): FilingBasis {
  const kambiyo = isKambiyoKind(kind) || cambioBankruptcy;
  const rows = claimItems?.map((item) => ({ ...item, itemType: item.type }));
  const items = legacyInterest && requestedClaimsOf(caseRow, rows);
  return {
    'takip yolu': `${kambiyo ? 'kambiyo senetlerine özgü takip' : KIND_NAMES[kind] ?? 'ilamsız takip'}, ${executionPathLabel(executionPath)}`,
    [BASIS_TOTAL]: amountLabel(total.amount, total.currency),
    ...(recordedItems?.length ? { [BASIS_ITEMS]: describedClaimsOf(caseRow, recordedItems) } : {}),
    ...(courtInfo ? basisDocumentOf(courtInfo) : {}),
    ...(penalty ? { 'çek tazminatının istendiği borçlu': penalty.drawerOnly ? 'yalnız keşideci ile onun avalisti' : 'bütün borçlular' } : {}),
    ...(items ? { 'alacak kalemi': [...items].map(([label, amount]) => `${label} ${amount}`).sort((a, b) => a.localeCompare(b, 'tr')).join(' ve '), 'faiz isteği': legacyInterest! } : {}),
    ...Object.fromEntries([...(fxRequestOf(caseRow, rows) ?? [])].filter(([, value]) => value)),
  };
}

/** Yalnız iki tarafta da yazılı bilgi karşılaştırılır: bilgiyi tutmayan eski kayıtta fark üretilmez. SAF. */
export function filingBasisChanges(before: FilingBasis | undefined, now: FilingBasis): string[] {
  const changed = Object.entries(now).filter(([name, value]) => name !== BASIS_ITEMS && before?.[name] && folded(before[name]) !== folded(value)).map(([name]) => name);
  // Toplam ve karşılık başka bir fark yüzünden kendiliğinden değişir: yalnız tek başına değiştiyse yazılır
  const derived = [BASIS_TOTAL, 'Türk Lirası karşılığı'];
  const own = changed.filter((name) => !derived.includes(name) && (name !== BASIS_DETAIL || !changed.includes('dayanak belge')));
  return (own.length > 0 ? own : changed.slice(0, 1))
    .map((name) => (name === BASIS_DETAIL ? `${name} (takip talebinden sonra değişti)` : `${name} (takip talebi: ${before![name]}; bugün: ${now[name]})`));
}

/** Yalnız farklı kalemler yazılır. Kalemler aynı, yalnız tutarları değiştiyse toplam farkı zaten söyler (`withAmounts` değilse yazılmaz). */
function requestedClaimsChange(before: ReadonlyMap<string, string> | null, now: ReadonlyMap<string, string> | null, withAmounts: boolean): string[] {
  if (!before || !now) return [];
  const sameKinds = before.size === now.size && [...before.keys()].every((label) => now.has(label));
  if (sameKinds && !withAmounts) return [];
  const [old, current] = [[before, now], [now, before]].map(([own, other]) =>
    [...own].filter(([label, amount]) => other.get(label) !== amount).map(([label, amount]) => `${label} ${amount}`).sort((a, b) => a.localeCompare(b, 'tr')).join(' ve ') || 'yok');
  return old === current ? [] : [`alacak kalemi (takip talebi: ${old}; bugün: ${current})`];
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
  const line = (name: string, old: string, current: string): string => `${name} (takip talebi: ${old}; bugün: ${current})`;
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

/// <remarks>
/// Çağrıldığı yerler:
///  - TemplateEngineService.getCaseData() → ödeme / icra emrinin bütün biçimleri ve GET /documents/case/:caseId/payment-order
/// </remarks>
export async function assertMatchesLastFilingRequest(
  { prisma, caseBalance, actorUserId }: { prisma: PrismaService; caseBalance?: CaseBalanceService; actorUserId?: string | null },
  /** `caseRecord`: `claimItems` ile yüklenmiş dosya. */
  { tenantId, caseId, filingDate, caseRecord, basis }: { tenantId: string; caseId: string; filingDate: string; caseRecord: any; basis: FilingBasis },
): Promise<void> {
  if (!caseBalance) return;
  const last = await prisma.interestCalculationRecord.findFirst({
    where: { tenantId, caseId, purpose: 'TAKIP_TALEBI' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { result: true, input: true },
  }).catch((error: unknown) => { throw calculationRecordRefusal(error); });
  if (!last) return;
  // Kayıtta dosyanın ek bilgisi yerine yalnız faiz türünün kaynağı saklanır
  const { dosya, alacaklar, talep } = (last.input ?? {}) as { dosya?: Record<string, unknown>; alacaklar?: unknown; talep?: FilingBasis };
  const eski = { ...dosya, metadata: { interestTypeSource: dosya?.faizTuruKaynagi } };
  const accountChanges = async (): Promise<string[]> => {
    const balance = await caseBalance.computeCaseBalance(tenantId, caseId, addDays(filingDate, 1));
    return filingRequestChanges(last.result as unknown as EngineAccount, await loadEngineAccount(prisma, { tenantId, caseId, balance }), {
      before: interestRequestOf(eski, alacaklar), now: interestRequestOf(caseRecord, caseRecord.claimItems),
    }, { before: requestedClaimsOf(eski, alacaklar), now: requestedClaimsOf(caseRecord, caseRecord.claimItems) },
    { before: fxRequestOf(eski, alacaklar), now: fxRequestOf(caseRecord, caseRecord.claimItems) });
  };
  // Alacak kalemi kaydı yalnız bir tarafta varsa iki hesap karşılaştırılamaz; belgeye yazılan toplam ve kur karşılaştırılır
  const hadItems = !Array.isArray(alacaklar) || alacaklar.length > 0;
  const hasItems = caseRecord.claimItems?.length > 0;
  const ownBasis = hadItems && hasItems ? Object.fromEntries(Object.entries(basis).filter(([name]) => name !== BASIS_TOTAL && !FX_NAMES.includes(name))) : basis;
  const farklar = [...(hadItems === hasItems ? await accountChanges() : []), ...filingBasisChanges(talep, ownBasis)];
  if (farklar.length === 0 && describedClaimsMoved(talep?.[BASIS_ITEMS], basis[BASIS_ITEMS])) farklar.push('hangi kalemin ne kadar ve hangi faizle istendiği (takip talebinden sonra değişti)');
  if (farklar.length === 0) return;
  // Takip gününden önceki bir ödeme işlemiş faizi değiştirebilir: mali izni olmayan kişiye fark dökülmez (soru 61-A)
  const hidden = await isClientFinanceHidden(prisma, tenantId, actorUserId, { cases: { id: caseId } });
  // PUT /cases/:id kur bilgisini bu tahsilatlar varken kilitler (FX_CLAIM_LOCKED_BY_PAYMENT); tahsilat sözü mali izni olmayana yazılmaz
  const fxLockNote = !hidden && farklar.some((fark) => FX_NAMES.some((name) => fark.startsWith(`${name} (`)))
    ? ' Dosyada kurla sayılan ya da kuru beklenen tahsilat varsa döviz talep bilgisi kilitlidir; değiştirmek için önce o tahsilatın iptali gerekebilir.'
    : '';
  throw new BadRequestException({
    code: FILING_REQUEST_CHANGED_CODE,
    message:
      `Belge üretilmedi: dosyada istenen alacak son takip talebinden sonra değişti.${hidden ? '' : ` Farklar: ${farklar.join('; ')}.`} ` +
      'Takip talebi henüz verilmediyse yeniden üretin. Verildiyse alacak kalemlerini, döviz talep bilgisini, takip yolunu ve dayanak belge kaydını verilen talepteki hâline getirin.' + fxLockNote,
    ...(hidden ? {} : { farklar }),
  });
}
