/**
 * F07 R03 PR-6 — masraf ödeme denemesinin işlem anahtarı (saf mantık; ağ çağrısı ve React yok).
 *
 * KUSUR: işlem anahtarı yalnız bileşen belleğindeydi. Yanıtı kaybolan bir ödeme isteğinden sonra sayfa yenilenince anahtar
 * siliniyor, aynı ödeme YENİ anahtarla ikinci kez yazılabiliyordu. Anahtar kimliği içerikten türetildiği için de aynı
 * tutardaki iki ayrı meşru ödeme aynı anahtarı paylaşıyor, sunucu ikincisini "tekrar" sayıp yazmıyordu.
 *
 * KURAL:
 * - Deneme, POST'tan ÖNCE kalıcı kayda yazılır; doğrulanmış başarıda ya da İLK gönderimin kesin reddinde silinir; sonucu
 *   bilinmeyen hatada kalır. Aynı anahtarla YİNELEMENİN reddi denemeyi kapatmaz (ilk isteğin sonucu hâlâ bilinmiyor).
 * - Saklama adı kapsamın (büro, kullanıcı, dosya, talep) özetidir: başka kapsam aynı kaydı okuyamaz.
 * - Kayda HAM tutar, tarih, yöntem, referans, açıklama ya da erişim bilgisi YAZILMAZ. Yazılanlar: işlem anahtarı, kapsam özeti,
 *   içerik özeti (SHA-256; işlem anahtarı ve kapsamla tuzlanır), deneme öncesi ödeme kimlikleri ve denemenin başlangıç zamanı.
 * - Aynı içerik yeniden girilirse AYNI anahtar kullanılır. İçerik farklıysa eski anahtar başka içerikle ASLA gönderilmez; kullanıcı
 *   önce denemeyi bırakmalıdır (o zaman yeni içerik yeni anahtar alır).
 * - Bu modül istek GÖNDERMEZ: otomatik ikinci POST yoktur. Geri okuma yalnız bilgi verir; kesin doğrulama aynı anahtarla
 *   kullanıcının yinelediği istektir (sunucu aynı anahtarı ikinci kez yazmaz).
 *
 * SINIR: içerik özeti düşük çeşitlilikli bir girdinin özetidir; kaydı ele geçiren biri deneme yanılma ile içeriği sınayabilir.
 * Ham değer yine de kayıtta bulunmaz ve kayıt sekme oturumuyla (sessionStorage) sınırlıdır.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ExpensePaymentAction (ödeme kaydı penceresi)
 * </remarks>
 */

export interface ExpensePaymentScope {
  readonly tenantId: string;
  readonly userId: string;
  readonly caseId: string;
  readonly expenseId: string;
}

/** Kanonik içerik: tutar iki ondalıklı metin, tarih `YYYY-AA-GG`, referans kırpılmış (boş olabilir). */
export interface ExpensePaymentContent {
  readonly amount: string;
  readonly paymentDate: string;
  readonly method: string;
  readonly reference: string;
}

export interface StoredExpensePaymentAttempt {
  readonly v: 1;
  readonly scopeDigest: string;
  readonly idempotencyKey: string;
  readonly contentDigest: string;
  /** Deneme başlamadan önce sunucuda görülen ödeme kimlikleri; geçmiş okunamadıysa `null`. */
  readonly baselinePaymentIds: readonly string[] | null;
  readonly startedAt: string;
}

/** Geri okunan ödeme satırı (GET /expense-requests/:id/three-view → finance.payments). */
export interface ExpensePaymentRow {
  readonly id: string;
  readonly amount: number;
  readonly date: string;
  readonly method: string;
  readonly reference?: string;
  /** F07 R03 PR-5: tamamlanmış ters kaydın anı; ters çevrilmemişse `null`; sunucu alanı göndermediyse `undefined`. */
  readonly reversedAt?: string | null;
  /** F07 R03 PR-5: ödemenin işlem anahtarının SHA-256 özeti (ham anahtar sunucudan dönmez); yoksa `undefined`. */
  readonly idempotencyKeyDigest?: string;
}

