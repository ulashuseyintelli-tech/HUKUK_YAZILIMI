import { applyReferences, endsInterest } from './interest-description-references';

/**
 * İşlemiş faiz kaleminin serbest açıklamasındaki açık günler ve cümledeki rolleri. Varsayılan "belirsiz"dir: bir gün ancak cümle bunu
 * açıkça söylüyorsa faizin başlangıcı, bitişi, takip günü ya da alacağın kendi günü sayılır. Kararı recorded-interest-period.ts verir;
 * belirsiz gün kayıtla uyuşmuyorsa belge durur. Bu yüzden eksik bir kalıp belgeyi boşuna durdurabilir, çelişkiyi gizlemez.
 */
export type DayRole = 'BASLANGIC' | 'BITIS' | 'TAKIP' | 'ALACAK' | 'BELIRSIZ';
export interface DescribedDay { iso: string; role: DayRole; /** "gün - gün" aralığının sırası; aralık değilse yok. */ range?: number; /** Alacağın günü faizin bu sınırından sonra olamaz: cümle faizi belgeden sonraki bir olaya bağlıyor. */ notAfter?: 'BASLANGIC' | 'BITIS'; /** Günün önündeki "fatura tarihi" gibi ad. */ label?: string; /** Cümle bitiş gününü de faize katıyor: "(bu gün dahil)". */ included?: boolean; /** Faizin istenmediği ilk gün takip günü diye de yazılmış. */ filing?: boolean }

const FOLDS: Record<string, string> = { ç: 'c', ğ: 'g', ı: 'i', ö: 'o', ş: 's', ü: 'u', â: 'a', î: 'i', û: 'u', '’': "'", '‘': "'", '`': "'", '´': "'", '–': '-', '—': '-', '−': '-', '→': '-' };
/** Küçük harf, tek boşluk, Türkçe harfsiz: "01.11.2026’DAN" ile "01.11.2026'dan" aynı okunur. */
const fold = (text: string): string => text.normalize('NFC').toLocaleLowerCase('tr-TR').replace(/[^ -~]/g, (c) => FOLDS[c] ?? (/\s/.test(c) ? ' ' : c)).split(/\s+/).join(' ');

