import { ForbiddenException } from '@nestjs/common';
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
/** Caller: NotificationDispatcherService.dispatch */
export const isClientApprovalMessage = (...codes: string[]): boolean => codes.some((code) => [CLIENT_APPROVAL_MESSAGE_TYPE, 'APPROVAL_REQUEST', 'APPROVAL_RESULT'].includes(code));

/** Etkin hesap ve etkin avukat kartı. Callers: assertFinanceMessageLawyer; NotificationDispatcherService.dispatch (müvekkil onayı iletisi). */
export async function isFinanceMessageLawyer(db: Pick<Prisma.TransactionClient, 'user'>, tenantId: string, userId: string): Promise<boolean> {
  return !!(await db.user.findFirst({ where: { id: userId, tenantId, isActive: true, lawyer: { tenantId, isActive: true } }, select: { id: true } }));
}

/**
 * S34 (A) — elle yazılıp gönderilen mali iletinin onayı, gönderenin avukat olmasıdır: etkin hesap ve etkin avukat kartı ister.
 * Callers: ClientNotificationService.sendEmailForActor / sendSmsForActor; NotificationDispatcherService.resendForActor.
 */
export async function assertFinanceMessageLawyer(db: Pick<Prisma.TransactionClient, 'user'>, tenantId: string, userId: string): Promise<void> {
  if (await isFinanceMessageLawyer(db, tenantId, userId)) return;
  throw new ForbiddenException({ code: 'FINANCE_MESSAGE_LAWYER_REQUIRED', message: 'Mali ileti avukat onayı olmadan gönderilmez. İletiyi büronun avukatı göndermelidir.' });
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