export type ExpensePaymentAttemptDecision =
  | { readonly kind: 'NEW'; readonly attempt: StoredExpensePaymentAttempt }
  | { readonly kind: 'REUSE'; readonly attempt: StoredExpensePaymentAttempt }
  | { readonly kind: 'BLOCKED_UNRESOLVED' };

export type ExpensePaymentReconciliation = 'KEY_MATCH' | 'MATCH' | 'NO_MATCH' | 'INCONCLUSIVE';

type AttemptStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const STORAGE_PREFIX = 'hy.expensePayment.v1.';
const HEX64 = /^[0-9a-f]{64}$/;
const MAX_BASELINE_IDS = 500;

const K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be,
  0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa,
  0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85,
  0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3,
  0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f,
  0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

/**
 * SHA-256 (eşzamanlı, saf). `crypto.subtle` güvenli olmayan bağlamda bulunmadığı ve eşzamansız olduğu için burada hesaplanır;
 * güvenlik anahtarı ÜRETMEZ (anahtar `createIdempotencyKey` ile üretilir), yalnız özet çıkarır.
 */
export function sha256Hex(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const bitLength = bytes.length * 8;
  const padded = new Uint8Array((((bytes.length + 9) >> 6) + 1) << 6);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bitLength / 0x100000000));
  view.setUint32(padded.length - 4, bitLength >>> 0);
  const h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const w = new Array<number>(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      hh = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0;
    h[4] = (h[4] + e) | 0; h[5] = (h[5] + f) | 0; h[6] = (h[6] + g) | 0; h[7] = (h[7] + hh) | 0;
  }
  return h.map((value) => (value >>> 0).toString(16).padStart(8, '0')).join('');
}

const filled = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/** Kapsamın dört kimliği de dolu değilse kapsam YOKTUR (`null`): deneme saklanmaz, okunmaz. */
export function expensePaymentScopeDigest(scope: Partial<ExpensePaymentScope> | null | undefined): string | null {
  if (!scope || ![scope.tenantId, scope.userId, scope.caseId, scope.expenseId].every(filled)) return null;
  return sha256Hex(JSON.stringify(['expense-payment-scope', scope.tenantId, scope.userId, scope.caseId, scope.expenseId]));
}

export function expensePaymentStorageKey(scope: Partial<ExpensePaymentScope> | null | undefined): string | null {
  const digest = expensePaymentScopeDigest(scope);
  return digest ? `${STORAGE_PREFIX}${digest}` : null;
}

/** Form tutarını kayan nokta kullanmadan iki ondalıklı kanonik metne çevirir; geçersiz ya da sıfır tutarda `null`. */
export function canonicalPaymentAmount(input: string): string | null {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(input.trim());
  if (!match) return null;
  const whole = match[1].replace(/^0+(?=\d)/, '');
  const fraction = (match[2] ?? '').padEnd(2, '0');
  if (/^0+$/.test(whole) && fraction === '00') return null;
  return `${whole}.${fraction}`;
}

/** Form alanlarından kanonik içerik; tutar ya da tarih geçersizse `null`. */
export function canonicalPaymentContent(input: { amount: string; date: string; method: string; reference: string }): ExpensePaymentContent | null {
  const amount = canonicalPaymentAmount(input.amount);
  if (!amount || !/^\d{4}-\d{2}-\d{2}$/.test(input.date) || !filled(input.method)) return null;
  if (!Number.isFinite(new Date(`${input.date}T12:00:00.000Z`).getTime())) return null;
  return { amount, paymentDate: input.date, method: input.method, reference: input.reference.trim() };
}

/** İçerik özeti işlem anahtarı ve kapsamla tuzlanır: aynı içerik başka denemede ya da başka kapsamda başka özet verir. */
export function expensePaymentContentDigest(idempotencyKey: string, scopeDigest: string, content: ExpensePaymentContent): string {
  return sha256Hex(JSON.stringify(['expense-payment-content', idempotencyKey, scopeDigest,
    content.amount, content.paymentDate, content.method, content.reference]));
}

