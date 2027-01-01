/**
 * Takip belgesine BASILAN istek (owner kararı 31.12.2026, soru 12-A). Takip talebi, ödeme emri ve icra emri aynı veri nesnesinden basılır;
 * istek de o nesneden, üçünde de bu işlevle çıkarılır. Takip talebinde hesap kaydının `talep` alanında saklanır, emirde karşılaştırılır.
 * SAF: tutar, oran ve gün hesaplanmaz, belgeye giden değer olduğu gibi okunur. Kayıt değiştirilemez: kişi adı, adres ve serbest
 * açıklama yazılmaz, yalnız özeti tutulur.
 */
import { createHash } from 'node:crypto';
import { requiresFixedRate } from '@shared/types';
import { toISO } from '../interest-engine/orchestration/claim-item-input';
import { INTEREST_TYPE_NAMES } from '../interest-engine/rates/interest-rate-unavailable';
import { comparable, type CourtInfo } from './case-document-requirements';
import type { FilingClaimItem, FilingClaims, FilingInterestLine } from './filing-claims';
import type { FiledRow } from './filing-interest-text';
import { agreedPeriodsOf } from './filing-output-gates';
import { fxClaimFormLabel, fxRateLabel, fxRateTypeLabel, type FxClaimOutput } from './fx-claim-output';
import { executionPathLabel } from './payment-order-notice';
import { amountLabel } from './takip-talebi-interest-parity';
import { getClaimItemTypeLabel, isInterestClaimType, isKambiyoKind, templateTotalsBucket, type ProceedingKind } from './template-case-classification';

export const FILING_REQUEST_VERSION = 2;

/** Kalemin basılan faiz isteği. */
export interface RequestedInterest {
  readonly tutar: number;
  readonly paraBirimi: string;
  /** Faiz türünün kodu. */
  readonly tur: string;
  /** Yıllık yüzde; oran takipten sonra değişiyorsa dönemleriyle. */
  readonly oranlar: ReadonlyArray<{ readonly gunden?: string; readonly oran: number }>;
  /** Kayıttaki başlangıç (takipten önceki gün dahil); "vade" yazılan ama vadesi kayıtlı olmayan kalemde null. */
  readonly baslangic: string | null;
  readonly bitis?: string;
}

/** Belgedeki alacak satırı; işlemiş faiz satırı da bir satırdır. */
export interface RequestedClaim {
  readonly tur: string;
  readonly tutar: number;
  readonly paraBirimi: string;
  readonly vade?: string;
  /** Yalnız işlemiş faiz satırında. */
  readonly donem?: { readonly baslangic: string; readonly bitis: string };
  /** Satır açıklamasının özeti; programın eklediği işlemiş faiz satırında yoktur. */
  readonly ozet?: string;
  /** Yoksa bu kaleme faiz istenmiyor. */
  readonly faiz?: RequestedInterest;
}

export interface FilingRequest {
  readonly surum: typeof FILING_REQUEST_VERSION;
  readonly takipGunu: string;
  readonly yol: string;
  readonly kalemler: readonly RequestedClaim[];
  readonly toplam: { readonly tutar: number; readonly paraBirimi: string };
  readonly kur?: { readonly bicim: string; readonly tur: string; readonly gun: string; readonly kur: number; readonly karsilik: number };
  readonly dayanak?: FilingBasis;
  /** Çek tazminatı isteniyorsa: tazminatı istenen çeklerden sorumlu tutulan borçluların kimlikleri (ad yazılmaz). */
  readonly tazminatSorumlulari?: ReadonlyArray<readonly string[]>;
}

/** Ad → yazılışı. */
export type FilingBasis = Readonly<Record<string, string>>;

export const trDay = (iso: string): string => iso.split('-').reverse().join('.');
export const percent = (rate: unknown): string => `%${String(Number(rate)).replace('.', ',')}`;
/** Boşluk ile büyük / küçük harf fark sayılmaz. */
export const folded = (value: string): string => value.toLocaleLowerCase('tr-TR').replace(/\s+/g, '');
export const digestOf = (text: string): string => createHash('sha256').update(folded(text)).digest('hex');
export const changeLine = (name: string, old: string, current: string): string => `${name} (takip talebi: ${old}; bugün: ${current})`;

