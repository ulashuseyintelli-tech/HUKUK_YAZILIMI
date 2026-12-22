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
 *  - Yükleme sırasında kayan liste (FINAL-R01 inceleme bulgusu O-1): sunucu sırası `updatedAt desc`'tir ve sayfalar ayrı
 *    isteklerdir; arada bir dosya listeden çıkarsa satırlar kayar, toplam da azalır — sayılar tutar ama bir canlı dosya
 *    hiçbir sayfada dönmez. Kayma belirtisi: toplam sayfalar arasında değişti / son olmayan sayfa eksik dolu geldi /
 *    aynı dosya ikinci kez geldi. Belirti görülürse yükleme BİR KEZ baştan tekrarlanır; ikinci deneme de kararsızsa
 *    `incomplete: true` + `changedDuringLoad: true` döner (çağıran bunu ayrı metinle yazar). Üçüncü deneme yoktur.
 *    Üst sınıra takılan yüklemede tekrar denenmez (liste zaten eksik bildirilir). Satırlar kimlikle tekilleştirilir.
 *    Sınır: toplam değişmeden gelen BOŞ sayfa kayma belirtisi sayılmaz (yanıt kendi içinde çelişkilidir; tekrar
 *    denenmez, eksiklik yine uyarıyla yazılır). Eksik dolu sayfa ölçüsü istenen sayfa boyutudur: sunucu ileride
 *    `limit`'e üst sınır koyarsa her yükleme "kayma" sayılır (gürültülü ama sessiz değil) — o gün birlikte güncellenmeli.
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
  /** Yüklenen tekil dosya sayısı `total`'den az (üst sınır aşıldı) ya da liste iki denemede de yükleme sırasında değişti. */
  incomplete: boolean;
  /** Yalnız `true` iken bulunur: iki denemede de kayma görüldü; sayılar tutsa bile bir dosya atlanmış olabilir. */
  changedDuringLoad?: true;
}

/** Ekrandaki "liste eksik" uyarısının durumu (yükleme anındaki sayılar). */
export interface CaseListIncompleteNotice {
  loaded: number;
  total: number;
  /** Liste iki denemede de yükleme sırasında değişti (`changedDuringLoad`). */
  changed: boolean;
}

/**
 * Uyarıda gösterilecek güncel sayılar (FINAL-R01 inceleme bulgusu O-5). Kalıcı silme listeyi yeniden yüklemeden
 * yerelde daraltır; silinen her dosya hem yüklenen sayıdan hem sunucu toplamından düşer (yüklenmemiş kalan dosya
 * sayısı değişmez). `currentLoaded`: ekrandaki listenin şu anki uzunluğu.
 */
export function caseListIncompleteCounts(notice: CaseListIncompleteNotice, currentLoaded: number): { loaded: number; total: number } {
  const removed = Math.max(0, notice.loaded - currentLoaded);
  return { loaded: currentLoaded, total: Math.max(0, notice.total - removed) };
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

interface CaseListPass<T> {
  cases: T[];
  total: number;
  /** Kayma belirtisi görüldü (toplam değişti / son olmayan sayfa eksik dolu / yinelenen dosya). */
  drifted: boolean;
  /** Döngü son sayfaya varmadan güvenlik üst sınırında bitti. */
  capped: boolean;
}

/** Bütün sayfaları bir kez baştan sona okur; kayma belirtilerini ölçer (yeniden deneme kararı çağırandadır). */
async function loadCasePagesOnce<T extends { id: string }>(
  getPage: (page: number, limit: number) => Promise<unknown>,
  pageSize: number,
  maxPages: number,
): Promise<CaseListPass<T>> {
  const byId = new Map<string, T>();
  let total = 0;
  let drifted = false;
  let capped = true;
  for (let page = 1; page <= maxPages; page += 1) {
    const parsed = parseCaseListPage<T>(await getPage(page, pageSize));
    // HTTP 200 ile dönen bozuk gövde başarı değildir; açık `Error` (TypeError değil → "sunucuya ulaşılamadı" sanılmaz).
    if (!parsed) throw new Error("MALFORMED_CASES_RESPONSE");
    if (page > 1 && parsed.total !== total) drifted = true;
    total = parsed.total;
    for (const row of parsed.data) {
      if (byId.has(row.id)) drifted = true;
      else byId.set(row.id, row);
    }
    const last = page >= parsed.totalPages;
    if (!last && parsed.data.length > 0 && parsed.data.length < pageSize) drifted = true;
    // Boş sayfa: sunucu daha fazla sayfa bildirse de ilerleme yok → döngü sürdürülmez (eksiklik aşağıda ölçülür).
    if (last || parsed.data.length === 0) {
      capped = false;
      break;
    }
  }
  return { cases: [...byId.values()], total, drifted, capped };
}

export async function loadAllCasePages<T extends { id: string }>(
  getPage: (page: number, limit: number) => Promise<unknown>,
  options?: { pageSize?: number; maxPages?: number },
): Promise<CaseListLoad<T>> {
  const pageSize = options?.pageSize ?? CASE_LIST_PAGE_SIZE;
  const maxPages = options?.maxPages ?? CASE_LIST_MAX_PAGES;
  const first = await loadCasePagesOnce<T>(getPage, pageSize, maxPages);
  // Kayma yok, ya da üst sınıra takıldı (liste zaten eksik bildirilir; tekrar denenmez): önceki ölçüt aynen.
  if (!first.drifted || first.capped) return { cases: first.cases, total: first.total, incomplete: first.cases.length < first.total };
  // O-1: kayma görüldü → BİR KEZ baştan. İkinci deneme de kararsızsa sayılar tutsa bile liste güvenilir değildir.
  const { cases, total, drifted } = await loadCasePagesOnce<T>(getPage, pageSize, maxPages);
  return { cases, total, incomplete: drifted || cases.length < total, ...(drifted ? { changedDuringLoad: true as const } : {}) };
}
