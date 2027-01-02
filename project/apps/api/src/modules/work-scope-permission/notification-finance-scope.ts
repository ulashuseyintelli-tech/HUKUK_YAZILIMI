import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { notIntern } from '../lawyer/not-intern';

/**
 * Soru 17 (B) — bildirim kaydında müvekkil mali izni. Müvekkili izinli bildirim bu kuralla daralmaz; izinsiz müvekkilde:
 * - içeriği yalnız sabit şablondan gelen, para taşımayan türler (`NON_FINANCE`) olduğu gibi kalır;
 * - metnini kullanıcının yazdığı türlerde (`FREE_TEXT`) kaydın kendisi (tarih, tür, durum) kalır, konu ve gövde verilmez;
 * - geri kalan HER tür (masraf isteği, gerçekleşen masraf, hatırlatma, ödeme, ekstre, onay, mali bildirim ve buraya yazılmamış yeni tür)
 *   hiç dönmez: varlığı da mali bilgidir.
 */
export const NON_FINANCE_NOTIFICATION_TYPES = [
  'TEBRIK', 'POA_EXPIRY', 'ADRES_TALEP', 'CLIENT_INFO', 'DOCUMENT_REQUEST', 'INTAKE_LINK', 'DOSYA_DURUMU', 'TEST',
] as const;
export const FREE_TEXT_NOTIFICATION_TYPES = ['GENEL_BILGILENDIRME', 'RAPOR', 'DIGER', 'BULK_EMAIL'] as const;
const LISTED = [...NON_FINANCE_NOTIFICATION_TYPES, ...FREE_TEXT_NOTIFICATION_TYPES];

/** `ids` = `financeClientIds` sonucu. */
export function notificationFinanceWhere(ids: string[]): Prisma.ClientNotificationWhereInput {
  return { OR: [{ type: { in: LISTED } }, { clientId: { in: ids } }] };
}

/** Yeniden gönderim: tür ve şablon mali değilse izinsiz müvekkilde de serbesttir. */
export const isFinanceNotification = (...codes: string[]): boolean => codes.some((code) => !(LISTED as readonly string[]).includes(code));

/**
 * S34 (A) — kendi onay yolu olan mali iletiler (gerçekleşen masraf, ödeme alındı): tek müvekkilli dosyada da yalnız dosyanın sorumlu
 * avukatının onayıyla (`HeldClientMessageService`) çıkar. Hazırlayan, kuyruğu işleyen ve yeniden gönderen yollar bunları göndermez.
 */
export const LAWYER_APPROVED_MESSAGE_TYPES = ['MASRAF_GERCEKLESEN', 'PAYMENT_INFO'] as const;
const LAWYER_APPROVED_CODES: readonly string[] = [...LAWYER_APPROVED_MESSAGE_TYPES, 'EXPENSE_ACTUAL_POSTED', 'PAYMENT_RECEIVED', 'PARTIAL_PAYMENT_BALANCE'];
/** Tür, şablon kodu ya da şablon kategorisi. Callers: NotificationDispatcherService (dispatch, resendForActor, dispatchQueuedIntent, drainQueuedNotifications). */
export const isLawyerApprovedMessage = (...codes: (string | null | undefined)[]): boolean => codes.some((code) => !!code && LAWYER_APPROVED_CODES.includes(code));

/**
 * S34 (A) — müvekkil onayı iletisi (talep ve sonuç): avukatın kendi gönderdiği hemen gider, avukat olmayanınki hazırlanır ve dosyanın sorumlu
 * avukatının onayını bekler. Yukarıdaki listede değildir: bekleyen satırı türünden değil `metadata.manualSendOnly` işaretinden tanınır.
 */
export const CLIENT_APPROVAL_MESSAGE_TYPE = 'CLIENT_APPROVAL';
/** Müvekkilden karar isteyen ileti; yalnız talep hâlâ "gönderildi" durumundaysa anlamlıdır. */
export const APPROVAL_REQUEST_TEMPLATE = 'APPROVAL_REQUEST';
/** O iletinin tekil anahtarı (`NotificationDispatcherService.buildDedupeKey` ile aynı biçim). Caller: ClientApprovalService (kapanan talebin iletisini geri çekme). */
export const approvalRequestMessageKey = (requestId: string): string => `${APPROVAL_REQUEST_TEMPLATE}:ClientApprovalRequest:${requestId}:1`;
/** Caller: NotificationDispatcherService.dispatch */
export const isClientApprovalMessage = (...codes: string[]): boolean => codes.some((code) => [CLIENT_APPROVAL_MESSAGE_TYPE, 'APPROVAL_REQUEST', 'APPROVAL_RESULT'].includes(code));

