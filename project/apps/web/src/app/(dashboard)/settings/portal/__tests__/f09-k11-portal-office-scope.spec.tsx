import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import PortalManagementPage from '../page';
import { api } from '@/lib/api';

/**
 * F09 R03 K11 (= K-EK-19) — Portal Yönetimi ekranı tek erişim kuralını doğru anlatır.
 *
 * Sunucu listeleri artık kullanıcının dosya görevine göre süzer; dosyası olmayan müvekkilin mesajını ve belge satırını
 * yalnız portal erişimini yöneten yetkili görür (`clientHasCase: false`), yazma ve belge kararı dosya açılana kadar
 * kapalıdır. Ölçülenler: listenin kapsamı söylenir; dosyasız müvekkilde düğmeler ve yazma alanı yerine neden + ne
 * yapılacağı görünür; okuma ve okundu çalışır; sunucu reddi sessizce yutulmaz. Bütün veri sentetiktir.
 */

vi.mock('@/lib/api', () => ({
  api: { get: vi.fn(), post: vi.fn() },
}));

const mocked = api as unknown as { get: ReturnType<typeof vi.fn<(url: string) => Promise<unknown>>>; post: ReturnType<typeof vi.fn> };

const SCOPE_NOTE = 'Yalnız görevli olduğunuz dosyaların müvekkilleri listelenir. Hiç dosyası olmayan müvekkili portal erişimini yöneten yetkili görür.';
const NO_CASE_DOCUMENT = 'Müvekkilin dosyası yok. Belgeyi açmak ve karara bağlamak için önce bu müvekkille dosya açın.';
const NO_CASE_MESSAGE = 'Bu müvekkilin dosyası yok; mesajları yalnız okuyabilirsiniz. Yanıt yazmak için önce bu müvekkille dosya açın.';
const READ_DENIED = 'Portal mesajlarını ve belgelerini görme yetkiniz yok.';

const doc = (over: Record<string, unknown> = {}) => ({
  id: 'd1', type: 'VEKALET', title: 'Sentetik belge', fileName: 'sentetik.pdf', fileSize: 1024, createdAt: '2026-08-01T10:00:00.000Z',
  client: { id: 'c1', displayName: 'Dosyalı Müvekkil' }, case: { id: 'k1', fileNumber: 'SENTETIK-2026/1' }, clientHasCase: true, ...over,
});
const NO_CASE_DOC = doc({ id: 'd2', title: 'Dosyasız belge', fileName: 'dosyasiz.pdf', client: { id: 'c2', displayName: 'Dosyasız Müvekkil' }, case: null, clientHasCase: false });
const CLIENTS = [
  { id: 'c1', displayName: 'Dosyalı Müvekkil', type: 'PERSON', unreadCount: 0, clientHasCase: true },
  { id: 'c2', displayName: 'Dosyasız Müvekkil', type: 'PERSON', unreadCount: 1, clientHasCase: false },
];
const MESSAGES = { messages: [{ id: 'm1', content: 'Sentetik soru', senderType: 'CLIENT', senderName: 'Sentetik', isRead: false, createdAt: '2026-08-01T10:00:00.000Z' }] };
const httpError = (status: number, body: Record<string, unknown>) => Object.assign(new Error(String(body.message ?? 'HTTP')), { status, body });

function routeApi(o: Partial<{ docs: () => unknown; clients: () => unknown; approve: () => unknown }> = {}) {
  mocked.get.mockImplementation((url: string) => {
    const u = String(url);
    if (u.includes('/documents/pending')) return Promise.resolve(o.docs?.() ?? { data: [doc(), NO_CASE_DOC] });
    if (u.includes('/messages/clients')) return Promise.resolve(o.clients?.() ?? { data: CLIENTS });
    return Promise.resolve({ data: MESSAGES });
  });
  mocked.post.mockImplementation((url: string) => {
    if (String(url).endsWith('/read')) return Promise.resolve({ data: { success: true } });
    return Promise.resolve(String(url).endsWith('/approve') ? o.approve?.() ?? { data: {} } : { data: {} });
  });
}

beforeEach(() => vi.clearAllMocks());
afterEach(() => cleanup());

describe('F09 R03 K11 — listelerin kapsamı', () => {
  it('iki sekmede de listenin kimin müvekkillerini gösterdiği yazar; boş liste "hiç yok" sanılmaz', async () => {
    routeApi({ docs: () => ({ data: [] }), clients: () => ({ data: [] }) });
    render(<PortalManagementPage />);
    await screen.findByText('Bekleyen belge yok');
    expect(screen.getByText(SCOPE_NOTE)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Mesajlar/ }));
    await screen.findByText('Portal erişimi olan müvekkil yok');
    expect(screen.getByText(SCOPE_NOTE)).toBeTruthy();
  });

  it.each([['belge listesi', 'documents', 'Bekleyen belge yok'], ['müvekkil listesi', 'messages', 'Portal erişimi olan müvekkil yok']])(
    '%s 403 alırsa neden söylenir; "yok" denmez', async (_label, tab, emptyText) => {
      const denied = () => Promise.reject(httpError(403, { code: 'CLIENT_READ_DENIED' }));
      routeApi(tab === 'documents' ? { docs: denied } : { clients: denied });
      render(<PortalManagementPage />);
      if (tab === 'messages') fireEvent.click(await screen.findByRole('button', { name: /Mesajlar/ }));
      expect((await screen.findByRole('alert')).textContent).toContain(READ_DENIED);
      expect(screen.queryByText(emptyText)).toBeNull();
    });
});