const UNITS = ['bir', 'iki', 'uc', 'dort', 'bes', 'alti', 'yedi', 'sekiz', 'dokuz'];
const TENS = ['on', 'yirmi', 'otuz'];
const MONTHS = ['ocak', 'subat', 'mart', 'nisan', 'mayis', 'haziran', 'temmuz', 'agustos', 'eylul', 'ekim', 'kasim', 'aralik'];
const SHORT = MONTHS.map((m) => m.slice(0, 3));
const [DD, MM, NAME, ANY_NAME] = ['(?:0?[1-9]|[12]\\d|3[01])', '(?:0?[1-9]|1[0-2])', `(?:${MONTHS.join('|')})`, `(?:${[...MONTHS, ...SHORT].join('|')})`];
const SEP = '(?: ?\\. ?|[/-])';
const FULL_NUMERIC = `${DD}${SEP}${MM}${SEP}(?:\\d{4}|\\d{2}(?!\\.\\d))(?!\\d)`;
const FULL_NAMED = `${DD}[ ./-]*${ANY_NAME}[ ./-]*'?\\d`;
const WORD_END = '(?=$|[^a-z]|[dt][ae]n\\b|y?[ae]\\b)';
const DATE_SUFFIX = "(?:'(?:[dt][ae]n|y?[ae])\\b| (?:tarih|gun)(?:inden|ine)\\b)";
/** "Fatura tarihi (01.11.2026) ile" parantezsiz okunur; gün adı olmayan parantez ("işlemiş faiz (gün)", "tarihinden (gün)") anlam taşır, kalır. */
const DAY_IN_PARENS = new RegExp(`(?<=\\b(?:tarihi|gunu|vade|vadesi) ?[:=]?) ?\\( ?((?:${FULL_NUMERIC}|${DD}[ ./-]*${ANY_NAME}[ ./-]*\\d{4})) ?\\)`, 'g');
/** Sınır gününün açıklaması ayraç içindedir; sözün kendisini (başlangıç, bitiş, aralık) değiştirmez. Bitişi dahil sayan not ayrıca bildirilir. Başlangıç gününü hariç tutan not kalır; "15.12.2026 tarihi (bu gün dahil) sonrası" da notsuz okunmaz, yoksa gün başlangıç sanılır. "itibaren (bu gün hariç) faiz istenmemektedir" ise o günü faize katar: programın cümlesi değildir. */
const EXCLUDED_NOTE = /(?<!\b(?:itibaren|sonra) ?) ?\( ?(?:bu|son) gun haric ?\)(?! ?(?:-|ile |ila |itibaren|sonras))|(?<=[dt][ae]n) ?\( ?(?:bu|son) gun haric ?\)(?= ?sonras)/g;
const INCLUDED_NOTE = / ?\( ?(?:bu|son) gun dahil ?\)(?! ?sonras)|(?<=[dt][ae]n) ?\( ?(?:bu|son) gun dahil ?\)(?= ?sonras)/g;
/** Ayraçlı ya da ayraçsız "dahil" sözü. Neyin dahil olduğunu önündeki söz, notun geçerli olup olmadığını ardındaki söz belirler. */
const INCLUDED = /\bdahil(?:dir)?\b/g;
/**
 * Not yalnız bu kapalı biçimlerde sayılır: "dahil" sözü ayraçla, noktalamayla, metin sonuyla ya da işlemiş faizin adıyla biter. Her başka devam
 * ("dahil sayılmaz", "dahil olmayıp", "dahil KDV", "dahil sonrası", "dahil olmak üzere işleyecek") notu geçersiz kılar; gün olağan kurallarla okunur.
 */
const INCLUDED_ENDS = new RegExp('^(?: (?:edilmistir|edilerek|sayilmistir|sayilarak|hesaplanmistir|olmak uzere|olarak|olacak sekilde))?(?:(?<closed> ?[)\\]])| ?(?:[.,;]|$)'
  + '|(?: (?:arasi(?:nda(?:ki)?)?|toplam|hesaplan(?:an|mis)|yillik|yuzde|% ?\\d+(?:[.,]\\d+)?|\\d+(?:[.,]\\d+)?|oran(?:i|iyla|indan|inda)?|uzerinden|yasal|ticari|avans|reeskont|akdi|temerrut|gecikme)){0,8} (?:islemis|birikmis)\\b)');