export interface LabelledAmount { amount: number; currency: string; rate?: string }
type Amounts = Map<string, LabelledAmount[]>;
export const addAmount = (to: Amounts, label: string, amount: LabelledAmount): Amounts => to.set(label, [...(to.get(label) ?? []), amount]);
/** Aynı başlıktaki tutarlar toplanmaz: toplamı koruyup kalemler arasında değişen tutar da farktır. Kalemlerin sırası fark değildir. */
export const amountsLabel = (amounts: readonly LabelledAmount[]): string =>
  [...amounts].sort((a, b) => (a.currency + (a.rate ?? '')).localeCompare(b.currency + (b.rate ?? ''), 'tr') || b.amount - a.amount)
    .map(({ amount, currency, rate }) => `${amountLabel(amount, currency)}${rate ? ` (${rate})` : ''}`).join(' + ');

const KIND_NAMES: Partial<Record<ProceedingKind, string>> = { ILAMLI: 'ilamlı takip', NAFAKA: 'nafaka ilamına dayalı takip', KIRA: 'kira takibi' };
export const filingPathLabel = (kind: ProceedingKind, executionPath: string, cambioBankruptcy: boolean): string =>
  `${isKambiyoKind(kind) || cambioBankruptcy ? 'kambiyo senetlerine özgü takip' : KIND_NAMES[kind] ?? 'ilamsız takip'}, ${executionPathLabel(executionPath)}`;

export const BASIS_DETAIL = 'dayanak belgenin yevmiye, taraf ya da şerh bilgisi';
/** Dayanak belge belgedeki alanlarıyla yazılır; taraf adı ve şerh metni değiştirilemeyen kayda girmez, yalnız özeti tutulur. */
export function basisDocumentOf({ name, caseNumber, decisionNumber, decisionDate, basis }: CourtInfo): FilingBasis {
  const numbers = [caseNumber && `${comparable('caseNumber', caseNumber)} E.`, !basis && decisionNumber && `${comparable('decisionNumber', decisionNumber)} K.`];
  return {
    'dayanak belge': [basis?.label ?? 'Mahkeme ilamı', name, ...numbers, decisionDate && trDay(decisionDate)].filter(Boolean).join(', '),
    ...(basis ? { [BASIS_DETAIL]: digestOf(basis.lines.join('\n')) } : {}),
  };
}

const PRINTED_DAY = /\b(\d{2})\.(\d{2})\.(\d{4})\b/g;
/** Programın eklediği işlemiş faiz satırının dönemi, basılan satırdan okunur ("İşlemiş faiz (01.06.2026 - 15.08.2026)"). */
function printedPeriodOf(description: string): RequestedClaim['donem'] {
  const [baslangic, bitis] = [...description.matchAll(PRINTED_DAY)].map(([, day, month, year]) => `${year}-${month}-${day}`);
  return baslangic && bitis ? { baslangic, bitis } : undefined;
}

function interestOf(line: FilingInterestLine | undefined, record: any, filingDate: string): RequestedInterest | undefined {
  if (!line) return undefined;
  const periods = record && requiresFixedRate(line.interestTypeCode) ? agreedPeriodsOf(record, filingDate)?.periods : undefined;
  const bitis = toISO(record?.interestEndDate);
  return {
    tutar: line.amount, paraBirimi: line.currency, tur: line.interestTypeCode, baslangic: line.startDate, ...(bitis ? { bitis } : {}),
    oranlar: periods ? periods.map(({ from, rate }, index) => ({ ...(index > 0 ? { gunden: from } : {}), oran: rate })) : [{ oran: line.rate }],
  };
}

/**
 * Belgeye basılan istek. `filed`: işlemiş faiz satırları eklenmiş talep (belgeye basılan); ilk `rows` satırı kayıtlı kalemlerdir.
 * `rows` boşsa alacak yalnız dosya kartındadır: satırın günü takip günüdür, kayıtlı vade değildir ve saklanmaz.
 */
