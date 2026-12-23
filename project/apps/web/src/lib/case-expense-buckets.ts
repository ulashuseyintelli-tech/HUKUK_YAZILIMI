/**
 * F07 R03 PR-5 — dosya listesinin masraf süzgeçleri / sayaçları için tek kural (saf).
 *
 * Kaynak: `GET /expense-requests/case-buckets?caseIds=…` — dosyanın (kullanıcının kapsamındaki) BÜTÜN masraf
 * taleplerinin tekil durum kümesi + gecikme işareti. Sayaç ve süzgeç aynı işlevi kullanır; dosya bir kovaya en çok bir kez girer.
 *
 * Kova tanımı (her durum en çok bir kovaya girer; F07 EK-1, owner kararı: c):
 *   bekleniyor    = PENDING          gönderildi       = SENT ya da REMINDED
 *   süresi geçti  = OVERDUE          kısmen ödendi    = PARTIAL
 *   alındı        = PAID             avukat karşıladı = LAWYER_PAID
 * "Alındı" yalnız tam ödenmiş taleptir. Eski `RECEIVED` kaydı ödeme sayılmaz, hiçbir kovaya girmez; `CANCELLED` için kova yoktur.
 *
 * "Süresi geçti" ayrıca sunucunun `overdue` işaretiyle dolar (F07 EK-2, owner kararı: c): kayıtlı `OVERDUE` ya da vadesi geçmiş
 * açık talep. Vade burada hesaplanmaz. İşaret, dosya ekranındaki gibi durumdan ayrı bir bilgidir: vadesi geçmiş `SENT` talep
 * "gönderildi" kovasında da kalır.
 *
 * Bilinen sınır: sayaç ve süzgeç ekrana yüklenmiş dosyalar üzerinden hesaplanır (büro geneli sunucu sayacı değildir).
 *
 * Kullanıldığı yer: `app/(dashboard)/cases/page.tsx`.
 */

export type CaseExpenseBucket = "pending" | "sent" | "overdue" | "partial" | "lawyerPaid" | "received";

const BUCKET_BY_STATUS: Record<string, CaseExpenseBucket> = {
  PENDING: "pending",
  SENT: "sent",
  REMINDED: "sent",
  OVERDUE: "overdue",
  PARTIAL: "partial",
  LAWYER_PAID: "lawyerPaid",
  PAID: "received",
};

/** Hızlı süzgeç tanımlarındaki `filterValue` → kova. */
const BUCKET_BY_FILTER_VALUE: Record<string, CaseExpenseBucket> = {
  PENDING: "pending",
  SENT: "sent",
  OVERDUE: "overdue",
  PARTIAL: "partial",
  LAWYER_PAID: "lawyerPaid",
  RECEIVED: "received",
};

export const EXPENSE_CASE_BUCKETS_CHUNK = 100;

export function caseExpenseBuckets(statuses: readonly string[]): Set<CaseExpenseBucket> {
  const buckets = new Set<CaseExpenseBucket>();
  for (const status of statuses) {
    if (Object.hasOwn(BUCKET_BY_STATUS, status)) buckets.add(BUCKET_BY_STATUS[status]);
  }
  return buckets;
}

export interface ExpenseBucketCase {
  id: string;
  /** Dosya listesi yanıtındaki SON talep durumu (yalnız kova okuması yokken kullanılır). */
  expenseRequestStatus?: string | null;
}

/**
 * Dosyanın masraf durumları. Kova okuması varsa (Map) yalnız o kullanılır — yanıtta olmayan dosyanın talebi yoktur.
 * Okuma yoksa (null: henüz okunmadı / okunamadı) dosya listesindeki son talep durumuna düşülür.
 */
export function caseExpenseStatuses(item: ExpenseBucketCase, byCaseId: ReadonlyMap<string, readonly string[]> | null): string[] {
  if (byCaseId) return [...(byCaseId.get(item.id) ?? [])];
  return item.expenseRequestStatus ? [item.expenseRequestStatus] : [];
}

