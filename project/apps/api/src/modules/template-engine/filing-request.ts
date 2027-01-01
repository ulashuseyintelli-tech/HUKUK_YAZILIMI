/**
 * Takip belgesine BASILAN istek (owner kararı 31.12.2026, soru 12-A). Takip talebi, ödeme emri ve icra emri aynı veri nesnesinden basılır;
 * istek de o nesneden, üçünde de bu işlevle çıkarılır. Takip talebinde hesap kaydının `talep.istek` alanında saklanır, emirde karşılaştırılır.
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
  /** Alacak kaydının kimliği; açıklaması da değişen kalem bununla eşlenir. */
  readonly kimlik?: string;
  /** Satır açıklamasının özeti; programın eklediği işlemiş faiz satırında yoktur. */
  readonly ozet?: string;
  /** Yoksa bu kaleme faiz istenmiyor. */
  readonly faiz?: RequestedInterest;
}

/** UYAP biçiminin bastığı senet / çek (dosyadaki ilk evrak). Numara ve banka serbest metindir: yalnız özeti tutulur. */
export interface RequestedInstrument {
  readonly tur?: string;
  readonly tutar?: number;
  readonly paraBirimi?: string;
  readonly duzenleme?: string;
  readonly vade?: string;
  readonly ibraz?: string;
  readonly no?: string;
  readonly banka?: string;
  readonly sube?: string;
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
  /** Sorumluluğu kayıttaki eksik bilgi yüzünden kesin olmayan borçlular (kimlik; bkz. penaltyLiability). */
  readonly tazminatOlasi?: readonly string[];
  /** Kimin lehine aval verdiği yazılmamış avalistler (kimlik). */
  readonly bagsizAvalistler?: readonly string[];
  /** Dayanak belge özetinin sha256 özeti; boşsa ''. Emirde yalnız onu basan biçimde bulunur. */
  readonly dayanakOzeti?: string;
  /** Emirde yalnız onu basan biçimde bulunur. */
  readonly senet?: RequestedInstrument;
  /** İlk evrak dışındaki senet ve çekler; emirde yalnız hepsini basan UDF biçiminde bulunur. */
  readonly digerSenetler?: readonly RequestedInstrument[];
  /** Yalnız kayıtlı şablon basar; belgenin bastığı ama kayıtta boş olan alan null. Dönemin sonu bugüne göre yazılır, istek değildir. */
  readonly nafaka?: { readonly aylik?: number | null; readonly baslangic?: string | null };
}

/** Ad → yazılışı. */
export type FilingBasis = Readonly<Record<string, string>>;

export const trDay = (iso: string): string => iso.split('-').reverse().join('.');
export const percent = (rate: unknown): string => `%${String(Number(rate)).replace('.', ',')}`;
/** Boşluk ile büyük / küçük harf fark sayılmaz. */
export const folded = (value: string): string => value.toLocaleLowerCase('tr-TR').replace(/\s+/g, '');
export const digestOf = (text: string): string => createHash('sha256').update(folded(text)).digest('hex');
const digestOrNone = (text: string | null | undefined): string | undefined => (text?.trim() ? digestOf(text) : undefined);
/** Boş alan kayda yazılmaz. */
const withoutBlanks = <T extends object>(value: T): T => Object.fromEntries(Object.entries(value).filter(([, own]) => own !== undefined && own !== null)) as T;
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
export function filingRequestOf({ filed, rows, lines, kind, executionPath, cambioBankruptcy, courtInfo, fx, liable, possible, unlinked, uyapParts, nafaka }: {
  filed: FilingClaims; rows: readonly FiledRow[]; lines: readonly FilingInterestLine[];
  kind: ProceedingKind; executionPath: string; cambioBankruptcy: boolean; courtInfo?: CourtInfo; fx: FxClaimOutput | null; liable?: ReadonlyArray<readonly string[]>; possible?: readonly string[]; unlinked?: readonly string[];
  /** Takip talebinde ve UYAP biçimli emirde: metin, PDF ve Word emri senedi ve dayanak belgenin özetini basmaz. */
  uyapParts?: { instruments: readonly PrintedInstrument[]; printsAll: boolean };
  nafaka?: FilingRequest['nafaka'];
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
      ...(record?.id ? { kimlik: String(record.id) } : {}), ...(added ? {} : { ozet: digestOf(item.description) }), ...(faiz ? { faiz } : {}),
    };
  };
  return {
    surum: FILING_REQUEST_VERSION, takipGunu: filingDate, yol: filingPathLabel(kind, executionPath, cambioBankruptcy),
    kalemler: filed.claimItems.map(claimOf), toplam: { tutar: totals.total, paraBirimi: totals.currency },
    ...(fx ? { kur: { bicim: fx.form, tur: fx.rateType, gun: fx.rateDay, kur: fx.rate, karsilik: fx.tlEquivalent } } : {}),
    ...(courtInfo ? { dayanak: basisDocumentOf(courtInfo) } : {}),
    ...(liable ? { tazminatSorumlulari: liable } : {}), ...(possible?.length ? { tazminatOlasi: possible } : {}), ...(unlinked?.length ? { bagsizAvalistler: unlinked } : {}),
    ...(uyapParts ? { dayanakOzeti: digestOrNone(courtInfo?.summary) ?? '', senet: instrumentOf(uyapParts.instruments[0]) } : {}),
    ...(uyapParts?.printsAll ? { digerSenetler: uyapParts.instruments.slice(1).map(instrumentOf) } : {}),
    ...(nafaka ? { nafaka } : {}),
  };
}