/**
 * Etkin hesap ve etkin avukat kartı; stajyer avukat sayılmaz (`notIntern`: görevli avukatla aynı kural).
 * Callers: assertFinanceMessageLawyer; assertFinanceTextLawyer; NotificationDispatcherService.dispatch (müvekkil onayı iletisi).
 * ExpenseSendApprovalService.assertDecision; hasDisclosureLawyerApproval (mali bildirim onayları).
 */
export async function isFinanceMessageLawyer(db: Pick<Prisma.TransactionClient, 'user'>, tenantId: string, userId: string): Promise<boolean> {
  return !!(await db.user.findFirst({ where: { id: userId, tenantId, isActive: true, lawyer: { tenantId, isActive: true, ...notIntern } }, select: { id: true } }));
}

/**
 * S34 (A) — elle yazılıp gönderilen mali iletinin onayı, gönderenin avukat olmasıdır: etkin hesap ve etkin avukat kartı ister.
 * Callers: ClientNotificationService.sendEmailForActor / sendSmsForActor; NotificationDispatcherService.resendForActor; ExpenseSendApprovalService.assertDecision (masraf gönderimi ve hatırlatması).
 */
export async function assertFinanceMessageLawyer(db: Pick<Prisma.TransactionClient, 'user'>, tenantId: string, userId: string, reason = 'Mali ileti avukat onayı olmadan gönderilmez.'): Promise<void> {
  if (await isFinanceMessageLawyer(db, tenantId, userId)) return;
  throw new ForbiddenException({ code: 'FINANCE_MESSAGE_LAWYER_REQUIRED', message: `${reason} İletiyi büronun avukatı göndermelidir.` });
}

/** Sayının ardında para olmayan birim: bunlarla yazılan sayı tutar sayılmaz. */
export const NOT_MONEY_UNIT = String.raw`(?!\s*(?:sayili|no|nolu|numara|adet|sayfa|kisi|kez|defa|tane|yil|gun|m2|metre|km|esas|karar|e\.|k\.|tesekkur))`;
const NUMBER_WORD = String.raw`(?<![a-z])(?:bir|iki|uc|dort|bes|alti|yedi|sekiz|dokuz|on|yirmi|otuz|kirk|elli|altmis|yetmis|seksen|doksan|yuz|bin|bucuk)`;
/** Paranın el değiştirdiğini anlatan eylemler; tek başına değil, hesap / alacak / sayı yanında aranır. */
const TRANSFER = String.raw`(?:yat(?:t|ir|iy|ac|mis)|gonder|aktar|ulas|gec(?:ti|ec|iyor|mis|ir)|gel(?:di|ec|iyor|mis)|al(?:dik|di|indi|iyoruz)|kes(?:ti|il)|cek(?:ti|il))`;
const ACCOUNT = String.raw`(?<!(?:portal|kullanici|uyelik|uye|posta|giris)\s)hesab[a-z]*(?:a|dan)(?![a-z])`;

/** Tutar biçimleri: para birimli (ekli) sayı, kuruşlu sayı, binlik ayraçlı sayı, sözcükle yazılmış bin / milyon, aktarım eylemli büyük sayı. */
const MONEY_AMOUNT = new RegExp([
  String.raw`\d[.,]*\s*(?:tl|t\.\s?l|try|usd|eur|gbp|chf|lira|dolar|avro|sterlin|kurus)`, String.raw`\d\s*[₺$€£]`, String.raw`[₺$€£]\s*\d`, '[₺€£]',
  String.raw`(?<![\d.,])\d{1,3}(?:\.?\d{3})*,\d{2}(?!\d)`,
  String.raw`(?<![\d.,/:-])(?<!(?<![a-z])(?:no|numarasi|sayisi|sicil|parsel|ada)\s?:?\s?)\d{1,3}(?:\.\d{3})+(?![\d/]|[.,]\d)${NOT_MONEY_UNIT}`,
  String.raw`(?:${NUMBER_WORD}|\d)\s*bin(?:i|e|den|in|lik|er)?(?![a-z])${NOT_MONEY_UNIT}`,
  String.raw`(?<![a-z])mily(?:on|ar)(?!larca)`,
  String.raw`${NUMBER_WORD}\s*dolar`,
  String.raw`(?<![\d.,/:-])(?!(?:19|20)\d\d(?!\d))\d{4,}${NOT_MONEY_UNIT}\s+(?:\S+\s+){0,2}${TRANSFER}`,
].join('|'));