export function countCaseExpenseBuckets(
  cases: readonly ExpenseBucketCase[],
  byCaseId: ReadonlyMap<string, readonly string[]> | null,
): Record<CaseExpenseBucket, number> {
  const counts: Record<CaseExpenseBucket, number> = { pending: 0, sent: 0, overdue: 0, partial: 0, lawyerPaid: 0, received: 0 };
  for (const item of cases) {
    for (const bucket of caseExpenseBuckets(caseExpenseStatuses(item, byCaseId))) counts[bucket] += 1;
  }
  return counts;
}

/** Süzgeç değeri "all" / boş / tanınmayan ise dosya geçer; aksi halde dosyanın o kovada olması gerekir. */
export function caseMatchesExpenseFilter(
  item: ExpenseBucketCase,
  filterValue: string | null | undefined,
  byCaseId: ReadonlyMap<string, readonly string[]> | null,
): boolean {
  if (!filterValue || !Object.hasOwn(BUCKET_BY_FILTER_VALUE, filterValue)) return true;
  return caseExpenseBuckets(caseExpenseStatuses(item, byCaseId)).has(BUCKET_BY_FILTER_VALUE[filterValue]);
}

/** Tekil, boş olmayan kimlikler; uç başına en çok 100 kimlik. */
export function caseIdChunks(ids: readonly string[]): string[][] {
  const unique = [...new Set(ids.filter((id) => typeof id === "string" && id.length > 0))];
  const chunks: string[][] = [];
  for (let index = 0; index < unique.length; index += EXPENSE_CASE_BUCKETS_CHUNK) chunks.push(unique.slice(index, index + EXPENSE_CASE_BUCKETS_CHUNK));
  return chunks;
}

/**
 * Yanıt gövdesini sözleşmeye karşı doğrular; bozuk gövde boş liste SAYILMAZ (null). Gecikme işareti (`overdue`) taşıyan dosya
 * `OVERDUE` durumuyla okunur; işaretin eksikliği de bozuk gövdedir (gecikme sessizce düşmesin).
 */
export function parseCaseExpenseBuckets(body: unknown): Map<string, string[]> | null {
  if (!Array.isArray(body)) return null;
  const byCaseId = new Map<string, string[]>();
  for (const row of body) {
    const entry = row && typeof row === "object" ? (row as { caseId?: unknown; statuses?: unknown; overdue?: unknown }) : null;
    if (!entry || typeof entry.caseId !== "string" || !entry.caseId || !Array.isArray(entry.statuses)) return null;
    if (!entry.statuses.every((status) => typeof status === "string") || typeof entry.overdue !== "boolean") return null;
    const statuses = entry.statuses as string[];
    byCaseId.set(entry.caseId, entry.overdue && !statuses.includes("OVERDUE") ? [...statuses, "OVERDUE"] : statuses);
  }
  return byCaseId;
}

/**
 * Verilen dosyaların kovalarını okur (100'lük parçalarla). Herhangi bir parça okunamaz ya da bozuk dönerse null döner:
 * çağıran eksik veriyi "talep yok" saymaz.
 */
export async function readCaseExpenseBuckets(
  get: (url: string) => Promise<{ data?: unknown } | null | undefined>,
  caseIds: readonly string[],
): Promise<Map<string, string[]> | null> {
  const merged = new Map<string, string[]>();
  try {
    for (const chunk of caseIdChunks(caseIds)) {
      const response = await get(`/expense-requests/case-buckets?caseIds=${chunk.map(encodeURIComponent).join(",")}`);
      const parsed = parseCaseExpenseBuckets(response?.data);
      if (!parsed) return null;
      for (const [caseId, statuses] of parsed) merged.set(caseId, statuses);
    }
  } catch {
    return null;
  }
  return merged;
}
