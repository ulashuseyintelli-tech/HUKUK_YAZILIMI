import type { Prisma } from "@prisma/client";
import { assertClientFinanceVisible, CLIENT_FINANCE_HIDDEN_NOTICE, financeClientIds } from "./client-finance-scope";
import { describesFinance, NOT_MONEY_UNIT, plainText, withoutTags } from "./notification-finance-scope";

/**
 * S40-A — portalın BÜRO yüzeyinde mali metin müvekkilin mali iznine bağlıdır (soru 17-B ile aynı izin: kişi × müvekkil).
 *
 * Yazışma ve belge listesi dosya göreviyle açılır (`portal/portal-office-scope.ts`); görev mali izin yerine geçmez. Metni para ya da mali işlem
 * anlatan satır, o müvekkile izni olmayan kişiye gövdesiz döner: kaydın kendisi (gönderen, tarih, okundu) kalır, metin yerine genel
 * açıklama gelir ve satır `contentHidden` işareti taşır. İzinli kişinin yanıtı bu alanı hiç görmez. Müvekkilin kendi uçları buraya uğramaz.
 *
 * Ölçü kişi × müvekkildir, bildirim kaydındakiyle (`isNotificationTextVisible`) aynıdır: ortak dosyaya bağlı iletide yazışmanın müvekkiline
 * izin yeter, dosyanın öteki müvekkillerinin izni aranmaz. Dosyanın kendi mali ekranları ise bütün müvekkillerin iznini ister.
 *
 * Metnin mali olup olmadığına `describesFinance` karar verir; yalnız burada eklenen iki ölçü vardır: noktalı kuruş ya da "kalan / kaldı / alacak"
 * yanında çıplak sayı (`PORTAL_AMOUNT`) ve bitişik ya da alt çizgiyle yazılmış belge adı (`describesDocumentFinance`). Ortak ölçü değişmez:
 * o, iletiyi avukat onayına bağlar; burada ise yalnız izinsiz kişinin gördüğü metin gizlenir. Telefon, kimlik, barkod, dosya / oda numarası
 * yalnız bu iki ölçüde sayı olmaktan çıkar; ortak ölçünün mali saydığı metin yine gizlenir.
 */
type Hidden = { contentHidden?: true };

