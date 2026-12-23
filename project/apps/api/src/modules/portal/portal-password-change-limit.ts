import { HttpException, HttpStatus } from "@nestjs/common";

/**
 * F09 K19 — portal parola değiştirmede deneme sınırı.
 *
 * Açık bırakılmış bir oturumu (ör. ortak bilgisayar) bulan kişi mevcut parolayı deneye deneye öğrenemesin diye mevcut
 * parola denemeleri HESAP başına sayılır; IP ya da oturum değiştirmek sayacı sıfırlamaz. Sayılar portal girişi ve
 * sıfırlama sınırıyla aynıdır (10 deneme, 5 dakika). Doğru parola sayacı siler; beş dakika deneme olmazsa sayaç biter.
 *
 * Sınır yalnız parola değiştirmeyi kapatır: hesabı, girişi ve sıfırlamayı kilitlemez (hesap kilidi bu kararda ertelendi).
 *
 * ÇOK ÖRNEKLİ KURULUM NOTU: sayaç süreç belleğindedir ve tek API örneği için yeterlidir. API birden çok örnekle çalışırsa
 * her örnek ayrı sayar (gerçek sınır örnek sayısıyla çarpılır); yeniden başlatma sayacı sıfırlar. Çok örnekli kuruluma
 * geçilirken giriş ve sıfırlama sayaçlarıyla (`auth/guards/*-rate-limit.guard.ts`) birlikte ortak depoya taşınmalıdır.
 */
const MAX_ATTEMPTS = 10;
const BLOCK_DURATION_MS = 300_000;

/** Portal hesabı kimliği → deneme sayısı ve bitiş anı. En çok portal hesabı sayısı kadar satır tutar. */
const attempts = new Map<string, { count: number; resetAt: number }>();

/**
 * Parola karşılaştırmasından ÖNCE çağrılır: eşzamanlı istekler de sayılır, sınır dolduysa parola hiç denenmez (429).
 * Reddedilen istek süreyi uzatmaz.
 */
export function takePasswordChangeAttempt(portalUserId: string): void {
  const now = Date.now();
  const entry = attempts.get(portalUserId);
  const count = entry && now < entry.resetAt ? entry.count : 0;
  if (entry && count >= MAX_ATTEMPTS) {
    const retryAfter = Math.ceil((entry.resetAt - now) / 1000);
    throw new HttpException(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        message: `Mevcut şifre çok fazla kez yanlış girildi. ${Math.ceil(retryAfter / 60)} dakika sonra tekrar deneyin.`,
        retryAfter,
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
  attempts.set(portalUserId, { count: count + 1, resetAt: now + BLOCK_DURATION_MS });
}

/** Mevcut parola doğru girildi. */
export function clearPasswordChangeAttempts(portalUserId: string): void {
  attempts.delete(portalUserId);
}