/** Notun ardından, işlemiş faizin adından önce bunlardan biri varsa dahil olan, sonraki dönem ya da istenmeyen faizdir: "(bu tarih dahil) ve sonrası için". */
const OTHER_PERIOD = /\b(?:sonra|itibar|isle(?:y|t|me)|beri\b|basla)|\b(?:tarihinden|gununden)\b|^[)\] ]*(?:degil|'? ?[dt][ae]n\b)|\b(?:isten|talep edil|isletil|sayil|yurutul|hesaplan|uygulan)m[ae]/;
const LAST_DAY_NAMED = /(?:\b(?:(?:ilk|baslangic) ve )?(?:(?:son|her iki|bitis) (?:gun|tarih)(?:ler)?|(?:bitis|takip) (?:gun(?:u|leri)|tarih(?:i|leri)))|[([,] ?(?:gun|tarih)ler)(?: de| da)?(?: faize| hesaba)? ?$/;
/** "(dahil", "bu gün dahil", "15.12.2026 tarihi dahil": not, önündeki en yakın gününkidir. Başka söz ("KDV dahil") günü anlatmaz. */
const THIS_DAY_NAMED = /(?:[([]|\b(?:bu gun|bugun|bu tarih)(?: de| da)?(?: faize| hesaba)?) ?$/;
const DAY_ITSELF = /^(?: (?:takip )?(?:tarihi|gunu|tarihleri))?(?: de| da)?(?: faize| hesaba)?,? ?$/;
/** Gün ile not arasında bunlardan biri varsa not bitiş gününün değildir: "… tarihinden itibaren (bu gün dahil) faiz istenmemektedir". */
const FROM_THAT_DAY = /^'? ?[dt][ae]n\b|\b(?:(?:tarih|gun)(?:in|un)?den|itibaren|itibar(?:iyl[ae]|i ile)|beri|sonra|basla[a-z]*)\b/;
const SENTENCE_END = /;|\.(?!\d)/;
/** "… işlemiş faiz. Son gün dahildir.": ayrı cümledeki not ancak orada bitiyorsa önceki dönemindir. */
const NOTE_ALONE = /^ ?(?:[.;,)\]]|$)/;
/** Alışılmadık gün yazımları ("01,11,2026", "01112026 tarihinden", "Kasım 1, 2026", "Bir Kasım 2026 tarihinden") olağan biçime çevrilir. */
const ordinary = (text: string): string => text
  .replace(EXCLUDED_NOTE, '')
  .replace(/ ,/g, ',')
  .replace(new RegExp(`(?<!\\d)(${DD})([,_\\\\])(${MM})\\2(\\d{4})(?!\\d)`, 'g'), '$1.$3.$4')
  .replace(new RegExp(`(?<!\\d)(\\d{2})(\\d{2})(20\\d{2})(?=${DATE_SUFFIX})`, 'g'), '$1.$2.$3')
  .replace(new RegExp(`(?<!\\d[ .]?)\\b(${NAME}) (${DD}),? (\\d{4})(?!\\d)`, 'g'), '$2 $1 $3')
  .replace(new RegExp(`\\b(${TENS.join('|')})?(?: ?\\b|(?<=[a-z]))(${UNITS.join('|')})? (?=${NAME} \\d{4}${DATE_SUFFIX})`, 'g'), (all, ten?: string, unit?: string) => (ten || unit ? `${(TENS.indexOf(ten ?? '') + 1) * 10 + UNITS.indexOf(unit ?? '') + 1} ` : all))
  .replace(DAY_IN_PARENS, ' $1');
/** Yılı (ve ayı) yazılmamış ilk gün yalnız aralıkta ("01.11 - 15.12.2026", "1-31 Ekim 2026"), ay adıyla ("1 Kasım'dan") ya da tarih ekiyle ("01.11'den") gündür. */
const WRITTEN_DAY = new RegExp([
  `(?<!\\d)(?<y1>\\d{4})[./-](?<m1>${MM})[./-](?<d1>${DD})(?!\\d|\\.? ay)`,
  `(?<!\\d)(?<d2>${DD})(?<s2>${SEP})(?<m2>${MM})(?<y2>${SEP}\\d{4}|\\k<s2>\\d{2}(?!\\.\\d))(?!\\d)`,
  `(?<!\\d)(?<d3>${DD})[ ./-]*(?<n3>${ANY_NAME})[ ./-]*(?<y3>\\d{4}|'\\d{2})(?!\\d)`,
  `(?<!\\d)(?<d4>${DD})[ ./-]?(?<n4>${NAME})${WORD_END}`,
  `(?<![\\d%.,/-]|% )(?<d5>${DD})[./](?<m5>${MM})(?= ?(?:-|ile|ila|ve) ?(?:${FULL_NUMERIC}|${FULL_NAMED}))`,
  `(?<![\\d%.,/-]|% )(?<d7>\\d{2})\\.(?<m7>${MM})(?=${DATE_SUFFIX})`,
  `(?<![\\d%.,/-]|% )(?<d6>${DD})(?=-${FULL_NUMERIC}| ?- ?${DD} ?${NAME}${WORD_END})`,
].join('|'), 'g');
/** Günün önündeki ad bu kadar harf içinde aranır; her gün için metnin başına dönülürse süre gün sayısının karesiyle artar. */
const LABEL_REACH = 300;
/** Günün ardından okunan uzunluk; kabul edilen en uzun açıklamanın (2000 karakter) iki katıdır, bu yüzden kabul edilen hiçbir metinde sonucu değiştirmez. */
const AFTER_REACH = 4_000;
const RANGE_LINK = /^(?: (?:tarihi|gunu))? ?(?:-|\/|ile|ila|ve) ?$/;

/** Alacağın ya da dayandığı belgenin adı. Dar tutulur: listede olmayan ad gününü alacağa bağlamaz. */
const CLAIM = /\b(?:fatura|senet|sened|bono|police|cek(?:i|in|e|ler[a-z]*)?\b|ilam|karar(?!las)|sozlesme|ihtar|kira|aidat|nafaka|ecrimisil|taksit|alaca[gk](?!li)|borc(?!lu)|bedel|mal(?:in|a|lar[a-z]*)?\b|hizmet|cari hesap|irsaliye|makbuz|protokol|taahhut|kredi|paranin\b)/;
const PERIODIC = /\b(?:kira|aidat|nafaka|ecrimisil|hizmet|taksit)/;
/** Gün ile alacağın adı arasında bunlardan biri varsa gün alacağın değil, faizin ya da takibin günü olabilir. */
const NOT_CLAIM = /itibar|kadar|temerrut|basla|bit(?:is|im)|faiz|takip|takib|\bicin\b/;
const LABEL_NAME = '\\b(?:fatura|senet|sened|bono|police|cek|ilam|karar|sozlesme|ihtar(?:name)?|keside|duzenleme|tanzim|teslim|taksit|ibraz|protokol|irsaliye)';
/** "Fatura tarihi 01.10.2026", "senet vadesi 01.10.2026", "fatura: 01.10.2026"; yalnız yan yana duran ad ("faturanın 01.10.2026") yetmez. */
const CLAIM_LABEL = new RegExp(`${LABEL_NAME}(?:(?:n?[iu]n)?(?: (?:keside|duzenleme|tanzim|vade|ibraz))? (?:tarihi|gunu|vadesi) ?[:=(]?|(?:n?[iu]n)? ?[:=(]) ?$`);
const PAYMENT_LABEL = /\b(?:vade(?:si)?|odeme)(?: tarihi| gunu)? ?[:=(]? ?$/;

const DOCUMENTS = /^(?: [a-z]+){0,2} (?:tarihli|vadeli|gunlu)(?: [a-z]+)? [a-z]+l[ae]r/;
const DOCUMENT = /^(?:(?: [a-z]+){0,2} (?:tarihli|vadeli|gunlu)\b| (?:tarih|t\.)(?= ve |,? \d))/;
/** "01.10.2026 keşide, 15.11.2026 vade tarihli bononun": ilk gün de aynı belgenindir. */
const DOCUMENT_DAY = /^ (?:keside|tanzim|duzenleme)(?:,| ve)? $/;
const CONTRACT = /^ baslangic tarihli (?:[a-z]+ )?sozlesme/;
/** "aras…" sözcük sonuna kadar okunur: yoksa "arasında" iki yoldan okunur ve yinelendikçe süre üstel artar. */
const UNPAID = /^(?:'? ?[dt][ae]n\b| vadesinde\b|'? ?y?[ae]\b| tarihinden| gununden| tarihine| gunune| tarihinde| gununde| itibaren| beri| kadar| dek| tarihleri| aras[a-z]+\b)+ (?:odenmeyen|odenmemis|odenmesi gereken)\b/;
const HAPPENED = /^(?:'? ?[dt][ae]\b| tarihinde| gununde) (?:teslim edilen|duzenlenen|tanzim edilen|keside edilen|kesilen|imzalanan|dogan|muaccel olan|verilen|gonderilen)\b/;
const BELONGS = /^(?:'? ?y?[ae]\b| tarihine| gunune| tarihleri(?:ne)?)? ait\b/;
const PERIOD_OF = /^(?: tarihleri)?(?: aras[a-z]+)?(?:(?: [a-z]+)? donem[a-z]*| yili)( ait)?/;

const FILING_AFTER = /^(?: takip (?:tarihli|gunlu)\b| (?:tarihli|gunlu) (?:icra )?taki[bp])/;
const FILING_BEFORE = /\btakip (?:tarihi|gunu) ?[:=(]? ?$/;
const START_AFTER = /^(?:(?:'? ?[dt][ae]n\b| tarihinden\b| gununden\b| itibaren\b)(?! once)|(?: [a-z]+){1,2} (?:tarihinden|gununden) (?:itibaren|beri)\b|(?:'? ?[dt][ae]\b| tarihinde| gununde)? basla|(?: tarihi| gunu)? itibar(?:iyl[ae]|i ile) basla|\)?(?: [a-z]+ (?:tarihi|gunu)| tarihi| gunu)? ?(?:(?:[-/]|ile|ila) ?\(?(?:icra )?(?:takip|dava) (?:tarih|gun)(?!inden|unden)|(?:[-/]|ile|ila|ve) ?(?:[a-z]+ ){0,2}(?:taki[pb]|dava)[a-z]*(?: [a-z]+){0,2} aras)|\)?(?: [a-z]+ (?:tarihi|gunu)| tarihi| gunu)? ?(?:sonras|esas al|baslangic (?:al|kabul|say)|itibar(?:iyl[ae]|i ile) isle(?:y|t|me)))/;
/**
 * "Fatura tarihi 01.11.2026 ile icra müdürlüğüne başvuru tarihi arasında": gün, faizi bitiren bir olayla kapanan aralığın ilk ucudur. Dar
 * tutulur: "arası" sözünün hemen önünde başvuru, müracaat, dosya açılışı, hesap ya da karar günü durmalıdır. Kişi ("borçlu arasındaki") ya da
 * faizi başlatan olay ("temerrüt tarihi arasında") günü başlangıç yapmaz.
 */
const SPAN_END = `(?:(?:basvuru(?:su|nun|muz)?|muracaat(?:i|in|imiz)?|acilis(?:i|in)?)(?:(?: [a-z]+[dt][iu]gi)? (?:tarih|gun)[a-z]*)?|(?:basvurul|acil)[a-z]+ (?:tarih|gun)[a-z]*|(?:hesap|karar) (?:tarih|gun)[a-z]*)(?: olan)?(?: (?:${FULL_NUMERIC}|${DD} ${NAME} \\d{4})(?: (?:tarihi|gunu))?)?`;
const SPAN_START = new RegExp(`^\\)?(?: (?!takip|bitis|hesap)[a-z]+ (?:tarihi|gunu)| tarihi| gunu)? ?(?:ile|ila) (?:(?!(?:ile|ila|ve|-|faiz[a-z]*) )[^ ,;-]+ ){0,12}?${SPAN_END} aras[a-z]*\\b(?! (?:odenme|odenmis|dogan|dogmus|kaynaklanan|duzenlenen|kesilen|fark))`);
/** Önünde bu adlardan biri yazan gün aralığın öteki ucudur. */
const SPAN_LAST_DAY = /\b(?:takip|bit(?:is|im)i?|hesap) (?:tarihi|gunu)(?: olan)? ?[:=(]? ?$/;
const START_BEFORE = /(?:\bbasl(?:a[a-z]*|\.)?(?: tarihi| gunu)?(?: olan)? ?[:=(-]? ?|\bfaiz(?:in|inin)? baslangic[a-z]*(?: tarihi| gunu)? ?[:=(,-]? ?(?:[a-z]+ ){0,3}(?:tarihi|gunu|vadesi)(?: olan)? ?[:=(]? ?|(?:tarihinden|gununden) ?[:(] ?)$/;
/** "… itibarıyla işlemiş faiz" o güne kadar birikeni anlatır; "itibarıyla işleyen" o günden başlar; "vade tarihi itibarıyla" belirsizdir. */
const END_AFTER = /^(?:(?:'? ?[dt][ae]n| tarihinden| gununden) once\b|\)?(?: takip)?(?: tarihi| gunu)? itibar(?:iyl[ae]|i ile)(?! (?:isle(?:y|t|me)|basla))|'? ?y?[ae]\b(?! ait)|(?: tarihine| gunune)(?! ait)| (?:kadar|dek|degin)\b|(?! (?:dahil|uzerinden)\b)(?: [a-z]+){1,2} (?:tarihine|gunune) (?:kadar|dek|degin)\b|(?:'? ?[dt][ae]\b| tarihinde| gununde)? (?:biten|sona eren)\b)/;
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
  if (CONTRACT.test(after)) return true;
  if (DOCUMENT.test(after) || BELONGS.test(after)) return claimNamed(after);
  const happened = UNPAID.exec(after) ?? HAPPENED.exec(after);
  if (happened) return claimNamed(after.slice(happened[0].length));
  const period = PERIOD_OF.exec(after);
  return Boolean(period && claimNamed(after, period[1] ? CLAIM : PERIODIC));
}

/** Gün ile dönem sözü arasında durabilen sözler: takip, hesap günü ve ekleri. Başka her söz ("temerrüt", "oran", "alacağın") dönemi günden ayırır. */
const SPAN_WORD = new RegExp(`^(?:ile|ila|ve|icra|taki[pb][a-z]*|dava[a-z]*|hesap[a-z]*|odeme|emri(?:nin)?|dosya[a-z]*|acil[a-z]*|basla[a-z]*|bugun|tarih[a-z]*|gun[a-z]{0,4}|olan|dahil|haric|uzerinden|y?[ae]|${MONTHS.join('|')})$`);
const PERIOD_WORD = /^(?:aras[a-z]+|arada[a-z]*|kadar|dek|degin|itibaren|beri|sonra[a-z]*)$/;
const NAMED_DAY = /\b(?:tarihi|gunu|vade|vadesi) ?[:=(]? ?$/;
/** "Fatura tarihi (gün)" yalnız alacağı anlatıyorsa alacağın günüdür; hemen ardından "baz alınarak", "takip tarihine kadar" gibi dönem geliyorsa başlangıçtır. */
function opensPeriod(before: string, after: string): boolean {
  if (!NAMED_DAY.test(before)) return false;
  const words = after.split(/\bfaiz/)[0].match(/[a-z]+|%/g) ?? [];
  const at = words.findIndex((word) => !SPAN_WORD.test(word));
  return at >= 0 && (PERIOD_WORD.test(words[at]) || (/^(?:baz|esas|temel|dikkate|milat)$/.test(words[at]) && /^al/.test(words[at + 1] ?? '')));
}

const FROM_DAY = /^(?:( takip)?(?: tarihinden| gununden)|'? ?[dt][ae]n\b)/;
const FILING_NAMED = /\btakip (?:tarihi|gunu)(?: olan)? ?[:=(]? ?$/;
function roleAlone(before: string, after: string, laterStart: boolean, namesClaim: boolean): DayRole {
  if (belongsToClaim(after)) return 'ALACAK';
  if (FILING_AFTER.test(after)) return 'TAKIP';
  if (START_AFTER.test(after)) return 'BASLANGIC';
  if (END_AFTER.test(after)) return 'BITIS';
  if (START_BEFORE.test(before)) return 'BASLANGIC';
  if (END_BEFORE.test(before)) return 'BITIS';
  if (BARE_IN_PARENS.test(before) && after.startsWith(')')) return UNTIL_FILING.test(before) ? 'BITIS' : 'BASLANGIC';
  if (FILING_BEFORE.test(before)) return 'TAKIP';
  if (!laterStart && ((!SPAN_LAST_DAY.test(before) && SPAN_START.test(after)) || opensPeriod(before, after))) return 'BASLANGIC';
  if (CLAIM_LABEL.test(before) || (PAYMENT_LABEL.test(before) && namesClaim)) return 'ALACAK';
  return 'BELIRSIZ';
}

/** Notun ardındaki metin ("dahil" sözünden sonrası) bitiş gününün işlemiş faize katıldığını mı anlatıyor? `dayFollows`: gün nottan sonra yazılmış. */
function includesLastDay(rest: string, dayFollows: boolean): boolean {
  const ends = INCLUDED_ENDS.exec(rest);
  if (!ends) return false;
  // Ayraçla kapanan not virgülden öncesinindir; ayraçsız notta virgülden sonrası da okunur: "takip tarihi dahil, sonrası için"
  const own = rest.split(ends.groups?.closed ? /[;,]|\.(?!\d)|\b(?:islemis|birikmis|olup)\b/ : /;|\.(?!\d)|\b(?:islemis|birikmis|olup)\b/)[0];
  return dayFollows || !OTHER_PERIOD.test(own);
}

/** Bitiş gününü faize katan notu o güne işler. Notlar `written`, günlerin yeri ayraçlı notu çıkarılmış metindedir. */
function markIncluded(written: string, days: Array<DescribedDay & { from: number; to: number }>): void {
  const removed = [...written.matchAll(INCLUDED_NOTE)].map((m) => ({ at: m.index!, length: m[0].length }));
  const placeOf = (at: number): number => at - removed.reduce((sum, note) => sum + Math.max(0, Math.min(note.length, at - note.at)), 0);
  const text = written.replace(INCLUDED_NOTE, '');
  const canEnd = ({ role }: DescribedDay): boolean => role !== 'BASLANGIC' && role !== 'ALACAK';
  for (const note of written.matchAll(INCLUDED)) {
    const at = placeOf(note.index!);
    const said = written.slice(Math.max(0, note.index! - LABEL_REACH), note.index!);
    const earlier = days.filter(({ to }) => to <= at);
    const name = LAST_DAY_NAMED.exec(said)?.[0] ?? '';
    const named = name !== '';
    const day = named ? earlier.filter(canEnd).pop() ?? days.filter(({ role }) => role === 'BITIS').pop() : earlier.pop();
    if (!day || !canEnd(day)) continue;
    const between = text.slice(day.to, Math.max(day.to, at - name.length)); // "(başlangıç ve bitiş günleri dahil)": adın kendisi günden başlatan söz değildir
    if (!named && !THIS_DAY_NAMED.test(said) && !DAY_ITSELF.test(between)) continue;
    const rest = written.slice(note.index! + note[0].length, note.index! + note[0].length + LABEL_REACH);
    if (!includesLastDay(rest, day.from >= at)) continue;
    if (!FROM_THAT_DAY.test(between) && (!SENTENCE_END.test(between) || (named && NOTE_ALONE.test(rest)))) day.included = true;
  }
}

/**
 * Açıklamadaki bütün açık günler, yazılış sırasıyla. `recorded`: yılı yazılmamış gün ("1 Kasım'dan") kayıttaki günün yılıyla okunur.
 */
/// <remarks>Çağrıldığı yerler: recorded-interest-period.ts → assertDescribedPeriodMatches(), describeWithInterestPeriod().</remarks>
export function describedDays(description: string, recorded: readonly string[]): DescribedDay[] {
  const written = ordinary(fold(description));
  const text = written.replace(INCLUDED_NOTE, '');
  const found = [...text.matchAll(WRITTEN_DAY)].map((m) => {
    const g = m.groups!;
    const name = g.n3 ?? g.n4;
    const year = g.y1 ?? g.y2?.replace(/\D/g, '') ?? g.y3?.replace(/\D/g, '');
    const month = g.m1 ?? g.m2 ?? g.m5 ?? g.m7 ?? (name && String(SHORT.indexOf(name.slice(0, 3)) + 1));
    return { year: year && (year.length === 2 ? `20${year}` : year), month: month?.padStart(2, '0'), day: (g.d1 ?? g.d2 ?? g.d3 ?? g.d4 ?? g.d5 ?? g.d6 ?? g.d7).padStart(2, '0'), from: m.index!, to: m.index! + m[0].length };
  });
  const days: Array<DescribedDay & { from: number; to: number }> = [];
  const namesClaim = CLAIM.test(text);
  let [plural, laterStart] = [false, false];
  // Sondan başa: aralığın ve listenin ilk günü, sonrakinin yılına ve rolüne bağlıdır
  for (let i = found.length - 1; i >= 0; i -= 1) {
    const [{ day, from, to }, next, nextDay] = [found[i], found[i + 1], days[0]];
    const [before, after] = [text.slice(Math.max(0, from - LABEL_REACH), from), text.slice(to, to + AFTER_REACH)];
    const link = next ? text.slice(to, next.from) : '';
    const linked = next !== undefined && RANGE_LINK.test(link);
    const month = found[i].month ?? nextDay?.iso.slice(5, 7);
    if (!month) continue;
    const monthDay = `${month}-${day}`;
    const nextYear = linked ? Number(nextDay.iso.slice(0, 4)) - (monthDay > nextDay.iso.slice(5) ? 1 : 0) : undefined;
    const year = found[i].year ?? nextYear ?? (recorded.find((iso) => iso.slice(5) === monthDay) ?? recorded[0]).slice(0, 4);
    const iso = `${year}-${month}-${day}`;
    const afterNext = next ? text.slice(next.to, next.to + AFTER_REACH) : '';
    const between = linked && (/^ ?[-/]/.test(link) || /^\)?(?: takip| icra takip)?(?: tarihi| tarihleri| gunu| gunleri)? aras/.test(afterNext));
    // "01.10.2026 ve 05.10.2026 tarihli faturaların": liste ancak belge adı çoğulsa önceki günleri de kapsar
    plural = nextDay?.role === 'ALACAK' && (linked || link === ', ') && (plural || DOCUMENTS.test(afterNext));
    const place = { iso, from, to };
    // Son günü kayıttaki bitişle aynı olan dönemin faizin mi alacağın mı dönemi olduğu ancak "… dönemine ait" ya da "kira dönemi" sözüyle bellidir
    if (between && nextDay.role === 'ALACAK' && recorded.length === 2 && nextDay.iso === recorded[1] && /^(?: tarihleri)?(?: aras[a-z]+)? donem[a-z]*\b(?! ait)/.test(afterNext)) nextDay.role = 'BELIRSIZ';
    if (plural || (between && nextDay.role === 'ALACAK' && !DOCUMENT.test(afterNext))) days.unshift({ ...place, role: 'ALACAK' });
    else if (between && nextDay.role !== 'ALACAK' && nextDay.role !== 'BASLANGIC') {
      Object.assign(nextDay, { role: 'BITIS', range: i });
      days.unshift({ ...place, role: 'BASLANGIC', range: i });
    } else {
      const sameDocument = nextDay?.role === 'ALACAK' && DOCUMENT_DAY.test(link);
      const since = sameDocument ? null : FROM_DAY.exec(after);
      const ends = since !== null && endsInterest(text.slice(0, from), after.slice(since[0].length));
      const role = sameDocument ? 'ALACAK' : ends ? 'BITIS' : roleAlone(before, after, laterStart, namesClaim);
      days.unshift({ ...place, role, ...(ends && (since[1] || FILING_NAMED.test(before)) ? { filing: true } : {}), label: (CLAIM_LABEL.exec(before) ?? PAYMENT_LABEL.exec(before))?.[0] });
    }
    laterStart ||= days[0].role === 'BASLANGIC';
  }
  applyReferences(text, days, CLAIM);
  markIncluded(written, days);
  return days;
}
