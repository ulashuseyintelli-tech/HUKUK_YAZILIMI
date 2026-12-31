/**
 * Takip belgelerinin faiz bilgisi — TEK üretici (owner kararı 25.12.2026).
 *
 * Tür, asıl alacak kaleminden hesap motorunun zinciriyle (`resolvePrincipalInterest`); değişken oran, büronun
 * `rate_schedule` satırından takip günü için (`RateProviderService.requireRateOnDate`); sabit / sözleşme oranı kalemde
 * yazılı değerden gelir. Oran bulunamazsa `InterestRateUnavailableError`: varsayılan oran YOKTUR.
 *
 * Belge metni, Word ve PDF aynı cümleyi (`interestClause`), XML ve UDF aynı yapıyı (`TemplateInterestInfo`) basar.
 */
import type { PrincipalInterestResolution } from '../interest-engine/assembler/claim-bucket-assembler';
import { tryMapInterestTypeString } from '../interest-engine/mapping/interest-type-bridge';
import { unresolvedInterestError } from '../interest-engine/orchestration/case-principal-interest';
import { InterestRateUnavailableError } from '../interest-engine/rates/interest-rate-unavailable';
import type { RateProviderService } from '../interest-engine/rates/rate-provider.service';
import type { FilingDayRate } from './filing-output-gates';
import { DOCUMENT_TEXTS, fillText } from './document-text-registry';
import { InterestTypeCode } from '../interest-engine/types/domain.types';
import { percentToRate, rateToPercent, requiresFixedRate } from '@shared/types';

export interface TemplateInterestComponent {
  amount: number;
  currency: string;
  interestTypeCode: InterestTypeCode;
  /** Yıllık yüzde. */
  rate: number;
  variableRate: boolean;
  /** `rate_schedule` satırı; sabit oranda yoktur. */
  rateId?: string;
}

/** Faizi istenen tek kalemin türü, oranı ve başlangıcı. */
export interface ItemInterestDemand {
  claimItemId: string;
  interestTypeCode: InterestTypeCode;
  /** Yıllık yüzde. */
  rate: number;
  /** Faizin istendiği gün; "vade" yazılan ama vadesi kayıtlı olmayan kalemde null. */
  startDate: string | null;
}

export interface TemplateInterestInfo {
  /** 'YASAL' | 'TICARI' (eski çıktı adları), öteki türlerde kod; kalemler farklıysa 'KARMA'. */
  type: string;
  /** Yıllık yüzde; faizsiz ya da karışık oranlıysa yok. */
  rate?: number;
  description: string;
  variableRate: boolean;
  /** NOT_RESOLVED: faiz metni taşımayan belge (dilekçe); faiz cümlesi basılamaz. */
  accrual?: 'ACCRUES' | 'NO_INTEREST' | 'NO_PRINCIPAL' | 'NOT_RESOLVED';
  interestTypeCode?: InterestTypeCode;
  rateId?: string;
  rateSource?: string;
  /** Oranın okunduğu gün (takip tarihi). */
  rateDate?: string;
  components?: TemplateInterestComponent[];
  /** Dövizli dosyada kayıtlı kur / ödeme talebi cümlesi. */
  statement?: string;
  /** Faizin istendiği başlangıç; yoksa takip günü. DATES: `startDates`. */
  startsFrom?: 'VADE' | 'DATES';
  startDates?: Array<{ amount: number; currency: string; date: string }>;
  /** Dövizli alacak takipte Türk Lirasına çevrildi: faiz TL karşılığına istenir. */
  onTlEquivalent?: true;
  /** Oran bulunamadı: aynı dosyada duran belgenin iletisi (yalnız UYAP karşılaştırması ve ekran okur). */
  rateStop?: string;
  /** Takip kuruyla çevrilen alacakta faizin takipten önceki başlangıcı: o süre döviz faizidir, belge durur (`assertNoFxInterestBeforeFiling`). */
  fxInterestBeforeFiling?: string;
  /** Yalnız bir kalemin faizi takipten önce başlıyorsa: faizi istenen kalemlerin günleri. İşlemiş faiz satırı bundan kurulur (`withAccruedInterest`); belgeye basılmaz. */
  itemStarts?: Array<{ claimItemId: string; amount: number; currency: string; date: string }>;
  /** Yalnız kalemlerin türü, oranı ya da başlangıcı farklıyken: UYAP karşılaştırması bunu kalem kalem okur; belgeye basılmaz. */
  itemDemands?: ItemInterestDemand[];
  /** Kayıtlı onay metniyle yazılan istek (`planInterestText`): `clause` tek cümledeki faiz parçasının yerine, `notes` cümleden sonra basılır. */
  written?: { clause?: string; notes: string };
}

