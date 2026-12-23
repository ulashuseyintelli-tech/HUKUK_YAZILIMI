import { describe, expect, it, vi } from "vitest";
import { CASE_LIST_MAX_PAGES, CASE_LIST_PAGE_SIZE, caseListIncompleteCounts, loadAllCasePages, parseCaseListPage } from "../case-list-pages";

/**
 * FINAL-R01 B09-A — dosya listesinin bütün sayfalarının okunması (saf).
 * Kusur (ölçüldü, cases/page.tsx): tek istek, `meta` okunmuyor → 20'den fazla dosyada liste sessizce eksik.
 * Veriler sentetiktir.
 */
type Row = { id: string };
const rows = (count: number, from = 1): Row[] => Array.from({ length: count }, (_, i) => ({ id: `case-${from + i}` }));
/** Sunucu davranışı: istenen dilim + her yanıtta `meta`. */
const server = (all: Row[]) =>
  vi.fn((page: number, limit: number) =>
    Promise.resolve({ data: all.slice((page - 1) * limit, page * limit), meta: { total: all.length, page, limit, totalPages: Math.ceil(all.length / limit) } }),
  );

describe("parseCaseListPage — yanıt sözleşmesi", () => {
  it("geçerli gövde: satırlar + toplam + sayfa sayısı", () => {
    expect(parseCaseListPage({ data: rows(2), meta: { total: 2, page: 1, limit: 100, totalPages: 1 } })).toEqual({ data: rows(2), total: 2, totalPages: 1 });
    expect(parseCaseListPage({ data: [], meta: { total: 0, totalPages: 0 } })).toEqual({ data: [], total: 0, totalPages: 0 });
  });
  it("`meta` yok / bozuk, `data` dizi değil ya da satırda kimlik yok → null (boş ya da tam liste SAYILMAZ)", () => {
    for (const body of [
      undefined,
      null,
      "metin",
      [],
      { data: rows(1) },
      { data: rows(1), meta: null },
      { data: rows(1), meta: { total: "1", totalPages: 1 } },
      { data: rows(1), meta: { total: 1 } },
      { data: rows(1), meta: { total: 1, totalPages: 1.5 } },
      { data: rows(1), meta: { total: -1, totalPages: 1 } },
      { data: rows(1), meta: { total: Number.NaN, totalPages: 1 } },
      { data: { unexpected: true }, meta: { total: 1, totalPages: 1 } },
      { data: [{ fileNumber: "kimliksiz" }], meta: { total: 1, totalPages: 1 } },
      { data: [null], meta: { total: 1, totalPages: 1 } },
    ]) {
      expect(parseCaseListPage(body)).toBeNull();
    }
  });
});