interface PrintedInstrument { type: string; amount: number; serialNo?: string; bankName?: string; branchName?: string; issueDate?: string; dueDate?: string; presentationDate?: string; currency?: string }
const instrumentOf = (instrument: PrintedInstrument | undefined): RequestedInstrument => (instrument ? withoutBlanks({
  tur: instrument.type, tutar: instrument.amount, paraBirimi: instrument.currency, duzenleme: instrument.issueDate, vade: instrument.dueDate, ibraz: instrument.presentationDate,
  no: digestOrNone(instrument.serialNo), banka: digestOrNone(instrument.bankName), sube: digestOrNone(instrument.branchName),
}) : {});

/** Kayıtta bu biçimde istek var mı? Alanı olmayan ya da eski biçimli kayıt yedek karşılaştırmaya gider. */
/// <remarks>Çağrıldığı yerler: assertMatchesLastFilingRequest().</remarks>
export const isFilingRequest = (value: unknown): value is FilingRequest =>
  typeof value === 'object' && value !== null && (value as FilingRequest).surum === FILING_REQUEST_VERSION && Array.isArray((value as FilingRequest).kalemler);

/**
 * Kayıtta vadesi boş kalemin bugün dolu vadesi fark değildir (eksik bilgi tamamlanmıştır); değişen ya da silinen vade farktır. Satırlar en
 * ayırt edici özellikten (`keys` sırası) başlayarak bire bir eşlenir: önce vadesi de aynı olan, sonra kayıttaki vadesiz satır. Eşlenen satır
 * yeniden kullanılmaz; vadesiz satırla eşlenenin bugünkü vadesi düşürülür.
 */
