import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import TasksPage from '../page';

const { api, auth, route } = vi.hoisted(() => ({
  api: { get: vi.fn() },
  auth: { user: { id: 'u', tenantId: 'office', role: 'USER' }, loading: false },
  route: { query: '', replace: vi.fn() },
}));
vi.mock('@/lib/api', () => ({ api }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => auth }));
vi.mock('@/components/scope/ViewScopeBadge', () => ({ ViewScopeBadge: () => null }));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(route.query),
  useRouter: () => ({ replace: route.replace }),
}));

const task = {
  id: 't-21', tenantId: 'office', title: 'Sonraki sayfadaki görev', status: 'IN_PROGRESS', reviewStatus: 'AWAITING',
  priority: 'HIGH', dueDate: '2026-12-21T12:00:00.000Z', description: 'Gizli ayrıntı', assignee: { email: 'gizli@example.invalid' },
};
const read = vi.fn();
beforeEach(() => {
  vi.resetAllMocks();
  auth.user = { id: 'u', tenantId: 'office', role: 'USER' };
  route.query = 'taskId=t-21';
  read.mockResolvedValue({ data: task });
  api.get.mockImplementation(async (path: string) => {
    if (path.startsWith('/tasks/')) return read(path);
    if (path.startsWith('/tasks?') || path.startsWith('/cases?') || path === '/users') return { data: { data: [] } };
    throw new Error('Beklenmeyen istek');
  });
});
afterEach(cleanup);

it('görev ilk sayfada olmasa da kendi yetkili ucundan salt okunur açılır', async () => {
  route.query += '&other=keep';
  render(<TasksPage />);
  const modal = within(await screen.findByRole('dialog', { name: 'Görev ayrıntısı' }));
  expect(await modal.findByText(task.title)).toBeTruthy();
  expect(modal.getByText('Kontrolde')).toBeTruthy();
  expect(modal.getByText('Yüksek')).toBeTruthy();
  expect(modal.queryByText(/Gizli|gizli@example/)).toBeNull();
  expect(modal.queryByRole('textbox')).toBeNull();
  expect(read).toHaveBeenCalledWith('/tasks/t-21');
  expect(api.get).toHaveBeenCalledExactlyOnceWith('/tasks/t-21');
  fireEvent.click(modal.getByRole('button', { name: 'Kapat' }));
  expect(route.replace).toHaveBeenCalledWith('/tasks?other=keep', { scroll: false });
  expect(screen.queryByRole('dialog')).toBeNull();
});

it.each([
  [404, 'Görev bulunamadı veya erişim kapsamınız dışında.'],
  [403, 'Görevi görme yetkiniz yok.'],
  [500, 'Görev ayrıntısı yüklenemedi.'],
])('detay %s durumunda özel mesajı yansıtmadan uygun hata gösterilir', async (status, expected) => {
  read.mockRejectedValueOnce({ status, body: { message: 'Gizli ayrıntı' } });
  render(<TasksPage />);
  const dialog = within(await screen.findByRole('dialog'));
  expect((await dialog.findByRole('alert')).textContent).toBe(expected);
  expect(dialog.queryByText(/Gizli/)).toBeNull();
  if (status === 500) {
    fireEvent.click(dialog.getByRole('button', { name: 'Tekrar dene' }));
    await dialog.findByText(task.title);
    expect(read).toHaveBeenCalledTimes(2);
  } else expect(dialog.queryByRole('button', { name: 'Tekrar dene' })).toBeNull();
});

it.each([{ id: 'other' }, { tenantId: 'other' }, { status: 'unknown' }])('uyuşmayan görev yanıtını açmaz %j', async patch => {
  read.mockResolvedValue({ data: { ...task, ...patch } });
  render(<TasksPage />);
  const dialog = within(await screen.findByRole('dialog'));
  await dialog.findByText('Görev ayrıntısı yüklenemedi.');
  expect(dialog.queryByText(task.title)).toBeNull();
});

it.each(['taskId=..', 'taskId=', 'taskId=t-21&taskId=t-2', 'taskId=t%2Fhistory'])(
  'bozuk veya birden çok görev kimliğiyle istek göndermez (%s)', async query => {
    route.query = query;
    render(<TasksPage />);
    await screen.findByText('Görev bağlantısı geçersiz.');
    expect(read).not.toHaveBeenCalled();
  },
);

it('hedef değiştiğinde geç kalan önceki yanıt yeni görevi değiştirmez', async () => {
  let finish!: (body: unknown) => void;
  read.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce({ data: { ...task, id: 't-22', title: 'Yeni görev' } });
  const { rerender } = render(<TasksPage />);
  await waitFor(() => expect(read).toHaveBeenCalledWith('/tasks/t-21'));
  route.query = 'taskId=t-22';
  rerender(<TasksPage />);
  await screen.findByText('Yeni görev');
  await act(async () => { finish({ data: task }); });
  expect(screen.queryByText(task.title)).toBeNull();
  expect(screen.getByText('Yeni görev')).toBeTruthy();
});

it('kimlik değişimi eski görev bilgisini kaldırır, yeni hesaptaki 404 için eski satıra dönmez', async () => {
  const { rerender } = render(<TasksPage />);
  await screen.findByText(task.title);
  auth.user = { id: 'another', tenantId: 'other', role: 'USER' };
  read.mockRejectedValue({ status: 404 });
  rerender(<TasksPage />);
  expect(screen.queryByText(task.title)).toBeNull();
  await screen.findByText('Görev bulunamadı veya erişim kapsamınız dışında.');
  expect(read).toHaveBeenCalledTimes(2);
});

it('bağlantı kalkarsa geç yanıt pencereyi geri açmaz', async () => {
  let finish!: (body: unknown) => void;
  read.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const { rerender } = render(<TasksPage />);
  await waitFor(() => expect(read).toHaveBeenCalledOnce());
  route.query = '';
  rerender(<TasksPage />);
  await act(async () => { finish({ data: task }); });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByText(task.title)).toBeNull();
});