/** Sözcük ile sayı arasında boşluk, iki nokta, eşittir, tire ve ayraç bulunabilir ("Kalan: 45000", "Kalan (45000)"). Tire sınıfın sonundadır. */
const JOINT = String.raw`\s:=()\[\]\u2012-\u2015\u2212-`;
/** Aradaki sözcük. Ayırıcıyla ortak karakteri yalnız iç tiredir ve sayısı sınırlıdır: uzun girdide süre büyümez. */
const WORD = String.raw`[^.!?${JOINT}]+(?:-[^.!?${JOINT}]+){0,2}`;
const GAP = `[${JOINT}]+`;
const TAIL = String.raw`(?:[.,]\d)?(?![\d/:-]|[.,]\d)${NOT_MONEY_UNIT}(?!\s*(?:klasor|koli|kutu|evrak|belge|dosya(?!\s+alaca)|ada|parsel)(?![a-z]))`;
/** Yıla benzeyen sayı ("Kalan 2000"). Tutar mı yıl mı olduğu belirsizse gizlenir; "2025'ten", "Mayıs 2025", "2025 yılı", "2025 tarihli", "2025 kalan evrak" yıldır. */
const YEAR_LIKE = String.raw`(?<!(?:ocak|subat|mart|nisan|mayis|haziran|temmuz|agustos|eylul|ekim|kasim|aralik|durusma)\s)(?:19|20)\d\d(?!['\u2019][dt][ae]|\s*(?:dosya|evrak|belge)l[ae]r|\s+tarihli|\s+kalan\s+(?:evrak|belge|dosya(?!\s+alaca)|is(?:ler[a-z]*)?(?![a-z])))${TAIL}`;
/** Yıl, tarih, esas numarası ya da birimli sayının parçası olmayan, sıfırla başlamayan, en az üç haneli çıplak sayı; tek haneli kuruş ("777.4") ve boşluklu binlik ("45 000") olabilir. */
const NUMBER = String.raw`(?:(?!0|(?:19|20)\d\d(?!\d))\d{3,}|[1-9]\d{0,2}(?:\s\d{3}){1,3}(?!\s\d{3}(?!\d)))${TAIL}`;
/** Sayıya gelen iyelik / belirtme eki ("45000'i", "45000'im"); "2025'ten", "2026'ya", "2025'in" bu değildir. */
const SUFFIX = String.raw`(?:['\u2018\u2019]?[ys]?[iu](?:m|mi|mu|miz|ni|nu)?(?![a-z]))?`;
/** Yıla benzeyen sayı ile "kalan / kaldı" arasında onu tutar olmaktan çıkarmayan sözcük. */
const FILLER = String.raw`(?:(?:daha|miktar[a-z]*|toplam[a-z]*|sadece|yalniz(?:ca)?|hala|net|tam)${GAP}){0,2}`;
/** "Randevu / evrak alacağım" almak eylemidir, alacak değildir. "Belgede / evraktaki alacağım" ve "dosya alacağım" mali kalır. */
const TAKEN = String.raw`(?<!(?<![a-z])(?:randevu|evrak|belge|dilekce|tebligat|vekaletname|fotokopi)(?:l[ae]r)?(?:imiz|im|m)?(?:y?[iu])?\s{1,3})`;
const CLAIM = String.raw`${TAKEN}alaca[gk](?!li)[a-z]*`;
const REMAINING = String.raw`kalan(?:i(?:m|n|miz|niz|mi|ni)?)?`;
/** "45000 kaldı / kalmış"; "kaldırın" ve kişi çekimi ("305'te kaldım") değildir. */
const LEFT = String.raw`(?:kaldi(?:lar|ysa)?|kalmis(?:lar|ti|tir|sa)?|kaliyor(?:du|mus)?|kalir|kalacak(?:ti|tir|mis)?|kalmakta(?:dir|ydi)?)(?![a-z])`;
/** Süre tutar değildir ("100 saat kaldı"). */
const NOT_DURATION = String.raw`(?!\s*(?:saat|dakika|saniye|hafta|ay(?![a-z])|(?:dk|sn|m)(?![a-z])))`;
const PORTAL_AMOUNT = new RegExp([
  // "777.43"; yıl.ay ("2025.11") ve saat / gün.ay olabilecek iki haneli sayı ("14.30", "12.05") tutar sayılmaz
  String.raw`(?<![\d.,/:-])(?!(?:19|20)\d\d\.(?:0[1-9]|1[0-2])(?!\d))\d{3,}\.\d{2}(?![\d/]|[.,]\d)${NOT_MONEY_UNIT}`,
  // Tire yalnız "kalan / alacak" sözcüğünün hemen ardındaysa ayırıcıdır: "E-12345" belge numarasıdır
  String.raw`(?<![a-z])(?:${REMAINING}|${CLAIM}(?!\s+kisi))(?![a-z])(?:[${JOINT}]*|${GAP}(?:${WORD}${GAP}){1,2})(?<![\d.,/]|\d[:-]|(?<!(?:kalan|alaca[gk])[a-z]{0,9})[a-z]-)${NUMBER}`,
  String.raw`(?<![\d.,/:-])${NUMBER}${SUFFIX}${GAP}(?:${WORD}${GAP})?(?<![a-z])(?:${REMAINING}|${CLAIM})(?![a-z])`,
  String.raw`(?<![\d.,/:-])${NUMBER}${NOT_DURATION}${SUFFIX}${GAP}(?:${WORD}${GAP})?(?<![a-z])${LEFT}`,
  String.raw`(?<![a-z])${LEFT}${GAP}${NUMBER}${NOT_DURATION}`,
  // Yıla benzeyen sayı yalnız sözcüğe bitişikse ya da arada "daha / miktar" gibi bir sözcük varsa tutar sayılır: "2026 başında kalan işler" açık kalır
  String.raw`(?<![a-z])(?:${REMAINING}|${CLAIM}(?!\s+kisi)|${LEFT})(?![a-z])[${JOINT}]*${FILLER}${YEAR_LIKE}`,
  String.raw`(?<![\d.,/:-])${YEAR_LIKE}${SUFFIX}${GAP}${FILLER}(?:${REMAINING}|alacag[a-z]*|${LEFT})(?![a-z])`,
].join("|"));

