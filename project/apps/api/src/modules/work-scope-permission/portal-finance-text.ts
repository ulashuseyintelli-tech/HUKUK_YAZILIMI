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
 * Metnin mali olup olmadığına `describesFinance` karar verir; yalnız burada eklenen iki ölçü vardır: noktalı kuruş ya da "kalan / alacak"
 * yanında çıplak sayı (`PORTAL_AMOUNT`) ve bitişik yazılmış belge adı (`describesDocumentFinance`). Ortak ölçü genişletilmedi: o, iletiyi
 * avukat onayına bağlar; burada ise yalnız izinsiz kişinin gördüğü metin gizlenir.
 */
type Hidden = { contentHidden?: true };

/** Yıl, tarih, esas numarası ya da birimli sayının parçası olmayan, en az üç haneli çıplak sayı. */
const BARE_NUMBER = String.raw`(?<![\d.,/:-])(?!(?:19|20)\d\d(?!\d))\d{3,}(?![\d/:-]|[.,]\d)${NOT_MONEY_UNIT}`;
const REMAINDER = String.raw`(?<![a-z])(?:kalan|alaca[gk](?!li)[a-z]*)(?![a-z])`;
const PORTAL_AMOUNT = new RegExp([
  // "777.43"; yıl.ay ("2025.11") ve saat / gün.ay olabilecek iki haneli sayı ("14.30", "12.05") tutar sayılmaz
  String.raw`(?<![\d.,/:-])(?!(?:19|20)\d\d\.(?:0[1-9]|1[0-2])(?!\d))\d{3,}\.\d{2}(?![\d/]|[.,]\d)${NOT_MONEY_UNIT}`,
  String.raw`${REMAINDER}\s+(?:[^\s.!?]+\s+){0,2}${BARE_NUMBER}`,
  String.raw`${BARE_NUMBER}\s+(?:[^\s.!?]+\s+)?${REMAINDER}`,
].join("|"));

const describesPortalFinance = (...texts: (string | null | undefined)[]): boolean =>
  describesFinance(...texts) || texts.some((text) => !!text && [withoutTags(text, ""), text].some((variant) => PORTAL_AMOUNT.test(plainText(variant))));

/** Belge adında sözcük bitişik de yazılır ("garantidekont"); bu kökler sözcük başı aranmadan tanınır. */
const JOINED_NAME = /dekont|makbuz|ekstre|tahsilat|bakiye|havale|hesap\s*(?:ozet|hareket|dokum)/;

/** "Hesap_Ozeti", "HesapOzeti", "EFTDekontu", "Dekont777" → ayrı sözcükler. */
const spacedName = (name: string): string => name.normalize("NFC")
  .replace(/[_.\-]+/g, " ")
  .replace(/(\p{Ll})(?=\p{Lu})|(\p{Lu})(?=\p{Lu}\p{Ll})|(\p{L})(?=\d)/gu, "$& ");

/** Başlık da ad gibi okunur: yükleyen başlık yazmazsa başlık dosya adıdır (`PortalController.uploadDocument`). */
const describesDocumentFinance = (doc: { title: string; description: string | null; fileName: string }): boolean =>
  describesPortalFinance(doc.title, doc.description, doc.fileName)
  || [doc.title, doc.fileName].some((name) => { const spaced = spacedName(name); return describesFinance(spaced) || JOINED_NAME.test(plainText(spaced)); });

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
 * <remarks>Çağrıldığı yerler: PortalService.getPendingDocuments</remarks>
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
