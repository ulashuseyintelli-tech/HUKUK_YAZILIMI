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
export async function assertFinanceMessageLawyer(db: Pick<Prisma.TransactionClient, 'user'>, tenantId: string, userId: string, reason = 'Mali ileti avukat onayı olmadan gönderilmez.'): Promise<void> {
  if (await isFinanceMessageLawyer(db, tenantId, userId)) return;
  throw new ForbiddenException({ code: 'FINANCE_MESSAGE_LAWYER_REQUIRED', message: `${reason} İletiyi büronun avukatı göndermelidir.` });
}

const MONEY_AMOUNT = /\d[\d.,]*\s*(?:tl|try|usd|eur|gbp|lira|dolar|euro|avro|sterlin)(?![a-z])|\d\s*[₺$€£]|[₺$€£]\s*\d|(?<![\d.,])\d{1,3}(?:\.?\d{3})*,\d{2}(?!\d)/;
/** Sözcük başları (Türkçe harfsiz). `borçlu` ve yer adları (Borçka, Ödemiş) mali değildir. */
const MONEY_WORD = /(?<![a-z])(?:tahsil|ode(?:me|n|d|y|r)|odemis(?=ti|siniz)|borc(?!lu|ka)|bakiye|masraf|avans|ekstre|faiz|iban(?![a-z])|mahsu[pb]|makbuz|dekont|havale|eft(?![a-z])|harc|ucret|fatura|taksit|teminat|tutar(?!li)|(?:para(?:yi|ya|si|niz|nin|miz|niza|nizi|dan|lar)?|lira|tl)(?![a-z]))/;

/** Biçim etiketi, kaçış dizisi, görünmez karakter ve Türkçe harf farkı aramayı atlatmasın. */
const plainText = (text: string): string => text
  .replace(/&#(x[0-9a-f]+|\d+);/gi, (all, code: string) => { const point = Number(/^x/i.test(code) ? `0${code}` : code); return point <= 0x10ffff ? String.fromCodePoint(point) : all; })
  .replace(/&nbsp;/gi, ' ').replace(/&([a-z])(?:uml|cedil|circ|breve|dot);/gi, '$1')
  .normalize('NFKD').replace(/[\u0300-\u036f\u00ad\u200b-\u200d\u2060\ufeff]/g, '')
  .replace(/ı/g, 'i').toLowerCase();

/**
 * S34 (A) — türü mali olmayan iletinin metni para ya da mali işlem anlatıyor mu? Sözcük ve tutar biçimi arar: para birimi yazılmadan ve bu
 * sözcükler geçmeden kurulmuş dolaylı anlatımı tanımaz.
 */
export const describesFinance = (...texts: (string | null | undefined)[]): boolean =>
  texts.some((text) => !!text && ['', ' '].some((gap) => { // etiket sözcüğü bölebilir ya da iki sözcüğü ayırabilir
    const plain = plainText(text.replace(/<[^>]*>/g, gap));
    return MONEY_AMOUNT.test(plain) || MONEY_WORD.test(plain);
  }));

/**
 * Serbest metinli ileti: metni mali ise gönderen avukat olmalıdır.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ClientNotificationService.sendEmailForActor / sendSmsForActor / sendBulkEmailForActor (müvekkil alıcılar)
 * - NotificationDispatcherService.resendForActor (çağıranın yazdığı alan değerleri)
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
