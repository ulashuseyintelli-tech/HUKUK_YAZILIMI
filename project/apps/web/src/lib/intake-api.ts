/**
 * Public Intake API (Faz 4.7 PR-A) — AUTH YOK.
 *
 * lib/api.ts'e KASTEN DOKUNULMAZ:
 *  - paralel iş (yeni-takip) ile merge conflict yüzeyini sıfırlar,
 *  - public formda yanlışlıkla personel Bearer token'ının sızmasını önler
 *    (bu dosya hiçbir Authorization header eklemez).
 * Token URL path'inde taşınır ama app log'una/analytics'e YAZILMAZ (4.4 ops kuralı).
 */

import { resolveApiBaseUrl } from "./api-base-url";

// Taban adres cagri aninda cozulur (alan adi derlemeye GOMULMEZ).

export interface IntakeFormSchema {
  title: string;
  scope: string[]; // ClientIntakeFieldCategory değerleri
}

export interface IntakeFieldInput {
  category: string;
  value: string;
  label?: string;
  note?: string;
}

/** Public uç — Authorization header EKLENMEZ. */
async function publicFetch<T>(token: string, options: RequestInit = {}): Promise<T> {
  const res = await fetch(`${resolveApiBaseUrl()}/api/public/intake/${encodeURIComponent(token)}`, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    // Authorization YOK (public). Token'ı LOGLAMA.
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const e = new Error(body.message || "Bağlantı geçersiz veya süresi dolmuş.") as Error & { status?: number };
    e.status = res.status;
    throw e;
  }
  return res.json() as Promise<T>;
}

/** Form şeması (yalnız başlık + scope; PII yok). */
export function getIntakeForm(token: string): Promise<IntakeFormSchema> {
  return publicFetch<IntakeFormSchema>(token, { method: "GET" });
}

/** Submit (CLIENT_SUBMITTED yazar). hp = honeypot (gerçek kullanıcı boş bırakır). */
export function submitIntake(
  token: string,
  fields: IntakeFieldInput[],
  hp?: string
): Promise<{ ok: boolean }> {
  return publicFetch<{ ok: boolean }>(token, {
    method: "POST",
    body: JSON.stringify({ fields, hp }),
  });
}

// =============================================================================================
// PERSONEL (kimlikli) inceleme yardımcıları — F08 R03 PR-5.
//
// Yukarıdaki herkese açık uçlardan AYRIDIR: `publicFetch` hiçbir zaman Authorization eklemez ve
// bu bölüm onu kullanmaz. Kimlikli istemci yalnız çağrı anında yüklenir; herkese açık form
// sayfası personel istemcisini ve belirtecini yüklemez.
// =============================================================================================

/** Çağıranın KENDİ inceleme yetkisi (yalnız ekran ipucu; yazma uçları kendi denetimini yapar). */
export async function getIntakeReviewCapability(): Promise<{ canReview: boolean }> {
  const { apiClient } = await import("./api/client");
  const body = await apiClient.request<{ canReview?: unknown }>("/client-intake-review-capability");
  // Yalnız açık `true` yetki sayılır; eksik / bozuk yanıt yetki vermez.
  return { canReview: body?.canReview === true };
}

/** Sunucunun ret gerekçesi / karar notu için uzunluk sınırı (DTO `MaxLength`). */
export const INTAKE_REVIEW_NOTE_MAX_LENGTH = 1000;

/** Toplu kararda uygulanamayan alanın nedeni (sunucu sabitleri). */
export type IntakeBulkRejectReason = "NOT_IN_SUBMISSION" | "PROMOTED" | "STATUS_CONFLICT";

/**
 * Toplu karar yanıtındaki sayım. Sunucu uygulanan ve uygulanamayan alanı ayrı bildirir; yanıtta
 * sayım yoksa (eski sunucu) `null` döner ve ekran sayım iddia etmez.
 */
export function readIntakeBulkResult(
  response: unknown,
): { applied: number; rejected: Array<{ fieldId: string; reason: IntakeBulkRejectReason | string }> } | null {
  const bulk = (response as { bulkResult?: { applied?: unknown; rejectedFields?: unknown } } | null)?.bulkResult;
  if (!bulk || typeof bulk.applied !== "number" || !Array.isArray(bulk.rejectedFields)) return null;
  return {
    applied: bulk.applied,
    rejected: bulk.rejectedFields
      .filter((row): row is { fieldId: string; reason: string } =>
        !!row && typeof (row as { fieldId?: unknown }).fieldId === "string" && typeof (row as { reason?: unknown }).reason === "string")
      .map((row) => ({ fieldId: row.fieldId, reason: row.reason })),
  };
}

/**
 * Adres aktarımının sonucu mükerrer adres mi? Sunucu bu durumda yeni adres kaydı OLUŞTURMAZ; alanı mevcut
 * adrese bağlayıp kapatır (F08 K7). `lib/api.ts` tipi yalnız 'PROMOTED' bildirdiği için yanıt burada okunur.
 */
export function isDuplicateAddressPromotion(response: unknown): boolean {
  return (response as { result?: unknown } | null)?.result === "DUPLICATE_ADDRESS";
}

/** Ekranın karar anında gördüğü alan durumu (sunucu DTO'su: `expectedReviewStatus`). */
export type IntakeExpectedReviewStatus = "PENDING" | "APPROVED" | "REJECTED";

/**
 * Tek alan kararı — ekranın GÖRDÜĞÜ durumla birlikte (§3.9). Alan o arada başka bir inceleyici
 * tarafından değiştirildiyse sunucu 409 döner; bayat ekrandan verilen karar öncekini sessizce ezmez.
 * Yanıt: güncel gönderim + alanlar.
 */
export async function reviewIntakeFieldExpecting<T = unknown>(
  fieldId: string,
  decision: "APPROVE" | "REJECT",
  expectedReviewStatus: IntakeExpectedReviewStatus,
): Promise<T> {
  const { apiClient } = await import("./api/client");
  return apiClient.request<T>(`/client-intake-fields/${encodeURIComponent(fieldId)}/review`, {
    method: "POST",
    body: JSON.stringify({ decision, expectedReviewStatus }),
  });
}

/**
 * Toplu alan kararı — seçili alanların ekranda görülen ORTAK durumuyla birlikte. Seçim karışık
 * durumdaysa ortak durum yoktur ve alan gönderilmez (sunucu yalnız eşzamanlı çakışmayı reddeder).
 */
export async function bulkReviewIntakeFieldsExpecting<T = unknown>(
  submissionId: string,
  fieldIds: string[],
  decision: "APPROVE" | "REJECT",
  expectedReviewStatus?: IntakeExpectedReviewStatus,
): Promise<T> {
  const { apiClient } = await import("./api/client");
  return apiClient.request<T>(`/client-intake-submissions/${encodeURIComponent(submissionId)}/fields/bulk-review`, {
    method: "POST",
    body: JSON.stringify({ fieldIds, decision, ...(expectedReviewStatus ? { expectedReviewStatus } : {}) }),
  });
}

/** Seçili alanların ortak inceleme durumu; karışıksa ya da tanınmıyorsa `undefined`. */
export function commonIntakeReviewStatus(statuses: Array<string | null | undefined>): IntakeExpectedReviewStatus | undefined {
  const unique = Array.from(new Set(statuses));
  if (unique.length !== 1) return undefined;
  const only = unique[0];
  return only === "PENDING" || only === "APPROVED" || only === "REJECTED" ? only : undefined;
}