/** Numaranın yerine geçen tek hane: tutar sayılmaz, ama ardında "bin" ya da para birimi varsa ("Dosya_250_bin") ortak ölçü onu yine tanır. */
const MASK = "1";
/** Tutar olamayacak numaralar: telefon, 11 haneli kimlik no, 13 haneli barkod ve önünde ne olduğu yazan numara ("esas no 12345", "oda 305"). */
const PHONE = String.raw`(?<![\d.,/])(?:(?:(?:\+\s?|00)90|0)[\s.()-]{0,3}[2-58]\d\d[\s.()-]{0,3}\d{3}[\s.-]?\d{2}[\s.-]?\d{2}|[2-58]\d\d[\s.)-]{1,2}\d{3}[\s.-]\d{2}[\s.-]\d{2})(?!\d)`;
const REFERENCE = [
  PHONE,
  String.raw`(?<![\d.,/])[1-9]\d{10}(?:\d\d)?(?!\d|[.,]\d)`,
  String.raw`(?<![a-z])(?:no|numara[a-z]{0,6}|esas|oda|barkod[a-z]{0,6})[\s:]{0,3}\d+(?:[/-]\d+)*`,
  // Yalın "dosya 12345": "Dosya 45000 alacak görünüyor", "Dosya 45000 kaldı" ve "Kalan dosya 45000" mali kalır
  String.raw`(?<![a-z])(?<!kalan\s)dosya[\s:]{1,3}\d+(?![\d/-]|\s+alaca(?!k\s+dava)|${SUFFIX}${GAP}${FILLER}(?:${LEFT}|kalan(?![a-z]|\s+(?:evrak|belge|dosya|is(?![a-z])|isler))))`,
  // Taşınmaz ve salon numarası kısadır: "Daire 45000 kaldı" mali kalır
  String.raw`(?<![a-z])(?<!kalan\s)(?:(?:ada|parsel)[\s:]{1,3}\d{1,5}|(?:salon|daire)[\s:]{1,3}\d{1,3})(?!\d|[.,]\d|\s+alaca(?!k\s+dava))`,
];
const MESSAGE_REFERENCE = new RegExp(REFERENCE.join("|"), "g");
/** Belge adında dava / dilekçe sözcüğünün ardındaki ve barkod sözcüğünün önündeki sayı da numaradır; iletide bunlar tutar olabilir. */
const NAME_REFERENCE = new RegExp([...REFERENCE, String.raw`(?<![a-z])(?:dava|dilekce)[a-z]{0,6}[\s-]{1,3}\d+`, String.raw`(?<!\d)\d+(?=\s(?:gonderi\s)?barkod)`].join("|"), "g");
/** Adın özgün yazımında aranır: tarih (ve saat) damgası, "2025-1234" esas numarası. */
const NAME_STAMP = /(?<!\d)(?:19|20)\d\d(?:([-_.]?)(?:0[1-9]|1[0-2])\1(?:0[1-9]|[12]\d|3[01])(?:[-_ ]?(?:[01]\d|2[0-3])[0-5]\d[0-5]\d)?|-\d{1,6})(?!\d)/g;

/** Araç plakası ("34 ABC 123"). Özgün yazımda aranır; tümü büyük harfli metinde sözcükten ayırt edilemez, sayı açık kalıp gizlenir. */
const PLATE = /(?<![\p{L}\d.,])(?:0[1-9]|[1-7]\d|8[01])[\s_-]?(?!(?:AY|VE|DE|DA|EK|YIL|TAM|NET|SON|VAR|TEK|TL|TRY|USD|EUR|GBP|CHF)(?![A-Z]))(?:[A-PR-VYZ][\s_-]?\d{4,5}|[A-PR-VYZ]{2}[\s_-]?\d{3,4}|[A-PR-VYZ]{3}[\s_-]?\d{2,3})(?![\p{L}\d]|[.,]\d)/gu;
const withoutPlate = (text: string): string => (/\p{Ll}/u.test(text) ? text.replace(PLATE, MASK) : text);

const hasPortalAmount = (text: string, reference: RegExp): boolean =>
  [withoutTags(text, ""), text].some((variant) => PORTAL_AMOUNT.test(plainText(withoutPlate(variant)).replace(reference, MASK)));

const describesPortalFinance = (text: string | null): boolean => !!text && (describesFinance(text) || hasPortalAmount(text, MESSAGE_REFERENCE));

/** Belge adında sözcük bitişik de yazılır ("garantidekont"); bu kökler sözcük başı aranmadan tanınır. */
const JOINED_NAME = /dekont|makbuz|ekstre|tahsilat|bakiye|havale|hesap\s*(?:ozet|hareket|dokum)/;

/** "Hesap_Ozeti", "HesapOzeti", "EFTDekontu", "Dekont777" → ayrı sözcükler. */
const spacedName = (name: string): string => name.normalize("NFC")
  .replace(/[_.\-]+/g, " ")
  .replace(/(\p{Ll})(?=\p{Lu})|(\p{Lu})(?=\p{Lu}\p{Ll})|(\p{L})(?=\d)/gu, "$& ");

