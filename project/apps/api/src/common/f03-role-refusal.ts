import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { limited } from './f03-boundary';

// Prisma 5 model sorgusunda PostgreSQL yetki reddine kod vermez; ret yalnız hata metninde yazar. Metne giren değerlerin
// tırnağı kaçışlıdır, bu yüzden kullanıcı verisi kalıbı taklit edemez. Biçim değişirse eşleşme düşer, yanıt 500'e döner.
const MODEL_QUERY_REFUSAL = /PostgresError \{ code: "42501", message: "((?:[^"\\]|\\.)*)"/;

/**
 * Kısıtlı profilde veritabanı rolünün reddi (PostgreSQL 42501): sunucunun iletisi. Başka her hata, profil kapalıyken de
 * yetki reddi `null` döner; onlar sunucu hatası olarak kalır.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - AllExceptionsFilter.catch() → bütün HTTP uçları (koruma, doğrulama ve işleyici hataları)
 * - closeFinanceBlock() → kapanış okumasında avans denetiminin yetki nedeniyle yapılamadığı
 * </remarks>
 */
export function roleRefusal(error: unknown): string | null {
  if (!limited) return null;
  if (error instanceof Prisma.PrismaClientUnknownRequestError) {
    return MODEL_QUERY_REFUSAL.exec(error.message)?.[1] ?? null;
  }
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2010' && error.meta?.code === '42501') {
    return String(error.meta.message);
  }
  return null;
}

/** Rolün reddi istemciye açık 403 olarak döner; hangi nesnenin reddedildiği yalnız sunucu günlüğündedir. */
export const roleRefusedException = () => new ForbiddenException({
  code: 'F03_ROLE_DENIED',
  message: 'Bu profilde bu işlem kapalı: sınırlı kurulumun veritabanı yetkisi bu kayıtları kapsamıyor. Gerekiyorsa sistem yöneticinize başvurun.',
});