const DOCUMENT_TYPE_LABELS: Readonly<Record<InterestTypeCode, string>> = {
  [InterestTypeCode.LEGAL_3095]: 'YASAL',
  [InterestTypeCode.COMMERCIAL_AVANS_3095_2_2]: 'TİCARİ',
  [InterestTypeCode.COMMERCIAL_FIXED]: 'TİCARİ',
  [InterestTypeCode.TTK_1530]: 'TTK 1530',
  [InterestTypeCode.CONTRACTUAL]: 'SÖZLEŞME',
  [InterestTypeCode.MEVDUAT_TL_BANKALARCA]: 'EN YÜKSEK TL MEVDUAT - BANKALAR',
  [InterestTypeCode.MEVDUAT_USD_BANKALARCA]: 'EN YÜKSEK USD MEVDUAT - BANKALAR',
  [InterestTypeCode.MEVDUAT_EUR_BANKALARCA]: 'EN YÜKSEK EUR MEVDUAT - BANKALAR',
  [InterestTypeCode.MEVDUAT_TL_KAMU]: 'EN YÜKSEK TL MEVDUAT - KAMU BANKALARI',
  [InterestTypeCode.MEVDUAT_USD_KAMU]: 'EN YÜKSEK USD MEVDUAT - KAMU BANKALARI',
  [InterestTypeCode.MEVDUAT_EUR_KAMU]: 'EN YÜKSEK EUR MEVDUAT - KAMU BANKALARI',
};

const LEGACY_TYPE_NAMES: Partial<Record<InterestTypeCode, string>> = {
  [InterestTypeCode.LEGAL_3095]: 'YASAL',
  [InterestTypeCode.COMMERCIAL_AVANS_3095_2_2]: 'TICARI',
};

/** Yüzde; ikili kayan nokta artığı temizlenir (0.31 → 31). */
const percentOf = (rate: number): number => Number(rateToPercent(rate).toFixed(4));

/** En az iki ondalık: 31 → 31,00; 36.525 → 36,525. */
export const printPercent = (percent: number): string =>
  percent.toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 4, useGrouping: false });

export const printAmount = (amount: number, currency: string): string =>
  `${amount.toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency === 'TRY' ? 'TL' : currency}`;

export const interestTypeLabel = (code: InterestTypeCode): string => DOCUMENT_TYPE_LABELS[code];

export function describeInterest(c: Pick<TemplateInterestComponent, 'currency' | 'rate' | 'interestTypeCode' | 'variableRate'>): string {
  const currencyLabel = c.currency === 'TRY' ? '' : ` (${c.currency})`;
  return `YILLIK %${printPercent(c.rate)} (${DOCUMENT_TYPE_LABELS[c.interestTypeCode]})${currencyLabel} ${c.variableRate ? 'değişen oranlarda' : 'sabit oranda'}`;
}

/** Faiz metni basmayan belge (dilekçe): oran aranmaz, faiz cümlesi istenirse hata verir. */
export const INTEREST_NOT_RESOLVED: TemplateInterestInfo = { type: '', description: '', variableRate: false, accrual: 'NOT_RESOLVED' };

/**
 * Kalemlerin faiz ayarı + takip günü → belgeye basılacak faiz bilgisi.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - filingInterestOf() → dosya kaydından bütün takip belgeleri
 * - TemplateEngineService.resolveDraftInterest() → kayıt öncesi taslak belgeler
 * </remarks>
 */
