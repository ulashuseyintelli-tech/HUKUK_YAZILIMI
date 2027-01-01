/**
 * İşlemiş faiz kaleminin serbest açıklamasındaki açık günler ve cümledeki rolleri. Varsayılan "belirsiz"dir: bir gün ancak cümle bunu
 * açıkça söylüyorsa faizin başlangıcı, bitişi, takip günü ya da alacağın kendi günü sayılır. Kararı recorded-interest-period.ts verir;
 * belirsiz gün kayıtla uyuşmuyorsa belge durur. Bu yüzden eksik bir kalıp belgeyi boşuna durdurabilir, çelişkiyi gizlemez.
 */
export type DayRole = 'BASLANGIC' | 'BITIS' | 'TAKIP' | 'ALACAK' | 'BELIRSIZ';
export interface DescribedDay { iso: string; role: DayRole; /** "gün - gün" aralığının sırası; aralık değilse yok. */ range?: number }

const FOLDS: Record<string, string> = { ç: 'c', ğ: 'g', ı: 'i', ö: 'o', ş: 's', ü: 'u', â: 'a', î: 'i', û: 'u', '’': "'", '‘': "'", '`': "'", '´': "'", '–': '-', '—': '-', '−': '-' };
/** Küçük harf, tek boşluk, Türkçe harfsiz: "01.11.2026’DAN" ile "01.11.2026'dan" aynı okunur. */
const fold = (text: string): string => text.normalize('NFC').toLocaleLowerCase('tr-TR').replace(/[^ -~]/g, (c) => FOLDS[c] ?? (/\s/.test(c) ? ' ' : c)).split(/\s+/).join(' ');

const MONTHS = ['ocak', 'subat', 'mart', 'nisan', 'mayis', 'haziran', 'temmuz', 'agustos', 'eylul', 'ekim', 'kasim', 'aralik'];
const SHORT = MONTHS.map((m) => m.slice(0, 3));
const [DD, MM, NAME, ANY_NAME] = ['(?:0?[1-9]|[12]\\d|3[01])', '(?:0?[1-9]|1[0-2])', `(?:${MONTHS.join('|')})`, `(?:${[...MONTHS, ...SHORT].join('|')})`];
const SEP = '(?:\\. ?|[/-])';
const FULL_NUMERIC = `${DD}${SEP}${MM}${SEP}(?:\\d{4}|\\d{2}(?!\\.\\d))(?!\\d)`;
const FULL_NAMED = `${DD}[ ./-]*${ANY_NAME}[ ./-]*'?\\d`;
const WORD_END = '(?=$|[^a-z]|[dt][ae]n\\b|y?[ae]\\b)';
/** Yılı (ve ayı) yazılmamış ilk gün yalnız aralıkta ("01.11 - 15.12.2026", "1-31 Ekim 2026") ya da ay adıyla ("1 Kasım'dan") gündür. */
const WRITTEN_DAY = new RegExp([
  `(?<!\\d)(?<y1>\\d{4})[./-](?<m1>${MM})[./-](?<d1>${DD})(?!\\d)`,
  `(?<!\\d)(?<d2>${DD})${SEP}(?<m2>${MM})${SEP}(?<y2>\\d{4}|\\d{2}(?!\\.\\d))(?!\\d)`,
  `(?<!\\d)(?<d3>${DD})[ ./-]*(?<n3>${ANY_NAME})[ ./-]*(?<y3>\\d{4}|'\\d{2})(?!\\d)`,
  `(?<!\\d)(?<d4>${DD})[ ./-]?(?<n4>${NAME})${WORD_END}`,
  `(?<![\\d%.,/-]|% )(?<d5>${DD})[./](?<m5>${MM})(?= ?(?:-|ile|ila|ve) ?(?:${FULL_NUMERIC}|${FULL_NAMED}))`,
  `(?<![\\d%.,/-]|% )(?<d6>${DD})(?=-${FULL_NUMERIC}| ?- ?${DD} ?${NAME}${WORD_END})`,
].join('|'), 'g');
const RANGE_LINK = /^(?: (?:tarihi|gunu))? ?(?:-|\/|ile|ila|ve) ?$/;

