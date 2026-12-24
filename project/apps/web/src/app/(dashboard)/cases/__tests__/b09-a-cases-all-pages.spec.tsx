import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import CasesPage from '../page';
import { api } from '@/lib/api';

/**
 * FINAL-R01 B09-A — takip listesi sunucunun BÜTÜN sayfalarını yükler.
 *
 * Kusur (ölçüldü): ekran `GET /cases` ucunu sayfa / sınır vermeden bir kez çağırıyor ve `meta` alanını okumuyordu;
 * sunucunun varsayılan sayfası 20 dosyadır. 20'den fazla dosyası olan büroda liste, sayaçlar ve süzgeçler yalnız
 * ilk 20 dosya üzerinden hesaplanıyor, eksik olduğu ekranda hiçbir yerde yazmıyordu.
 *
 * Kural: `meta` okunur, sayfalar sırayla çekilir; `meta` yoksa / bozuksa ya da bir sayfa okunamazsa yükleme BAŞARI
 * sayılmaz; yüklenen dosya sayısı sunucunun toplamından azsa ekranda açık "liste eksik" uyarısı çıkar.
 * Süzgeç ve çip anlamları değişmez (kova kuralı: lib/case-expense-buckets).
 *
 * Ölçülen katman: gerçek sayfa (jsdom); `api` ikamedir ve sunucunun sayfalama davranışını taklit eder. Veriler sentetiktir.
 */
vi.mock('@/lib/api', () => ({
  api: { get: vi.fn(), getLawyers: vi.fn(), getCases: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
}));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(''),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}));

const mocked = api as unknown as { get: ReturnType<typeof vi.fn>; getLawyers: ReturnType<typeof vi.fn>; getCases: ReturnType<typeof vi.fn> };

type Row = { id: string; fileNumber: string; type: string; status: string; debtors: never[]; createdAt: string };
const rows = (count: number): Row[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `case-${i + 1}`, fileNumber: `SENT-${i + 1}/1`, type: 'ICRA', status: 'ACTIVE', debtors: [], createdAt: '2026-08-01T10:00:00.000Z',
  }));
/** Sunucu davranışı: varsayılan sayfa 20; `page` / `limit` verilirse o dilim; `meta` her yanıtta. */
const serverPaging = (all: Row[]) => (params?: { page?: number; limit?: number }) => {
  const limit = params?.limit ?? 20;
  const page = params?.page ?? 1;
  return Promise.resolve({
    data: all.slice((page - 1) * limit, page * limit),
    meta: { total: all.length, page, limit, totalPages: Math.ceil(all.length / limit) },
  });
};

let bucketCalls: string[] = [];
function applyDefaults(overdueIds: string[] = []) {
  mocked.getLawyers.mockResolvedValue([]);
  mocked.get.mockImplementation((url: string) => {
    const u = String(url);
    if (u.startsWith('/expense-requests/case-buckets')) {
      bucketCalls.push(u);
      const asked = decodeURIComponent(u.split('caseIds=')[1] ?? '').split(',');
      return Promise.resolve({ data: asked.filter((id) => overdueIds.includes(id)).map((caseId) => ({ caseId, statuses: ['OVERDUE'], overdue: true })) });
    }
    if (u.startsWith('/lookups')) return Promise.resolve({ data: { data: { risk: [], asama: [] } } });
    if (u.startsWith('/cases/stats')) return Promise.resolve({ data: { ownerless: 0, legalResponsibleMissing: 0 } });
    return Promise.resolve({ data: { data: [] } });
  });
}

const norm = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim();
const shownCount = (all: Row[]) => all.filter((c) => screen.queryByText(c.fileNumber)).length;
/**
 * Düğmeler metinlerinden bulunur: `getByRole(..., { name })` bütün satır ve panel düğmelerinin erişilebilir adını
 * hesaplar; 25 satırlık listede testin süresinin yarısından fazlasını bu alıyordu ve yavaş CI makinesinde 5 sn aşılıyordu.
 */
