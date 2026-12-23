import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import PortalManagementPage from '../page';
import { api } from '@/lib/api';

/**
 * F09 K15 — portalı kapanan müvekkilin eski yazışması büro ekranında salt okunur kalır.
 *
 * Kabul ölçütünün ekran tarafı: kapalı müvekkil listede "kapalı" işaretiyle görünür, geçmişi sayfalanarak okunur, yazma
 * alanı yerine neden + ne yapılacağı görünür. Kapsam dışı kullanıcının göremediği sunucuda ölçülür
 * (`portal-office-object-scope-k11.http.db-gated…` [7]); ekran yalnız dönen satırları çizer. Bütün veri sentetiktir.
 */

vi.mock('@/lib/api', () => ({
  api: { get: vi.fn(), post: vi.fn() },
}));

const mocked = api as unknown as { get: ReturnType<typeof vi.fn<(url: string) => Promise<unknown>>>; post: ReturnType<typeof vi.fn> };

const MARK = 'Portal kapalı';
const CLOSED_REASON = 'Bu müvekkilin portal erişimi kapalı; yazışmayı yalnız okuyabilirsiniz. Yeni mesaj için önce müvekkil kartından portal erişimi açılmalıdır.';
const INPUT = 'Mesajınızı yazın...';
const OLDER = 'Daha eski mesajları göster';

const client = (over: Record<string, unknown>) => ({ type: 'PERSON', unreadCount: 0, clientHasCase: true, portalClosed: false, ...over });
const CLIENTS = [
  client({ id: 'c1', displayName: 'Açık Müvekkil', lastMessage: { content: 'Açık yazışma', senderType: 'CLIENT', createdAt: '2026-08-01T10:00:00.000Z' } }),
  client({ id: 'c2', displayName: 'Kapalı Müvekkil', portalClosed: true, unreadCount: 1, lastMessage: { content: 'Kapalı yazışma', senderType: 'CLIENT', createdAt: '2026-08-01T10:00:00.000Z' } }),
  client({ id: 'c3', displayName: 'Dosyasız Kapalı Müvekkil', portalClosed: true, clientHasCase: false }),
];
const message = (index: number, over: Record<string, unknown> = {}) => ({
  id: `m${index}`, content: `Büro yazısı ${index}`, senderType: 'OFFICE', senderName: 'Sentetik', isRead: true,
  createdAt: new Date(Date.UTC(2026, 7, 1, 10, index)).toISOString(), ...over,
});
/** 60 mesajlık geçmiş: ilk sayfa en yeni 50 (m10…m59), `before=m10` sayfası kalan 10. En yeni mesaj müvekkilden ve okunmamış. */
const HISTORY = Array.from({ length: 60 }, (_, i) => (i === 59 ? message(i, { senderType: 'CLIENT', content: 'Kapanmadan önceki soru', isRead: false }) : message(i)));

function routeApi(send: () => Promise<unknown> = () => Promise.resolve({ data: {} })) {
  mocked.get.mockImplementation((url: string) => {
    if (url.includes('/documents/pending')) return Promise.resolve({ data: [] });
    if (url.includes('/messages/clients')) return Promise.resolve({ data: CLIENTS });
    return Promise.resolve({ data: { messages: url.endsWith('?before=m10') ? HISTORY.slice(0, 10) : HISTORY.slice(10) } });
  });
  mocked.post.mockImplementation((url: string) => (url.endsWith('/read') ? Promise.resolve({ data: { success: true } }) : send()));
}

async function openMessages() {
  render(<PortalManagementPage />);
  fireEvent.click(await screen.findByRole('button', { name: /Mesajlar/ }));
  await screen.findByText('Kapalı Müvekkil');
}
const row = (name: string) => screen.getByText(name).closest('div.cursor-pointer') as HTMLElement;
async function select(name: string) {
  fireEvent.click(within(row(name)).getByText(name));
  await screen.findByText('Büro yazısı 58');
}

beforeEach(() => { vi.clearAllMocks(); routeApi(); });
afterEach(() => cleanup());

