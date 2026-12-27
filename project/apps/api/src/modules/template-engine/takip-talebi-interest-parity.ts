/**
 * Takip talebi ile UYAP'a verilecek dosyanın faiz isteğini alan alan karşılaştırır (S19). SAF: hiçbir kaynağa üstünlük
 * vermez, eksik değeri tahmin etmez, düzeltme yapmaz; yalnız farkları listeler. Fark varsa çağıran çıktıyı durdurur.
 * Talimat tercihi (26.12.2026), kesin onay ayrıca alınacak.
 */

/** Takip talebinin istediği faiz: dosya düzeyinde tek tür, asıl alacağa, takip tarihinden itibaren. */
export interface TakipTalebiInterestClaim {
  /** Takip talebi faiz istiyor mu; false iken tür ve oran anlamsızdır. */
  readonly demanded: boolean;
  /** Faiz istenip istenmediği yazılmamış yan alacakların tür adları; doluysa karşılaştırma yapılmaz, çıktı durur. */
  readonly undecided?: readonly string[];
  /** Faizi yazılı nafaka satırı takip talebine girmiyor; UYAP dosyası da durur. */
  readonly outsideItems?: boolean;
  /** Faizli ve faizsiz kalem birlikte: takip talebi ayrı cümle onayını beklediğinden UYAP dosyası da bekler (soru 53-A). */
  readonly awaitsSplitSentence?: boolean;
  readonly type: string;
  readonly rate: number | null;
  /** Takip tarihi (YYYY-AA-GG); kayıtlı değilse null. */
  readonly startDate: string | null;
  readonly currency: string;
  readonly principal: number;
}

/** UYAP çıktısına giren bir alacak satırı. */
export interface UyapInterestLine {
  readonly principal: boolean;
  readonly amount: number;
  readonly currency: string | null;
  readonly interestType: string | null;
  readonly interestRate: number | null;
  readonly interestStartDate: string | null;
}

export interface InterestDifference {
  readonly alan: string;
  readonly takipTalebi: string;
  readonly uyap: string;
}

/** Kayıtlı gün (YYYY-AA-GG); kayıt yoksa null, vade / açılış gününe düşülmez. */
export const interestDay = (value: Date | null | undefined): string | null => value?.toISOString().split('T')[0] ?? null;
/** Kayıtlı oran; kayıt yoksa null (0 oranla karışmaz). */
export const interestRateOf = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));

const TYPE_LABELS: Readonly<Record<string, string>> = {
  YASAL: 'yasal', TICARI: 'ticari', AVANS: 'avans', TEMERRUT: 'temerrüt', SABIT: 'sabit oranlı', YOKSUN: 'yoksun kalınan', REESKONT: 'reeskont', OZEL: 'özel',
};
const NOT_RECORDED = 'kayıtlı değil';
const typeLabel = (type: string | null) => (type ? (TYPE_LABELS[type] ?? 'diğer') : NOT_RECORDED);
const dayLabel = (day: string | null) => (day ? day.split('-').reverse().join('.') : NOT_RECORDED);
const rateLabel = (rate: number | null) => (rate === null ? NOT_RECORDED : `yıllık %${String(rate).replace('.', ',')}`);
const amountLabel = (amount: number, currency: string) =>
  `${amount.toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
const sameNumber = (a: number, b: number) => Math.abs(a - b) < 0.005;

/// <remarks>
/// Çağrıldığı yerler:
///  - UyapExportService.validateCaseForExport() (dışa aktarımın bütün uçları)
///  - UyapXmlService.getCaseDataForExchange() (UYAP XML önizleme / indirme / gönderim hazırlığı)
/// </remarks>
export function compareInterestClaims(
  claim: TakipTalebiInterestClaim,
  lines: readonly UyapInterestLine[],
  /** Verilirse: UYAP kodu doğrulanmış faiz türleri. Listede olmayan tür için kod tahmin edilmez. */
  mappedTypes?: ReadonlySet<string>,
): InterestDifference[] {
  const differences: InterestDifference[] = [];
  const add = (alan: string, takipTalebi: string, uyap: string) => {
    if (!differences.some((d) => d.alan === alan && d.takipTalebi === takipTalebi && d.uyap === uyap)) differences.push({ alan, takipTalebi, uyap });
  };
  const hasInterest = (line: UyapInterestLine) => Boolean(line.interestType || line.interestStartDate || line.interestRate !== null);
  const principalLines = lines.filter((line) => line.principal);

  for (const line of principalLines) {
    if (!claim.demanded) {
      if (hasInterest(line)) add('faiz bilgisi', 'faiz istenmiyor', `${typeLabel(line.interestType)} faiz yazılıyor`);
      continue;
    }
    if (!hasInterest(line)) {
      add('faiz bilgisi', `${typeLabel(claim.type)}, ${dayLabel(claim.startDate)} tarihinden itibaren`, 'faiz yazılmıyor');
      continue;
    }
    if (line.interestType && mappedTypes && !mappedTypes.has(line.interestType)) {
      add('faiz türü kodu', typeLabel(claim.type), `${typeLabel(line.interestType)} faizin UYAP kodu doğrulanmadı`);
    }
    if (line.interestType !== claim.type) add('faiz türü', typeLabel(claim.type), typeLabel(line.interestType));
    // Bir tarafta oran yazılı, ötekinde değilse de farktır: kullanıcı oransız dosyayı fark etmeden indirmesin.
    if (line.interestRate === null ? claim.rate !== null : claim.rate === null || !sameNumber(line.interestRate, claim.rate)) {
      add('faiz oranı', rateLabel(claim.rate), rateLabel(line.interestRate));
    }
    if (!line.interestStartDate || line.interestStartDate !== claim.startDate) {
      add('faiz başlangıç günü', dayLabel(claim.startDate), dayLabel(line.interestStartDate));
    }
  }

  const otherCurrency = principalLines.find((line) => line.currency !== claim.currency);
  if (otherCurrency) {
    add('para birimi', claim.currency, otherCurrency.currency ?? NOT_RECORDED);
  } else {
    const total = principalLines.reduce((sum, line) => sum + line.amount, 0);
    if (!sameNumber(total, claim.principal)) add('faiz uygulanan tutar', amountLabel(claim.principal, claim.currency), amountLabel(total, claim.currency));
  }

  const sideLine = lines.find((line) => !line.principal && hasInterest(line));
  if (sideLine) add('yan kalem faizi', 'yalnız asıl alacağa istenir', `${amountLabel(sideLine.amount, sideLine.currency ?? '')} yan kaleme de yazılıyor`.replace('  ', ' '));
  return differences;
}

/** Takip talebi oran yazarken UYAP satırında oran kayıtlı değil mi. */
export const lacksUyapRate = (differences: readonly InterestDifference[]): boolean => differences.some((d) => d.alan === 'faiz oranı' && d.uyap === NOT_RECORDED);

export function interestDifferenceMessage(differences: readonly InterestDifference[]): string {
  const list = differences.map((d) => `${d.alan} (takip talebi: ${d.takipTalebi}; UYAP dosyası: ${d.uyap})`).join('; ');
  return `Takip talebi ile UYAP dosyası faizde farklı; UYAP dosyası oluşturulmadı. Farklar: ${list}. Hangisinin doğru olduğuna avukat karar verip alacak kaydını düzeltmelidir.`;
}