export async function resolveTemplateInterest(
  items: readonly PrincipalInterestResolution[],
  /** `rateOf`: hesap motorunun o gün kaleme uyguladığı oran; yoksa oran tablosu okunur. */
  context: { tenantId: string; date: string; statement?: string | null; rateOf?: (item: PrincipalInterestResolution) => FilingDayRate | undefined },
  rates: Pick<RateProviderService, 'requireRateOnDate'>,
): Promise<TemplateInterestInfo> {
  const { tenantId, date } = context;
  const statement = context.statement ? { statement: context.statement } : {};
  if (items.length === 0) return { type: '', description: '', variableRate: false, accrual: 'NO_PRINCIPAL', ...statement };

  const components: TemplateInterestComponent[] = [];
  const itemDemands: ItemInterestDemand[] = [];
  let source: string | undefined;
  for (const item of items) {
    if (item.kind === 'NO_INTEREST') continue;
    const interestTypeCode = item.interestTypeCode;
    if (item.kind === 'UNRESOLVED' || !interestTypeCode) {
      throw unresolvedInterestError(item, date);
    }
    let next: TemplateInterestComponent;
    if (item.kind === 'FIXED') {
      next = { amount: item.amount, currency: item.currency, interestTypeCode, rate: percentOf(item.fixedRate!), variableRate: false };
    } else {
      const used = context.rateOf?.(item);
      const row = used
        ? { annualRate: used.rate, id: used.rateId, sourceName: used.rateSource }
        : await rates.requireRateOnDate({ tenantId, interestType: interestTypeCode, currency: item.currency, date });
      source = row.sourceName;
      next = { amount: item.amount, currency: item.currency, interestTypeCode, rate: percentOf(row.annualRate), variableRate: true, rateId: row.id };
    }
    const same = components.find(
      (c) => c.interestTypeCode === next.interestTypeCode && c.rate === next.rate && c.rateId === next.rateId && c.currency === next.currency,
    );
    itemDemands.push({ claimItemId: item.claimItemId, interestTypeCode, rate: next.rate, startDate: date });
    if (same) same.amount = Math.round((same.amount + next.amount) * 100) / 100;
    else components.push(next);
  }

  if (components.length === 0) return { type: 'YOK', description: '', variableRate: false, accrual: 'NO_INTEREST', ...statement };
  const rateDate = date;
  // Tek oran bütün asıl alacağa uygulanıyorsa tek cümle; değilse her tutar kendi oranıyla yazılır (tek oran uydurulmaz)
  if (components.length === 1 && items.every((i) => i.kind !== 'NO_INTEREST')) {
    const [c] = components;
    return {
      type: LEGACY_TYPE_NAMES[c.interestTypeCode] ?? c.interestTypeCode,
      rate: c.rate,
      description: describeInterest(c),
      variableRate: c.variableRate,
      accrual: 'ACCRUES',
      interestTypeCode: c.interestTypeCode,
      ...(c.rateId ? { rateId: c.rateId, rateSource: source } : {}),
      rateDate,
      ...statement,
    };
  }
  return {
    type: 'KARMA',
    description: components.map((c) => `${printAmount(c.amount, c.currency)} için ${describeInterest(c)}`).join('; '),
    variableRate: components.some((c) => c.variableRate),
    accrual: 'ACCRUES',
    rateDate,
    components,
    ...(components.length > 1 ? { itemDemands } : {}),
    ...statement,
  };
}

/** Takip öncesi faizi istenen kalemin başlangıcı: kayıtlı gün, yoksa vade, o da yoksa takip günü. */
const ownInterestStart = (item: { startDate?: string | null; dueDate?: string | null }, filingDate: string): string =>
  item.startDate ?? item.dueDate ?? filingDate;

/**
 * Talep cümlesinin faiz başlangıcı. Takip öncesi faiz isteniyorsa (`beforeFiling`, kambiyo senet) kalemin faiz başlangıcı
 * vadesiyse "vade", değilse kayıtlı günü; istenmiyorsa takip günü, faizi takipten SONRA başlayan kalemde kendi günü yazılır.
 * `ownStart`: işlemiş faiz ayrıca kayıtlı değilse takipten ÖNCE başlayan faiz de kalemin kendi gününden istenir (K-23).
 * Cümle ile hesap motorunun belgeye giren tutarı aynı günden başlar.
 *
 * <remarks>Çağrıldığı yerler: filingInterestOf() → dosya kaydından; TemplateEngineService.resolveDraftInterest() → taslak.</remarks>
 */