/// <remarks>Çağrıldığı yerler: filingRequestDifferences(), assertMatchesLastFilingRequest() (eski biçimli kayıt).</remarks>
export function withKnownDueDays<T>(before: readonly T[], now: readonly T[], keys: ReadonlyArray<(row: T) => string>, dueOf: (row: T) => string | null, withoutDue: (row: T) => T): T[] {
  const left = [...before];
  const rows = [...now];
  const open = new Set(rows.keys());
  const pair = (keyOf: (row: T) => string, dueFits: (old: string | null, current: string | null) => boolean, then: (index: number) => void) => {
    for (const index of [...open]) {
      const same = left.findIndex((old) => keyOf(old) === keyOf(rows[index]) && dueFits(dueOf(old), dueOf(rows[index])));
      if (same < 0) continue;
      left.splice(same, 1);
      open.delete(index);
      then(index);
    }
  };
  for (const keyOf of keys) {
    pair(keyOf, (old, current) => old === current, () => undefined);
    pair(keyOf, (old, current) => !old && Boolean(current), (index) => { rows[index] = withoutDue(rows[index]); });
  }
  return rows;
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
/**
 * Aynı toplamların altında satırlar değişmiş mi? SAF. Üç ölçü: (1) açıklamalar bir yana, satırların kendisi (tür, gün, tutar, faiz) aynı
 * olmalıdır; (2) açıklaması iki tarafta da bulunan satırlar aynı içeriği taşımalıdır, sayıları değiştiyse bir taraf ötekini içermelidir
 * (açıklaması bu adla yazılan ya da bu addan çıkan satır); (3) açıklaması yenilenen satır aynı alacak kaydıysa tutarı ve faizi aynı
 * olmalıdır. Yalnız açıklamanın değişmesi fark değildir.
 */
function movedBetweenItems(before: FilingRequest, now: FilingRequest): boolean {
  const rowsOf = ({ kalemler, takipGunu }: FilingRequest) => kalemler.filter(({ ozet }) => ozet).map((row) => {
    const early = row.faiz?.baslangic && row.faiz.baslangic < takipGunu ? row.faiz.baslangic : '';
    const demand = [row.tur, amountLabel(row.tutar, row.paraBirimi), ...(row.faiz ? [interestLabel(row.faiz, takipGunu), early, ratesLabel(row.faiz)] : [])].join('|');
    return { ozet: row.ozet!, kimlik: row.kimlik, demand, content: `${claimLabel(row)}|${demand}` };
  });
  const [old, current] = [rowsOf(before), rowsOf(now)];
  const contents = (rows: typeof old) => rows.map(({ content }) => content).sort().join('||');
  if (contents(old) !== contents(current)) return true;
  const includes = (rows: typeof old, part: typeof old) => {
    const left = rows.map(({ content }) => content);
    return part.every(({ content }) => left.includes(content) && left.splice(left.indexOf(content), 1).length > 0);
  };
  return current.some(({ ozet, kimlik, demand }) => {
    const [named, own] = [old, current].map((rows) => rows.filter((row) => row.ozet === ozet));
    if (named.length > 0) return !includes(named, own) && !includes(own, named);
    const same = kimlik ? old.find((row) => row.kimlik === kimlik) : undefined;
    return same !== undefined && same.demand !== demand;
  });
}

const DIGESTS = ['numarası', 'bankası', 'şubesi'];
const instrumentLabels = ({ tur, tutar, paraBirimi, duzenleme, vade, ibraz, no, banka, sube }: RequestedInstrument): Array<[string, string]> => [
  ['türü', tur ? INSTRUMENT_NAMES[tur] ?? tur : ''], ['tutarı', tutar === undefined ? '' : amountLabel(tutar, paraBirimi ?? 'TRY')],
  ['düzenleme günü', duzenleme ? trDay(duzenleme) : ''], ['vadesi', vade ? trDay(vade) : ''], ['ibraz günü', ibraz ? trDay(ibraz) : ''],
  ['numarası', no ?? ''], ['bankası', banka ?? ''], ['şubesi', sube ?? ''],
];
const INSTRUMENT_NAMES: Readonly<Record<string, string>> = { CEK: 'çek', SENET: 'senet', BONO: 'bono', POLICE: 'poliçe' };
const CHANGED = '(takip talebinden sonra değişti)';

/** Evrak listesi, sırasına bakılmadan: eklenen, silinen ya da yazılı bilgisi değişen evrak farktır; boş alanın tamamlanması değildir. */
function instrumentListChanged(before: readonly RequestedInstrument[], now: readonly RequestedInstrument[]): boolean {
  if (before.length !== now.length) return true;
  const left = now.map((row) => new Map(instrumentLabels(row)));
  // Bilgisi çok olan önce eşlenir: eksik bilgili evrak onun karşılığını kapmaz
  const rows = before.map((row) => instrumentLabels(row).filter(([, value]) => value)).sort((a, b) => b.length - a.length);
  return rows.some((row) => {
    const same = left.findIndex((own) => row.every(([name, value]) => own.get(name) === value));
    if (same >= 0) left.splice(same, 1);
    return same < 0;
  });
}

/**
 * Tazminattan sorumlu tutulanlar değişti mi? Talepte ya da bugün sorumluluğu kesin olmayan kişinin listeye girmesi ve çıkması eksik
 * bilginin tamamlanmasıdır; talepte bağı yazılmamış avalistin girmesi de öyle. Talepte hiç anılmayan kişinin eklenmesi, kesin sorumlunun
 * (bağı sonradan silinen avalist dahil) çıkması ve sorumlu kalmaması farktır.
 */
function liabilityChanged(before: FilingRequest, now: FilingRequest): boolean {
  if (!before.tazminatSorumlulari || !now.tazminatSorumlulari) return false;
  const [old, current] = [before, now].map(({ tazminatSorumlulari: lists }) => new Set(lists!.flat()));
  const [wasOpen, isOpen] = [before, now].map(({ tazminatOlasi }) => new Set(tazminatOlasi));
  if ([...current].some((id) => !old.has(id) && !wasOpen.has(id) && !before.bagsizAvalistler?.includes(id))) return true;
  return [...old].some((id) => !current.has(id) && !isOpen.has(id) && !(wasOpen.has(id) && current.size > 0));
}

/** Yalnız belgenin bazı biçimlerinde basılan bilgi: iki tarafta da basılıyorsa karşılaştırılır; kayıtta boş olanın tamamlanması fark değildir. */
function partlyPrintedChanges(before: FilingRequest, now: FilingRequest): string[] {
  const current = now.senet && new Map(instrumentLabels(now.senet));
  // Bütün evrakı basan biçimde sıra önemsizdir: silinip aynısı girilen ilk evrak sona geçer. Talepte hiç evrak yoksa bilgi tamamlanmıştır
  const all = before.senet?.tur && now.senet && before.digerSenetler && now.digerSenetler
    ? { old: [before.senet, ...before.digerSenetler], own: [now.senet, ...now.digerSenetler] } : null;
  const sameList = all !== null && !instrumentListChanged(all.old, all.own);
  const instrument = !sameList && current && before.senet ? instrumentLabels(before.senet).filter(([name, value]) => value && current.get(name) !== value) : [];
  const [old, own] = [before.nafaka, now.nafaka];
  const currency = now.toplam.paraBirimi;
  return [
    ...(before.dayanakOzeti && now.dayanakOzeti !== undefined && before.dayanakOzeti !== now.dayanakOzeti ? [`dayanak belgenin özeti ${CHANGED}`] : []),
    ...instrument.map(([name, value]) => (DIGESTS.includes(name) ? `senet ya da çek ${name} ${CHANGED}` : changeLine(`senet ya da çek ${name}`, value, current!.get(name) || 'yok'))),
    ...(all && !sameList && instrumentListChanged(before.digerSenetler!, now.digerSenetler!) ? [`senet ya da çek listesi ${CHANGED}`] : []),
    ...(old?.aylik && own?.aylik !== undefined && old.aylik !== own.aylik ? [changeLine('aylık nafaka', amountLabel(old.aylik, currency), own.aylik === null ? 'yok' : amountLabel(own.aylik, currency))] : []),
    ...(old?.baslangic && own?.baslangic !== undefined && old.baslangic !== own.baslangic ? [changeLine('nafaka başlangıcı', trDay(old.baslangic), own.baslangic ? trDay(own.baslangic) : 'yok')] : []),
  ];
}

/** Saklanan istek ile bugün belgeye basılacak istek arasındaki farklar. SAF; hangisinin doğru olduğunu seçmez. */
/// <remarks>Çağrıldığı yerler: assertMatchesLastFilingRequest().</remarks>
export function filingRequestDifferences(before: FilingRequest, today: FilingRequest): string[] {
  const plain = ({ tur, tutar, paraBirimi }: RequestedClaim) => `${getClaimItemTypeLabel(tur)}|${Math.round(tutar * 100)}|${paraBirimi}`;
  const interest = ({ faiz }: RequestedClaim) => (faiz ? `${interestLabel(faiz, before.takipGunu)}|${faiz.baslangic}|${ratesLabel(faiz)}` : '');
  // Hangi kalemin vadesinin boş olduğu en çok uyan özellikten bilinir: önce açıklaması ve faizi aynı olan, sonra yalnız biri, en son tutarı
  const keys = [
    (row: RequestedClaim) => `${plain(row)}|${row.ozet}|${interest(row)}`, (row: RequestedClaim) => `${plain(row)}|${interest(row)}`, (row: RequestedClaim) => `${plain(row)}|${row.ozet}`, plain,
  ];
  const kalemler = withKnownDueDays(before.kalemler, today.kalemler, keys, ({ vade }) => vade ?? null, ({ vade: _vade, ...row }) => row);
  const now: FilingRequest = { ...today, kalemler };
  const basis = [
    ...(folded(before.yol) === folded(now.yol) ? [] : [changeLine('takip yolu', before.yol, now.yol)]),
    ...basisDocumentChange(before.dayanak, now.dayanak),
    ...(liabilityChanged(before, now)
      ? ['çek tazminatından sorumlu tutulan borçlu (takip talebinden sonra değişti)'] : []),
    ...partlyPrintedChanges(before, now),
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
