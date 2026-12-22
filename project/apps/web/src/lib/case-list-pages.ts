/**
 * FINAL-R01 B09-A — dosya listesinin BÜTÜN sayfalarını sırayla okur (saf; ağ çağrısı dışarıdan verilir).
 *
 * Kusur (ölçüldü, cases/page.tsx): ekran `GET /cases` ucunu sayfa / sınır vermeden bir kez çağırıyor, `meta` alanını
 * okumuyordu; sunucunun varsayılan sayfası 20 dosyadır (api: case.service findAll). 20'den fazla dosyası olan büroda
 * liste, sayaçlar ve süzgeçler yalnız ilk 20 dosyadan hesaplanıyordu.
 *
 * Kural:
 *  - Her yanıt sözleşmeye karşı doğrulanır: `data` dizi, her satırda `id`; `meta.total` ve `meta.totalPages` negatif
 *    olmayan tamsayı. Aksi halde okuma BAŞARI SAYILMAZ (`MALFORMED_CASES_RESPONSE`); çağıran bunu hata olarak gösterir.
 *  - Bir sayfa okunamazsa hata aynen yükselir: önceki sayfalar tek başına "liste" sayılmaz.
 *  - Güvenlik üst sınırı (`CASE_LIST_MAX_PAGES`) aşılırsa ya da yüklenen tekil dosya sayısı sunucunun toplamından azsa
 *    `incomplete: true` döner; çağıran ekranda açık "liste eksik" uyarısı gösterir (sessiz kesme yok).
 *
 * Sayfa boyutu: sunucu `limit` için üst sınır tanımlamaz (case.controller `parseInt`); masraf kovası ucunun parça
 * boyutuyla aynı güvenli değer seçildi.
 *
 * Bilinen sınır / teknik borç: sayfalama ve süzgeçler sunucuya taşınmadı; ekran bütün dosyaları belleğe yükler ve
 * süzgeçler / sayaçlar istemcide hesaplanır (kova / çip tanımları owner kararıdır, değişmedi).
 *
 * Kullanıldığı yer: `app/(dashboard)/cases/page.tsx` fetchCases.
 */
export const CASE_LIST_PAGE_SIZE = 100;
export const CASE_LIST_MAX_PAGES = 50;

export interface CaseListPage<T> {
  data: T[];
  total: number;
  totalPages: number;
}

export interface CaseListLoad<T> {
  cases: T[];
  /** Sunucunun son yanıtta bildirdiği toplam dosya sayısı. */
  total: number;
  /** Yüklenen tekil dosya sayısı `total`'den az (üst sınır aşıldı ya da yükleme sırasında liste değişti). */
  incomplete: boolean;
}

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Yanıt gövdesini sözleşmeye karşı doğrular; bozuk / `meta`'sız gövde boş ya da tam liste SAYILMAZ (null). */
export function parseCaseListPage<T extends { id: string }>(body: unknown): CaseListPage<T> | null {
  if (!body || typeof body !== "object") return null;
  const { data, meta } = body as { data?: unknown; meta?: unknown };
  if (!Array.isArray(data)) return null;
  if (!data.every((row) => row && typeof row === "object" && typeof (row as { id?: unknown }).id === "string" && (row as { id: string }).id)) return null;
  if (!meta || typeof meta !== "object") return null;
  const { total, totalPages } = meta as { total?: unknown; totalPages?: unknown };
  if (!isCount(total) || !isCount(totalPages)) return null;
  return { data: data as T[], total, totalPages };
}

export async function loadAllCasePages<T extends { id: string }>(
  getPage: (page: number, limit: number) => Promise<unknown>,
  options?: { pageSize?: number; maxPages?: number },
): Promise<CaseListLoad<T>> {
  const pageSize = options?.pageSize ?? CASE_LIST_PAGE_SIZE;
  const maxPages = options?.maxPages ?? CASE_LIST_MAX_PAGES;
  const byId = new Map<string, T>();
  let total = 0;
  for (let page = 1; page <= maxPages; page += 1) {
    const parsed = parseCaseListPage<T>(await getPage(page, pageSize));
    // HTTP 200 ile dönen bozuk gövde başarı değildir; açık `Error` (TypeError değil → "sunucuya ulaşılamadı" sanılmaz).
    if (!parsed) throw new Error("MALFORMED_CASES_RESPONSE");
    total = parsed.total;
    for (const row of parsed.data) if (!byId.has(row.id)) byId.set(row.id, row);
    // Boş sayfa: sunucu daha fazla sayfa bildirse de ilerleme yok → döngü sürdürülmez (eksiklik aşağıda ölçülür).
    if (page >= parsed.totalPages || parsed.data.length === 0) break;
  }
  const cases = [...byId.values()];
  return { cases, total, incomplete: cases.length < total };
}
