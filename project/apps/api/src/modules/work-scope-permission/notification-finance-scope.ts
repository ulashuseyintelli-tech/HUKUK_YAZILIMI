import { Prisma } from '@prisma/client';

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

/** `ids` = `financeClientIds` sonucu; null = kural kapalı (yalnız test). */
export function notificationFinanceWhere(ids: string[] | null): Prisma.ClientNotificationWhereInput {
  return ids ? { OR: [{ type: { in: LISTED } }, { clientId: { in: ids } }] } : {};
}

/** Yeniden gönderim: tür ve şablon mali değilse izinsiz müvekkilde de serbesttir. */
export const isFinanceNotification = (...codes: string[]): boolean => codes.some((code) => !(LISTED as readonly string[]).includes(code));

/** Konu, gövde ve hata metni bu kişiye verilebilir mi? */
export const isNotificationTextVisible = (ids: string[] | null, row: { type: string; clientId: string }): boolean =>
  !ids || ids.includes(row.clientId) || (NON_FINANCE_NOTIFICATION_TYPES as readonly string[]).includes(row.type);

const inList = (column: Prisma.Sql, values: readonly string[]) => values.length ? Prisma.sql`${column} IN (${Prisma.join([...values])})` : Prisma.sql`FALSE`;

/** Ham sorgu karşılığı (`n` = "ClientNotification"): satır görünür mü, metni görünür mü. */
export function notificationFinanceSql(ids: string[] | null): { row: Prisma.Sql; text: Prisma.Sql } {
  if (!ids) return { row: Prisma.sql`TRUE`, text: Prisma.sql`TRUE` };
  const own = inList(Prisma.sql`n."clientId"`, ids);
  return {
    row: Prisma.sql`(${inList(Prisma.sql`n."type"`, LISTED)} OR ${own})`,
    text: Prisma.sql`(${inList(Prisma.sql`n."type"`, NON_FINANCE_NOTIFICATION_TYPES)} OR ${own})`,
  };
}