describe("loadAllCasePages — sayfalar sırayla okunur", () => {
  it("olumlu: 25 dosya, sayfa 20 → iki istek (1, 2), 25 tekil dosya, eksik değil", async () => {
    const all = rows(25);
    const getPage = server(all);
    const loaded = await loadAllCasePages<Row>(getPage, { pageSize: 20 });
    expect(loaded).toEqual({ cases: all, total: 25, incomplete: false });
    expect(getPage.mock.calls).toEqual([[1, 20], [2, 20]]);
  });

  it("varsayılan sayfa boyutu ve üst sınır: 100 dosya / sayfa, en çok 50 sayfa; tek sayfalık liste tek istek", async () => {
    expect(CASE_LIST_PAGE_SIZE).toBe(100);
    expect(CASE_LIST_MAX_PAGES).toBe(50);
    const getPage = server(rows(5));
    expect(await loadAllCasePages<Row>(getPage)).toEqual({ cases: rows(5), total: 5, incomplete: false });
    expect(getPage.mock.calls).toEqual([[1, 100]]);
  });

  it("karşı örnek: boş büro → boş liste, eksik değil (0 dosya gerçek sıfırdır)", async () => {
    const getPage = vi.fn(() => Promise.resolve({ data: [], meta: { total: 0, page: 1, limit: 100, totalPages: 0 } }));
    expect(await loadAllCasePages<Row>(getPage)).toEqual({ cases: [], total: 0, incomplete: false });
    expect(getPage).toHaveBeenCalledTimes(1);
  });

  it("olumsuz: güvenlik üst sınırı aşılırsa sessiz kesme yok — `incomplete` ve sunucu toplamı döner", async () => {
    const all = rows(50);
    const getPage = server(all);
    const loaded = await loadAllCasePages<Row>(getPage, { pageSize: 10, maxPages: 3 });
    expect(loaded.cases).toEqual(all.slice(0, 30));
    expect(loaded.total).toBe(50);
    expect(loaded.incomplete).toBe(true);
    expect(getPage).toHaveBeenCalledTimes(3);
  });

  it("olumsuz: `meta`'sız ya da bozuk yanıt başarı sayılmaz (ilk sayfada da, sonraki sayfada da)", async () => {
    await expect(loadAllCasePages<Row>(() => Promise.resolve({ data: rows(20) }))).rejects.toThrow("MALFORMED_CASES_RESPONSE");
    await expect(loadAllCasePages<Row>(() => Promise.resolve(undefined))).rejects.toThrow("MALFORMED_CASES_RESPONSE");
    const all = rows(25);
    const good = server(all);
    const second = vi.fn((page: number, limit: number) => (page === 1 ? good(page, limit) : Promise.resolve({ data: all.slice(20) })));
    await expect(loadAllCasePages<Row>(second, { pageSize: 20 })).rejects.toThrow("MALFORMED_CASES_RESPONSE");
  });

  it("olumsuz: bir sayfa okunamazsa hata aynen yükselir; önceki sayfalar liste olarak dönmez", async () => {
    const good = server(rows(25));
    const failing = (page: number, limit: number) => (page === 1 ? good(page, limit) : Promise.reject(new Error("network down")));
    await expect(loadAllCasePages<Row>(failing, { pageSize: 20 })).rejects.toThrow("network down");
  });

  it("yükleme sırasında kayan liste: yinelenen dosya bir kez tutulur; toplamdan az kaldıysa `incomplete`", async () => {
    // 2. sayfa, 1. sayfanın son dosyasını yeniden veriyor (araya yeni kayıt girdi) → bir dosya hiç görülmedi.
    const getPage = vi.fn((page: number) =>
      Promise.resolve(page === 1 ? { data: rows(3), meta: { total: 5, totalPages: 2 } } : { data: [{ id: "case-3" }, { id: "case-4" }], meta: { total: 5, totalPages: 2 } }),
    );
    const loaded = await loadAllCasePages<Row>(getPage, { pageSize: 3 });
    expect(loaded.cases.map((c) => c.id)).toEqual(["case-1", "case-2", "case-3", "case-4"]);
    expect(loaded).toMatchObject({ total: 5, incomplete: true });
  });

  it("sunucu sayfa bildirip boş sayfa dönerse döngü sürmez; eksiklik bildirilir", async () => {
    const getPage = vi.fn((page: number) => Promise.resolve({ data: page === 1 ? rows(2) : [], meta: { total: 9, totalPages: 40 } }));
    const loaded = await loadAllCasePages<Row>(getPage, { pageSize: 2 });
    expect(getPage).toHaveBeenCalledTimes(2);
    expect(loaded).toMatchObject({ total: 9, incomplete: true });
    expect(loaded.cases).toEqual(rows(2));
  });
});

/**
 * FINAL-R01 B09-A inceleme bulgusu O-1 — yükleme sırasında kayan liste.
 * Kusur (ölçüldü): eksiklik ölçütü yalnız "yüklenen < SON yanıtın toplamı" idi. Yükleme sürerken bir dosya listeden
 * çıkarsa satırlar bir kayar, toplam da bir azalır: sayılar tutar, bir canlı dosya hiçbir sayfada dönmez, uyarı çıkmaz.
 * Kural: kayma belirtisi (toplam sayfalar arasında değişti / son olmayan sayfa eksik dolu / aynı dosya iki kez geldi)
 * görülürse yükleme BİR KEZ baştan tekrarlanır; ikinci deneme de kararsızsa `incomplete` + `changedDuringLoad` döner.
 */