/// <remarks>Çağrıldığı yerler: TemplateEngineService.getCaseData() (takip talebinde saklanır, ödeme / icra emrinde karşılaştırılır).</remarks>
export function filingRequestOf({ filed, rows, lines, kind, executionPath, cambioBankruptcy, courtInfo, fx, liable }: {
  filed: FilingClaims; rows: readonly FiledRow[]; lines: readonly FilingInterestLine[];
  kind: ProceedingKind; executionPath: string; cambioBankruptcy: boolean; courtInfo?: CourtInfo; fx: FxClaimOutput | null; liable?: ReadonlyArray<readonly string[]>;
}): FilingRequest {
  const { filingDate, totals } = filed;
  const recorded = Math.max(rows.length, 1); // kartın anaparası da bir satırdır
  const claimOf = (item: FilingClaimItem, index: number): RequestedClaim => {
    const added = index >= recorded;
    const record = rows[index]?.record;
    const interestRow = isInterestClaimType(item.type);
    const donem = added ? printedPeriodOf(item.description) : interestRow && item.interestStartDate ? { baslangic: item.interestStartDate, bitis: item.interestEndDate ?? filingDate } : undefined;
    const faiz = added ? undefined : interestOf(record ? lines.find(({ claimItemId }) => claimItemId === record.id) : lines[0], record, filingDate);
    return {
      tur: item.type, tutar: item.amount, paraBirimi: item.currency,
      ...(!interestRow && record && item.dueDate ? { vade: item.dueDate } : {}), ...(donem ? { donem } : {}),
      ...(added ? {} : { ozet: digestOf(item.description) }), ...(faiz ? { faiz } : {}),
    };
  };
  return {
    surum: FILING_REQUEST_VERSION, takipGunu: filingDate, yol: filingPathLabel(kind, executionPath, cambioBankruptcy),
    kalemler: filed.claimItems.map(claimOf), toplam: { tutar: totals.total, paraBirimi: totals.currency },
    ...(fx ? { kur: { bicim: fx.form, tur: fx.rateType, gun: fx.rateDay, kur: fx.rate, karsilik: fx.tlEquivalent } } : {}),
    ...(courtInfo ? { dayanak: basisDocumentOf(courtInfo) } : {}),
    ...(liable ? { tazminatSorumlulari: liable } : {}),
  };
}

/** Kayıtta bu biçimde istek var mı? Alanı olmayan ya da eski biçimli kayıt yedek karşılaştırmaya gider. */
/// <remarks>Çağrıldığı yerler: assertMatchesLastFilingRequest().</remarks>
export const isFilingRequest = (value: unknown): value is FilingRequest =>
  typeof value === 'object' && value !== null && (value as FilingRequest).surum === FILING_REQUEST_VERSION && Array.isArray((value as FilingRequest).kalemler);

/**
 * Kayıtta vadesi boş kalemin bugün dolu vadesi fark değildir (eksik bilgi tamamlanmıştır); değişen ya da silinen vade farktır. Kayıttaki
 * vadesiz kalem sayısı kadar bugünkü satırın vadesi düşürülür.
 */
/// <remarks>Çağrıldığı yerler: filingRequestDifferences(), assertMatchesLastFilingRequest() (eski biçimli kayıt).</remarks>
export function withKnownDueDays<T>(before: readonly T[], now: readonly T[], keyOf: (row: T) => string, dueOf: (row: T) => string | null, withoutDue: (row: T) => T): T[] {
  const count = (rows: readonly T[]) => rows.reduce((all, row) => (dueOf(row) ? all : all.set(keyOf(row), (all.get(keyOf(row)) ?? 0) + 1)), new Map<string, number>());
  const [blanks, used] = [count(before), count(now)];
  const dated = before.filter(dueOf).map((row) => `${keyOf(row)}|${dueOf(row)}`);
  return now.map((row) => {
    const [key, due] = [keyOf(row), dueOf(row)];
    if (!due) return row;
    const same = dated.indexOf(`${key}|${due}`);
    if (same >= 0) {
      dated.splice(same, 1);
      return row;
    }
    if ((blanks.get(key) ?? 0) <= (used.get(key) ?? 0)) return row;
    used.set(key, (used.get(key) ?? 0) + 1);
    return withoutDue(row);
  });
}