/** Sözcük başları (Türkçe harfsiz). `borçlu`, yer adları (Borçka, Ödemiş), `yatırım` ve "süre dolar" eylemi mali değildir. */
const MONEY_WORD = new RegExp([
  String.raw`(?<![a-z])(?:tahsil|ode(?:me|n|d|y|r|s|t)|oduyo|odemis(?=ti|siniz|tir|iz(?![a-z])|ler(?![a-z]))|borc(?!lu|ka)|bakiye|masraf|avans|ekstre|faiz|iban(?![a-z])|mahsu[pb]|makbuz|dekont|havale|virman|eft(?![a-z])|kdv(?![a-z])|harc|ucret|fatura|taksit|teminat|tutar(?!li)|yatir(?!im)|pesinat|kapora|hakedis|naki[td]|nakd[ei]|komisyon(?!u|\s+(?:karar|baskan|uye))|lira|avro|euro|sterlin|kurus|(?:tl|usd|eur|gbp)(?![a-z])|dolar(?=[a-z])(?!sa|ken|mis|di|ak)|dolar\s+(?:kur|cins|hesa|olarak|bazin|uzerin|karsilig)|para(?:sal|yi|ya|yla|si[a-z]*|n(?:i|in|iz[a-z]*)|m(?:i|iz[a-z]*)?|dan|da|lar[a-z]*|lik|li|siz)?(?![a-z]))`,
  String.raw`borclu(?:lar)?\s+(?:\S+\s+){0,3}odemis\s*(?:[.,;!?]|$)`,
  String.raw`(?<![a-z])(?:banka(?:niz)?|dosya)\s+hesa[bp]|(?<![a-z])hesap\s+ozet`,
  String.raw`(?<![a-z])${ACCOUNT}\s+(?:\S+\s+){0,3}${TRANSFER}`, String.raw`(?<![a-z])${TRANSFER}[a-z]*\s+(?:\S+\s+){0,2}${ACCOUNT}`,
  String.raw`(?<![a-z])alaca[gk](?!li)[a-z]*\s+(?:\S+\s+)?(?:yari|tamam|kism|kalan|bolum)`,
  String.raw`(?<![a-z])alacag[a-z]*\s+${TRANSFER}`, String.raw`(?<![a-z])alacag(?:iniz|imiz|i)(?:i|in|dan)\s+(?:\S+\s+){0,2}${TRANSFER}`,
].join('|'));