const buttons = () => Array.from(document.querySelectorAll('button'));
const buttonByText = (label: string) => {
  const hits = buttons().filter((b) => norm(b.textContent) === label);
  if (hits.length !== 1) throw new Error(`düğme sayısı ${hits.length}: ${label}`);
  return hits[0];
};
const chip = (label: string) => {
  const hit = buttons().find((b) => norm(b.textContent).replace(/\d+$/, '') === label);
  if (!hit) throw new Error(`çip yok: ${label}`);
  return hit;
};
const chipCount = (label: string) => norm(chip(label).textContent).slice(label.length);
async function showOverdueChip() {
  fireEvent.click(buttonByText('Filtre Ekle'));
  const option = screen.getAllByText('Masraf Süresi Geçti').map((el) => el.closest('label')).find(Boolean);
  if (!option) throw new Error('panel seçeneği yok: Masraf Süresi Geçti');
  fireEvent.click(option.querySelector('input[type="checkbox"]')!);
  fireEvent.click(buttonByText('Filtre Ekle'));
}
const alertTexts = () => screen.queryAllByRole('alert').map((a) => norm(a.textContent));

beforeEach(() => {
  vi.clearAllMocks();
  bucketCalls = [];
});
afterEach(() => { cleanup(); localStorage.clear(); });

describe('takip listesi bütün sayfaları yükler', () => {
  it('olumlu: 25 dosyalı büroda liste 25 satır; sayaçlar 25 dosya üzerinden; "liste eksik" uyarısı yok', async () => {
    const all = rows(25);
    applyDefaults(all.map((c) => c.id));
    mocked.getCases.mockImplementation(serverPaging(all));
    render(<CasesPage />);

    await screen.findByText('SENT-1/1');
    await waitFor(() => expect(shownCount(all)).toBe(25));
    expect(screen.getByText(/^25 takip/)).toBeTruthy();
    await showOverdueChip();
    await waitFor(() => expect(chipCount('Masraf Süresi Geçti')).toBe('25'));
    expect(screen.queryByTestId('cases-list-incomplete-notice')).toBeNull();
    // Mevcut süzgeç anlamı aynen: çip listeyi kendi kümesine süzer (25 dosyanın hepsi)
    fireEvent.click(chip('Masraf Süresi Geçti'));
    await waitFor(() => expect(shownCount(all)).toBe(25));
  });

  it('olumlu: 120 dosya — sayfalar sırayla istenir; masraf kovası çağrısı en çok 100 kimlikli parçalara bölünür', async () => {
    const all = rows(120);
    applyDefaults([]);
    mocked.getCases.mockImplementation(serverPaging(all));
    render(<CasesPage />);

    await screen.findByText('SENT-1/1');
    await waitFor(() => expect(screen.getByText(/^120 takip/)).toBeTruthy());
    const pages = mocked.getCases.mock.calls.map(([params]) => (params as { page?: number }).page);
    expect(pages).toEqual([1, 2]);
    const limits = new Set(mocked.getCases.mock.calls.map(([params]) => (params as { limit?: number }).limit));
    expect([...limits]).toEqual([100]);
    await waitFor(() => expect(bucketCalls).toHaveLength(2));
    const asked = bucketCalls.map((u) => decodeURIComponent(u.split('caseIds=')[1]).split(','));
    expect(asked.map((ids) => ids.length)).toEqual([100, 20]);
    expect(new Set(asked.flat()).size).toBe(120);
  });

  it('karşı örnek: tek sayfalık büro (5 dosya) tek istekle yüklenir; uyarı yok', async () => {
    const all = rows(5);
    applyDefaults([]);
    mocked.getCases.mockImplementation(serverPaging(all));
    render(<CasesPage />);

    await screen.findByText('SENT-1/1');
    await waitFor(() => expect(shownCount(all)).toBe(5));
    expect(mocked.getCases).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('cases-list-incomplete-notice')).toBeNull();
    expect(alertTexts()).toEqual([]);
  });
});

