import type { Prisma } from "@prisma/client";
import { CLIENT_FINANCE_HIDDEN_NOTICE, financeClientIds } from "./client-finance-scope";
import { describesFinance } from "./notification-finance-scope";

/**
 * S40-A — portalın BÜRO yüzeyinde mali metin müvekkilin mali iznine bağlıdır (soru 17-B ile aynı izin: kişi × müvekkil).
 *
 * Yazışma ve belge listesi dosya göreviyle açılır (`portal/portal-office-scope.ts`); görev mali izin yerine geçmez. Metni para ya da mali işlem
 * anlatan satır, o müvekkile izni olmayan kişiye gövdesiz döner: kaydın kendisi (gönderen, tarih, okundu) kalır, metin yerine genel
 * açıklama gelir ve satır `contentHidden` işareti taşır. İzinli kişinin yanıtı bu alanı hiç görmez. Müvekkilin kendi uçları buraya uğramaz.
 * Metnin mali olup olmadığına `describesFinance` karar verir; kuşkulu metni mali sayar.
 */
type Hidden = { contentHidden?: true };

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
  const finance = new Set(messages.filter((row) => describesFinance(row.content)));
  const hidden = await hiddenClients(db, tenantId, userId, finance.size ? [clientId] : []);
  if (!hidden.size) return messages;
  return messages.map((row) => (finance.has(row) ? { ...row, content: CLIENT_FINANCE_HIDDEN_NOTICE, contentHidden: true as const } : row));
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
  const finance = new Set(documents.filter((doc) => describesFinance(doc.title, doc.description, doc.fileName)));
  const hidden = await hiddenClients(db, tenantId, userId, [...finance].map((doc) => doc.clientId));
  return documents.map((doc) => (finance.has(doc) && hidden.has(doc.clientId) ? {
    ...doc, title: CLIENT_FINANCE_HIDDEN_NOTICE, description: null,
    fileName: `belge${KNOWN_EXTENSION.exec(doc.fileName)?.[0].toLowerCase() ?? ""}`, contentHidden: true as const,
  } : doc));
}
