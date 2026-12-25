import { sha256Hex } from './expense-payment-attempt';

/**
 * FINAL R04 K2-A — masraf avansı hareketinin gönderim denemeleri (ağ çağrısı ve React yok).
 *
 * KUSUR: anahtar ve belirsizlik bilgisi bileşen belleğindeydi. Yanıtı kaybolan kayıttan sonra başka dosyaya geçip dönmek ya da
 * sayfayı yenilemek ikisini de siliyor, aynı hareket YENİ anahtarla ikinci kez yazılabiliyordu.
 *
 * KURAL:
 * - Deneme istekten ÖNCE sekme kaydına yazılır. Yalnız doğrulanmış başarı ya da kullanıcının "Listeyi kontrol ettim" demesi siler.
 * - Aynı içerik aynı anahtarla, farklı içerik kendi anahtarıyla gider.
 * - Sonucu bilinmeyen denemenin yinelemesi reddedilirse (4xx) ilk gönderim yine bilinmez kalır.
 * - Liste onayı, gönderimden `ADVANCE_SETTLE_MS` sonra okunmuş liste ister: yanıtı kaybolan yazım sunucuda hâlâ sürüyor olabilir.
 * - Ham tutar, açıklama ve müvekkil YAZILMAZ; yalnız anahtar, anahtarla tuzlanmış içerik özeti, durum ve zaman yazılır.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - AdvanceMovementsSection (müvekkil muhasebesi, masraf avansı hareketleri)
 * </remarks>
 */
export type AdvanceAttemptState = 'SENT' | 'UNCERTAIN' | 'REFUSED';
/** `sentAt`: ilk gönderim anı (kullanıcıya gösterilir). `at`: son gönderim ya da yanıt anı (liste tazeliği bununla ölçülür). */
export interface AdvanceAttempt { key: string; digest: string; state: AdvanceAttemptState; sentAt: number; at: number }
/** Sunucu işlemi en çok birkaç saniye sürer (Prisma varsayılanı: 2 sn bekleme + 5 sn işlem); bir dakika bol paydır. */
export const ADVANCE_SETTLE_MS = 60_000;

const PREFIX = 'hy.advanceMovement.v1.';
const memory = new Map<string, string>(); // sekme kaydına yazılamazsa yedek (sayfa yenilenince kaybolur)
const inFlight = new Map<string, string>(); // kapsam → yanıtı beklenen anahtar; bileşen sökülse de sürer
const refusals = new Map<string, string>(); // kapsam → son ret metni; yalnız bellekte, form sökülse de kaybolmaz
const listeners = new Set<() => void>();
const storage = (): Storage | null => { try { return typeof window === 'undefined' ? null : window.sessionStorage; } catch { return null; } };
const digestOf = (key: string, body: string) => sha256Hex(JSON.stringify(['advance-movement', key, body]));

/** Kapsam (büro, kullanıcı, dosya) eksikse `null`: deneme başlatılamaz. */
export function advanceAttemptScope(tenantId: string | undefined, userId: string | undefined, caseId: string): string | null {
  return tenantId && userId && caseId ? `${PREFIX}${sha256Hex(JSON.stringify([tenantId, userId, caseId]))}` : null;
}

function raw(scope: string): string {
  if (memory.has(scope)) return memory.get(scope)!;
  try { return storage()?.getItem(scope) ?? '[]'; } catch { return '[]'; }
}

function isAttempt(value: unknown): value is AdvanceAttempt {
  const row = value as AdvanceAttempt | null;
  return !!row && typeof row.key === 'string' && row.key !== '' && typeof row.digest === 'string'
    && ['SENT', 'UNCERTAIN', 'REFUSED'].includes(row.state) && Number.isFinite(row.at) && Number.isFinite(row.sentAt);
}

export function readAdvanceAttempts(scope: string | null): AdvanceAttempt[] {
  if (!scope) return [];
  try {
    const parsed: unknown = JSON.parse(raw(scope));
    return Array.isArray(parsed) ? parsed.filter(isAttempt) : [];
  } catch { return []; }
}

function save(scope: string, rows: AdvanceAttempt[]) {
  const text = JSON.stringify(rows);
  try {
    const store = storage();
    if (!store) throw new Error('sekme kaydı yok');
    if (rows.length) store.setItem(scope, text); else store.removeItem(scope);
    memory.delete(scope);
  } catch { memory.set(scope, text); }
  listeners.forEach((listener) => listener());
}

/** Anahtarı seçer ve denemeyi istekten önce yazar. `resend`: bu anahtarın önceki gönderiminin sonucu bilinmiyor. */
export function beginAdvanceAttempt(scope: string, body: string, createKey: () => string): { key: string; resend: boolean } {
  const rows = readAdvanceAttempts(scope);
  const known = rows.find((row) => digestOf(row.key, body) === row.digest);
  const key = known?.key ?? createKey();
  const resend = !!known && known.state !== 'REFUSED';
  const at = Date.now();
  inFlight.set(scope, key);
  refusals.delete(scope);
  save(scope, [...rows.filter((row) => row !== known), { key, digest: digestOf(key, body), state: resend ? 'UNCERTAIN' : 'SENT', sentAt: resend ? known!.sentAt : at, at }]);
  return { key, resend };
}

/** Yanıt geldi: `null` başarı (deneme silinir), öteki değerler denemenin yeni durumu. `refusal`: sunucunun ret metni. */
export function finishAdvanceAttempt(scope: string, key: string, state: AdvanceAttemptState | null, refusal?: string) {
  if (inFlight.get(scope) === key) inFlight.delete(scope);
  if (refusal) refusals.set(scope, refusal);
  save(scope, readAdvanceAttempts(scope).flatMap((row) => (row.key !== key ? [row] : state ? [{ ...row, state, at: Date.now() }] : [])));
}

/** Kullanıcı listeyi kontrol etti: sonucu bilinmeyen denemeler kapanır, aynı içerik artık yeni harekettir. Yanıt beklenirken kapanmaz. */
export function dismissAdvanceAttempts(scope: string) {
  if (!inFlight.has(scope)) save(scope, []);
}

export const advanceRefusal = (scope: string | null) => (scope ? refusals.get(scope) ?? null : null);
export function clearAdvanceRefusal(scope: string | null) {
  if (scope && refusals.delete(scope)) listeners.forEach((listener) => listener());
}

export function subscribeAdvanceAttempts(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** `useSyncExternalStore` için değişmez metin: kayıt + yanıtı beklenen anahtar + kalıcılık + ret metni. */
export function advanceAttemptSnapshot(scope: string | null): string {
  return scope ? `${inFlight.get(scope) ?? ''}|${memory.has(scope) ? 'bellek' : 'sekme'}|${raw(scope)}|${refusals.get(scope) ?? ''}` : '';
}
export const advanceAttemptInFlight = (scope: string | null) => (scope ? inFlight.get(scope) ?? null : null);
export const advanceAttemptPersisted = (scope: string | null) => !scope || !memory.has(scope);