describe('eksik ya da doğrulanamayan liste sessizce başarı sayılmaz', () => {
  it('olumsuz: `meta` yoksa satırlar başarı gibi gösterilmez; görünür hata çıkar', async () => {
    const all = rows(20);
    applyDefaults([]);
    mocked.getCases.mockResolvedValue({ data: all });
    render(<CasesPage />);

    await waitFor(() => expect(alertTexts().some((t) => /Takipler yüklenemedi/.test(t))).toBe(true));
    expect(shownCount(all)).toBe(0);
    expect(screen.queryByText('Takip bulunamadı')).toBeNull();
  });

  it('olumsuz: bozuk `meta` (sayı olmayan toplam / sayfa sayısı) da okuma hatasıdır', async () => {
    const all = rows(20);
    applyDefaults([]);
    mocked.getCases.mockResolvedValue({ data: all, meta: { total: '25', totalPages: null } });
    render(<CasesPage />);

    await waitFor(() => expect(alertTexts().some((t) => /Takipler yüklenemedi/.test(t))).toBe(true));
    expect(shownCount(all)).toBe(0);
  });

  it('olumsuz: ikinci sayfa okunamazsa ilk sayfa tek başına liste sayılmaz', async () => {
    const all = rows(120);
    applyDefaults([]);
    const paging = serverPaging(all);
    mocked.getCases.mockImplementation((params?: { page?: number; limit?: number }) =>
      (params?.page ?? 1) >= 2 ? Promise.reject(new Error('network down')) : paging(params));
    render(<CasesPage />);

    await waitFor(() => expect(alertTexts().some((t) => /Takipler yüklenemedi/.test(t))).toBe(true));
    expect(shownCount(all)).toBe(0);
    expect(screen.queryByText('Takip bulunamadı')).toBeNull();
  });

  it('olumsuz: yüklenen dosya sunucunun toplamından azsa açık "liste eksik" uyarısı çıkar (sessiz kesme yok)', async () => {
    const all = rows(25);
    applyDefaults([]);
    // Sunucu toplamı 30 bildiriyor ama sayfalar yalnız 25 dosya veriyor (ör. yükleme sırasında değişen liste).
    mocked.getCases.mockImplementation((params?: { page?: number; limit?: number }) =>
      serverPaging(all)(params).then((body) => ({ ...body, meta: { ...body.meta, total: 30 } })));
    render(<CasesPage />);

    const notice = await screen.findByTestId('cases-list-incomplete-notice');
    expect(norm(notice.textContent)).toMatch(/Liste eksik/);
    expect(norm(notice.textContent)).toContain('30');
    expect(norm(notice.textContent)).toContain('25');
    expect(shownCount(all)).toBe(25);
  });
});

/**
 * FINAL-R01 inceleme bulguları O-1 / O-5.
 * O-1: yükleme sırasında bir dosya listeden çıkarsa satırlar bir kayar, toplam da bir azalır; sayılar tuttuğu için
 *      atlanan canlı dosya uyarısız kayboluyordu. Kural: kayma görülürse yükleme bir kez baştan tekrarlanır; ikinci
 *      deneme de kararsızsa açık uyarı çıkar (sessiz eksik liste yok).
 * O-5: kalıcı silme listeyi yerelde daraltır; "Liste eksik" uyarısındaki sayılar eski hâliyle kalıyordu.
 */
