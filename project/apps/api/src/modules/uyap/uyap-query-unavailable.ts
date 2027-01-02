import type { Prisma } from '@prisma/client';

/** UYAP bağlantısı olmadığı için hiç yapılmamış sorgunun ortak kodu ve nedeni (yanıt, istek günlüğü ve zamanlayıcı sayımı aynı metni kullanır). */
export const UYAP_QUERY_UNAVAILABLE = 'UYAP_QUERY_UNAVAILABLE';
export const UYAP_NOT_CONNECTED = 'UYAP bağlantısı kurulu değil';

/** Gerçekten denenmiş istek: bağlantı olmadığı için hiç yapılmamış sorgu başarısız istek değildir; nedeni boş satır sayımda kalır. */
export const UYAP_ATTEMPTED = {
  OR: [{ errorMessage: null }, { NOT: { errorMessage: { contains: UYAP_NOT_CONNECTED } } }],
} satisfies Prisma.UyapRequestLogWhereInput;

/** UYAP'a gitmemiş yerel simülasyon (gönderim uçlarının yanıtında `simulated: true`); başarılı gönderim değildir. */
export const UYAP_SIMULATED = {
  responseData: { path: ['data', 'simulated'], equals: true },
} satisfies Prisma.UyapRequestLogWhereInput;
