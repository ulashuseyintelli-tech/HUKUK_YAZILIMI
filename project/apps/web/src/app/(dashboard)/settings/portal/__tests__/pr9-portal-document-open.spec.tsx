import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import PortalManagementPage from '../page';
import { api } from '@/lib/api';

/**
 * F09 R03 PR-9 (tercih 13) — büro bekleyen belgeyi "Aç" ile görerek karar verir.
 *
 * Ölçülenler:
 *  - "Aç" büro kapsamlı görüntüleme ucunu blob olarak okur; karar isteği (onay / ret) GÖNDERMEZ;
 *  - yalnız güvenle gösterilebilen türler (PDF, PNG, JPEG) yeni sekmede, SABİT türle sarılmış blob olarak açılır;
 *    tür kararı sunucunun bildirdiği türe göredir, dosya adına ya da müvekkil beyanına göre değil;
 *  - diğer her tür (Word, beklenmeyen tür) ve sekme açılamaması indirme olur;
 *  - object URL serbest bırakılır (sekme kapanınca / üst sürede; indirmede hemen);
 *  - boş / JSON gövde ve istek hatası (403 / 404 / ağ) sekme ya da indirme üretmez; hata görünür olur,
 *    liste ve karar düğmeleri yerinde kalır.
 * Bütün veri sentetiktir.
 */

vi.mock('@/lib/api', () => ({
  api: { get: vi.fn(), post: vi.fn() },
}));

const mocked = api as unknown as {
  get: ReturnType<typeof vi.fn<(url: string, options?: unknown) => Promise<unknown>>>;
  post: ReturnType<typeof vi.fn>;
};

const doc = (over: Record<string, unknown> = {}) => ({
  id: 'd1', type: 'VEKALET', title: 'Sentetik belge', fileName: 'sentetik.pdf', fileSize: 1024, createdAt: '2026-08-01T10:00:00.000Z',
  client: { id: 'c1', displayName: 'Sentetik Müvekkil' }, case: { id: 'k1', fileNumber: 'SENTETIK-2026/1' }, ...over,
});

type FakeTab = { closed: boolean; opener: unknown; close: ReturnType<typeof vi.fn>; location: { replace: ReturnType<typeof vi.fn> } };
let tab: FakeTab;
let openSpy: ReturnType<typeof vi.fn>;
let createObjectURL: ReturnType<typeof vi.fn<(blob: Blob) => string>>;
let revokeObjectURL: ReturnType<typeof vi.fn>;
let anchorClick: ReturnType<typeof vi.spyOn>;
let downloads: Array<{ name: string | null; href: string }>;
let intervals: Array<() => void>;
const originalOpen = window.open;
const originalCreate = window.URL.createObjectURL;
const originalRevoke = window.URL.revokeObjectURL;

function routeApi(content: () => Promise<unknown>, docs: unknown[] = [doc()]) {
  mocked.get.mockImplementation((url: string) => {
    const u = String(url);
    if (u.includes('/documents/pending')) return Promise.resolve({ data: docs });
    if (u.endsWith('/content')) return content();
    return Promise.resolve({ data: [] });
  });
  mocked.post.mockResolvedValue({ data: {} });
}
const blobOf = (type: string, text = 'sentetik icerik') => new Blob([text], { type });
const httpError = (status: number, body: Record<string, unknown>) => Object.assign(new Error(String(body.message ?? 'İndirme hatası')), { status, body });

async function clickOpen() {
  render(<PortalManagementPage />);
  fireEvent.click(await screen.findByRole('button', { name: 'Aç' }));
}
const contentCalls = () => mocked.get.mock.calls.filter(call => String(call[0]).endsWith('/content'));
function expectListIntact() {
  expect(screen.getByText('sentetik.pdf')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Onayla' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Reddet' })).toBeTruthy();
  expect(screen.queryByText('Bekleyen belge yok')).toBeNull();
  expect(mocked.post).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  tab = { closed: false, opener: window, close: vi.fn(() => { tab.closed = true; }), location: { replace: vi.fn() } };
  openSpy = vi.fn(() => tab);
  window.open = openSpy as unknown as typeof window.open;
  let counter = 0;
  createObjectURL = vi.fn((_blob: Blob) => `blob:sentetik-${++counter}`);
  revokeObjectURL = vi.fn();
  window.URL.createObjectURL = createObjectURL as unknown as typeof window.URL.createObjectURL;
  window.URL.revokeObjectURL = revokeObjectURL as unknown as typeof window.URL.revokeObjectURL;
  downloads = [];
  anchorClick = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    downloads.push({ name: this.getAttribute('download'), href: this.getAttribute('href') ?? '' });
  });
  intervals = [];
  // Yalnız sayfanın object URL yoklaması (2 sn) yakalanır; test kitaplığının kendi zamanlayıcıları gerçek kalır.
  const realSetInterval = window.setInterval.bind(window);
  vi.spyOn(window, 'setInterval').mockImplementation(((fn: () => void, delay?: number, ...rest: unknown[]) => {
    if (delay !== 2000) return realSetInterval(fn, delay, ...rest);
    intervals.push(fn); return -intervals.length;
  }) as unknown as typeof window.setInterval);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.open = originalOpen;
  window.URL.createObjectURL = originalCreate;
  window.URL.revokeObjectURL = originalRevoke;
});