/** Biçim etiketi, kaçış dizisi, görünmez karakter ve Türkçe harf farkı aramayı atlatmasın. */
export const plainText = (text: string): string => text
  .replace(/&#(x[0-9a-f]+|\d+);/gi, (all, code: string) => { const point = Number(/^x/i.test(code) ? `0${code}` : code); return point <= 0x10ffff ? String.fromCodePoint(point) : all; })
  .replace(/&nbsp;/gi, ' ').replace(/&([a-z])(?:uml|cedil|circ|breve|dot);/gi, '$1')
  .normalize('NFKD').replace(/[\u0300-\u036f\u00ad\u200b-\u200d\u2060\ufeff]/g, '')
  .replace(/ı/g, 'i').toLowerCase();

/** Biçim değerindeki sayılar. Bütün tekrarlar üst sınırlıdır: uzun rakam ya da boşluk dizisi süreyi büyütmez. */
const GAP = String.raw`\s{0,9}`;
const STYLE_NUMBER = String.raw`(?:\d{1,6}(?:\.\d{1,8})?|\.\d{1,8})`;
const COLOR_NUMBER = String.raw`\d{1,3}(?:\.\d{1,8})?`;
const CURVE_NUMBER = String.raw`-?(?:\d(?:\.\d{1,8})?|\.\d{1,8})`;
/** Oran ("1.125"); "5.000" gibi binlik yazım oran sayılmaz. */
const RATIO = String.raw`-?(?:\d(?!\.000)(?:\.\d{1,8})?|\.\d{1,8})`;
/** Biçim değerindeki ölçü, renk ve hareket eğrisi. Birimi olmayan sayı yalnız satır yüksekliği, saydamlık, esneklik ve ölçeklemede ölçüdür. */
const LAYOUT_VALUE = new RegExp([
  String.raw`(?:rgba?|hsla?)\(${GAP}${COLOR_NUMBER}(?:deg)?(?:(?:${GAP},${GAP}|\s{1,9})${COLOR_NUMBER}%?){2}(?:${GAP}[,/]${GAP}[\d.]{1,10}%?)?${GAP}\)`,
  String.raw`cubic-bezier\(${GAP}${CURVE_NUMBER}(?:${GAP},${GAP}${CURVE_NUMBER}){3}${GAP}\)`,
  String.raw`(?<![\w-])scale(?:x|y|z|3d)?\(${GAP}${RATIO}(?:${GAP},${GAP}${RATIO}){0,2}${GAP}\)`,
  String.raw`(?<![\w.,])-?${STYLE_NUMBER}(?:px|pt|pc|r?em|ex|ch|cm|mm|in|v[hw]|vmin|vmax|deg|m?s|fr|%)(?![\w%])`,
  String.raw`(?:(?:line-height|opacity|flex-grow|flex-shrink)${GAP}:|/)${GAP}(?:[0-2](?:\.\d{1,20})?|\.\d{1,20})(?=${GAP}(?:[;!"',]|$|\s[a-z]))`,
  String.raw`(?<![\w-])mso-para-`, String.raw`(?<![\w-])mso-element${GAP}:${GAP}para-border-div(?![\w-])`, // Word'ün paragraf ölçüsü ve kenarlıklı paragrafı
  String.raw`(?<![\w-])(?<!\d\s{0,9})euro(?:stile|\s{1,3}sans)(?![\w-])`, // yazı tipi adı
].join('|'), 'gi');

/** Sınıf adı olarak yaygın, para sözcüğüne benzeyen kısaltmalar ("top-left", "paragraph"). */
const LAYOUT_CLASS = new Set(['tl', 'para']);
/** Sınıf adlarının yaygın parçaları. Türkçe sözcük ya da sayı olarak okunabilen parça ("on", "bin", "alt") bilerek yoktur. */
const CLASS_PART = String.raw`(?:left|right|top|bottom|center|middle|start|end|row|col|column|cell|grid|table|tbody|td|tr|th|bl|br|tl|head|header|foot|footer|body|main|content|container|wrapper|wrap|inner|outer|box|block|inline|flex|item|list|card|panel|section|title|subtitle|heading|text|font|bold|italic|small|large|medium|normal|lead|intro|first|last|odd|even|dark|light|white|black|gray|grey|blue|red|green|yellow|primary|secondary|muted|border|rounded|shadow|bg|btn|button|link|icon|img|image|logo|spacer|gutter|hidden|mobile|desktop|full|half|auto|fluid|responsive|align|corner|paragraph|para|default|leading|tracking|mso(?:normal|normaltable|tablegrid|listparagraph|plaintext|title|nospacing|header|footer)|[whpm]|[pm][xytblr]|xs|sm|md|lg|xl|\dxl)`;
const CLASS_NAME = new RegExp(String.raw`^${CLASS_PART}\d{0,2}(?:[-_](?:${CLASS_PART}|\d{1,3}))*$`, 'i');

/**
 * Sınıf değeri yalnız tanınan sınıf adlarından oluşuyorsa `tl` ile `para` çıkarılır. Yanında tek başına sayı, yüz ve üstü sayıyla biten ad
 * ya da tanınmayan sözcük varsa değer olduğu gibi kalır ve mali sayılır ("750 tl", "para geldi"): kuşkuda avukat onayı istenir.
 */
const withoutLayoutClass = (value: string): string => {
  const names = value.split(/\s+/).filter(Boolean);
  const isLayout = names.every((name, i) => CLASS_NAME.test(name) && !(LAYOUT_CLASS.has(names[i + 1]) && /\d{3}$/.test(name)));
  return isLayout ? names.filter((name) => !LAYOUT_CLASS.has(name)).join(' ') : value;
};

/** Saat, tarih ve esas numarası: ardından gelen sınıf adı onları tutara çevirmez ("14:30 <span class="tl">"). */
const NOT_AMOUNT_END = /(?:^|[^\d.,:/])(?:(?:[01]?\d|2[0-3]):[0-5]\d|\d{1,2}[./]\d{1,2}[./](?:19|20)\d\d|(?:19|20)\d\d\/\d{1,6})$/;
/** `at` konumundan önceki yazı tutar olabilecek bir sayıyla mı bitiyor? Yalnız sondaki boşluk ve kısa bir parça okunur. */
const endsWithAmount = (text: string, at: number): boolean => {
  let end = at;
  while (end > 0 && /\s/.test(text[end - 1])) end--;
  const tail = text.slice(Math.max(0, end - 20), end);
  return /\d$/.test(tail) && !NOT_AMOUNT_END.test(tail);
};

/**
 * Etiketin `style` ve `class` değerinden yalnız biçim parçaları ("16,24", "0.875rem", "tl") çıkarılır; kalan yazı taranır. Değerin tamamı
 * atılsaydı biçim gibi yazılmış tutar, metni etiketiyle gösteren portalda avukat denetiminden geçerdi.
 */
const withoutLayout = (text: string): string =>
  text.replace(/<[a-z][^<>]*>/gi, (tag, at: number) => tag.replace(/(\s(?:style|class)\s*=\s*)("[^"]*"|'[^']*')/gi, (_all, name: string, quoted: string) => {
    const value = quoted.slice(1, -1);
    if (/style/i.test(name)) return `${name}"${value.replace(LAYOUT_VALUE, ' ')}"`;
    return endsWithAmount(text, at) ? `${name} ${value}` : `${name}"${withoutLayoutClass(value)}"`; // "500 <x class="tl">" tutardır
  }));

