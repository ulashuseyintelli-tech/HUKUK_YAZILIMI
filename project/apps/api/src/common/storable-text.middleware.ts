import { BadRequestException, Injectable, NestMiddleware } from '@nestjs/common';

/** PostgreSQL metin ve JSON sütunlarının kabul etmediği karakterler: NUL ve eşsiz (yarım) vekil karakter. */
const UNSTORABLE = /[\0\p{Surrogate}]/u;

/** Alan adları dahil bütün metinlere bakar. Özyineleme yoktur: çok derin gövde yığını taşırmaz. */
function hasUnstorableText(root: unknown): boolean {
  const pending: unknown[] = [root];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === 'string') {
      if (UNSTORABLE.test(value)) return true;
    } else if (value && typeof value === 'object' && !Buffer.isBuffer(value)) {
      for (const [key, item] of Object.entries(value)) pending.push(key, item);
    }
  }
  return false;
}

/**
 * Kaydedilemeyen karakter taşıyan isteği veritabanına gitmeden 400 ile reddeder (adres, sorgu ve JSON / form gövdesi).
 * Dosya yükleme (multipart) gövdesi bu aşamada henüz okunmamıştır; onun metin alanları kapsam dışıdır.
 *
 * <remarks>Çağrıldığı yerler: AppModule.configure (bütün uçlar).</remarks>
 */
@Injectable()
export class StorableTextMiddleware implements NestMiddleware {
  use(req: any, _res: unknown, next: () => void): void {
    if (/%00/.test(req.originalUrl ?? req.url ?? '') || hasUnstorableText(req.query) || hasUnstorableText(req.body)) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVALID_CHARACTER',
        message: 'Gönderilen bilgide kaydedilemeyen bir karakter var; metni silip yeniden yazın.',
      });
    }
    next();
  }
}