function isStoredAttempt(value: unknown): value is StoredExpensePaymentAttempt {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  const baseline = row.baselinePaymentIds;
  return row.v === 1 && typeof row.scopeDigest === 'string' && HEX64.test(row.scopeDigest)
    && filled(row.idempotencyKey) && row.idempotencyKey.length <= 200
    && typeof row.contentDigest === 'string' && HEX64.test(row.contentDigest)
    && (baseline === null || (Array.isArray(baseline) && baseline.every(filled)))
    && filled(row.startedAt) && Number.isFinite(Date.parse(row.startedAt));
}

/** Kapsamı eşleşmeyen, bozuk ya da tanınmayan kayıt YOK sayılır (başka kapsamın denemesi taşınmaz). */
export function readStoredAttempt(storage: AttemptStorage | null | undefined, scope: Partial<ExpensePaymentScope> | null | undefined): StoredExpensePaymentAttempt | null {
  const scopeDigest = expensePaymentScopeDigest(scope);
  if (!storage || !scopeDigest) return null;
  try {
    const raw = storage.getItem(`${STORAGE_PREFIX}${scopeDigest}`);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return isStoredAttempt(parsed) && parsed.scopeDigest === scopeDigest ? parsed : null;
  } catch { return null; }
}

/** Yalnız izinli alanlar yazılır (fazladan alan taşıyan nesne verilse bile). Yazılamadıysa `false`. */
export function writeStoredAttempt(storage: AttemptStorage | null | undefined, attempt: StoredExpensePaymentAttempt): boolean {
  if (!storage || !isStoredAttempt(attempt)) return false;
  try {
    storage.setItem(`${STORAGE_PREFIX}${attempt.scopeDigest}`, JSON.stringify({
      v: 1, scopeDigest: attempt.scopeDigest, idempotencyKey: attempt.idempotencyKey, contentDigest: attempt.contentDigest,
      baselinePaymentIds: attempt.baselinePaymentIds ? attempt.baselinePaymentIds.slice(0, MAX_BASELINE_IDS) : null,
      startedAt: attempt.startedAt,
    }));
    return true;
  } catch { return false; }
}

export function clearStoredAttempt(storage: AttemptStorage | null | undefined, scope: Partial<ExpensePaymentScope> | null | undefined): void {
  const key = expensePaymentStorageKey(scope);
  if (!storage || !key) return;
  try { storage.removeItem(key); } catch { /* kayıt alanı kullanılamıyor: silinecek kalıcı kayıt da yok */ }
}

/**
 * Gönderilecek isteğin anahtarını seçer.
 * - Deneme yok → YENİ anahtar (`createKey` yalnız bu dalda çağrılır).
 * - Sonucu bilinmeyen deneme var, içerik aynı → AYNI anahtar.
 * - Sonucu bilinmeyen deneme var, içerik farklı → istek gönderilmez (eski anahtar başka içerikle kullanılmaz; yeni anahtar için
 *   kullanıcı denemeyi önce bırakır).
 */
export function decideExpensePaymentAttempt(input: {
  readonly current: StoredExpensePaymentAttempt | null;
  readonly scope: Partial<ExpensePaymentScope>;
  readonly content: ExpensePaymentContent;
  readonly baselinePaymentIds: readonly string[] | null;
  readonly createKey: () => string;
  readonly now?: () => Date;
}): ExpensePaymentAttemptDecision {
  const scopeDigest = expensePaymentScopeDigest(input.scope);
  if (!scopeDigest) throw new Error('Ödeme kapsamı doğrulanamadı; istek gönderilmedi.');
  const current = input.current && input.current.scopeDigest === scopeDigest ? input.current : null;
  if (current) {
    return expensePaymentContentDigest(current.idempotencyKey, scopeDigest, input.content) === current.contentDigest
      ? { kind: 'REUSE', attempt: current }
      : { kind: 'BLOCKED_UNRESOLVED' };
  }
  const idempotencyKey = input.createKey();
  return {
    kind: 'NEW',
    attempt: {
      v: 1, scopeDigest, idempotencyKey,
      contentDigest: expensePaymentContentDigest(idempotencyKey, scopeDigest, input.content),
      baselinePaymentIds: input.baselinePaymentIds ? [...input.baselinePaymentIds] : null,
      startedAt: (input.now?.() ?? new Date()).toISOString(),
    },
  };
}