const claimLabel = ({ tur, vade, donem }: RequestedClaim): string =>
  `${getClaimItemTypeLabel(tur)}${donem ? ` (${trDay(donem.baslangic)} - ${trDay(donem.bitis)})` : vade ? ` (${trDay(vade)})` : ''}`;
const ratesLabel = ({ oranlar }: RequestedInterest): string => oranlar.map(({ gunden, oran }) => `${gunden ? `${trDay(gunden)} gününden ` : ''}${percent(oran)}`).join(', ');
/** Türü ve takip gününden sonraki günleriyle; takip öncesi dönem ayrı satırdır. */
function interestLabel({ tur, baslangic, bitis }: RequestedInterest, filingDate: string): string {
  const days = [baslangic === null ? 'vadesinden' : baslangic > filingDate ? `${trDay(baslangic)} gününden` : '', bitis ? `${trDay(bitis)} gününe kadar` : ''].filter(Boolean).join(' ');
  return `${INTEREST_TYPE_NAMES[tur as keyof typeof INTEREST_TYPE_NAMES] ?? tur}${days && `, ${days}`}`;
}

const mapOfClaims = ({ kalemler }: Pick<FilingRequest, 'kalemler'>): ReadonlyMap<string, string> =>
  new Map([...kalemler.reduce((to, row) => addAmount(to, claimLabel(row), { amount: row.tutar, currency: row.paraBirimi }), new Map() as Amounts)].map(([label, list]) => [label, amountsLabel(list)]));

/** Yalnız farklı kalemler yazılır. Kalemler aynı, yalnız tutarları değiştiyse toplam farkı zaten söyler (`withAmounts` değilse yazılmaz). */
/// <remarks>Çağrıldığı yerler: filingRequestDifferences(), filingRequestChanges() (eski biçimli kayıt).</remarks>
export function requestedClaimsChange(before: ReadonlyMap<string, string> | null, now: ReadonlyMap<string, string> | null, withAmounts: boolean): string[] {
  if (!before || !now) return [];
  const sameKinds = before.size === now.size && [...before.keys()].every((label) => now.has(label));
  if (sameKinds && !withAmounts) return [];
  const [old, current] = [[before, now], [now, before]].map(([own, other]) =>
    [...own].filter(([label, amount]) => other.get(label) !== amount).map(([label, amount]) => `${label} ${amount}`).sort((a, b) => a.localeCompare(b, 'tr')).join(' ve ') || 'yok');
  return old === current ? [] : [changeLine('alacak kalemi', old, current)];
}

const TL_EQUIVALENT = 'Türk Lirası karşılığı';
export const FX_NAMES = ['döviz talep biçimi', 'kur türü', 'kur günü', 'kur', TL_EQUIVALENT];
/** Dövizli talepte basılan kur bilgisi (ad → yazılışı). Kurun kaynağı istenen alacağı değiştirmez, karşılaştırılmaz. */
/// <remarks>Çağrıldığı yerler: filingRequestDifferences(), fxRequestOf() (eski biçimli kayıt).</remarks>
export const fxLabels = ({ form, type, day, rate, equivalent }: { form: unknown; type: unknown; day: string | null; rate: number; equivalent: number }): ReadonlyMap<string, string> => new Map([
  ['döviz talep biçimi', fxClaimFormLabel(form)],
  ['kur türü', fxRateTypeLabel(type)],
  ['kur günü', day ? trDay(day) : ''],
  ['kur', rate > 0 ? fxRateLabel(rate) : ''],
  [TL_EQUIVALENT, equivalent > 0 ? amountLabel(equivalent, 'TRY') : ''],
]);
const fxOf = ({ kur }: FilingRequest) => (kur ? fxLabels({ form: kur.bicim, type: kur.tur, day: kur.gun, rate: kur.kur, equivalent: kur.karsilik }) : null);

/** Karşılık kur ya da talep tutarı değişince kendiliğinden değişir; yalnız başka fark yoksa (`alone`) ayrıca yazılır. */
/// <remarks>Çağrıldığı yerler: filingRequestDifferences(), filingRequestChanges() (eski biçimli kayıt).</remarks>
export function fxRequestChange(before: ReadonlyMap<string, string> | null, now: ReadonlyMap<string, string> | null, alone: boolean): string[] {
  if (!before || !now) return [];
  const changed = [...before].filter(([name, value]) => value && now.get(name) && now.get(name) !== value);
  const own = changed.filter(([name]) => name !== TL_EQUIVALENT);
  return (own.length > 0 ? own : alone ? changed : []).map(([name, value]) => changeLine(name, value, now.get(name)!));
}

