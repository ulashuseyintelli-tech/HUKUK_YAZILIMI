import type { DescribedDay } from './interest-description-days';

/**
 * Cümlenin faizi, günü ayrıca yazılmadan alacağın gününe bağladığı sözler: "01.11.2026 vadeli senedin vadesinden itibaren", "… tarihli
 * protokol uyarınca aynı tarihten itibaren". Böyle bir gün alacağın günü olduğu kadar faizin de başlangıcı ya da bitişidir.
 * Varsayılan "aynı gün"dür; yalnız aşağıdaki listede adı geçen başka bir olay (tebliğ, vade, kesinleşme …) günü alacağa bırakır.
 */
type Bound = 'BASLANGIC' | 'BITIS';
interface Placed extends DescribedDay { from: number; to: number }

const DATE_NOUN = '(?:tarih|gun|vade|teblig|ibraz|teslim|kesinles|temerrud|keside|muaccel|bitim)[a-z]*';
/** Söz ancak sözcük başında aranır: her harften yeniden denenirse boşluksuz uzun metinde süre uzunluğun karesiyle artar. */
const WORDS_BEFORE = '(?<![a-z])(?:[a-z]+ ){0,3}';
/** "Ödenmeyen / doğan / önce" sözü faizi değil alacağı ya da önceki zamanı anlatır. */
const NOT_INTEREST = '(?! (?:itibaren |beri |sonra |kadar |dek )?(?:odenmeyen|odenmemis|odenmesi gereken|dogan|kaynaklanan|dolayi|oturu|once)\\b)';
const REFERENCES: Array<[Bound | null, RegExp]> = [
  ['BASLANGIC', new RegExp(`${WORDS_BEFORE}\\b(?:[a-z]{2,}[dt][ae]n(?= (?:itibaren|beri|bu yana|basla[a-z]+|sonra)\\b)|${DATE_NOUN}[dt][ae]n\\b)${NOT_INTEREST}`, 'g')],
  ['BASLANGIC', /(?<![a-z])(?:[a-z]+ ){0,3}\b[a-z]+(?= ?(?:-|ile|ila|ve) ?(?:icra )?takip(?: tarih| gun| ?aras))/g],
  ['BASLANGIC', /(?<![a-z])(?:[a-z]+ ){0,3}\b(?:tarihi|gunu|vade(?:si)?)(?:ni|nin|yi)?(?= ?(?:sonras|esas al|baslangic (?:al|kabul|say)))/g],
  ['BASLANGIC', /\bfaiz(?:in|inin)? baslangic[a-z]*(?: tarihi| gunu)? ?[:,]? ?(?:[a-z]+ ){0,2}(?:tarihi|gunu|vade(?:si)?)(?:dir)?\b(?! ?[:(=]? ?#)/g],
  ['BASLANGIC', /(?<![a-z])(?:[a-z]+ ){0,3}\b(?:tarihi|gunu|vade(?:si)?)(?:ni|yi)? (?:takiben|takip eden|izleyen)\b/g],
  ['BITIS', new RegExp(`${WORDS_BEFORE}\\b(?:${DATE_NOUN}[ae]|[a-z]{2,}[ae])(?= (?:kadar|dek|degin)\\b)${NOT_INTEREST}`, 'g')],
  [null, /(?<![a-z])(?:[a-z]+ ){0,3}\b[a-z]+ itibar(?:iyl[ae]|i ile)\b/g],
];
/**
 * Faizin bitişi yalnız programın kendi cümlesiyle ("… tarihinden itibaren (bu gün dahil) faiz istenmemektedir"), eski yazılışıyla ("sonra")
 * ve aşağıdaki kapalı eşdeğerlerle okunur; ayraç içi not önceden çıkarılmıştır. Cümle açıklamayı bitirmelidir: ardından yalnız noktalama ya da
 * kalemin kendi adı ("; senedin işlemiş faizi") gelebilir. Başka her devam (öteki faiz, oran, tür, hesap) sözü bitiş olmaktan çıkarır ve gün
 * olağan kurallarla okunur; "başka faiz istenmemektedir" de istenen bir faiz bulunduğunu anlattığı için bitiş değildir. Liste bu yüzden uzatılmaz: tanınmayan yazım belgeyi boşuna durdurabilir, çelişkiyi gizlemez.
 */
const KIND = '(?:yasal|ticari|avans|reeskont|akdi|temerrut|gecikme)';
const INTEREST_ENDS = new RegExp('^ (?:itibaren|sonra|sonrasi icin|sonraki (?:donem|sure|gunler) icin)(?: (?:ayrica|artik|herhangi bir|hicbir|bir|(?:bu |asil )?alacaga|anaparaya)){0,3}'
  + `(?: (${KIND}))? faizi? (?:isten|talep edil|isletil|yurutul|isle)m(?:emektedir|ez|eyecektir)([ .;,)\\]]*|[.;,] (?:[a-z]+[iu]n )?islemis faizi?[ .)]*)$`);
/**
 * Türü yazılı ret ("yasal faiz istenmemektedir") başka bir faizin istendiğini de anlatabilir. Ancak önünde yalnız işlemiş faizin adı ve dönemi
 * ("15.11.2026 tarihinden itibaren işlemiş faiz;") varsa bitiş sayılır; "avans üzerinden", "yüzde 36", "sözleşmeye göre" gibi her ek söz bunu bozar.
 */
const A_DAY = '(?:[#\\d][#\\d.]{6,9}|\\d{1,2} [a-z]+ \\d{4})';
const FROM_A_DAY = `${A_DAY}(?: tarihinden| gununden|'? ?[dt][ae]n)`;
const A_PERIOD = `(?:${FROM_A_DAY} itibaren|${FROM_A_DAY} (?:${A_DAY}(?: takip)?|takip)(?: tarihine| gunune|'? ?y?[ae]) kadar|${A_DAY} ?- ?${A_DAY}(?: tarihleri)?(?: arasi(?:nda)?)?)`;
const ONLY_ACCRUED = (kind: string) => new RegExp(`^(?:${A_PERIOD} )?(?:${kind} )?(?:islemis|birikmis) (?:${kind} )?faizi?(?: ${A_PERIOD}| \\(${A_PERIOD}\\))? ?[;,.:] ?$`);

/** Sınır gününün ya da sözünün ardındaki metin faizi o günde bitiriyor mu? `before`: sözün önündeki bütün metin. */
/// <remarks>Çağrıldığı yerler: interest-description-days.ts → describedDays(); applyReferences().</remarks>
export function endsInterest(before: string, after: string): boolean {
  const said = INTEREST_ENDS.exec(after);
  return said !== null && (!said[1] || (!said[2].includes('faiz') && ONLY_ACCRUED(said[1]).test(before)));
}
const SAME_DAY = /\b(?:bu|ayni|anilan|belirtilen|sozu edilen|soz konusu) [a-z]+$/;
/** Belgenin gününden ayrı bir olay: adı günün yanında geçmiyorsa o olayın günü açıklamada yazılı değildir. */
const LATER_EVENTS = ['vade|odeme(?!y)|odenmesi', 'teblig|tebellug', 'temerru', 'kesinles', 'muaccel', 'ibraz', 'teslim', 'fesi?h', 'protesto', 'kat(?= tarih)', 'sure(?!kli)', 'ihtar|ihbar', 'fatura'];
const SAME_EVENTS = ['karar(?!las)|ilam|hukum', 'duzenle|tanzim|keside'];
/** Alacağın belgesiyle ilgisi olmayan günler. */
const OTHER_EVENTS = ['taki[pb](?! eden|en)', 'dava', 'kaza', 'olay', 'fiil'];
const EVENTS = [...LATER_EVENTS, ...SAME_EVENTS, ...OTHER_EVENTS].map((name) => ({ name, all: new RegExp(`\\b(?:${name})`, 'g') }));
const LINK = /^ ?(?:,|-|ve|ile|ila) ?$/;

/** Sözün içinde en son anılan olay ve yeri. */
function eventIn(phrase: string): { name: string; at: number } | null {
  const found = EVENTS.flatMap(({ name, all }) => [...phrase.matchAll(all)].map((m) => ({ name, at: m.index! })));
  return found.sort((a, b) => b.at - a.at)[0] ?? null;
}

/**
 * Alacağın günlerinden, faizin başlangıcı ya da bitişi olarak da gösterilenleri işaretler. Söz belgenin gününden sonraki başka bir olaya
 * bağlıysa gün alacağın kalır, ama o sınırdan sonra olamaz (`notAfter`).
 */
/// <remarks>Çağrıldığı yerler: interest-description-days.ts → describedDays().</remarks>
export function applyReferences(text: string, days: Placed[], isClaimName: RegExp): void {
  const claims = days.filter((day) => day.role === 'ALACAK');
  if (!claims.length) return;
  const masked = days.map(({ from, to }, i) => text.slice(days[i - 1]?.to ?? 0, from) + '#'.repeat(to - from)).join('') + text.slice(days[days.length - 1].to);
  const marks: Array<[Placed[], DescribedDay['role'], boolean]> = [];
  for (const [said, pattern] of REFERENCES) for (const match of masked.matchAll(pattern)) {
    const [phrase, from] = [match[0], match.index!];
    const end = from + phrase.length;
    const bound = said === 'BASLANGIC' && endsInterest(masked.slice(0, from), masked.slice(end)) ? 'BITIS' : said;
    const event = SAME_DAY.test(phrase) ? null : eventIn(phrase);
    if (event && OTHER_EVENTS.includes(event.name)) continue;
    if (!bound && !event && !SAME_DAY.test(phrase)) continue;
    // Söz kendi gününe bağlı: "15.11.2026 temerrüt tarihinden", "vade tarihinden (15.11.2026)", "sürenin bitiminden 15.11.2026'dan itibaren"
    if (/^ ?[:(=] ?#/.test(masked.slice(end))) continue;
    if (bound && masked[end] === ' ' && days.some((day) => day.from === end + 1 && day.role === bound)) continue;
    const nearest = days.filter((day) => day.to <= end).pop();
    const between = nearest ? masked.slice(nearest.to, end) : '';
    if (nearest && nearest.role !== 'ALACAK' && (SAME_DAY.test(phrase) || (!/\b(?:tarihli|vadeli|gunlu|kadar|dek|degin)\b/.test(between) && between.trim().split(' ').length <= 3))) continue;

    const nearestClaim = claims.filter((day) => day.to <= end).pop() ?? claims[0];
    const eventAt = event ? from + event.at : end;
    const label = (day: Placed): string => {
      const next = days[days.indexOf(day) + 1];
      const until = masked.slice(day.to, Math.max(day.to, Math.min(next?.from ?? masked.length, day.to <= eventAt ? eventAt : masked.length)));
      // "Tanzim tarihi (gün), vadesi (gün)": sonraki günün önündeki ad bu günün değildir
      const own = next?.label && until.endsWith(next.label) ? until.slice(0, -next.label.length) : until;
      return next && next.role === 'ALACAK' && !day.label && LINK.test(own) ? label(next) : (day.label ?? '') + own;
    };
    const named = event ? claims.filter((day) => new RegExp(`\\b(?:${event.name})`).test(label(day))) : [];
    const ownDocument = nearestClaim.to <= end && !isClaimName.test(label(nearestClaim));
    const same = named.length ? named : !event || ownDocument || !LATER_EVENTS.includes(event.name) ? claims.filter((day) => label(day) === label(nearestClaim)) : [];
    const role = bound ?? (/^ (?:isle(?:y|t|me)|basla)/.test(masked.slice(end)) ? 'BASLANGIC' : 'BELIRSIZ');
    if (same.length) marks.push([same, role, true]);
    else if (bound) marks.push([[nearestClaim], bound, false]);
  }
  for (const [marked, role, same] of marks) for (const day of marked) {
    if (same) day.role = role;
    else day.notAfter = role as Bound;
  }
}
