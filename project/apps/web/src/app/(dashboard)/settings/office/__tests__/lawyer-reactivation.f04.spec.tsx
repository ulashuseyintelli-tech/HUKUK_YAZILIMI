import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { api } from '@/lib/api';
import OfficeSettingsPage from '../page';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/settings/office',
  useSearchParams: () => new URLSearchParams('section=lawyers'),
}));
vi.mock('@/lib/api', () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() } }));

const list = '/lawyers?includeInactive=true';
const active = { id: 'a1', name: 'Aktif', surname: 'Test', isActive: true };
const target = { id: 'p1', name: 'Pasif', surname: 'Test', barNumber: 'S-123', barCity: 'Ankara', isActive: false };
let refreshFails: boolean;
let posted: boolean;
let lookup: unknown;

beforeEach(() => {
  vi.resetAllMocks();
  posted = false;
  refreshFails = false;
  lookup = [active, target];
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.mocked(api.get).mockImplementation(async url => {
    if (url === list) {
      if (lookup instanceof Error) throw lookup;
      return { data: lookup };
    }
    if (url === '/office') {
      if (posted && refreshFails) throw new Error('Yenileme başarısız');
      return { data: { name: 'Test', lawyers: posted ? [active, { ...target, isActive: true }] : [active], bankAccounts: [] } };
    }
    return { data: url === '/staff' ? { data: [] } : {} };
  });
  vi.mocked(api.post).mockImplementation(async () => {
    posted = true;
    return { data: { ...target, isActive: true } };
  });
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

async function open() {
  render(<OfficeSettingsPage />);
  const drawer = within(await screen.findByRole('dialog'));
  const button = await drawer.findByRole('button', { name: 'Pasif avukatları göster' });
  expect(api.get).not.toHaveBeenCalledWith(list);
  fireEvent.click(button);
  return drawer;
}

async function review() {
  const drawer = await open();
  const button = await drawer.findByRole('button', { name: 'Pasif Test kartını incele' });
  expect(drawer.queryByRole('button', { name: 'Aktif Test kartını incele' })).toBeNull();
  fireEvent.click(button);
  expect(drawer.getByText(/Ankara.*S-123/)).toBeTruthy();
  expect(drawer.getByText(/Giriş hesabı açılmaz/)).toBeTruthy();
  expect(api.post).not.toHaveBeenCalled();
  return drawer;
}

describe('F04 — pasif avukat kartı', () => {
  it('açık teyitle yalnız kartı bir kez etkinleştirir, eski yetkileri göndermez ve aktif listeyi yeniler', async () => {
    const drawer = await review();
    const confirm = drawer.getByRole('button', { name: 'Kartı etkinleştir' });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await drawer.findByText(/Avukat kartı etkinleştirildi/);
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith('/lawyers/p1/reactivate', {});
    expect(vi.mocked(api.get).mock.calls.filter(([path]) => path === '/office')).toHaveLength(2);
    expect(drawer.queryByRole('button', { name: 'Kartı etkinleştir' })).toBeNull();
  });

  it('vazgeçme, sunucu yetki reddi ve eski kart hiçbir başarı üretmez', async () => {
    const drawer = await review();
    fireEvent.click(drawer.getByRole('button', { name: 'Vazgeç' }));
    expect(api.post).not.toHaveBeenCalled();
    fireEvent.click(drawer.getByRole('button', { name: 'Pasif Test kartını incele' }));
    vi.mocked(api.post).mockRejectedValueOnce(Object.assign(new Error('Yetki yok'), { status: 403 }));
    fireEvent.click(drawer.getByRole('button', { name: 'Kartı etkinleştir' }));
    await drawer.findByText(/yetkiniz yok/);
    expect(drawer.queryByText(/Avukat kartı etkinleştirildi/)).toBeNull();
    expect(vi.mocked(api.get).mock.calls.filter(([path]) => path === '/office')).toHaveLength(1);
  });

  it('yenileme hatasında yalnız okuma yinelenir', async () => {
    const drawer = await review();
    refreshFails = true;
    fireEvent.click(drawer.getByRole('button', { name: 'Kartı etkinleştir' }));
    const retry = await drawer.findByRole('button', { name: 'Avukat listesini yenile' });
    refreshFails = false;
    fireEvent.click(retry);
    await waitFor(() => expect(drawer.queryByRole('button', { name: 'Avukat listesini yenile' })).toBeNull());
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it.each([
    { response: [active], message: 'Pasif avukat yok.' },
    { response: Object.assign(new Error('Ret'), { status: 403 }), message: 'Pasif avukatları görme yetkiniz yok.' },
    { response: {}, message: 'Pasif avukatlar yüklenemedi.' },
  ])('okuma sonucunu ayırır — $message', async ({ response, message }) => {
    lookup = response;
    const drawer = await open();
    await drawer.findByText(message);
    expect(api.post).not.toHaveBeenCalled();
  });
});