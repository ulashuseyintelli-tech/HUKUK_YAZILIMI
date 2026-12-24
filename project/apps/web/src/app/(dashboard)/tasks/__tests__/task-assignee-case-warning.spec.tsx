/** FINAL R03 Y-50 — dosyayı göremeyen kişiye elle atamada sunucunun uyarısı kayıttan sonra yazılır; kayıt engellenmez. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import TasksPage from '../page';

const { api } = vi.hoisted(() => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn() } }));
vi.mock('@/lib/api', () => ({ api }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: { id: 'u1', tenantId: 'office', role: 'USER' } }) }));
vi.mock('@/components/scope/ViewScopeBadge', () => ({ ViewScopeBadge: () => null }));

const users = [{ id: 'u1', name: 'Aktif', surname: 'Kişi', isActive: true }, { id: 'u2', name: 'Öteki', surname: 'Kişi', isActive: true }];
const task = { id: 't1', title: 'Görev A', priority: 'MEDIUM', status: 'PENDING', assigneeId: 'u1', assignee: { id: 'u1', name: 'Aktif', surname: 'Kişi' } };
const WARNING = 'Bu kişi dosyayı göremiyor; görevi tamamlayamaz.';
const warned = { data: { id: 't1', assigneeWarning: { code: 'ASSIGNEE_CANNOT_VIEW_CASE', message: WARNING } } };

beforeEach(() => {
  api.get.mockImplementation(async (path: string) => ({ data: { data: path.startsWith('/tasks?') ? [task] : path === '/users' ? users : [] } }));
});
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const assign = async (open: RegExp | string, save: string) => {
  render(<TasksPage />);
  await screen.findByText('Görev A');
  fireEvent.click(screen.getByRole('button', { name: open }));
  const select = await screen.findByLabelText('Atanan Kişi');
  await within(select).findByText('Öteki Kişi');
  if (save === 'Kaydet') fireEvent.change(screen.getByText('Başlık *').parentElement!.querySelector('input')!, { target: { value: 'Sentetik görev' } });
  fireEvent.change(select, { target: { value: 'u2' } });
  fireEvent.click(screen.getByRole('button', { name: save }));
  await waitFor(() => expect(screen.queryByLabelText('Atanan Kişi')).toBeNull()); // kayıt bitti, pencere kapandı
};

it('yeni görev: kayıt tamamlanır, pencere kapanır ve uyarı yazılır', async () => {
  // Sunucu istenen kimlikle kayıt açar; makbuz yanıttaki kimliği denetler.
  api.post.mockImplementation(async (_path: string, body: { expectedTaskId: string }) => ({ data: { ...warned.data, id: body.expectedTaskId } }));
  await assign(/Yeni Görev/, 'Kaydet');
  expect(api.post).toHaveBeenCalledTimes(1);
  expect(api.post.mock.calls[0][1]).toMatchObject({ assigneeId: 'u2' });
  expect(screen.getByTestId('task-review-notice')).toHaveTextContent(`Görev kaydedildi. ${WARNING}`);
});

it('düzenleme: uyarı yazılır', async () => {
  api.put.mockResolvedValue(warned);
  await assign('Görev A görevini düzenle', 'Güncelle');
  expect(api.put).toHaveBeenCalledTimes(1);
  expect(screen.getByTestId('task-review-notice')).toHaveTextContent(`Görev kaydedildi. ${WARNING}`);
});

it('sunucu uyarı göndermediyse hiçbir not yazılmaz', async () => {
  api.put.mockResolvedValue({ data: { id: 't1' } });
  await assign('Görev A görevini düzenle', 'Güncelle');
  expect(screen.queryByTestId('task-review-notice')).toBeNull();
});