describe('yükleme sırasında değişen liste ve yerel silme (O-1 / O-5)', () => {
  /** `removed` sırasındaki dosya listeden çıkmış gibi davranan sunucu (sıra korunur, toplam bir azalır). */
  const without = (all: Row[], removedId: string) => serverPaging(all.filter((c) => c.id !== removedId));
  /** 120 satırlık liste iki kez çekilir; tam koşuda (paralel yük) varsayılan 5 sn / 1 sn beklemeler yetmeyebilir. */
  const HEAVY_LIST_TIMEOUT_MS = 20_000;
  const rowOf = (fileNumber: string) => {
    const row = screen.getByText(fileNumber).closest('tr');
    if (!row) throw new Error(`satır yok: ${fileNumber}`);
    return row;
  };

  it('O-1 olumlu: sayfalar arasında bir dosya listeden çıkarsa liste baştan yüklenir; atlanan dosya görünür, uyarı yok', async () => {
    const all = rows(120);
    applyDefaults([]);
    // 1. istek (sayfa 1) eski listeyi görür; sonraki bütün istekler dosya 1'siz listeyi görür.
    let calls = 0;
    mocked.getCases.mockImplementation((params?: { page?: number; limit?: number }) => {
      calls += 1;
      return calls === 1 ? serverPaging(all)(params) : without(all, 'case-1')(params);
    });
    render(<CasesPage />);

    await waitFor(() => expect(screen.getByText(/^119 takip/)).toBeTruthy(), { timeout: HEAVY_LIST_TIMEOUT_MS / 2 });
    const pages = mocked.getCases.mock.calls.map(([params]) => (params as { page?: number }).page);
    expect(pages).toEqual([1, 2, 1, 2]);
    // Eski davranışta dosya 101 hiçbir sayfada dönmüyor, listeden çıkan dosya 1 ise ekranda kalıyordu.
    expect(screen.queryByText('SENT-101/1')).toBeTruthy();
    expect(screen.queryByText('SENT-1/1')).toBeNull();
    expect(screen.queryByTestId('cases-list-incomplete-notice')).toBeNull();
  }, HEAVY_LIST_TIMEOUT_MS);

  it('O-1 olumsuz: ikinci denemede de liste değişirse açık uyarı çıkar; uyarı "N dosyadan N tanesi" demez', async () => {
    const all = rows(120);
    applyDefaults([]);
    // Her denemede sayfa 1 eski listeyi, sayfa 2 bir dosya eksilmiş listeyi görür (liste sürekli değişiyor).
    mocked.getCases.mockImplementation((params?: { page?: number; limit?: number }) =>
      (params?.page ?? 1) === 1 ? serverPaging(all)(params) : without(all, 'case-1')(params));
    render(<CasesPage />);

    const notice = await screen.findByTestId('cases-list-incomplete-notice', undefined, { timeout: HEAVY_LIST_TIMEOUT_MS / 2 });
    const text = norm(notice.textContent);
    expect(text).toMatch(/^Liste eksik olabilir/);
    expect(text).toMatch(/yükleme sırasında dosya listesi değişti/);
    expect(text).toContain('119 dosya yüklendi');
    expect(text).not.toMatch(/toplam 119 dosyadan 119 tanesi/);
    expect(mocked.getCases).toHaveBeenCalledTimes(4);
    expect(screen.getByText(/^119 takip/)).toBeTruthy();
  }, HEAVY_LIST_TIMEOUT_MS);

  it('O-5: kalıcı silmeden sonra "Liste eksik" uyarısındaki sayılar da düşer (tek dosya, sonra toplu)', async () => {
    const all = rows(25);
    applyDefaults([]);
    mocked.getCases.mockImplementation((params?: { page?: number; limit?: number }) =>
      serverPaging(all)(params).then((body) => ({ ...body, meta: { ...body.meta, total: 30 } })));
    (api as unknown as { delete: ReturnType<typeof vi.fn> }).delete.mockResolvedValue({});
    render(<CasesPage />);

    const notice = () => norm(screen.getByTestId('cases-list-incomplete-notice').textContent);
    await screen.findByTestId('cases-list-incomplete-notice');
    expect(notice()).toMatch(/toplam 30 dosyadan 25 tanesi yüklendi/);

    // Tek dosya: satır menüsü → Sil / Arşivle → Kalıcı Sil
    const menuButton = rowOf('SENT-3/1').querySelector('td:last-child button');
    if (!menuButton) throw new Error('satır menüsü yok');
    fireEvent.click(menuButton);
    fireEvent.click(screen.getByText('Sil / Arşivle'));
    fireEvent.click(screen.getByRole('button', { name: 'Kalıcı Sil' }));
    await waitFor(() => expect(screen.queryByText('SENT-3/1')).toBeNull());
    expect(notice()).toMatch(/toplam 29 dosyadan 24 tanesi yüklendi/);

    // Toplu: iki dosya seç → Sil → onay
    for (const fileNumber of ['SENT-5/1', 'SENT-6/1']) {
      const box = rowOf(fileNumber).querySelector('input[type="checkbox"]');
      if (!box) throw new Error(`seçim kutusu yok: ${fileNumber}`);
      fireEvent.click(box);
    }
    fireEvent.click(screen.getByTitle('Sil'));
    fireEvent.click(screen.getByRole('button', { name: '2 Dosyayı Sil' }));
    await waitFor(() => expect(screen.queryByText('SENT-6/1')).toBeNull());
    expect(screen.queryByText('SENT-5/1')).toBeNull();
    expect(notice()).toMatch(/toplam 27 dosyadan 22 tanesi yüklendi/);
    // Karşı örnek: silme yeniden yükleme başlatmaz (yerel daraltma aynen).
    expect(mocked.getCases).toHaveBeenCalledTimes(1);
  });
});
