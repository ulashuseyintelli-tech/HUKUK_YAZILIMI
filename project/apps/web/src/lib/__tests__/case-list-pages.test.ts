import { describe, expect, it, vi } from "vitest";
import { CASE_LIST_MAX_PAGES, CASE_LIST_PAGE_SIZE, loadAllCasePages, parseCaseListPage } from "../case-list-pages";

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