describe('F09 K15 — portalı kapalı müvekkil', () => {
  it('listede "kapalı" işaretiyle görünür; son mesajı ve okunmamış sayısı kalır; açık müvekkil işaretsizdir', async () => {
    await openMessages();
    expect(within(row('Kapalı Müvekkil')).getByText(MARK)).toBeTruthy();
    expect(within(row('Kapalı Müvekkil')).getByText('Kapalı yazışma')).toBeTruthy();
    expect(within(row('Kapalı Müvekkil')).getByText('1')).toBeTruthy();
    expect(within(row('Açık Müvekkil')).queryByText(MARK)).toBeNull();
  });

  it('geçmiş sayfalanarak okunur; yazma alanı yerine neden ve ne yapılacağı görünür; gönderim isteği çıkmaz', async () => {
    await openMessages();
    await select('Kapalı Müvekkil');
    expect(screen.queryByText('Büro yazısı 9')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: OLDER }));
    expect(await screen.findByText('Büro yazısı 0')).toBeTruthy();
    expect(screen.getByText('Büro yazısı 9')).toBeTruthy();
    expect(screen.getByText('Büro yazısı 58')).toBeTruthy();
    expect(screen.queryByRole('button', { name: OLDER })).toBeNull();
    expect(mocked.get.mock.calls.map(([url]) => url).filter(url => url.includes('/messages/c2')))
      .toEqual(['/portal/admin/messages/c2', '/portal/admin/messages/c2?before=m10']);

    expect(screen.getByText(CLOSED_REASON)).toBeTruthy();
    expect(screen.queryByPlaceholderText(INPUT)).toBeNull();
    expect(screen.queryByRole('button', { name: /Gönder/ })).toBeNull();
    expect(screen.getAllByText(MARK)).toHaveLength(3); // iki kapalı satır + açık yazışmanın başlığı
    expect(mocked.post).not.toHaveBeenCalled();
  });

  it('kapanmadan önce gelmiş okunmamış mesaj açılınca okundu kaydedilir', async () => {
    await openMessages();
    await select('Kapalı Müvekkil');
    const details = screen.getByText('Kapanmadan önceki soru').closest('details')!;
    details.open = true; fireEvent(details, new Event('toggle'));
    await waitFor(() => expect(mocked.post).toHaveBeenCalledWith('/portal/admin/messages/c2/m59/read', {}));
    expect(mocked.post).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(mocked.get.mock.calls.filter(([url]) => url.includes('/messages/clients'))).toHaveLength(2));
  });

  it('dosyası da yoksa tek ve doğru neden yazar (önce portal erişimi)', async () => {
    await openMessages();
    await select('Dosyasız Kapalı Müvekkil');
    expect(screen.getByText(CLOSED_REASON)).toBeTruthy();
    expect(screen.queryByText(/Bu müvekkilin dosyası yok/)).toBeNull();
  });

  it('açık müvekkilde yazma alanı bugünkü gibidir; kapalıdan açığa geçince neden kalkar', async () => {
    await openMessages();
    await select('Kapalı Müvekkil');
    fireEvent.click(within(row('Açık Müvekkil')).getByText('Açık Müvekkil'));
    await waitFor(() => expect(screen.getByPlaceholderText(INPUT)).toBeTruthy());
    await screen.findByText('Büro yazısı 58');
    expect(screen.queryByText(CLOSED_REASON)).toBeNull();
    expect(screen.getAllByText(MARK)).toHaveLength(2);
  });

  it('ekran açıkken kapatılan müvekkile gönderim reddedilir: sunucunun nedeni görünür, yazılan metin kaybolmaz', async () => {
    routeApi(() => Promise.reject(Object.assign(new Error('Conflict'), {
      status: 409, body: { code: 'PORTAL_MESSAGE_RECIPIENT_CLOSED', message: 'Portal erişimi kapalı ya da pasif müvekkile mesaj gönderilemez' },
    })));
    await openMessages();
    await select('Açık Müvekkil');
    fireEvent.change(screen.getByPlaceholderText(INPUT), { target: { value: 'Gönderilemeyen metin' } });
    fireEvent.click(screen.getByRole('button', { name: /Gönder/ }));
    expect((await screen.findByRole('alert')).textContent).toBe('Portal erişimi kapalı ya da pasif müvekkile mesaj gönderilemez');
    expect(screen.getByPlaceholderText(INPUT)).toHaveProperty('value', 'Gönderilemeyen metin');
  });
});