export function claimedInterestStart(
  items: ReadonlyArray<PrincipalInterestResolution & { dueDate?: string }>,
  filingDate: string,
  beforeFiling: boolean,
  ownStart = false,
): Pick<TemplateInterestInfo, 'startsFrom' | 'startDates' | 'itemStarts'> {
  const accruing = items
    .filter((item) => item.kind !== 'NO_INTEREST')
    .map((item) => (beforeFiling ? item : { ...item, dueDate: undefined, startDate: item.startDate && (ownStart || item.startDate > filingDate) ? item.startDate : filingDate }));
  if (accruing.length === 0) return {};
  const itemStarts = accruing.map((item) => ({ claimItemId: item.claimItemId, amount: item.amount, currency: item.currency, date: ownInterestStart(item, filingDate) }));
  const early = itemStarts.some(({ date }) => date < filingDate) ? { itemStarts } : {};
  if (accruing.every((item) => !item.startDate || item.startDate === item.dueDate)) return { startsFrom: 'VADE', ...early };
  if (accruing.every((item) => item.startDate === filingDate)) return {};
  return {
    ...early,
    startsFrom: 'DATES',
    startDates: accruing.map((item) => ({ amount: item.amount, currency: item.currency, date: ownInterestStart(item, filingDate) })),
  };
}

/**
 * Kalemlerin faizi birbirinden farklıysa her kalemin kendi türü, oranı ve talep cümlesinin yazdığı başlangıcı; hepsi aynıysa undefined.
 * `items`: `claimedInterestStart`'a verilen kalemler (günler aynı sıradadır).
 */
/// <remarks>Çağrıldığı yerler: filingInterestOf() → takip talebi / UYAP karşılaştırması.</remarks>
export function itemInterestDemands(
  info: TemplateInterestInfo,
  items: ReadonlyArray<PrincipalInterestResolution & { dueDate?: string }>,
  filingDate: string,
): ItemInterestDemand[] | undefined {
  const demands = everyInterestDemand(info, items, filingDate);
  const keys = new Set(demands.map(({ interestTypeCode, rate, startDate }) => `${interestTypeCode}|${rate}|${startDate}`));
  return keys.size > 1 ? demands : undefined;
}

/** Faizi istenen her kalemin türü, oranı ve başlangıcı; hepsi aynı olsa da. */
/// <remarks>Çağrıldığı yerler: itemInterestDemands(); filingInterestLines() → kalem kalem yazılan belge.</remarks>
export function everyInterestDemand(
  info: TemplateInterestInfo,
  items: ReadonlyArray<PrincipalInterestResolution & { dueDate?: string }>,
  filingDate: string,
): ItemInterestDemand[] {
  return items
    .filter((item) => item.kind !== 'NO_INTEREST')
    .map((item, index): ItemInterestDemand => {
      const own = info.itemDemands?.find(({ claimItemId }) => claimItemId === item.claimItemId);
      const single = info.components?.length === 1 ? info.components[0] : info;
      return {
        claimItemId: item.claimItemId,
        interestTypeCode: own?.interestTypeCode ?? single.interestTypeCode!,
        rate: own?.rate ?? single.rate!,
        startDate: info.startsFrom === 'VADE' ? (item.dueDate ?? null) : info.startsFrom === 'DATES' ? info.startDates![index].date : filingDate,
      };
    });
}

/**
 * Talep cümlesi tutarları iki ayrı listede yazar: "A TL için gün" ve "B TL için oran". Oran da gün de kalemden kaleme değişiyorsa
 * okuyan hangi günün hangi orana ait olduğunu ancak her tutar tek kaleme aitse bilir; değilse cümle isteği doğru anlatmaz.
 */