function rowContent(row: ExpensePaymentRow): ExpensePaymentContent | null {
  if (typeof row.amount !== 'number' || !Number.isFinite(row.amount) || typeof row.date !== 'string' || !filled(row.method)) return null;
  const amount = canonicalPaymentAmount(row.amount.toFixed(2));
  const paymentDate = row.date.slice(0, 10);
  if (!amount || !/^\d{4}-\d{2}-\d{2}$/.test(paymentDate)) return null;
  return { amount, paymentDate, method: row.method, reference: (row.reference ?? '').trim() };
}

/**
 * Sonucu bilinmeyen denemeyi geri okunan ödeme listesiyle karşılaştırır (yalnız bilgi; hiçbir kaydı değiştirmez).
 * - `KEY_MATCH`: bir ödeme satırının işlem anahtarı özeti bu denemenin anahtarının özetiyle aynı (F07 R03 PR-5; sunucu
 *   alanı veriyorsa). Kesin eşleşmedir; deneme öncesi liste bilinmese de geçerlidir. Alan yoksa aşağıdaki eski yol çalışır.
 * - `MATCH`: deneme öncesinde bulunmayan ve içerik özeti denemeyle aynı olan bir ödeme satırı var.
 * - `NO_MATCH`: deneme öncesi liste biliniyor ve böyle bir satır yok (istek hâlâ işleniyor olabilir).
 * - `INCONCLUSIVE`: deneme öncesi liste bilinmiyor; eşleşen satır eski bir ödeme de olabilir.
 */
export function reconcileExpensePaymentAttempt(attempt: StoredExpensePaymentAttempt, payments: readonly ExpensePaymentRow[]): ExpensePaymentReconciliation {
  const keyDigest = sha256Hex(attempt.idempotencyKey);
  if (payments.some((row) => filled(row?.id) && row.idempotencyKeyDigest === keyDigest)) return 'KEY_MATCH';
  const baseline = attempt.baselinePaymentIds ? new Set(attempt.baselinePaymentIds) : null;
  if (!baseline) return 'INCONCLUSIVE';
  for (const row of payments) {
    if (!filled(row?.id) || baseline.has(row.id)) continue;
    const content = rowContent(row);
    if (content && expensePaymentContentDigest(attempt.idempotencyKey, attempt.scopeDigest, content) === attempt.contentDigest) return 'MATCH';
  }
  return 'NO_MATCH';
}

export type ExpensePaymentFailureKind = 'REJECTED' | 'RESEND_REJECTED' | 'UNKNOWN';

/**
 * Başarısız ödeme isteğinin sonucu kesin mi?
 * - `REJECTED`: İLK gönderim (bu anahtarla daha önce istek gitmedi) 4xx aldı (408 hariç) → ödeme YAZILMADI; deneme kapanır.
 * - `RESEND_REJECTED`: sonucu bilinmeyen denemenin AYNI anahtarla yinelemesi (`resend`) 4xx aldı. Bu yalnız YİNELEMENİN
 *   yazmadığını gösterir; ilk isteğin yazıp yazmadığını göstermez (401 / 403 / 404 / 429 işleyiciden önce, bazı 409'lar sunucunun
 *   tekrar bakışından önce döner). Deneme ve anahtarı KORUNUR; kapanış yalnız doğrulanmış başarı ya da kullanıcının bırakmasıdır.
 * - `UNKNOWN`: yanıt yok, 408 ya da 5xx → ödeme yazılmış OLABİLİR; deneme ve anahtarı korunur.
 */
export function classifyExpensePaymentFailure(error: unknown, resend = false): ExpensePaymentFailureKind {
  const status = error && typeof error === 'object' ? (error as { status?: unknown }).status : undefined;
  if (!(typeof status === 'number' && status >= 400 && status < 500 && status !== 408)) return 'UNKNOWN';
  return resend ? 'RESEND_REJECTED' : 'REJECTED';
}
