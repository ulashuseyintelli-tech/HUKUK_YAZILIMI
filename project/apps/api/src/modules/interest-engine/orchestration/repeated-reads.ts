import type { Prisma } from '@prisma/client';

const READS: ReadonlySet<PropertyKey> = new Set(['findMany', 'findFirst', 'findUnique', 'count']);
const keyOf = (value: unknown) => JSON.stringify(value, (_, part) => (typeof part === 'bigint' ? `${part}n` : part)) ?? '';

/**
 * Aynı okumayı bir kez yapan veritabanı görünümü. Dosyanın tahsilatları tek tek denetlenirken motor her tahsilat için aynı kalem, tahsilat ve
 * defter kayıtlarını yeniden okuyordu; çok tahsilatlı dosyada kapanış onayı işlem süresini aşıyordu. Hesabın kuralı değişmez. Görünüm tek bir
 * salt okunur denetim boyunca kullanılır: arada yazılan kaydı göstermez, saklanmaz. Dönen satırlar paylaşılır, çağıran değiştirmez.
 *
 * <remarks>Çağrıldığı yerler: caseAllocationVerified(), statementSplitVerified().</remarks>
 */
export function withRepeatedReads(db: Prisma.TransactionClient): Prisma.TransactionClient {
  const results = new Map<string, unknown>();
  const models = new Map<PropertyKey, unknown>();
  return new Proxy(db, {
    get(target, name) {
      const model: unknown = Reflect.get(target, name, target);
      if (typeof model === 'function') return model.bind(target);
      if (typeof name !== 'string' || typeof model !== 'object' || model === null) return model;
      if (!models.has(name)) models.set(name, new Proxy(model, {
        get(delegate, method) {
          const call: unknown = Reflect.get(delegate, method, delegate);
          if (typeof call !== 'function' || !READS.has(method)) return call;
          return (args?: unknown) => {
            const key = `${name}.${String(method)}:${keyOf(args)}`;
            // Prisma sorgusu beklenince başlar; söz burada bir kez başlatılır
            if (!results.has(key)) results.set(key, Promise.resolve(call.call(delegate, args)));
            return results.get(key);
          };
        },
      }));
      return models.get(name);
    },
  });
}