const describesName = (name: string): boolean => {
  const unstamped = name.replace(NAME_STAMP, MASK);
  const spaced = plainText(spacedName(withoutPlate(unstamped))).replace(NAME_REFERENCE, MASK);
  return describesFinance(name, spaced) || JOINED_NAME.test(spaced) || PORTAL_AMOUNT.test(spaced) || hasPortalAmount(unstamped, NAME_REFERENCE);
};

/** Başlık da ad gibi okunur: yükleyen başlık yazmazsa başlık dosya adıdır (`PortalController.uploadDocument`). */
const describesDocumentFinance = (doc: { title: string; description: string | null; fileName: string }): boolean =>
  describesPortalFinance(doc.description) || describesName(doc.title) || describesName(doc.fileName);

/** İzin yalnız mali metin varsa sorulur; sonuç: verilen müvekkillerden mali bilgisi gizlenecekler. */
async function hiddenClients(db: Prisma.TransactionClient, tenantId: string, userId: string, financeOwners: string[]): Promise<Set<string>> {
  if (!financeOwners.length) return new Set();
  const visible = await financeClientIds(db, tenantId, userId);
  return new Set(financeOwners.filter((clientId) => !visible.includes(clientId)));
}

/**
 * <remarks>
 * Çağrıldığı yerler:
 * - PortalService.getClientMessages (yazışma)
 * - PortalService.getClientsWithMessages (son mesaj önizlemesi)
 * </remarks>
 */
export async function hidePortalMessageFinance<T extends { content: string }>(
  db: Prisma.TransactionClient, tenantId: string, userId: string, clientId: string, messages: T[],
): Promise<(T & Hidden)[]> {
  const finance = new Set(messages.filter((row) => describesPortalFinance(row.content)));
  const hidden = await hiddenClients(db, tenantId, userId, finance.size ? [clientId] : []);
  if (!hidden.size) return messages;
  return messages.map((row) => (finance.has(row) ? { ...row, content: CLIENT_FINANCE_HIDDEN_NOTICE, contentHidden: true as const } : row));
}

/**
 * Metni bu kişiden gizlenen ileti açılmış sayılmaz: okundu kaydı yazılmadan reddedilir. Gizlilik listede zaten göründüğü için ret yeni bilgi vermez.
 *
 * <remarks>Çağrıldığı yerler: PortalService.markReceivedMessageAsRead (yalnız büro okuru)</remarks>
 */
export async function assertPortalMessageFinanceVisible(
  db: Prisma.TransactionClient, tenantId: string, userId: string, clientId: string, content: string,
): Promise<void> {
  if (describesPortalFinance(content)) await assertClientFinanceVisible(db, tenantId, userId, { clientIds: [clientId] });
}

/** Ekranın belgeyi hangi yolla açacağını seçtiği uzantı; listede olmayan uzantı dosya adının parçası sayılır ve yazılmaz. */
const KNOWN_EXTENSION = /\.(?:pdf|png|jpe?g|docx?)$/i;

/**
 * Başlık, açıklama ya da dosya adından biri mali ise üçü de gizlenir: biri gizlenip öteki kalsaydı belgenin konusu yine okunurdu.
 *
 * <remarks>Çağrıldığı yerler: PortalService.getPendingDocuments, listAdvanceEvidence (yalnız başlıkla)</remarks>
 */
export async function hidePortalDocumentFinance<T extends { clientId: string; title: string; description: string | null; fileName: string }>(
  db: Prisma.TransactionClient, tenantId: string, userId: string, documents: T[],
): Promise<(T & Hidden)[]> {
  const finance = new Set(documents.filter(describesDocumentFinance));
  const hidden = await hiddenClients(db, tenantId, userId, [...finance].map((doc) => doc.clientId));
  return documents.map((doc) => (finance.has(doc) && hidden.has(doc.clientId) ? {
    ...doc, title: CLIENT_FINANCE_HIDDEN_NOTICE, description: null,
    fileName: `belge${KNOWN_EXTENSION.exec(doc.fileName)?.[0].toLowerCase() ?? ""}`, contentHidden: true as const,
  } : doc));
}

/**
 * Listede adı gizlenen belgenin içeriği de verilmez: aynı ölçü, aynı izin.
 *
 * <remarks>Çağrıldığı yerler: PortalService.getDocumentForOfficeReview</remarks>
 */
export async function assertPortalDocumentFinanceVisible(
  db: Prisma.TransactionClient, tenantId: string, userId: string, doc: { clientId: string; title: string; description: string | null; fileName: string },
): Promise<void> {
  if (describesDocumentFinance(doc)) await assertClientFinanceVisible(db, tenantId, userId, { clientIds: [doc.clientId] });
}
