import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import Page from '../page';
import { api } from '@/lib/api';
import { buildApiHttpError } from '@/lib/api-error';

/** F09 K18 — bildirim geçmişi izni ekrandan verilir ve geri alınır; yönetici olmayan ekranı kullanamaz. */
vi.mock('@/lib/api', () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocked = api as unknown as Record<'get' | 'post', ReturnType<typeof vi.fn>>;
const ENDPOINT = '/client-notifications/history-audit-permissions';

const row = (userId: string, name: string, access: string, over: object = {}) =>
  ({ userId, name, isActive: true, access, effective: access === 'ADMIN' || access === 'ALLOWED', validFrom: null, validUntil: null, ...over });
const ROWS = [
  row('u-admin', 'Yönetici Kişi', 'ADMIN'),
  row('u-yok', 'İzinsiz Kişi', 'NONE'),
  row('u-var', 'İzinli Kişi', 'ALLOWED', { validUntil: '2027-03-01T20:59:59.000Z' }),
  row('u-ret', 'Retli Kişi', 'DENIED'),
];
const list = (rows: unknown = ROWS) => ({ data: { data: rows } });
const item = (name: string) => screen.getByText(name).closest('li') as HTMLElement;

beforeEach(() => {
  mocked.get.mockReset().mockResolvedValue(list());
  mocked.post.mockReset().mockResolvedValue({ data: {} });
});
afterEach(cleanup);

describe('Bildirim geçmişi izni', () => {
  it('kimde izin olduğunu ve bitişini gösterir; yönetici ve ret satırında işlem yoktur', async () => {
    render(<Page />);
    await screen.findByText('İzinli Kişi');
    expect(mocked.get).toHaveBeenCalledWith(ENDPOINT);
    expect(within(item('İzinli Kişi')).getByText('İzinli')).toBeInTheDocument();
    expect(within(item('İzinli Kişi')).getByText('Bitiş 01.03.2027')).toBeInTheDocument();
    expect(within(item('İzinsiz Kişi')).getByText('İzin yok')).toBeInTheDocument();
    for (const name of ['Yönetici Kişi', 'Retli Kişi']) expect(within(item(name)).queryByRole('button')).toBeNull();
    expect(document.body.textContent).not.toMatch(/ALLOWED|DENIED|NONE/);
  });

  it('izin verir: süre Türkiye saatiyle gün sonudur; liste yenilenir', async () => {
    render(<Page />);
    fireEvent.click(await screen.findByRole('button', { name: 'İzinsiz Kişi: izin ver' }));
    expect(mocked.post).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText(/Son geçerli gün/), { target: { value: '2027-05-10' } });
    fireEvent.change(screen.getByLabelText(/Gerekçe/), { target: { value: 'Sentetik gerekçe' } });
    mocked.get.mockResolvedValue(list([row('u-yok', 'İzinsiz Kişi', 'ALLOWED')]));
    const save = screen.getByRole('button', { name: 'İzni kaydet' });
    fireEvent.click(save); fireEvent.click(save); // çift tık tek istek
    expect(await screen.findByText('İzinsiz Kişi için izin verildi.')).toBeInTheDocument();
    expect(mocked.post.mock.calls).toEqual([[`${ENDPOINT}/u-yok`, { reason: 'Sentetik gerekçe', validUntil: '2027-05-10T23:59:59+03:00' }]]);
    await waitFor(() => expect(within(item('İzinsiz Kişi')).getByText('Süresiz')).toBeInTheDocument());
  });

  it('izni ancak onaydan sonra geri alır', async () => {
    render(<Page />);
    fireEvent.click(await screen.findByRole('button', { name: 'İzinli Kişi: izni geri al' }));
    expect(mocked.post).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Geri almayı onayla' }));
    expect(await screen.findByText('İzinli Kişi için izin geri alındı.')).toBeInTheDocument();
    expect(mocked.post.mock.calls).toEqual([[`${ENDPOINT}/u-var/revoke`, {}]]);
  });

  it('kesin ret "yapıldı" demez; yanıt gelmezse sonuç belirsiz denir ve liste yeniden okunur', async () => {
    render(<Page />);
    mocked.post.mockRejectedValueOnce(Object.assign(new Error('red'), { status: 403, body: { message: 'NOTIFICATION_HISTORY_ADMIN_REQUIRED' } }));
    fireEvent.click(await screen.findByRole('button', { name: 'İzinsiz Kişi: izin ver' }));
    fireEvent.click(screen.getByRole('button', { name: 'İzni kaydet' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('yalnız yönetici değiştirebilir. İzin değişmedi.');
    mocked.post.mockRejectedValueOnce(Object.assign(new Error('kesildi'), { status: 502 }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'İzni kaydet' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'İzni kaydet' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Sonuç doğrulanamadı'));
    await waitFor(() => expect(mocked.get).toHaveBeenCalledTimes(3));
  });

  it.each(['F03_READ_ONLY', 'F03_ROLE_DENIED'])('kısıtlı kurulumun reddi (%s) yönetici reddi gibi yazılmaz: kayıtta neden kurulumdur, form kapanır', async (code) => {
    render(<Page />);
    mocked.post.mockRejectedValueOnce(buildApiHttpError({ code, message: 'x' }, 403));
    fireEvent.click(await screen.findByRole('button', { name: 'İzinsiz Kişi: izin ver' }));
    fireEvent.click(screen.getByRole('button', { name: 'İzni kaydet' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Bu kurulumda bildirim geçmişi izni değiştirilemez. İzin değişmedi. Gerekiyorsa sistem yöneticinize başvurun.');
    expect(alert).not.toHaveTextContent('yalnız yönetici');
    await waitFor(() => expect(mocked.get).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('button', { name: 'İzni kaydet' })).toBeNull();
  });

  it.each(['F03_READ_ONLY', 'F03_ROLE_DENIED'])('kısıtlı kurulum listeyi okutmazsa (%s) bölümün kapalı olduğu yazılır', async (code) => {
    mocked.get.mockRejectedValueOnce(buildApiHttpError({ code, message: 'x' }, 403));
    render(<Page />);
    expect(await screen.findByText(/Bu bölüm bu kurulumda kapalı/)).toBeInTheDocument();
    expect(screen.queryByText(/yalnız yönetici/)).toBeNull();
    expect(screen.queryByRole('list')).toBeNull();
  });

  it('yönetici olmayan liste ve düğme görmez; okuma hatası boş liste gibi gösterilmez', async () => {
    mocked.get.mockRejectedValueOnce(Object.assign(new Error('red'), { status: 403 }));
    const first = render(<Page />);
    expect(await screen.findByRole('alert')).toHaveTextContent('yalnız yönetici');
    expect(screen.queryByRole('list')).toBeNull();
    first.unmount();
    mocked.get.mockResolvedValueOnce({ data: {} });
    render(<Page />);
    expect(await screen.findByRole('alert')).toHaveTextContent('yüklenemedi');
  });

  it('izin var ama işlemiyorsa bunu söyler', async () => {
    mocked.get.mockResolvedValue(list([row('u-1', 'Kartsız Kişi', 'ALLOWED', { effective: false })]));
    render(<Page />);
    expect(await screen.findByText(/İzin şu an işlemiyor/)).toBeInTheDocument();
  });
});