/** Yalnız iki tarafta da yazılı bilgi karşılaştırılır. SAF. */
/// <remarks>Çağrıldığı yerler: filingRequestDifferences(), filingBasisChanges() (eski biçimli kayıt).</remarks>
export function basisDocumentChange(before: FilingBasis | undefined, now: FilingBasis | undefined): string[] {
  const moved = (name: string) => Boolean(before?.[name] && now?.[name] && folded(before[name]) !== folded(now[name]));
  if (moved('dayanak belge')) return [changeLine('dayanak belge', before!['dayanak belge'], now!['dayanak belge'])];
  return moved(BASIS_DETAIL) ? [`${BASIS_DETAIL} (takip talebinden sonra değişti)`] : [];
}

const BUCKETS = [['principal', 'asıl alacak'], ['interest', 'işlemiş faiz'], ['fees', 'masraf ve yan alacak']] as const;
/** Belgedeki toplam satırlarının farkı, para birimi başına. */
function bucketChanges(before: readonly RequestedClaim[], now: readonly RequestedClaim[]): string[] {
  const currencies = [...new Set([...before, ...now].map(({ paraBirimi }) => paraBirimi))];
  return currencies.flatMap((currency) => {
    const [old, current] = [before, now].map((rows) => rows.filter(({ paraBirimi }) => paraBirimi === currency));
    if (old.length === 0 || current.length === 0) return [changeLine('para birimi', old.length > 0 ? currency : 'yok', current.length > 0 ? currency : 'yok')];
    return BUCKETS.flatMap(([bucket, name]) => {
      const [a, b] = [old, current].map((rows) => rows.reduce((sum, { tur, tutar }) => sum + (templateTotalsBucket(tur) === bucket ? Math.round(tutar * 100) : 0), 0));
      return a === b ? [] : [changeLine(name, amountLabel(a / 100, currency), amountLabel(b / 100, currency))];
    });
  });
}

/** Tür, gün ya da isteğin kendisi; sonra oran; başka fark yoksa (`alone`) faiz istenen tutarlar. */
function interestChange(before: FilingRequest, now: FilingRequest, alone: boolean): string[] {
  const requestsOf = ({ kalemler, takipGunu }: FilingRequest) => kalemler.flatMap(({ faiz }) => (faiz ? [{ faiz, label: interestLabel(faiz, takipGunu), fixed: requiresFixedRate(faiz.tur as never) }] : []));
  const [old, current] = [before, now].map(requestsOf);
  const sorted = (values: string[]) => [...new Set(values)].sort((a, b) => a.localeCompare(b, 'tr'));
  const [oldLabels, labels] = [old, current].map((rows) => sorted(rows.map(({ label }) => label)).join(' ve ') || 'faiz istenmiyor');
  if (oldLabels !== labels) return [changeLine('faiz isteği', oldLabels, labels)];
  const ratesOf = (rows: typeof old, fixed: boolean) => sorted(rows.filter((row) => row.fixed === fixed).map(({ label, faiz }) => `${ratesLabel(faiz)}|${label}`));
  const plain = (rates: string[]) => [...new Set(rates.map((rate) => rate.split('|')[0]))].join(' ve ');
  const moved = (fixed: boolean) => ratesOf(old, fixed).join() !== ratesOf(current, fixed).join();
  if (moved(false) || (moved(true) && !alone)) {
    const [a, b] = [old, current].map((rows) => plain([...ratesOf(rows, false), ...ratesOf(rows, true)]));
    return [a === b ? 'faiz oranı (takip talebinden sonra kalemler arasında değişti)' : changeLine('faiz oranı', a, b)];
  }
  if (!alone) return [];
  const [oldAmounts, amounts] = [old, current].map((rows) =>
    [...rows.reduce((to, { faiz, label, fixed }) => addAmount(to, label, { amount: faiz.tutar, currency: faiz.paraBirimi, rate: fixed ? ratesLabel(faiz) : '' }), new Map() as Amounts)]
      .sort(([a], [b]) => a.localeCompare(b, 'tr')).map(([label, list]) => `${amountsLabel(list)} için ${label}`).join(' ve '));
  return oldAmounts === amounts ? [] : [changeLine('faiz isteği', oldAmounts, amounts)];
}