describe('F09 R03 K11 — dosyasız müvekkilin belgesi', () => {
  it('satır görünür; üç düğme kapalıdır ve neden + ne yapılacağı yazar; dosyalı satır etkilenmez', async () => {
    routeApi();
    render(<PortalManagementPage />);
    const row = (await screen.findByText('Dosyasız belge')).closest('tr')!;
    expect(within(row).getByText(NO_CASE_DOCUMENT)).toBeTruthy();
    for (const name of ['Aç', 'Onayla', 'Reddet']) {
      const button = within(row).getByRole('button', { name });
      expect(button).toHaveProperty('disabled', true);
      fireEvent.click(button);
    }
    expect(mocked.post).not.toHaveBeenCalled();
    expect(mocked.get.mock.calls.filter(([url]) => String(url).endsWith('/content'))).toEqual([]);
    expect(screen.queryByRole('form', { name: 'Belge ret kararı' })).toBeNull();

    const other = screen.getByText('Sentetik belge').closest('tr')!;
    expect(within(other).queryByText(NO_CASE_DOCUMENT)).toBeNull();
    for (const name of ['Aç', 'Onayla', 'Reddet']) expect(within(other).getByRole('button', { name })).toHaveProperty('disabled', false);
  });
});

describe('F09 R03 K11 — dosyasız müvekkilin yazışması', () => {
  async function open(name: string) {
    routeApi();
    render(<PortalManagementPage />);
    fireEvent.click(await screen.findByRole('button', { name: /Mesajlar/ }));
    fireEvent.click(await screen.findByText(name));
    return (await screen.findByText('Sentetik soru')).closest('details')!;
  }

  it('yetkili mesajı okur ve okundu yapar; yazma alanı yerine neden + ne yapılacağı görünür', async () => {
    const details = await open('Dosyasız Müvekkil');
    expect(screen.getByText(NO_CASE_MESSAGE)).toBeTruthy();
    expect(screen.queryByPlaceholderText('Mesajınızı yazın...')).toBeNull();
    expect(screen.queryByRole('button', { name: /Gönder/ })).toBeNull();
    details.open = true; fireEvent(details, new Event('toggle'));
    await waitFor(() => expect(mocked.post).toHaveBeenCalledWith('/portal/admin/messages/c2/m1/read', {}));
    expect(mocked.post).toHaveBeenCalledTimes(1);
  });

  it('dosyalı müvekkilde yazma alanı bugünkü gibidir', async () => {
    await open('Dosyalı Müvekkil');
    expect(screen.queryByText(NO_CASE_MESSAGE)).toBeNull();
    expect(screen.getByPlaceholderText('Mesajınızı yazın...')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Gönder/ })).toBeTruthy();
  });
});

describe('F09 R03 K11 — onay reddi sessizce yutulmaz', () => {
  it.each([
    ['kapsam dışı / bulunmayan belge', httpError(404, { message: 'Belge bulunamadı' }), 'Belge bulunamadı'],
    ['dosyasız müvekkil', httpError(409, { code: 'PORTAL_CLIENT_CASE_REQUIRED', message: 'Müvekkilin bağlı olduğu bir dosya yok.' }), 'Müvekkilin bağlı olduğu bir dosya yok.'],
    ['iletisiz hata', httpError(500, {}), 'Belge onaylanamadı.'],
  ])('%s: neden satırda görünür, liste ve düğmeler kalır, yenileme yapılmaz', async (_label, error, text) => {
    routeApi({ docs: () => ({ data: [doc()] }), approve: () => Promise.reject(error) });
    render(<PortalManagementPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Onayla' }));
    expect((await screen.findByRole('alert')).textContent).toBe(text);
    expect(screen.getByText('sentetik.pdf')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Onayla' })).toHaveProperty('disabled', false);
    expect(mocked.get.mock.calls.filter(([url]) => String(url).includes('/documents/pending'))).toHaveLength(1);
  });

  it('istek sürerken ikinci tıklama gönderilmez; başarıda satır kalkar, hata görünmez', async () => {
    let release!: (value: unknown) => void;
    let reads = 0;
    routeApi({ docs: () => ({ data: ++reads === 1 ? [doc()] : [] }), approve: () => new Promise(resolve => { release = resolve; }) });
    render(<PortalManagementPage />);
    const approve = await screen.findByRole('button', { name: 'Onayla' });
    fireEvent.click(approve);
    await waitFor(() => expect(approve).toHaveProperty('disabled', true));
    fireEvent.click(approve);
    expect(mocked.post).toHaveBeenCalledTimes(1);
    release({ data: {} });
    expect(await screen.findByText('Bekleyen belge yok')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