/** `<` ile onu izleyen ilk `>` arasını `gap` ile değiştirir. Tek geçişte tarar: kapanmamış çok sayıda `<` süreyi büyütmez. */
export const withoutTags = (text: string, gap: string): string => {
  const parts: string[] = [];
  let from = 0;
  for (;;) {
    const open = text.indexOf('<', from);
    const close = open < 0 ? -1 : text.indexOf('>', open);
    if (close < 0) return [...parts, text.slice(from)].join(gap);
    parts.push(text.slice(from, open));
    from = close + 1;
  }
};

/**
 * S34 (A) — türü mali olmayan iletinin metni para ya da mali işlem anlatıyor mu? Sözcük ve tutar biçimi arar; kuşkulu metni mali sayar.
 * Bu sözcükler ve biçimler geçmeden kurulmuş dolaylı anlatımı ("beklediğiniz sonuç bugün geldi" gibi) tanımaz.
 */
export const describesFinance = (...texts: (string | null | undefined)[]): boolean =>
  texts.some((text) => !!text && [
    withoutTags(text, ''), withoutTags(text, ' '), // etiket sözcüğü bölebilir ya da iki sözcüğü ayırabilir
    withoutLayout(text).replace(/[<>]/g, ' '), // portal iletisi düz metindir: ayraç içini müvekkil okur
  ].some((variant) => {
    const plain = plainText(variant);
    return MONEY_AMOUNT.test(plain) || MONEY_WORD.test(plain);
  }));

/**
 * Serbest metinli ileti: metni mali ise gönderen avukat olmalıdır.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ClientNotificationService.sendEmailForActor / sendSmsForActor / sendBulkEmailForActor (müvekkil alıcılar)
 * - NotificationDispatcherService.dispatch (mali olmayan türde şablonun metni) / resendForActor (şablon ve çağıranın yazdığı alan değerleri)
 * - PortalService.sendMessageFromOffice / reviewDocument (müvekkile görünen ret gerekçesi)
 * - GreetingService.upsertSpecialDay / sendGreeting
 * - ClientInfoRequestService (elle yazılan konu ve metin)
 * </remarks>
 */
export async function assertFinanceTextLawyer(db: Pick<Prisma.TransactionClient, 'user'>, tenantId: string, userId: string, ...texts: (string | null | undefined)[]): Promise<void> {
  if (describesFinance(...texts)) await assertFinanceMessageLawyer(db, tenantId, userId, 'İletinin konusu ya da metni para ya da mali işlem anlatıyor; avukat onayı olmadan gönderilmez.');
}

/** Konu, gövde ve hata metni bu kişiye verilebilir mi? */
export const isNotificationTextVisible = (ids: string[], row: { type: string; clientId: string }): boolean =>
  ids.includes(row.clientId) || (NON_FINANCE_NOTIFICATION_TYPES as readonly string[]).includes(row.type);

const inList = (column: Prisma.Sql, values: readonly string[]) => values.length ? Prisma.sql`${column} IN (${Prisma.join([...values])})` : Prisma.sql`FALSE`;

/** Ham sorgu karşılığı (`n` = "ClientNotification"): satır görünür mü, metni görünür mü. */
export function notificationFinanceSql(ids: string[]): { row: Prisma.Sql; text: Prisma.Sql } {
  const own = inList(Prisma.sql`n."clientId"`, ids);
  return {
    row: Prisma.sql`(${inList(Prisma.sql`n."type"`, LISTED)} OR ${own})`,
    text: Prisma.sql`(${inList(Prisma.sql`n."type"`, NON_FINANCE_NOTIFICATION_TYPES)} OR ${own})`,
  };
}