export const MOVED_BETWEEN_ITEMS = 'hangi kalemin ne kadar ve hangi faizle istendiği (takip talebinden sonra değişti)';
/** Açıklaması iki tarafta da bulunan kalemin günü, tutarı ya da faizi değişmiş mi? Yalnız açıklamanın değişmesi fark değildir. */
function movedBetweenItems(before: FilingRequest, now: FilingRequest): boolean {
  const byDigest = ({ kalemler, takipGunu }: FilingRequest) => {
    const all = new Map<string, string[]>();
    for (const row of kalemler) {
      if (!row.ozet) continue;
      const early = row.faiz?.baslangic && row.faiz.baslangic < takipGunu ? row.faiz.baslangic : '';
      const own = [claimLabel(row), amountLabel(row.tutar, row.paraBirimi), ...(row.faiz ? [interestLabel(row.faiz, takipGunu), early, ratesLabel(row.faiz)] : [])].join('|');
      all.set(row.ozet, [...(all.get(row.ozet) ?? []), own].sort());
    }
    return all;
  };
  const [old, current] = [byDigest(before), byDigest(now)];
  return [...current].some(([digest, rows]) => old.get(digest)?.length === rows.length && old.get(digest)!.join('||') !== rows.join('||'));
}

/** Saklanan istek ile bugün belgeye basılacak istek arasındaki farklar. SAF; hangisinin doğru olduğunu seçmez. */
/// <remarks>Çağrıldığı yerler: assertMatchesLastFilingRequest().</remarks>
export function filingRequestDifferences(before: FilingRequest, today: FilingRequest): string[] {
  const dueKey = (withDigest: boolean) => ({ tur, tutar, paraBirimi, ozet }: RequestedClaim) => `${getClaimItemTypeLabel(tur)}|${Math.round(tutar * 100)}|${paraBirimi}${withDigest ? `|${ozet}` : ''}`;
  const dueOf = ({ vade }: RequestedClaim) => vade ?? null;
  const withoutDue = ({ vade: _vade, ...row }: RequestedClaim): RequestedClaim => row;
  // Önce aynı açıklamalı kalem eşlenir: hangi kalemin vadesinin boş olduğu açıklamadan bilinir
  const named = withKnownDueDays(before.kalemler, today.kalemler, dueKey(true), dueOf, withoutDue);
  const now: FilingRequest = { ...today, kalemler: withKnownDueDays(before.kalemler, named, dueKey(false), dueOf, withoutDue) };
  const basis = [
    ...(folded(before.yol) === folded(now.yol) ? [] : [changeLine('takip yolu', before.yol, now.yol)]),
    ...basisDocumentChange(before.dayanak, now.dayanak),
    ...(before.tazminatSorumlulari && now.tazminatSorumlulari && JSON.stringify(before.tazminatSorumlulari) !== JSON.stringify(now.tazminatSorumlulari)
      ? ['çek tazminatından sorumlu tutulan borçlu (takip talebinden sonra değişti)'] : []),
  ];
  if (before.takipGunu !== now.takipGunu) return [changeLine('takip günü', trDay(before.takipGunu), trDay(now.takipGunu)), ...basis];
  const totals = bucketChanges(before.kalemler, now.kalemler);
  const claims = [...totals, ...requestedClaimsChange(mapOfClaims(before), mapOfClaims(now), totals.length === 0)];
  const amounts = [...claims, ...fxRequestChange(fxOf(before), fxOf(now), claims.length === 0)];
  const changes = [...amounts, ...interestChange(before, now, amounts.length === 0), ...basis];
  if (changes.length > 0) return changes;
  if (movedBetweenItems(before, now)) return [MOVED_BETWEEN_ITEMS];
  const [old, current] = [before, now].map(({ toplam }) => amountLabel(toplam.tutar, toplam.paraBirimi));
  return old === current ? [] : [changeLine('istenen toplam', old, current)];
}