/// <remarks>Çağrıldığı yerler: TemplateEngineService.interestClaimOf(), getCaseData() (ödeme / icra emri).</remarks>
export function itemDemandsWritable(info: TemplateInterestInfo): boolean {
  const starts = info.startDates ?? [];
  if ((info.components?.length ?? 0) < 2 || new Set(starts.map(({ date }) => date)).size < 2) return true;
  const cents = (row: { amount: number }) => Math.round(row.amount * 100);
  const amounts = starts.map(cents);
  return new Set(amounts).size === amounts.length && info.components!.length === amounts.length && info.components!.every((c) => amounts.includes(cents(c)));
}

function startOf({ startsFrom, startDates = [] }: TemplateInterestInfo): string {
  if (startsFrom === 'VADE') return 'vade';
  const print = (date: string) => date.split('-').reverse().join('.');
  if (startDates.length === 0) return 'takip';
  if (startDates.every((s) => s.date === startDates[0].date)) return print(startDates[0].date);
  const { parts } = DOCUMENT_TEXTS.FAIZ_VADELERI_FARKLI;
  return startDates.map((s) => fillText(parts.start, { tutar: printAmount(s.amount, s.currency), baslangic: print(s.date) })).join(parts.separator);
}

/** Talep cümlesinin faiz parçası; faiz istenmiyorsa boş (" ... icra gideri, vek.ücr. ile tahsili"). */
export function interestClause(info: TemplateInterestInfo): string {
  if (info.accrual === 'NO_INTEREST' || info.accrual === 'NO_PRINCIPAL') return '';
  if (info.accrual === 'NOT_RESOLVED' || !info.description) throw new InterestRateUnavailableError('INTEREST_UNRESOLVED');
  if (info.written?.clause) return info.written.clause;
  return ` ve ${startOf(info)} tarihinden itibaren ${info.onTlEquivalent ? 'asıl alacağın Türk Lirası karşılığına' : 'asıl alacağa'} işleyecek (${info.description}) faizi`;
}

/** Dövizli dosyanın kayıtlı ödeme talebi ve onay metniyle yazılan faiz açıklaması; ayrı cümleler olarak. */
export function interestStatement(info: TemplateInterestInfo): string {
  const text = info.statement?.trim();
  const notes = info.written?.notes ?? '';
  if (!text) return notes;
  return ` ${text.charAt(0).toLocaleUpperCase('tr-TR')}${text.slice(1)}${/[.!?]$/.test(text) ? '' : '.'}${notes}`;
}

/**
 * Taslakta istemcinin seçtiği tür → çözüm girdisi. İstemci oranı YALNIZ sabit oranlı türde (kullanıcı yazmıştır) kullanılır.
 */
export function draftInterestResolution(
  requested: { type?: string | null; rate?: number | null },
  amount: number,
  currency: string,
): PrincipalInterestResolution[] {
  if (!(amount > 0)) return [];
  const row = { claimItemId: 'draft', amount, currency };
  const raw = String(requested.type ?? '').trim().toUpperCase();
  if (raw === 'NO_INTEREST' || raw === 'YOK') return [{ ...row, kind: 'NO_INTEREST' }];
  let code = (Object.values(InterestTypeCode) as string[]).includes(raw) ? (raw as InterestTypeCode) : undefined;
  if (!code) {
    const mapped = tryMapInterestTypeString(raw === 'CUSTOM' ? 'OZEL' : raw);
    if (!mapped.ok) return [{ ...row, kind: 'UNRESOLVED', reasonCode: 'UNSUPPORTED_INTEREST_TYPE', detail: raw }];
    code = mapped.code;
  }
  if (!requiresFixedRate(code)) return [{ ...row, kind: 'VARIABLE', interestTypeCode: code }];
  const rate = requested.rate;
  return typeof rate === 'number' && Number.isFinite(rate) && rate > 0
    ? [{ ...row, kind: 'FIXED', interestTypeCode: code, fixedRate: percentToRate(rate) }]
    : [{ ...row, kind: 'UNRESOLVED', interestTypeCode: code, reasonCode: 'FIXED_RATE_REQUIRED' }];
}