describe("loadAllCasePages — yükleme sırasında kayan liste (O-1)", () => {
  type Body = { data: Row[]; meta: { total: number; totalPages: number } };
  const ids = (list: Row[]) => list.map((row) => row.id);
  const pick = (...numbers: number[]): Row[] => numbers.map((n) => ({ id: `case-${n}` }));
  /** Sıradaki yanıtları sırayla veren ikame sunucu (her çağrı bir yanıt tüketir). */
  const scripted = (bodies: Body[]) => {
    const queue = [...bodies];
    return vi.fn((_page: number, _limit: number) => {
      const next = queue.shift();
      if (!next) throw new Error("beklenmeyen fazladan istek");
      return Promise.resolve(next);
    });
  };

  it("olumlu: sayfalar arasında toplam değişirse (bir dosya listeden çıktı) baştan yükler; atlanan dosya gelir, uyarı yok", async () => {
    // 1. deneme: sayfa 1 = 1,2,3 (toplam 5); sonra dosya 2 listeden çıkar → sayfa 2 = 5 (toplam 4); dosya 4 hiç dönmedi.
    // 2. deneme: liste durağan (1,3,4,5).
    const getPage = scripted([
      { data: pick(1, 2, 3), meta: { total: 5, totalPages: 2 } },
      { data: pick(5), meta: { total: 4, totalPages: 2 } },
      { data: pick(1, 3, 4), meta: { total: 4, totalPages: 2 } },
      { data: pick(5), meta: { total: 4, totalPages: 2 } },
    ]);
    const loaded = await loadAllCasePages<Row>(getPage, { pageSize: 3 });
    expect(getPage.mock.calls).toEqual([[1, 3], [2, 3], [1, 3], [2, 3]]);
    expect(ids(loaded.cases)).toEqual(["case-1", "case-3", "case-4", "case-5"]);
    expect(loaded).toEqual({ cases: pick(1, 3, 4, 5), total: 4, incomplete: false });
    expect(loaded).not.toHaveProperty("changedDuringLoad");
  });

  it("olumlu: son olmayan sayfa eksik dolu gelirse (toplam aynı kalsa da) baştan yükler; atlanan dosya gelir", async () => {
    // 1. deneme: sayfa 1 iki satır (3 bekleniyordu), sayfa 2 = 4,5; toplam hep 4 → sayılar tutuyor ama dosya 3 yok.
    const getPage = scripted([
      { data: pick(1, 2), meta: { total: 4, totalPages: 2 } },
      { data: pick(4, 5), meta: { total: 4, totalPages: 2 } },
      { data: pick(1, 2, 3), meta: { total: 5, totalPages: 2 } },
      { data: pick(4, 5), meta: { total: 5, totalPages: 2 } },
    ]);
    const loaded = await loadAllCasePages<Row>(getPage, { pageSize: 3 });
    expect(getPage).toHaveBeenCalledTimes(4);
    expect(loaded).toEqual({ cases: pick(1, 2, 3, 4, 5), total: 5, incomplete: false });
  });

  it("olumlu: aynı dosya iki sayfada gelirse baştan yükler; ikinci deneme durağansa liste tam ve tekildir", async () => {
    const getPage = scripted([
      { data: pick(1, 2, 3), meta: { total: 5, totalPages: 2 } },
      { data: pick(3, 4), meta: { total: 5, totalPages: 2 } },
      { data: pick(1, 2, 3), meta: { total: 5, totalPages: 2 } },
      { data: pick(4, 5), meta: { total: 5, totalPages: 2 } },
    ]);
    const loaded = await loadAllCasePages<Row>(getPage, { pageSize: 3 });
    expect(getPage).toHaveBeenCalledTimes(4);
    expect(loaded).toEqual({ cases: pick(1, 2, 3, 4, 5), total: 5, incomplete: false });
    expect(new Set(ids(loaded.cases)).size).toBe(loaded.cases.length);
  });

  it("olumsuz: ikinci deneme de kararsızsa üçüncü deneme yok; sayılar tutsa bile `incomplete` + `changedDuringLoad`, satırlar tekil", async () => {
    // Her denemede aynı kayma: yüklenen 4 = son toplam 4 (eski ölçüte göre "tam"), oysa bir dosya atlandı.
    const drifting = (page: number): Body =>
      page === 1 ? { data: pick(1, 2, 3), meta: { total: 5, totalPages: 2 } } : { data: pick(5), meta: { total: 4, totalPages: 2 } };
    const getPage = vi.fn((page: number, _limit: number) => Promise.resolve(drifting(page)));
    const loaded = await loadAllCasePages<Row>(getPage, { pageSize: 3 });
    expect(getPage.mock.calls).toEqual([[1, 3], [2, 3], [1, 3], [2, 3]]);
    expect(loaded).toEqual({ cases: pick(1, 2, 3, 5), total: 4, incomplete: true, changedDuringLoad: true });
    expect(new Set(ids(loaded.cases)).size).toBe(loaded.cases.length);
  });

  it("karşı örnek: durağan çok sayfalı liste tek denemede yüklenir; son sayfanın kısa olması kayma sayılmaz", async () => {
    const getPage = server(rows(7));
    const loaded = await loadAllCasePages<Row>(getPage, { pageSize: 3 });
    expect(getPage.mock.calls).toEqual([[1, 3], [2, 3], [3, 3]]);
    expect(loaded).toEqual({ cases: rows(7), total: 7, incomplete: false });
    expect(loaded).not.toHaveProperty("changedDuringLoad");
  });

  it("karşı örnek: güvenlik üst sınırı aşıldıysa kayma görülse de baştan yüklemez (liste zaten eksik bildirilir)", async () => {
    const getPage = vi.fn((page: number, _limit: number) =>
      Promise.resolve({ data: pick(page * 2 - 1, page * 2), meta: { total: 40 + page, totalPages: 20 } }));
    const loaded = await loadAllCasePages<Row>(getPage, { pageSize: 2, maxPages: 3 });
    expect(getPage).toHaveBeenCalledTimes(3);
    expect(loaded.cases).toEqual(pick(1, 2, 3, 4, 5, 6));
    expect(loaded).toMatchObject({ total: 43, incomplete: true });
    expect(loaded).not.toHaveProperty("changedDuringLoad");
  });
});

/** FINAL-R01 inceleme bulgusu O-5 — yerel (kalıcı) silmeden sonra uyarı sayıları. */
describe("caseListIncompleteCounts — uyarı sayıları ekrandaki listeden türetilir (O-5)", () => {
  const notice = { loaded: 25, total: 30, changed: false };
  it("silme yokken yükleme anındaki sayılar aynen; silinen her dosya hem yüklenenden hem toplamdan düşer", () => {
    expect(caseListIncompleteCounts(notice, 25)).toEqual({ loaded: 25, total: 30 });
    expect(caseListIncompleteCounts(notice, 24)).toEqual({ loaded: 24, total: 29 });
    expect(caseListIncompleteCounts(notice, 22)).toEqual({ loaded: 22, total: 27 });
  });
  it("sınır: sayılar eksiye düşmez; liste beklenenden uzunsa toplam değişmez", () => {
    expect(caseListIncompleteCounts({ loaded: 3, total: 2, changed: true }, 0)).toEqual({ loaded: 0, total: 0 });
    expect(caseListIncompleteCounts(notice, 26)).toEqual({ loaded: 26, total: 30 });
  });
});