/** Alacağın ya da dayandığı belgenin adı. Dar tutulur: listede olmayan ad gününü alacağa bağlamaz. */
const CLAIM = /\b(?:fatura|senet|sened|bono|police|cek(?:i|in|e|ler[a-z]*)?\b|ilam|karar(?!las)|sozlesme|ihtar|kira|aidat|nafaka|ecrimisil|taksit|alaca[gk](?!li)|borc(?!lu)|bedel|mal(?:in|a|lar[a-z]*)?\b|hizmet|irsaliye|makbuz|protokol|kredi)/;
const PERIODIC = /\b(?:kira|aidat|nafaka|ecrimisil|hizmet|taksit)/;
/** Gün ile alacağın adı arasında bunlardan biri varsa gün alacağın değil, faizin ya da takibin günü olabilir. */
const NOT_CLAIM = /itibar|kadar|temerrut|basla|bit(?:is|im)|faiz|takip|takib|\bicin\b/;
const LABEL_NAME = '\\b(?:fatura|senet|sened|bono|police|cek|ilam|karar|sozlesme|ihtar(?:name)?|keside|duzenleme|tanzim|teslim)';
/** "Fatura tarihi 01.10.2026", "senet vadesi 01.10.2026", "fatura: 01.10.2026"; yalnız yan yana duran ad ("faturanın 01.10.2026") yetmez. */
const CLAIM_LABEL = new RegExp(`${LABEL_NAME}(?:(?:n?[iu]n)?(?: (?:keside|duzenleme|tanzim|vade))? (?:tarihi|gunu|vadesi) ?[:=(]?| ?[:=]) ?$`);
const PAYMENT_LABEL = /\b(?:vade(?:si)?|odeme)(?: tarihi| gunu)? ?[:=(]? ?$/;

const DOCUMENTS = /^(?: [a-z]+){0,2} (?:tarihli|vadeli|gunlu)(?: [a-z]+)? [a-z]+l[ae]r/;
const DOCUMENT = /^(?: [a-z]+){0,2} (?:tarihli|vadeli|gunlu)\b/;
const UNPAID = /^(?:'? ?[dt][ae]n\b|'? ?y?[ae]\b| tarihinden| gununden| tarihine| gunune| tarihinde| gununde| itibaren| beri| kadar| dek| tarihleri| aras[a-z]+)+ (?:odenmeyen|odenmemis|odenmesi gereken)\b/;
const HAPPENED = /^(?:'? ?[dt][ae]\b| tarihinde| gununde) (?:teslim edilen|duzenlenen|tanzim edilen|keside edilen|kesilen|imzalanan|dogan|muaccel olan)\b/;
const BELONGS = /^(?:'? ?y?[ae]\b| tarihine| gunune| tarihleri(?:ne)?)? ait\b/;
const PERIOD_OF = /^(?: tarihleri)?(?: aras[a-z]+)?((?: [a-z]+)?) donem[a-z]*( ait)?/;

const FILING_AFTER = /^(?: takip (?:tarihli|gunlu)\b| (?:tarihli|gunlu) (?:icra )?taki[bp])/;
const FILING_BEFORE = /\btakip (?:tarihi|gunu) ?[:=(]? ?$/;
const START_AFTER = /^(?:(?:'? ?[dt][ae]n\b| tarihinden\b| gununden\b| itibaren\b)(?! once)|(?: [a-z]+){1,2} (?:tarihinden|gununden) (?:itibaren|beri)\b|(?:'? ?[dt][ae]\b| tarihinde| gununde)? basla|(?: tarihi| gunu)? itibar(?:iyl[ae]|i ile) basla| ?[-/] ?(?:takip|dava) (?:tarihi|gunu))/;
const START_BEFORE = /(?:\bbasl(?:a[a-z]*|\.)?(?: tarihi| gunu)?(?: olan)? ?[:=(-]? ?|(?:tarihinden|gununden) ?[:(] ?)$/;
/** "… itibarıyla işlemiş faiz" o güne kadar birikeni anlatır; "itibarıyla işleyen" ve "vade tarihi itibarıyla" belirsizdir. */
const END_AFTER = /^(?:\)?(?: takip)?(?: tarihi| gunu)? itibar(?:iyl[ae]|i ile)(?! (?:isle(?:y|t|me)|basla))|'? ?y?[ae]\b(?! ait)|(?: tarihine| gunune)(?! ait)| (?:kadar|dek|degin)\b|(?: [a-z]+){1,2} (?:tarihine|gunune) (?:kadar|dek|degin)\b|(?:'? ?[dt][ae]\b| tarihinde| gununde)? (?:biten|sona eren)\b)/;
const END_BEFORE = /(?:\bbit(?:is|im)i?(?: tarihi| gunu)?(?: olan)? ?[:=(-]? ?|(?:tarihine|gunune) ?[:(] ?)$/;
/** "İşlemiş faiz (gün)" başlangıçtır; önünde "takip tarihine kadar / itibarıyla" varsa bitiştir. */
const BARE_IN_PARENS = /faizi? ?\($/;
const UNTIL_FILING = /(?:kadar|dek|itibar(?:iyl[ae]|i ile)) (?:islemis|birikmis)(?: [a-z]+){0,2} faizi? ?\($/;

/** Günden sonra, "faiz" sözünden önce alacağın adı geçiyor ve arada günü faize bağlayan söz yok. */
function claimNamed(after: string, name = CLAIM): boolean {
  const until = after.split(/\bfaiz/)[0];
  const at = until.search(name);
  return at >= 0 && !NOT_CLAIM.test(until.slice(0, at));
}

function belongsToClaim(after: string): boolean {
  if (DOCUMENT.test(after) || BELONGS.test(after)) return claimNamed(after);
  const happened = UNPAID.exec(after) ?? HAPPENED.exec(after);
  if (happened) return claimNamed(after.slice(happened[0].length));
  const period = PERIOD_OF.exec(after);
  return Boolean(period && claimNamed(after, period[2] ? CLAIM : PERIODIC));
}

function roleAlone(before: string, after: string): DayRole {
  if (belongsToClaim(after)) return 'ALACAK';
  if (FILING_AFTER.test(after)) return 'TAKIP';
  if (START_AFTER.test(after)) return 'BASLANGIC';
  if (END_AFTER.test(after)) return 'BITIS';
  if (START_BEFORE.test(before)) return 'BASLANGIC';
  if (END_BEFORE.test(before)) return 'BITIS';
  if (BARE_IN_PARENS.test(before) && after.startsWith(')')) return UNTIL_FILING.test(before) ? 'BITIS' : 'BASLANGIC';
  if (FILING_BEFORE.test(before)) return 'TAKIP';
  if (CLAIM_LABEL.test(before) || (PAYMENT_LABEL.test(before) && CLAIM.test(before + after))) return 'ALACAK';
  return 'BELIRSIZ';
}

/**
 * Açıklamadaki bütün açık günler, yazılış sırasıyla. `recorded`: yılı yazılmamış gün ("1 Kasım'dan") kayıttaki günün yılıyla okunur.
 */
/// <remarks>Çağrıldığı yerler: recorded-interest-period.ts → assertDescribedPeriodMatches(), describeWithInterestPeriod().</remarks>
export function describedDays(description: string, recorded: readonly string[]): DescribedDay[] {
  const text = fold(description);
  const found = [...text.matchAll(WRITTEN_DAY)].map((m) => {
    const g = m.groups!;
    const name = g.n3 ?? g.n4;
    const year = g.y1 ?? g.y2 ?? g.y3?.replace("'", '');
    const month = g.m1 ?? g.m2 ?? g.m5 ?? (name && String(SHORT.indexOf(name.slice(0, 3)) + 1));
    return { year: year && (year.length === 2 ? `20${year}` : year), month: month?.padStart(2, '0'), day: (g.d1 ?? g.d2 ?? g.d3 ?? g.d4 ?? g.d5 ?? g.d6).padStart(2, '0'), from: m.index!, to: m.index! + m[0].length };
  });
  const days: DescribedDay[] = [];
  let plural = false;
  // Sondan başa: aralığın ve listenin ilk günü, sonrakinin yılına ve rolüne bağlıdır
  for (let i = found.length - 1; i >= 0; i -= 1) {
    const [{ day, from, to }, next, nextDay] = [found[i], found[i + 1], days[0]];
    const [before, after] = [text.slice(0, from), text.slice(to)];
    const link = next ? text.slice(to, next.from) : '';
    const linked = next !== undefined && RANGE_LINK.test(link);
    const month = found[i].month ?? nextDay?.iso.slice(5, 7);
    if (!month) continue;
    const monthDay = `${month}-${day}`;
    const nextYear = linked ? Number(nextDay.iso.slice(0, 4)) - (monthDay > nextDay.iso.slice(5) ? 1 : 0) : undefined;
    const year = found[i].year ?? nextYear ?? (recorded.find((iso) => iso.slice(5) === monthDay) ?? recorded[0]).slice(0, 4);
    const iso = `${year}-${month}-${day}`;
    const afterNext = next ? text.slice(next.to) : '';
    const between = linked && (/^ ?[-/]/.test(link) || /^(?: tarihi| tarihleri| gunu| gunleri)? aras/.test(afterNext));
    // "01.10.2026 ve 05.10.2026 tarihli faturaların": liste ancak belge adı çoğulsa önceki günleri de kapsar
    plural = nextDay?.role === 'ALACAK' && (linked || link === ', ') && (plural || DOCUMENTS.test(afterNext));
    if (plural || (between && nextDay.role === 'ALACAK' && !DOCUMENT.test(afterNext))) days.unshift({ iso, role: 'ALACAK' });
    else if (between && nextDay.role !== 'ALACAK' && nextDay.role !== 'BASLANGIC') {
      Object.assign(nextDay, { role: 'BITIS', range: i });
      days.unshift({ iso, role: 'BASLANGIC', range: i });
    } else days.unshift({ iso, role: roleAlone(before, after) });
  }
  return days;
}