describe('F09 R03 PR-9 — bekleyen belgede "Aç"', () => {
  it('PDF: görüntüleme ucu blob olarak okunur, sabit türlü blob yeni sekmede açılır; karar isteği gitmez', async () => {
    routeApi(() => Promise.resolve({ data: blobOf('application/pdf; charset=binary') }));
    await clickOpen();
    await waitFor(() => expect(tab.location.replace).toHaveBeenCalledWith('blob:sentetik-1'));
    expect(mocked.get).toHaveBeenCalledWith('/portal/admin/documents/d1/content', { responseType: 'blob' });
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalledWith('', '_blank');
    expect(tab.opener).toBeNull();
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(createObjectURL.mock.calls[0][0].type).toBe('application/pdf');
    expect(downloads).toEqual([]);
    expect(tab.close).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();
    expectListIntact();
  });

  it.each([
    ['sentetik.png', 'image/png'],
    ['sentetik.JPG', 'image/jpeg'],
    ['sentetik.jpeg', 'image/jpeg'],
  ])('görsel %s (%s) yeni sekmede sabit türle açılır', async (fileName, type) => {
    routeApi(() => Promise.resolve({ data: blobOf(type) }), [doc({ fileName })]);
    render(<PortalManagementPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Aç' }));
    await waitFor(() => expect(tab.location.replace).toHaveBeenCalledTimes(1));
    expect(createObjectURL.mock.calls[0][0].type).toBe(type);
    expect(downloads).toEqual([]);
  });

  it('object URL sekme kapanınca serbest bırakılır; açıkken bırakılmaz', async () => {
    routeApi(() => Promise.resolve({ data: blobOf('application/pdf') }));
    await clickOpen();
    await waitFor(() => expect(tab.location.replace).toHaveBeenCalled());
    expect(intervals).toHaveLength(1);
    intervals[0]();
    expect(revokeObjectURL).not.toHaveBeenCalled();
    tab.closed = true;
    intervals[0]();
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:sentetik-1');
  });

  it('sekme hiç kapanmasa da object URL üst sürede serbest bırakılır', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    routeApi(() => Promise.resolve({ data: blobOf('application/pdf') }));
    await clickOpen();
    await waitFor(() => expect(tab.location.replace).toHaveBeenCalled());
    now.mockReturnValue(1_000_000 + 10 * 60 * 1000 - 1);
    intervals[0]();
    expect(revokeObjectURL).not.toHaveBeenCalled();
    now.mockReturnValue(1_000_000 + 10 * 60 * 1000);
    intervals[0]();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:sentetik-1');
  });

  it('Word belgesi sekmede açılmaz: sekme hiç istenmez, doğrulanmış indirme olur ve object URL hemen bırakılır', async () => {
    routeApi(() => Promise.resolve({ data: blobOf('application/octet-stream') }), [doc({ fileName: 'sentetik.docx' })]);
    render(<PortalManagementPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Aç' }));
    await waitFor(() => expect(downloads).toHaveLength(1));
    expect(openSpy).not.toHaveBeenCalled();
    expect(downloads[0]).toEqual({ name: 'sentetik.docx', href: 'blob:sentetik-1' });
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:sentetik-1');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(mocked.post).not.toHaveBeenCalled();
  });

  it.each([
    ['text/html'],
    ['image/svg+xml'],
    ['application/octet-stream'],
    [''],
  ])('adı .pdf olsa da sunucu türü "%s" ise sekmede AÇILMAZ: sekme kapatılır, indirme olur', async type => {
    routeApi(() => Promise.resolve({ data: blobOf(type) }));
    await clickOpen();
    await waitFor(() => expect(downloads).toHaveLength(1));
    expect(tab.location.replace).not.toHaveBeenCalled();
    expect(tab.close).toHaveBeenCalled();
    expect(downloads[0].name).toBe('sentetik.pdf');
    expect(revokeObjectURL).toHaveBeenCalledWith(downloads[0].href);
    expect(intervals).toHaveLength(0);
  });

  it('açılır pencere engellenirse (sekme alınamadı) belge indirme olarak sunulur', async () => {
    openSpy.mockReturnValue(null);
    routeApi(() => Promise.resolve({ data: blobOf('application/pdf') }));
    await clickOpen();
    await waitFor(() => expect(downloads).toHaveLength(1));
    expect(downloads[0].name).toBe('sentetik.pdf');
    expect(revokeObjectURL).toHaveBeenCalledWith(downloads[0].href);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([
    ['boş gövde', () => Promise.resolve({ data: undefined })],
    ['sıfır bayt', () => Promise.resolve({ data: new Blob([], { type: 'application/pdf' }) })],
    ['JSON hata gövdesi (HTTP 200)', () => Promise.resolve({ data: blobOf('application/json', '{"message":"x"}') })],
    ['blob olmayan gövde', () => Promise.resolve({ data: { message: 'x' } })],
  ] as Array<[string, () => Promise<unknown>]>)('%s: sekme / indirme YOK, görünür hata; liste ve karar düğmeleri yerinde', async (_label, content) => {
    routeApi(content);
    await clickOpen();
    expect((await screen.findByRole('alert')).textContent).toBe('Sunucudan geçerli bir belge alınamadı; belge açılmadı.');
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(tab.location.replace).not.toHaveBeenCalled();
    expect(tab.close).toHaveBeenCalled();
    expect(downloads).toEqual([]);
    expectListIntact();
  });

  it.each([
    [404, { statusCode: 404, message: 'Belge bulunamadı' }, 'Belge bulunamadı ya da bu belgeyi görme yetkiniz yok.'],
    [403, { code: 'CLIENT_READ_DENIED' }, 'Bu belgeyi açma yetkiniz yok.'],
    [500, {}, 'Belge açılamadı.'],
  ] as Array<[number, Record<string, unknown>, string]>)('sunucu %s: görünür hata, sekme kapatılır; "bekleyen belge yok" YAZILMAZ', async (status, body, text) => {
    routeApi(() => Promise.reject(httpError(status, body)));
    await clickOpen();
    expect((await screen.findByTestId('pending-doc-open-error-d1')).textContent).toBe(text);
    expect(tab.close).toHaveBeenCalled();
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(downloads).toEqual([]);
    expectListIntact();
  });

  it('hata sonrası yeniden deneme başarılı olursa hata kalkar', async () => {
    let attempt = 0;
    routeApi(() => (++attempt === 1 ? Promise.reject(httpError(404, { message: 'Belge bulunamadı' })) : Promise.resolve({ data: blobOf('application/pdf') })));
    await clickOpen();
    await screen.findByRole('alert');
    tab.closed = false;
    fireEvent.click(screen.getByRole('button', { name: 'Aç' }));
    await waitFor(() => expect(tab.location.replace).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(contentCalls()).toHaveLength(2);
  });

  it('istek sürerken düğme "Açılıyor…" olur ve ikinci tıklama ikinci istek göndermez', async () => {
    let resolve!: (value: unknown) => void;
    routeApi(() => new Promise(r => { resolve = r; }));
    await clickOpen();
    const busy = await screen.findByRole('button', { name: 'Açılıyor…' });
    expect((busy as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(busy);
    expect(contentCalls()).toHaveLength(1);
    expect(openSpy).toHaveBeenCalledTimes(1);
    resolve({ data: blobOf('application/pdf') });
    await screen.findByRole('button', { name: 'Aç' });
    expect(tab.location.replace).toHaveBeenCalledTimes(1);
  });

  it('bir belgenin hatası diğer satıra yazılmaz', async () => {
    routeApi(() => Promise.reject(httpError(404, { message: 'Belge bulunamadı' })), [doc(), doc({ id: 'd2', title: 'İkinci', fileName: 'ikinci.pdf' })]);
    render(<PortalManagementPage />);
    fireEvent.click((await screen.findAllByRole('button', { name: 'Aç' }))[1]);
    expect(await screen.findByTestId('pending-doc-open-error-d2')).toBeTruthy();
    expect(screen.queryByTestId('pending-doc-open-error-d1')).toBeNull();
    expect(mocked.get).toHaveBeenCalledWith('/portal/admin/documents/d2/content', { responseType: 'blob' });
  });
});
