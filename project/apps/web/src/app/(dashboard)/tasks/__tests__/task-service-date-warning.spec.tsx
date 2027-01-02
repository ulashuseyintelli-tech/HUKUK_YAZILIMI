/** S35-A — tebliğ günü düzelince görev kartında uyarı çıkar; vade değişmez, kişi kontrol edince kapanır. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import TasksPage from '../page';

const { api, route } = vi.hoisted(() => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn() }, route: { query: '' } }));
vi.mock('@/lib/api', () => ({ api }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: { id: 'u1', tenantId: 'office', role: 'USER' } }) }));
vi.mock('@/components/scope/ViewScopeBadge', () => ({ ViewScopeBadge: () => null }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(route.query), useRouter: () => ({ replace: vi.fn() }) }));

const text = 'Tebliğ günü düzeltildi: 15.12.2026 yerine 14.12.2026. Bu görevin vadesi değişmedi; kontrol edin.';
const task = { id: 't1', tenantId: 'office', title: 'Haciz talebi', priority: 'MEDIUM', status: 'PENDING', reviewStatus: null, dueDate: '2026-12-23T00:00:00.000Z', serviceDateWarnings: [{ id: 'w1', text }] };
beforeEach(() => {
  route.query = '';
  api.get.mockImplementation(async (path: string) => ({ data: path === '/tasks/t1' ? task : { data: path.startsWith('/tasks?') ? [task, { ...task, id: 't2', title: 'Uyarısız', serviceDateWarnings: undefined }, { ...task, id: 't3', scopeRestricted: true }] : [] } }));
});
afterEach(() => { cleanup(); vi.resetAllMocks(); });

it('uyarı yalnız kendi görevinde görünür; kapsamı sınırlı görevde gün yazılmaz', async () => {
  render(<TasksPage />);
  expect(await screen.findAllByTestId('task-service-date-warning')).toHaveLength(1);
  expect(screen.getByTestId('task-service-date-warning')).toHaveTextContent(text);
});

it('kontrol ettim: yalnız görülen uyarı gönderilir, uyarı kalkar', async () => {
  api.post.mockResolvedValue({ data: { serviceDateWarnings: [] } });
  render(<TasksPage />);
  fireEvent.click(within(await screen.findByTestId('task-service-date-warning')).getByRole('button', { name: 'Vadeyi kontrol ettim' }));
  await waitFor(() => expect(screen.queryByTestId('task-service-date-warning')).toBeNull());
  expect(api.post).toHaveBeenCalledExactlyOnceWith('/tasks/t1/service-date-warnings/seen', { warningIds: ['w1'] });
  expect(api.put).not.toHaveBeenCalled();
});

it('kapatılamazsa uyarı durur ve neden yazılır; arada gelen yeni uyarı gösterilir', async () => {
  api.post.mockRejectedValueOnce({ status: 500 });
  render(<TasksPage />);
  const box = await screen.findByTestId('task-service-date-warning');
  fireEvent.click(within(box).getByRole('button'));
  expect(await within(box).findByRole('alert')).toBeInTheDocument();
  api.post.mockResolvedValue({ data: { serviceDateWarnings: [{ id: 'w2', text: 'Yeni uyarı' }] } });
  fireEvent.click(within(box).getByRole('button'));
  await waitFor(() => expect(screen.getByTestId('task-service-date-warning')).toHaveTextContent('Yeni uyarı'));
});

it('görev bağlantısından açılan ayrıntıda da görünür', async () => {
  route.query = 'taskId=t1';
  render(<TasksPage />);
  expect(await screen.findByTestId('task-service-date-warning')).toHaveTextContent(text);
});

it('gereksiz kalan 89 görevinde neden yazılır; düğmesi yoktur, kapsamı sınırlı görevde görünmez', async () => {
  const noticeTaskNote = 'Üçüncü kişi 89/1 ihbarnamesine süresinde cevap vermiş: 89/2 hazırlanamaz. Bu görev artık gerekmeyebilir; kontrol edip kapatın.';
  const gorev = { ...task, title: '89/2 İhbarname Gönder - Sentetik Banka', serviceDateWarnings: undefined, noticeTaskNote };
  api.get.mockImplementation(async (path: string) => ({ data: path === '/tasks/t1' ? gorev : { data: path.startsWith('/tasks?') ? [gorev, { ...gorev, id: 't2', scopeRestricted: true }, { ...gorev, id: 't3', noticeTaskNote: undefined }] : [] } }));
  render(<TasksPage />);
  expect(await screen.findAllByTestId('notice-task-note')).toHaveLength(1);
  expect(screen.getByTestId('notice-task-note')).toHaveTextContent(noticeTaskNote);
  expect(screen.queryByTestId('task-service-date-warning')).toBeNull();
  cleanup();
  route.query = 'taskId=t1';
  render(<TasksPage />);
  expect(await screen.findByTestId('notice-task-note')).toHaveTextContent(noticeTaskNote);
});
